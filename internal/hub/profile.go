package hub

import (
	"fmt"
	"net/http"
	"path"
	"sort"
	"strconv"
	"strings"
	"time"

	"pry/internal/repo"
)

// Profile is what a person says about themselves on their home page.
type Profile struct {
	Display  string   `json:"display"`
	Bio      string   `json:"bio"`
	Location string   `json:"location"`
	Website  string   `json:"website"`
	Stack    []string `json:"stack"`   // languages and tools they work with
	Setup    []Pair   `json:"setup"`   // editor, OS, terminal, keyboard…
	Aliases  []string `json:"aliases"` // other author names or emails that are also them
	Theme    string   `json:"theme"`   // the colour theme everyone sees on their pages ("" = Chalk)
	Surface  string   `json:"surface"` // how panels are drawn: flat, glass, soft or hard ("" = flat)
}

// The keys web-src/src/themes.js knows. Keep both lists in step.
var themeKeys = map[string]bool{"chalk": true, "latte": true, "solarized-light": true, "gruvbox-light": true, "rosepine-dawn": true, "night": true, "tornedo": true,
	"mocha": true, "macchiato": true, "frappe": true, "nord": true, "dracula": true, "monokai": true, "tokyonight": true, "gruvbox": true, "rosepine": true, "solarized-dark": true}
var surfaceKeys = map[string]bool{"flat": true, "glass": true, "soft": true, "hard": true}

type Pair struct {
	Label string `json:"label"`
	Value string `json:"value"`
}

func cleanList(in []string, max, each int) []string {
	out := []string{}
	for _, v := range in {
		if v = strings.TrimSpace(v); v != "" && len(v) <= each && len(out) < max {
			out = append(out, v)
		}
	}
	return out
}

func (p *Profile) clean() error {
	p.Display, p.Bio, p.Location, p.Website = strings.TrimSpace(p.Display), strings.TrimSpace(p.Bio), strings.TrimSpace(p.Location), strings.TrimSpace(p.Website)
	if len(p.Display) > 60 || len(p.Bio) > 500 || len(p.Location) > 80 || len(p.Website) > 200 {
		return fmt.Errorf("a field is too long (name 60, about 500, location 80, website 200)")
	}
	if w := strings.ToLower(p.Website); p.Website != "" && !strings.HasPrefix(w, "https://") && !strings.HasPrefix(w, "http://") {
		return fmt.Errorf("website must start with http:// or https://")
	}
	if (p.Theme != "" && !themeKeys[p.Theme]) || (p.Surface != "" && !surfaceKeys[p.Surface]) {
		return fmt.Errorf("unknown theme or surface")
	}
	p.Stack = cleanList(p.Stack, 40, 30)
	p.Aliases = cleanList(p.Aliases, 10, 80)
	setup := []Pair{}
	for _, x := range p.Setup {
		x.Label, x.Value = strings.TrimSpace(x.Label), strings.TrimSpace(x.Value)
		if x.Label != "" && x.Value != "" && len(x.Label) <= 30 && len(x.Value) <= 120 && len(setup) < 20 {
			setup = append(setup, x)
		}
	}
	p.Setup = setup
	return nil
}

func (s *Server) userExists(name string, me *User) (joined int64, role string, ok bool) {
	if s.Mode == ModeLocal {
		return 0, "owner", me != nil && me.Name == name
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, u := range s.cfg.Users {
		if u.Name == name {
			return u.Created, u.Role, true
		}
	}
	return 0, "", false
}

func (s *Server) hUser(w http.ResponseWriter, r *http.Request) {
	me := s.principal(r)
	if s.Mode == ModeOrg && me == nil {
		fail(w, 401, "sign in first")
		return
	}
	name := r.PathValue("user")
	joined, role, ok := s.userExists(name, me)
	if !ok {
		fail(w, 404, "no person named %q", name)
		return
	}
	s.mu.Lock()
	p := s.cfg.Profiles[name]
	s.mu.Unlock()
	if p.Stack == nil {
		p.Stack = []string{}
	}
	if p.Setup == nil {
		p.Setup = []Pair{}
	}
	if p.Aliases == nil {
		p.Aliases = []string{}
	}
	canEdit := me != nil && (me.Name == name || me.Role == "owner")
	writeJSON(w, 200, map[string]any{"name": name, "role": role, "joined": joined, "profile": p, "canEdit": canEdit})
}

func (s *Server) hSetProfile(w http.ResponseWriter, r *http.Request) {
	me := s.requireUser(w, r)
	if me == nil {
		return
	}
	name := r.PathValue("user")
	if _, _, ok := s.userExists(name, me); !ok {
		fail(w, 404, "no person named %q", name)
		return
	}
	if me.Name != name && me.Role != "owner" {
		fail(w, 403, "you can only edit your own profile")
		return
	}
	var p Profile
	if !readJSON(w, r, &p, 64<<10) {
		return
	}
	if err := p.clean(); err != nil {
		fail(w, 400, "%v", err)
		return
	}
	s.mu.Lock()
	if s.cfg.Profiles == nil {
		s.cfg.Profiles = map[string]Profile{}
	}
	s.cfg.Profiles[name] = p
	err := s.saveLocked()
	for k := range s.acts { // the aliases may have changed what counts as theirs
		delete(s.acts, k)
	}
	s.mu.Unlock()
	if err != nil {
		fail(w, 500, "%v", err)
		return
	}
	writeJSON(w, 200, p)
}

// ---- activity ----

type cachedAct struct {
	at time.Time
	v  *Activity
}

type repoAct struct {
	Name    string `json:"name"`
	Moments int    `json:"moments"` // all time
	Year    int    `json:"year"`    // last 12 months
	Share   int    `json:"share"`   // percent of the project's moments that are theirs
	Last    int64  `json:"last"`
}

type recentMoment struct {
	Repo string `json:"repo"`
	ID   string `json:"id"`
	Msg  string `json:"msg"`
	Time int64  `json:"time"`
}

type langShare struct {
	Name string  `json:"name"`
	Pct  float64 `json:"pct"`
}

type Activity struct {
	Today      string         `json:"today"`
	Days       map[string]int `json:"days"` // "2026-11-04" -> moments that day (the last 53 weeks)
	Total      int            `json:"total"`
	Year       int            `json:"year"`
	ActiveDays int            `json:"activeDays"`
	Current    int            `json:"current"`
	Longest    int            `json:"longest"`
	BusiestDay string         `json:"busiestDay"`
	BusiestN   int            `json:"busiestN"`
	First      int64          `json:"first"`
	Hours      [7][24]int     `json:"hours"` // Monday=0, local hour, last 12 months
	Months     []monthN       `json:"months"`
	Repos      []repoAct      `json:"repos"`
	Recent     []recentMoment `json:"recent"`
	Langs      []langShare    `json:"langs"`
	Work       workCounts     `json:"work"`
}

type monthN struct {
	M string `json:"m"`
	N int    `json:"n"`
}

type workCounts struct {
	PRs      int `json:"prs"`
	Merged   int `json:"merged"`
	Issues   int `json:"issues"`
	Reviews  int `json:"reviews"`
	Comments int `json:"comments"`
}

var langOf = map[string]string{".go": "Go", ".js": "JavaScript", ".mjs": "JavaScript", ".jsx": "JavaScript", ".ts": "TypeScript", ".tsx": "TypeScript",
	".py": "Python", ".rs": "Rust", ".java": "Java", ".kt": "Kotlin", ".swift": "Swift", ".c": "C", ".h": "C", ".cc": "C++", ".cpp": "C++", ".hpp": "C++",
	".cs": "C#", ".rb": "Ruby", ".php": "PHP", ".sh": "Shell", ".ps1": "PowerShell", ".lua": "Lua", ".dart": "Dart", ".scala": "Scala", ".ex": "Elixir",
	".exs": "Elixir", ".hs": "Haskell", ".sql": "SQL", ".html": "HTML", ".css": "CSS", ".scss": "CSS", ".vue": "Vue", ".svelte": "Svelte", ".zig": "Zig", ".r": "R", ".jl": "Julia", ".tf": "Terraform"}

// activity works out a person's graph and stats from the projects the viewer is allowed to read.
// Every lane counts (not just the default one), each moment counts once (a fork's copy of someone's work doesn't count twice),
// joins don't count, and days follow the viewer's own clock rather than UTC.
func (s *Server) activity(name string, aliases []string, viewer *User, tzMin int) *Activity {
	vn := ""
	if viewer != nil {
		vn = viewer.Name
	}
	key := fmt.Sprintf("%s|%s|%d", name, vn, tzMin)
	s.mu.Lock()
	if c, ok := s.acts[key]; ok && time.Since(c.at) < 30*time.Second {
		s.mu.Unlock()
		return c.v
	}
	s.mu.Unlock()

	mine := map[string]bool{strings.ToLower(name): true}
	for _, a := range aliases {
		mine[strings.ToLower(a)] = true
	}
	zone := time.FixedZone("viewer", -tzMin*60)
	now := time.Now().In(zone)
	dayKey := func(t time.Time) string { return t.Format("2006-01-02") }
	today := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, zone)
	yearAgo := today.AddDate(-1, 0, 1)
	winStart := today.AddDate(0, 0, -7*53)

	a := &Activity{Today: dayKey(today), Days: map[string]int{}, Months: []monthN{}, Repos: []repoAct{}, Recent: []recentMoment{}, Langs: []langShare{}}
	all := map[string]int{}
	months := map[string]int{}
	counted := map[Hash]bool{}
	var recent []recentMoment

	// original projects first, so a moment that also sits in a fork is credited to the project it came from
	names := s.listRepoNames()
	metas := map[string]*repo.Meta{}
	repos := map[string]*repo.Repo{}
	for _, n := range names {
		if rp, m, ok := s.openReadable(viewer, n); ok {
			repos[n], metas[n] = rp, m
		}
	}
	order := make([]string, 0, len(repos))
	for n := range repos {
		order = append(order, n)
	}
	sort.Slice(order, func(i, j int) bool {
		fi, fj := metas[order[i]].ForkOf != "", metas[order[j]].ForkOf != ""
		if fi != fj {
			return !fi
		}
		return order[i] < order[j]
	})

	type langBytes map[string]float64
	langs := langBytes{}
	var langWeight float64
	for _, n := range order {
		rp := repos[n]
		ra := repoAct{Name: n}
		total := 0
		rp.EachMoment(func(h Hash, c *repo.Commit) {
			if len(c.Parents) > 1 {
				return
			}
			total++
			if counted[h] || !(mine[strings.ToLower(c.Author)] || (c.Email != "" && mine[strings.ToLower(c.Email)])) {
				return
			}
			counted[h] = true
			t := time.Unix(c.Time, 0).In(zone)
			all[dayKey(t)]++
			ra.Moments++
			if c.Time > ra.Last {
				ra.Last = c.Time
			}
			if a.First == 0 || c.Time < a.First {
				a.First = c.Time
			}
			if !t.Before(yearAgo) {
				ra.Year++
				a.Year++
				a.Hours[(int(t.Weekday())+6)%7][t.Hour()]++
				months[t.Format("2006-01")]++
			}
			recent = append(recent, recentMoment{n, h.String(), strings.SplitN(c.Msg, "\n", 2)[0], c.Time})
		})
		if ra.Moments > 0 {
			if total > 0 {
				ra.Share = ra.Moments * 100 / total
			}
			a.Repos = append(a.Repos, ra)
			a.Total += ra.Moments
			if tip, ok := defaultTip(rp, metas[n], ""); ok && len(a.Repos) <= 12 {
				if cm, err := rp.GetCommit(tip); err == nil {
					if flat, err := rp.Flatten(cm.Tree); err == nil {
						wgt := float64(ra.Moments) / float64(max(total, 1))
						for p, e := range flat {
							if l := langOf[strings.ToLower(path.Ext(p))]; l != "" {
								langs[l] += wgt * float64(e.Size)
								langWeight += wgt * float64(e.Size)
							}
						}
					}
				}
			}
		}
		for _, t := range rp.ListThreads() {
			if t.Author == name {
				switch {
				case t.Kind == repo.KindIssue:
					a.Work.Issues++
				default:
					a.Work.PRs++
					if t.State == "merged" {
						a.Work.Merged++
					}
				}
			}
			for _, e := range t.Events {
				if e.Author == name && e.Kind == "review" {
					a.Work.Reviews++
				} else if e.Author == name && e.Kind == "comment" {
					a.Work.Comments++
				}
			}
		}
	}

	// the window the graph draws, and the streaks
	for d := winStart; !d.After(today); d = d.AddDate(0, 0, 1) {
		if n := all[dayKey(d)]; n > 0 {
			a.Days[dayKey(d)] = n
		}
	}
	for d := yearAgo; !d.After(today); d = d.AddDate(0, 0, 1) {
		if n := all[dayKey(d)]; n > 0 {
			a.ActiveDays++
			if n > a.BusiestN {
				a.BusiestN, a.BusiestDay = n, dayKey(d)
			}
		}
	}
	keys := make([]string, 0, len(all))
	for k := range all {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	run, prev := 0, time.Time{}
	for _, k := range keys {
		d, _ := time.ParseInLocation("2006-01-02", k, zone)
		if !prev.IsZero() && d.Sub(prev) < 36*time.Hour {
			run++
		} else {
			run = 1
		}
		prev = d
		a.Longest = max(a.Longest, run)
	}
	d := today // today with nothing yet doesn't break a streak
	if all[dayKey(d)] == 0 {
		d = d.AddDate(0, 0, -1)
	}
	for ; all[dayKey(d)] > 0; d = d.AddDate(0, 0, -1) {
		a.Current++
	}
	for i := 11; i >= 0; i-- {
		m := time.Date(now.Year(), now.Month()-time.Month(i), 1, 0, 0, 0, 0, zone).Format("2006-01")
		a.Months = append(a.Months, monthN{m, months[m]})
	}
	sort.Slice(a.Repos, func(i, j int) bool {
		if a.Repos[i].Year != a.Repos[j].Year {
			return a.Repos[i].Year > a.Repos[j].Year
		}
		return a.Repos[i].Moments > a.Repos[j].Moments
	})
	a.Repos = a.Repos[:min(len(a.Repos), 12)]
	sort.Slice(recent, func(i, j int) bool { return recent[i].Time > recent[j].Time })
	a.Recent = recent[:min(len(recent), 15)]
	for l, b := range langs {
		a.Langs = append(a.Langs, langShare{l, float64(int(b/langWeight*1000)) / 10})
	}
	sort.Slice(a.Langs, func(i, j int) bool { return a.Langs[i].Pct > a.Langs[j].Pct })
	a.Langs = a.Langs[:min(len(a.Langs), 8)]

	s.mu.Lock()
	s.acts[key] = cachedAct{time.Now(), a}
	s.mu.Unlock()
	return a
}

func (s *Server) hActivity(w http.ResponseWriter, r *http.Request) {
	me := s.principal(r)
	if s.Mode == ModeOrg && me == nil {
		fail(w, 401, "sign in first")
		return
	}
	name := r.PathValue("user")
	if _, _, ok := s.userExists(name, me); !ok {
		fail(w, 404, "no person named %q", name)
		return
	}
	tz, _ := strconv.Atoi(r.URL.Query().Get("tz")) // minutes behind UTC, as the browser's getTimezoneOffset() reports it
	tz = max(-14*60, min(14*60, tz))
	s.mu.Lock()
	aliases := s.cfg.Profiles[name].Aliases
	s.mu.Unlock()
	writeJSON(w, 200, s.activity(name, aliases, me, tz))
}
