package hub

import (
	"errors"
	"fmt"
	"net/http"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"

	"pry/internal/repo"
)

var errNoop = errors.New("no change")

type threadCard struct {
	N        int      `json:"n"`
	Kind     string   `json:"kind"`
	Title    string   `json:"title"`
	State    string   `json:"state"`
	Author   string   `json:"author"`
	Created  int64    `json:"created"`
	Updated  int64    `json:"updated"`
	Labels   []string `json:"labels"`
	Summary  string   `json:"summary"`
	Replies  int      `json:"replies"`
	HeadRepo string   `json:"headRepo,omitempty"`
	HeadLane string   `json:"headLane,omitempty"`
	BaseLane string   `json:"baseLane,omitempty"`
	Review   string   `json:"review,omitempty"` // approved | changes | ""
	Repo     string   `json:"repo,omitempty"`   // set on cross-project lists
}

// reviewState is "changes" if anyone's latest verdict asks for changes, else "approved" if anyone approved.
func reviewState(t *repo.Thread) string {
	latest := map[string]string{}
	for _, e := range t.Events {
		if e.Kind == "review" && (e.Verdict == "approve" || e.Verdict == "changes") {
			latest[e.Author] = e.Verdict
		}
	}
	out := ""
	for _, v := range latest {
		if v == "changes" {
			return "changes"
		}
		out = "approved"
	}
	return out
}

func cardOf(t *repo.Thread) threadCard {
	sum := t.Summary
	if len(sum) > 200 {
		sum = sum[:200]
	}
	replies := 0
	for _, e := range t.Events {
		if e.Kind == "comment" || e.Kind == "review" {
			replies++
		}
	}
	tc := threadCard{N: t.N, Kind: t.Kind, Title: t.Title, State: t.State, Author: t.Author, Created: t.Created, Updated: t.Updated,
		Labels: t.Labels, Summary: sum, Replies: replies, HeadRepo: t.HeadRepo, HeadLane: t.HeadLane, BaseLane: t.BaseLane}
	if t.Kind == repo.KindPR {
		tc.Review = reviewState(t)
	}
	return tc
}

func (s *Server) writeAllowed(c *reqCtx) bool { return levels[c.acc] >= levels["write"] }

// canEditThread: the person who opened it, or anyone who can write to the project.
func (s *Server) canEditThread(c *reqCtx, t *repo.Thread) bool {
	return s.writeAllowed(c) || (c.user != nil && c.user.Name == t.Author)
}

// threadCtx resolves {name} and {n}, answering the client itself when it can't.
func (s *Server) threadCtx(w http.ResponseWriter, r *http.Request, level string) (*reqCtx, *repo.Thread, bool) {
	c, ok := s.need(w, r, level)
	if !ok {
		return nil, nil, false
	}
	n, err := strconv.Atoi(r.PathValue("n"))
	if err != nil {
		fail(w, 404, "no such item")
		return nil, nil, false
	}
	t, err := c.r.GetThread(n)
	if err != nil {
		fail(w, 404, "no item #%s in %s", r.PathValue("n"), c.name)
		return nil, nil, false
	}
	return c, t, true
}

func (s *Server) hThreads(w http.ResponseWriter, r *http.Request) {
	c, ok := s.need(w, r, "read")
	if !ok {
		return
	}
	q := r.URL.Query()
	kind, state := q.Get("kind"), q.Get("state")
	if state == "" {
		state = "open"
	}
	items := []threadCard{}
	counts := map[string]map[string]int{repo.KindPR: {"open": 0, "done": 0}, repo.KindIssue: {"open": 0, "done": 0}}
	for _, t := range c.r.ListThreads() {
		if t.State == "open" {
			counts[t.Kind]["open"]++
		} else {
			counts[t.Kind]["done"]++
		}
		if (kind == "" || t.Kind == kind) && (state == "all" || (state == "open") == (t.State == "open")) {
			items = append(items, cardOf(t))
		}
	}
	writeJSON(w, 200, map[string]any{"items": items, "counts": counts})
}

func cleanLabels(in []string) []string {
	out := []string{}
	seen := map[string]bool{}
	for _, l := range in {
		l = strings.ToLower(strings.TrimSpace(l))
		if l != "" && len(l) <= 30 && !seen[l] && len(out) < 10 {
			seen[l] = true
			out = append(out, l)
		}
	}
	return out
}

func (s *Server) hNewThread(w http.ResponseWriter, r *http.Request) {
	c, ok := s.need(w, r, "read")
	if !ok {
		return
	}
	if s.requireUser(w, r) == nil {
		return
	}
	if c.meta.Archived {
		fail(w, 403, "this project is archived (read-only)")
		return
	}
	var in struct {
		Kind, Title, Body, HeadRepo, HeadLane, BaseLane string
		Labels                                          []string
	}
	if !readJSON(w, r, &in, 128<<10) {
		return
	}
	in.Title = strings.TrimSpace(in.Title)
	if in.Kind != repo.KindPR && in.Kind != repo.KindIssue {
		fail(w, 400, "kind must be pr or issue")
		return
	}
	if in.Title == "" || len(in.Title) > 200 || len(in.Body) > 20000 {
		fail(w, 400, "a title is required (max 200 characters); the description can be up to 20,000")
		return
	}
	t := &repo.Thread{Kind: in.Kind, Title: in.Title, Body: in.Body, Author: c.user.Name, State: "open", Labels: []string{}}
	if s.writeAllowed(c) {
		t.Labels = cleanLabels(in.Labels)
	}
	if in.Kind == repo.KindPR {
		if msg, code := s.preparePR(c, t, in.HeadRepo, in.HeadLane, in.BaseLane); msg != "" {
			fail(w, code, "%s", msg)
			return
		}
	}
	t, err := c.r.NewThread(t)
	if err != nil {
		fail(w, 500, "%v", err)
		return
	}
	s.touch(c)
	writeJSON(w, 201, map[string]int{"n": t.N})
}

// preparePR checks the lanes, copies a fork's moments into this project and fills in the pull request.
func (s *Server) preparePR(c *reqCtx, t *repo.Thread, headRepo, headLane, baseLane string) (string, int) {
	if baseLane == "" {
		baseLane = c.meta.DefaultLane
	}
	baseTip, ok := c.r.LaneTip(baseLane)
	if !ok {
		return fmt.Sprintf("there is no lane %q in %s to merge into", baseLane, c.name), 404
	}
	hr, hname := c.r, ""
	if headRepo != "" && headRepo != c.name {
		var ok bool
		if hr, _, ok = s.openReadable(c.user, headRepo); !ok {
			return fmt.Sprintf("no project named %q", headRepo), 404
		}
		if !s.isForkOf(headRepo, c.name) {
			return "a pull request can come from this project or from a fork of it", 400
		}
		hname = headRepo
	}
	head, ok := hr.LaneTip(headLane)
	if !ok {
		return fmt.Sprintf("there is no lane %q to propose", headLane), 404
	}
	if hname == "" && headLane == baseLane {
		return "pick a lane other than the one you're merging into", 400
	}
	if hname != "" {
		if err := c.r.Fetch(hr, head); err != nil {
			return "couldn't copy the fork's moments: " + err.Error(), 500
		}
	}
	if anc, _ := c.r.IsAncestor(head, baseTip); anc {
		return fmt.Sprintf("nothing to propose: %q already contains every moment of that lane", baseLane), 400
	}
	for _, x := range c.r.ListThreads() {
		if x.Kind == repo.KindPR && x.State == "open" && x.HeadRepo == hname && x.HeadLane == headLane && x.BaseLane == baseLane {
			return fmt.Sprintf("pull request #%d already proposes this lane", x.N), 409
		}
	}
	t.HeadRepo, t.HeadLane, t.BaseLane, t.Head = hname, headLane, baseLane, head
	return "", 0
}

// syncHead notices when the proposed lane has moved on and records it, so the pull request always shows the newest work.
func (s *Server) syncHead(c *reqCtx, t *repo.Thread) *repo.Thread {
	if t.Kind != repo.KindPR || t.State != "open" {
		return t
	}
	hr := c.r
	if t.HeadRepo != "" {
		var err error
		if hr, err = s.openRepo(t.HeadRepo); err != nil {
			return t
		}
	}
	tip, ok := hr.LaneTip(t.HeadLane)
	if !ok || tip == t.Head {
		return t
	}
	if hr != c.r && c.r.Fetch(hr, tip) != nil {
		return t
	}
	line := ""
	if cm, err := c.r.GetCommit(tip); err == nil {
		line = strings.SplitN(cm.Msg, "\n", 2)[0]
	}
	nt, err := c.r.UpdateThread(t.N, func(x *repo.Thread) error {
		if x.Head == tip {
			return errNoop
		}
		x.Head = tip
		x.AddEvent(repo.Event{Kind: "push", Head: tip, Body: line})
		return nil
	})
	if err != nil && !errors.Is(err, errNoop) {
		return t
	}
	return nt
}

type prStatus struct {
	Ahead      []logItem `json:"ahead"`      // the moments this pull request adds
	Behind     int       `json:"behind"`     // moments the base lane has that the lane lacks
	Fast       bool      `json:"fast"`       // the base lane hasn't moved: merging just moves it forward
	Conflicts  []string  `json:"conflicts"`  // files that conflict with the base lane right now
	Mergeable  bool      `json:"mergeable"`  // join and squash would succeed
	RebaseNote string    `json:"rebaseNote"` // empty when a straight-line merge would work, otherwise why not
	BaseGone   bool      `json:"baseGone"`
}

func (s *Server) statusOf(c *reqCtx, t *repo.Thread) *prStatus {
	st := &prStatus{Ahead: []logItem{}, Conflicts: []string{}}
	baseTip, ok := c.r.LaneTip(t.BaseLane)
	if t.State == "merged" && !t.BaseTip.IsZero() {
		baseTip, ok = t.BaseTip, true
	}
	if !ok {
		st.BaseGone = true
		return st
	}
	anc, _ := c.r.Ancestors(baseTip)
	hist, _ := c.r.History(t.Head, 300)
	for _, h := range hist {
		if anc[h] {
			continue
		}
		if cm, err := c.r.GetCommit(h); err == nil {
			st.Ahead = append(st.Ahead, toItem(h, cm))
		}
	}
	if headAnc, err := c.r.Ancestors(t.Head); err == nil {
		st.Behind = countMissing(anc, headAnc)
	}
	if t.State != "open" {
		return st
	}
	if ok, _ := c.r.IsAncestor(baseTip, t.Head); ok {
		st.Fast = true
	}
	if res, err := c.r.MergeInto(t.BaseLane, t.Head, repo.MergeJoin, "", "", true); err == nil {
		st.Mergeable = len(res.Conflicts) == 0
		if res.Conflicts != nil {
			st.Conflicts = res.Conflicts
		}
	}
	if res, err := c.r.MergeInto(t.BaseLane, t.Head, repo.MergeRebase, "", "", true); err != nil {
		st.RebaseNote = err.Error()
	} else if len(res.Conflicts) > 0 {
		st.RebaseNote = "these files conflict when the moments are replayed one by one: " + strings.Join(res.Conflicts, ", ")
	}
	return st
}

func (s *Server) hThread(w http.ResponseWriter, r *http.Request) {
	c, t, ok := s.threadCtx(w, r, "read")
	if !ok {
		return
	}
	out := map[string]any{"thread": t, "canEdit": s.canEditThread(c, t), "canMerge": s.writeAllowed(c) && !c.meta.Archived}
	if t.Kind == repo.KindPR {
		t = s.syncHead(c, t)
		out["thread"] = t
		out["status"] = s.statusOf(c, t)
	}
	writeJSON(w, 200, out)
}

// compareFlats diffs two file lists the way the compare page does (first 200 changed files).
func compareFlats(r *repo.Repo, af, bf map[string]repo.Entry) ([]repo.FileDiff, error) {
	changes := repo.DiffFlat(af, bf)
	if len(changes) > 200 {
		changes = changes[:200]
	}
	oa, ob := map[string]repo.Entry{}, map[string]repo.Entry{}
	for _, ch := range changes {
		if e, ok := af[ch.Path]; ok {
			oa[ch.Path] = e
		}
		if e, ok := bf[ch.Path]; ok {
			ob[ch.Path] = e
		}
	}
	return r.DiffFlats(oa, ob, 3)
}

// hThreadDiff shows what the pull request changes: the lane compared with where it left the base lane.
func (s *Server) hThreadDiff(w http.ResponseWriter, r *http.Request) {
	c, t, ok := s.threadCtx(w, r, "read")
	if !ok || t.Kind != repo.KindPR {
		if ok {
			fail(w, 400, "only pull requests have a diff")
		}
		return
	}
	t = s.syncHead(c, t)
	baseTip, ok := c.r.LaneTip(t.BaseLane)
	if !t.BaseTip.IsZero() {
		baseTip, ok = t.BaseTip, true
	}
	bf := map[string]repo.Entry{}
	if ok {
		if mb, found := c.r.MergeBase(baseTip, t.Head); found {
			var err error
			if bf, err = c.r.CommitFlat(mb); err != nil {
				fail(w, 500, "%v", err)
				return
			}
		}
	}
	hf, err := c.r.CommitFlat(t.Head)
	if err != nil {
		fail(w, 500, "%v", err)
		return
	}
	files, err := compareFlats(c.r, bf, hf)
	if err != nil {
		fail(w, 500, "%v", err)
		return
	}
	writeJSON(w, 200, map[string]any{"files": orEmpty(files), "head": t.Head})
}

func (s *Server) hThreadComment(w http.ResponseWriter, r *http.Request) {
	c, t, ok := s.threadCtx(w, r, "read")
	if !ok || s.requireUser(w, r) == nil {
		return
	}
	if c.meta.Archived {
		fail(w, 403, "this project is archived (read-only)")
		return
	}
	var in struct{ Body string }
	if !readJSON(w, r, &in, 64<<10) {
		return
	}
	in.Body = strings.TrimSpace(in.Body)
	if in.Body == "" || len(in.Body) > 20000 {
		fail(w, 400, "write something (up to 20,000 characters)")
		return
	}
	nt, err := c.r.UpdateThread(t.N, func(x *repo.Thread) error {
		x.AddEvent(repo.Event{Kind: "comment", Author: c.user.Name, Body: in.Body})
		return nil
	})
	if err != nil {
		fail(w, 500, "%v", err)
		return
	}
	writeJSON(w, 200, nt)
}

// hThreadReview takes a whole review at once: a verdict, a note and every line comment, as one entry.
func (s *Server) hThreadReview(w http.ResponseWriter, r *http.Request) {
	c, t, ok := s.threadCtx(w, r, "read")
	if !ok || s.requireUser(w, r) == nil {
		return
	}
	if t.Kind != repo.KindPR {
		fail(w, 400, "only pull requests can be reviewed")
		return
	}
	if c.meta.Archived {
		fail(w, 403, "this project is archived (read-only)")
		return
	}
	var in struct {
		Verdict, Body string
		Comments      []repo.LineComment
	}
	if !readJSON(w, r, &in, 512<<10) {
		return
	}
	if in.Verdict == "" {
		in.Verdict = "comment"
	}
	switch in.Verdict {
	case "comment":
	case "approve", "changes":
		if !s.writeAllowed(c) {
			fail(w, 403, "you need write access to approve or ask for changes")
			return
		}
	default:
		fail(w, 400, "verdict must be comment, approve or changes")
		return
	}
	in.Body = strings.TrimSpace(in.Body)
	if len(in.Comments) > 200 || len(in.Body) > 20000 || (in.Body == "" && len(in.Comments) == 0 && in.Verdict == "comment") {
		fail(w, 400, "a review needs a note or at least one line comment (at most 200)")
		return
	}
	for i := range in.Comments {
		lc := &in.Comments[i]
		p, err := cleanPath(lc.Path)
		lc.Text = strings.TrimSpace(lc.Text)
		if err != nil || p == "" || lc.Line < 1 || lc.Line > 1_000_000 || lc.Text == "" || len(lc.Text) > 4000 {
			fail(w, 400, "line comment %d needs a file, a line number and some text", i+1)
			return
		}
		lc.Path = p
	}
	nt, err := c.r.UpdateThread(t.N, func(x *repo.Thread) error {
		x.AddEvent(repo.Event{Kind: "review", Author: c.user.Name, Body: in.Body, Verdict: in.Verdict, Comments: in.Comments, Head: x.Head})
		return nil
	})
	if err != nil {
		fail(w, 500, "%v", err)
		return
	}
	writeJSON(w, 200, nt)
}

func (s *Server) hThreadEdit(w http.ResponseWriter, r *http.Request) {
	c, t, ok := s.threadCtx(w, r, "read")
	if !ok || s.requireUser(w, r) == nil {
		return
	}
	if !s.canEditThread(c, t) {
		fail(w, 403, "only the author or someone with write access can change this")
		return
	}
	if c.meta.Archived {
		fail(w, 403, "this project is archived (read-only)")
		return
	}
	var in struct {
		Title, Body, Summary, State *string
		Labels                      *[]string
	}
	if !readJSON(w, r, &in, 128<<10) {
		return
	}
	nt, err := c.r.UpdateThread(t.N, func(x *repo.Thread) error {
		if in.Title != nil {
			v := strings.TrimSpace(*in.Title)
			if v == "" || len(v) > 200 {
				return errors.New("the title is required (max 200 characters)")
			}
			x.Title = v
		}
		if in.Body != nil {
			if len(*in.Body) > 20000 {
				return errors.New("the description is too long")
			}
			x.Body = *in.Body
		}
		if in.Summary != nil {
			if len(*in.Summary) > 2000 {
				return errors.New("the summary is too long (max 2,000 characters)")
			}
			x.Summary, x.SummaryBy, x.SummaryAt = strings.TrimSpace(*in.Summary), c.user.Name, time.Now().Unix()
		}
		if in.Labels != nil {
			if !s.writeAllowed(c) {
				return errors.New("only people with write access can change labels")
			}
			x.Labels = cleanLabels(*in.Labels)
		}
		if in.State != nil && *in.State != x.State {
			switch {
			case x.State == "merged":
				return errors.New("a merged pull request can't be reopened")
			case *in.State != "open" && *in.State != "closed":
				return errors.New("state must be open or closed")
			}
			x.State = *in.State
			x.AddEvent(repo.Event{Kind: "state", Author: c.user.Name, Body: x.State})
		}
		return nil
	})
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			fail(w, 404, "no such item")
		} else {
			fail(w, 400, "%v", err)
		}
		return
	}
	writeJSON(w, 200, nt)
}

func (s *Server) hThreadMerge(w http.ResponseWriter, r *http.Request) {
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
	var in struct{ How, Message string }
	if !readJSON(w, r, &in, 8192) {
		return
	}
	if in.How == "" {
		in.How = repo.MergeJoin
	}
	if in.How != repo.MergeJoin && in.How != repo.MergeSquash && in.How != repo.MergeRebase {
		fail(w, 400, "how must be join, squash or rebase")
		return
	}
	t = s.syncHead(c, t)
	before, _ := c.r.LaneTip(t.BaseLane)
	res, err := c.r.MergeInto(t.BaseLane, t.Head, in.How, c.user.Name, mergeMessage(t, in.How, in.Message), false)
	if err != nil {
		fail(w, 409, "%v", err)
		return
	}
	if len(res.Conflicts) > 0 {
		sort.Strings(res.Conflicts)
		fail(w, 409, "can't merge yet: these files conflict with %s (%s). Bring %s into your lane, fix them and push again.", t.BaseLane, strings.Join(res.Conflicts, ", "), t.BaseLane)
		return
	}
	s.recordMerge(w, c, t, in.How, before, res)
}

// hContains answers "which lanes and marks already have this moment?" without a trip to the command line.
func (s *Server) hContains(w http.ResponseWriter, r *http.Request) {
	c, ok := s.need(w, r, "read")
	if !ok {
		return
	}
	h, err := c.r.Resolve(r.URL.Query().Get("id"))
	if err != nil {
		fail(w, 404, "%v", err)
		return
	}
	lanes, marks := []string{}, []string{}
	for n, tip := range c.r.Lanes() {
		if ok, _ := c.r.IsAncestor(h, tip); ok {
			lanes = append(lanes, n)
		}
	}
	for n, tip := range c.r.Marks() {
		if ok, _ := c.r.IsAncestor(h, tip); ok {
			marks = append(marks, n)
		}
	}
	sort.Strings(lanes)
	sort.Strings(marks)
	writeJSON(w, 200, map[string]any{"lanes": lanes, "marks": marks})
}

// hWork lists open pull requests and issues across every project the viewer can read: theirs, and the ones waiting on them.
func (s *Server) hWork(w http.ResponseWriter, r *http.Request) {
	u := s.principal(r)
	if s.Mode == ModeOrg && u == nil {
		fail(w, 401, "sign in first")
		return
	}
	mine, review := []threadCard{}, []threadCard{}
	for _, n := range s.listRepoNames() {
		rp, m, ok := s.openReadable(u, n)
		if !ok {
			continue
		}
		canWrite := levels[s.access(u, m)] >= levels["write"]
		for _, t := range rp.ListThreads() {
			if t.State != "open" {
				continue
			}
			tc := cardOf(t)
			tc.Repo = n
			switch {
			case u != nil && t.Author == u.Name:
				mine = append(mine, tc)
			case canWrite && t.Kind == repo.KindPR:
				review = append(review, tc)
			}
		}
	}
	byNew := func(l []threadCard) {
		sort.Slice(l, func(i, j int) bool { return l[i].Updated > l[j].Updated })
	}
	byNew(mine)
	byNew(review)
	writeJSON(w, 200, map[string]any{"mine": mine[:min(len(mine), 30)], "review": review[:min(len(review), 30)]})
}
