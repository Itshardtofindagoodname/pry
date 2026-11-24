package hub

import (
	"fmt"
	"net/http"
	"sort"
	"strings"
	"time"

	"pry/internal/repo"
)

// defaultLaneName is the lane the project treats as its main line, falling back the way the browse pages do.
func defaultLaneName(c *reqCtx) string {
	lanes := c.r.Lanes()
	if _, ok := lanes[c.meta.DefaultLane]; ok {
		return c.meta.DefaultLane
	}
	if _, ok := lanes["main"]; ok {
		return "main"
	}
	names := make([]string, 0, len(lanes))
	for n := range lanes {
		names = append(names, n)
	}
	sort.Strings(names)
	if len(names) > 0 {
		return names[0]
	}
	return ""
}

// mayDrop: an admin may delete any lane; someone with write access only a lane whose moments are all in `by` already,
// so nothing is lost by deleting it.
func mayDrop(c *reqCtx, tip Hash, by string) bool {
	if levels[c.acc] >= levels["admin"] {
		return true
	}
	bt, ok := c.r.LaneTip(by)
	if !ok {
		return false
	}
	anc, _ := c.r.IsAncestor(tip, bt)
	return anc
}

type laneInfo struct {
	Name      string `json:"name"`
	Tip       string `json:"tip"`
	Time      int64  `json:"time"`
	Author    string `json:"author"`
	Msg       string `json:"msg"`
	Ahead     int    `json:"ahead"`  // moments only this lane has
	Behind    int    `json:"behind"` // moments the default lane has that this one lacks
	Default   bool   `json:"default"`
	Merged    bool   `json:"merged"` // every moment is already in the default lane
	PR        int    `json:"pr"`     // number of the open pull request proposing this lane, or 0
	CanDelete bool   `json:"canDelete"`
}

// hLanes lists every lane with how far it is from the default lane, for the lane picker and the "all lanes" page.
func (s *Server) hLanes(w http.ResponseWriter, r *http.Request) {
	c, ok := s.need(w, r, "read")
	if !ok {
		return
	}
	def := defaultLaneName(c)
	lanes := c.r.Lanes()
	defTip := lanes[def]
	defAnc, _ := c.r.Ancestors(defTip)
	open := map[string]int{}
	for _, t := range c.r.ListThreads() {
		if t.Kind == repo.KindPR && t.State == "open" && t.HeadRepo == "" {
			open[t.HeadLane] = t.N
		}
	}
	canWrite := levels[c.acc] >= levels["write"] && !c.meta.Archived
	out := []laneInfo{}
	for name, tip := range lanes {
		li := laneInfo{Name: name, Tip: tip.String(), Default: name == def, PR: open[name]}
		if cm, err := c.r.GetCommit(tip); err == nil {
			li.Time, li.Author, li.Msg = cm.Time, cm.Author, strings.SplitN(cm.Msg, "\n", 2)[0]
		}
		if anc, err := c.r.Ancestors(tip); err == nil && defAnc != nil {
			li.Ahead, li.Behind = countMissing(anc, defAnc), countMissing(defAnc, anc)
		}
		li.Merged = !li.Default && li.Ahead == 0
		li.CanDelete = canWrite && !li.Default && (li.Merged || levels[c.acc] >= levels["admin"])
		out = append(out, li)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Time != out[j].Time {
			return out[i].Time > out[j].Time
		}
		return out[i].Name < out[j].Name
	})
	writeJSON(w, 200, map[string]any{"default": def, "lanes": out, "canMerge": canWrite, "canAdmin": levels[c.acc] >= levels["admin"] && !c.meta.Archived})
}

type laneResult struct {
	Lane    string   `json:"lane"`
	Status  string   `json:"status"` // merged | already | deleted | conflict | kept | denied | missing | error
	Detail  string   `json:"detail,omitempty"`
	Files   []string `json:"files,omitempty"`
	Deleted bool     `json:"deleted,omitempty"`
}

// settlePRs marks the open pull requests that proposed this lane (into this base) as merged, now that its moments are in.
func settlePRs(c *reqCtx, lane, into, how, who string, before, after Hash) {
	for _, t := range c.r.ListThreads() {
		if t.Kind != repo.KindPR || t.State != "open" || t.HeadRepo != "" || t.HeadLane != lane || t.BaseLane != into {
			continue
		}
		c.r.UpdateThread(t.N, func(x *repo.Thread) error {
			x.State, x.MergeHow, x.MergedBy, x.MergedAt, x.MergedID, x.BaseTip = "merged", how, who, time.Now().Unix(), after, before
			x.AddEvent(repo.Event{Kind: "state", Author: who, Body: "merged", Head: after})
			return nil
		})
	}
}

// hLanesBulk merges and/or deletes several lanes at once. Each lane is its own step: one that conflicts or isn't allowed
// is reported and left alone, and never stops the others. A lane is deleted after a merge only when the merge went through.
func (s *Server) hLanesBulk(w http.ResponseWriter, r *http.Request) {
	c, ok := s.need(w, r, "write")
	if !ok {
		return
	}
	if c.meta.Archived {
		fail(w, 403, "this project is archived (read-only)")
		return
	}
	var in struct {
		Op          string   // merge | delete
		Lanes       []string // the lanes to act on
		Into        string   // merge target; default lane when empty
		How         string   // join | squash | rebase
		DeleteAfter bool
	}
	if !readJSON(w, r, &in, 1<<16) {
		return
	}
	if in.Op != "merge" && in.Op != "delete" {
		fail(w, 400, "op must be merge or delete")
		return
	}
	if len(in.Lanes) == 0 || len(in.Lanes) > 200 {
		fail(w, 400, "pick between 1 and 200 lanes")
		return
	}
	def := defaultLaneName(c)
	into := in.Into
	if into == "" {
		into = def
	}
	if in.Op == "merge" {
		if _, ok := c.r.LaneTip(into); !ok {
			fail(w, 404, "no lane %q to merge into", into)
			return
		}
		if in.How == "" {
			in.How = repo.MergeJoin
		}
		if in.How != repo.MergeJoin && in.How != repo.MergeSquash && in.How != repo.MergeRebase {
			fail(w, 400, "how must be join, squash or rebase")
			return
		}
	}
	who := "web"
	if c.user != nil {
		who = c.user.Name
	}
	// merged: this request has just folded the lane into `by`, so deleting it loses nothing even when a squash left its moments out of the ancestry
	drop := func(lane string, tip Hash, by string, merged bool) (laneResult, bool) {
		switch {
		case lane == def:
			return laneResult{Lane: lane, Status: "kept", Detail: "that's the default lane; pick another default first"}, false
		case !merged && !mayDrop(c, tip, by):
			return laneResult{Lane: lane, Status: "denied", Detail: "only an admin can delete a lane that isn't merged into " + by + " yet"}, false
		}
		if err := c.r.UpdateRef("lanes", lane, tip, Hash{}, true); err != nil {
			return laneResult{Lane: lane, Status: "error", Detail: err.Error()}, false
		}
		return laneResult{}, true
	}

	seen := map[string]bool{}
	out := []laneResult{}
	for _, lane := range in.Lanes {
		if seen[lane] {
			continue
		}
		seen[lane] = true
		tip, ok := c.r.LaneTip(lane)
		if !ok {
			out = append(out, laneResult{Lane: lane, Status: "missing", Detail: "no such lane"})
			continue
		}
		res := laneResult{Lane: lane}
		if in.Op == "delete" {
			if bad, done := drop(lane, tip, def, false); !done {
				out = append(out, bad)
				continue
			}
			res.Status, res.Deleted = "deleted", true
			out = append(out, res)
			continue
		}
		if lane == into {
			out = append(out, laneResult{Lane: lane, Status: "kept", Detail: "that's the lane everything is merged into"})
			continue
		}
		intoTip, _ := c.r.LaneTip(into)
		if has, _ := c.r.IsAncestor(tip, intoTip); has {
			res.Status, res.Detail = "already", "already in "+into
			settlePRs(c, lane, into, in.How, who, Hash{}, intoTip)
		} else {
			mr, err := c.r.MergeInto(into, tip, in.How, who, fmt.Sprintf("Merge lane %s into %s", lane, into), false)
			switch {
			case err != nil:
				out = append(out, laneResult{Lane: lane, Status: "error", Detail: err.Error()})
				continue
			case len(mr.Conflicts) > 0:
				sort.Strings(mr.Conflicts)
				out = append(out, laneResult{Lane: lane, Status: "conflict", Detail: "these files clash with " + into + "; nothing was changed", Files: mr.Conflicts})
				continue
			}
			res.Status = "merged"
			settlePRs(c, lane, into, in.How, who, intoTip, mr.ID)
		}
		if in.DeleteAfter {
			if bad, done := drop(lane, tip, into, true); done {
				res.Deleted = true
			} else {
				res.Detail = strings.TrimSpace(res.Detail + " (not deleted: " + bad.Detail + ")")
			}
		}
		out = append(out, res)
	}
	s.touch(c)
	s.dropStats(c.name)
	writeJSON(w, 200, map[string]any{"results": out})
}
