// Package repo is pry's version-control engine: lanes (branches), moments (commits),
// shelf (stash), undo, merge and sync - all on top of the compressed object store.
package repo

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/klauspost/compress/zstd"

	"pry/internal/store"
)

type Hash = store.Hash

const FormatName = "pry1"

type Config struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Remote   string `json:"remote,omitempty"`
	AutoPush bool   `json:"autopush,omitempty"`
	Deploy   string `json:"deploy,omitempty"` // where `pry push <url>` last sent this project (a free deployment)
}

type Repo struct {
	Root string // working directory; empty for bare (server-side) repos
	Dir  string // the .pry directory (or the bare repo dir)
	S    *store.Store
	Cfg  Config

	Author, Email string // identity stamped on new moments

	mu    sync.Mutex
	trees map[Hash]*tree
	cmts  map[Hash]*Commit
}

type Commit struct {
	Tree    Hash   `json:"tree"`
	Parents []Hash `json:"parents,omitempty"`
	Author  string `json:"author"`
	Email   string `json:"email,omitempty"`
	Time    int64  `json:"time"`
	Msg     string `json:"msg"`
}

var laneRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._/-]*$`)

func ValidName(n string) error {
	if !laneRe.MatchString(n) || strings.Contains(n, "..") || strings.HasSuffix(n, "/") || strings.HasSuffix(n, ".lock") || strings.Contains(n, "//") {
		return fmt.Errorf("invalid name %q (letters, digits, . _ - / only)", n)
	}
	return nil
}

func RandID(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return hex.EncodeToString(b)
}

func atomicWrite(path string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	tmp := path + "." + RandID(4) + ".tmp"
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func open(root, dir string) (*Repo, error) {
	store.Recover(filepath.Join(dir, "objects"))
	s, err := store.Open(filepath.Join(dir, "objects"), zstd.SpeedDefault, 4<<20)
	if err != nil {
		return nil, err
	}
	r := &Repo{Root: root, Dir: dir, S: s, trees: map[Hash]*tree{}, cmts: map[Hash]*Commit{}}
	if b, err := os.ReadFile(filepath.Join(dir, "config.json")); err == nil {
		json.Unmarshal(b, &r.Cfg)
	}
	return r, nil
}

// Init creates a working repo in root.
func Init(root, name string) (*Repo, error) {
	dir := filepath.Join(root, ".pry")
	if _, err := os.Stat(filepath.Join(dir, "format")); err == nil {
		return nil, errors.New("already a pry repo here")
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	atomicWrite(filepath.Join(dir, "format"), []byte(FormatName+"\n"))
	atomicWrite(filepath.Join(dir, "HEAD"), []byte("lane:main\n"))
	r, err := open(root, dir)
	if err != nil {
		return nil, err
	}
	r.Cfg = Config{ID: RandID(8), Name: name}
	return r, r.SaveConfig()
}

// InitBare creates a server-side repo (no working directory) at dir.
func InitBare(dir, name string) (*Repo, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	atomicWrite(filepath.Join(dir, "format"), []byte(FormatName+"\n"))
	atomicWrite(filepath.Join(dir, "HEAD"), []byte("lane:main\n"))
	r, err := open("", dir)
	if err != nil {
		return nil, err
	}
	r.Cfg = Config{ID: RandID(8), Name: name}
	return r, r.SaveConfig()
}

func OpenBare(dir string) (*Repo, error) {
	if _, err := os.Stat(filepath.Join(dir, "format")); err != nil {
		return nil, fmt.Errorf("%s is not a pry repo", dir)
	}
	return open("", dir)
}

// Find walks up from start looking for a .pry directory.
func Find(start string) (*Repo, error) {
	d, _ := filepath.Abs(start)
	for {
		if _, err := os.Stat(filepath.Join(d, ".pry", "format")); err == nil {
			return open(d, filepath.Join(d, ".pry"))
		}
		p := filepath.Dir(d)
		if p == d {
			return nil, errors.New("not inside a pry project (run `pry init` first)")
		}
		d = p
	}
}

func (r *Repo) Close() error { return r.S.Close() }

func (r *Repo) SaveConfig() error {
	b, _ := json.MarshalIndent(r.Cfg, "", "  ")
	return atomicWrite(filepath.Join(r.Dir, "config.json"), b)
}

// ---- refs ----

func (r *Repo) refPath(kind, name string) string {
	return filepath.Join(r.Dir, kind, filepath.FromSlash(name))
}

func (r *Repo) readRef(kind, name string) (Hash, bool) {
	b, err := os.ReadFile(r.refPath(kind, name))
	if err != nil {
		return Hash{}, false
	}
	h, err := store.Parse(strings.TrimSpace(string(b)))
	return h, err == nil
}

func (r *Repo) writeRef(kind, name string, h Hash) error {
	return atomicWrite(r.refPath(kind, name), []byte(h.String()+"\n"))
}

func (r *Repo) listRefs(kind string) map[string]Hash {
	out := map[string]Hash{}
	base := filepath.Join(r.Dir, kind)
	filepath.WalkDir(base, func(p string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() || strings.HasSuffix(p, ".tmp") {
			return nil
		}
		rel, _ := filepath.Rel(base, p)
		if h, ok := r.readRef(kind, filepath.ToSlash(rel)); ok {
			out[filepath.ToSlash(rel)] = h
		}
		return nil
	})
	return out
}

func (r *Repo) Lanes() map[string]Hash { return r.listRefs("lanes") }
func (r *Repo) Marks() map[string]Hash { return r.listRefs("marks") }

func (r *Repo) LaneTip(name string) (Hash, bool) { return r.readRef("lanes", name) }

func (r *Repo) SetLane(name string, h Hash) error {
	if err := ValidName(name); err != nil {
		return err
	}
	return r.writeRef("lanes", name, h)
}

func (r *Repo) DeleteLane(name string) error {
	err := os.Remove(r.refPath("lanes", name))
	if err != nil {
		return fmt.Errorf("no lane %q", name)
	}
	return nil
}

func (r *Repo) SetMark(name string, h Hash) error {
	if err := ValidName(name); err != nil {
		return err
	}
	return r.writeRef("marks", name, h)
}

func (r *Repo) DeleteMark(name string) error {
	if os.Remove(r.refPath("marks", name)) != nil {
		return fmt.Errorf("no mark %q", name)
	}
	return nil
}

// Head returns the current lane ("" if detached) and the commit hash it points at.
func (r *Repo) Head() (lane string, h Hash, ok bool) {
	b, _ := os.ReadFile(filepath.Join(r.Dir, "HEAD"))
	s := strings.TrimSpace(string(b))
	if strings.HasPrefix(s, "lane:") {
		lane = strings.TrimPrefix(s, "lane:")
		h, ok = r.LaneTip(lane)
		return
	}
	if strings.HasPrefix(s, "commit:") {
		var err error
		h, err = store.Parse(strings.TrimPrefix(s, "commit:"))
		return "", h, err == nil
	}
	return "main", Hash{}, false
}

func (r *Repo) SetHeadLane(lane string) error {
	return atomicWrite(filepath.Join(r.Dir, "HEAD"), []byte("lane:"+lane+"\n"))
}
func (r *Repo) SetHeadCommit(h Hash) error {
	return atomicWrite(filepath.Join(r.Dir, "HEAD"), []byte("commit:"+h.String()+"\n"))
}

// moveHead points the current lane (or detached HEAD) at h.
func (r *Repo) moveHead(h Hash) error {
	lane, _, _ := r.Head()
	if lane == "" {
		return r.SetHeadCommit(h)
	}
	return r.SetLane(lane, h)
}

// ---- commits ----

func (r *Repo) PutCommit(c *Commit) (Hash, error) {
	b, _ := json.Marshal(c)
	h, _, err := r.S.Put(b)
	return h, err
}

func (r *Repo) GetCommit(h Hash) (*Commit, error) {
	r.mu.Lock()
	if c, ok := r.cmts[h]; ok {
		r.mu.Unlock()
		return c, nil
	}
	r.mu.Unlock()
	b, err := r.S.Get(h)
	if err != nil {
		return nil, fmt.Errorf("moment %s: %w", h.Short(), err)
	}
	c := &Commit{}
	if err := json.Unmarshal(b, c); err != nil {
		return nil, fmt.Errorf("%s is not a moment", h.Short())
	}
	r.mu.Lock()
	r.cmts[h] = c
	r.mu.Unlock()
	return c, nil
}

// Resolve turns a lane, mark, hash prefix, HEAD, or any of those with ~N into a commit hash.
func (r *Repo) Resolve(spec string) (Hash, error) {
	back := 0
	if i := strings.LastIndex(spec, "~"); i >= 0 {
		fmt.Sscanf(spec[i+1:], "%d", &back)
		if spec[i+1:] == "" {
			back = 1
		}
		spec = spec[:i]
	}
	var h Hash
	found := false
	if len(spec) == 64 {
		if p, err := store.Parse(spec); err == nil {
			if _, err := r.GetCommit(p); err == nil {
				h, found = p, true
			}
		}
	}
	switch {
	case found:
	case spec == "" || strings.EqualFold(spec, "HEAD") || spec == "@":
		_, h, found = r.Head()
	default:
		if t, ok := r.LaneTip(spec); ok {
			h, found = t, true
		} else if t, ok := r.readRef("marks", spec); ok {
			h, found = t, true
		} else if len(spec) >= 4 && isHex(spec) {
			var cands []Hash
			for _, c := range r.S.Prefix(strings.ToLower(spec)) {
				if _, err := r.GetCommit(c); err == nil {
					cands = append(cands, c)
				}
			}
			if len(cands) > 1 {
				return h, fmt.Errorf("%q is ambiguous", spec)
			}
			if len(cands) == 1 {
				h, found = cands[0], true
			}
		}
	}
	if !found {
		return h, fmt.Errorf("can't find %q (not a lane, mark or moment id)", spec)
	}
	for ; back > 0; back-- {
		c, err := r.GetCommit(h)
		if err != nil {
			return h, err
		}
		if len(c.Parents) == 0 {
			return h, errors.New("history is shorter than that")
		}
		h = c.Parents[0]
	}
	return h, nil
}

func isHex(s string) bool {
	for _, c := range strings.ToLower(s) {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

// History lists commits reachable from start, newest first (by time), up to limit (0 = all).
func (r *Repo) History(start Hash, limit int) ([]Hash, error) {
	seen := map[Hash]bool{start: true}
	queue := []Hash{start}
	var out []Hash
	for len(queue) > 0 {
		sort.SliceStable(queue, func(i, j int) bool {
			a, _ := r.GetCommit(queue[i])
			b, _ := r.GetCommit(queue[j])
			if a == nil || b == nil {
				return false
			}
			return a.Time > b.Time
		})
		h := queue[0]
		queue = queue[1:]
		c, err := r.GetCommit(h)
		if err != nil {
			return out, err
		}
		out = append(out, h)
		if limit > 0 && len(out) >= limit {
			break
		}
		for _, p := range c.Parents {
			if !seen[p] {
				seen[p] = true
				queue = append(queue, p)
			}
		}
	}
	return out, nil
}

func (r *Repo) Ancestors(h Hash) (map[Hash]bool, error) {
	seen := map[Hash]bool{h: true}
	st := []Hash{h}
	for len(st) > 0 {
		x := st[len(st)-1]
		st = st[:len(st)-1]
		c, err := r.GetCommit(x)
		if err != nil {
			return nil, err
		}
		for _, p := range c.Parents {
			if !seen[p] {
				seen[p] = true
				st = append(st, p)
			}
		}
	}
	return seen, nil
}

func (r *Repo) IsAncestor(a, b Hash) (bool, error) {
	set, err := r.Ancestors(b)
	return set[a], err
}

func (r *Repo) MergeBase(a, b Hash) (Hash, bool) {
	anc, err := r.Ancestors(a)
	if err != nil {
		return Hash{}, false
	}
	seen := map[Hash]bool{b: true}
	q := []Hash{b}
	for len(q) > 0 {
		x := q[0]
		q = q[1:]
		if anc[x] {
			return x, true
		}
		c, err := r.GetCommit(x)
		if err != nil {
			return Hash{}, false
		}
		for _, p := range c.Parents {
			if !seen[p] {
				seen[p] = true
				q = append(q, p)
			}
		}
	}
	return Hash{}, false
}

// ---- operation log (powers `pry undo`) ----

type Op struct {
	ID     string `json:"id"`
	Time   int64  `json:"time"`
	Kind   string `json:"kind"`
	Desc   string `json:"desc"`
	Lane   string `json:"lane"`
	Before Hash   `json:"before"`
	After  Hash   `json:"after"`
	Undo   string `json:"undo,omitempty"` // set on an undo record: the op it reverted
}

func (r *Repo) logOp(kind, desc string, before, after Hash) {
	lane, _, _ := r.Head()
	op := Op{ID: RandID(3), Time: time.Now().Unix(), Kind: kind, Desc: desc, Lane: lane, Before: before, After: after}
	b, _ := json.Marshal(op)
	f, err := os.OpenFile(filepath.Join(r.Dir, "oplog"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err == nil {
		f.Write(append(b, '\n'))
		f.Close()
	}
}

func (r *Repo) Ops() []Op {
	b, _ := os.ReadFile(filepath.Join(r.Dir, "oplog"))
	var out []Op
	for _, l := range strings.Split(string(b), "\n") {
		var o Op
		if json.Unmarshal([]byte(l), &o) == nil && o.ID != "" {
			out = append(out, o)
		}
	}
	return out
}
