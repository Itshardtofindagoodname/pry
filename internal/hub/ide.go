package hub

import (
	"fmt"
	"net/http"

	"pry/internal/diff"
	"pry/internal/repo"
)

// staleFile is a file someone else changed on the lane after the editor loaded it.
type staleFile struct {
	Path      string `json:"path"`
	Ours      string `json:"ours"`      // the lane's newest version
	Merged    string `json:"merged"`    // the lane's newest with your edit folded in; clashes carry markers
	Conflicts int    `json:"conflicts"` // how many clashes the markers mark
	Gone      bool   `json:"gone"`      // the lane deleted the file meanwhile
}

// staleEdits finds the written files whose lane version moved on since the moment their text was read (the change's base).
// Saving over them blindly would erase the other person's work, so the caller refuses and hands back the merge.
func staleEdits(rp *repo.Repo, tip Hash, flat map[string]repo.Entry, changes []webChange) ([]staleFile, error) {
	flats := map[Hash]map[string]repo.Entry{}
	var out []staleFile
	for _, ch := range changes {
		p, perr := cleanPath(ch.Path)
		if ch.Base == "" || (ch.Op != "" && ch.Op != "write") || perr != nil || p == "" || ch.Encoding == "base64" {
			continue
		}
		bid, err := rp.Resolve(ch.Base)
		if err != nil {
			return nil, fmt.Errorf("the starting point %q of %s is unknown", ch.Base, p)
		}
		if bid == tip {
			continue
		}
		bflat, ok := flats[bid]
		if !ok {
			if bflat, err = rp.CommitFlat(bid); err != nil {
				return nil, err
			}
			flats[bid] = bflat
		}
		be, bok := bflat[p]
		te, tok := flat[p]
		if bok == tok && (!bok || be.Equal(te)) {
			continue // the lane hasn't touched this file
		}
		var bb, tb []byte
		if bok {
			if bb, err = rp.ReadEntry(be); err != nil {
				return nil, err
			}
		}
		if tok {
			if tb, err = rp.ReadEntry(te); err != nil {
				return nil, err
			}
			if string(tb) == ch.Content {
				continue // the lane already holds exactly this text
			}
			if repo.IsBinary(tb) {
				return nil, fmt.Errorf("%s was replaced on the lane by a file that isn't text", p)
			}
		}
		sf := staleFile{Path: p, Ours: string(tb), Gone: !tok, Merged: ch.Content}
		if tok {
			sf.Merged, sf.Conflicts = repo.MergeText(bb, tb, []byte(ch.Content), "the lane's version", "your version")
		}
		out = append(out, sf)
	}
	return out, nil
}

// hTextDiff turns pairs of old and new text into the same diff shape the moment page shows, so the editor can show
// unsaved changes without writing anything to the project.
func (s *Server) hTextDiff(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.need(w, r, "read"); !ok {
		return
	}
	var in struct {
		Files []struct {
			Path, Old, New string
			Added, Removed bool
		}
	}
	if !readJSON(w, r, &in, 32<<20) {
		return
	}
	out := []repo.FileDiff{}
	for _, f := range in.Files[:min(len(in.Files), 200)] {
		fd := repo.FileDiff{Path: f.Path, Kind: "modified"}
		if f.Added {
			fd.Kind = "added"
		} else if f.Removed {
			fd.Kind = "removed"
		}
		if len(f.Old) > 2<<20 || len(f.New) > 2<<20 {
			fd.TooBig = true
		} else {
			ops := diff.Lines(diff.Split(f.Old), diff.Split(f.New))
			st := diff.Count(ops)
			fd.Add, fd.Del, fd.Hunks = st.Add, st.Del, diff.Hunks(ops, 3)
		}
		out = append(out, fd)
	}
	writeJSON(w, 200, map[string]any{"files": out})
}
