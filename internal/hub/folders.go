package hub

// Folders: a way to group projects and give people access to a whole group at once.
//
// A folder holds projects and other folders (nested up to 8 deep). Everyone listed on a folder can open everything
// inside it, including projects added later. A project can be set private inside a folder: then only the people
// listed on the project itself can open it, whether or not they are in the folder. Same rules as the free
// deployment server (deployment-free/core/access.js); on the local server there is one user, so folders are just
// groups and every folder is yours.
//
// Storage: folders live in server.json next to the people list. A project joins a folder through its own
// meta.folder (set when it is created in the folder or moved into it), so project names and URLs do not change.

import (
	"net/http"
	"sort"
	"strings"
	"time"

	"pry/internal/repo"
)

const maxFolderDepth = 8
const maxFolders = 2000

// Folder is one folder's settings. The key in config.Folders is the lowercase path.
type Folder struct {
	Path       string            `json:"path"`
	Visibility string            `json:"visibility"` // public | private | inherit (inherit only for nested folders)
	Owner      string            `json:"owner"`
	People     map[string]string `json:"people,omitempty"` // user -> read | write | admin
	Created    int64             `json:"created"`
}

var levelNames = []string{"", "read", "write", "admin"}

func roleLevel(people map[string]string, who string) int {
	for k, v := range people {
		if strings.EqualFold(k, who) {
			return levels[v] // unknown roles are 0: fail closed
		}
	}
	return 0
}

// accNode is one step on the way to a project: a folder, or the project itself (last).
type accNode struct {
	owner  string
	vis    string // public | private | inherit
	people map[string]string
}

// chainAccess is the one access decision for anything inside folders (a port of access.js).
// chain runs from the top folder down to the target; who may be empty (not signed in).
func chainAccess(who string, chain []accNode) string {
	if len(chain) == 0 {
		return ""
	}
	last := len(chain) - 1
	top := false
	eff := "private"
	publicOK := true
	for i, n := range chain {
		if who != "" && ((n.owner != "" && strings.EqualFold(n.owner, who)) || (i < last && roleLevel(n.people, who) == 3)) {
			top = true
		}
		switch n.vis {
		case "public", "private":
			eff = n.vis
		case "inherit":
		default:
			eff = "private" // unknown value: closed
		}
		if i < last && eff == "private" {
			publicOK = false
		}
	}
	if top {
		return "admin"
	}
	inherited := 0
	for _, n := range chain {
		own := 0
		if who != "" {
			own = roleLevel(n.people, who)
		}
		if n.vis == "inherit" || n.vis == "public" {
			inherited = max(inherited, own)
		} else {
			inherited = own // a private node shuts the door on the people of the folders above
		}
	}
	pub := 0
	if eff == "public" && publicOK {
		pub = 1
	}
	return levelNames[max(inherited, pub)]
}

func (s *Server) accNodeOf(f *Folder) accNode {
	v := f.Visibility
	if v == "public" && !s.cfg.Org.AllowPublic {
		v = "private" // the owner switched public access off for the whole server
	}
	return accNode{f.Owner, v, f.People}
}

func repoVis(m *repo.Meta, allowPublic bool) string {
	switch m.Visibility {
	case "public":
		if !allowPublic {
			return "private"
		}
		return "public"
	case "private":
		return "private"
	}
	return "inherit" // "org", "inherit" and "" mean: whatever the folder says
}

func folderKey(p string) string { return strings.ToLower(p) }

// cleanFolderPath validates "a/b/c": every part is a legal name, at most 8 deep.
func cleanFolderPath(p string) (string, bool) {
	p = strings.Trim(p, "/")
	if p == "" {
		return "", false
	}
	parts := strings.Split(p, "/")
	if len(parts) > maxFolderDepth {
		return "", false
	}
	for _, x := range parts {
		if !nameRe.MatchString(x) {
			return "", false
		}
	}
	return p, true
}

func parentOf(p string) string {
	if i := strings.LastIndex(p, "/"); i >= 0 {
		return p[:i]
	}
	return ""
}

// folderChainLocked lists the folders from the top down to path. ok is false if one of them no longer exists.
// The caller holds s.mu.
func (s *Server) folderChainLocked(path string) ([]*Folder, bool) {
	parts := strings.Split(path, "/")
	var out []*Folder
	for i := range parts {
		f := s.cfg.Folders[folderKey(strings.Join(parts[:i+1], "/"))]
		if f == nil {
			return nil, false
		}
		out = append(out, f)
	}
	return out, true
}

// folderAccessLocked is who's level on a folder ("" = none; the folder then looks like it does not exist).
func (s *Server) folderAccessLocked(u *User, path string) string {
	if s.Mode == ModeLocal || (u != nil && u.Role == "owner") {
		if _, ok := s.folderChainLocked(path); ok {
			return "admin"
		}
		return ""
	}
	chain, ok := s.folderChainLocked(path)
	if !ok {
		return ""
	}
	nodes := make([]accNode, len(chain))
	for i, f := range chain {
		nodes[i] = s.accNodeOf(f)
	}
	who := ""
	if u != nil {
		who = u.Name
	}
	return chainAccess(who, nodes)
}

// projectAccess is a project's level when it sits in a folder.
func (s *Server) projectAccess(u *User, m *repo.Meta) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	chain, ok := s.folderChainLocked(m.Folder)
	if !ok {
		return "" // its folder is gone: closed
	}
	nodes := make([]accNode, 0, len(chain)+1)
	for _, f := range chain {
		nodes = append(nodes, s.accNodeOf(f))
	}
	nodes = append(nodes, accNode{"", repoVis(m, s.cfg.Org.AllowPublic), m.Collaborators})
	who := ""
	if u != nil {
		who = u.Name
	}
	return chainAccess(who, nodes)
}

// effectivePrivateLocked: is this folder (or one above it) closed to the public? Used to refuse "public inside private".
func (s *Server) effectivePrivateLocked(path string) bool {
	chain, ok := s.folderChainLocked(path)
	if !ok {
		return true
	}
	eff := "private"
	for _, f := range chain {
		if f.Visibility == "public" || f.Visibility == "private" {
			eff = f.Visibility
		}
	}
	return eff == "private"
}

// ---- HTTP ----

type nodeItem struct {
	Path       string `json:"path"`
	Name       string `json:"name"`
	Kind       string `json:"kind"`
	Visibility string `json:"visibility"`
	Level      string `json:"level"`
}

func notFound(w http.ResponseWriter) { fail(w, 404, "not found") }

func lastPart(p string) string {
	if i := strings.LastIndex(p, "/"); i >= 0 {
		return p[i+1:]
	}
	return p
}

// projectsIn lists the projects the caller may see whose folder is exactly dir ("" = in no folder).
func (s *Server) projectsIn(u *User, dir string) []nodeItem {
	var out []nodeItem
	for _, n := range s.listRepoNames() {
		rp, err := s.openRepo(n)
		if err != nil {
			continue
		}
		m, err := rp.GetMeta()
		if err != nil || !strings.EqualFold(m.Folder, dir) {
			continue
		}
		if acc := s.access(u, m); acc != "" {
			out = append(out, nodeItem{n, n, "repo", m.Visibility, acc})
		}
	}
	return out
}

func (s *Server) hRoots(w http.ResponseWriter, r *http.Request) {
	u := s.principal(r)
	if u == nil {
		writeJSON(w, 200, map[string]any{"items": []nodeItem{}, "truncated": false})
		return
	}
	s.mu.Lock()
	var items []nodeItem
	for _, f := range s.cfg.Folders {
		if parentOf(f.Path) != "" {
			continue
		}
		if lv := s.folderAccessLocked(u, f.Path); lv != "" {
			items = append(items, nodeItem{f.Path, f.Path, "folder", f.Visibility, lv})
		}
	}
	s.mu.Unlock()
	// folders only: projects that are in no folder live on the Projects page, and show up here once they are in a folder
	sort.Slice(items, func(i, j int) bool { return strings.ToLower(items[i].Path) < strings.ToLower(items[j].Path) })
	truncated := false
	if len(items) > 200 {
		items, truncated = items[:200], true
	}
	if items == nil {
		items = []nodeItem{}
	}
	writeJSON(w, 200, map[string]any{"items": items, "truncated": truncated})
}

func (s *Server) hShared(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, map[string]any{"items": []nodeItem{}, "truncated": false})
}

func (s *Server) hCreateFolder(w http.ResponseWriter, r *http.Request) {
	u := s.requireUser(w, r)
	if u == nil {
		return
	}
	var in struct{ Parent, Name, Visibility string }
	if !readJSON(w, r, &in, 4096) {
		return
	}
	if !nameRe.MatchString(in.Name) {
		fail(w, 400, "folder names use letters, digits, . _ - (max 64)")
		return
	}
	parent := strings.Trim(in.Parent, "/")
	path := in.Name
	if parent != "" {
		if _, ok := cleanFolderPath(parent); !ok {
			notFound(w)
			return
		}
		path = parent + "/" + in.Name
	}
	if _, ok := cleanFolderPath(path); !ok {
		fail(w, 400, "folders can be nested up to %d deep", maxFolderDepth)
		return
	}
	vis := in.Visibility
	if vis == "" {
		vis = "inherit"
	}
	if parent == "" && vis == "inherit" {
		vis = "private" // nothing above to inherit from
	}
	if vis != "public" && vis != "private" && vis != "inherit" {
		fail(w, 400, "visibility must be public, private or inherit")
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if parent != "" {
		if lv := s.folderAccessLocked(u, parent); lv == "" {
			notFound(w)
			return
		} else if levels[lv] < levels["write"] {
			fail(w, 403, "you need write access to %s", parent)
			return
		}
		if vis == "public" && s.effectivePrivateLocked(parent) {
			fail(w, 400, "a public folder can't sit inside a private one")
			return
		}
	} else if s.repoExists(path) {
		fail(w, 409, "a project named %q already exists", path)
		return
	}
	if len(s.cfg.Folders) >= maxFolders {
		fail(w, 413, "too many folders on this server")
		return
	}
	k := folderKey(path)
	if s.cfg.Folders[k] != nil {
		fail(w, 409, "%q already exists", path)
		return
	}
	if s.cfg.Folders == nil {
		s.cfg.Folders = map[string]*Folder{}
	}
	s.cfg.Folders[k] = &Folder{Path: path, Visibility: vis, Owner: u.Name, People: map[string]string{}, Created: time.Now().Unix()}
	if err := s.saveLocked(); err != nil {
		delete(s.cfg.Folders, k)
		fail(w, 500, "%v", err)
		return
	}
	writeJSON(w, 201, map[string]string{"path": path, "name": in.Name, "kind": "folder"})
}

// repoExists reports whether a project with that name exists (top-level folders and projects share one namespace).
func (s *Server) repoExists(name string) bool {
	for _, n := range s.listRepoNames() {
		if strings.EqualFold(n, name) {
			return true
		}
	}
	return false
}

// denied answers for a thing that is missing or that this person may not see: the same words either way.
func denied(w http.ResponseWriter, s *Server, u *User) {
	if u == nil && s.Mode == ModeOrg {
		fail(w, 401, "sign in first")
		return
	}
	notFound(w)
}

// hNode serves /api/node/<path>[/people|/visibility|/move] for folders and projects.
func (s *Server) hNode(w http.ResponseWriter, r *http.Request) {
	u := s.principal(r)
	p := strings.Trim(strings.TrimPrefix(r.URL.Path, "/api/node/"), "/")
	action := ""
	if r.Method == "PUT" || r.Method == "POST" {
		for _, a := range []string{"people", "visibility", "move"} {
			if strings.HasSuffix(p, "/"+a) {
				p, action = strings.TrimSuffix(p, "/"+a), a
				break
			}
		}
	}
	if p == "" || strings.Contains(p, "..") || strings.Contains(p, "\\") || len(p) > 600 {
		denied(w, s, u)
		return
	}
	// what is it, and how much may this person do with it? (a missing and a hidden thing answer the same)
	var (
		folder *Folder
		rp     *repo.Repo
		meta   *repo.Meta
		level  string
	)
	s.mu.Lock()
	if f := s.cfg.Folders[folderKey(p)]; f != nil {
		cp := *f
		cp.People = map[string]string{}
		for k, v := range f.People {
			cp.People[k] = v
		}
		folder, level = &cp, s.folderAccessLocked(u, f.Path)
	}
	s.mu.Unlock()
	if folder == nil {
		if strings.Contains(p, "/") {
			denied(w, s, u)
			return
		}
		var err error
		if rp, err = s.openRepo(p); err != nil {
			denied(w, s, u)
			return
		}
		if meta, err = rp.GetMeta(); err != nil {
			denied(w, s, u)
			return
		}
		level = s.access(u, meta)
	}
	if level == "" {
		denied(w, s, u)
		return
	}
	need := func(min string) bool {
		if levels[level] < levels[min] {
			fail(w, 403, "you need %s access", min)
			return false
		}
		return true
	}
	switch {
	case action == "" && r.Method == "GET":
		s.nodeView(w, u, folder, meta, level)
	case action == "people" && r.Method == "PUT":
		if need("admin") {
			s.nodeSetPeople(w, r, folder, rp, meta)
		}
	case action == "visibility" && r.Method == "PUT":
		if need("admin") {
			s.nodeSetVisibility(w, r, u, folder, rp, meta)
		}
	case action == "move" && r.Method == "POST":
		if need("admin") {
			s.nodeMove(w, r, u, folder, rp, meta)
		}
	case action == "" && r.Method == "DELETE":
		if need("admin") {
			s.nodeDelete(w, folder)
		}
	default:
		fail(w, 405, "not supported")
	}
}

func (s *Server) nodeView(w http.ResponseWriter, u *User, f *Folder, m *repo.Meta, level string) {
	if f == nil {
		node := map[string]any{"kind": "repo", "visibility": m.Visibility, "folder": m.Folder}
		if level == "admin" {
			node["people"] = m.Collaborators
		}
		writeJSON(w, 200, map[string]any{"path": m.Name, "level": level, "node": node})
		return
	}
	node := map[string]any{"kind": "folder", "visibility": f.Visibility}
	if level == "admin" {
		node["owner"] = f.Owner
		node["people"] = f.People
	}
	children := []nodeItem{}
	s.mu.Lock()
	for _, c := range s.cfg.Folders {
		if strings.EqualFold(parentOf(c.Path), f.Path) {
			if lv := s.folderAccessLocked(u, c.Path); lv != "" {
				children = append(children, nodeItem{c.Path, lastPart(c.Path), "folder", c.Visibility, lv})
			}
		}
	}
	s.mu.Unlock()
	children = append(children, s.projectsIn(u, f.Path)...)
	sort.Slice(children, func(i, j int) bool { return strings.ToLower(children[i].Name) < strings.ToLower(children[j].Name) })
	writeJSON(w, 200, map[string]any{"path": f.Path, "level": level, "node": node, "children": children})
}

func (s *Server) knownUser(name string) bool {
	for _, x := range s.cfg.Users {
		if strings.EqualFold(x.Name, name) {
			return true
		}
	}
	return false
}

func (s *Server) nodeSetPeople(w http.ResponseWriter, r *http.Request, f *Folder, rp *repo.Repo, m *repo.Meta) {
	var in struct {
		User string
		Role *string
	}
	if !readJSON(w, r, &in, 2048) {
		return
	}
	if s.Mode != ModeOrg {
		fail(w, 400, "people only apply on an organization server: this one is just for you")
		return
	}
	if !nameRe.MatchString(in.User) {
		fail(w, 400, "user names use letters, digits, . _ -")
		return
	}
	if in.Role != nil && *in.Role != "read" && *in.Role != "write" && *in.Role != "admin" {
		fail(w, 400, "role must be read, write or admin")
		return
	}
	set := func(people map[string]string) {
		for k := range people {
			if strings.EqualFold(k, in.User) {
				delete(people, k)
			}
		}
		if in.Role != nil {
			people[in.User] = *in.Role
		}
	}
	if f != nil {
		s.mu.Lock()
		defer s.mu.Unlock()
		real := s.cfg.Folders[folderKey(f.Path)]
		if real == nil {
			notFound(w)
			return
		}
		if in.Role != nil && !s.knownUser(in.User) {
			fail(w, 400, "%q isn't a member of the organization yet (create them under People)", in.User)
			return
		}
		if real.People == nil {
			real.People = map[string]string{}
		}
		set(real.People)
		if err := s.saveLocked(); err != nil {
			fail(w, 500, "%v", err)
			return
		}
		writeJSON(w, 200, map[string]bool{"ok": true})
		return
	}
	s.mu.Lock()
	known := s.knownUser(in.User)
	s.mu.Unlock()
	if in.Role != nil && !known {
		fail(w, 400, "%q isn't a member of the organization yet (create them under People)", in.User)
		return
	}
	cur, err := rp.GetMeta()
	if err != nil {
		fail(w, 500, "%v", err)
		return
	}
	set(cur.Collaborators)
	if err := rp.SetMeta(cur); err != nil {
		fail(w, 400, "%v", err)
		return
	}
	s.dropStats(m.Name)
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (s *Server) nodeSetVisibility(w http.ResponseWriter, r *http.Request, u *User, f *Folder, rp *repo.Repo, m *repo.Meta) {
	var in struct{ Visibility string }
	if !readJSON(w, r, &in, 1024) {
		return
	}
	v := in.Visibility
	if v != "public" && v != "private" && v != "inherit" {
		fail(w, 400, "visibility must be public, private or inherit")
		return
	}
	if f != nil {
		if v == "inherit" && parentOf(f.Path) == "" {
			fail(w, 400, "a top-level folder has nothing to inherit from")
			return
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		real := s.cfg.Folders[folderKey(f.Path)]
		if real == nil {
			notFound(w)
			return
		}
		if v == "public" && parentOf(real.Path) != "" && s.effectivePrivateLocked(parentOf(real.Path)) {
			fail(w, 400, "a public folder can't sit inside a private one")
			return
		}
		old := real.Visibility
		real.Visibility = v
		if err := s.saveLocked(); err != nil {
			real.Visibility = old
			fail(w, 500, "%v", err)
			return
		}
		writeJSON(w, 200, map[string]string{"visibility": v})
		return
	}
	cur, err := rp.GetMeta()
	if err != nil {
		fail(w, 500, "%v", err)
		return
	}
	if cur.Folder != "" && v == "public" {
		s.mu.Lock()
		priv := s.effectivePrivateLocked(cur.Folder)
		s.mu.Unlock()
		if priv {
			fail(w, 400, "a public project can't sit inside a private folder")
			return
		}
	}
	if cur.Folder == "" && v == "inherit" {
		v = "private" // not in a folder: nothing to inherit from
	}
	cur.Visibility = v
	if err := rp.SetMeta(cur); err != nil {
		fail(w, 400, "%v", err)
		return
	}
	s.dropStats(m.Name)
	writeJSON(w, 200, map[string]string{"visibility": v})
}

// nodeMove puts a project into a folder (to = "" takes it out). Needs admin on the project and write on the folder.
func (s *Server) nodeMove(w http.ResponseWriter, r *http.Request, u *User, f *Folder, rp *repo.Repo, m *repo.Meta) {
	if f != nil {
		fail(w, 501, "moving folders is not supported yet: make a new folder and move the projects into it")
		return
	}
	var in struct{ To string }
	if !readJSON(w, r, &in, 1024) {
		return
	}
	to := strings.Trim(in.To, "/")
	cur, err := rp.GetMeta()
	if err != nil {
		fail(w, 500, "%v", err)
		return
	}
	if to != "" {
		if _, ok := cleanFolderPath(to); !ok {
			notFound(w)
			return
		}
		s.mu.Lock()
		lv := s.folderAccessLocked(u, to)
		priv := lv != "" && s.effectivePrivateLocked(to)
		if f := s.cfg.Folders[folderKey(to)]; f != nil {
			to = f.Path // keep the spelling the folder has
		}
		s.mu.Unlock()
		if lv == "" {
			notFound(w)
			return
		}
		if levels[lv] < levels["write"] {
			fail(w, 403, "you need write access to %s", to)
			return
		}
		_ = priv
	}
	// Adding a project to a folder puts it under the folder's rules (the folder's people can open it); mark it private
	// afterwards to hide it from them. Taking it out of a folder makes it private.
	cur.Folder = to
	if to != "" {
		cur.Visibility = "inherit"
	} else if cur.Visibility == "inherit" || cur.Visibility == "org" || cur.Visibility == "" {
		cur.Visibility = "private"
	}
	if err := rp.SetMeta(cur); err != nil {
		fail(w, 400, "%v", err)
		return
	}
	s.dropStats(m.Name)
	writeJSON(w, 200, map[string]string{"folder": to})
}

// nodeDelete removes a folder and the folders inside it. The projects inside are NOT deleted: they leave the
// folder and become private (so nothing they had is opened up by the move), and you can put them elsewhere.
func (s *Server) nodeDelete(w http.ResponseWriter, f *Folder) {
	if f == nil {
		fail(w, 405, "delete a project from its settings")
		return
	}
	lower := strings.ToLower(f.Path)
	type inside struct {
		rp *repo.Repo
		m  *repo.Meta
	}
	var held []inside
	for _, n := range s.listRepoNames() {
		rp, err := s.openRepo(n)
		if err != nil {
			continue
		}
		m, err := rp.GetMeta()
		if err != nil {
			continue
		}
		if k := strings.ToLower(m.Folder); k == lower || strings.HasPrefix(k, lower+"/") {
			held = append(held, inside{rp, m})
		}
	}
	// 1. projects first: if one fails nothing has been deleted and the rest are already safely private
	for _, h := range held {
		h.m.Folder = ""
		if h.m.Visibility == "inherit" || h.m.Visibility == "org" || h.m.Visibility == "" {
			h.m.Visibility = "private"
		}
		if err := h.rp.SetMeta(h.m); err != nil {
			fail(w, 500, "couldn't move %s out of the folder: %v", h.m.Name, err)
			return
		}
		s.dropStats(h.m.Name)
	}
	// 2. then the folder and everything below it
	s.mu.Lock()
	defer s.mu.Unlock()
	removed := map[string]*Folder{}
	for k, c := range s.cfg.Folders {
		if k == lower || strings.HasPrefix(k, lower+"/") {
			removed[k] = c
		}
	}
	for k := range removed {
		delete(s.cfg.Folders, k)
	}
	if err := s.saveLocked(); err != nil {
		for k, c := range removed {
			s.cfg.Folders[k] = c
		}
		fail(w, 500, "%v", err)
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true, "moved": len(held)})
}

// hFolderList lists every folder the caller may add projects to (write access), for "move into a folder" pickers.
func (s *Server) hFolderList(w http.ResponseWriter, r *http.Request) {
	u := s.principal(r)
	items := []nodeItem{}
	if u != nil {
		s.mu.Lock()
		for _, f := range s.cfg.Folders {
			if lv := s.folderAccessLocked(u, f.Path); levels[lv] >= levels["write"] {
				items = append(items, nodeItem{f.Path, lastPart(f.Path), "folder", f.Visibility, lv})
			}
		}
		s.mu.Unlock()
	}
	sort.Slice(items, func(i, j int) bool { return strings.ToLower(items[i].Path) < strings.ToLower(items[j].Path) })
	writeJSON(w, 200, map[string]any{"items": items})
}
