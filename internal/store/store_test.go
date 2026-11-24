package store

import (
	"bytes"
	"math/rand"
	"os"
	"path/filepath"
	"testing"

	"github.com/klauspost/compress/zstd"
)

func TestRoundTripDedupeCompact(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "objects")
	s, err := Open(dir, zstd.SpeedDefault, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	rng := rand.New(rand.NewSource(1))
	big := make([]byte, 3<<20)
	rng.Read(big)
	text := bytes.Repeat([]byte("hello pry, local first\n"), 50000)

	var hs []Hash
	var datas [][]byte
	put := func(b []byte) {
		h, _, err := s.Put(b)
		if err != nil {
			t.Fatal(err)
		}
		hs = append(hs, h)
		datas = append(datas, b)
	}
	// chunk the big file and a slightly edited copy: most chunks must dedupe
	var chunks1, chunks2 int
	var all1 []byte
	ChunkBytes(big, func(c []byte) error { chunks1++; put(append([]byte(nil), c...)); all1 = append(all1, c...); return nil })
	if !bytes.Equal(all1, big) {
		t.Fatal("chunks do not reassemble")
	}
	edited := append([]byte("EDIT"), big...)
	newObjs := 0
	ChunkBytes(edited, func(c []byte) error {
		chunks2++
		if _, n, _ := s.Put(append([]byte(nil), c...)); n {
			newObjs++
		}
		return nil
	})
	if newObjs > chunks2/4+2 {
		t.Fatalf("poor dedupe: %d new of %d", newObjs, chunks2)
	}
	put(text)
	if err := s.Flush(); err != nil {
		t.Fatal(err)
	}
	check := func(s *Store) {
		for i, h := range hs {
			got, err := s.Get(h)
			if err != nil || !bytes.Equal(got, datas[i]) {
				t.Fatalf("object %d mismatch: %v", i, err)
			}
		}
	}
	check(s)

	// reopen
	s2, _ := Open(dir, zstd.SpeedDefault, 1<<20)
	check(s2)

	// compact keeping everything, then verify through the old handle (reload path)
	_, after, err := Compact(dir, s2, hs, nil)
	if err != nil {
		t.Fatal(err)
	}
	check(s2)
	s3, _ := Open(dir, zstd.SpeedDefault, 1<<20)
	check(s3)
	if after <= 0 {
		t.Fatal("no size")
	}
	if _, err := os.Stat(dir + ".new"); err == nil {
		t.Fatal("leftover .new")
	}
}

func TestChunkReaderMatchesBytes(t *testing.T) {
	rng := rand.New(rand.NewSource(2))
	b := make([]byte, 5<<20+123)
	rng.Read(b)
	var a, c [][]byte
	ChunkBytes(b, func(x []byte) error { a = append(a, append([]byte(nil), x...)); return nil })
	ChunkReader(bytes.NewReader(b), func(x []byte) error { c = append(c, append([]byte(nil), x...)); return nil })
	if len(a) != len(c) {
		t.Fatalf("chunk count %d vs %d", len(a), len(c))
	}
	for i := range a {
		if !bytes.Equal(a[i], c[i]) {
			t.Fatalf("chunk %d differs", i)
		}
	}
}
