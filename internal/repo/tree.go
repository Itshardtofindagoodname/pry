package repo

import (
	"bytes"
	"encoding/gob"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"pry/internal/ignore"
	"pry/internal/store"
)

type Entry struct {
	Mode   uint32 `json:"m"`
	Size   int64  `json:"s"`
	Chunks []Hash `json:"c,omitempty"`
}

func (e Entry) Equal(o Entry) bool {
	if e.Mode != o.Mode || e.Size != o.Size || len(e.Chunks) != len(o.Chunks) {
		return false
	}
	for i := range e.Chunks {
		if e.Chunks[i] != o.Chunks[i] {
			return false
		}
	}
	return true
}

type fileEnt struct {
	N string `json:"n"`
	Entry
}
type dirEnt struct {
	N string `json:"n"`
	H Hash   `json:"h"`
}
type tree struct {
	Dirs  []dirEnt  `json:"d,omitempty"`
	Files []fileEnt `json:"f,omitempty"`
}

func (r *Repo) getTree(h Hash) (*tree, error) {
	r.mu.Lock()
	if t, ok := r.trees[h]; ok {
		r.mu.Unlock()
		return t, nil
	}
	r.mu.Unlock()
	b, err := r.S.Get(h)
	if err != nil {
		return nil, fmt.Errorf("folder %s: %w", h.Short(), err)
	}
	t := &tree{}
	if err := json.Unmarshal(b, t); err != nil {
		return nil, err
	}
	r.mu.Lock()
	r.trees[h] = t
	r.mu.Unlock()
	return t, nil
}

// Flatten expands a tree into path -> entry.
func (r *Repo) Flatten(th Hash) (map[string]Entry, error) {
	out := map[string]Entry{}
	var rec func(h Hash, prefix string) error
	rec = func(h Hash, prefix string) error {
		t, err := r.getTree(h)
		if err != nil {
			return err
		}
		for _, f := range t.Files {
			out[prefix+f.N] = f.Entry
		}
		for _, d := range t.Dirs {
			if err := rec(d.H, prefix+d.N+"/"); err != nil {
				return err
			}
		}
		return nil
	}
	return out, rec(th, "")
}

type node struct {
	dirs  map[string]*node
	files map[string]Entry
}

// BuildTree writes the nested tree objects for a flat map and returns the root hash.
func (r *Repo) BuildTree(flat map[string]Entry) (Hash, error) {
	root := &node{dirs: map[string]*node{}, files: map[string]Entry{}}
	for p, e := range flat {
		parts := strings.Split(p, "/")
		n := root
		for _, d := range parts[:len(parts)-1] {
			c := n.dirs[d]
			if c == nil {
				c = &node{dirs: map[string]*node{}, files: map[string]Entry{}}
				n.dirs[d] = c
			}
			n = c
		}
		n.files[parts[len(parts)-1]] = e
	}
	var write func(n *node) (Hash, error)
	write = func(n *node) (Hash, error) {
		t := tree{}
		names := make([]string, 0, len(n.dirs))
		for k := range n.dirs {
			names = append(names, k)
		}
		sort.Strings(names)
		for _, k := range names {
			h, err := write(n.dirs[k])
			if err != nil {
				return Hash{}, err
			}
			t.Dirs = append(t.Dirs, dirEnt{k, h})
		}
		names = names[:0]
		for k := range n.files {
			names = append(names, k)
		}
		sort.Strings(names)
		for _, k := range names {
			t.Files = append(t.Files, fileEnt{k, n.files[k]})
		}
		b, _ := json.Marshal(t)
		h, _, err := r.S.Put(b)
		return h, err
	}
	return write(root)
}

type DirItem struct {
	Name string `json:"name"`
	Dir  bool   `json:"dir"`
	Size int64  `json:"size"`
	Mode uint32 `json:"mode,omitempty"`
}

// ListDir lists one folder of a tree. path "" is the root.
func (r *Repo) ListDir(th Hash, path string) ([]DirItem, error) {
	h, err := r.dirHash(th, path)
	if err != nil {
		return nil, err
	}
	t, err := r.getTree(h)
	if err != nil {
		return nil, err
	}
	var out []DirItem
	for _, d := range t.Dirs {
		out = append(out, DirItem{Name: d.N, Dir: true})
	}
	for _, f := range t.Files {
		out = append(out, DirItem{Name: f.N, Size: f.Size, Mode: f.Mode})
	}
	return out, nil
}

func (r *Repo) dirHash(th Hash, path string) (Hash, error) {
	h := th
	if path == "" {
		return h, nil
	}
	for _, part := range strings.Split(path, "/") {
		t, err := r.getTree(h)
		if err != nil {
			return h, err
		}
		found := false
		for _, d := range t.Dirs {
			if d.N == part {
				h, found = d.H, true
				break
			}
		}
		if !found {
			return h, fmt.Errorf("no folder %q", path)
		}
	}
	return h, nil
}

// Lookup finds a file entry by path in a tree.
func (r *Repo) Lookup(th Hash, path string) (Entry, bool) {
	dir, name := "", path
	if i := strings.LastIndex(path, "/"); i >= 0 {
		dir, name = path[:i], path[i+1:]
	}
	h, err := r.dirHash(th, dir)
	if err != nil {
		return Entry{}, false
	}
	t, err := r.getTree(h)
	if err != nil {
		return Entry{}, false
	}
	for _, f := range t.Files {
		if f.N == name {
			return f.Entry, true
		}
	}
	return Entry{}, false
}

// ReadEntry returns the full content of a stored file.
func (r *Repo) ReadEntry(e Entry) ([]byte, error) {
	var buf bytes.Buffer
	buf.Grow(int(e.Size))
	for _, c := range e.Chunks {
		b, err := r.S.Get(c)
		if err != nil {
			return nil, err
		}
		buf.Write(b)
	}
	return buf.Bytes(), nil
}

// NewEntry stores data as chunks and returns the file entry for it.
func (r *Repo) NewEntry(data []byte, mode uint32) (Entry, error) {
	e := Entry{Mode: mode, Size: int64(len(data))}
	err := store.ChunkBytes(data, func(c []byte) error {
		h, _, err := r.S.Put(c)
		e.Chunks = append(e.Chunks, h)
		return err
	})
	return e, err
}

// SamePath reports whether a file or folder is identical in two trees.
func (r *Repo) SamePath(a, b Hash, p string) bool {
	ea, oka := r.Lookup(a, p)
	eb, okb := r.Lookup(b, p)
	if oka || okb {
		return oka == okb && ea.Equal(eb)
	}
	// a folder: its tree object holds the content addresses of everything below it, so equal hashes mean
	// equal contents. This is much cheaper than flattening both subtrees for every commit.
	ha, erra := r.dirHash(a, p)
	hb, errb := r.dirHash(b, p)
	if erra != nil || errb != nil {
		return erra != nil && errb != nil // missing from both: unchanged, not "changed"
	}
	return ha == hb
}

// TreeChild is one direct child of a folder: a file entry or the hash of a sub-folder's tree.
type TreeChild struct {
	Name  string
	Dir   bool
	Hash  Hash
	Entry Entry
}

// Same reports whether two listings of the same name point at identical content.
func (c TreeChild) Same(o TreeChild) bool {
	if c.Dir != o.Dir {
		return false
	}
	if c.Dir {
		return c.Hash == o.Hash
	}
	return c.Entry.Equal(o.Entry)
}

// Children lists the direct children of a folder in a tree, keyed by name. It lets a caller compare
// one folder between two moments without walking everything below it.
func (r *Repo) Children(th Hash, path string) (map[string]TreeChild, error) {
	h, err := r.dirHash(th, path)
	if err != nil {
		return nil, err
	}
	t, err := r.getTree(h)
	if err != nil {
		return nil, err
	}
	out := make(map[string]TreeChild, len(t.Dirs)+len(t.Files))
	for _, d := range t.Dirs {
		out[d.N] = TreeChild{Name: d.N, Dir: true, Hash: d.H}
	}
	for _, f := range t.Files {
		out[f.N] = TreeChild{Name: f.N, Entry: f.Entry}
	}
	return out, nil
}

func (r *Repo) CommitFlat(h Hash) (map[string]Entry, error) {
	c, err := r.GetCommit(h)
	if err != nil {
		return nil, err
	}
	return r.Flatten(c.Tree)
}

func (r *Repo) HeadFlat() (map[string]Entry, error) {
	_, h, ok := r.Head()
	if !ok {
		return map[string]Entry{}, nil
	}
	return r.CommitFlat(h)
}

// ---- working tree snapshot ----

type cacheEnt struct {
	Size, MT int64
	Mode     uint32
	Chunks   []Hash
}

func (r *Repo) cachePath() string { return filepath.Join(r.Dir, "statcache") }

func (r *Repo) loadCache() map[string]cacheEnt {
	m := map[string]cacheEnt{}
	if f, err := os.Open(r.cachePath()); err == nil {
		defer f.Close()
		if gob.NewDecoder(f).Decode(&m) != nil {
			m = map[string]cacheEnt{}
		}
	}
	return m
}

func (r *Repo) saveCache(m map[string]cacheEnt) {
	var buf bytes.Buffer
	if gob.NewEncoder(&buf).Encode(m) == nil {
		atomicWrite(r.cachePath(), buf.Bytes())
	}
}

func (r *Repo) Matcher() *ignore.Matcher {
	b, _ := os.ReadFile(filepath.Join(r.Root, ".pryremove"))
	return ignore.Parse(string(b))
}

type finfo struct {
	rel, abs string
	size, mt int64
	mode     uint32
}

func (r *Repo) scan(m *ignore.Matcher) ([]finfo, error) {
	var out []finfo
	err := filepath.WalkDir(r.Root, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if p == r.Root {
			return nil
		}
		rel, _ := filepath.Rel(r.Root, p)
		rel = filepath.ToSlash(rel)
		if d.IsDir() {
			if m.Match(rel, true) {
				return filepath.SkipDir
			}
			return nil
		}
		if !d.Type().IsRegular() || m.Match(rel, false) {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		mode := uint32(0o644)
		if info.Mode().Perm()&0o111 != 0 {
			mode = 0o755
		}
		out = append(out, finfo{rel, p, info.Size(), info.ModTime().UnixNano(), mode})
		return nil
	})
	return out, err
}

func (r *Repo) hashFile(abs string, size int64) ([]Hash, int64, error) {
	var chunks []Hash
	var total int64
	put := func(c []byte) error {
		h, _, err := r.S.Put(c)
		chunks = append(chunks, h)
		total += int64(len(c))
		return err
	}
	if size <= 8<<20 {
		b, err := os.ReadFile(abs)
		if err != nil {
			return nil, 0, err
		}
		return chunks, int64(len(b)), store.ChunkBytes(b, func(c []byte) error { return put(c) })
	}
	f, err := os.Open(abs)
	if err != nil {
		return nil, 0, err
	}
	defer f.Close()
	err = store.ChunkReader(f, put)
	return chunks, total, err
}

// Snapshot captures the working tree (minus .pryremove matches) into the store.
func (r *Repo) Snapshot() (map[string]Entry, error) {
	files, err := r.scan(r.Matcher())
	if err != nil {
		return nil, err
	}
	cache := r.loadCache()
	next := make(map[string]cacheEnt, len(files))
	out := make(map[string]Entry, len(files))
	var todo []finfo
	for _, f := range files {
		if c, ok := cache[f.rel]; ok && c.Size == f.size && c.MT == f.mt && c.Mode == f.mode {
			out[f.rel] = Entry{Mode: c.Mode, Size: c.Size, Chunks: c.Chunks}
			next[f.rel] = c
			continue
		}
		todo = append(todo, f)
	}
	var mu sync.Mutex
	var firstErr error
	jobs := make(chan finfo)
	var wg sync.WaitGroup
	// opening files is latency-bound (antivirus, network drives), so oversubscribe the CPUs
	for i := 0; i < max(8, runtime.NumCPU()*4); i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for f := range jobs {
				chunks, n, err := r.hashFile(f.abs, f.size)
				mu.Lock()
				if err != nil {
					if firstErr == nil {
						firstErr = fmt.Errorf("can't read %s (is another program using it? close it or add it to .pryremove): %w", f.rel, err)
					}
				} else {
					out[f.rel] = Entry{Mode: f.mode, Size: n, Chunks: chunks}
					if time.Since(time.Unix(0, f.mt)) > 2*time.Second && n == f.size {
						next[f.rel] = cacheEnt{n, f.mt, f.mode, chunks}
					}
				}
				mu.Unlock()
			}
		}()
	}
	for _, f := range todo {
		jobs <- f
	}
	close(jobs)
	wg.Wait()
	if firstErr != nil {
		return nil, firstErr
	}
	if err := r.S.Flush(); err != nil {
		return nil, err
	}
	r.saveCache(next)
	return out, nil
}

// ---- working tree writes ----

func (r *Repo) abs(rel string) string { return filepath.Join(r.Root, filepath.FromSlash(rel)) }

func (r *Repo) writeEntry(rel string, e Entry) error {
	p := r.abs(rel)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	f, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, os.FileMode(e.Mode))
	if err != nil {
		return err
	}
	for _, c := range e.Chunks {
		b, err := r.S.Get(c)
		if err != nil {
			f.Close()
			return fmt.Errorf("%s: %w", rel, err)
		}
		if _, err := f.Write(b); err != nil {
			f.Close()
			return err
		}
	}
	if err := f.Close(); err != nil {
		return err
	}
	os.Chmod(p, os.FileMode(e.Mode))
	return nil
}

func (r *Repo) pruneDirs(rel string) {
	d := filepath.Dir(r.abs(rel))
	for d != r.Root && strings.HasPrefix(d, r.Root) {
		if os.Remove(d) != nil {
			return
		}
		d = filepath.Dir(d)
	}
}

// applyTree makes the working tree match `to`. cur is what is on disk now, tracked is
// what pry owns (only those files may be deleted), extra are conflict files to write verbatim.
func (r *Repo) applyTree(cur, tracked, to map[string]Entry, extra map[string][]byte) error {
	for p := range tracked {
		if _, keep := to[p]; !keep {
			if _, onDisk := cur[p]; onDisk {
				if err := os.Remove(r.abs(p)); err != nil && !os.IsNotExist(err) {
					return err
				}
				r.pruneDirs(p)
			}
		}
	}
	cache := r.loadCache()
	var paths []string
	for p := range to {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	for _, p := range paths {
		e := to[p]
		if c, ok := cur[p]; ok && c.Equal(e) {
			continue
		}
		if err := r.writeEntry(p, e); err != nil {
			return err
		}
		if st, err := os.Stat(r.abs(p)); err == nil {
			cache[p] = cacheEnt{e.Size, st.ModTime().UnixNano(), e.Mode, e.Chunks}
		}
	}
	for p, b := range extra {
		delete(cache, p)
		if err := os.MkdirAll(filepath.Dir(r.abs(p)), 0o755); err != nil {
			return err
		}
		if err := os.WriteFile(r.abs(p), b, 0o644); err != nil {
			return err
		}
	}
	r.saveCache(cache)
	return nil
}

type Change struct {
	Path string `json:"path"`
	Kind byte   `json:"kind"` // 'A' new, 'M' modified, 'D' removed
}

func DiffFlat(old, new map[string]Entry) []Change {
	var out []Change
	for p, e := range new {
		if o, ok := old[p]; !ok {
			out = append(out, Change{p, 'A'})
		} else if !o.Equal(e) {
			out = append(out, Change{p, 'M'})
		}
	}
	for p := range old {
		if _, ok := new[p]; !ok {
			out = append(out, Change{p, 'D'})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	return out
}

// IsBinary applies the usual heuristic: a NUL byte near the start.
func IsBinary(b []byte) bool {
	if len(b) > 8000 {
		b = b[:8000]
	}
	return bytes.IndexByte(b, 0) >= 0
}

var _ = io.EOF
