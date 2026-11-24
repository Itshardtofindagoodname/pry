package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestFetchBinary(t *testing.T) {
	dir := t.TempDir()
	if _, err := fetchBinary(dir, "pry.exe"); err == nil || !strings.Contains(err.Error(), "update-source") {
		t.Fatalf("missing file should explain how to set the source, got %v", err)
	}
	os.WriteFile(filepath.Join(dir, "pry.exe"), []byte("new"), 0o644)
	if b, err := fetchBinary(dir, "pry.exe"); err != nil || string(b) != "new" {
		t.Fatalf("folder source: %q %v", b, err)
	}
	if _, err := fetchBinary("http://example.com/dl", "pry.exe"); err == nil || !strings.Contains(err.Error(), "https") {
		t.Fatalf("plain http to a remote host must be refused, got %v", err)
	}
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/dl/pry.exe" {
			http.NotFound(w, r)
			return
		}
		w.Write([]byte("from-http"))
	}))
	defer ts.Close()
	if b, err := fetchBinary(ts.URL+"/dl/", "pry.exe"); err != nil || string(b) != "from-http" {
		t.Fatalf("loopback http source: %q %v", b, err)
	}
	if _, err := fetchBinary(ts.URL+"/nope", "pry.exe"); err == nil {
		t.Fatal("a 404 must be an error")
	}
}

func TestReplaceExe(t *testing.T) {
	exe := filepath.Join(t.TempDir(), "pry")
	os.WriteFile(exe, []byte("old"), 0o755)
	if err := replaceExe(exe, []byte("new")); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(exe); string(b) != "new" {
		t.Fatalf("exe now %q", b)
	}
	if err := replaceExe(exe, []byte("newer")); err != nil { // second update must also work (stale .old is cleared)
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(exe); string(b) != "newer" {
		t.Fatalf("exe now %q", b)
	}
}
