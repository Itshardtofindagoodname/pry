package hub

import (
	"net/http/httptest"
	"os"
	"testing"
)

func orgWithUsers(t *testing.T, names ...string) (*httptest.Server, map[string]string) {
	t.Helper()
	os.Setenv("PRY_ADMIN_TOKEN", "admin-token-0123456789")
	t.Cleanup(func() { os.Unsetenv("PRY_ADMIN_TOKEN") })
	s, err := New(ModeOrg, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(s.Handler())
	t.Cleanup(ts.Close)
	tok := map[string]string{"admin": "admin-token-0123456789"}
	for _, n := range names {
		c, out := call(t, "POST", ts.URL+"/api/users", tok["admin"], map[string]string{"name": n})
		if c != 201 {
			t.Fatalf("add %s: %d", n, c)
		}
		tok[n] = out["token"].(string)
	}
	return ts, tok
}

func status(t *testing.T, method, url, token string, body any) int {
	t.Helper()
	c, _ := call(t, method, url, token, body)
	return c
}

func childNames(t *testing.T, ts *httptest.Server, token, path string) []string {
	t.Helper()
	c, out := call(t, "GET", ts.URL+"/api/node/"+path, token, nil)
	if c != 200 {
		t.Fatalf("node %s: %d %v", path, c, out)
	}
	var names []string
	for _, x := range out["children"].([]any) {
		names = append(names, x.(map[string]any)["name"].(string))
	}
	return names
}

func has(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

// The owner's example: a folder with an experienced and a junior worker, one project hidden from the junior.
func TestFoldersPrivateProjectInsideSharedFolder(t *testing.T) {
	ts, tok := orgWithUsers(t, "ann", "bob", "carol", "dave")
	u := ts.URL
	if c := status(t, "POST", u+"/api/folders", tok["ann"], map[string]string{"name": "team"}); c != 201 {
		t.Fatalf("create folder %d", c)
	}
	status(t, "PUT", u+"/api/node/team/people", tok["ann"], map[string]any{"user": "bob", "role": "write"})
	status(t, "PUT", u+"/api/node/team/people", tok["ann"], map[string]any{"user": "carol", "role": "read"})
	for _, n := range []string{"app", "secret"} {
		if c := status(t, "POST", u+"/api/repos", tok["ann"], map[string]string{"parent": "team", "name": n}); c != 201 {
			t.Fatalf("create %s: %d", n, c)
		}
	}
	// both inherit the folder's people
	for _, who := range []string{"bob", "carol"} {
		if c := status(t, "GET", u+"/api/r/secret/refs", tok[who], nil); c != 200 {
			t.Fatalf("%s should see an inheriting project, got %d", who, c)
		}
	}
	// hide secret: only listed people, inside the folder or not
	if c := status(t, "PUT", u+"/api/node/secret/visibility", tok["ann"], map[string]string{"visibility": "private"}); c != 200 {
		t.Fatalf("make private %d", c)
	}
	status(t, "PUT", u+"/api/node/secret/people", tok["ann"], map[string]any{"user": "bob", "role": "write"})
	status(t, "PUT", u+"/api/node/secret/people", tok["ann"], map[string]any{"user": "dave", "role": "read"}) // not in the folder
	for who, want := range map[string]int{"ann": 200, "bob": 200, "dave": 200, "carol": 404} {
		if c := status(t, "GET", u+"/api/r/secret/refs", tok[who], nil); c != want {
			t.Errorf("%s on secret = %d, want %d", who, c, want)
		}
	}
	if !has(childNames(t, ts, tok["carol"], "team"), "app") || has(childNames(t, ts, tok["carol"], "team"), "secret") {
		t.Errorf("carol's listing: %v", childNames(t, ts, tok["carol"], "team"))
	}
	if !has(childNames(t, ts, tok["bob"], "team"), "secret") {
		t.Error("bob should see secret in the listing")
	}
	// dave is outside the folder: he can't open it, only the project he was given
	if c := status(t, "GET", u+"/api/node/team", tok["dave"], nil); c != 404 {
		t.Errorf("dave on team = %d", c)
	}
	// a reader can't change who has access; a writer can't either
	if c := status(t, "PUT", u+"/api/node/secret/people", tok["carol"], map[string]any{"user": "carol", "role": "admin"}); c != 404 {
		t.Errorf("carol granting herself access = %d (it should not even exist for her)", c)
	}
	if c := status(t, "PUT", u+"/api/node/team/people", tok["bob"], map[string]any{"user": "dave", "role": "read"}); c != 403 {
		t.Errorf("a writer changing people = %d", c)
	}
	// hidden and missing look the same
	_, a := call(t, "GET", u+"/api/node/secret", tok["carol"], nil)
	_, b := call(t, "GET", u+"/api/node/does-not-exist", tok["carol"], nil)
	if a["error"] != b["error"] {
		t.Errorf("hidden %v vs missing %v", a, b)
	}
	if c := status(t, "GET", u+"/api/node/team", "", nil); c != 401 {
		t.Errorf("anonymous on a private folder = %d", c)
	}
}

func TestFoldersNestingPublicAndRules(t *testing.T) {
	ts, tok := orgWithUsers(t, "ann", "bob")
	u := ts.URL
	status(t, "POST", u+"/api/folders", tok["ann"], map[string]string{"name": "team"})
	if c := status(t, "POST", u+"/api/folders", tok["ann"], map[string]string{"parent": "team", "name": "inner"}); c != 201 {
		t.Fatalf("nested %d", c)
	}
	status(t, "PUT", u+"/api/node/team/people", tok["ann"], map[string]any{"user": "bob", "role": "read"})
	status(t, "POST", u+"/api/repos", tok["ann"], map[string]string{"parent": "team/inner", "name": "deep"})
	if c := status(t, "GET", u+"/api/r/deep/refs", tok["bob"], nil); c != 200 {
		t.Errorf("a person in the top folder sees nested projects: %d", c)
	}
	// nothing public inside a private folder
	if c := status(t, "PUT", u+"/api/node/team/inner/visibility", tok["ann"], map[string]string{"visibility": "public"}); c != 400 {
		t.Errorf("public folder inside a private one = %d", c)
	}
	if c := status(t, "PUT", u+"/api/node/deep/visibility", tok["ann"], map[string]string{"visibility": "public"}); c != 400 {
		t.Errorf("public project inside a private folder = %d", c)
	}
	// a project can't be pushed into someone else's folder, and settings saves can't change the folder
	if c := status(t, "POST", u+"/api/repos", tok["bob"], map[string]string{"parent": "team", "name": "bobs"}); c != 403 {
		t.Errorf("reader creating in a folder = %d", c)
	}
	status(t, "POST", u+"/api/repos", tok["bob"], map[string]string{"name": "mine"})
	if c := status(t, "POST", u+"/api/node/mine/move", tok["bob"], map[string]string{"to": "team"}); c != 403 {
		t.Errorf("moving into a folder without write = %d", c)
	}
	_, meta := call(t, "GET", u+"/api/r/deep/meta", tok["ann"], nil)
	meta["folder"] = ""
	call(t, "PUT", u+"/api/r/deep/meta", tok["ann"], meta)
	if c := status(t, "GET", u+"/api/r/deep/refs", tok["bob"], nil); c != 200 {
		t.Errorf("a settings save moved the project out of its folder: %d", c)
	}
	// deleting a folder keeps its projects (see TestDeleteFolderKeepsProjectsAndClosesThem for the details)
	if c := status(t, "DELETE", u+"/api/node/team/inner", tok["ann"], nil); c != 200 {
		t.Errorf("delete folder = %d", c)
	}
	if c := status(t, "GET", u+"/api/r/deep/refs", tok["ann"], nil); c != 200 {
		t.Errorf("the project was lost with its folder: %d", c)
	}
	// a public folder is readable without an account
	status(t, "POST", u+"/api/folders", tok["ann"], map[string]any{"name": "open", "visibility": "public"})
	status(t, "POST", u+"/api/repos", tok["ann"], map[string]string{"parent": "open", "name": "site"})
	if c := status(t, "GET", u+"/api/r/site/refs", "", nil); c != 200 {
		t.Errorf("anonymous on a public project = %d", c)
	}
	status(t, "POST", u+"/api/repos", tok["ann"], map[string]string{"parent": "open", "name": "draft", "visibility": "private"})
	if c := status(t, "GET", u+"/api/r/draft/refs", "", nil); c == 200 {
		t.Error("a private project inside a public folder must stay private")
	}
	// top-level folder and project names don't collide
	if c := status(t, "POST", u+"/api/folders", tok["ann"], map[string]string{"name": "mine"}); c != 409 {
		t.Errorf("folder with a project's name = %d", c)
	}
}

func TestFoldersOnTheLocalServer(t *testing.T) {
	s, err := New(ModeLocal, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()
	u := ts.URL
	if c := status(t, "POST", u+"/api/folders", "", map[string]string{"name": "work"}); c != 201 {
		t.Fatalf("local folder %d", c)
	}
	status(t, "POST", u+"/api/folders", "", map[string]string{"parent": "work", "name": "clients"})
	if c := status(t, "POST", u+"/api/repos", "", map[string]string{"parent": "work/clients", "name": "acme"}); c != 201 {
		t.Fatalf("local project in a folder %d", c)
	}
	status(t, "POST", u+"/api/repos", "", map[string]string{"name": "loose"})
	if got := childNames(t, ts, "", "work/clients"); len(got) != 1 || got[0] != "acme" {
		t.Errorf("children %v", got)
	}
	c, roots := call(t, "GET", u+"/api/roots", "", nil)
	if c != 200 || len(roots["items"].([]any)) != 1 { // only the folder "work": the loose project is not a folder
		t.Errorf("roots %d %v", c, roots)
	}
	if c := status(t, "POST", u+"/api/node/loose/move", "", map[string]string{"to": "work"}); c != 200 {
		t.Errorf("move %d", c)
	}
	if got := childNames(t, ts, "", "work"); !has(got, "loose") {
		t.Errorf("moved project missing: %v", got)
	}
	if c := status(t, "PUT", u+"/api/node/work/people", "", map[string]any{"user": "x", "role": "read"}); c != 400 {
		t.Errorf("people on the local server = %d", c)
	}
	if c := status(t, "DELETE", u+"/api/node/work/clients", "", nil); c != 200 {
		t.Errorf("delete folder %d", c)
	}
	if got := childNames(t, ts, "", "work"); has(got, "clients") || !has(got, "loose") {
		t.Errorf("after deleting clients: %v", got)
	}
	if c := status(t, "GET", u+"/api/r/acme/refs", "", nil); c != 200 {
		t.Errorf("acme was lost: %d", c)
	}
	// still there after a restart
	s2, err := New(ModeLocal, s.Data)
	if err != nil {
		t.Fatal(err)
	}
	ts2 := httptest.NewServer(s2.Handler())
	defer ts2.Close()
	if got := childNames(t, ts2, "", "work"); !has(got, "loose") {
		t.Errorf("folders did not survive a restart: %v", got)
	}
}

// Deleting a folder must not delete or open up what is inside it.
func TestDeleteFolderKeepsProjectsAndClosesThem(t *testing.T) {
	ts, tok := orgWithUsers(t, "ann", "bob")
	u := ts.URL
	status(t, "POST", u+"/api/folders", tok["ann"], map[string]string{"name": "team"})
	status(t, "POST", u+"/api/folders", tok["ann"], map[string]string{"parent": "team", "name": "inner"})
	status(t, "PUT", u+"/api/node/team/people", tok["ann"], map[string]any{"user": "bob", "role": "write"})
	status(t, "POST", u+"/api/repos", tok["ann"], map[string]string{"parent": "team", "name": "app"})
	status(t, "POST", u+"/api/repos", tok["ann"], map[string]string{"parent": "team/inner", "name": "deep"})
	if c := status(t, "GET", u+"/api/r/deep/refs", tok["bob"], nil); c != 200 {
		t.Fatalf("bob should see deep before: %d", c)
	}
	if c := status(t, "DELETE", u+"/api/node/team", tok["bob"], nil); c != 403 {
		t.Errorf("a writer deleting the folder = %d", c)
	}
	c, out := call(t, "DELETE", u+"/api/node/team", tok["ann"], nil)
	if c != 200 || out["moved"].(float64) != 2 {
		t.Fatalf("delete %d %v", c, out)
	}
	if c := status(t, "GET", u+"/api/node/team", tok["ann"], nil); c != 404 {
		t.Errorf("folder still there: %d", c)
	}
	if c := status(t, "GET", u+"/api/node/team/inner", tok["ann"], nil); c != 404 {
		t.Errorf("sub-folder still there: %d", c)
	}
	for _, n := range []string{"app", "deep"} {
		if c := status(t, "GET", u+"/api/r/"+n+"/refs", tok["ann"], nil); c != 200 {
			t.Errorf("%s was lost with its folder: %d", n, c)
		}
		if c := status(t, "GET", u+"/api/r/"+n+"/refs", tok["bob"], nil); c == 200 {
			t.Errorf("%s became visible to people of the deleted folder", n)
		}
	}
	// the folder list for pickers
	status(t, "POST", u+"/api/folders", tok["ann"], map[string]string{"name": "again"})
	c, list := call(t, "GET", u+"/api/folders", tok["ann"], nil)
	if c != 200 || len(list["items"].([]any)) != 1 {
		t.Errorf("folder list %d %v", c, list)
	}
}
