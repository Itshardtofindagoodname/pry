// Package hub is pry's server: the same code runs as the localhost home page
// (single user, no login) and as an organization server you deploy anywhere.
package hub

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"pry/internal/about"
	"pry/internal/repo"
	"pry/internal/store"
)

const (
	ModeLocal = "local"
	ModeOrg   = "org"
)

type User struct {
	Name    string `json:"name"`
	Hash    string `json:"hash,omitempty"` // sha256 of the token
	Role    string `json:"role"`           // owner | member
	Created int64  `json:"created"`
}

type OrgSettings struct {
	Name          string `json:"name"`
	DefaultAccess string `json:"defaultAccess"` // none | read | write (for repos with visibility "org")
	AllowPublic   bool   `json:"allowPublic"`
	CustomCSS     string `json:"customCss"`
	TrashDays     *int   `json:"trashDays"` // days a deleted project stays restorable; nil = 30, 0 = erase right away
}

type config struct {
	Org      OrgSettings        `json:"org"`
	Users    []User             `json:"users"`
	Profiles map[string]Profile `json:"profiles,omitempty"` // what people say about themselves, by user name
	Folders  map[string]*Folder `json:"folders,omitempty"`  // groups of projects, by lowercase path
}

type Server struct {
	Mode   string
	Data   string
	Author string // display name used for web edits in local mode
	Quit   func() // set by `pry server`; lets POST /api/quit stop it (local mode only)

	mu    sync.Mutex
	cfg   config
	repos map[string]*repo.Repo
	stats map[string]cachedStats
	fails map[string][]time.Time
	acts  map[string]cachedAct
}

type cachedStats struct {
	at time.Time
	v  *repo.RepoStats
}

var nameRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

// New opens (or creates) a server data directory. In org mode the env vars
// PRY_ADMIN_USER / PRY_ADMIN_TOKEN guarantee an owner account exists.
func New(mode, data string) (*Server, error) {
	if err := os.MkdirAll(filepath.Join(data, "repos"), 0o755); err != nil {
		return nil, err
	}
	s := &Server{Mode: mode, Data: data, repos: map[string]*repo.Repo{}, stats: map[string]cachedStats{}, fails: map[string][]time.Time{}, acts: map[string]cachedAct{}}
	if b, err := os.ReadFile(s.cfgPath()); err == nil {
		if err := json.Unmarshal(b, &s.cfg); err != nil {
			return nil, fmt.Errorf("server.json is damaged: %w", err)
		}
	} else {
		s.cfg.Org = OrgSettings{Name: "Pry", DefaultAccess: "read", AllowPublic: true}
	}
	if mode == ModeOrg {
		tok := os.Getenv("PRY_ADMIN_TOKEN")
		name := os.Getenv("PRY_ADMIN_USER")
		if name == "" {
			name = "admin"
		}
		if len(tok) >= 16 {
			s.mu.Lock()
			s.upsertUser(name, "owner", tok)
			err := s.saveLocked()
			s.mu.Unlock()
			if err != nil {
				return nil, err
			}
		} else if len(s.cfg.Users) == 0 {
			fmt.Fprintln(os.Stderr, "WARNING: no users exist and PRY_ADMIN_TOKEN is not set (needs 16+ chars). Nobody can sign in!")
		}
		if n := os.Getenv("PRY_ORG_NAME"); n != "" && s.cfg.Org.Name == "Pry" {
			s.cfg.Org.Name = n
		}
	}
	s.purgeExpired()
	go func() {
		for range time.Tick(time.Hour) {
			s.purgeExpired()
		}
	}()
	return s, nil
}

func (s *Server) cfgPath() string { return filepath.Join(s.Data, "server.json") }

func (s *Server) saveLocked() error {
	b, _ := json.MarshalIndent(s.cfg, "", "  ")
	tmp := s.cfgPath() + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.cfgPath())
}

func hashToken(t string) string {
	h := sha256.Sum256([]byte(t))
	return hex.EncodeToString(h[:])
}

func (s *Server) upsertUser(name, role, token string) {
	for i := range s.cfg.Users {
		if s.cfg.Users[i].Name == name {
			s.cfg.Users[i].Hash, s.cfg.Users[i].Role = hashToken(token), role
			return
		}
	}
	s.cfg.Users = append(s.cfg.Users, User{Name: name, Hash: hashToken(token), Role: role, Created: time.Now().Unix()})
}

func newToken() string { return "pry_" + repo.RandID(20) }

// ---- repos ----

func (s *Server) repoDir(name string) string { return repo.HubRepoDir(s.Data, name) }

func (s *Server) openRepo(name string) (*repo.Repo, error) {
	if !nameRe.MatchString(name) {
		return nil, os.ErrNotExist
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if r, ok := s.repos[name]; ok {
		return r, nil
	}
	r, err := repo.OpenBare(s.repoDir(name))
	if err != nil {
		return nil, os.ErrNotExist
	}
	s.repos[name] = r
	return r, nil
}

func (s *Server) createRepo(name, visibility, desc, creator string) (*repo.Repo, error) {
	if !nameRe.MatchString(name) {
		return nil, errors.New("project names use letters, digits, . _ - (max 64)")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, err := os.Stat(s.repoDir(name)); err == nil {
		return nil, os.ErrExist
	}
	r, err := repo.InitBare(s.repoDir(name), name)
	if err != nil {
		return nil, err
	}
	m := repo.DefaultMeta(name)
	if visibility != "" {
		m.Visibility = visibility
	}
	if s.Mode == ModeLocal && visibility == "" {
		m.Visibility = "private"
	}
	m.Description = desc
	if creator != "" && s.Mode == ModeOrg {
		m.Collaborators[creator] = "admin"
	}
	if err := r.SetMeta(m); err != nil {
		return nil, err
	}
	s.repos[name] = r
	return r, nil
}

func (s *Server) deleteRepo(name string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if r, ok := s.repos[name]; ok {
		r.Close()
		delete(s.repos, name)
	}
	if s.trashDaysLocked() == 0 {
		return os.RemoveAll(s.repoDir(name))
	}
	// Deleting moves the repo to trash/<unix>_<name>; the owner can restore or purge it from the web app.
	if err := os.MkdirAll(s.trashDir(), 0o755); err != nil {
		return err
	}
	return os.Rename(s.repoDir(name), filepath.Join(s.trashDir(), fmt.Sprintf("%d_%s", time.Now().Unix(), name)))
}

func (s *Server) trashDaysLocked() int {
	if d := s.cfg.Org.TrashDays; d != nil {
		return *d
	}
	return 30
}

// purgeExpired erases trashed projects older than the retention setting.
func (s *Server) purgeExpired() {
	s.mu.Lock()
	defer s.mu.Unlock()
	cutoff := time.Now().Add(-time.Duration(s.trashDaysLocked()) * 24 * time.Hour).Unix()
	for _, t := range s.listTrash() {
		if t.Deleted <= cutoff {
			os.RemoveAll(filepath.Join(s.trashDir(), t.ID))
		}
	}
}

func (s *Server) trashDir() string { return filepath.Join(s.Data, "trash") }

type trashItem struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Deleted int64  `json:"deleted"`
}

func (s *Server) listTrash() []trashItem {
	ents, _ := os.ReadDir(s.trashDir())
	out := []trashItem{}
	for _, e := range ents {
		ts, name, ok := strings.Cut(e.Name(), "_")
		t, err := strconv.ParseInt(ts, 10, 64)
		if e.IsDir() && ok && err == nil && nameRe.MatchString(name) {
			out = append(out, trashItem{e.Name(), name, t})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Deleted > out[j].Deleted })
	return out
}

// trashFind only accepts ids that listTrash returned, so a request can never reach outside trash/.
func (s *Server) trashFind(id string) (trashItem, bool) {
	for _, t := range s.listTrash() {
		if t.ID == id {
			return t, true
		}
	}
	return trashItem{}, false
}

func (s *Server) restoreRepo(t trashItem) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, err := os.Stat(s.repoDir(t.Name)); err == nil {
		return os.ErrExist
	}
	return os.Rename(filepath.Join(s.trashDir(), t.ID), s.repoDir(t.Name))
}

func (s *Server) listRepoNames() []string {
	ents, _ := os.ReadDir(filepath.Join(s.Data, "repos"))
	var out []string
	for _, e := range ents {
		if n := strings.TrimSuffix(e.Name(), ".pry"); e.IsDir() && n != e.Name() {
			out = append(out, n)
		}
	}
	sort.Strings(out)
	return out
}

func (s *Server) repoStats(name string, r *repo.Repo) *repo.RepoStats {
	s.mu.Lock()
	c, ok := s.stats[name]
	s.mu.Unlock()
	if ok && time.Since(c.at) < 15*time.Second {
		return c.v
	}
	v, _ := r.RepoStats()
	s.mu.Lock()
	s.stats[name] = cachedStats{time.Now(), v}
	s.mu.Unlock()
	return v
}

func (s *Server) dropStats(name string) {
	s.mu.Lock()
	delete(s.stats, name)
	clear(s.acts) // a new moment, or a changed permission, must show in people's graphs at once
	s.mu.Unlock()
}

// ---- auth ----

func (s *Server) principal(r *http.Request) *User {
	if s.Mode == ModeLocal {
		n := s.Author
		if n == "" {
			n = "you"
		}
		return &User{Name: n, Role: "owner"}
	}
	tok := ""
	if h := r.Header.Get("Authorization"); strings.HasPrefix(h, "Bearer ") {
		tok = strings.TrimSpace(h[7:])
	} else if c, err := r.Cookie("pry_token"); err == nil {
		tok = c.Value
	}
	if tok == "" {
		return nil
	}
	hh := hashToken(tok)
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.cfg.Users {
		if subtle.ConstantTimeCompare([]byte(s.cfg.Users[i].Hash), []byte(hh)) == 1 {
			u := s.cfg.Users[i]
			return &u
		}
	}
	return nil
}

func (s *Server) tooManyFails(r *http.Request) bool {
	ip, _, _ := net.SplitHostPort(r.RemoteAddr)
	if f := r.Header.Get("X-Forwarded-For"); f != "" {
		ip = strings.TrimSpace(strings.Split(f, ",")[0])
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	cut := time.Now().Add(-time.Minute)
	var keep []time.Time
	for _, t := range s.fails[ip] {
		if t.After(cut) {
			keep = append(keep, t)
		}
	}
	s.fails[ip] = keep
	return len(keep) >= 10
}

func (s *Server) noteFail(r *http.Request) {
	ip, _, _ := net.SplitHostPort(r.RemoteAddr)
	if f := r.Header.Get("X-Forwarded-For"); f != "" {
		ip = strings.TrimSpace(strings.Split(f, ",")[0])
	}
	s.mu.Lock()
	s.fails[ip] = append(s.fails[ip], time.Now())
	s.mu.Unlock()
}

var levels = map[string]int{"": 0, "read": 1, "write": 2, "admin": 3}

func (s *Server) access(u *User, m *repo.Meta) string {
	if s.Mode == ModeLocal || (u != nil && u.Role == "owner") {
		return "admin"
	}
	if m.Folder != "" {
		return s.projectAccess(u, m) // same rules as the free deployment server
	}
	best := ""
	up := func(l string) {
		if levels[l] > levels[best] {
			best = l
		}
	}
	if u != nil {
		up(m.Collaborators[u.Name])
	}
	switch m.Visibility {
	case "public":
		if s.cfg.Org.AllowPublic {
			up("read")
		}
	case "org":
		if u != nil {
			if d := s.cfg.Org.DefaultAccess; d == "read" || d == "write" {
				up(d)
			}
		}
	}
	return best
}

// ---- http helpers ----

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, code int, f string, a ...any) {
	writeJSON(w, code, map[string]string{"error": fmt.Sprintf(f, a...)})
}

func readJSON(w http.ResponseWriter, r *http.Request, v any, max int64) bool {
	r.Body = http.MaxBytesReader(w, r.Body, max)
	if err := json.NewDecoder(r.Body).Decode(v); err != nil {
		fail(w, 400, "bad request body: %v", err)
		return false
	}
	return true
}

type reqCtx struct {
	r    *repo.Repo
	meta *repo.Meta
	user *User
	acc  string
	name string
}

// need resolves {name} and enforces a minimum access level, answering the client itself on failure.
func (s *Server) need(w http.ResponseWriter, r *http.Request, level string) (*reqCtx, bool) {
	name := r.PathValue("name")
	u := s.principal(r)
	rp, err := s.openRepo(name)
	if err != nil {
		if u == nil && s.Mode == ModeOrg {
			fail(w, 401, "sign in first")
		} else {
			fail(w, 404, "no project named %q", name)
		}
		return nil, false
	}
	m, err := rp.GetMeta()
	if err != nil {
		fail(w, 500, "%v", err)
		return nil, false
	}
	acc := s.access(u, m)
	if levels[acc] < levels[level] {
		switch {
		case u == nil:
			fail(w, 401, "sign in first")
		case acc == "":
			fail(w, 404, "no project named %q", name)
		default:
			fail(w, 403, "you need %s access to %s", level, name)
		}
		return nil, false
	}
	return &reqCtx{rp, m, u, acc, name}, true
}

func (s *Server) requireUser(w http.ResponseWriter, r *http.Request) *User {
	u := s.principal(r)
	if u == nil {
		fail(w, 401, "sign in first")
	}
	return u
}

func (s *Server) requireOwner(w http.ResponseWriter, r *http.Request) *User {
	u := s.requireUser(w, r)
	if u != nil && u.Role != "owner" {
		fail(w, 403, "organization owners only")
		return nil
	}
	return u
}

// guard protects the local server from other websites and from DNS rebinding,
// and demands the X-Pry header on anything that changes state.
func (s *Server) guard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "same-origin")
		if s.Mode == ModeLocal {
			host, _, err := net.SplitHostPort(r.Host)
			if err != nil {
				host = r.Host
			}
			if host != "localhost" && host != "127.0.0.1" && host != "[::1]" && host != "::1" {
				fail(w, 403, "pry's local server only answers on localhost")
				return
			}
		}
		if r.Method != "GET" && r.Method != "HEAD" && strings.HasPrefix(r.URL.Path, "/api/") && r.Header.Get("X-Pry") == "" {
			fail(w, 403, "missing X-Pry header")
			return
		}
		next.ServeHTTP(w, r)
	})
}

// Handler builds the full HTTP handler (API + embedded web app).
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/ping", s.hPing)
	mux.HandleFunc("GET /api/me", s.hMe)
	mux.HandleFunc("POST /api/login", s.hLogin)
	mux.HandleFunc("POST /api/logout", s.hLogout)
	mux.HandleFunc("GET /api/repos", s.hRepos)
	mux.HandleFunc("POST /api/repos", s.hCreateRepo)
	mux.HandleFunc("GET /api/roots", s.hRoots)
	mux.HandleFunc("GET /api/shared", s.hShared)
	mux.HandleFunc("POST /api/folders", s.hCreateFolder)
	mux.HandleFunc("GET /api/folders", s.hFolderList)
	mux.HandleFunc("/api/node/", s.hNode)
	mux.HandleFunc("GET /api/org", s.hOrg)
	mux.HandleFunc("PUT /api/org", s.hSetOrg)
	mux.HandleFunc("POST /api/users", s.hAddUser)
	mux.HandleFunc("DELETE /api/users/{user}", s.hDelUser)
	mux.HandleFunc("POST /api/users/{user}/token", s.hRotate)
	mux.HandleFunc("GET /api/users/{user}", s.hUser)
	mux.HandleFunc("PUT /api/users/{user}/profile", s.hSetProfile)
	mux.HandleFunc("GET /api/users/{user}/activity", s.hActivity)
	mux.HandleFunc("GET /api/work", s.hWork)

	mux.HandleFunc("GET /api/r/{name}/refs", s.hRefs)
	mux.HandleFunc("POST /api/r/{name}/missing", s.hMissing)
	mux.HandleFunc("POST /api/r/{name}/put", s.hPut)
	mux.HandleFunc("POST /api/r/{name}/get", s.hGet)
	mux.HandleFunc("POST /api/r/{name}/ref", s.hRef)
	mux.HandleFunc("GET /api/r/{name}/meta", s.hGetMeta)
	mux.HandleFunc("PUT /api/r/{name}/meta", s.hSetMeta)
	mux.HandleFunc("PUT /api/r/{name}/pin", s.hPin)
	mux.HandleFunc("GET /api/r/{name}/info", s.hInfo)
	mux.HandleFunc("GET /api/r/{name}/about", s.hAboutDetect)
	mux.HandleFunc("DELETE /api/r/{name}", s.hDeleteRepo)
	mux.HandleFunc("GET /api/trash", s.hTrash)
	mux.HandleFunc("POST /api/trash/{id}/restore", s.hRestore)
	mux.HandleFunc("DELETE /api/trash/{id}", s.hPurge)
	mux.HandleFunc("POST /api/quit", s.hQuit)
	mux.HandleFunc("POST /api/r/{name}/squeeze", s.hSqueeze)
	mux.HandleFunc("GET /api/r/{name}/tree", s.hTree)
	mux.HandleFunc("GET /api/r/{name}/file", s.hFile)
	mux.HandleFunc("GET /api/r/{name}/log", s.hLog)
	mux.HandleFunc("GET /api/r/{name}/moment/{id}", s.hMoment)
	mux.HandleFunc("GET /api/r/{name}/compare", s.hCompare)
	mux.HandleFunc("GET /api/r/{name}/search", s.hSearch)
	mux.HandleFunc("GET /api/r/{name}/blame", s.hBlame)
	mux.HandleFunc("GET /api/r/{name}/contains", s.hContains)
	mux.HandleFunc("POST /api/r/{name}/fork", s.hFork)
	mux.HandleFunc("GET /api/r/{name}/forks", s.hForks)
	mux.HandleFunc("POST /api/r/{name}/sync", s.hSync)
	mux.HandleFunc("GET /api/r/{name}/threads", s.hThreads)
	mux.HandleFunc("POST /api/r/{name}/threads", s.hNewThread)
	mux.HandleFunc("GET /api/r/{name}/threads/{n}", s.hThread)
	mux.HandleFunc("PATCH /api/r/{name}/threads/{n}", s.hThreadEdit)
	mux.HandleFunc("GET /api/r/{name}/threads/{n}/diff", s.hThreadDiff)
	mux.HandleFunc("POST /api/r/{name}/threads/{n}/comment", s.hThreadComment)
	mux.HandleFunc("POST /api/r/{name}/threads/{n}/review", s.hThreadReview)
	mux.HandleFunc("POST /api/r/{name}/threads/{n}/merge", s.hThreadMerge)
	mux.HandleFunc("GET /api/r/{name}/archive", s.hArchive)
	mux.HandleFunc("POST /api/r/{name}/commit", s.hCommit)
	mux.HandleFunc("POST /api/r/{name}/diff", s.hTextDiff)
	mux.HandleFunc("GET /api/r/{name}/lanes", s.hLanes)
	mux.HandleFunc("POST /api/r/{name}/lanes", s.hLanesBulk)
	mux.HandleFunc("GET /api/r/{name}/threads/{n}/conflicts", s.hThreadConflicts)
	mux.HandleFunc("POST /api/r/{name}/threads/{n}/resolve", s.hThreadResolve)
	mux.HandleFunc("POST /api/r/{name}/refs/edit", s.hRefEdit)
	mux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) { fail(w, 404, "no such endpoint") })
	mux.Handle("/", webHandler())
	return s.guard(mux)
}

// ---- general endpoints ----

func (s *Server) hPing(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	name := s.cfg.Org.Name
	s.mu.Unlock()
	writeJSON(w, 200, map[string]any{"pry": 1, "mode": s.Mode, "name": name, "rev": s.rev(), "folders": 1})
}

// rev changes whenever a project is created, deleted, restored or gets a new lane tip, so the
// local home page can refresh itself after a `pry save` (which writes the hub folder directly).
func (s *Server) rev() string {
	if s.Mode != ModeLocal {
		return ""
	}
	var sum int64
	mt := func(p string) {
		if fi, err := os.Stat(p); err == nil {
			sum += fi.ModTime().UnixNano()
		}
	}
	mt(filepath.Join(s.Data, "repos"))
	mt(s.trashDir())
	for _, n := range s.listRepoNames() {
		d := s.repoDir(n)
		mt(filepath.Join(d, "lanes"))
		mt(filepath.Join(d, "meta.json"))
	}
	return strconv.FormatInt(sum, 36)
}

func (s *Server) hQuit(w http.ResponseWriter, r *http.Request) {
	if s.Mode != ModeLocal || s.Quit == nil {
		fail(w, 404, "no such endpoint")
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
	go s.Quit()
}

func (s *Server) hTrash(w http.ResponseWriter, r *http.Request) {
	if s.requireOwner(w, r) == nil {
		return
	}
	writeJSON(w, 200, s.listTrash())
}

func (s *Server) hRestore(w http.ResponseWriter, r *http.Request) {
	if s.requireOwner(w, r) == nil {
		return
	}
	t, ok := s.trashFind(r.PathValue("id"))
	if !ok {
		fail(w, 404, "not in the trash")
		return
	}
	if err := s.restoreRepo(t); err != nil {
		if errors.Is(err, os.ErrExist) {
			fail(w, 409, "a project named %q already exists; rename or delete it first", t.Name)
		} else {
			fail(w, 500, "%v", err)
		}
		return
	}
	writeJSON(w, 200, map[string]string{"name": t.Name})
}

func (s *Server) hPurge(w http.ResponseWriter, r *http.Request) {
	if s.requireOwner(w, r) == nil {
		return
	}
	t, ok := s.trashFind(r.PathValue("id"))
	if !ok {
		fail(w, 404, "not in the trash")
		return
	}
	if err := os.RemoveAll(filepath.Join(s.trashDir(), t.ID)); err != nil {
		fail(w, 500, "%v", err)
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (s *Server) hMe(w http.ResponseWriter, r *http.Request) {
	u := s.principal(r)
	s.mu.Lock()
	org := s.cfg.Org
	s.mu.Unlock()
	var me any
	if u != nil {
		me = map[string]string{"name": u.Name, "role": u.Role}
	}
	writeJSON(w, 200, map[string]any{"mode": s.Mode, "user": me, "org": s.orgView(org)})
}

// orgView is the organization's settings plus its look: the theme and surface its owner chose, which every page that is
// nobody's in particular wears for every visitor.
func (s *Server) orgView(org OrgSettings) any {
	type look struct {
		Theme   string `json:"theme"`
		Surface string `json:"surface"`
	}
	out := struct {
		OrgSettings
		Look *look `json:"look,omitempty"`
	}{OrgSettings: org}
	if s.Mode == ModeOrg {
		s.mu.Lock()
		defer s.mu.Unlock()
		var first *User
		for i := range s.cfg.Users {
			u := &s.cfg.Users[i]
			if u.Role == "owner" && (first == nil || u.Created < first.Created) {
				first = u
			}
		}
		if first != nil {
			if p, ok := s.cfg.Profiles[first.Name]; ok && (p.Theme != "" || p.Surface != "") {
				out.Look = &look{p.Theme, p.Surface}
			}
		}
	}
	return out
}

func (s *Server) hLogin(w http.ResponseWriter, r *http.Request) {
	if s.tooManyFails(r) {
		fail(w, 429, "too many attempts; wait a minute")
		return
	}
	var in struct{ Token string }
	if !readJSON(w, r, &in, 4096) {
		return
	}
	r.Header.Set("Authorization", "Bearer "+strings.TrimSpace(in.Token))
	u := s.principal(r)
	if u == nil {
		s.noteFail(r)
		fail(w, 401, "that token isn't valid")
		return
	}
	secure := r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https"
	http.SetCookie(w, &http.Cookie{Name: "pry_token", Value: strings.TrimSpace(in.Token), Path: "/", HttpOnly: true,
		SameSite: http.SameSiteStrictMode, Secure: secure, MaxAge: 60 * 60 * 24 * 90})
	writeJSON(w, 200, map[string]string{"name": u.Name, "role": u.Role})
}

func (s *Server) hLogout(w http.ResponseWriter, r *http.Request) {
	http.SetCookie(w, &http.Cookie{Name: "pry_token", Value: "", Path: "/", MaxAge: -1, HttpOnly: true})
	writeJSON(w, 200, map[string]bool{"ok": true})
}

type repoCard struct {
	Name    string     `json:"name"`
	Meta    *repo.Meta `json:"meta"`
	Access  string     `json:"access"`
	Stored  int64      `json:"stored"`
	Raw     int64      `json:"raw"`
	Logical int64      `json:"logical"`
	Files   int        `json:"files"`
	Moments int        `json:"moments"`
	Lanes   int        `json:"lanes"`
	Last    *lastInfo  `json:"last,omitempty"`
	About   *cardAbout `json:"about,omitempty"`
	Empty   bool       `json:"empty"`
}

// cardAbout is the .pryabout description and tech tags at the default lane, so the projects page can
// show what a project is without opening it (the same details the project page shows).
type cardAbout struct {
	Description string   `json:"description,omitempty"`
	Tech        []string `json:"tech,omitempty"`
}

type lastInfo struct {
	ID     string `json:"id"`
	Msg    string `json:"msg"`
	Author string `json:"author"`
	Time   int64  `json:"time"`
}

func (s *Server) card(name string, rp *repo.Repo, m *repo.Meta, acc string) repoCard {
	st := s.repoStats(name, rp)
	c := repoCard{Name: name, Meta: m, Access: acc, Empty: len(rp.Lanes()) == 0}
	if st != nil {
		c.Stored, c.Raw, c.Logical, c.Files, c.Moments, c.Lanes = st.Store.Stored, st.Store.Raw, st.Logical, st.Files, st.Moments, st.Lanes
	}
	if tip, ok := defaultTip(rp, m, ""); ok {
		if cm, err := rp.GetCommit(tip); err == nil {
			c.Last = &lastInfo{tip.String(), cm.Msg, cm.Author, cm.Time}
			c.About = aboutAt(rp, cm.Tree)
		}
	}
	return c
}

// aboutAt reads .pryabout from a moment's tree. It is deliberately forgiving: a missing or unreadable file just
// means the card keeps using the project's own description and topics.
func aboutAt(rp *repo.Repo, tree Hash) *cardAbout {
	e, ok := rp.Lookup(tree, ".pryabout")
	if !ok {
		return nil
	}
	b, err := rp.ReadEntry(e)
	if err != nil {
		return nil
	}
	desc, tech := about.Parse(string(b))
	if desc == "" && len(tech) == 0 {
		return nil
	}
	return &cardAbout{Description: desc, Tech: tech}
}

func (s *Server) hRepos(w http.ResponseWriter, r *http.Request) {
	u := s.principal(r)
	out := []repoCard{}
	for _, n := range s.listRepoNames() {
		rp, err := s.openRepo(n)
		if err != nil {
			continue
		}
		m, err := rp.GetMeta()
		if err != nil {
			continue
		}
		if acc := s.access(u, m); acc != "" {
			out = append(out, s.card(n, rp, m, acc))
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Meta.Updated > out[j].Meta.Updated })
	writeJSON(w, 200, out)
}

func (s *Server) hCreateRepo(w http.ResponseWriter, r *http.Request) {
	u := s.requireUser(w, r)
	if u == nil {
		return
	}
	var in struct{ Name, Visibility, Description, Parent string }
	if !readJSON(w, r, &in, 8192) {
		return
	}
	switch in.Visibility {
	case "", "public", "org", "private", "inherit":
	default:
		fail(w, 400, "visibility must be public, org, private or inherit")
		return
	}
	parent := strings.Trim(in.Parent, "/")
	if parent == "" && strings.Contains(in.Name, "/") { // "team/app": the folder and the name together
		parent, in.Name = in.Name[:strings.LastIndex(in.Name, "/")], in.Name[strings.LastIndex(in.Name, "/")+1:]
	}
	if parent != "" {
		s.mu.Lock()
		lv := s.folderAccessLocked(u, parent)
		var f *Folder
		if lv != "" {
			f = s.cfg.Folders[folderKey(parent)]
		}
		priv := lv != "" && s.effectivePrivateLocked(parent)
		s.mu.Unlock()
		if lv == "" || f == nil {
			denied(w, s, u)
			return
		}
		if levels[lv] < levels["write"] {
			fail(w, 403, "you need write access to %s", f.Path)
			return
		}
		parent = f.Path
		if in.Visibility == "" || in.Visibility == "org" {
			in.Visibility = "inherit"
		}
		if in.Visibility == "public" && priv {
			fail(w, 400, "a public project can't sit inside a private folder")
			return
		}
	} else {
		if in.Visibility == "inherit" {
			in.Visibility = "private"
		}
		s.mu.Lock()
		_, clash := s.cfg.Folders[folderKey(in.Name)]
		s.mu.Unlock()
		if clash {
			fail(w, 409, "a folder named %q already exists", in.Name)
			return
		}
		if in.Visibility == "" && s.Mode == ModeOrg {
			in.Visibility = "private"
		}
	}
	nr, err := s.createRepo(in.Name, in.Visibility, in.Description, u.Name)
	if err == nil && parent != "" {
		var m *repo.Meta
		if m, err = nr.GetMeta(); err == nil {
			m.Folder = parent
			err = nr.SetMeta(m)
		}
	}
	if err != nil {
		if errors.Is(err, os.ErrExist) {
			fail(w, 409, "a project named %q already exists", in.Name)
		} else {
			fail(w, 400, "%v", err)
		}
		return
	}
	writeJSON(w, 201, map[string]string{"name": in.Name, "path": in.Name, "kind": "repo"})
}

func (s *Server) hDeleteRepo(w http.ResponseWriter, r *http.Request) {
	c, ok := s.need(w, r, "admin")
	if !ok {
		return
	}
	if r.URL.Query().Get("confirm") != c.name {
		fail(w, 400, "pass ?confirm=%s to delete", c.name)
		return
	}
	if err := s.deleteRepo(c.name); err != nil {
		fail(w, 500, "%v", err)
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// ---- org & users ----

func (s *Server) hOrg(w http.ResponseWriter, r *http.Request) {
	u := s.principal(r)
	s.mu.Lock()
	defer s.mu.Unlock()
	users := []User{}
	if u != nil {
		for _, x := range s.cfg.Users {
			x.Hash = ""
			users = append(users, x)
		}
	}
	writeJSON(w, 200, map[string]any{"org": s.cfg.Org, "users": users, "mode": s.Mode})
}

func (s *Server) hSetOrg(w http.ResponseWriter, r *http.Request) {
	if s.requireOwner(w, r) == nil {
		return
	}
	var in OrgSettings
	if !readJSON(w, r, &in, 128<<10) {
		return
	}
	if in.DefaultAccess != "none" && in.DefaultAccess != "read" && in.DefaultAccess != "write" {
		in.DefaultAccess = "read"
	}
	if d := in.TrashDays; d != nil && (*d < 0 || *d > 3650) {
		fail(w, 400, "trash days must be between 0 (erase right away) and 3650")
		return
	}
	if len(in.Name) == 0 || len(in.Name) > 60 || len(in.CustomCSS) > 64<<10 {
		fail(w, 400, "name is required (max 60)")
		return
	}
	s.mu.Lock()
	s.cfg.Org = in
	err := s.saveLocked()
	s.mu.Unlock()
	if err != nil {
		fail(w, 500, "%v", err)
		return
	}
	s.purgeExpired()
	writeJSON(w, 200, in)
}

func (s *Server) hAddUser(w http.ResponseWriter, r *http.Request) {
	if s.requireOwner(w, r) == nil {
		return
	}
	var in struct{ Name, Role string }
	if !readJSON(w, r, &in, 4096) {
		return
	}
	if !nameRe.MatchString(in.Name) {
		fail(w, 400, "user names use letters, digits, . _ -")
		return
	}
	if in.Role != "owner" {
		in.Role = "member"
	}
	s.mu.Lock()
	for _, u := range s.cfg.Users {
		if u.Name == in.Name {
			s.mu.Unlock()
			fail(w, 409, "%s already exists", in.Name)
			return
		}
	}
	tok := newToken()
	s.upsertUser(in.Name, in.Role, tok)
	err := s.saveLocked()
	s.mu.Unlock()
	if err != nil {
		fail(w, 500, "%v", err)
		return
	}
	writeJSON(w, 201, map[string]string{"name": in.Name, "role": in.Role, "token": tok})
}

func (s *Server) hDelUser(w http.ResponseWriter, r *http.Request) {
	me := s.requireOwner(w, r)
	if me == nil {
		return
	}
	name := r.PathValue("user")
	if name == me.Name {
		fail(w, 400, "you can't remove yourself")
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for i, u := range s.cfg.Users {
		if u.Name == name {
			s.cfg.Users = append(s.cfg.Users[:i], s.cfg.Users[i+1:]...)
			if err := s.saveLocked(); err != nil {
				fail(w, 500, "%v", err)
				return
			}
			writeJSON(w, 200, map[string]bool{"ok": true})
			return
		}
	}
	fail(w, 404, "no user %q", name)
}

func (s *Server) hRotate(w http.ResponseWriter, r *http.Request) {
	me := s.requireUser(w, r)
	if me == nil {
		return
	}
	name := r.PathValue("user")
	if me.Name != name && me.Role != "owner" {
		fail(w, 403, "you can only rotate your own token")
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.cfg.Users {
		if s.cfg.Users[i].Name == name {
			tok := newToken()
			s.cfg.Users[i].Hash = hashToken(tok)
			if err := s.saveLocked(); err != nil {
				fail(w, 500, "%v", err)
				return
			}
			writeJSON(w, 200, map[string]string{"name": name, "token": tok})
			return
		}
	}
	fail(w, 404, "no user %q", name)
}

// ---- sync API (what `pry push` / `pry pull` talk to) ----

func (s *Server) hRefs(w http.ResponseWriter, r *http.Request) {
	c, ok := s.need(w, r, "read")
	if !ok {
		return
	}
	refs, _ := c.r.Refs()
	writeJSON(w, 200, refs)
}

func (s *Server) hMissing(w http.ResponseWriter, r *http.Request) {
	c, ok := s.need(w, r, "write")
	if !ok {
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 64<<20))
	if err != nil {
		fail(w, 400, "%v", err)
		return
	}
	hs, err := repo.UnpackHashes(body)
	if err != nil {
		fail(w, 400, "%v", err)
		return
	}
	m, _ := c.r.Missing(hs)
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Write(repo.PackHashes(m))
}

func (s *Server) hPut(w http.ResponseWriter, r *http.Request) {
	c, ok := s.need(w, r, "write")
	if !ok {
		return
	}
	objs, err := repo.ReadObjs(http.MaxBytesReader(w, r.Body, 256<<20))
	if err != nil {
		fail(w, 400, "bad upload: %v", err)
		return
	}
	if err := c.r.PutObjects(objs); err != nil {
		fail(w, 400, "%v", err)
		return
	}
	writeJSON(w, 200, map[string]int{"stored": len(objs)})
}

func (s *Server) hGet(w http.ResponseWriter, r *http.Request) {
	c, ok := s.need(w, r, "read")
	if !ok {
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 8<<20))
	if err != nil {
		fail(w, 400, "%v", err)
		return
	}
	hs, err := repo.UnpackHashes(body)
	if err != nil {
		fail(w, 400, "%v", err)
		return
	}
	objs, err := c.r.GetObjects(hs)
	if err != nil {
		fail(w, 404, "%v", err)
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	repo.WriteObjs(w, objs)
}

func (s *Server) hRef(w http.ResponseWriter, r *http.Request) {
	c, ok := s.need(w, r, "write")
	if !ok {
		return
	}
	var in struct {
		Kind, Name string
		Old, New   store.Hash
		Force      bool
	}
	if !readJSON(w, r, &in, 8192) {
		return
	}
	if in.Force && levels[c.acc] < levels["admin"] {
		fail(w, 403, "force-pushing needs admin access")
		return
	}
	if c.meta.Archived {
		fail(w, 403, "this project is archived (read-only)")
		return
	}
	if err := c.r.UpdateRef(in.Kind, in.Name, in.Old, in.New, in.Force); err != nil {
		fail(w, 409, "%v", err)
		return
	}
	s.touch(c)
	writeJSON(w, 200, map[string]bool{"ok": true})
}

// touch bumps the project's "updated" time after a change.
func (s *Server) touch(c *reqCtx) {
	m, err := c.r.GetMeta()
	if err == nil {
		c.r.SetMeta(m)
	}
	s.dropStats(c.name)
}

func (s *Server) hGetMeta(w http.ResponseWriter, r *http.Request) {
	c, ok := s.need(w, r, "read")
	if !ok {
		return
	}
	m := *c.meta
	if levels[c.acc] < levels["admin"] {
		m.Collaborators = nil // only admins see who else has access
	}
	writeJSON(w, 200, m)
}

func (s *Server) hSetMeta(w http.ResponseWriter, r *http.Request) {
	c, ok := s.need(w, r, "admin")
	if !ok {
		return
	}
	var in repo.Meta
	if !readJSON(w, r, &in, 256<<10) {
		return
	}
	in.Name, in.Created = c.meta.Name, c.meta.Created
	in.Folder = c.meta.Folder // a project changes folder only through the move call, which checks the folder's rules
	if in.Visibility == "public" && in.Folder != "" {
		s.mu.Lock()
		priv := s.effectivePrivateLocked(in.Folder)
		s.mu.Unlock()
		if priv {
			fail(w, 400, "a public project can't sit inside a private folder")
			return
		}
	}
	in.ForkOf, in.ForkedBy = c.meta.ForkOf, c.meta.ForkedBy // set when the fork is made; a settings save can't forge or erase them
	if in.Collaborators == nil {
		in.Collaborators = map[string]string{}
	}
	s.mu.Lock()
	for u := range in.Collaborators {
		found := false
		for _, x := range s.cfg.Users {
			found = found || x.Name == u
		}
		if !found && s.Mode == ModeOrg {
			s.mu.Unlock()
			fail(w, 400, "%q isn't a member of the organization yet (create them under Org -> People)", u)
			return
		}
	}
	s.mu.Unlock()
	if s.Mode == ModeOrg && c.user != nil && c.user.Role != "owner" && in.Collaborators[c.user.Name] != "admin" {
		fail(w, 400, "you can't remove your own admin access")
		return
	}
	if err := c.r.SetMeta(&in); err != nil {
		fail(w, 400, "%v", err)
		return
	}
	s.dropStats(c.name)
	writeJSON(w, 200, in)
}

// hPin pins or unpins a project on the home page. The flag lives in the project's own meta,
// so a private project's name is never revealed to people who cannot see it.
func (s *Server) hPin(w http.ResponseWriter, r *http.Request) {
	c, ok := s.need(w, r, "admin")
	if !ok {
		return
	}
	var in struct{ Pinned bool }
	if !readJSON(w, r, &in, 256) {
		return
	}
	m := *c.meta
	m.Featured = in.Pinned
	if err := c.r.SetMeta(&m); err != nil {
		fail(w, 400, "%v", err)
		return
	}
	s.dropStats(c.name)
	writeJSON(w, 200, map[string]bool{"pinned": m.Featured})
}

func (s *Server) hSqueeze(w http.ResponseWriter, r *http.Request) {
	c, ok := s.need(w, r, "admin")
	if !ok {
		return
	}
	res, err := c.r.Squeeze(nil)
	if err != nil {
		fail(w, 500, "%v", err)
		return
	}
	s.dropStats(c.name)
	writeJSON(w, 200, res)
}

// ListenAndServe runs the server until it stops.
func (s *Server) ListenAndServe(addr string) error {
	srv := &http.Server{Addr: addr, Handler: s.Handler(), ReadHeaderTimeout: 15 * time.Second, IdleTimeout: 2 * time.Minute}
	return srv.ListenAndServe()
}
