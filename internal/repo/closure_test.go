package repo

import (
	"encoding/json"
	"testing"
)

// A hash listed as a chunk in one folder and as a folder in another must still be walked as a folder:
// otherwise a missing object below it passes the closure check.
func TestClosureChunkThenFolder(t *testing.T) {
	r, err := InitBare(t.TempDir(), "demo")
	if err != nil {
		t.Fatal(err)
	}
	put := func(v any) Hash {
		b, _ := json.Marshal(v)
		h, _, err := r.S.Put(b)
		if err != nil {
			t.Fatal(err)
		}
		return h
	}
	missing := Hash{1} // never stored
	x := put(map[string]any{"f": []map[string]any{{"n": "secret", "m": 420, "s": 1, "c": []Hash{missing}}}})
	a := put(map[string]any{"f": []map[string]any{{"n": "f", "m": 420, "s": 1, "c": []Hash{x}}}})
	b := put(map[string]any{"d": []map[string]any{{"n": "sub", "h": x}}})
	for _, order := range [][]Hash{{a, b}, {b, a}} {
		root := put(map[string]any{"d": []map[string]any{{"n": "d0", "h": order[0]}, {"n": "d1", "h": order[1]}}})
		c := put(Commit{Tree: root, Author: "t", Time: 1})
		if err := r.S.Flush(); err != nil {
			t.Fatal(err)
		}
		if err := r.verifyClosure(c, Hash{}); err == nil {
			t.Fatalf("closure accepted with a missing object (order a-first=%v)", order[0] == a)
		}
	}
}
