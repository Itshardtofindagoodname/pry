package repo

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"pry/internal/store"
)

// Writes deployment-free-src/test/fixtures/objs.zst with the real WriteObjs so the JS codec is checked against Go bytes.
func TestWireFixture(t *testing.T) {
	datas := [][]byte{[]byte("hello pry"), {}, bytes.Repeat([]byte{0, 1, 2, 255}, 5000)}
	var objs []Obj
	type entry struct {
		Hash string `json:"hash"`
		Hex  string `json:"hex"`
	}
	var list []entry
	for _, d := range datas {
		h := store.Sum(d)
		objs = append(objs, Obj{H: h, Data: d})
		list = append(list, entry{h.String(), hex.EncodeToString(d)})
	}
	var buf bytes.Buffer
	if err := WriteObjs(&buf, objs); err != nil {
		t.Fatal(err)
	}
	back, err := ReadObjs(bytes.NewReader(buf.Bytes()))
	if err != nil || len(back) != 3 {
		t.Fatalf("round trip: %v %d", err, len(back))
	}
	dir := filepath.Join("..", "..", "deployment-free-src", "test", "fixtures")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	j, _ := json.MarshalIndent(list, "", "  ")
	if err := os.WriteFile(filepath.Join(dir, "objs.zst"), buf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "objs.json"), j, 0o644); err != nil {
		t.Fatal(err)
	}
}
