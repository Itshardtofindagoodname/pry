package repo

import (
	"bytes"
	"errors"
	"fmt"
	"sort"
	"strings"
	"unicode/utf8"

	"pry/internal/diff"
)

// the tails mergeFlat puts on a conflicting file's name when the file isn't plain text
const (
	sufBinary  = " (binary: kept yours)"
	sufDeleted = " (edited on one side, deleted on the other: kept the edit)"
)

// MergeText three-way merges text. Every clash is wrapped in <<<<<<< / ======= / >>>>>>> lines; the clashes are counted.
func MergeText(base, ours, theirs []byte, ourLabel, theirLabel string) (string, int) {
	lines, n := diff.Merge3(diff.Split(string(base)), diff.Split(string(ours)), diff.Split(string(theirs)), ourLabel, theirLabel)
	text := strings.Join(lines, "\n")
	if len(lines) > 0 && (bytes.HasSuffix(ours, []byte("\n")) || bytes.HasSuffix(theirs, []byte("\n"))) {
		text += "\n"
	}
	return text, n
}

// ConflictLabels are the names written on the marker lines when a lane is merged into a base lane.
func ConflictLabels(lane string) (ours, theirs string) { return lane, "this lane" }

// Resolution is a person's answer for one conflicting file: its finished text, or which side to keep.
type Resolution struct {
	Content *string `json:"content,omitempty"` // the finished text (text files only)
	Take    string  `json:"take,omitempty"`    // ours | theirs | none (the file ends up deleted)
}

// Conflict is one file that the base lane and the proposed lane changed in ways that can't be combined on their own.
type Conflict struct {
	Path   string `json:"path"`
	Kind   string `json:"kind"`             // text | binary | ours-deleted | theirs-deleted
	Merged string `json:"merged,omitempty"` // text: both versions with markers around every clash
	Ours   string `json:"ours,omitempty"`   // text: the base lane's whole file
	Theirs string `json:"theirs,omitempty"` // text: the proposed lane's whole file
}

type mergePlan struct {
	base, ours, theirs, res map[string]Entry
	extra                   map[string][]byte
	conflicts               []string
}

// planMerge is the three-way merge of a lane's tip with a proposed moment, before anything is written.
func (r *Repo) planMerge(lane string, tip, head Hash) (*mergePlan, error) {
	p := &mergePlan{base: map[string]Entry{}}
	var err error
	if p.ours, err = r.CommitFlat(tip); err != nil {
		return nil, err
	}
	if p.theirs, err = r.CommitFlat(head); err != nil {
		return nil, err
	}
	if bh, ok := r.MergeBase(tip, head); ok {
		if p.base, err = r.CommitFlat(bh); err != nil {
			return nil, err
		}
	}
	ol, tl := ConflictLabels(lane)
	p.res, p.extra, p.conflicts, err = r.mergeFlat(p.base, p.ours, p.theirs, ol, tl)
	return p, err
}

// kinds maps each conflicting path to what is wrong with it.
func (p *mergePlan) kinds() map[string]string {
	k := map[string]string{}
	for _, c := range p.conflicts {
		switch {
		case p.extra[c] != nil:
			k[c] = "text"
		case strings.HasSuffix(c, sufBinary):
			k[strings.TrimSuffix(c, sufBinary)] = "binary"
		case strings.HasSuffix(c, sufDeleted):
			path := strings.TrimSuffix(c, sufDeleted)
			if _, ok := p.ours[path]; ok {
				k[path] = "theirs-deleted" // the proposed lane deleted a file the base lane edited
			} else {
				k[path] = "ours-deleted"
			}
		}
	}
	return k
}

// ConflictsOf lists what must be settled before `head` can merge into `lane`, with the tip it was worked out against.
func (r *Repo) ConflictsOf(lane string, head Hash) (Hash, []Conflict, error) {
	tip, ok := r.LaneTip(lane)
	if !ok {
		return Hash{}, nil, fmt.Errorf("no lane %q to merge into", lane)
	}
	p, err := r.planMerge(lane, tip, head)
	if err != nil {
		return Hash{}, nil, err
	}
	kinds := p.kinds()
	paths := make([]string, 0, len(kinds))
	for path := range kinds {
		paths = append(paths, path)
	}
	sort.Strings(paths)
	out := make([]Conflict, 0, len(paths))
	for _, path := range paths {
		c := Conflict{Path: path, Kind: kinds[path]}
		if c.Kind == "text" {
			ob, err := r.ReadEntry(p.ours[path])
			if err != nil {
				return Hash{}, nil, err
			}
			tb, err := r.ReadEntry(p.theirs[path])
			if err != nil {
				return Hash{}, nil, err
			}
			if utf8.Valid(ob) && utf8.Valid(tb) && utf8.Valid(p.extra[path]) {
				c.Merged, c.Ours, c.Theirs = string(p.extra[path]), string(ob), string(tb)
			} else {
				c.Kind = "binary" // text the browser can't hold without changing bytes: pick a side instead
			}
		}
		out = append(out, c)
	}
	return tip, out, nil
}

// applyFix puts a person's answers into the merge. Every conflicting file needs one, and nothing else may have one.
func (r *Repo) applyFix(p *mergePlan, lane string, fix map[string]Resolution) error {
	kinds := p.kinds()
	var missing, extra []string
	for path := range kinds {
		if _, ok := fix[path]; !ok {
			missing = append(missing, path)
		}
	}
	for path := range fix {
		if _, ok := kinds[path]; !ok {
			extra = append(extra, path)
		}
	}
	sort.Strings(missing)
	sort.Strings(extra)
	if len(missing) > 0 {
		return fmt.Errorf("still to settle: %s", strings.Join(missing, ", "))
	}
	if len(extra) > 0 {
		return fmt.Errorf("these files are not in conflict (the lanes changed since you opened this; reload): %s", strings.Join(extra, ", "))
	}
	ol, tl := ConflictLabels(lane)
	for path, f := range fix {
		switch {
		case f.Content != nil:
			if kinds[path] != "text" {
				return fmt.Errorf("%s isn't text the browser can edit: choose a side for it", path)
			}
			for _, line := range strings.Split(*f.Content, "\n") {
				if line = strings.TrimSuffix(line, "\r"); line == "<<<<<<< "+ol || line == ">>>>>>> "+tl {
					return fmt.Errorf("%s still has a conflict marker (%s)", path, line)
				}
			}
			mode := uint32(0o644)
			if e, ok := p.ours[path]; ok {
				mode = e.Mode
			}
			e, err := r.NewEntry([]byte(*f.Content), mode)
			if err != nil {
				return err
			}
			p.res[path] = e
		case f.Take == "ours" || f.Take == "theirs":
			side := p.ours
			if f.Take == "theirs" {
				side = p.theirs
			}
			if e, ok := side[path]; ok {
				p.res[path] = e
			} else {
				delete(p.res, path)
			}
		case f.Take == "none":
			delete(p.res, path)
		default:
			return errors.New(path + ": give the finished text, or take: ours, theirs or none")
		}
	}
	return nil
}
