package hub

import (
	"fmt"
	"net/http"
	"sort"
	"strings"
	"time"

	"pry/internal/repo"
)

// hThreadConflicts hands the browser everything it needs to settle a pull request's conflicts.
func (s *Server) hThreadConflicts(w http.ResponseWriter, r *http.Request) {
	c, t, ok := s.threadCtx(w, r, "write")
	if !ok {
		return
	}
	if t.Kind != repo.KindPR || t.State != "open" {
		fail(w, 400, "only an open pull request has conflicts to settle")
		return
	}
	t = s.syncHead(c, t)
	tip, files, err := c.r.ConflictsOf(t.BaseLane, t.Head)
	if err != nil {
		fail(w, 409, "%v", err)
		return
	}
	ol, tl := repo.ConflictLabels(t.BaseLane)
	writeJSON(w, 200, map[string]any{"n": t.N, "title": t.Title, "tip": tip.String(), "head": t.Head.String(), "base": t.BaseLane, "lane": t.HeadLane,
		"oursLabel": ol, "theirsLabel": tl, "files": files})
}

// hThreadResolve merges a pull request using the person's answers for its conflicting files. Either every answer is
// accepted and the lane moves, or nothing changes.
func (s *Server) hThreadResolve(w http.ResponseWriter, r *http.Request) {
	c, t, ok := s.threadCtx(w, r, "write")
	if !ok {
		return
	}
	if t.Kind != repo.KindPR || t.State != "open" {
		fail(w, 400, "only an open pull request can be merged")
		return
	}
	if c.meta.Archived {
		fail(w, 403, "this project is archived (read-only)")
		return
	}
	var in struct {
		How, Message, Tip, Head string
		Files                   map[string]repo.Resolution
	}
	if !readJSON(w, r, &in, 64<<20) {
		return
	}
	if in.How == "" {
		in.How = repo.MergeJoin
	}
	if in.How != repo.MergeJoin && in.How != repo.MergeSquash {
		fail(w, 400, "how must be join or squash")
		return
	}
	t = s.syncHead(c, t)
	before, _ := c.r.LaneTip(t.BaseLane)
	if in.Tip != before.String() || in.Head != t.Head.String() {
		fail(w, 409, "%s or the proposed lane changed while you were resolving. Reload to see the newest conflicts; nothing was merged.", t.BaseLane)
		return
	}
	res, err := c.r.MergeResolved(t.BaseLane, t.Head, in.How, c.user.Name, mergeMessage(t, in.How, in.Message), in.Files)
	if err != nil {
		fail(w, 409, "%v", err)
		return
	}
	if len(res.Conflicts) > 0 { // unreachable while answers are required for every conflict; kept as a guard
		sort.Strings(res.Conflicts)
		fail(w, 409, "still in conflict: %s", strings.Join(res.Conflicts, ", "))
		return
	}
	s.recordMerge(w, c, t, in.How, before, res)
}

func mergeMessage(t *repo.Thread, how, msg string) string {
	if msg = strings.TrimSpace(msg); msg != "" {
		return msg
	}
	if how == repo.MergeSquash {
		return fmt.Sprintf("%s (#%d)", t.Title, t.N)
	}
	return fmt.Sprintf("Merge #%d: %s", t.N, t.Title)
}

// recordMerge marks the pull request merged once the lane has moved, and answers the request.
func (s *Server) recordMerge(w http.ResponseWriter, c *reqCtx, t *repo.Thread, how string, before Hash, res *repo.MergeResult) {
	nt, err := c.r.UpdateThread(t.N, func(x *repo.Thread) error {
		x.State, x.MergeHow, x.MergedBy, x.MergedAt, x.MergedID, x.BaseTip = "merged", how, c.user.Name, time.Now().Unix(), res.ID, before
		x.AddEvent(repo.Event{Kind: "state", Author: c.user.Name, Body: "merged", Head: res.ID})
		return nil
	})
	if err != nil {
		fail(w, 500, "merged, but couldn't record it: %v", err)
		return
	}
	s.touch(c)
	writeJSON(w, 200, nt)
}
