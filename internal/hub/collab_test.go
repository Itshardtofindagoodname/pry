package hub

import (
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

const admTok = "admin-token-0123456789"

type rig struct {
	t        *testing.T
	url      string
	bob, ann string
}

func newRig(t *testing.T) *rig {
	t.Helper()
	os.Setenv("PRY_ADMIN_TOKEN", admTok)
	t.Cleanup(func() { os.Unsetenv("PRY_ADMIN_TOKEN") })
	s, err := New(ModeOrg, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(s.Handler())
	t.Cleanup(ts.Close)
	g := &rig{t: t, url: ts.URL}
	for _, n := range []string{"bob", "ann"} {
		c, out := call(t, "POST", ts.URL+"/api/users", admTok, map[string]string{"name": n})
		if c != 201 {
			t.Fatalf("add %s: %d", n, c)
		}
		if n == "bob" {
			g.bob = out["token"].(string)
		} else {
			g.ann = out["token"].(string)
		}
	}
	return g
}

func (g *rig) do(method, path, tok string, body any, want int) map[string]any {
	g.t.Helper()
	c, out := call(g.t, method, g.url+path, tok, body)
	if c != want {
		g.t.Fatalf("%s %s = %d (want %d): %v", method, path, c, want, out)
	}
	return out
}

func (g *rig) commit(repoName, tok, lane, msg string, files map[string]string) {
	g.t.Helper()
	var ch []map[string]string
	for p, c := range files {
		ch = append(ch, map[string]string{"path": p, "content": c})
	}
	g.do("POST", "/api/r/"+repoName+"/commit", tok, map[string]any{"lane": lane, "message": msg, "changes": ch}, 200)
}

func (g *rig) lane(repoName, tok, name, from string) {
	g.t.Helper()
	g.do("POST", "/api/r/"+repoName+"/refs/edit", tok, map[string]string{"op": "lane.create", "name": name, "from": from}, 200)
}

func items(m map[string]any, key string) []map[string]any {
	var out []map[string]any
	for _, x := range m[key].([]any) {
		out = append(out, x.(map[string]any))
	}
	return out
}

func (g *rig) log(repoName, ref string) []map[string]any {
	return items(g.do("GET", "/api/r/"+repoName+"/log?ref="+ref+"&limit=100", admTok, nil, 200), "items")
}

func (g *rig) file(repoName, ref, path string) string {
	g.t.Helper()
	req, _ := http.NewRequest("GET", g.url+"/api/r/"+repoName+"/file?ref="+ref+"&path="+path, nil)
	req.Header.Set("Authorization", "Bearer "+admTok)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		g.t.Fatal(err)
	}
	defer resp.Body.Close()
	b := new(strings.Builder)
	buf := make([]byte, 4096)
	for {
		n, err := resp.Body.Read(buf)
		b.Write(buf[:n])
		if err != nil {
			break
		}
	}
	return b.String()
}

func TestForkPullRequestFlow(t *testing.T) {
	g := newRig(t)
	g.do("POST", "/api/repos", admTok, map[string]string{"name": "site", "visibility": "org"}, 201)
	g.commit("site", admTok, "main", "start", map[string]string{"a.txt": "one\ntwo\nthree\n", "b.txt": "b\n"})

	// a reader can fork; the fork is private and remembers where it came from
	fork := g.do("POST", "/api/r/site/fork", g.bob, map[string]string{}, 201)["name"].(string)
	if fork != "site-bob" {
		t.Fatalf("fork name %q", fork)
	}
	g.do("POST", "/api/r/site/fork", g.bob, map[string]string{}, 409) // same name twice
	if c, _ := call(t, "GET", g.url+"/api/r/site-bob/tree", g.ann, nil); c != 404 {
		t.Fatalf("a private fork must be hidden from other people, got %d", c)
	}
	if c, _ := call(t, "POST", g.url+"/api/r/site/fork", "", map[string]string{}); c != 401 {
		t.Fatalf("anonymous fork = %d", c)
	}
	// a settings save can't forge or erase the fork link
	meta := g.do("GET", "/api/r/site-bob/meta", g.bob, nil, 200)
	meta["forkOf"] = "somewhere-else"
	if out := g.do("PUT", "/api/r/site-bob/meta", g.bob, meta, 200); out["forkOf"] != "site" {
		t.Fatalf("forkOf changed: %v", out["forkOf"])
	}

	// bob works on a lane of his fork
	g.lane("site-bob", g.bob, "feature", "main")
	g.commit("site-bob", g.bob, "feature", "shout the first line", map[string]string{"a.txt": "ONE\ntwo\nthree\n"})
	g.commit("site-bob", g.bob, "feature", "add c", map[string]string{"c.txt": "c\n"})

	// fork momentum: ahead by two, active, written by bob
	fk := g.do("GET", "/api/r/site/forks", admTok, nil, 200)
	list := items(fk, "forks")
	if len(list) != 1 || list[0]["ahead"].(float64) != 2 || list[0]["status"] != "active" || list[0]["by"] != "bob" {
		t.Fatalf("forks: %v", fk)
	}
	if info := g.do("GET", "/api/r/site-bob/info", g.bob, nil, 200); info["fork"] == nil || info["fork"].(map[string]any)["ahead"].(float64) != 2 {
		t.Fatalf("fork link: %v", info["fork"])
	}

	// a pull request from the fork
	n := g.do("POST", "/api/r/site/threads", g.bob, map[string]any{"kind": "pr", "title": "Shout", "body": "please", "headRepo": "site-bob", "headLane": "feature"}, 201)["n"].(float64)
	if n != 1 {
		t.Fatalf("number %v", n)
	}
	g.do("POST", "/api/r/site/threads", g.bob, map[string]any{"kind": "pr", "title": "again", "headRepo": "site-bob", "headLane": "feature"}, 409)
	g.do("POST", "/api/r/site/threads", g.bob, map[string]any{"kind": "pr", "title": "x", "headRepo": "nowhere", "headLane": "feature"}, 404)
	g.do("POST", "/api/r/site/threads/1/merge", g.bob, map[string]string{"how": "join"}, 403)

	// the base lane moves on meanwhile (a different file, so the two still fit together)
	g.commit("site", admTok, "main", "tweak b", map[string]string{"b.txt": "bee\n"})
	st := g.do("GET", "/api/r/site/threads/1", admTok, nil, 200)
	ps := st["status"].(map[string]any)
	if ps["mergeable"] != true || ps["fast"] != false || ps["behind"].(float64) != 1 || len(ps["ahead"].([]any)) != 2 || ps["rebaseNote"] != "" {
		t.Fatalf("status: %v", ps)
	}

	// one review = one entry, with every line comment in it
	g.do("POST", "/api/r/site/threads/1/review", g.ann, map[string]any{"verdict": "approve", "body": "ok"}, 403) // read-only can't approve
	g.do("POST", "/api/r/site/threads/1/review", g.ann, map[string]any{"verdict": "comment", "comments": []map[string]any{{"path": "a.txt", "line": 1, "text": "why caps?"}, {"path": "c.txt", "line": 1, "text": "nit"}}}, 200)
	g.do("POST", "/api/r/site/threads/1/review", admTok, map[string]any{"verdict": "approve", "body": "ship it"}, 200)
	g.do("POST", "/api/r/site/threads/1/review", admTok, map[string]any{"verdict": "comment", "comments": []map[string]any{{"path": "../x", "line": 1, "text": "bad"}}}, 400)
	th := g.do("GET", "/api/r/site/threads/1", admTok, nil, 200)["thread"].(map[string]any)
	reviews := 0
	for _, e := range th["events"].([]any) {
		if e.(map[string]any)["kind"] == "review" {
			reviews++
		}
	}
	if reviews != 2 {
		t.Fatalf("reviews = %d", reviews)
	}
	if l := items(g.do("GET", "/api/r/site/threads?kind=pr", admTok, nil, 200), "items"); len(l) != 1 || l[0]["review"] != "approved" || l[0]["replies"].(float64) != 2 {
		t.Fatalf("list: %v", l)
	}

	// squeezing the base project must not drop the fork's moments the pull request needs
	g.do("POST", "/api/r/site/squeeze", admTok, map[string]string{}, 200)
	if d := g.do("GET", "/api/r/site/threads/1/diff", admTok, nil, 200); len(d["files"].([]any)) != 2 {
		t.Fatalf("diff after squeeze: %v", d)
	}

	// merge in a straight line: bob's own moments land on main one by one, no joining moment
	merged := g.do("POST", "/api/r/site/threads/1/merge", admTok, map[string]string{"how": "rebase"}, 200)
	if merged["state"] != "merged" || merged["mergeHow"] != "rebase" || merged["mergedBy"] != "admin" {
		t.Fatalf("merged: %v", merged)
	}
	log := g.log("site", "main")
	if len(log) != 4 { // start, tweak b, and bob's two
		t.Fatalf("log has %d moments", len(log))
	}
	for _, it := range log {
		if len(it["parents"].([]any)) > 1 {
			t.Fatalf("a rebase merge must not create a join: %v", it)
		}
	}
	if log[0]["msg"] != "add c" || log[0]["author"] != "bob" {
		t.Fatalf("newest: %v", log[0])
	}
	if got := g.file("site", "main", "a.txt"); got != "ONE\ntwo\nthree\n" {
		t.Fatalf("a.txt = %q", got)
	}
	if got := g.file("site", "main", "b.txt"); got != "bee\n" {
		t.Fatalf("b.txt = %q", got)
	}
	g.do("POST", "/api/r/site/threads/1/merge", admTok, map[string]string{"how": "rebase"}, 400) // already merged
	if d := g.do("GET", "/api/r/site/threads/1/diff", admTok, nil, 200); len(d["files"].([]any)) != 2 {
		t.Fatalf("a merged request still shows what it changed: %v", d)
	}
}

func TestMergeStrategiesAndConflicts(t *testing.T) {
	g := newRig(t)
	g.do("POST", "/api/repos", admTok, map[string]string{"name": "p", "visibility": "org"}, 201)
	g.commit("p", admTok, "main", "start", map[string]string{"a.txt": "one\ntwo\nthree\n"})
	open := func(lane, title string) float64 {
		return g.do("POST", "/api/r/p/threads", admTok, map[string]any{"kind": "pr", "title": title, "headLane": lane}, 201)["n"].(float64)
	}

	// squash: three moments on the lane become one on main
	g.lane("p", admTok, "s", "main")
	for i, f := range []string{"s1.txt", "s2.txt", "s3.txt"} {
		g.commit("p", admTok, "s", "step "+string(rune('1'+i)), map[string]string{f: "x\n"})
	}
	n := open("s", "Squash me")
	_ = n
	g.do("POST", "/api/r/p/threads/1/merge", admTok, map[string]string{"how": "squash"}, 200)
	log := g.log("p", "main")
	if len(log) != 2 || len(log[0]["parents"].([]any)) != 1 || !strings.Contains(log[0]["msg"].(string), "Squash me") {
		t.Fatalf("squash log: %v", log)
	}
	if g.file("p", "main", "s3.txt") != "x\n" {
		t.Fatal("squashed files missing")
	}

	// join: keeps the lane's moments and adds a joining moment with two parents
	g.lane("p", admTok, "j", "main")
	g.commit("p", admTok, "j", "j1", map[string]string{"j.txt": "j\n"})
	g.commit("p", admTok, "main", "main moves", map[string]string{"m.txt": "m\n"})
	open("j", "Join me")
	g.do("POST", "/api/r/p/threads/2/merge", admTok, map[string]string{"how": "join"}, 200)
	if top := g.log("p", "main")[0]; len(top["parents"].([]any)) != 2 {
		t.Fatalf("join must have two parents: %v", top)
	}

	// conflict: both sides changed the same line. Nothing changes and the files are named.
	g.lane("p", admTok, "c", "main")
	g.commit("p", admTok, "c", "mine", map[string]string{"a.txt": "one\nTWO-from-lane\nthree\n"})
	g.commit("p", admTok, "main", "theirs", map[string]string{"a.txt": "one\nTWO-from-main\nthree\n"})
	open("c", "Conflicts")
	tipBefore := g.log("p", "main")[0]["id"]
	st := g.do("GET", "/api/r/p/threads/3", admTok, nil, 200)["status"].(map[string]any)
	if st["mergeable"] != false || len(st["conflicts"].([]any)) != 1 || st["rebaseNote"] == "" {
		t.Fatalf("conflict status: %v", st)
	}
	for _, how := range []string{"join", "squash", "rebase"} {
		out := g.do("POST", "/api/r/p/threads/3/merge", admTok, map[string]string{"how": how}, 409)
		if !strings.Contains(out["error"].(string), "a.txt") {
			t.Fatalf("%s: %v", how, out)
		}
	}
	if g.log("p", "main")[0]["id"] != tipBefore {
		t.Fatal("a refused merge moved the lane")
	}

	// closing and reopening, but a merged one stays merged
	g.do("PATCH", "/api/r/p/threads/3", admTok, map[string]string{"state": "closed"}, 200)
	g.do("POST", "/api/r/p/threads/3/merge", admTok, map[string]string{"how": "join"}, 400)
	g.do("PATCH", "/api/r/p/threads/3", admTok, map[string]string{"state": "open"}, 200)
	g.do("PATCH", "/api/r/p/threads/1", admTok, map[string]string{"state": "open"}, 400)

	// a pull request with nothing new in it is refused up front
	g.lane("p", admTok, "same", "main")
	g.do("POST", "/api/r/p/threads", admTok, map[string]any{"kind": "pr", "title": "empty", "headLane": "same"}, 400)
}

func TestIssueSummaryAndLabels(t *testing.T) {
	g := newRig(t)
	g.do("POST", "/api/repos", admTok, map[string]string{"name": "p", "visibility": "org"}, 201)
	g.commit("p", admTok, "main", "start", map[string]string{"a.txt": "a\n"})
	n := g.do("POST", "/api/r/p/threads", g.ann, map[string]any{"kind": "issue", "title": "Crash on save", "body": "long story", "labels": []string{"bug"}}, 201)["n"]
	if n.(float64) != 1 {
		t.Fatalf("n = %v", n)
	}
	// a reader can open an issue but can't label it
	if th := g.do("GET", "/api/r/p/threads/1", admTok, nil, 200)["thread"].(map[string]any); len(th["labels"].([]any)) != 0 {
		t.Fatalf("labels: %v", th["labels"])
	}
	for i := 0; i < 5; i++ {
		g.do("POST", "/api/r/p/threads/1/comment", g.bob, map[string]string{"body": "me too"}, 200)
	}
	// the summary is its own editable block, separate from the conversation
	g.do("PATCH", "/api/r/p/threads/1", g.ann, map[string]string{"summary": "Root cause: lock not released. Fix in review."}, 200)
	g.do("PATCH", "/api/r/p/threads/1", g.bob, map[string]string{"summary": "hijack"}, 403)
	g.do("PATCH", "/api/r/p/threads/1", admTok, map[string][]string{"labels": {"bug", "P1", "bug"}}, 200)
	out := g.do("GET", "/api/r/p/threads/1", admTok, nil, 200)
	th := out["thread"].(map[string]any)
	if th["summary"] != "Root cause: lock not released. Fix in review." || th["summaryBy"] != "ann" || len(th["events"].([]any)) != 5 || len(th["labels"].([]any)) != 2 {
		t.Fatalf("thread: %v", th)
	}
	if out["status"] != nil {
		t.Fatal("issues have no merge status")
	}
	if l := items(g.do("GET", "/api/r/p/threads?kind=issue", admTok, nil, 200), "items"); len(l) != 1 || !strings.HasPrefix(l[0]["summary"].(string), "Root cause") || l[0]["replies"].(float64) != 5 {
		t.Fatalf("list: %v", l)
	}
	g.do("PATCH", "/api/r/p/threads/1", g.ann, map[string]string{"state": "closed"}, 200)
	if l := items(g.do("GET", "/api/r/p/threads?kind=issue", admTok, nil, 200), "items"); len(l) != 0 {
		t.Fatalf("closed issue listed as open: %v", l)
	}
	g.do("POST", "/api/r/p/threads/1/review", admTok, map[string]string{"body": "x"}, 400) // issues aren't reviewed
	g.do("GET", "/api/r/p/threads/99", admTok, nil, 404)
	// the cross-project list shows what is open for the person
	g.do("PATCH", "/api/r/p/threads/1", g.ann, map[string]string{"state": "open"}, 200)
	if w := g.do("GET", "/api/work", g.ann, nil, 200); len(items(w, "mine")) != 1 {
		t.Fatalf("work: %v", w)
	}
}

func TestContainsAndCompareBehind(t *testing.T) {
	g := newRig(t)
	g.do("POST", "/api/repos", admTok, map[string]string{"name": "p", "visibility": "org"}, 201)
	g.commit("p", admTok, "main", "start", map[string]string{"a.txt": "a\n"})
	first := g.log("p", "main")[0]["id"].(string)
	g.lane("p", admTok, "dev", "main")
	g.commit("p", admTok, "dev", "dev work", map[string]string{"d.txt": "d\n"})
	g.commit("p", admTok, "main", "main work", map[string]string{"m.txt": "m\n"})
	out := g.do("GET", "/api/r/p/contains?id="+first, admTok, nil, 200)
	if len(out["lanes"].([]any)) != 2 {
		t.Fatalf("contains: %v", out)
	}
	devTip := g.log("p", "dev")[0]["id"].(string)
	out = g.do("GET", "/api/r/p/contains?id="+devTip, admTok, nil, 200)
	if l := out["lanes"].([]any); len(l) != 1 || l[0] != "dev" {
		t.Fatalf("contains dev: %v", out)
	}
	cmp := g.do("GET", "/api/r/p/compare?a=main&b=dev", admTok, nil, 200)
	if cmp["behind"].(float64) != 1 || len(cmp["moments"].([]any)) != 1 {
		t.Fatalf("compare: %v", cmp)
	}
}

func TestFileETag(t *testing.T) {
	g := newRig(t)
	g.do("POST", "/api/repos", admTok, map[string]string{"name": "p", "visibility": "org"}, 201)
	g.commit("p", admTok, "main", "logo", map[string]string{"logo.svg": "<svg/>"})
	get := func(inm string) (*http.Response, string) {
		req, _ := http.NewRequest("GET", g.url+"/api/r/p/file?path=logo.svg", nil)
		req.Header.Set("Authorization", "Bearer "+admTok)
		if inm != "" {
			req.Header.Set("If-None-Match", inm)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		return resp, resp.Header.Get("ETag")
	}
	r1, tag := get("")
	if r1.StatusCode != 200 || tag == "" || !strings.Contains(r1.Header.Get("Cache-Control"), "no-cache") {
		t.Fatalf("first: %d %q %q", r1.StatusCode, tag, r1.Header.Get("Cache-Control"))
	}
	if r2, _ := get(tag); r2.StatusCode != 304 {
		t.Fatalf("unchanged file = %d", r2.StatusCode)
	}
	g.commit("p", admTok, "main", "new logo", map[string]string{"logo.svg": "<svg>new</svg>"})
	r3, tag2 := get(tag)
	if r3.StatusCode != 200 || tag2 == tag {
		t.Fatalf("replaced file under the same name must not be served from the old tag: %d %q %q", r3.StatusCode, tag, tag2)
	}
}

func TestProfileAndActivity(t *testing.T) {
	g := newRig(t)
	g.do("POST", "/api/repos", admTok, map[string]string{"name": "p", "visibility": "org"}, 201)
	m := g.do("GET", "/api/r/p/meta", admTok, nil, 200)
	m["collaborators"] = map[string]string{"bob": "write", "admin": "admin"}
	g.do("PUT", "/api/r/p/meta", admTok, m, 200)
	g.commit("p", g.bob, "main", "one", map[string]string{"a.go": "package a\n"})
	g.commit("p", g.bob, "main", "two", map[string]string{"b.go": "package b\n"})
	g.commit("p", admTok, "main", "three", map[string]string{"c.md": "# c\n"})

	// profile: your own, validated; other people's are theirs
	g.do("PUT", "/api/users/bob/profile", g.bob, map[string]any{"display": "Bob B", "bio": "builds things", "location": "Pune", "website": "bob.dev"}, 400)
	g.do("PUT", "/api/users/bob/profile", g.bob, map[string]any{"theme": "hotdog"}, 400)
	g.do("PUT", "/api/users/bob/profile", g.bob, map[string]any{"surface": "chrome"}, 400)
	got := g.do("PUT", "/api/users/bob/profile", g.bob, map[string]any{"display": "Bob B", "bio": "builds things", "location": "Pune", "website": "https://bob.dev",
		"stack": []string{"Go", " Rust ", ""}, "setup": []map[string]string{{"label": "Editor", "value": "Neovim"}, {"label": "", "value": "dropped"}}}, 200)
	if len(got["stack"].([]any)) != 2 || len(got["setup"].([]any)) != 1 {
		t.Fatalf("profile cleaned wrong: %v", got)
	}
	g.do("PUT", "/api/users/bob/profile", g.ann, map[string]any{"bio": "x"}, 403)
	g.do("PUT", "/api/users/bob/profile", admTok, map[string]any{"bio": "set by the owner"}, 200)
	g.do("PUT", "/api/users/bob/profile", g.bob, map[string]any{"display": "Bob B", "location": "Pune", "stack": []string{"Go"}, "theme": "nord", "surface": "soft"}, 200)
	// the site wears its owner's look for everyone; nobody else's choice changes it
	if me := g.do("GET", "/api/me", g.ann, nil, 200); me["org"].(map[string]any)["look"] != nil {
		t.Fatalf("look before the owner chose one: %v", me["org"])
	}
	g.do("PUT", "/api/users/admin/profile", admTok, map[string]any{"theme": "dracula", "surface": "glass"}, 200)
	if look, _ := g.do("GET", "/api/me", g.ann, nil, 200)["org"].(map[string]any)["look"].(map[string]any); look["theme"] != "dracula" || look["surface"] != "glass" {
		t.Fatalf("site look = %v", look)
	}
	g.do("GET", "/api/users/nobody", admTok, nil, 404)
	if c, _ := call(t, "GET", g.url+"/api/users/bob", "", nil); c != 401 {
		t.Fatalf("anonymous profile = %d", c)
	}
	pr := g.do("GET", "/api/users/bob", g.ann, nil, 200)
	if pr["profile"].(map[string]any)["location"] != "Pune" || pr["profile"].(map[string]any)["theme"] != "nord" || pr["profile"].(map[string]any)["surface"] != "soft" || pr["canEdit"] != false {
		t.Fatalf("profile: %v", pr)
	}

	// activity counts bob's two moments today (in the viewer's own timezone), once each
	a := g.do("GET", "/api/users/bob/activity?tz=-330", g.ann, nil, 200)
	today := time.Now().In(time.FixedZone("x", 330*60)).Format("2006-01-02")
	if a["today"] != today || a["total"].(float64) != 2 || a["days"].(map[string]any)[today].(float64) != 2 || a["current"].(float64) != 1 || a["activeDays"].(float64) != 1 {
		t.Fatalf("activity: %v", a)
	}
	repos := items(a, "repos")
	if len(repos) != 1 || repos[0]["name"] != "p" || repos[0]["share"].(float64) != 66 {
		t.Fatalf("repos: %v", repos)
	}
	hours := 0
	for _, row := range a["hours"].([]any) {
		for _, n := range row.([]any) {
			hours += int(n.(float64))
		}
	}
	if hours != 2 || len(a["months"].([]any)) != 12 || len(items(a, "recent")) != 2 {
		t.Fatalf("rhythm: %v", a)
	}
	if langs := items(a, "langs"); len(langs) != 1 || langs[0]["name"] != "Go" {
		t.Fatalf("langs: %v", langs)
	}
	// an alias makes someone else's moments count as bob's
	g.do("PUT", "/api/users/bob/profile", g.bob, map[string]any{"aliases": []string{"Admin"}}, 200)
	if a := g.do("GET", "/api/users/bob/activity", g.ann, nil, 200); a["total"].(float64) != 3 {
		t.Fatalf("alias not counted: %v", a["total"])
	}
	// a viewer only counts what they may read
	g.do("PUT", "/api/r/p/meta", admTok, func() map[string]any { m["visibility"] = "private"; return m }(), 200)
	if a := g.do("GET", "/api/users/bob/activity", g.ann, nil, 200); a["total"].(float64) != 0 {
		t.Fatalf("private project leaked into someone else's graph: %v", a["total"])
	}
}
