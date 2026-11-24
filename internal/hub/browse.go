package hub

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"mime"
	"net/http"
	"path"
	"sort"
	"strconv"
	"strings"
	"time"

	"pry/internal/about"
	"pry/internal/repo"
	"pry/internal/store"
)

type Hash = store.Hash

func defaultTip(rp *repo.Repo, m *repo.Meta, ref string) (Hash, bool) {
	if ref != "" {
		h, err := rp.Resolve(ref)
		return h, err == nil
	}
	lanes := rp.Lanes()
	if t, ok := lanes[m.DefaultLane]; ok {
		return t, true
	}
	if t, ok := lanes["main"]; ok {
		return t, true
	}
	names := make([]string, 0, len(lanes))
	for n := range lanes {
		names = append(names, n)
	}
	sort.Strings(names)
	if len(names) > 0 {
		return lanes[names[0]], true
	}
	return Hash{}, false
}

func cleanPath(p string) (string, error) {
	p = strings.Trim(strings.ReplaceAll(p, "\\", "/"), "/")
	if len(p) > 512 || strings.ContainsRune(p, 0) {
		return "", errors.New("bad path")
	}
	if p == "" {
		return "", nil
	}
	for _, seg := range strings.Split(p, "/") {
		if seg == "" || seg == "." || seg == ".." || seg == ".pry" || seg == ".git" {
			return "", fmt.Errorf("path %q is not allowed", p)
		}
	}
	return p, nil
}

// at resolves ?ref= (default lane when empty) to a commit.
func (s *Server) at(w http.ResponseWriter, c *reqCtx, ref string) (Hash, *repo.Commit, bool) {
	tip, ok := defaultTip(c.r, c.meta, ref)
	if !ok {
		if ref == "" {
			fail(w, 404, "this project is empty - push something with `pry push`")
		} else {
			fail(w, 404, "can't find %q", ref)
		}
		return tip, nil, false
	}
	cm, err := c.r.GetCommit(tip)
	if err != nil {
		fail(w, 404, "%v", err)
		return tip, nil, false
	}
	return tip, cm, true
}

func (s *Server) hInfo(w http.ResponseWriter, r *http.Request) {
	c, ok := s.need(w, r, "read")
	if !ok {
		return
	}
	m := *c.meta
	if levels[c.acc] < levels["admin"] {
		m.Collaborators = nil
	}
	card := s.card(c.name, c.r, &m, c.acc)
	refs, _ := c.r.Refs()
	var me any
	if c.user != nil {
		me = map[string]string{"name": c.user.Name, "role": c.user.Role}
	}
	writeJSON(w, 200, map[string]any{"card": card, "refs": refs, "user": me, "mode": s.Mode, "fork": s.forkLink(c)})
}

// hAboutDetect works out the project's description and tech tags from the files at a ref. The web app
// offers it as "Detect from project" when editing .pryabout, so the automatic details can be refreshed
// after the project has grown, not only once when it was created.
func (s *Server) hAboutDetect(w http.ResponseWriter, r *http.Request) {
	c, ok := s.need(w, r, "read")
	if !ok {
		return
	}
	_, cm, ok := s.at(w, c, r.URL.Query().Get("ref"))
	if !ok {
		return
	}
	flat, err := c.r.Flatten(cm.Tree)
	if err != nil {
		fail(w, 500, "%v", err)
		return
	}
	paths := make([]string, 0, len(flat))
	for p := range flat {
		paths = append(paths, p)
	}
	desc, tech := about.Detect(paths, func(p string) ([]byte, error) {
		e, found := flat[p]
		if !found {
			return nil, errors.New("no such file")
		}
		return c.r.ReadEntry(e)
	})
	writeJSON(w, 200, map[string]any{"description": desc, "tech": tech})
}

var readmeNames = []string{"README.md", "readme.md", "Readme.md", "README.markdown", "README.txt", "README", "readme.txt"}

func (s *Server) hTree(w http.ResponseWriter, r *http.Request) {
	c, ok := s.need(w, r, "read")
	if !ok {
		return
	}
	q := r.URL.Query()
	tip, cm, ok := s.at(w, c, q.Get("ref"))
	if !ok {
		return
	}
	p, err := cleanPath(q.Get("path"))
	if err != nil {
		fail(w, 400, "%v", err)
		return
	}
	items, err := c.r.ListDir(cm.Tree, p)
	if err != nil {
		fail(w, 404, "%v", err)
		return
	}
	sort.Slice(items, func(i, j int) bool {
		if items[i].Dir != items[j].Dir {
			return items[i].Dir
		}
		return strings.ToLower(items[i].Name) < strings.ToLower(items[j].Name)
	})
	readme := ""
	if p == "" && c.meta.Readme != "" {
		if _, ok := c.r.Lookup(cm.Tree, c.meta.Readme); ok {
			readme = c.meta.Readme
		}
	}
	if readme == "" {
		for _, n := range readmeNames {
			for _, it := range items {
				if !it.Dir && it.Name == n {
					readme = path.Join(p, n)
					break
				}
			}
			if readme != "" {
				break
			}
		}
	}
	writeJSON(w, 200, map[string]any{"commit": tip, "path": p, "items": items, "readme": readme, "docs": markdownFiles(c, cm.Tree, p), "last": lastFor(c.r, tip, p, items, q.Get("last") == "1")})
}

// lastFor finds, for every item in a folder listing, the newest moment that changed it. Folders count as
// changed when anything inside them changed, which is exactly "the folder's most recently edited file".
// The tree hashes make this cheap: a folder whose tree object is unchanged cannot have changed children.
func lastFor(rp *repo.Repo, tip Hash, dir string, items []repo.DirItem, want bool) map[string]*lastInfo {
	if !want || len(items) == 0 {
		return nil
	}
	need := make(map[string]bool, len(items))
	for _, it := range items {
		need[it.Name] = true
	}
	out := map[string]*lastInfo{}
	hist, err := rp.History(tip, 3000)
	if err != nil && len(hist) == 0 {
		return out
	}
	for _, h := range hist {
		if len(need) == 0 {
			break
		}
		cm, err := rp.GetCommit(h)
		if err != nil {
			continue
		}
		cur, err := rp.Children(cm.Tree, dir)
		if err != nil {
			continue // the folder did not exist yet in this older moment
		}
		prev := map[string]repo.TreeChild{}
		if len(cm.Parents) > 0 {
			if pc, err := rp.GetCommit(cm.Parents[0]); err == nil {
				if p, err := rp.Children(pc.Tree, dir); err == nil {
					prev = p
				}
			}
		}
		for name := range need {
			a, oka := cur[name]
			b, okb := prev[name]
			if oka == okb && (!oka || a.Same(b)) {
				continue
			}
			out[name] = &lastInfo{ID: h.String(), Msg: cm.Msg, Author: cm.Author, Time: cm.Time}
			delete(need, name)
		}
	}
	return out
}

// markdownFiles lists every .md / .markdown file in the project (root listing only), shallowest first, capped at 100.
// The web app shows them as tabs under the file list.
func markdownFiles(c *reqCtx, tree Hash, dir string) []string {
	docs := []string{}
	if dir != "" {
		return docs
	}
	flat, err := c.r.Flatten(tree)
	if err != nil {
		return docs
	}
	for p := range flat {
		if l := strings.ToLower(p); strings.HasSuffix(l, ".md") || strings.HasSuffix(l, ".markdown") {
			docs = append(docs, p)
		}
	}
	sort.Slice(docs, func(i, j int) bool {
		di, dj := strings.Count(docs[i], "/"), strings.Count(docs[j], "/")
		if di != dj {
			return di < dj
		}
		return strings.ToLower(docs[i]) < strings.ToLower(docs[j])
	})
	return docs[:min(len(docs), 100)]
}

var inlineTypes = map[string]string{".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
	".webp": "image/webp", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".bmp": "image/bmp", ".pdf": "application/pdf",
	".mp4": "video/mp4", ".webm": "video/webm", ".mp3": "audio/mpeg", ".wav": "audio/wav"}

func (s *Server) hFile(w http.ResponseWriter, r *http.Request) {
	c, ok := s.need(w, r, "read")
	if !ok {
		return
	}
	q := r.URL.Query()
	_, cm, ok := s.at(w, c, q.Get("ref"))
	if !ok {
		return
	}
	p, err := cleanPath(q.Get("path"))
	if err != nil || p == "" {
		fail(w, 400, "bad path")
		return
	}
	e, found := c.r.Lookup(cm.Tree, p)
	if !found {
		fail(w, 404, "no file %q at that point in history", p)
		return
	}
	// The tag follows the file's content, so replacing an image under the same name shows the new one at once,
	// while an unchanged file is answered with a 304 instead of being sent again.
	sum := sha256.New()
	for _, ch := range e.Chunks {
		sum.Write(ch[:])
	}
	etag := "\"" + hex.EncodeToString(sum.Sum(nil))[:24] + "\""
	w.Header().Set("ETag", etag)
	w.Header().Set("Cache-Control", "private, no-cache")
	if r.Header.Get("If-None-Match") == etag && q.Get("dl") != "1" {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	// a sandboxed CSP keeps hosted HTML/SVG from running scripts on the server's origin
	w.Header().Set("Content-Security-Policy", "default-src 'none'; img-src data:; media-src 'self'; style-src 'unsafe-inline'; sandbox")
	w.Header().Set("Content-Length", strconv.FormatInt(e.Size, 10))
	w.Header().Set("X-Pry-Size", strconv.FormatInt(e.Size, 10))
	ext := strings.ToLower(path.Ext(p))
	ctype := inlineTypes[ext]
	if q.Get("dl") == "1" {
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": path.Base(p)}))
	} else if ctype != "" {
		w.Header().Set("Content-Type", ctype)
	} else if e.Size > 0 && func() bool {
		if len(e.Chunks) == 0 {
			return false
		}
		b, err := c.r.S.Get(e.Chunks[0])
		return err == nil && repo.IsBinary(b)
	}() {
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("X-Pry-Binary", "1")
	} else {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	}
	for _, ch := range e.Chunks {
		b, err := c.r.S.Get(ch)
		if err != nil {
			return
		}
		if _, err := w.Write(b); err != nil {
			return
		}
	}
}

type logItem struct {
	ID      string   `json:"id"`
	Parents []string `json:"parents"`
	Author  string   `json:"author"`
	Time    int64    `json:"time"`
	Msg     string   `json:"msg"`
}

func toItem(h Hash, c *repo.Commit) logItem {
	it := logItem{ID: h.String(), Author: c.Author, Time: c.Time, Msg: c.Msg, Parents: []string{}}
	for _, p := range c.Parents {
		it.Parents = append(it.Parents, p.String())
	}
	return it
}

func (s *Server) hLog(w http.ResponseWriter, r *http.Request) {
	c, ok := s.need(w, r, "read")
	if !ok {
		return
	}
	q := r.URL.Query()
	tip, _, ok := s.at(w, c, q.Get("ref"))
	if !ok {
		return
	}
	limit, _ := strconv.Atoi(q.Get("limit"))
	skip, _ := strconv.Atoi(q.Get("skip"))
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	p, err := cleanPath(q.Get("path"))
	if err != nil {
		fail(w, 400, "%v", err)
		return
	}
	hist, err := c.r.History(tip, 0)
	if err != nil && len(hist) == 0 {
		fail(w, 500, "%v", err)
		return
	}
	out := []logItem{}
	if p == "" {
		for i := skip; i < len(hist) && len(out) < limit; i++ {
			if cm, err := c.r.GetCommit(hist[i]); err == nil {
				out = append(out, toItem(hist[i], cm))
			}
		}
	} else {
		// commits where this file (or folder) differs from the previous moment
		n := 0
		for i, h := range hist {
			if i > 3000 {
				break
			}
			cm, err := c.r.GetCommit(h)
			if err != nil {
				continue
			}
			changed := true
			if len(cm.Parents) > 0 {
				if pc, err := c.r.GetCommit(cm.Parents[0]); err == nil {
					changed = !c.r.SamePath(cm.Tree, pc.Tree, p)
				}
			}
			if changed {
				if n >= skip && len(out) < limit {
					out = append(out, toItem(h, cm))
				}
				n++
			}
		}
	}
	writeJSON(w, 200, map[string]any{"items": out, "total": len(hist)})
}

func (s *Server) hMoment(w http.ResponseWriter, r *http.Request) {
	c, ok := s.need(w, r, "read")
	if !ok {
		return
	}
	h, err := c.r.Resolve(r.PathValue("id"))
	if err != nil {
		fail(w, 404, "%v", err)
		return
	}
	cm, err := c.r.GetCommit(h)
	if err != nil {
		fail(w, 404, "%v", err)
		return
	}
	newF, err := c.r.Flatten(cm.Tree)
	if err != nil {
		fail(w, 500, "%v", err)
		return
	}
	oldF := map[string]repo.Entry{}
	if len(cm.Parents) > 0 {
		if oldF, err = c.r.CommitFlat(cm.Parents[0]); err != nil {
			fail(w, 500, "%v", err)
			return
		}
	}
	changes := repo.DiffFlat(oldF, newF)
	truncated := false
	if len(changes) > 300 {
		truncated = true
		// diff only the first 300 changed paths
		keepN, keepO := map[string]repo.Entry{}, map[string]repo.Entry{}
		for _, ch := range changes[:300] {
			if e, ok := newF[ch.Path]; ok {
				keepN[ch.Path] = e
			}
			if e, ok := oldF[ch.Path]; ok {
				keepO[ch.Path] = e
			}
		}
		newF, oldF = keepN, keepO
	}
	diffs, err := c.r.DiffFlats(oldF, newF, 3)
	if err != nil {
		fail(w, 500, "%v", err)
		return
	}
	writeJSON(w, 200, map[string]any{"moment": toItem(h, cm), "files": orEmpty(diffs), "changed": len(changes), "truncated": truncated})
}

func (s *Server) hCompare(w http.ResponseWriter, r *http.Request) {
	c, ok := s.need(w, r, "read")
	if !ok {
		return
	}
	q := r.URL.Query()
	a, _, ok1 := s.at(w, c, q.Get("a"))
	b, _, ok2 := s.at(w, c, q.Get("b"))
	if !ok1 || !ok2 {
		return
	}
	af, err1 := c.r.CommitFlat(a)
	bf, err2 := c.r.CommitFlat(b)
	if err1 != nil || err2 != nil {
		fail(w, 500, "%v %v", err1, err2)
		return
	}
	diffs, err := compareFlats(c.r, af, bf)
	if err != nil {
		fail(w, 500, "%v", err)
		return
	}
	stop, _ := c.r.Ancestors(a)
	var moments []logItem
	hist, _ := c.r.History(b, 300)
	for _, h := range hist {
		if stop[h] {
			continue
		}
		if cm, err := c.r.GetCommit(h); err == nil {
			moments = append(moments, toItem(h, cm))
		}
	}
	behind := 0
	if bAnc, err := c.r.Ancestors(b); err == nil {
		behind = countMissing(stop, bAnc)
	}
	writeJSON(w, 200, map[string]any{"files": orEmpty(diffs), "moments": orEmpty(moments), "behind": behind})
}

type hit struct {
	Path string `json:"path"`
	Line int    `json:"line"`
	Text string `json:"text,omitempty"`
}

func (s *Server) hSearch(w http.ResponseWriter, r *http.Request) {
	c, ok := s.need(w, r, "read")
	if !ok {
		return
	}
	q := r.URL.Query()
	_, cm, ok := s.at(w, c, q.Get("ref"))
	if !ok {
		return
	}
	needle := strings.ToLower(strings.TrimSpace(q.Get("q")))
	if len(needle) < 2 {
		fail(w, 400, "type at least 2 characters")
		return
	}
	flat, err := c.r.Flatten(cm.Tree)
	if err != nil {
		fail(w, 500, "%v", err)
		return
	}
	paths := make([]string, 0, len(flat))
	for p := range flat {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	var files, lines []hit
	var scanned int64
	deadline := time.Now().Add(8 * time.Second)
	for _, p := range paths {
		if strings.Contains(strings.ToLower(p), needle) && len(files) < 50 {
			files = append(files, hit{Path: p})
		}
		e := flat[p]
		if len(lines) >= 100 || e.Size > 1<<20 || scanned > 200<<20 || time.Now().After(deadline) {
			continue
		}
		b, err := c.r.ReadEntry(e)
		if err != nil || repo.IsBinary(b) {
			continue
		}
		scanned += int64(len(b))
		if !bytes.Contains(bytes.ToLower(b), []byte(needle)) {
			continue
		}
		for i, l := range strings.Split(string(b), "\n") {
			if strings.Contains(strings.ToLower(l), needle) {
				if len(l) > 200 {
					l = l[:200]
				}
				lines = append(lines, hit{p, i + 1, strings.TrimSpace(l)})
				if len(lines) >= 100 {
					break
				}
			}
		}
	}
	writeJSON(w, 200, map[string]any{"files": orEmpty(files), "lines": orEmpty(lines)})
}

func (s *Server) hArchive(w http.ResponseWriter, r *http.Request) {
	c, ok := s.need(w, r, "read")
	if !ok {
		return
	}
	ref := r.URL.Query().Get("ref")
	tip, cm, ok := s.at(w, c, ref)
	if !ok {
		return
	}
	flat, err := c.r.Flatten(cm.Tree)
	if err != nil {
		fail(w, 500, "%v", err)
		return
	}
	paths := make([]string, 0, len(flat))
	for p := range flat {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	label := ref
	if label == "" {
		label = tip.Short()
	}
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": c.name + "-" + strings.ReplaceAll(label, "/", "_") + ".zip"}))
	zw := zip.NewWriter(w)
	defer zw.Close()
	for _, p := range paths {
		e := flat[p]
		fh := &zip.FileHeader{Name: p, Method: zip.Deflate, Modified: time.Unix(cm.Time, 0)}
		fh.SetMode(0o644)
		if e.Mode&0o111 != 0 {
			fh.SetMode(0o755)
		}
		zf, err := zw.CreateHeader(fh)
		if err != nil {
			return
		}
		for _, ch := range e.Chunks {
			b, err := c.r.S.Get(ch)
			if err != nil {
				return
			}
			zf.Write(b)
		}
	}
}

// ---- editing from the browser ----

type webChange struct {
	Path     string `json:"path"`
	Op       string `json:"op"` // write | delete | rename
	Content  string `json:"content"`
	Encoding string `json:"encoding"` // utf8 (default) | base64
	From     string `json:"from"`
	Base     string `json:"base"` // the moment this file's text was read from; set by the web editor so stale saves are caught
}

func (s *Server) hCommit(w http.ResponseWriter, r *http.Request) {
	c, ok := s.need(w, r, "write")
	if !ok {
		return
	}
	if c.meta.Archived {
		fail(w, 403, "this project is archived (read-only)")
		return
	}
	var in struct {
		Lane    string `json:"lane"`
		Message string `json:"message"`

		Changes []webChange `json:"changes"`
	}
	if !readJSON(w, r, &in, 96<<20) {
		return
	}
	if strings.TrimSpace(in.Message) == "" || len(in.Changes) == 0 {
		fail(w, 400, "a message and at least one change are required")
		return
	}
	if in.Lane == "" {
		in.Lane = c.meta.DefaultLane
	}
	if err := repo.ValidName(in.Lane); err != nil {
		fail(w, 400, "%v", err)
		return
	}
	tip, hasTip := c.r.LaneTip(in.Lane)
	flat := map[string]repo.Entry{}
	if hasTip {
		var err error
		if flat, err = c.r.CommitFlat(tip); err != nil {
			fail(w, 500, "%v", err)
			return
		}
	} else if len(c.r.Lanes()) > 0 {
		fail(w, 404, "no lane %q", in.Lane)
		return
	}
	if hasTip {
		stale, err := staleEdits(c.r, tip, flat, in.Changes)
		if err != nil {
			fail(w, 409, "%v", err)
			return
		}
		if len(stale) > 0 {
			writeJSON(w, 409, map[string]any{"error": "Someone changed these files on the lane after you opened them. Nothing was saved; your edits are folded into the newest version for you to check.", "stale": stale, "tip": tip.String()})
			return
		}
	}
	for _, ch := range in.Changes {
		p, err := cleanPath(ch.Path)
		if err != nil || p == "" {
			fail(w, 400, "bad path %q", ch.Path)
			return
		}
		switch ch.Op {
		case "write", "":
			var data []byte
			if ch.Encoding == "base64" {
				if data, err = base64.StdEncoding.DecodeString(ch.Content); err != nil {
					fail(w, 400, "%s: bad base64", p)
					return
				}
			} else {
				data = []byte(ch.Content)
			}
			mode := uint32(0o644)
			if old, ok := flat[p]; ok {
				mode = old.Mode
			}
			e, err := c.r.NewEntry(data, mode)
			if err != nil {
				fail(w, 500, "%v", err)
				return
			}
			for k := range flat { // a file can't also be a folder
				if strings.HasPrefix(k, p+"/") {
					fail(w, 400, "%s is a folder", p)
					return
				}
			}
			flat[p] = e
		case "delete":
			if _, ok := flat[p]; ok {
				delete(flat, p)
				continue
			}
			found := false
			for k := range flat {
				if strings.HasPrefix(k, p+"/") {
					delete(flat, k)
					found = true
				}
			}
			if !found {
				fail(w, 404, "nothing at %s", p)
				return
			}
		case "rename":
			from, err := cleanPath(ch.From)
			if err != nil || from == "" {
				fail(w, 400, "bad source path")
				return
			}
			moved := false
			for k, e := range flat {
				if k == from {
					delete(flat, k)
					flat[p] = e
					moved = true
				} else if strings.HasPrefix(k, from+"/") {
					delete(flat, k)
					flat[p+k[len(from):]] = e
					moved = true
				}
			}
			if !moved {
				fail(w, 404, "nothing at %s", from)
				return
			}
		default:
			fail(w, 400, "unknown change op %q", ch.Op)
			return
		}
	}
	th, err := c.r.BuildTree(flat)
	if err != nil {
		fail(w, 500, "%v", err)
		return
	}
	author := "web"
	if c.user != nil {
		author = c.user.Name
	}
	cm := &repo.Commit{Tree: th, Author: author, Time: time.Now().Unix(), Msg: strings.TrimSpace(in.Message)}
	if hasTip {
		cm.Parents = []Hash{tip}
	}
	id, err := c.r.PutCommit(cm)
	if err == nil {
		err = c.r.S.Flush()
	}
	if err != nil {
		fail(w, 500, "%v", err)
		return
	}
	if err := c.r.UpdateRef("lanes", in.Lane, tip, id, false); err != nil {
		fail(w, 409, "%v", err)
		return
	}
	s.touch(c)
	writeJSON(w, 200, map[string]string{"id": id.String()})
}

func (s *Server) hRefEdit(w http.ResponseWriter, r *http.Request) {
	var in struct{ Op, Name, From string }
	if !readJSON(w, r, &in, 8192) {
		return
	}
	need := "write"
	if in.Op == "mark.delete" || in.Op == "lane.default" { // deleting a lane needs write access; see mayDrop
		need = "admin"
	}
	c, ok := s.need(w, r, need)
	if !ok {
		return
	}
	if c.meta.Archived {
		fail(w, 403, "this project is archived (read-only)")
		return
	}
	var err error
	switch in.Op {
	case "lane.create", "mark.create":
		tip, ok := defaultTip(c.r, c.meta, in.From)
		if !ok {
			fail(w, 404, "can't find %q", in.From)
			return
		}
		kind := "lanes"
		if in.Op == "mark.create" {
			kind = "marks"
		}
		err = c.r.UpdateRef(kind, in.Name, Hash{}, tip, false)
	case "lane.delete":
		if in.Name == c.meta.DefaultLane {
			fail(w, 400, "that's the default lane; pick another default first")
			return
		}
		tip, ok := c.r.LaneTip(in.Name)
		if !ok {
			fail(w, 404, "no lane %q", in.Name)
			return
		}
		if !mayDrop(c, tip, c.meta.DefaultLane) {
			fail(w, 403, "only an admin can delete a lane that isn't merged into %s yet", c.meta.DefaultLane)
			return
		}
		err = c.r.UpdateRef("lanes", in.Name, tip, Hash{}, true)
	case "mark.delete":
		tip, ok := c.r.Marks()[in.Name]
		if !ok {
			fail(w, 404, "no mark %q", in.Name)
			return
		}
		err = c.r.UpdateRef("marks", in.Name, tip, Hash{}, true)
	case "lane.default":
		if _, ok := c.r.LaneTip(in.Name); !ok {
			fail(w, 404, "no lane %q", in.Name)
			return
		}
		m := *c.meta
		m.DefaultLane = in.Name
		err = c.r.SetMeta(&m)
	default:
		fail(w, 400, "unknown op")
		return
	}
	if err != nil {
		fail(w, 409, "%v", err)
		return
	}
	s.dropStats(c.name)
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func (s *Server) hBlame(w http.ResponseWriter, r *http.Request) {
	c, ok := s.need(w, r, "read")
	if !ok {
		return
	}
	q := r.URL.Query()
	tip, _, ok := s.at(w, c, q.Get("ref"))
	if !ok {
		return
	}
	p, err := cleanPath(q.Get("path"))
	if err != nil || p == "" {
		fail(w, 400, "bad path")
		return
	}
	lines, err := c.r.Blame(tip, p)
	if err != nil {
		fail(w, 400, "%v", err)
		return
	}
	idx := map[Hash]int{}
	commits := []logItem{}
	rows := make([]int, len(lines))
	for i, l := range lines {
		n, seen := idx[l.Commit]
		if !seen {
			n = len(commits)
			idx[l.Commit] = n
			cm, err := c.r.GetCommit(l.Commit)
			if err != nil {
				fail(w, 500, "%v", err)
				return
			}
			commits = append(commits, toItem(l.Commit, cm))
		}
		rows[i] = n
	}
	writeJSON(w, 200, map[string]any{"commits": commits, "lines": rows})
}

// orEmpty makes a nil slice encode as [] instead of null, which the web app would crash on.
func orEmpty[T any](s []T) []T {
	if s == nil {
		return []T{}
	}
	return s
}
