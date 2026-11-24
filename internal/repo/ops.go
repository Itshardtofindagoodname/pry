package repo

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"pry/internal/diff"
	"pry/internal/store"
)

// ---- staging: `pry add` picks paths for the next save; content is captured at save time ----

func (r *Repo) stagePath() string { return filepath.Join(r.Dir, "stage") }

func (r *Repo) Staged() []string {
	b, _ := os.ReadFile(r.stagePath())
	var out []string
	for _, l := range strings.Split(string(b), "\n") {
		if l = strings.TrimSpace(l); l != "" {
			out = append(out, l)
		}
	}
	return out
}

func (r *Repo) Stage(paths []string) error {
	set := map[string]bool{}
	for _, p := range r.Staged() {
		set[p] = true
	}
	for _, p := range paths {
		set[p] = true
	}
	var all []string
	for p := range set {
		all = append(all, p)
	}
	sort.Strings(all)
	return atomicWrite(r.stagePath(), []byte(strings.Join(all, "\n")+"\n"))
}

func (r *Repo) Unstage() { os.Remove(r.stagePath()) }

// ---- merge-in-progress state ----

type mergeState struct {
	Theirs Hash   `json:"theirs"`
	Spec   string `json:"spec"`
}

func (r *Repo) mergePath() string { return filepath.Join(r.Dir, "MERGE") }

func (r *Repo) Merging() (mergeState, bool) {
	var m mergeState
	b, err := os.ReadFile(r.mergePath())
	if err != nil || json.Unmarshal(b, &m) != nil {
		return m, false
	}
	return m, true
}

// ---- status / save ----

type StatusInfo struct {
	Lane    string
	Head    Hash
	HasHead bool
	Changes []Change
	Staged  []string
	Merging bool
	Seq     string // "rebase" or "pick" while one is in progress
}

func (r *Repo) Status() (*StatusInfo, error) {
	W, err := r.Snapshot()
	if err != nil {
		return nil, err
	}
	P, err := r.HeadFlat()
	if err != nil {
		return nil, err
	}
	lane, head, ok := r.Head()
	_, merging := r.Merging()
	seq, _ := r.Seq()
	return &StatusInfo{lane, head, ok, DiffFlat(P, W), r.Staged(), merging, seq.Kind}, nil
}

type SaveResult struct {
	ID      Hash
	Lane    string
	Changes []Change
	Files   int
	Raw     int64
	Empty   bool
}

type SaveOpts struct {
	Msg   string
	Amend bool
	Force bool
}

func hasConflictMarkers(b []byte) bool {
	return bytes.HasPrefix(b, []byte("<<<<<<< ")) || bytes.Contains(b, []byte("\n<<<<<<< "))
}

func (r *Repo) Save(o SaveOpts) (*SaveResult, error) {
	if err := r.seqGuard(); err != nil {
		return nil, err
	}
	merge, merging := r.Merging()
	lane, head, hasHead := r.Head()
	if o.Amend && !hasHead {
		return nil, errors.New("nothing to amend yet")
	}
	if strings.TrimSpace(o.Msg) == "" && !(o.Amend) {
		return nil, errors.New("give this moment a message: pry save -m \"what changed\"")
	}
	W, err := r.Snapshot()
	if err != nil {
		return nil, err
	}
	P := map[string]Entry{}
	if hasHead {
		if P, err = r.CommitFlat(head); err != nil {
			return nil, err
		}
	}
	res := W
	if staged := r.Staged(); len(staged) > 0 && !contains(staged, ".") {
		res = make(map[string]Entry, len(P))
		for k, v := range P {
			res[k] = v
		}
		for _, s := range staged {
			s = strings.TrimSuffix(s, "/")
			for p := range res {
				if p == s || strings.HasPrefix(p, s+"/") {
					delete(res, p)
				}
			}
			for p, e := range W {
				if p == s || strings.HasPrefix(p, s+"/") {
					res[p] = e
				}
			}
		}
	}
	changes := DiffFlat(P, res)
	if len(changes) == 0 && !merging && !o.Amend {
		return &SaveResult{Empty: true, Lane: lane}, nil
	}
	if !o.Force {
		var bad []string
		for _, c := range changes {
			if c.Kind == 'D' || res[c.Path].Size > 1<<20 {
				continue
			}
			if b, err := r.ReadEntry(res[c.Path]); err == nil && hasConflictMarkers(b) {
				bad = append(bad, c.Path)
			}
		}
		if len(bad) > 0 {
			return nil, fmt.Errorf("unresolved conflict markers (<<<<<<<) in: %s\nfix them, or save anyway with --force", strings.Join(bad, ", "))
		}
	}
	th, err := r.BuildTree(res)
	if err != nil {
		return nil, err
	}
	c := &Commit{Tree: th, Author: r.author(), Email: r.Email, Time: time.Now().Unix(), Msg: strings.TrimSpace(o.Msg)}
	if hasHead {
		prev, err := r.GetCommit(head)
		if err != nil {
			return nil, err
		}
		if o.Amend {
			c.Parents = prev.Parents
			if c.Msg == "" {
				c.Msg = prev.Msg
			}
		} else {
			c.Parents = []Hash{head}
		}
	}
	if merging {
		c.Parents = append(c.Parents, merge.Theirs)
	}
	id, err := r.PutCommit(c)
	if err != nil {
		return nil, err
	}
	if err := r.S.Flush(); err != nil {
		return nil, err
	}
	if err := r.moveHead(id); err != nil {
		return nil, err
	}
	os.Remove(r.mergePath())
	r.Unstage()
	kind := "save"
	if o.Amend {
		kind = "amend"
	}
	r.logOp(kind, c.Msg, head, id)
	var raw int64
	for _, c := range changes {
		raw += res[c.Path].Size
	}
	return &SaveResult{ID: id, Lane: lane, Changes: changes, Files: len(res), Raw: raw}, nil
}

func (r *Repo) author() string {
	if r.Author != "" {
		return r.Author
	}
	return "unknown"
}

func contains(l []string, s string) bool {
	for _, x := range l {
		if x == s {
			return true
		}
	}
	return false
}

// ---- hop (switch lane / time-travel) ----

type HopResult struct {
	Target  Hash
	Lane    string
	Created bool
	Carried int
}

// Hop moves the working tree to a lane, mark or moment. Local edits that don't
// clash travel with you; clashing edits stop the hop unless force (they are shelved first).
func (r *Repo) Hop(target string, create, force bool) (*HopResult, error) {
	if err := r.seqGuard(); err != nil {
		return nil, err
	}
	lane, head, hasHead := r.Head()
	var dest Hash
	var destLane string
	res := &HopResult{}
	if t, ok := r.LaneTip(target); ok && !create {
		dest, destLane = t, target
	} else if create {
		if !hasHead {
			return nil, errors.New("save something first, then you can branch off with lanes")
		}
		if _, exists := r.LaneTip(target); exists {
			return nil, fmt.Errorf("lane %q already exists", target)
		}
		if err := ValidName(target); err != nil {
			return nil, err
		}
		dest, destLane, res.Created = head, target, true
	} else if target == "-" {
		b, _ := os.ReadFile(filepath.Join(r.Dir, "PREV"))
		return r.Hop(strings.TrimSpace(string(b)), false, force)
	} else {
		var err error
		if dest, err = r.Resolve(target); err != nil {
			return nil, err
		}
	}
	res.Target, res.Lane = dest, destLane

	if !res.Created {
		W, err := r.Snapshot()
		if err != nil {
			return nil, err
		}
		P, err := r.HeadFlat()
		if err != nil {
			return nil, err
		}
		D, err := r.CommitFlat(dest)
		if err != nil {
			return nil, err
		}
		to := make(map[string]Entry, len(D))
		for k, v := range D {
			to[k] = v
		}
		var blocked []string
		carry := 0
		for _, c := range DiffFlat(P, W) {
			dp, inD := D[c.Path]
			pp, inP := P[c.Path]
			clash := false
			switch c.Kind {
			case 'A':
				clash = inD && !dp.Equal(W[c.Path])
			default:
				clash = inD != inP || (inD && !dp.Equal(pp))
			}
			if clash {
				blocked = append(blocked, c.Path)
				continue
			}
			carry++
			if c.Kind == 'M' {
				to[c.Path] = W[c.Path]
			} else if c.Kind == 'D' {
				delete(to, c.Path)
			}
		}
		if len(blocked) > 0 {
			if !force {
				sort.Strings(blocked)
				more := ""
				if len(blocked) > 5 {
					more = fmt.Sprintf(" (+%d more)", len(blocked)-5)
					blocked = blocked[:5]
				}
				return nil, fmt.Errorf("your edits to %s%s would be overwritten.\nsave them, `pry shelf` them, or hop with --force (pry shelves them for you first)", strings.Join(blocked, ", "), more)
			}
			r.safetyShelf("auto: before hop to "+target, W)
			to = D
		}
		tracked := map[string]Entry{}
		for k, v := range P {
			tracked[k] = v
		}
		if err := r.applyTree(W, tracked, to, nil); err != nil {
			return nil, err
		}
		res.Carried = carry
	}
	if destLane != "" {
		if res.Created {
			if err := r.SetLane(destLane, dest); err != nil {
				return nil, err
			}
		}
		if err := r.SetHeadLane(destLane); err != nil {
			return nil, err
		}
	} else if err := r.SetHeadCommit(dest); err != nil {
		return nil, err
	}
	if lane != "" {
		atomicWrite(filepath.Join(r.Dir, "PREV"), []byte(lane+"\n"))
	}
	r.Unstage()
	r.logOp("hop", "hop to "+target, head, dest)
	return res, nil
}

// ---- shelf (stash) ----

type ShelfEntry struct {
	ID     string `json:"id"`
	Commit Hash   `json:"commit"`
	Msg    string `json:"msg"`
	Lane   string `json:"lane"`
	Time   int64  `json:"time"`
	Auto   bool   `json:"auto,omitempty"`
}

func (r *Repo) shelfDir() string { return filepath.Join(r.Dir, "shelf") }

func (r *Repo) ShelfList() []ShelfEntry {
	var out []ShelfEntry
	ents, _ := os.ReadDir(r.shelfDir())
	for _, e := range ents {
		var s ShelfEntry
		if b, err := os.ReadFile(filepath.Join(r.shelfDir(), e.Name())); err == nil && json.Unmarshal(b, &s) == nil {
			out = append(out, s)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].Time > out[j].Time || (out[i].Time == out[j].Time && out[i].ID > out[j].ID)
	})
	return out
}

func (r *Repo) writeShelf(msg string, W map[string]Entry, auto bool) (*ShelfEntry, error) {
	lane, head, hasHead := r.Head()
	th, err := r.BuildTree(W)
	if err != nil {
		return nil, err
	}
	c := &Commit{Tree: th, Author: r.author(), Time: time.Now().Unix(), Msg: msg}
	if hasHead {
		c.Parents = []Hash{head}
	}
	id, err := r.PutCommit(c)
	if err != nil {
		return nil, err
	}
	if err := r.S.Flush(); err != nil {
		return nil, err
	}
	e := &ShelfEntry{ID: RandID(3), Commit: id, Msg: msg, Lane: lane, Time: time.Now().UnixNano(), Auto: auto}
	b, _ := json.Marshal(e)
	return e, atomicWrite(filepath.Join(r.shelfDir(), e.ID+".json"), b)
}

func (r *Repo) safetyShelf(msg string, W map[string]Entry) {
	r.writeShelf(msg, W, true)
}

// Shelve tucks every unsaved change away and restores a clean tree.
func (r *Repo) Shelve(msg string) (*ShelfEntry, error) {
	W, err := r.Snapshot()
	if err != nil {
		return nil, err
	}
	P, err := r.HeadFlat()
	if err != nil {
		return nil, err
	}
	if len(DiffFlat(P, W)) == 0 {
		return nil, errors.New("nothing to shelve - the tree is clean")
	}
	if msg == "" {
		msg = "shelved " + time.Now().Format("Jan 2 15:04")
	}
	e, err := r.writeShelf(msg, W, false)
	if err != nil {
		return nil, err
	}
	tracked := map[string]Entry{}
	for k, v := range P {
		tracked[k] = v
	}
	for k, v := range W {
		tracked[k] = v
	}
	return e, r.applyTree(W, tracked, P, nil)
}

func (r *Repo) shelfFind(id string) (*ShelfEntry, error) {
	l := r.ShelfList()
	if len(l) == 0 {
		return nil, errors.New("the shelf is empty")
	}
	if id == "" {
		return &l[0], nil
	}
	for i := range l {
		if strings.HasPrefix(l[i].ID, id) {
			return &l[i], nil
		}
	}
	return nil, fmt.Errorf("no shelf entry %q", id)
}

func (r *Repo) ShelfDrop(id string) error {
	e, err := r.shelfFind(id)
	if err != nil {
		return err
	}
	return os.Remove(filepath.Join(r.shelfDir(), e.ID+".json"))
}

// ShelfPop merges a shelf entry back into the working tree (keep leaves it on the shelf).
func (r *Repo) ShelfPop(id string, keep bool) ([]string, error) {
	e, err := r.shelfFind(id)
	if err != nil {
		return nil, err
	}
	sc, err := r.GetCommit(e.Commit)
	if err != nil {
		return nil, err
	}
	theirs, err := r.Flatten(sc.Tree)
	if err != nil {
		return nil, err
	}
	base := map[string]Entry{}
	if len(sc.Parents) > 0 {
		if base, err = r.CommitFlat(sc.Parents[0]); err != nil {
			return nil, err
		}
	}
	W, err := r.Snapshot()
	if err != nil {
		return nil, err
	}
	P, _ := r.HeadFlat()
	res, extra, conflicts, err := r.mergeFlat(base, W, theirs, "working tree", "shelf "+e.ID)
	if err != nil {
		return nil, err
	}
	tracked := map[string]Entry{}
	for k, v := range P {
		tracked[k] = v
	}
	for k, v := range W {
		tracked[k] = v
	}
	if err := r.applyTree(W, tracked, res, extra); err != nil {
		return nil, err
	}
	if len(conflicts) == 0 && !keep {
		os.Remove(filepath.Join(r.shelfDir(), e.ID+".json"))
	}
	return conflicts, nil
}

// ---- merge machinery ----

func sameEnt(a Entry, aok bool, b Entry, bok bool) bool {
	return aok == bok && (!aok || a.Equal(b))
}

func (r *Repo) mergeFlat(base, ours, theirs map[string]Entry, ourLabel, theirLabel string) (map[string]Entry, map[string][]byte, []string, error) {
	res := map[string]Entry{}
	extra := map[string][]byte{}
	var conflicts []string
	paths := map[string]bool{}
	for _, m := range []map[string]Entry{base, ours, theirs} {
		for p := range m {
			paths[p] = true
		}
	}
	for p := range paths {
		b, bok := base[p]
		o, ook := ours[p]
		t, tok := theirs[p]
		switch {
		case sameEnt(o, ook, t, tok):
			if ook {
				res[p] = o
			}
		case sameEnt(o, ook, b, bok):
			if tok {
				res[p] = t
			}
		case sameEnt(t, tok, b, bok):
			if ook {
				res[p] = o
			}
		case ook && tok:
			var bb, ob, tb []byte
			var err error
			if bok {
				if bb, err = r.ReadEntry(b); err != nil {
					return nil, nil, nil, err
				}
			}
			if ob, err = r.ReadEntry(o); err != nil {
				return nil, nil, nil, err
			}
			if tb, err = r.ReadEntry(t); err != nil {
				return nil, nil, nil, err
			}
			res[p] = o
			if IsBinary(ob) || IsBinary(tb) || IsBinary(bb) {
				conflicts = append(conflicts, p+sufBinary)
				continue
			}
			text, n := MergeText(bb, ob, tb, ourLabel, theirLabel)
			if n > 0 {
				extra[p] = []byte(text)
				conflicts = append(conflicts, p)
				continue
			}
			var chunks []Hash
			if err := chunkInto(r, []byte(text), &chunks); err != nil {
				return nil, nil, nil, err
			}
			res[p] = Entry{Mode: o.Mode, Size: int64(len(text)), Chunks: chunks}
		default: // modified on one side, deleted on the other
			if ook {
				res[p] = o
			} else {
				res[p] = t
			}
			conflicts = append(conflicts, p+sufDeleted)
		}
	}
	sort.Strings(conflicts)
	return res, extra, conflicts, nil
}

type JoinResult struct {
	Fast      bool
	UpToDate  bool
	ID        Hash
	Conflicts []string
}

// Join merges another lane into the current one.
func (r *Repo) Join(spec string) (*JoinResult, error) {
	their, err := r.Resolve(spec)
	if err != nil {
		return nil, err
	}
	return r.joinCommit(their, spec)
}

func (r *Repo) joinCommit(their Hash, spec string) (*JoinResult, error) {
	if err := r.seqGuard(); err != nil {
		return nil, err
	}
	if _, merging := r.Merging(); merging {
		return nil, errors.New("a join is already in progress: fix conflicts and `pry save`, or `pry join --abort`")
	}
	_, head, ok := r.Head()
	if !ok {
		return nil, errors.New("nothing saved yet on this lane")
	}
	st, err := r.Status()
	if err != nil {
		return nil, err
	}
	if len(st.Changes) > 0 {
		return nil, errors.New("you have unsaved changes: `pry save` or `pry shelf` first")
	}
	if anc, _ := r.IsAncestor(their, head); anc {
		return &JoinResult{UpToDate: true}, nil
	}
	P, err := r.HeadFlat()
	if err != nil {
		return nil, err
	}
	if anc, _ := r.IsAncestor(head, their); anc {
		T, err := r.CommitFlat(their)
		if err != nil {
			return nil, err
		}
		if err := r.applyTree(P, P, T, nil); err != nil {
			return nil, err
		}
		if err := r.moveHead(their); err != nil {
			return nil, err
		}
		r.logOp("join", "fast-forward to "+spec, head, their)
		return &JoinResult{Fast: true, ID: their}, nil
	}
	T, err := r.CommitFlat(their)
	if err != nil {
		return nil, err
	}
	base := map[string]Entry{}
	if bh, ok := r.MergeBase(head, their); ok {
		if base, err = r.CommitFlat(bh); err != nil {
			return nil, err
		}
	}
	lane, _, _ := r.Head()
	if lane == "" {
		lane = "here"
	}
	res, extra, conflicts, err := r.mergeFlat(base, P, T, lane, spec)
	if err != nil {
		return nil, err
	}
	if err := r.applyTree(P, P, res, extra); err != nil {
		return nil, err
	}
	if len(conflicts) > 0 {
		b, _ := json.Marshal(mergeState{their, spec})
		atomicWrite(r.mergePath(), b)
		return &JoinResult{Conflicts: conflicts}, nil
	}
	th, err := r.BuildTree(res)
	if err != nil {
		return nil, err
	}
	c := &Commit{Tree: th, Parents: []Hash{head, their}, Author: r.author(), Email: r.Email, Time: time.Now().Unix(), Msg: fmt.Sprintf("Joined %s into %s", spec, lane)}
	id, err := r.PutCommit(c)
	if err != nil {
		return nil, err
	}
	if err := r.S.Flush(); err != nil {
		return nil, err
	}
	if err := r.moveHead(id); err != nil {
		return nil, err
	}
	r.logOp("join", c.Msg, head, id)
	return &JoinResult{ID: id}, nil
}

func (r *Repo) JoinAbort() error {
	if _, ok := r.Merging(); !ok {
		return errors.New("no join in progress")
	}
	W, err := r.Snapshot()
	if err != nil {
		return err
	}
	P, err := r.HeadFlat()
	if err != nil {
		return err
	}
	tracked := map[string]Entry{}
	for k, v := range P {
		tracked[k] = v
	}
	for k, v := range W {
		tracked[k] = v
	}
	if err := r.applyTree(W, tracked, P, nil); err != nil {
		return err
	}
	os.Remove(r.mergePath())
	return nil
}

// ---- undo ----

// Undo reverts the most recent lane-moving operation (save, join, pull, amend).
func (r *Repo) Undo() (*Op, error) {
	if err := r.seqGuard(); err != nil {
		return nil, err
	}
	ops := r.Ops()
	undone := map[string]bool{}
	for _, o := range ops {
		if o.Undo != "" {
			undone[o.Undo] = true
		}
	}
	var target *Op
	for i := len(ops) - 1; i >= 0; i-- {
		o := ops[i]
		if o.Undo == "" && !undone[o.ID] && (o.Kind == "save" || o.Kind == "amend" || o.Kind == "join" || o.Kind == "pull" || o.Kind == "pick" || o.Kind == "rebase") {
			target = &ops[i]
			break
		}
	}
	if target == nil {
		return nil, errors.New("nothing to undo")
	}
	_, head, _ := r.Head()
	if head != target.After {
		return nil, fmt.Errorf("the lane has moved since %q; use `pry hop` to go where you want", target.Desc)
	}
	if target.Before.IsZero() {
		return nil, errors.New("that was the very first moment; nothing to go back to")
	}
	if _, merging := r.Merging(); merging {
		return nil, errors.New("finish or abort the join in progress first")
	}
	W, err := r.Snapshot()
	if err != nil {
		return nil, err
	}
	P, err := r.HeadFlat()
	if err != nil {
		return nil, err
	}
	D, err := r.CommitFlat(target.Before)
	if err != nil {
		return nil, err
	}
	if len(DiffFlat(P, W)) > 0 {
		r.safetyShelf("auto: before undo", W)
	}
	tracked := map[string]Entry{}
	for k, v := range P {
		tracked[k] = v
	}
	if err := r.applyTree(W, tracked, D, nil); err != nil {
		return nil, err
	}
	if err := r.moveHead(target.Before); err != nil {
		return nil, err
	}
	b, _ := json.Marshal(Op{ID: RandID(3), Time: time.Now().Unix(), Kind: "undo", Desc: "undid: " + target.Desc, Before: target.After, After: target.Before, Undo: target.ID})
	if f, err := os.OpenFile(filepath.Join(r.Dir, "oplog"), os.O_APPEND|os.O_WRONLY, 0o644); err == nil {
		f.Write(append(b, '\n'))
		f.Close()
	}
	return target, nil
}

// Revert restores files (or folders) from a moment, shelving anything it overwrites.
func (r *Repo) Revert(paths []string, rev string) (int, error) {
	var src map[string]Entry
	var err error
	if rev == "" {
		src, err = r.HeadFlat()
	} else {
		var h Hash
		if h, err = r.Resolve(rev); err == nil {
			src, err = r.CommitFlat(h)
		}
	}
	if err != nil {
		return 0, err
	}
	W, err := r.Snapshot()
	if err != nil {
		return 0, err
	}
	n := 0
	var todo []string
	for p, e := range src {
		for _, s := range paths {
			s = strings.TrimSuffix(s, "/")
			if s == "." || p == s || strings.HasPrefix(p, s+"/") {
				if cur, ok := W[p]; !ok || !cur.Equal(e) {
					todo = append(todo, p)
				}
				break
			}
		}
	}
	if len(todo) == 0 {
		return 0, nil
	}
	r.safetyShelf("auto: before revert", W)
	for _, p := range todo {
		if err := r.writeEntry(p, src[p]); err != nil {
			return n, err
		}
		n++
	}
	return n, nil
}

// ---- diff ----

type FileDiff struct {
	Path   string      `json:"path"`
	Kind   string      `json:"kind"` // added | modified | removed
	Binary bool        `json:"binary,omitempty"`
	TooBig bool        `json:"tooBig,omitempty"`
	Add    int         `json:"add"`
	Del    int         `json:"del"`
	Hunks  []diff.Hunk `json:"hunks,omitempty"`
}

const diffMaxBytes = 2 << 20

func (r *Repo) DiffFlats(old, new map[string]Entry, ctx int) ([]FileDiff, error) {
	var out []FileDiff
	for _, c := range DiffFlat(old, new) {
		fd := FileDiff{Path: c.Path}
		var a, b []byte
		var err error
		switch c.Kind {
		case 'A':
			fd.Kind = "added"
		case 'D':
			fd.Kind = "removed"
		default:
			fd.Kind = "modified"
		}
		o, ook := old[c.Path]
		n, nok := new[c.Path]
		if (ook && o.Size > diffMaxBytes) || (nok && n.Size > diffMaxBytes) {
			fd.TooBig = true
			out = append(out, fd)
			continue
		}
		if ook {
			if a, err = r.ReadEntry(o); err != nil {
				return nil, err
			}
		}
		if nok {
			if b, err = r.ReadEntry(n); err != nil {
				return nil, err
			}
		}
		if IsBinary(a) || IsBinary(b) {
			fd.Binary = true
			out = append(out, fd)
			continue
		}
		ops := diff.Lines(diff.Split(string(a)), diff.Split(string(b)))
		st := diff.Count(ops)
		fd.Add, fd.Del = st.Add, st.Del
		fd.Hunks = diff.Hunks(ops, ctx)
		out = append(out, fd)
	}
	return out, nil
}

func chunkInto(r *Repo, b []byte, out *[]Hash) error {
	return store.ChunkBytes(b, func(c []byte) error {
		h, _, err := r.S.Put(c)
		*out = append(*out, h)
		return err
	})
}
