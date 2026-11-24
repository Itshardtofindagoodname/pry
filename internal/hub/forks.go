package hub

import (
	"errors"
	"net/http"
	"os"
	"sort"
	"strings"
	"time"

	"pry/internal/repo"
)

// openReadable opens a project and reports whether the user may read it.
func (s *Server) openReadable(u *User, name string) (*repo.Repo, *repo.Meta, bool) {
	rp, err := s.openRepo(name)
	if err != nil {
		return nil, nil, false
	}
	m, err := rp.GetMeta()
	if err != nil || levels[s.access(u, m)] < levels["read"] {
		return nil, nil, false
	}
	return rp, m, true
}

// isForkOf reports whether `name` is `base` or was forked (directly or through other forks) from it.
func (s *Server) isForkOf(name, base string) bool {
	for i := 0; i < 8 && name != ""; i++ {
		if name == base {
			return true
		}
		rp, err := s.openRepo(name)
		if err != nil {
			return false
		}
		m, err := rp.GetMeta()
		if err != nil {
			return false
		}
		name = m.ForkOf
	}
	return false
}

func countMissing(from, in map[Hash]bool) int {
	n := 0
	for h := range from {
		if !in[h] {
			n++
		}
	}
	return n
}

// forkLink says where a fork came from and how far apart the two are, or nil when the viewer can't see the original.
type forkLink struct {
	Of     string `json:"of"`
	By     string `json:"by"`
	Ahead  int    `json:"ahead"`  // moments only this fork has
	Behind int    `json:"behind"` // moments of the original's default lane this fork lacks
}

func (s *Server) forkLink(c *reqCtx) *forkLink {
	if c.meta.ForkOf == "" {
		return nil
	}
	up, um, ok := s.openReadable(c.user, c.meta.ForkOf)
	if !ok {
		return nil
	}
	l := &forkLink{Of: c.meta.ForkOf, By: c.meta.ForkedBy}
	mine := c.r.AllAncestors()
	theirs := up.AllAncestors()
	l.Ahead = countMissing(mine, theirs)
	if tip, ok := defaultTip(up, um, ""); ok {
		if anc, err := up.Ancestors(tip); err == nil {
			l.Behind = countMissing(anc, mine)
		}
	}
	return l
}

func (s *Server) hFork(w http.ResponseWriter, r *http.Request) {
	c, ok := s.need(w, r, "read")
	if !ok {
		return
	}
	u := s.requireUser(w, r)
	if u == nil {
		return
	}
	var in struct{ Name string }
	if !readJSON(w, r, &in, 1024) {
		return
	}
	name := strings.TrimSpace(in.Name)
	if name == "" {
		suffix := "fork"
		if s.Mode == ModeOrg {
			suffix = u.Name
		}
		name = c.name + "-" + suffix
		if len(name) > 64 {
			name = name[:64]
		}
	}
	dst, err := s.createRepo(name, "private", c.meta.Description, u.Name)
	if err != nil {
		if errors.Is(err, os.ErrExist) {
			fail(w, 409, "a project named %q already exists; pick another name for your fork", name)
		} else {
			fail(w, 400, "%v", err)
		}
		return
	}
	if _, err := dst.FetchAll(c.r); err != nil {
		s.eraseRepo(name)
		fail(w, 500, "couldn't copy the project: %v", err)
		return
	}
	m, err := dst.GetMeta()
	if err == nil {
		m.Website, m.License, m.Topics, m.Icon = c.meta.Website, c.meta.License, c.meta.Topics, c.meta.Icon
		m.DefaultLane, m.Theme, m.Density, m.Links, m.Editor = c.meta.DefaultLane, c.meta.Theme, c.meta.Density, c.meta.Links, c.meta.Editor
		m.Readme, m.DocsMode, m.Pinned = c.meta.Readme, c.meta.DocsMode, c.meta.Pinned
		m.ForkOf, m.ForkedBy = c.name, u.Name
		err = dst.SetMeta(m)
	}
	if err != nil {
		s.eraseRepo(name)
		fail(w, 500, "%v", err)
		return
	}
	writeJSON(w, 201, map[string]string{"name": name})
}

// eraseRepo removes a half-made project for good (it never held anything worth a trash can).
func (s *Server) eraseRepo(name string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if r, ok := s.repos[name]; ok {
		r.Close()
		delete(s.repos, name)
	}
	os.RemoveAll(s.repoDir(name))
}

type forkCard struct {
	Name    string   `json:"name"`
	By      string   `json:"by"`
	Created int64    `json:"created"`
	Ahead   int      `json:"ahead"`   // moments only this fork has
	Behind  int      `json:"behind"`  // moments of the original's default lane it lacks
	Last    int64    `json:"last"`    // newest moment that is the fork's own work (0: none)
	Authors []string `json:"authors"` // who made those moments
	Weeks   []int    `json:"weeks"`   // own moments per week, oldest of the last 12 first
	Status  string   `json:"status"`  // active | quiet | dormant | unchanged
	Lanes   int      `json:"lanes"`
	Desc    string   `json:"description"`
}

func (s *Server) hForks(w http.ResponseWriter, r *http.Request) {
	c, ok := s.need(w, r, "read")
	if !ok {
		return
	}
	upAll := c.r.AllAncestors()
	var upDef map[Hash]bool
	if tip, ok := defaultTip(c.r, c.meta, ""); ok {
		upDef, _ = c.r.Ancestors(tip)
	}
	now := time.Now()
	out := []forkCard{}
	for _, n := range s.listRepoNames() {
		if n == c.name {
			continue
		}
		fr, fm, ok := s.openReadable(c.user, n)
		if !ok || fm.ForkOf != c.name {
			continue
		}
		mine := fr.AllAncestors()
		fc := forkCard{Name: n, By: fm.ForkedBy, Created: fm.Created, Lanes: len(fr.Lanes()), Desc: fm.Description,
			Behind: countMissing(upDef, mine), Weeks: make([]int, 12), Authors: []string{}}
		who := map[string]bool{}
		for h := range mine {
			if upAll[h] {
				continue
			}
			cm, err := fr.GetCommit(h)
			if err != nil {
				continue
			}
			fc.Ahead++
			if cm.Time > fc.Last {
				fc.Last = cm.Time
			}
			if wk := int(now.Sub(time.Unix(cm.Time, 0)).Hours() / (24 * 7)); wk >= 0 && wk < 12 {
				fc.Weeks[11-wk]++
			}
			who[cm.Author] = true
		}
		for a := range who {
			fc.Authors = append(fc.Authors, a)
		}
		sort.Strings(fc.Authors)
		age := now.Sub(time.Unix(fc.Last, 0))
		switch {
		case fc.Ahead == 0:
			fc.Status = "unchanged"
		case age < 30*24*time.Hour:
			fc.Status = "active"
		case age < 180*24*time.Hour:
			fc.Status = "quiet"
		default:
			fc.Status = "dormant"
		}
		out = append(out, fc)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Last != out[j].Last {
			return out[i].Last > out[j].Last
		}
		return out[i].Created > out[j].Created
	})
	writeJSON(w, 200, map[string]any{"forks": out, "upstream": s.forkLink(c)})
}

// hSync brings a fork's default lane up to date with the original, when that is a straight move forward.
func (s *Server) hSync(w http.ResponseWriter, r *http.Request) {
	c, ok := s.need(w, r, "write")
	if !ok {
		return
	}
	if c.meta.Archived {
		fail(w, 403, "this project is archived (read-only)")
		return
	}
	up, um, ok := s.openReadable(c.user, c.meta.ForkOf)
	if c.meta.ForkOf == "" || !ok {
		fail(w, 404, "this project isn't a fork of something you can read")
		return
	}
	tip, ok := defaultTip(up, um, "")
	if !ok {
		fail(w, 404, "the original is empty")
		return
	}
	lane := um.DefaultLane
	if _, ok := up.Lanes()[lane]; !ok {
		lane = "main"
	}
	if err := c.r.Fetch(up, tip); err != nil {
		fail(w, 500, "%v", err)
		return
	}
	cur, has := c.r.LaneTip(lane)
	if has && cur == tip {
		writeJSON(w, 200, map[string]any{"status": "uptodate"})
		return
	}
	if err := c.r.UpdateRef("lanes", lane, cur, tip, false); err != nil {
		fail(w, 409, "%q has moments of its own, so it can't just move forward: open a pull request from the original, or join it on your machine (%v)", lane, err)
		return
	}
	s.touch(c)
	writeJSON(w, 200, map[string]any{"status": "moved", "lane": lane})
}
