package hub

import (
	"sort"
	"strings"
	"testing"
)

func TestResolveConflictsInBrowser(t *testing.T) {
	g := newRig(t)
	g.do("POST", "/api/repos", admTok, map[string]string{"name": "p", "visibility": "org"}, 201)
	g.commit("p", admTok, "main", "start", map[string]string{"a.txt": "one\ntwo\nthree\n", "gone.txt": "keep me\n", "pic.bin": "x"})
	g.lane("p", admTok, "c", "main")
	g.commit("p", admTok, "c", "lane edits", map[string]string{"a.txt": "one\nTWO-lane\nthree\n", "gone.txt": "lane edit\n"})
	g.do("POST", "/api/r/p/commit", admTok, map[string]any{"lane": "main", "message": "main edits", "changes": []map[string]string{
		{"path": "a.txt", "content": "one\nTWO-main\nthree\n"}, {"path": "gone.txt", "op": "delete"}}}, 200)
	g.do("POST", "/api/r/p/threads", admTok, map[string]any{"kind": "pr", "title": "Clash", "headLane": "c"}, 201)

	cf := g.do("GET", "/api/r/p/threads/1/conflicts", admTok, nil, 200)
	files := items(cf, "files")
	if len(files) != 2 || files[0]["path"] != "a.txt" || files[0]["kind"] != "text" || files[1]["path"] != "gone.txt" || files[1]["kind"] != "ours-deleted" {
		t.Fatalf("conflicts: %v", files)
	}
	merged := files[0]["merged"].(string)
	if !strings.Contains(merged, "<<<<<<< main\n") || !strings.Contains(merged, "TWO-lane") || !strings.Contains(merged, "TWO-main") || files[0]["theirs"] != "one\nTWO-lane\nthree\n" {
		t.Fatalf("merged text: %q", merged)
	}
	tip, head := cf["tip"].(string), cf["head"].(string)
	body := func(fix map[string]any) map[string]any {
		return map[string]any{"how": "join", "tip": tip, "head": head, "files": fix}
	}
	text := func(s string) map[string]any { return map[string]any{"content": s} }
	mainTip := g.log("p", "main")[0]["id"]

	// every refusal leaves the lane where it was
	refuse := map[string]map[string]any{
		"unanswered file": body(map[string]any{"a.txt": text("one\nboth\nthree\n")}),
		"left a marker":   body(map[string]any{"a.txt": text(merged), "gone.txt": map[string]any{"take": "theirs"}}),
		"not a conflict":  body(map[string]any{"a.txt": text("x\n"), "gone.txt": map[string]any{"take": "theirs"}, "zzz.txt": text("y")}),
		"bad answer":      body(map[string]any{"a.txt": text("x\n"), "gone.txt": map[string]any{"take": "sideways"}}),
		"stale tip":       {"how": "join", "tip": "0000", "head": head, "files": map[string]any{}},
		"rebase":          {"how": "rebase", "tip": tip, "head": head, "files": map[string]any{}},
	}
	for name, b := range refuse {
		want := 409
		if name == "rebase" {
			want = 400
		}
		g.do("POST", "/api/r/p/threads/1/resolve", admTok, b, want)
		if g.log("p", "main")[0]["id"] != mainTip {
			t.Fatalf("%s: a refused resolve moved the lane", name)
		}
	}
	// a reader may not resolve
	g.do("POST", "/api/r/p/threads/1/resolve", g.bob, body(map[string]any{}), 403)

	// the real answer: a hand-edited text file, and the lane's edit kept over the deletion
	out := g.do("POST", "/api/r/p/threads/1/resolve", admTok, body(map[string]any{"a.txt": text("one\nTWO-both\nthree\n"), "gone.txt": map[string]any{"take": "theirs"}}), 200)
	if out["state"] != "merged" || out["mergeHow"] != "join" {
		t.Fatalf("thread after resolve: %v", out)
	}
	if top := g.log("p", "main")[0]; len(top["parents"].([]any)) != 2 {
		t.Fatalf("a resolved join keeps both parents: %v", top)
	}
	if g.file("p", "main", "a.txt") != "one\nTWO-both\nthree\n" || g.file("p", "main", "gone.txt") != "lane edit\n" || g.file("p", "main", "pic.bin") != "x" {
		t.Fatal("resolved files are wrong")
	}
	g.do("POST", "/api/r/p/threads/1/resolve", admTok, body(map[string]any{}), 400) // already merged

	// squash with the deletion honoured
	g.lane("p", admTok, "d", "main")
	g.commit("p", admTok, "d", "lane edits again", map[string]string{"a.txt": "one\nlane-2\nthree\n"})
	g.commit("p", admTok, "main", "main edits again", map[string]string{"a.txt": "one\nmain-2\nthree\n"})
	g.do("POST", "/api/r/p/threads", admTok, map[string]any{"kind": "pr", "title": "Again", "headLane": "d"}, 201)
	cf = g.do("GET", "/api/r/p/threads/2/conflicts", admTok, nil, 200)
	g.do("POST", "/api/r/p/threads/2/resolve", admTok, map[string]any{"how": "squash", "tip": cf["tip"], "head": cf["head"], "files": map[string]any{"a.txt": map[string]any{"take": "none"}}}, 200)
	if top := g.log("p", "main")[0]; len(top["parents"].([]any)) != 1 || !strings.Contains(top["msg"].(string), "Again") {
		t.Fatalf("squash after resolve: %v", top)
	}
	g.do("GET", "/api/r/p/file?ref=main&path=a.txt", admTok, nil, 404) // take:none deleted it
}

func TestSaveCatchesStaleEdits(t *testing.T) {
	g := newRig(t)
	g.do("POST", "/api/repos", admTok, map[string]string{"name": "p", "visibility": "org"}, 201)
	g.commit("p", admTok, "main", "start", map[string]string{"a.txt": "1\n2\n3\n4\n5\n", "b.txt": "b\n", "c.txt": "c\n"})
	base := g.log("p", "main")[0]["id"].(string)
	g.commit("p", admTok, "main", "someone else", map[string]string{"a.txt": "1\n2\n3\n4\nfive\n", "c.txt": "c changed\n"})
	tip := g.log("p", "main")[0]["id"]
	save := func(base string, files map[string]string) (int, map[string]any) {
		var ch []map[string]string
		for p, c := range files {
			ch = append(ch, map[string]string{"path": p, "content": c, "base": base})
		}
		sort.Slice(ch, func(i, j int) bool { return ch[i]["path"] < ch[j]["path"] }) // map order is random; the answer lists files in request order
		return call(t, "POST", g.url+"/api/r/p/commit", admTok, map[string]any{"lane": "main", "message": "m", "changes": ch})
	}

	// a file the lane left alone saves fine; a file it changed is refused, with the merge worked out
	if c, out := save(base, map[string]string{"d.txt": "new file\n"}); c != 200 {
		t.Fatalf("untouched file: %d %v", c, out)
	}
	tip = g.log("p", "main")[0]["id"]
	c, out := save(base, map[string]string{"a.txt": "one\n2\n3\n4\n5\n", "c.txt": "c mine\n", "b.txt": "b3\n"})
	if c != 409 || g.log("p", "main")[0]["id"] != tip {
		t.Fatalf("stale save must be refused and change nothing: %d %v", c, out)
	}
	st := items(out, "stale")
	if len(st) != 2 || st[0]["path"] != "a.txt" || st[0]["conflicts"].(float64) != 0 || st[0]["merged"] != "one\n2\n3\n4\nfive\n" {
		t.Fatalf("a clean fold-in expected: %v", st)
	}
	if st[1]["path"] != "c.txt" || st[1]["conflicts"].(float64) != 1 || !strings.Contains(st[1]["merged"].(string), "<<<<<<< the lane's version") || st[1]["ours"] != "c changed\n" {
		t.Fatalf("a clash expected: %v", st[1])
	}
	if out["tip"] != tip {
		t.Fatalf("the refusal must name the newest moment: %v", out["tip"])
	}
	// the same edit the lane already has is not stale, and starting from the newest moment never is
	if c, out := save(base, map[string]string{"c.txt": "c changed\n"}); c != 200 {
		t.Fatalf("identical text: %d %v", c, out)
	}
	newest := g.log("p", "main")[0]["id"].(string)
	if c, out := save(newest, map[string]string{"a.txt": "one\n2\n3\n4\nfive\n"}); c != 200 {
		t.Fatalf("from the newest: %d %v", c, out)
	}
	// without a starting point (uploads, rename, delete) nothing changes: the old behaviour stays
	if c, _ := save("", map[string]string{"a.txt": "plain\n"}); c != 200 {
		t.Fatalf("no base: %d", c)
	}
	if c, _ := save("nonsense", map[string]string{"a.txt": "x\n"}); c != 409 {
		t.Fatalf("unknown base: %d", c)
	}
}

func TestTextDiffForUnsavedChanges(t *testing.T) {
	g := newRig(t)
	g.do("POST", "/api/repos", admTok, map[string]string{"name": "p", "visibility": "org"}, 201)
	out := g.do("POST", "/api/r/p/diff", admTok, map[string]any{"files": []map[string]any{
		{"path": "a.txt", "old": "a\nb\nc\n", "new": "a\nB\nc\n"}, {"path": "n.txt", "old": "", "new": "x\n", "added": true}}}, 200)
	fs := items(out, "files")
	if len(fs) != 2 || fs[0]["add"].(float64) != 1 || fs[0]["del"].(float64) != 1 || fs[1]["kind"] != "added" || fs[1]["add"].(float64) != 1 {
		t.Fatalf("diff: %v", fs)
	}
	if c, _ := call(t, "POST", g.url+"/api/r/p/diff", "", map[string]any{"files": []any{}}); c != 404 && c != 401 {
		t.Fatalf("a private project's diff endpoint must not answer strangers: %d", c)
	}
}
