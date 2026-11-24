package repo

import (
	"errors"

	"pry/internal/diff"
)

type BlameLine struct {
	Commit Hash
	Text   string
}

// Blame says which moment last touched each line of path as of tip.
// Lines are passed back through history ("suspects") until we reach the moment
// that introduced them. shortcut: renames are not followed, a renamed file is
// blamed from the rename onward; upgrade by comparing tree entries across paths.
func (r *Repo) Blame(tip Hash, path string) ([]BlameLine, error) {
	cm, err := r.GetCommit(tip)
	if err != nil {
		return nil, err
	}
	ent, ok := r.Lookup(cm.Tree, path)
	if !ok {
		return nil, errors.New("no such file at that moment: " + path)
	}
	data, err := r.ReadEntry(ent)
	if err != nil {
		return nil, err
	}
	if IsBinary(data) {
		return nil, errors.New("binary files can't be blamed")
	}
	lines := diff.Split(string(data))
	out := make([]BlameLine, len(lines))
	type sus struct{ final, line int }
	first := make([]sus, len(lines))
	for i := range lines {
		out[i].Text = lines[i]
		first[i] = sus{i, i}
	}
	suspects := map[Hash][]sus{tip: first}

	// count children inside the reachable history so a moment is only processed after all its children
	kids := map[Hash]int{tip: 0}
	stack := []Hash{tip}
	for len(stack) > 0 {
		c := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		cc, err := r.GetCommit(c)
		if err != nil {
			return nil, err
		}
		for _, p := range cc.Parents {
			if _, seen := kids[p]; !seen {
				kids[p] = 0
				stack = append(stack, p)
			}
			kids[p]++
		}
	}

	left := len(lines)
	assign := func(ss []sus, c Hash) {
		for _, s := range ss {
			out[s.final].Commit = c
		}
		left -= len(ss)
	}
	queue := []Hash{tip}
	for len(queue) > 0 && left > 0 {
		c := queue[0]
		queue = queue[1:]
		cc, _ := r.GetCommit(c)
		rest := suspects[c]
		delete(suspects, c)
		if len(rest) > 0 {
			cur, _ := r.Lookup(cc.Tree, path)
			var curLines []string
			for _, p := range cc.Parents {
				if len(rest) == 0 {
					break
				}
				pc, err := r.GetCommit(p)
				if err != nil {
					return nil, err
				}
				pe, pok := r.Lookup(pc.Tree, path)
				if !pok {
					continue
				}
				if pe.Equal(cur) { // untouched here: every remaining line is older
					suspects[p] = append(suspects[p], rest...)
					rest = nil
					break
				}
				if curLines == nil {
					b, err := r.ReadEntry(cur)
					if err != nil {
						return nil, err
					}
					curLines = diff.Split(string(b))
				}
				pb, err := r.ReadEntry(pe)
				if err != nil {
					return nil, err
				}
				m := map[int]int{} // line number here -> line number in the parent
				pi, ci := 0, 0
				for _, op := range diff.Lines(diff.Split(string(pb)), curLines) {
					switch op.T {
					case '=':
						m[ci] = pi
						pi++
						ci++
					case '-':
						pi++
					case '+':
						ci++
					}
				}
				var still []sus
				for _, s := range rest {
					if pl, ok := m[s.line]; ok {
						suspects[p] = append(suspects[p], sus{s.final, pl})
					} else {
						still = append(still, s)
					}
				}
				rest = still
			}
			assign(rest, c) // introduced here (or no parent had the file)
		}
		for _, p := range cc.Parents {
			if kids[p]--; kids[p] == 0 {
				queue = append(queue, p)
			}
		}
	}
	return out, nil
}
