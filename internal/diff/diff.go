// Package diff holds pry's line diff (Myers), unified hunks, and 3-way merge.
package diff

import (
	"encoding/json"
	"strings"
)

type Op struct {
	T byte // '=', '-', '+'
	S string
}

const maxD = 2500 // beyond this a block is treated as fully replaced

// Lines returns the edit script turning a into b.
func Lines(a, b []string) []Op {
	p := 0
	for p < len(a) && p < len(b) && a[p] == b[p] {
		p++
	}
	s := 0
	for s < len(a)-p && s < len(b)-p && a[len(a)-1-s] == b[len(b)-1-s] {
		s++
	}
	var ops []Op
	for _, l := range a[:p] {
		ops = append(ops, Op{'=', l})
	}
	ops = append(ops, myers(a[p:len(a)-s], b[p:len(b)-s])...)
	for _, l := range a[len(a)-s:] {
		ops = append(ops, Op{'=', l})
	}
	return ops
}

func replaceAll(a, b []string) []Op {
	ops := make([]Op, 0, len(a)+len(b))
	for _, l := range a {
		ops = append(ops, Op{'-', l})
	}
	for _, l := range b {
		ops = append(ops, Op{'+', l})
	}
	return ops
}

func myers(a, b []string) []Op {
	n, m := len(a), len(b)
	if n == 0 || m == 0 {
		return replaceAll(a, b)
	}
	lim := n + m
	if lim > maxD {
		lim = maxD
	}
	off := lim + 1
	v := make([]int, 2*lim+3)
	var trace [][]int
	found := false
	for d := 0; d <= lim && !found; d++ {
		trace = append(trace, append([]int(nil), v[off-d:off+d+1]...))
		for k := -d; k <= d; k += 2 {
			var x int
			if k == -d || (k != d && v[off+k-1] < v[off+k+1]) {
				x = v[off+k+1]
			} else {
				x = v[off+k-1] + 1
			}
			y := x - k
			for x < n && y < m && a[x] == b[y] {
				x++
				y++
			}
			v[off+k] = x
			if x >= n && y >= m {
				found = true
				break
			}
		}
	}
	if !found {
		return replaceAll(a, b)
	}
	var rev []Op
	x, y := n, m
	for d := len(trace) - 1; d > 0; d-- {
		vv := trace[d]
		k := x - y
		var pk int
		if k == -d || (k != d && vv[k-1+d] < vv[k+1+d]) {
			pk = k + 1
		} else {
			pk = k - 1
		}
		px := vv[pk+d]
		py := px - pk
		for x > px && y > py {
			rev = append(rev, Op{'=', a[x-1]})
			x--
			y--
		}
		if x == px {
			rev = append(rev, Op{'+', b[y-1]})
			y--
		} else {
			rev = append(rev, Op{'-', a[x-1]})
			x--
		}
	}
	for x > 0 && y > 0 {
		rev = append(rev, Op{'=', a[x-1]})
		x--
		y--
	}
	for i, j := 0, len(rev)-1; i < j; i, j = i+1, j-1 {
		rev[i], rev[j] = rev[j], rev[i]
	}
	return rev
}

// Split breaks text into lines, dropping the empty tail after a final newline.
func Split(s string) []string {
	if s == "" {
		return nil
	}
	l := strings.Split(s, "\n")
	if l[len(l)-1] == "" {
		l = l[:len(l)-1]
	}
	return l
}

type Line struct {
	T byte
	S string
}

// MarshalJSON sends the line type as the character itself ("+", "-", " ") rather than a byte number.
func (l Line) MarshalJSON() ([]byte, error) {
	return json.Marshal(struct {
		T string `json:"t"`
		S string `json:"s"`
	}{string(l.T), l.S})
}

type Hunk struct {
	OldStart int    `json:"os"`
	OldLines int    `json:"ol"`
	NewStart int    `json:"ns"`
	NewLines int    `json:"nl"`
	Lines    []Line `json:"lines"`
}

// Hunks groups an edit script into unified hunks with ctx lines of context.
func Hunks(ops []Op, ctx int) []Hunk {
	var out []Hunk
	n := len(ops)
	i := 0
	oldN, newN := 1, 1 // 1-based line numbers of ops[i]
	for i < n {
		if ops[i].T == '=' {
			oldN++
			newN++
			i++
			continue
		}
		// start of a change: back up for context
		start := i
		for c := 0; c < ctx && start > 0 && ops[start-1].T == '='; c++ {
			start--
		}
		back := i - start
		h := Hunk{OldStart: oldN - back, NewStart: newN - back}
		j := start
		eqRun := 0
		end := i
		for j < n {
			if ops[j].T == '=' {
				eqRun++
				if eqRun > 2*ctx {
					break
				}
			} else {
				eqRun = 0
				end = j
			}
			j++
		}
		stop := end + 1 + ctx
		if stop > n {
			stop = n
		}
		for k := start; k < stop; k++ {
			o := ops[k]
			h.Lines = append(h.Lines, Line{o.T, o.S})
			if o.T != '+' {
				h.OldLines++
			}
			if o.T != '-' {
				h.NewLines++
			}
		}
		// advance counters through the consumed ops
		for k := i; k < stop; k++ {
			if ops[k].T != '+' {
				oldN++
			}
			if ops[k].T != '-' {
				newN++
			}
		}
		i = stop
		out = append(out, h)
	}
	return out
}

type Stat struct{ Add, Del int }

func Count(ops []Op) (s Stat) {
	for _, o := range ops {
		switch o.T {
		case '+':
			s.Add++
		case '-':
			s.Del++
		}
	}
	return
}

type chg struct {
	a, b  int // base[a:b] replaced by lines
	lines []string
}

func changes(ops []Op) []chg {
	var out []chg
	pos := 0
	var cur *chg
	for _, o := range ops {
		switch o.T {
		case '=':
			if cur != nil {
				out = append(out, *cur)
				cur = nil
			}
			pos++
		case '-':
			if cur == nil {
				cur = &chg{a: pos, b: pos}
			}
			cur.b++
			pos++
		case '+':
			if cur == nil {
				cur = &chg{a: pos, b: pos}
			}
			cur.lines = append(cur.lines, o.S)
		}
	}
	if cur != nil {
		out = append(out, *cur)
	}
	return out
}

func apply(base []string, lo, hi int, cs []chg) []string {
	var out []string
	pos := lo
	for _, c := range cs {
		out = append(out, base[pos:c.a]...)
		out = append(out, c.lines...)
		pos = c.b
	}
	return append(out, base[pos:hi]...)
}

func eq(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func touch(a, b chg) bool { return a.a <= b.b && b.a <= a.b }

// Merge3 merges ours and theirs against their common base. Overlapping, differing
// edits become conflict blocks; the count of blocks is returned.
func Merge3(base, ours, theirs []string, ourLabel, theirLabel string) ([]string, int) {
	co := changes(Lines(base, ours))
	ct := changes(Lines(base, theirs))
	var out []string
	pos, i, j, conflicts := 0, 0, 0, 0
	for i < len(co) || j < len(ct) {
		var cur chg
		fromO := j >= len(ct) || (i < len(co) && co[i].a <= ct[j].a)
		if fromO {
			cur = co[i]
		} else {
			cur = ct[j]
		}
		var other *chg
		if fromO && j < len(ct) {
			other = &ct[j]
		} else if !fromO && i < len(co) {
			other = &co[i]
		}
		if other == nil || !touch(cur, *other) {
			out = append(out, base[pos:cur.a]...)
			out = append(out, cur.lines...)
			pos = cur.b
			if fromO {
				i++
			} else {
				j++
			}
			continue
		}
		lo, hi := cur.a, cur.b
		if other.a < lo {
			lo = other.a
		}
		if other.b > hi {
			hi = other.b
		}
		i0, j0 := i, j
		for grew := true; grew; {
			grew = false
			for i < len(co) && co[i].a <= hi {
				if co[i].b > hi {
					hi = co[i].b
				}
				i++
				grew = true
			}
			for j < len(ct) && ct[j].a <= hi {
				if ct[j].b > hi {
					hi = ct[j].b
				}
				j++
				grew = true
			}
		}
		ro, rt := apply(base, lo, hi, co[i0:i]), apply(base, lo, hi, ct[j0:j])
		out = append(out, base[pos:lo]...)
		pos = hi
		switch {
		case eq(ro, rt):
			out = append(out, ro...)
		case eq(ro, base[lo:hi]):
			out = append(out, rt...)
		case eq(rt, base[lo:hi]):
			out = append(out, ro...)
		default:
			conflicts++
			out = append(out, "<<<<<<< "+ourLabel)
			out = append(out, ro...)
			out = append(out, "=======")
			out = append(out, rt...)
			out = append(out, ">>>>>>> "+theirLabel)
		}
	}
	out = append(out, base[pos:]...)
	return out, conflicts
}
