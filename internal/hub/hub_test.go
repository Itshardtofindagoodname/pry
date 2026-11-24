package hub

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"pry/internal/repo"
)

func call(t *testing.T, method, url, token string, body any) (int, map[string]any) {
	t.Helper()
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, _ := http.NewRequest(method, url, rd)
	req.Header.Set("X-Pry", "1")
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var out map[string]any
	b, _ := io.ReadAll(resp.Body)
	json.Unmarshal(b, &out)
	return resp.StatusCode, out
}

func TestOrgFlow(t *testing.T) {
	os.Setenv("PRY_ADMIN_TOKEN", "admin-token-0123456789")
	defer os.Unsetenv("PRY_ADMIN_TOKEN")
	s, err := New(ModeOrg, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()
	adm := "admin-token-0123456789"

	if c, _ := call(t, "GET", ts.URL+"/api/repos", "", nil); c != 200 {
		t.Fatal("anon list should be 200 (empty)")
	}
	if c, _ := call(t, "POST", ts.URL+"/api/repos", "", map[string]string{"name": "x"}); c != 401 {
		t.Fatalf("anon create = %d", c)
	}
	// local project, push over HTTP
	root := t.TempDir()
	r, _ := repo.Init(root, "site")
	r.Author = "ada"
	os.WriteFile(filepath.Join(root, "index.html"), []byte("<h1>hi</h1>\n"), 0o644)
	os.MkdirAll(filepath.Join(root, "src"), 0o755)
	os.WriteFile(filepath.Join(root, "src", "app.js"), []byte("console.log(1)\n"), 0o644)
	if _, err := r.Save(repo.SaveOpts{Msg: "init"}); err != nil {
		t.Fatal(err)
	}
	rem, err := repo.NewHTTPRemote(ts.URL+"/r/site", adm)
	if err != nil {
		t.Fatal(err)
	}
	if err := rem.Create("private"); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Push(rem, repo.PushOpts{}); err != nil {
		t.Fatal(err)
	}
	// bad token rejected
	bad, _ := repo.NewHTTPRemote(ts.URL+"/r/site", "nope")
	if _, err := bad.Refs(); err == nil {
		t.Fatal("bad token accepted")
	}

	// browse
	c, tree := call(t, "GET", ts.URL+"/api/r/site/tree", adm, nil)
	if c != 200 || len(tree["items"].([]any)) != 2 {
		t.Fatalf("tree: %d %v", c, tree)
	}
	// web edit then pull it back
	c, _ = call(t, "POST", ts.URL+"/api/r/site/commit", adm, map[string]any{
		"lane": "main", "message": "edit on web",
		"changes": []map[string]string{{"path": "src/app.js", "content": "console.log(2)\n"}, {"path": "NEW.md", "content": "# hi\n"}}})
	if c != 200 {
		t.Fatalf("commit: %d", c)
	}
	pr, err := r.Pull(rem, "main", false)
	if err != nil || pr.Status != "fast" {
		t.Fatalf("pull: %+v %v", pr, err)
	}
	if b, _ := os.ReadFile(filepath.Join(root, "src", "app.js")); string(b) != "console.log(2)\n" {
		t.Fatalf("pulled content %q", b)
	}
	// member without access can't see the private project
	c, out := call(t, "POST", ts.URL+"/api/users", adm, map[string]string{"name": "bob"})
	if c != 201 {
		t.Fatalf("add user %d", c)
	}
	bob := out["token"].(string)
	if c, _ := call(t, "GET", ts.URL+"/api/r/site/tree", bob, nil); c != 404 {
		t.Fatalf("private repo visible to bob: %d", c)
	}
	// grant read, then write
	m, _ := rem.GetMeta()
	m.Collaborators["bob"] = "read"
	if err := rem.SetMeta(m); err != nil {
		t.Fatal(err)
	}
	if c, _ := call(t, "GET", ts.URL+"/api/r/site/tree", bob, nil); c != 200 {
		t.Fatalf("bob read: %d", c)
	}
	if c, _ := call(t, "POST", ts.URL+"/api/r/site/commit", bob, map[string]any{"message": "x", "changes": []map[string]string{{"path": "a", "content": "b"}}}); c != 403 {
		t.Fatalf("bob write should be 403, got %d", c)
	}
	// path traversal refused
	if c, _ := call(t, "POST", ts.URL+"/api/r/site/commit", adm, map[string]any{"message": "x", "changes": []map[string]string{{"path": "../evil", "content": "b"}}}); c != 400 {
		t.Fatalf("traversal = %d", c)
	}
	// blame over HTTP: app.js was last written by the web edit
	c, bl := call(t, "GET", ts.URL+"/api/r/site/blame?path=src/app.js", adm, nil)
	if lines, _ := bl["lines"].([]any); c != 200 || len(lines) != 1 || len(bl["commits"].([]any)) != 1 {
		t.Fatalf("blame: %d %v", c, bl)
	}
	// comparing a lane with itself has no changes: files/moments must be [], not null (the web app reads .length)
	if c, cmp := call(t, "GET", ts.URL+"/api/r/site/compare?a=main&b=main", adm, nil); c != 200 || cmp["files"] == nil || cmp["moments"] == nil {
		t.Fatalf("compare identical: %d %v", c, cmp)
	}
	// raw file + header guard
	req, _ := http.NewRequest("GET", ts.URL+"/api/r/site/file?path=NEW.md", nil)
	req.Header.Set("Authorization", "Bearer "+adm)
	resp, _ := http.DefaultClient.Do(req)
	b, _ := io.ReadAll(resp.Body)
	if !strings.Contains(string(b), "# hi") {
		t.Fatalf("file body %q", b)
	}
	if c, _ := call(t, "DELETE", ts.URL+"/api/r/site?confirm=site", adm, nil); c != 200 {
		t.Fatalf("delete %d", c)
	}
}

func TestAboutDetect(t *testing.T) {
	os.Setenv("PRY_ADMIN_TOKEN", "admin-token-0123456789")
	defer os.Unsetenv("PRY_ADMIN_TOKEN")
	s, err := New(ModeOrg, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()
	adm := "admin-token-0123456789"

	root := t.TempDir()
	r, _ := repo.Init(root, "notes")
	r.Author = "ada"
	os.WriteFile(filepath.Join(root, "package.json"), []byte(`{"description":"A tiny notes app","dependencies":{"react":"1"}}`), 0o644)
	os.WriteFile(filepath.Join(root, "app.js"), []byte("export default 1\n"), 0o644)
	os.WriteFile(filepath.Join(root, ".pryabout"), []byte("description: Hand written\ntech: Go, docker\n"), 0o644)
	if _, err := r.Save(repo.SaveOpts{Msg: "init"}); err != nil {
		t.Fatal(err)
	}
	rem, err := repo.NewHTTPRemote(ts.URL+"/r/notes", adm)
	if err != nil {
		t.Fatal(err)
	}
	if err := rem.Create("private"); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Push(rem, repo.PushOpts{}); err != nil {
		t.Fatal(err)
	}
	c, out := call(t, "GET", ts.URL+"/api/r/notes/about", adm, nil)
	if c != 200 || out["description"] != "A tiny notes app" {
		t.Fatalf("detect: %d %v", c, out)
	}
	tech, _ := out["tech"].([]any)
	joined := fmt.Sprint(tech...)
	if !strings.Contains(joined, "react") || !strings.Contains(joined, "javascript") || !strings.Contains(joined, "node") {
		t.Fatalf("tech = %v", tech)
	}
	if c, _ := call(t, "GET", ts.URL+"/api/r/notes/about", "", nil); c != 401 && c != 404 {
		t.Fatalf("anonymous detect = %d", c)
	}

	// The projects page gets the same details as a card, so it never has to open every project.
	rp, err := s.openRepo("notes")
	if err != nil {
		t.Fatal(err)
	}
	m, err := rp.GetMeta()
	if err != nil {
		t.Fatal(err)
	}
	if card := s.card("notes", rp, m, "admin"); card.About == nil || card.About.Description != "Hand written" || fmt.Sprint(card.About.Tech) != "[go docker]" {
		t.Fatalf("card about = %+v", card.About)
	}
	// The file list gets the newest moment for each file and folder in one request.
	c, tree := call(t, "GET", ts.URL+"/api/r/notes/tree?last=1", adm, nil)
	last, _ := tree["last"].(map[string]any)
	entry, _ := last["app.js"].(map[string]any)
	if c != 200 || entry["msg"] != "init" {
		t.Fatalf("last = %d %v", c, tree["last"])
	}
}

func TestPinProject(t *testing.T) {
	os.Setenv("PRY_ADMIN_TOKEN", "admin-token-0123456789")
	defer os.Unsetenv("PRY_ADMIN_TOKEN")
	s, err := New(ModeOrg, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()
	adm := "admin-token-0123456789"
	if c, _ := call(t, "POST", ts.URL+"/api/repos", adm, map[string]string{"name": "demo", "visibility": "public"}); c != 201 {
		t.Fatalf("create = %d", c)
	}
	if c, _ := call(t, "PUT", ts.URL+"/api/r/demo/pin", "", map[string]bool{"pinned": true}); c == 200 {
		t.Fatal("anonymous pin must be refused")
	}
	if c, out := call(t, "PUT", ts.URL+"/api/r/demo/pin", adm, map[string]bool{"pinned": true}); c != 200 || out["pinned"] != true {
		t.Fatalf("pin = %d %v", c, out)
	}
	_, meta := call(t, "GET", ts.URL+"/api/r/demo/meta", adm, nil)
	if meta["featured"] != true {
		t.Fatalf("meta.featured = %v", meta["featured"])
	}
	if c, out := call(t, "PUT", ts.URL+"/api/r/demo/pin", adm, map[string]bool{"pinned": false}); c != 200 || out["pinned"] != false {
		t.Fatalf("unpin = %d %v", c, out)
	}
}

func TestTrashRestoreAndQuit(t *testing.T) {
	s, err := New(ModeLocal, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	quit := make(chan bool, 1)
	s.Quit = func() { quit <- true }
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()
	if c, _ := call(t, "POST", ts.URL+"/api/repos", "", map[string]string{"name": "gone"}); c != 201 {
		t.Fatalf("create %d", c)
	}
	_, ping1 := call(t, "GET", ts.URL+"/api/ping", "", nil)
	if c, _ := call(t, "DELETE", ts.URL+"/api/r/gone?confirm=gone", "", nil); c != 200 {
		t.Fatalf("delete %d", c)
	}
	if _, ping2 := call(t, "GET", ts.URL+"/api/ping", "", nil); ping1["rev"] == ping2["rev"] {
		t.Fatal("rev did not change after delete")
	}
	req, _ := http.NewRequest("GET", ts.URL+"/api/trash", nil)
	resp, _ := http.DefaultClient.Do(req)
	var items []trashItem
	json.NewDecoder(resp.Body).Decode(&items)
	resp.Body.Close()
	if len(items) != 1 || items[0].Name != "gone" {
		t.Fatalf("trash = %+v", items)
	}
	if c, _ := call(t, "POST", ts.URL+"/api/trash/..%2Fx/restore", "", nil); c != 404 {
		t.Fatalf("bad id %d", c)
	}
	if c, _ := call(t, "POST", ts.URL+"/api/trash/"+items[0].ID+"/restore", "", nil); c != 200 {
		t.Fatalf("restore %d", c)
	}
	if _, err := s.openRepo("gone"); err != nil {
		t.Fatalf("restored repo missing: %v", err)
	}
	if len(s.listTrash()) != 0 {
		t.Fatal("trash not empty after restore")
	}
	if c, _ := call(t, "POST", ts.URL+"/api/quit", "", nil); c != 200 {
		t.Fatalf("quit %d", c)
	}
	<-quit
}

func TestTrashRetention(t *testing.T) {
	s, err := New(ModeLocal, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()
	mk := func(n string) { call(t, "POST", ts.URL+"/api/repos", "", map[string]string{"name": n}) }
	del := func(n string) { call(t, "DELETE", ts.URL+"/api/r/"+n+"?confirm="+n, "", nil) }
	mk("a")
	del("a")
	if len(s.listTrash()) != 1 { // default: 30 days
		t.Fatal("default should keep deleted projects")
	}
	old := filepath.Join(s.trashDir(), "1000000000_old")
	os.MkdirAll(old, 0o755)
	s.purgeExpired()
	if _, err := os.Stat(old); err == nil || len(s.listTrash()) != 1 {
		t.Fatal("only the expired entry should be purged")
	}
	_, org := call(t, "GET", ts.URL+"/api/org", "", nil)
	o := org["org"].(map[string]any)
	o["trashDays"] = 0
	if c, _ := call(t, "PUT", ts.URL+"/api/org", "", o); c != 200 {
		t.Fatalf("set org %d", c)
	}
	if len(s.listTrash()) != 0 {
		t.Fatal("0 days should empty the trash")
	}
	mk("b")
	del("b")
	if len(s.listTrash()) != 0 {
		t.Fatal("0 days should erase right away")
	}
	o["trashDays"] = 5000
	if c, _ := call(t, "PUT", ts.URL+"/api/org", "", o); c != 400 {
		t.Fatalf("out-of-range days %d", c)
	}
}

// Every .md file is listed for the project page (shallowest first); "primary" mode is kept; hiding the readme section lists none.
func TestMarkdownDocs(t *testing.T) {
	os.Setenv("PRY_ADMIN_TOKEN", "admin-token-0123456789")
	defer os.Unsetenv("PRY_ADMIN_TOKEN")
	s, err := New(ModeOrg, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()
	adm := "admin-token-0123456789"
	call(t, "POST", ts.URL+"/api/repos", adm, map[string]string{"name": "docs"})
	files := []map[string]string{{"path": "README.md", "content": "# a"}, {"path": "Zed.md", "content": "z"}, {"path": "docs/guide.MD", "content": "g"}, {"path": "notes.txt", "content": "n"}}
	if c, out := call(t, "POST", ts.URL+"/api/r/docs/commit", adm, map[string]any{"message": "x", "changes": files}); c != 200 && c != 201 {
		t.Fatalf("commit %d %v", c, out)
	}
	_, tree := call(t, "GET", ts.URL+"/api/r/docs/tree", adm, nil)
	if got := fmt.Sprint(tree["docs"]); got != "[README.md Zed.md docs/guide.MD]" {
		t.Fatalf("docs = %s", got)
	}
	_, sub := call(t, "GET", ts.URL+"/api/r/docs/tree?path=docs", adm, nil)
	if d, _ := sub["docs"].([]any); len(d) != 0 {
		t.Fatalf("subfolder lists docs: %v", d)
	}
	_, meta := call(t, "GET", ts.URL+"/api/r/docs/meta", adm, nil)
	if meta["docsMode"] != "tabs" {
		t.Fatalf("default docsMode = %v", meta["docsMode"])
	}
	meta["docsMode"] = "primary"
	if c, out := call(t, "PUT", ts.URL+"/api/r/docs/meta", adm, meta); c != 200 || out["docsMode"] != "primary" {
		t.Fatalf("save meta %d %v", c, out)
	}
}
