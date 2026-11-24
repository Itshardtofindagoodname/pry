package repo

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"

	"pry/internal/store"
)

// Obj is one stored object on the wire.
type Obj struct {
	H    Hash
	Data []byte
}

type Refs struct {
	Lanes   map[string]Hash `json:"lanes"`
	Marks   map[string]Hash `json:"marks"`
	Default string          `json:"default"`
}

// Backend is anything pry can push to / pull from: a local repo directory or an HTTP server.
type Backend interface {
	Refs() (*Refs, error)
	Missing([]Hash) ([]Hash, error)
	PutObjects([]Obj) error
	GetObjects([]Hash) ([]Obj, error)
	UpdateRef(kind, name string, old, new Hash, force bool) error
	GetMeta() (*Meta, error)
	SetMeta(*Meta) error
}

var refMu sync.Mutex

func (r *Repo) Refs() (*Refs, error) {
	m, _ := r.GetMeta()
	return &Refs{Lanes: r.Lanes(), Marks: r.Marks(), Default: m.DefaultLane}, nil
}

func (r *Repo) Missing(hs []Hash) ([]Hash, error) {
	var out []Hash
	for _, h := range hs {
		if !r.S.Has(h) {
			out = append(out, h)
		}
	}
	return out, nil
}

func (r *Repo) PutObjects(objs []Obj) error {
	for _, o := range objs {
		if store.Sum(o.Data) != o.H {
			return fmt.Errorf("object %s failed its integrity check", o.H.Short())
		}
		if _, err := r.S.PutHash(o.H, o.Data); err != nil {
			return err
		}
	}
	return r.S.Flush()
}

func (r *Repo) GetObjects(hs []Hash) ([]Obj, error) {
	out := make([]Obj, 0, len(hs))
	for _, h := range hs {
		b, err := r.S.Get(h)
		if err != nil {
			return nil, fmt.Errorf("object %s: %w", h.Short(), err)
		}
		out = append(out, Obj{h, b})
	}
	return out, nil
}

// walkTree visits a tree and everything beneath it once (seen is shared across calls).
// seen[h] == true: h was walked as a folder; present but false: h was only reported (as a chunk), so it must still
// be walked if it later shows up as a folder. fn runs once per hash either way.
func (r *Repo) walkTree(th Hash, seen map[Hash]bool, fn func(Hash) error) error {
	walked, reported := seen[th]
	if walked {
		return nil
	}
	seen[th] = true
	if !reported {
		if err := fn(th); err != nil {
			return err
		}
	}
	t, err := r.getTree(th)
	if err != nil {
		return err
	}
	for _, d := range t.Dirs {
		if err := r.walkTree(d.H, seen, fn); err != nil {
			return err
		}
	}
	for _, f := range t.Files {
		for _, c := range f.Chunks {
			if _, ok := seen[c]; !ok {
				seen[c] = false
				if err := fn(c); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

// isMeta reports whether h is a commit or folder already seen by this repo handle (walking caches them).
func (r *Repo) isMeta(h Hash) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, ok := r.cmts[h]; ok {
		return true
	}
	_, ok := r.trees[h]
	return ok
}

// walkCommits visits commits reachable from start, skipping anything in stop.
func (r *Repo) walkCommits(start Hash, stop map[Hash]bool, fn func(Hash, *Commit) error) error {
	seen := map[Hash]bool{}
	st := []Hash{start}
	for len(st) > 0 {
		h := st[len(st)-1]
		st = st[:len(st)-1]
		if seen[h] || stop[h] {
			continue
		}
		seen[h] = true
		c, err := r.GetCommit(h)
		if err != nil {
			return err
		}
		if err := fn(h, c); err != nil {
			return err
		}
		st = append(st, c.Parents...)
	}
	return nil
}

// verifyClosure makes sure everything a new ref would expose is really present.
func (r *Repo) verifyClosure(tip, old Hash) error {
	var stop map[Hash]bool
	if !old.IsZero() {
		if a, err := r.Ancestors(old); err == nil {
			stop = a
		}
	}
	seen := map[Hash]bool{}
	return r.walkCommits(tip, stop, func(h Hash, c *Commit) error {
		return r.walkTree(c.Tree, seen, func(x Hash) error {
			if !r.S.Has(x) {
				return fmt.Errorf("incomplete upload: object %s is missing", x.Short())
			}
			return nil
		})
	})
}

func (r *Repo) UpdateRef(kind, name string, old, new Hash, force bool) error {
	if kind != "lanes" && kind != "marks" {
		return errors.New("bad ref kind")
	}
	if err := ValidName(name); err != nil {
		return err
	}
	refMu.Lock()
	defer refMu.Unlock()
	cur, _ := r.readRef(kind, name)
	if new.IsZero() {
		if cur != old && !force {
			return errors.New("ref changed while you were working; retry")
		}
		return os.Remove(r.refPath(kind, name))
	}
	if cur != old && !force {
		return fmt.Errorf("%s %q moved on the remote (it is not at %s); pull first", strings.TrimSuffix(kind, "s"), name, old.Short())
	}
	if _, err := r.GetCommit(new); err != nil {
		return fmt.Errorf("target moment is missing: %w", err)
	}
	if kind == "lanes" && !cur.IsZero() && !force {
		if ok, err := r.IsAncestor(cur, new); err != nil || !ok {
			return fmt.Errorf("lane %q would lose moments (not a fast-forward); pull and join first, or push --force", name)
		}
	}
	if err := r.verifyClosure(new, cur); err != nil {
		return err
	}
	return r.writeRef(kind, name, new)
}

// ---- push ----

type PushOpts struct {
	Lanes    []string // empty: just the current lane
	All      bool
	Force    bool
	Progress func(string)
}

type PushResult struct {
	Lanes   []string // human lines
	Objects int
	Bytes   int64
}

func (o *PushOpts) say(f string, a ...any) {
	if o.Progress != nil {
		o.Progress(fmt.Sprintf(f, a...))
	}
}

func (r *Repo) Push(rem Backend, o PushOpts) (*PushResult, error) {
	refs, err := rem.Refs()
	if err != nil {
		return nil, err
	}
	local := r.Lanes()
	var lanes []string
	switch {
	case o.All:
		for n := range local {
			lanes = append(lanes, n)
		}
	case len(o.Lanes) > 0:
		lanes = o.Lanes
	default:
		l, _, ok := r.Head()
		if l == "" || !ok {
			return nil, errors.New("nothing to push: save a moment on a lane first")
		}
		lanes = []string{l}
	}
	sort.Strings(lanes)
	type target struct {
		kind, name string
		tip, rtip  Hash
	}
	var targets []target
	res := &PushResult{}
	for _, n := range lanes {
		tip, ok := local[n]
		if !ok {
			return nil, fmt.Errorf("no lane %q", n)
		}
		targets = append(targets, target{"lanes", n, tip, refs.Lanes[n]})
	}
	for n, tip := range r.Marks() {
		if rt, ok := refs.Marks[n]; !ok || (rt != tip && o.Force) {
			targets = append(targets, target{"marks", n, tip, rt})
		}
	}
	seen := map[Hash]bool{}
	var send []Hash
	for _, t := range targets {
		if t.tip == t.rtip {
			res.Lanes = append(res.Lanes, fmt.Sprintf("%s is already up to date", t.name))
			continue
		}
		var stop map[Hash]bool
		if !t.rtip.IsZero() && t.kind == "lanes" {
			if _, err := r.GetCommit(t.rtip); err == nil {
				if ok, _ := r.IsAncestor(t.rtip, t.tip); ok {
					stop, _ = r.Ancestors(t.rtip)
				} else if !o.Force {
					return nil, fmt.Errorf("the remote's %q has moments you don't have: `pry pull` first (or push --force)", t.name)
				}
			} else if !o.Force {
				return nil, fmt.Errorf("the remote's %q has moments you don't have: `pry pull` first (or push --force)", t.name)
			}
		}
		err := r.walkCommits(t.tip, stop, func(h Hash, c *Commit) error {
			if !seen[h] {
				seen[h] = true
				send = append(send, h)
			}
			return r.walkTree(c.Tree, seen, func(x Hash) error { send = append(send, x); return nil })
		})
		if err != nil {
			return nil, err
		}
	}
	// ask what the other side already has, in batches
	var missing []Hash
	for i := 0; i < len(send); i += 20000 {
		j := min(i+20000, len(send))
		m, err := rem.Missing(send[i:j])
		if err != nil {
			return nil, err
		}
		missing = append(missing, m...)
	}
	// Commits and folders go first and on their own: a server that checks a new tip needs all of them, and they
	// are small, so they fit in the fewest requests. File content follows.
	sort.SliceStable(missing, func(i, j int) bool { return r.isMeta(missing[i]) && !r.isMeta(missing[j]) })
	o.say("sending %d new objects", len(missing))
	var batch []Obj
	var size int64
	flush := func() error {
		if len(batch) == 0 {
			return nil
		}
		err := rem.PutObjects(batch)
		batch, size = batch[:0], 0
		return err
	}
	for _, h := range missing {
		b, err := r.S.Get(h)
		if err != nil {
			return nil, err
		}
		batch = append(batch, Obj{h, b})
		size += int64(len(b))
		res.Bytes += int64(len(b))
		if size > 16<<20 {
			if err := flush(); err != nil {
				return nil, err
			}
		}
	}
	if err := flush(); err != nil {
		return nil, err
	}
	res.Objects = len(missing)
	for _, t := range targets {
		if t.tip == t.rtip {
			continue
		}
		if err := rem.UpdateRef(t.kind, t.name, t.rtip, t.tip, o.Force); err != nil {
			return nil, err
		}
		res.Lanes = append(res.Lanes, fmt.Sprintf("%s -> %s", t.name, t.tip.Short()))
	}
	return res, nil
}

// ---- fetch / pull ----

func (r *Repo) fetchBatch(rem Backend, hs []Hash, putNow bool) ([]Obj, error) {
	objs, err := rem.GetObjects(hs)
	if err != nil {
		return nil, err
	}
	if len(objs) != len(hs) {
		return nil, errors.New("remote returned the wrong number of objects")
	}
	for i, o := range objs {
		if o.H != hs[i] || store.Sum(o.Data) != o.H {
			return nil, fmt.Errorf("object %s arrived corrupted", hs[i].Short())
		}
		if putNow {
			if _, err := r.S.PutHash(o.H, o.Data); err != nil {
				return nil, err
			}
		}
	}
	return objs, nil
}

// Fetch makes the commit, its history and all their content present locally.
func (r *Repo) Fetch(rem Backend, tip Hash) error {
	if _, err := r.GetCommit(tip); err == nil {
		// we have the commit object; still walk it to repair partial earlier fetches cheaply
		if r.completeLocal(tip) {
			return nil
		}
	}
	got := map[Hash][]byte{}
	var order []Hash
	pending := []Hash{tip}
	for len(pending) > 0 {
		var ask []Hash
		for _, h := range pending {
			if _, ok := got[h]; ok || r.S.Has(h) {
				continue
			}
			got[h] = nil
			ask = append(ask, h)
		}
		pending = nil
		for i := 0; i < len(ask); i += 200 {
			objs, err := r.fetchBatch(rem, ask[i:min(i+200, len(ask))], false)
			if err != nil {
				return err
			}
			for _, o := range objs {
				got[o.H] = o.Data
				order = append(order, o.H)
				var c Commit
				if err := json.Unmarshal(o.Data, &c); err != nil {
					return fmt.Errorf("remote sent a bad moment %s", o.H.Short())
				}
				pending = append(pending, c.Parents...)
			}
		}
	}
	// fetch content for every new commit, then store the commits last
	seen := map[Hash]bool{}
	for _, h := range order {
		var c Commit
		json.Unmarshal(got[h], &c)
		if err := r.fetchTree(rem, c.Tree, seen); err != nil {
			return err
		}
	}
	for _, h := range order {
		if _, err := r.S.PutHash(h, got[h]); err != nil {
			return err
		}
	}
	return r.S.Flush()
}

// completeLocal reports whether tip's whole tree is present (cheap integrity check).
func (r *Repo) completeLocal(tip Hash) bool {
	c, err := r.GetCommit(tip)
	if err != nil {
		return false
	}
	err = r.walkTree(c.Tree, map[Hash]bool{}, func(x Hash) error {
		if !r.S.Has(x) {
			return errors.New("missing")
		}
		return nil
	})
	return err == nil
}

func (r *Repo) fetchTree(rem Backend, root Hash, seen map[Hash]bool) error {
	level := []Hash{root}
	var chunks []Hash
	for len(level) > 0 {
		var ask []Hash
		for _, h := range level {
			if !seen[h] {
				seen[h] = true
				if !r.S.Has(h) {
					ask = append(ask, h)
				}
			}
		}
		for i := 0; i < len(ask); i += 500 {
			if _, err := r.fetchBatch(rem, ask[i:min(i+500, len(ask))], true); err != nil {
				return err
			}
		}
		var next []Hash
		for _, h := range level {
			t, err := r.getTree(h)
			if err != nil {
				return err
			}
			for _, d := range t.Dirs {
				next = append(next, d.H)
			}
			for _, f := range t.Files {
				for _, c := range f.Chunks {
					if !seen[c] {
						seen[c] = true
						if !r.S.Has(c) {
							chunks = append(chunks, c)
						}
					}
				}
			}
		}
		level = next
	}
	for i := 0; i < len(chunks); i += 256 {
		if _, err := r.fetchBatch(rem, chunks[i:min(i+256, len(chunks))], true); err != nil {
			return err
		}
	}
	return nil
}

type PullResult struct {
	Status    string // uptodate | fast | created | joined | conflicts | moved
	Conflicts []string
	ID        Hash
}

// Pull brings the remote's version of lane in and folds it into the local lane.
func (r *Repo) Pull(rem Backend, lane string, force bool) (*PullResult, error) {
	refs, err := rem.Refs()
	if err != nil {
		return nil, err
	}
	rtip, ok := refs.Lanes[lane]
	if !ok {
		return nil, fmt.Errorf("the remote has no lane %q yet", lane)
	}
	if err := r.Fetch(rem, rtip); err != nil {
		return nil, err
	}
	cur, _, _ := r.Head()
	ltip, has := r.LaneTip(lane)
	switch {
	case !has && cur == lane:
		R, err := r.CommitFlat(rtip)
		if err != nil {
			return nil, err
		}
		W, err := r.Snapshot()
		if err != nil {
			return nil, err
		}
		for p, e := range R {
			if w, ok := W[p]; ok && !w.Equal(e) && !force {
				return nil, fmt.Errorf("local file %s differs from the remote copy; move it away or pull --force", p)
			}
		}
		if err := r.applyTree(W, map[string]Entry{}, R, nil); err != nil {
			return nil, err
		}
		r.SetLane(lane, rtip)
		r.logOp("pull", "pulled "+lane, Hash{}, rtip)
		return &PullResult{Status: "created", ID: rtip}, nil
	case !has:
		r.SetLane(lane, rtip)
		return &PullResult{Status: "created", ID: rtip}, nil
	case ltip == rtip:
		return &PullResult{Status: "uptodate"}, nil
	}
	if anc, _ := r.IsAncestor(rtip, ltip); anc {
		return &PullResult{Status: "uptodate"}, nil
	}
	if cur != lane {
		if anc, _ := r.IsAncestor(ltip, rtip); anc {
			r.SetLane(lane, rtip)
			return &PullResult{Status: "moved", ID: rtip}, nil
		}
		return nil, fmt.Errorf("lane %q diverged; `pry hop %s` and pull there to join", lane, lane)
	}
	j, err := r.joinCommit(rtip, "remote "+lane)
	if err != nil {
		return nil, err
	}
	switch {
	case j.Fast:
		return &PullResult{Status: "fast", ID: j.ID}, nil
	case len(j.Conflicts) > 0:
		return &PullResult{Status: "conflicts", Conflicts: j.Conflicts}, nil
	}
	return &PullResult{Status: "joined", ID: j.ID}, nil
}

// FetchAll mirrors every remote lane and mark locally (used by clone).
func (r *Repo) FetchAll(rem Backend) (*Refs, error) {
	refs, err := rem.Refs()
	if err != nil {
		return nil, err
	}
	for _, t := range refs.Lanes {
		if err := r.Fetch(rem, t); err != nil {
			return nil, err
		}
	}
	for _, t := range refs.Marks {
		if err := r.Fetch(rem, t); err != nil {
			return nil, err
		}
	}
	for n, t := range refs.Lanes {
		r.SetLane(n, t)
	}
	for n, t := range refs.Marks {
		r.SetMark(n, t)
	}
	return refs, nil
}

// ---- remote resolution ----

// HubRepoDir is where the local hub keeps a bare repo.
func HubRepoDir(hub, name string) string { return filepath.Join(hub, "repos", name+".pry") }

// OpenRemote turns a remote spec into a Backend: local:<name>, http(s)://host/r/<name>, or a directory path.
func OpenRemote(spec, token, hub string) (Backend, error) {
	switch {
	case strings.HasPrefix(spec, "local:"):
		name := strings.TrimPrefix(spec, "local:")
		if err := ValidName(name); err != nil {
			return nil, err
		}
		d := HubRepoDir(hub, name)
		if _, err := os.Stat(filepath.Join(d, "format")); err != nil {
			if _, err := InitBare(d, name); err != nil {
				return nil, err
			}
		}
		return OpenBare(d)
	case strings.HasPrefix(spec, "http://"), strings.HasPrefix(spec, "https://"):
		return NewHTTPRemote(spec, token)
	}
	if _, err := os.Stat(filepath.Join(spec, "format")); err == nil {
		return OpenBare(spec)
	}
	if _, err := os.Stat(filepath.Join(spec, ".pry", "format")); err == nil {
		return OpenBare(filepath.Join(spec, ".pry"))
	}
	return nil, fmt.Errorf("don't know how to reach %q", spec)
}
