package repo

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"pry/internal/store"
)

func TestSecureURL(t *testing.T) {
	for u, ok := range map[string]bool{
		"https://a.vercel.app":     true,
		"http://localhost:7777":    true,
		"http://127.0.0.1:1":       true,
		"http://[::1]:80":          true,
		"http://a.vercel.app":      false,
		"http://localhost.evil.io": false,
		"ftp://a.b":                false,
		"a.b":                      false,
	} {
		if err := SecureURL(u); (err == nil) != ok {
			t.Errorf("SecureURL(%q) = %v, want ok=%v", u, err, ok)
		}
	}
}

func TestSafeClientRefusesOffHostRedirect(t *testing.T) {
	var leaked bool
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		leaked = r.Header.Get("Authorization") != ""
	}))
	defer other.Close()
	first := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, other.URL, http.StatusFound)
	}))
	defer first.Close()
	req, _ := http.NewRequest("GET", first.URL, nil)
	req.Header.Set("Authorization", "Bearer secret")
	if _, err := SafeClient(0).Do(req); err == nil || !strings.Contains(err.Error(), "refusing redirect") {
		t.Fatalf("want a refused redirect, got %v", err)
	}
	if leaked {
		t.Fatal("the token reached another host")
	}
}

// freeServer is a stand-in for a deployment-free server: nested names under /-/, a body limit, 413 on big gets.
type freeServer struct {
	mu       sync.Mutex
	objs     map[Hash][]byte
	puts     []int
	gets     int
	maxGet   int
	maxBody  int
	sawFlat  bool
	sawNest  bool
	pingFree bool
}

func newFreeServer(maxBody, maxGet int, free bool) (*freeServer, *httptest.Server) {
	f := &freeServer{objs: map[Hash][]byte{}, maxBody: maxBody, maxGet: maxGet, pingFree: free}
	return f, httptest.NewServer(f)
}

func (f *freeServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	switch {
	case r.URL.Path == "/api/ping":
		v := map[string]any{"pry": 1, "mode": "org", "name": "t"}
		if f.pingFree {
			v["free"], v["maxBody"] = 1, f.maxBody
		}
		json.NewEncoder(w).Encode(v)
	case strings.HasSuffix(r.URL.Path, "/-/put"), strings.HasSuffix(r.URL.Path, "/put"):
		f.sawNest = f.sawNest || strings.Contains(r.URL.Path, "/-/")
		f.sawFlat = f.sawFlat || !strings.Contains(r.URL.Path, "/-/")
		b, _ := io.ReadAll(r.Body)
		f.puts = append(f.puts, len(b))
		if len(b) > f.maxBody {
			w.WriteHeader(413)
			return
		}
		objs, err := ReadObjs(bytes.NewReader(b))
		if err != nil {
			w.WriteHeader(400)
			return
		}
		for _, o := range objs {
			f.objs[o.H] = o.Data
		}
		w.Write([]byte("{}"))
	case strings.HasSuffix(r.URL.Path, "/get"):
		f.gets++
		b, _ := io.ReadAll(r.Body)
		hs, _ := UnpackHashes(b)
		if len(hs) > f.maxGet {
			w.WriteHeader(413)
			json.NewEncoder(w).Encode(map[string]string{"error": "ask for fewer objects at a time"})
			return
		}
		var out []Obj
		for _, h := range hs {
			out = append(out, Obj{h, f.objs[h]})
		}
		WriteObjs(w, out)
	default:
		w.WriteHeader(404)
	}
}

func randObjs(n, size int) []Obj {
	var out []Obj
	for i := 0; i < n; i++ {
		b := make([]byte, size)
		rand.Read(b)
		out = append(out, Obj{store.Sum(b), b})
	}
	return out
}

func TestFreeServerPutRespectsBodyLimit(t *testing.T) {
	f, ts := newFreeServer(100<<10, 1000, true)
	defer ts.Close()
	h, err := NewHTTPRemote(ts.URL+"/r/app", "tok")
	if err != nil {
		t.Fatal(err)
	}
	objs := randObjs(50, 20<<10)
	if err := h.PutObjects(objs); err != nil {
		t.Fatal(err)
	}
	if len(f.objs) != 50 {
		t.Fatalf("server stored %d of 50", len(f.objs))
	}
	for _, n := range f.puts {
		if n > 100<<10 {
			t.Fatalf("a request was %d bytes, over the 100 KiB limit", n)
		}
	}
	if len(f.puts) < 10 || f.sawNest || !f.sawFlat {
		t.Fatalf("puts=%d nested=%v flat=%v", len(f.puts), f.sawNest, f.sawFlat)
	}
}

func TestFreeServerGetSplitsOn413(t *testing.T) {
	f, ts := newFreeServer(1<<20, 10, true)
	defer ts.Close()
	h, _ := NewHTTPRemote(ts.URL+"/r/a/b", "tok")
	objs := randObjs(300, 100)
	for _, o := range objs {
		f.objs[o.H] = o.Data
	}
	var hs []Hash
	for _, o := range objs {
		hs = append(hs, o.H)
	}
	got, err := h.GetObjects(hs)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 300 {
		t.Fatalf("got %d of 300", len(got))
	}
	for i, o := range got {
		if o.H != hs[i] || store.Sum(o.Data) != o.H {
			t.Fatalf("object %d is wrong or out of order", i)
		}
	}
	if f.gets > 80 {
		t.Fatalf("%d requests for 300 objects: not backing off sensibly", f.gets)
	}
}

func TestFreeServerSingleObjectTooLargeIsAnError(t *testing.T) {
	_, ts := newFreeServer(1<<20, 0, true)
	defer ts.Close()
	h, _ := NewHTTPRemote(ts.URL+"/r/a/b", "tok")
	_, err := h.GetObjects([]Hash{{1}})
	var tl *TooLargeError
	if !errors.As(err, &tl) {
		t.Fatalf("want TooLargeError, got %v", err)
	}
}

func TestClassicServerKeepsFlatNames(t *testing.T) {
	f, ts := newFreeServer(1<<20, 1000, false)
	defer ts.Close()
	h, _ := NewHTTPRemote(ts.URL+"/r/app", "tok")
	if err := h.PutObjects(randObjs(3, 1000)); err != nil {
		t.Fatal(err)
	}
	if !f.sawFlat || f.sawNest || len(f.puts) != 1 {
		t.Fatalf("flat=%v nested=%v puts=%d", f.sawFlat, f.sawNest, len(f.puts))
	}
}

func TestFreeServerRefusesPlainHTTPForTokens(t *testing.T) {
	_, ts := newFreeServer(1<<20, 10, true)
	defer ts.Close()
	// 127.0.0.1 is allowed; the same server under a made-up public name over http is not
	h, _ := NewHTTPRemote(strings.Replace(ts.URL, "127.0.0.1", "localhost", 1)+"/r/a/b", "tok")
	if _, err := h.Refs(); err != nil && strings.Contains(err.Error(), "plain http") {
		t.Fatalf("localhost must be allowed: %v", err)
	}
	if err := SecureURL("http://example.com"); err == nil {
		t.Fatal("plain http to a public host must be refused")
	}
}
