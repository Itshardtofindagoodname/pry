package repo

import (
	"errors"
	"fmt"
	"sort"
	"time"
)

// EachMoment visits every moment reachable from any lane once, whichever lane it was saved on.
func (r *Repo) EachMoment(fn func(Hash, *Commit)) error {
	seen := map[Hash]bool{}
	lanes := r.Lanes()
	names := make([]string, 0, len(lanes))
	for n := range lanes {
		names = append(names, n)
	}
	sort.Strings(names)
	for _, n := range names {
		err := r.walkCommits(lanes[n], seen, func(h Hash, c *Commit) error {
			seen[h] = true
			fn(h, c)
			return nil
		})
		if err != nil {
			return err
		}
	}
	return nil
}

// AllAncestors is the set of every moment reachable from any lane.
func (r *Repo) AllAncestors() map[Hash]bool {
	out := map[Hash]bool{}
	r.EachMoment(func(h Hash, _ *Commit) { out[h] = true })
	return out
}

// Merge strategies for a pull request.
const (
	MergeJoin   = "join"   // keep the lane's moments and add one joining moment (a fast-forward when nothing else changed)
	MergeSquash = "squash" // one new moment holding the whole lane's change
	MergeRebase = "rebase" // replay the lane's moments one by one on top: a straight line, no joining moment
)

type MergeResult struct {
	ID        Hash     // new tip of the base lane
	Fast      bool     // the lane just moved forward
	Conflicts []string // when set, nothing was changed
}

// MergeInto folds the moment `head` into the lane `base` of this (bare) project using the given strategy.
// It never writes conflict markers: on any conflict it changes nothing and lists the files. With dry set it
// only checks. Author and msg stamp the new moment (rebase keeps each moment's own author, time and message).
func (r *Repo) MergeInto(base string, head Hash, how, author, msg string, dry bool) (*MergeResult, error) {
	return r.mergeInto(base, head, how, author, msg, dry, nil)
}

// MergeResolved is MergeInto for a pull request whose conflicts a person settled in the browser: fix holds an answer for
// every conflicting file. Only a join or a squash can take answers; a straight-line replay would need them one moment at a time.
func (r *Repo) MergeResolved(base string, head Hash, how, author, msg string, fix map[string]Resolution) (*MergeResult, error) {
	if how == MergeRebase {
		return nil, errors.New("conflicts are settled with a join or a squash, not a straight-line replay")
	}
	return r.mergeInto(base, head, how, author, msg, false, fix)
}

func (r *Repo) mergeInto(base string, head Hash, how, author, msg string, dry bool, fix map[string]Resolution) (*MergeResult, error) {
	tip, ok := r.LaneTip(base)
	if !ok {
		return nil, fmt.Errorf("no lane %q to merge into", base)
	}
	if anc, _ := r.IsAncestor(head, tip); anc {
		return nil, fmt.Errorf("nothing to merge: %q already contains every moment of this lane", base)
	}
	tipAnc, err := r.Ancestors(tip)
	if err != nil {
		return nil, err
	}
	ff := false
	if anc, _ := r.IsAncestor(tip, head); anc {
		ff = true
	}

	// the moments the lane adds, oldest first (only needed to replay them)
	var chain []Hash
	if how == MergeRebase && !ff {
		for h := head; !tipAnc[h]; {
			c, err := r.GetCommit(h)
			if err != nil {
				return nil, err
			}
			if len(c.Parents) > 1 {
				return nil, errors.New("this lane contains a join, so it can't be replayed in a straight line: merge it with \"squash\" or \"join\" instead")
			}
			chain = append(chain, h)
			if len(c.Parents) == 0 {
				break
			}
			h = c.Parents[0]
		}
		for i, j := 0, len(chain)-1; i < j; i, j = i+1, j-1 {
			chain[i], chain[j] = chain[j], chain[i]
		}
	}

	newTip := head
	switch {
	case ff && (how == MergeJoin || how == MergeRebase):
		// already a straight line; just move the lane forward
	case how == MergeRebase:
		cur := tip
		curFlat, err := r.CommitFlat(cur)
		if err != nil {
			return nil, err
		}
		for _, h := range chain {
			c, _ := r.GetCommit(h)
			parent := map[string]Entry{}
			if len(c.Parents) == 1 {
				if parent, err = r.CommitFlat(c.Parents[0]); err != nil {
					return nil, err
				}
			}
			theirs, err := r.CommitFlat(h)
			if err != nil {
				return nil, err
			}
			res, _, conflicts, err := r.mergeFlat(parent, curFlat, theirs, base, "moment "+h.Short())
			if err != nil {
				return nil, err
			}
			if len(conflicts) > 0 {
				return &MergeResult{Conflicts: conflicts}, nil
			}
			if equalFlat(res, curFlat) {
				continue // this moment changed nothing that isn't already there
			}
			if dry {
				curFlat = res
				continue
			}
			th, err := r.BuildTree(res)
			if err != nil {
				return nil, err
			}
			id, err := r.PutCommit(&Commit{Tree: th, Parents: []Hash{cur}, Author: c.Author, Email: c.Email, Time: c.Time, Msg: c.Msg})
			if err != nil {
				return nil, err
			}
			cur, curFlat = id, res
		}
		if cur == tip && !dry {
			return nil, errors.New("nothing to merge: every change in this lane is already in " + base)
		}
		newTip = cur
	default: // join or squash, with a real three-way merge
		plan, err := r.planMerge(base, tip, head)
		if err != nil {
			return nil, err
		}
		res := plan.res
		switch {
		case len(plan.conflicts) > 0 && fix == nil:
			return &MergeResult{Conflicts: plan.conflicts}, nil
		case len(plan.conflicts) > 0:
			if err := r.applyFix(plan, base, fix); err != nil {
				return nil, err
			}
		case len(fix) > 0:
			return nil, errors.New("nothing conflicts any more (the lanes changed since you opened this): reload and merge")
		}
		if dry {
			return &MergeResult{}, nil
		}
		th, err := r.BuildTree(res)
		if err != nil {
			return nil, err
		}
		c := &Commit{Tree: th, Author: author, Time: time.Now().Unix(), Msg: msg}
		if how == MergeSquash {
			c.Parents = []Hash{tip}
		} else {
			c.Parents = []Hash{tip, head}
		}
		if newTip, err = r.PutCommit(c); err != nil {
			return nil, err
		}
	}
	if dry {
		return &MergeResult{}, nil
	}
	if err := r.S.Flush(); err != nil {
		return nil, err
	}
	if err := r.UpdateRef("lanes", base, tip, newTip, false); err != nil {
		return nil, err
	}
	return &MergeResult{ID: newTip, Fast: ff && how != MergeSquash}, nil
}

func equalFlat(a, b map[string]Entry) bool {
	if len(a) != len(b) {
		return false
	}
	for p, e := range a {
		if o, ok := b[p]; !ok || !e.Equal(o) {
			return false
		}
	}
	return true
}
