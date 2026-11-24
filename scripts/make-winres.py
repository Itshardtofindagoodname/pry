"""Embeds icons/pry.ico into the Windows executables (no external tools).

  python scripts/make-winres.py

Go links any rsrc_windows_<arch>.syso found in a main package, so this writes
  cmd/pry/rsrc_windows_amd64.syso        cmd/pry-setup/rsrc_windows_amd64.syso
(+ _386). Windows then shows the icon on the .exe, in the taskbar, in shortcuts
and in Apps & features. Format: a COFF object whose only section is .rsrc
(RT_ICON images + one RT_GROUP_ICON), with ADDR32NB relocations for the data RVAs.
"""
import io
import struct
from pathlib import Path
from PIL import Image

root = Path(__file__).resolve().parent.parent
ico = Image.open(root / "icons" / "pry.ico")
sizes = sorted(ico.info["sizes"])


def dib(img: Image.Image) -> bytes:
    """Classic 32-bit icon image: BITMAPINFOHEADER + bottom-up BGRA + empty AND mask."""
    w, h = img.size
    rgba = img.convert("RGBA")
    px = rgba.load()
    rows = bytearray()
    for y in range(h - 1, -1, -1):
        for x in range(w):
            r, g, b, a = px[x, y]
            rows += bytes((b, g, r, a))
    mask = bytes(((w + 31) // 32 * 4) * h)
    return struct.pack("<IiiHHIIiiII", 40, w, h * 2, 1, 32, 0, len(rows) + len(mask), 0, 0, 0, 0) + bytes(rows) + mask


images = []
for s in sizes:
    ico.size = s
    img = ico.copy()
    if s[0] >= 256:                      # 256 px: PNG-compressed, as Windows itself does
        buf = io.BytesIO()
        img.convert("RGBA").save(buf, "PNG")
        images.append((s[0], buf.getvalue()))
    else:
        images.append((s[0], dib(img)))

n = len(images)
group = struct.pack("<HHH", 0, 1, n) + b"".join(
    struct.pack("<BBBBHHIH", w if w < 256 else 0, w if w < 256 else 0, 0, 0, 1, 32, len(d), i + 1)
    for i, (w, d) in enumerate(images))
blobs = [d for _, d in images] + [group]          # resource ids 1..n are the icons, group is id 1 of its own type

# ---- lay out the resource tree ----
HIGH = 0x80000000
off = 16 + 2 * 8
t_icon = off;  off += 16 + 8 * n
t_group = off; off += 16 + 8
lang_icon = []
for _ in range(n):
    lang_icon.append(off); off += 16 + 8
lang_group = off; off += 16 + 8
de = []
for _ in range(n + 1):
    de.append(off); off += 16
raw = []
for b in blobs:
    off = (off + 3) & ~3
    raw.append(off); off += len(b)
size = (off + 3) & ~3

sec = bytearray(size)
def directory(at, entries):
    struct.pack_into("<IIHHHH", sec, at, 0, 0, 0, 0, 0, len(entries))
    for i, (ident, target) in enumerate(entries):
        struct.pack_into("<II", sec, at + 16 + 8 * i, ident, target)

directory(0, [(3, HIGH | t_icon), (14, HIGH | t_group)])
directory(t_icon, [(i + 1, HIGH | lang_icon[i]) for i in range(n)])
directory(t_group, [(1, HIGH | lang_group)])
for i in range(n):
    directory(lang_icon[i], [(0x0409, de[i])])
directory(lang_group, [(0x0409, de[n])])
relocs = []
for i, b in enumerate(blobs):
    struct.pack_into("<IIII", sec, de[i], raw[i], len(b), 0, 0)   # OffsetToData is fixed up by the linker
    sec[raw[i]:raw[i] + len(b)] = b
    relocs.append(de[i])

def coff(machine, reloc_type):
    hdr_len, sh_len = 20, 40
    data_ptr = hdr_len + sh_len
    reloc_ptr = data_ptr + len(sec)
    sym_ptr = reloc_ptr + 10 * len(relocs)
    head = struct.pack("<HHIIIHH", machine, 1, 0, sym_ptr, 2, 0, 0)
    section = struct.pack("<8sIIIIIIHHI", b".rsrc", 0, 0, len(sec), data_ptr, reloc_ptr, 0, len(relocs), 0, 0x40000040)
    rel = b"".join(struct.pack("<IIH", r, 0, reloc_type) for r in relocs)   # symbol 0 = the .rsrc section
    sym = struct.pack("<8sIhHBB", b".rsrc", 0, 1, 0, 3, 1) + struct.pack("<IHHIHBB3x", len(sec), len(relocs), 0, 0, 0, 0, 0)[:18]
    return head + section + bytes(sec) + rel + sym + struct.pack("<I", 4)

for pkg in ("pry", "pry-setup"):
    for arch, machine, rtype in (("amd64", 0x8664, 3), ("386", 0x14C, 7)):
        (root / "cmd" / pkg / f"rsrc_windows_{arch}.syso").write_bytes(coff(machine, rtype))
print("wrote rsrc_windows_{amd64,386}.syso for cmd/pry and cmd/pry-setup; icon sizes:", [s[0] for s in sizes])
