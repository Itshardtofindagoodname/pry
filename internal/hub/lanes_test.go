package hub

import "testing"

func lanesByName(out map[string]any) map[string]map[string]any {
	m := map[string]map[string]any{}
	for _, l := range items(out, "lanes") {
		m[l["name"].(string)] = l
	}
	return m
}

func results(out map[string]any) map[string]map[string]any {
	m := map[string]map[string]any{}
	for _, r := range items(out, "results") {
		m[r["lane"].(string)] = r
	}
	return m
}

func TestLanesListMergeAndDelete(t *testing.T) {
	g := newRig(t)
	g.do("POST", "/api/repos", admTok, map[string]string{"name": "p", "visibility": "org"}, 201)
	meta := g.do("GET", "/api/r/p/meta", admTok, nil, 200)
	meta["collaborators"] = map[string]string{"bob": "write", "admin": "admin"}
	g.do("PUT", "/api/r/p/meta", admTok, meta, 200)
	g.commit("p", admTok, "main", "start", map[string]string{"a.txt": "one\ntwo\nthree\n"})
	for _, l := range []string{"l1", "l2", "l3", "l4", "l5"} {
		g.lane("p", admTok, l, "main")
	}
	g.commit("p", admTok, "l1", "add f1", map[string]string{"f1.txt": "1\n"})
	g.commit("p", admTok, "l2", "add f2", map[string]string{"f2.txt": "2\n"})
	g.commit("p", admTok, "l3", "lane edit", map[string]string{"a.txt": "one\nTWO-lane\nthree\n"})
	g.commit("p", admTok, "l5", "add f5", map[string]string{"f5.txt": "5\n"})
	g.commit("p", admTok, "main", "main edit", map[string]string{"a.txt": "one\nTWO-main\nthree\n"})
	g.do("POST", "/api/r/p/threads", admTok, map[string]any{"kind": "pr", "title": "f1", "headLane": "l1"}, 201)

	// the list says how far each lane is from main, and who may delete what
	asBob := lanesByName(g.do("GET", "/api/r/p/lanes", g.bob, nil, 200))
	if !asBob["main"]["default"].(bool) || asBob["l1"]["ahead"].(float64) != 1 || asBob["l1"]["behind"].(float64) != 1 || asBob["l1"]["pr"].(float64) != 1 {
		t.Fatalf("lane info: %v", asBob["l1"])
	}
	if !asBob["l4"]["merged"].(bool) || asBob["l1"]["merged"].(bool) || asBob["main"]["canDelete"].(bool) {
		t.Fatalf("merged flags: l4=%v l1=%v main=%v", asBob["l4"], asBob["l1"], asBob["main"])
	}
	if !asBob["l4"]["canDelete"].(bool) || asBob["l1"]["canDelete"].(bool) {
		t.Fatal("a writer may delete only merged lanes")
	}
	if a := lanesByName(g.do("GET", "/api/r/p/lanes", admTok, nil, 200)); !a["l1"]["canDelete"].(bool) || a["main"]["canDelete"].(bool) {
		t.Fatal("an admin may delete any lane but the default")
	}
	if c, _ := call(t, "GET", g.url+"/api/r/p/lanes", "", nil); c != 404 && c != 401 {
		t.Fatalf("a private project's lane list must not answer strangers: %d", c)
	}

	// one lane, one click: a writer can drop a merged lane but not an unmerged one
	g.do("POST", "/api/r/p/refs/edit", g.bob, map[string]string{"op": "lane.delete", "name": "l1"}, 403)
	g.do("POST", "/api/r/p/refs/edit", g.bob, map[string]string{"op": "lane.delete", "name": "l4"}, 200)
	g.do("POST", "/api/r/p/refs/edit", g.bob, map[string]string{"op": "lane.default", "name": "l1"}, 403)

	// merge three at once and delete the ones that went in; the clashing lane is reported and left alone
	out := g.do("POST", "/api/r/p/lanes", g.bob, map[string]any{"op": "merge", "lanes": []string{"l1", "l2", "l3", "gone"}, "how": "join", "deleteAfter": true}, 200)
	r := results(out)
	if r["l1"]["status"] != "merged" || r["l1"]["deleted"] != true || r["l2"]["status"] != "merged" || r["l2"]["deleted"] != true {
		t.Fatalf("merge results: %v", r)
	}
	if r["l3"]["status"] != "conflict" || r["l3"]["deleted"] == true || len(r["l3"]["files"].([]any)) != 1 || r["gone"]["status"] != "missing" {
		t.Fatalf("conflict results: %v", r)
	}
	now := lanesByName(g.do("GET", "/api/r/p/lanes", admTok, nil, 200))
	if _, ok := now["l1"]; ok {
		t.Fatal("l1 should be deleted")
	}
	if _, ok := now["l3"]; !ok {
		t.Fatal("a lane that did not merge must stay")
	}
	if g.file("p", "main", "f1.txt") != "1\n" || g.file("p", "main", "f2.txt") != "2\n" || g.file("p", "main", "a.txt") != "one\nTWO-main\nthree\n" {
		t.Fatal("merged files are wrong")
	}
	if th := g.do("GET", "/api/r/p/threads/1", admTok, nil, 200)["thread"].(map[string]any); th["state"] != "merged" {
		t.Fatalf("the pull request for a merged lane should close as merged: %v", th["state"])
	}

	// squash plus delete is allowed for a writer; a plain delete of the unmerged, clashing lane is not
	out = g.do("POST", "/api/r/p/lanes", g.bob, map[string]any{"op": "merge", "lanes": []string{"l5"}, "how": "squash", "deleteAfter": true}, 200)
	if r := results(out)["l5"]; r["status"] != "merged" || r["deleted"] != true {
		t.Fatalf("squash and delete: %v", r)
	}
	out = g.do("POST", "/api/r/p/lanes", g.bob, map[string]any{"op": "delete", "lanes": []string{"l3", "main"}}, 200)
	if r := results(out); r["l3"]["status"] != "denied" || r["main"]["status"] != "kept" {
		t.Fatalf("a writer's delete: %v", r)
	}
	out = g.do("POST", "/api/r/p/lanes", admTok, map[string]any{"op": "delete", "lanes": []string{"l3", "main"}}, 200)
	if r := results(out); r["l3"]["status"] != "deleted" || r["main"]["status"] != "kept" {
		t.Fatalf("an admin's delete: %v", r)
	}
	g.do("POST", "/api/r/p/lanes", admTok, map[string]any{"op": "nonsense", "lanes": []string{"x"}}, 400)
	g.do("POST", "/api/r/p/lanes", admTok, map[string]any{"op": "merge", "lanes": []string{}}, 400)
	g.do("POST", "/api/r/p/lanes", admTok, map[string]any{"op": "merge", "lanes": []string{"x"}, "into": "nowhere"}, 404)
}
