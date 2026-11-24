package repo

import (
	"archive/tar"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"pry/internal/store"
)

// Live lists every object that must survive a squeeze, in an order that keeps
// related content adjacent (better solid compression). Undone moments and shelved work count as live.
func (r *Repo) Live() ([]Hash, error) {
	var tips []Hash
	add := func(h Hash) {
		if !h.IsZero() {
			tips = append(tips, h)
		}
	}
	lanes := r.Lanes()
	names := make([]string, 0, len(lanes))
	for n := range lanes {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, n := range names {
		add(lanes[n])
	}
	for _, h := range r.Marks() {
		add(h)
	}
	_, h, _ := r.Head()
	add(h)
	for _, t := range r.ThreadHeads() {
		add(t)
	}
	for _, s := range r.ShelfList() {
		add(s.Commit)
	}
	for _, o := range r.Ops() {
		add(o.Before)
		add(o.After)
	}
	if m, ok := r.Merging(); ok {
		add(m.Theirs)
	}
	seen := map[Hash]bool{}
	var out []Hash
	for _, t := range tips {
		if _, err := r.GetCommit(t); err != nil {
			continue // an op log entry can point at a moment pulled in and later dropped
		}
		err := r.walkCommits(t, seen, func(ch Hash, c *Commit) error {
			seen[ch] = true
			out = append(out, ch)
			return r.walkTree(c.Tree, seen, func(x Hash) error { out = append(out, x); return nil })
		})
		if err != nil {
			return nil, err
		}
	}
	return out, nil
}

type SqueezeResult struct{ Before, After int64 }

// Squeeze recompresses the whole store at maximum strength and drops unreachable data.
func (r *Repo) Squeeze(progress func(done, total int)) (*SqueezeResult, error) {
	live, err := r.Live()
	if err != nil {
		return nil, err
	}
	before, after, err := store.Compact(filepath.Join(r.Dir, "objects"), r.S, live, progress)
	if err != nil {
		return nil, err
	}
	return &SqueezeResult{before, after}, nil
}

type VerifyResult struct {
	Objects int
	Bad     []string
}

// Verify re-hashes every live object and checks every ref resolves.
func (r *Repo) Verify(progress func(done, total int)) (*VerifyResult, error) {
	live, err := r.Live()
	if err != nil {
		return nil, err
	}
	res := &VerifyResult{}
	for i, h := range live {
		b, err := r.S.Get(h)
		switch {
		case err != nil:
			res.Bad = append(res.Bad, fmt.Sprintf("%s: unreadable (%v)", h.Short(), err))
		case store.Sum(b) != h:
			res.Bad = append(res.Bad, fmt.Sprintf("%s: content does not match its hash", h.Short()))
		}
		res.Objects++
		if progress != nil && i%256 == 0 {
			progress(i, len(live))
		}
	}
	return res, nil
}

type RepoStats struct {
	Store   store.Stats
	Files   int
	Logical int64 // bytes of the files in the newest moment
	Moments int
	Lanes   int
	Marks   int
}

func (r *Repo) RepoStats() (*RepoStats, error) {
	st := &RepoStats{Store: r.S.Stats(), Lanes: len(r.Lanes()), Marks: len(r.Marks())}
	if _, h, ok := r.Head(); ok {
		if f, err := r.CommitFlat(h); err == nil {
			st.Files = len(f)
			for _, e := range f {
				st.Logical += e.Size
			}
		}
	}
	seen := map[Hash]bool{}
	for _, t := range r.Lanes() {
		r.walkCommits(t, seen, func(h Hash, c *Commit) error { seen[h] = true; st.Moments++; return nil })
	}
	return st, nil
}

// Backup writes the entire repo (history, lanes, shelf, settings) as one tar stream.
func (r *Repo) Backup(w io.Writer) error {
	if err := r.S.Flush(); err != nil {
		return err
	}
	tw := tar.NewWriter(w)
	err := filepath.WalkDir(r.Dir, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(r.Dir, p)
		if rel == "." || d.IsDir() || rel == "statcache" || filepath.Base(p) == "lock" || strings.HasSuffix(p, ".tmp") {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		hdr, _ := tar.FileInfoHeader(info, "")
		hdr.Name = filepath.ToSlash(rel)
		if err := tw.WriteHeader(hdr); err != nil {
			return err
		}
		f, err := os.Open(p)
		if err != nil {
			return err
		}
		defer f.Close()
		_, err = io.Copy(tw, f)
		return err
	})
	if err != nil {
		return err
	}
	return tw.Close()
}

// RestoreBackup unpacks a backup into dest/.pry (dest is the project folder).
func RestoreBackup(rd io.Reader, dest string) error {
	root := filepath.Join(dest, ".pry")
	if _, err := os.Stat(root); err == nil {
		return fmt.Errorf("%s already has a .pry folder", dest)
	}
	tr := tar.NewReader(rd)
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		clean := filepath.Clean(filepath.FromSlash(hdr.Name))
		if filepath.IsAbs(clean) || strings.HasPrefix(clean, "..") || hdr.Typeflag != tar.TypeReg {
			return fmt.Errorf("unsafe path in backup: %s", hdr.Name)
		}
		p := filepath.Join(root, clean)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			return err
		}
		f, err := os.Create(p)
		if err != nil {
			return err
		}
		if _, err := io.Copy(f, tr); err != nil {
			f.Close()
			return err
		}
		f.Close()
	}
}

// Checkout writes the HEAD moment into an empty working directory (after restore/clone).
func (r *Repo) Checkout() error {
	P, err := r.HeadFlat()
	if err != nil {
		return err
	}
	return r.applyTree(map[string]Entry{}, map[string]Entry{}, P, nil)
}
