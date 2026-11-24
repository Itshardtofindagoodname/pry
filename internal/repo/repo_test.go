package repo

import (
	"bytes"
	"math/rand"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func write(t *testing.T, root, rel, content string) {
	t.Helper()
	p := filepath.Join(root, filepath.FromSlash(rel))
	os.MkdirAll(filepath.Dir(p), 0o755)
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func read(t *testing.T, root, rel string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(rel)))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}

func TestWorkflow(t *testing.T) {
	root := t.TempDir()
	hub := t.TempDir()
	r, err := Init(root, "demo")
	if err != nil {
		t.Fatal(err)
	}
	r.Author = "tester"
	write(t, root, ".pryremove", "node_modules/\n*.log\n")
	write(t, root, "node_modules/x/index.js", "ignored")
	write(t, root, "debug.log", "ignored")
	write(t, root, "a.txt", "one\ntwo\nthree\nfour\nfive\n")
	write(t, root, "src/main.go", "package main\n")
	bin := make([]byte, 700<<10)
	rand.New(rand.NewSource(3)).Read(bin)
	os.WriteFile(filepath.Join(root, "blob.bin"), bin, 0o644)

	res := must(r.Save(SaveOpts{Msg: "first"}))
	if res.Empty || res.Files != 4 { // .pryremove, a.txt, src/main.go, blob.bin
		t.Fatalf("save: %+v", res)
	}
	if r2 := must(r.Save(SaveOpts{Msg: "again"})); !r2.Empty {
		t.Fatal("second save should be empty")
	}

	// lanes + carry of a non-clashing edit
	must(r.Hop("feature", true, false))
	write(t, root, "a.txt", "one\nTWO\nthree\nfour\nfive\n")
	must(r.Save(SaveOpts{Msg: "feature edit"}))
	write(t, root, "src/main.go", "package main // local\n")
	must(r.Hop("main", false, false)) // carries src/main.go edit
	if read(t, root, "a.txt") != "one\ntwo\nthree\nfour\nfive\n" {
		t.Fatal("a.txt not restored on main")
	}
	if !strings.Contains(read(t, root, "src/main.go"), "local") {
		t.Fatal("local edit lost during hop")
	}
	// clashing edit blocks the hop
	write(t, root, "a.txt", "dirty\n")
	if _, err := r.Hop("feature", false, false); err == nil {
		t.Fatal("expected hop to be blocked")
	}
	// shelf round trip
	must(r.Shelve("wip"))
	if read(t, root, "a.txt") != "one\ntwo\nthree\nfour\nfive\n" || strings.Contains(read(t, root, "src/main.go"), "local") {
		t.Fatal("shelve did not clean the tree")
	}
	if c := must(r.ShelfPop("", false)); len(c) != 0 {
		t.Fatalf("pop conflicts %v", c)
	}
	if read(t, root, "a.txt") != "dirty\n" || !strings.Contains(read(t, root, "src/main.go"), "local") {
		t.Fatal("pop did not restore edits")
	}
	must(r.Revert([]string{"."}, ""))
	must(r.Save(SaveOpts{Msg: "noop"})) // empty is fine
	write(t, root, "b.txt", "main side\n")
	write(t, root, "a.txt", "one\ntwo\nthree\nfour\nfive\nsix\n")
	must(r.Save(SaveOpts{Msg: "main work"}))

	// join: clean merge (different regions) then conflict
	j := must(r.Join("feature"))
	if len(j.Conflicts) != 0 || j.UpToDate {
		t.Fatalf("join: %+v", j)
	}
	if a := read(t, root, "a.txt"); a != "one\nTWO\nthree\nfour\nfive\nsix\n" {
		t.Fatalf("merged a.txt = %q", a)
	}
	must(r.Hop("c1", true, false))
	write(t, root, "b.txt", "c1 side\n")
	must(r.Save(SaveOpts{Msg: "c1"}))
	must(r.Hop("main", false, false))
	write(t, root, "b.txt", "main again\n")
	must(r.Save(SaveOpts{Msg: "main b"}))
	j = must(r.Join("c1"))
	if len(j.Conflicts) != 1 || !strings.Contains(read(t, root, "b.txt"), "<<<<<<<") {
		t.Fatalf("expected conflict: %+v", j)
	}
	if _, err := r.Save(SaveOpts{Msg: "x"}); err == nil {
		t.Fatal("save must refuse conflict markers")
	}
	write(t, root, "b.txt", "resolved\n")
	sv := must(r.Save(SaveOpts{Msg: "resolved"}))
	if c := must(r.GetCommit(sv.ID)); len(c.Parents) != 2 {
		t.Fatal("merge commit needs two parents")
	}

	// undo
	before := must(r.Resolve("HEAD~1"))
	must(r.Undo())
	if _, h, _ := r.Head(); h != before {
		t.Fatal("undo did not rewind")
	}

	// push to hub, clone elsewhere, edit, push, pull
	rem := must(OpenRemote("local:demo", "", hub))
	if _, err := r.Push(rem, PushOpts{All: true}); err != nil {
		t.Fatal(err)
	}
	root2 := t.TempDir()
	r2 := must(Init(root2, "demo"))
	r2.Author = "friend"
	rem2 := must(OpenRemote("local:demo", "", hub))
	if _, err := r2.FetchAll(rem2); err != nil {
		t.Fatal(err)
	}
	r2.SetHeadLane("main")
	if err := r2.Checkout(); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal([]byte(read(t, root2, "blob.bin")), bin) {
		t.Fatal("binary file differs after clone")
	}
	write(t, root2, "new.txt", "from friend\n")
	must(r2.Save(SaveOpts{Msg: "friend change"}))
	if _, err := r2.Push(rem2, PushOpts{}); err != nil {
		t.Fatal(err)
	}
	pr := must(r.Pull(rem, "main", false))
	if pr.Status != "fast" || read(t, root, "new.txt") != "from friend\n" {
		t.Fatalf("pull: %+v", pr)
	}
	// stale push is rejected
	write(t, root, "stale.txt", "x\n")
	must(r.Save(SaveOpts{Msg: "local"}))
	write(t, root2, "other.txt", "y\n")
	must(r2.Save(SaveOpts{Msg: "other"}))
	must(r2.Push(rem2, PushOpts{}))
	if _, err := r.Push(rem, PushOpts{}); err == nil {
		t.Fatal("diverged push must fail")
	}
	pr = must(r.Pull(rem, "main", false))
	if pr.Status != "joined" {
		t.Fatalf("pull join: %+v", pr)
	}

	// squeeze, verify, backup/restore
	sq := must(r.Squeeze(nil))
	if sq.After <= 0 {
		t.Fatal("squeeze")
	}
	vr := must(r.Verify(nil))
	if len(vr.Bad) != 0 {
		t.Fatalf("verify: %v", vr.Bad)
	}
	var buf bytes.Buffer
	if err := r.Backup(&buf); err != nil {
		t.Fatal(err)
	}
	root3 := t.TempDir()
	if err := RestoreBackup(&buf, root3); err != nil {
		t.Fatal(err)
	}
	r3 := must(Find(root3))
	if err := r3.Checkout(); err != nil {
		t.Fatal(err)
	}
	if read(t, root3, "new.txt") != "from friend\n" || !bytes.Equal([]byte(read(t, root3, "blob.bin")), bin) {
		t.Fatal("restore differs")
	}
}

func TestCherryRebaseBlame(t *testing.T) {
	root := t.TempDir()
	r, err := Init(root, "seq")
	if err != nil {
		t.Fatal(err)
	}
	r.Author = "dev"
	write(t, root, "a.txt", "1\n2\n3\n")
	must(r.Save(SaveOpts{Msg: "base"}))
	must(r.Hop("feature", true, false))
	write(t, root, "f1.txt", "f1\n")
	must(r.Save(SaveOpts{Msg: "feat1"}))
	write(t, root, "a.txt", "ONE\n2\n3\n")
	must(r.Save(SaveOpts{Msg: "feat2 edits a"}))
	must(r.Hop("main", false, false))
	write(t, root, "m.txt", "m\n")
	must(r.Save(SaveOpts{Msg: "main m"}))

	// cherry-pick only feat2: a.txt changes, f1.txt must NOT come along
	pr := must(r.Pick([]string{"feature"}))
	if !pr.Done || pr.Picked != 1 || read(t, root, "a.txt") != "ONE\n2\n3\n" {
		t.Fatalf("pick: %+v", pr)
	}
	if _, err := os.Stat(filepath.Join(root, "f1.txt")); err == nil {
		t.Fatal("f1.txt came along with the pick")
	}
	if _, h, _ := r.Head(); must(r.GetCommit(h)).Msg != "feat2 edits a" {
		t.Fatal("pick lost the message")
	}

	// blame: line 1 belongs to the picked moment, the rest to base
	_, head, _ := r.Head()
	bl := must(r.Blame(head, "a.txt"))
	if must(r.GetCommit(bl[0].Commit)).Msg != "feat2 edits a" || must(r.GetCommit(bl[1].Commit)).Msg != "base" || bl[0].Text != "ONE" {
		t.Fatalf("blame wrong: %+v", bl)
	}

	// rebase feature onto main: feat2's a.txt change is already on main, so it replays cleanly
	must(r.Hop("feature", false, false))
	rb := must(r.Rebase("main"))
	if !rb.Done || read(t, root, "m.txt") != "m\n" || read(t, root, "f1.txt") != "f1\n" || read(t, root, "a.txt") != "ONE\n2\n3\n" {
		t.Fatalf("rebase: %+v", rb)
	}
	if lane, _, _ := r.Head(); lane != "feature" {
		t.Fatalf("not back on lane: %q", lane)
	}
	mainTip, _ := r.LaneTip("main")
	if ok, _ := r.IsAncestor(mainTip, must(r.Resolve("feature"))); !ok {
		t.Fatal("feature is not based on main after rebase")
	}

	// conflicting rebase, resolved and continued, then undone
	must(r.Hop("x", true, false))
	write(t, root, "b.txt", "x side\n")
	must(r.Save(SaveOpts{Msg: "x adds b"}))
	origX, _ := r.LaneTip("x")
	must(r.Hop("main", false, false))
	write(t, root, "b.txt", "main side\n")
	must(r.Save(SaveOpts{Msg: "main adds b"}))
	must(r.Hop("x", false, false))
	rb = must(r.Rebase("main"))
	if len(rb.Conflicts) != 1 || !strings.Contains(read(t, root, "b.txt"), "<<<<<<<") {
		t.Fatalf("expected a conflict: %+v", rb)
	}
	if _, err := r.Hop("main", false, false); err == nil {
		t.Fatal("hop must be refused mid-rebase")
	}
	if _, err := r.SeqContinue(false); err == nil {
		t.Fatal("continue must refuse conflict markers")
	}
	write(t, root, "b.txt", "resolved\n")
	rb = must(r.SeqContinue(false))
	if !rb.Done || read(t, root, "b.txt") != "resolved\n" {
		t.Fatalf("continue: %+v", rb)
	}
	if lane, _, _ := r.Head(); lane != "x" {
		t.Fatalf("lane after continue: %q", lane)
	}
	must(r.Undo())
	if tip, _ := r.LaneTip("x"); tip != origX {
		t.Fatal("undo did not restore the pre-rebase lane")
	}

	// abort puts everything back
	rb = must(r.Rebase("main"))
	if len(rb.Conflicts) != 1 {
		t.Fatal("expected a conflict again")
	}
	if err := r.SeqAbort(); err != nil {
		t.Fatal(err)
	}
	if tip, _ := r.LaneTip("x"); tip != origX || read(t, root, "b.txt") != "x side\n" {
		t.Fatal("abort did not restore")
	}
	if _, ok := r.Seq(); ok {
		t.Fatal("sequence state left behind")
	}
}
