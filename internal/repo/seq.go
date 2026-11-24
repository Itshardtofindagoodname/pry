package repo

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// The sequencer replays moments one at a time. It powers both `pry cherry`
// (pick moments onto this lane) and `pry rebase` (replay this lane onto another).
// Its state lives in .pry/SEQ so a conflict can be fixed and resumed later.

type seqState struct {
	Kind string `json:"kind"` // pick | rebase
	Lane string `json:"lane"`
	Orig Hash   `json:"orig"` // where the lane was when we started (for --abort and undo)
	Onto Hash   `json:"onto"`
	Todo []Hash `json:"todo"` // oldest first
	Cur  Hash   `json:"cur"`  // the moment whose conflicts are waiting for you
	Done int    `json:"done"`
}

type SeqInfo struct{ Kind string }

type SeqResult struct {
	Done      bool
	ID        Hash // lane tip when finished
	Picked    int
	Conflicts []string
	Cur       Hash
	UpToDate  bool
}

func (r *Repo) seqPath() string { return filepath.Join(r.Dir, "SEQ") }

func (r *Repo) Seq() (SeqInfo, bool) {
	st, ok := r.readSeq()
	return SeqInfo{st.Kind}, ok
}

func (r *Repo) readSeq() (seqState, bool) {
	var st seqState
	b, err := os.ReadFile(r.seqPath())
	if err != nil || json.Unmarshal(b, &st) != nil {
		return st, false
	}
	return st, true
}

func (r *Repo) writeSeq(st *seqState) error {
	b, _ := json.Marshal(st)
	return atomicWrite(r.seqPath(), b)
}

func (r *Repo) seqGuard() error {
	if st, ok := r.readSeq(); ok {
		name := map[string]string{"pick": "cherry", "rebase": "rebase"}[st.Kind]
		return fmt.Errorf("a %s is in progress: fix conflicts then `pry %s --continue`, or `pry %s --abort`", st.Kind, name, name)
	}
	return nil
}

func (r *Repo) requireClean() (lane string, head Hash, err error) {
	if err = r.seqGuard(); err != nil {
		return
	}
	if _, merging := r.Merging(); merging {
		return lane, head, errors.New("finish or abort the join in progress first")
	}
	var ok bool
	lane, head, ok = r.Head()
	if !ok {
		return lane, head, errors.New("nothing saved yet on this lane")
	}
	st, err := r.Status()
	if err != nil {
		return
	}
	if len(st.Changes) > 0 {
		return lane, head, errors.New("you have unsaved changes: `pry save` or `pry shelf` first")
	}
	return
}

// applyPick replays one moment's changes onto the (clean) working tree and saves it.
// It returns conflicts instead of saving when the changes clash.
func (r *Repo) applyPick(c Hash) ([]string, error) {
	cm, err := r.GetCommit(c)
	if err != nil {
		return nil, err
	}
	base := map[string]Entry{}
	if len(cm.Parents) > 0 {
		if base, err = r.CommitFlat(cm.Parents[0]); err != nil {
			return nil, err
		}
	}
	theirs, err := r.Flatten(cm.Tree)
	if err != nil {
		return nil, err
	}
	P, err := r.HeadFlat()
	if err != nil {
		return nil, err
	}
	res, extra, conflicts, err := r.mergeFlat(base, P, theirs, "current", "pick "+c.Short())
	if err != nil {
		return nil, err
	}
	if err := r.applyTree(P, P, res, extra); err != nil {
		return nil, err
	}
	if len(conflicts) > 0 {
		return conflicts, nil
	}
	return nil, r.commitPick(cm, P, res)
}

// commitPick saves tree res as a copy of cm (same author, time and message) on top of HEAD.
// An empty result (the change is already there) is skipped quietly.
func (r *Repo) commitPick(cm *Commit, P, res map[string]Entry) error {
	if len(DiffFlat(P, res)) == 0 {
		return nil
	}
	_, head, hasHead := r.Head()
	th, err := r.BuildTree(res)
	if err != nil {
		return err
	}
	c := &Commit{Tree: th, Author: cm.Author, Email: cm.Email, Time: cm.Time, Msg: cm.Msg}
	if hasHead {
		c.Parents = []Hash{head}
	}
	id, err := r.PutCommit(c)
	if err != nil {
		return err
	}
	if err := r.S.Flush(); err != nil {
		return err
	}
	return r.moveHead(id)
}

func (r *Repo) seqRun(st *seqState) (*SeqResult, error) {
	for len(st.Todo) > 0 {
		c := st.Todo[0]
		conflicts, err := r.applyPick(c)
		if err != nil {
			r.writeSeq(st) // keep the state so --abort can put everything back
			return nil, err
		}
		st.Todo = st.Todo[1:]
		if len(conflicts) > 0 {
			st.Cur = c
			if err := r.writeSeq(st); err != nil {
				return nil, err
			}
			return &SeqResult{Conflicts: conflicts, Cur: c, Picked: st.Done}, nil
		}
		st.Done++
		if err := r.writeSeq(st); err != nil {
			return nil, err
		}
	}
	_, head, _ := r.Head()
	if st.Kind == "rebase" {
		if err := r.SetLane(st.Lane, head); err != nil {
			return nil, err
		}
		if err := r.SetHeadLane(st.Lane); err != nil {
			return nil, err
		}
		r.logOp("rebase", fmt.Sprintf("rebased %s onto %s", st.Lane, st.Onto.Short()), st.Orig, head)
	} else {
		r.logOp("pick", fmt.Sprintf("picked %d moment(s)", st.Done), st.Orig, head)
	}
	os.Remove(r.seqPath())
	return &SeqResult{Done: true, ID: head, Picked: st.Done}, nil
}

// Pick copies the given moments onto the current lane.
func (r *Repo) Pick(specs []string) (*SeqResult, error) {
	lane, head, err := r.requireClean()
	if err != nil {
		return nil, err
	}
	if lane == "" {
		return nil, errors.New("you're off any lane; `pry lane new <name>` first")
	}
	var todo []Hash
	for _, s := range specs {
		h, err := r.Resolve(s)
		if err != nil {
			return nil, err
		}
		cm, err := r.GetCommit(h)
		if err != nil {
			return nil, err
		}
		if len(cm.Parents) > 1 {
			return nil, fmt.Errorf("%s is a join moment; pick the moments it brought in instead", h.Short())
		}
		todo = append(todo, h)
	}
	if len(todo) == 0 {
		return nil, errors.New("which moment? pry cherry <rev...>")
	}
	st := &seqState{Kind: "pick", Lane: lane, Orig: head, Todo: todo}
	if err := r.writeSeq(st); err != nil {
		return nil, err
	}
	return r.seqRun(st)
}

// Rebase replays this lane's own moments on top of another lane or moment.
func (r *Repo) Rebase(spec string) (*SeqResult, error) {
	lane, head, err := r.requireClean()
	if err != nil {
		return nil, err
	}
	if lane == "" {
		return nil, errors.New("rebase works on a lane; `pry hop <lane>` first")
	}
	onto, err := r.Resolve(spec)
	if err != nil {
		return nil, err
	}
	if ok, _ := r.IsAncestor(onto, head); ok {
		return &SeqResult{UpToDate: true}, nil
	}
	P, err := r.HeadFlat()
	if err != nil {
		return nil, err
	}
	O, err := r.CommitFlat(onto)
	if err != nil {
		return nil, err
	}
	if ok, _ := r.IsAncestor(head, onto); ok { // nothing of ours to replay: just move up
		if err := r.applyTree(P, P, O, nil); err != nil {
			return nil, err
		}
		if err := r.moveHead(onto); err != nil {
			return nil, err
		}
		r.logOp("rebase", "moved "+lane+" up to "+spec, head, onto)
		return &SeqResult{Done: true, ID: onto}, nil
	}
	anc, err := r.Ancestors(onto)
	if err != nil {
		return nil, err
	}
	var chain []Hash
	for h := head; !anc[h]; {
		cm, err := r.GetCommit(h)
		if err != nil {
			return nil, err
		}
		if len(cm.Parents) > 1 {
			return nil, fmt.Errorf("%s is a join moment; lanes that contain joins can't be rebased (use `pry join`)", h.Short())
		}
		chain = append(chain, h)
		if len(cm.Parents) == 0 {
			break
		}
		h = cm.Parents[0]
	}
	for i, j := 0, len(chain)-1; i < j; i, j = i+1, j-1 {
		chain[i], chain[j] = chain[j], chain[i]
	}
	st := &seqState{Kind: "rebase", Lane: lane, Orig: head, Onto: onto, Todo: chain}
	if err := r.writeSeq(st); err != nil {
		return nil, err
	}
	// stand on the new base (detached) while the moments are replayed; the lane moves only at the end
	if err := r.applyTree(P, P, O, nil); err != nil {
		os.Remove(r.seqPath())
		return nil, err
	}
	if err := r.SetHeadCommit(onto); err != nil {
		return nil, err
	}
	return r.seqRun(st)
}

// SeqContinue saves your resolved files as the waiting moment and carries on.
func (r *Repo) SeqContinue(force bool) (*SeqResult, error) {
	st, ok := r.readSeq()
	if !ok {
		return nil, errors.New("no rebase or cherry-pick in progress")
	}
	if !st.Cur.IsZero() {
		W, err := r.Snapshot()
		if err != nil {
			return nil, err
		}
		P, err := r.HeadFlat()
		if err != nil {
			return nil, err
		}
		if !force {
			var bad []string
			for _, c := range DiffFlat(P, W) {
				if c.Kind == 'D' || W[c.Path].Size > 1<<20 {
					continue
				}
				if b, err := r.ReadEntry(W[c.Path]); err == nil && hasConflictMarkers(b) {
					bad = append(bad, c.Path)
				}
			}
			if len(bad) > 0 {
				return nil, fmt.Errorf("unresolved conflict markers (<<<<<<<) in: %s\nfix them, or continue anyway with --force", strings.Join(bad, ", "))
			}
		}
		cm, err := r.GetCommit(st.Cur)
		if err != nil {
			return nil, err
		}
		if err := r.commitPick(cm, P, W); err != nil {
			return nil, err
		}
		st.Cur = Hash{}
		st.Done++
		if err := r.writeSeq(&st); err != nil {
			return nil, err
		}
	}
	return r.seqRun(&st)
}

// SeqAbort puts the lane and your files back exactly as they were before it started.
func (r *Repo) SeqAbort() error {
	st, ok := r.readSeq()
	if !ok {
		return errors.New("no rebase or cherry-pick in progress")
	}
	W, err := r.Snapshot()
	if err != nil {
		return err
	}
	P, err := r.HeadFlat()
	if err != nil {
		return err
	}
	O, err := r.CommitFlat(st.Orig)
	if err != nil {
		return err
	}
	if len(DiffFlat(P, W)) > 0 {
		r.safetyShelf("auto: before abort", W)
	}
	tracked := map[string]Entry{}
	for k, v := range P {
		tracked[k] = v
	}
	for k, v := range W {
		tracked[k] = v
	}
	if err := r.applyTree(W, tracked, O, nil); err != nil {
		return err
	}
	if err := r.SetLane(st.Lane, st.Orig); err != nil {
		return err
	}
	if err := r.SetHeadLane(st.Lane); err != nil {
		return err
	}
	return os.Remove(r.seqPath())
}
