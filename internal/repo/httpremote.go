package repo

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/klauspost/compress/zstd"

	"pry/internal/store"
)

// ---- wire helpers shared by client and server ----

func WriteObjs(w io.Writer, objs []Obj) error {
	zw, err := zstd.NewWriter(w, zstd.WithEncoderLevel(zstd.SpeedDefault))
	if err != nil {
		return err
	}
	for _, o := range objs {
		var hdr [36]byte
		copy(hdr[:], o.H[:])
		binary.LittleEndian.PutUint32(hdr[32:], uint32(len(o.Data)))
		if _, err := zw.Write(hdr[:]); err != nil {
			return err
		}
		if _, err := zw.Write(o.Data); err != nil {
			return err
		}
	}
	return zw.Close()
}

const maxWire = 512 << 20

func ReadObjs(r io.Reader) ([]Obj, error) {
	zr, err := zstd.NewReader(r)
	if err != nil {
		return nil, err
	}
	defer zr.Close()
	lr := io.LimitReader(zr, maxWire)
	var out []Obj
	for {
		var hdr [36]byte
		if _, err := io.ReadFull(lr, hdr[:]); err != nil {
			if err == io.EOF {
				return out, nil
			}
			return nil, err
		}
		var o Obj
		copy(o.H[:], hdr[:32])
		n := binary.LittleEndian.Uint32(hdr[32:])
		if n > 64<<20 {
			return nil, errors.New("oversized object")
		}
		o.Data = make([]byte, n)
		if _, err := io.ReadFull(lr, o.Data); err != nil {
			return nil, err
		}
		out = append(out, o)
	}
}

func PackHashes(hs []Hash) []byte {
	b := make([]byte, 0, len(hs)*32)
	for _, h := range hs {
		b = append(b, h[:]...)
	}
	return b
}

func UnpackHashes(b []byte) ([]Hash, error) {
	if len(b)%32 != 0 {
		return nil, errors.New("bad hash list")
	}
	out := make([]Hash, len(b)/32)
	for i := range out {
		copy(out[i][:], b[i*32:])
	}
	return out, nil
}

// ---- client ----

type HTTPRemote struct {
	Base  string // scheme://host[/prefix]
	Name  string
	Token string
	// Free is set after the first request: true when the server is a deployment-free server (nested names under
	// /-/, size-limited bodies). MaxBody is the largest request or response body it accepts.
	Free    bool
	MaxBody int
	c       *http.Client

	once     sync.Once
	probeErr error
	getN     int // adaptive number of hashes per get request (halved on 413)
}

// SafeClient is an HTTP client that never follows a redirect to another host or from https to http, so a token
// can't be sent anywhere the user did not choose.
func SafeClient(timeout time.Duration) *http.Client {
	return &http.Client{Timeout: timeout, CheckRedirect: func(req *http.Request, via []*http.Request) error {
		if len(via) >= 5 {
			return errors.New("too many redirects")
		}
		first := via[0].URL
		if req.URL.Host != first.Host || (first.Scheme == "https" && req.URL.Scheme != "https") {
			return fmt.Errorf("refusing redirect to %s", req.URL.Host)
		}
		return nil
	}}
}

// SecureURL reports whether tokens may be sent to base: https, or http only to this computer.
func SecureURL(base string) error {
	u, err := url.Parse(base)
	if err != nil || u.Host == "" {
		return fmt.Errorf("%q is not a web address", base)
	}
	switch u.Scheme {
	case "https":
		return nil
	case "http":
		switch u.Hostname() {
		case "localhost", "127.0.0.1", "::1":
			return nil
		}
		return errors.New("refusing to send your token over plain http: use an https:// address")
	}
	return fmt.Errorf("%q must start with https://", base)
}

func NewHTTPRemote(spec, token string) (*HTTPRemote, error) {
	u, err := url.Parse(strings.TrimRight(spec, "/"))
	if err != nil {
		return nil, err
	}
	i := strings.Index(u.Path, "/r/")
	if i < 0 {
		return nil, fmt.Errorf("remote %q should look like https://host/r/<project>", spec)
	}
	name := u.Path[i+3:]
	if err := ValidName(name); err != nil {
		return nil, err
	}
	if strings.Count(name, "/") >= 8 {
		return nil, errors.New("project path is too deep")
	}
	base := u.Scheme + "://" + u.Host + u.Path[:i]
	return &HTTPRemote{Base: base, Name: name, Token: token, c: SafeClient(30 * time.Minute)}, nil
}

// probe asks the server once what kind it is. A server that does not answer /api/ping like a free server is
// treated as the classic Go org server (flat names, no body limit).
func (h *HTTPRemote) probe() error {
	h.once.Do(func() {
		info, err := Probe(h.Base)
		if err != nil {
			var nf *NotFoundError
			if errors.As(err, &nf) {
				return
			}
			h.probeErr = err
			return
		}
		if info.Free {
			if err := SecureURL(h.Base); err != nil && h.Token != "" {
				h.probeErr = err
				return
			}
			h.Free, h.MaxBody = true, info.MaxBody
			if h.MaxBody <= 0 {
				h.MaxBody = 4 << 20
			}
		}
	})
	return h.probeErr
}

func (h *HTTPRemote) do(method, path string, body io.Reader, ctype string) (*http.Response, error) {
	if h.probeErr != nil {
		return nil, h.probeErr
	}
	req, err := http.NewRequest(method, h.Base+path, body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("X-Pry", "1")
	if ctype != "" {
		req.Header.Set("Content-Type", ctype)
	}
	if h.Token != "" {
		req.Header.Set("Authorization", "Bearer "+h.Token)
	}
	resp, err := h.c.Do(req)
	if err != nil {
		return nil, fmt.Errorf("can't reach %s: %w", h.Base, err)
	}
	if resp.StatusCode >= 300 {
		defer resp.Body.Close()
		var e struct{ Error string }
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<16))
		json.Unmarshal(b, &e)
		if e.Error == "" {
			e.Error = strings.TrimSpace(string(b))
		}
		switch resp.StatusCode {
		case 401:
			return nil, fmt.Errorf("not signed in to %s (run `pry login`): %s", h.Base, e.Error)
		case 403:
			return nil, fmt.Errorf("you don't have access: %s", e.Error)
		case 404:
			return nil, &NotFoundError{e.Error}
		case 413:
			return nil, &TooLargeError{e.Error}
		}
		return nil, fmt.Errorf("server said %d: %s", resp.StatusCode, e.Error)
	}
	return resp, nil
}

type NotFoundError struct{ Msg string }

func (e *NotFoundError) Error() string { return "not found on the server: " + e.Msg }

// TooLargeError is the server saying "ask for less at a time" (HTTP 413).
type TooLargeError struct{ Msg string }

func (e *TooLargeError) Error() string { return "the server refused a request as too large: " + e.Msg }

func (h *HTTPRemote) p(s string) string {
	h.probe()
	return "/api/r/" + h.Name + s
}

func (h *HTTPRemote) getJSON(path string, v any) error {
	resp, err := h.do("GET", path, nil, "")
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	return json.NewDecoder(resp.Body).Decode(v)
}

// Create makes the project on the server (no error if it already exists).
func (h *HTTPRemote) Create(visibility string) error {
	h.p("")
	if h.probeErr != nil {
		return h.probeErr
	}
	leaf := h.Name // the server wants just the name: it puts the project at <you>/<name>
	if i := strings.LastIndex(leaf, "/"); i >= 0 {
		leaf = leaf[i+1:]
	}
	in := map[string]string{"name": leaf, "visibility": visibility}
	b, _ := json.Marshal(in)
	req, _ := http.NewRequest("POST", h.Base+"/api/repos", bytes.NewReader(b))
	req.Header.Set("X-Pry", "1")
	req.Header.Set("Content-Type", "application/json")
	if h.Token != "" {
		req.Header.Set("Authorization", "Bearer "+h.Token)
	}
	resp, err := h.c.Do(req)
	if err != nil {
		return fmt.Errorf("can't reach %s: %w", h.Base, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode == 409 || resp.StatusCode < 300 {
		return nil
	}
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	return fmt.Errorf("couldn't create project (%d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
}

func (h *HTTPRemote) Refs() (*Refs, error) {
	var r Refs
	if err := h.getJSON(h.p("/refs"), &r); err != nil {
		return nil, err
	}
	if r.Lanes == nil {
		r.Lanes = map[string]Hash{}
	}
	if r.Marks == nil {
		r.Marks = map[string]Hash{}
	}
	return &r, nil
}

const maxHashesPerAsk = 4000 // servers refuse longer lists

func (h *HTTPRemote) Missing(hs []Hash) ([]Hash, error) {
	var out []Hash
	for i := 0; i < len(hs); i += maxHashesPerAsk {
		part := hs[i:min(i+maxHashesPerAsk, len(hs))]
		resp, err := h.do("POST", h.p("/missing"), bytes.NewReader(PackHashes(part)), "application/octet-stream")
		if err != nil {
			return nil, err
		}
		b, err := io.ReadAll(io.LimitReader(resp.Body, maxWire))
		resp.Body.Close()
		if err != nil {
			return nil, err
		}
		m, err := UnpackHashes(b)
		if err != nil {
			return nil, err
		}
		out = append(out, m...)
	}
	return out, nil
}

func (h *HTTPRemote) PutObjects(objs []Obj) error {
	h.p("")
	if h.probeErr != nil {
		return h.probeErr
	}
	if !h.Free {
		return h.putOne(objs)
	}
	// A free server accepts at most MaxBody bytes per request. Fill each request as far as the compressed size
	// allows (fewer, fuller requests use less of a free plan's write allowance), then shrink the guess if wrong.
	raw := h.MaxBody / 2
	for len(objs) > 0 {
		n, sum := 0, 0
		for n < len(objs) && (n == 0 || sum+len(objs[n].Data)+36 <= raw) {
			sum += len(objs[n].Data) + 36
			n++
		}
		var buf bytes.Buffer
		if err := WriteObjs(&buf, objs[:n]); err != nil {
			return err
		}
		if buf.Len() > h.MaxBody {
			if n == 1 {
				return fmt.Errorf("one object is %s, more than this server accepts per request", human(int64(buf.Len())))
			}
			raw = max(1, raw*h.MaxBody/buf.Len()*9/10)
			continue
		}
		if err := h.postObjs(&buf); err != nil {
			return err
		}
		// aim the next request at ~90% of the limit using the ratio just seen
		if buf.Len() > 0 && sum > 0 {
			raw = min(sum*h.MaxBody/buf.Len()*9/10, 32*h.MaxBody)
		}
		objs = objs[n:]
	}
	return nil
}

func human(n int64) string { return fmt.Sprintf("%.1f MB", float64(n)/(1<<20)) }

func (h *HTTPRemote) putOne(objs []Obj) error {
	var buf bytes.Buffer
	if err := WriteObjs(&buf, objs); err != nil {
		return err
	}
	return h.postObjs(&buf)
}

func (h *HTTPRemote) postObjs(buf *bytes.Buffer) error {
	resp, err := h.do("POST", h.p("/put"), buf, "application/octet-stream")
	if err != nil {
		return err
	}
	resp.Body.Close()
	return nil
}

func (h *HTTPRemote) GetObjects(hs []Hash) ([]Obj, error) {
	h.p("")
	if h.probeErr != nil {
		return nil, h.probeErr
	}
	if !h.Free {
		return h.getBatch(hs)
	}
	if h.getN == 0 {
		h.getN = 64
	}
	var out []Obj
	for len(hs) > 0 {
		n := min(h.getN, len(hs))
		objs, err := h.getBatch(hs[:n])
		var tl *TooLargeError
		if errors.As(err, &tl) {
			if n == 1 {
				return nil, err
			}
			h.getN = max(1, n/2) // ask for less next time
			continue
		}
		if err != nil {
			return nil, err
		}
		out = append(out, objs...)
		hs = hs[n:]
	}
	return out, nil
}

func (h *HTTPRemote) getBatch(hs []Hash) ([]Obj, error) {
	resp, err := h.do("POST", h.p("/get"), bytes.NewReader(PackHashes(hs)), "application/octet-stream")
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	return ReadObjs(resp.Body)
}

func (h *HTTPRemote) UpdateRef(kind, name string, old, new Hash, force bool) error {
	b, _ := json.Marshal(map[string]any{"kind": kind, "name": name, "old": old, "new": new, "force": force})
	resp, err := h.do("POST", h.p("/ref"), bytes.NewReader(b), "application/json")
	if err != nil {
		return err
	}
	resp.Body.Close()
	return nil
}

func (h *HTTPRemote) GetMeta() (*Meta, error) {
	var m Meta
	return &m, h.getJSON(h.p("/meta"), &m)
}

func (h *HTTPRemote) SetMeta(m *Meta) error {
	b, _ := json.Marshal(m)
	resp, err := h.do("PUT", h.p("/meta"), bytes.NewReader(b), "application/json")
	if err != nil {
		return err
	}
	resp.Body.Close()
	return nil
}

// PingInfo is what a server says about itself at /api/ping.
type PingInfo struct {
	Mode    string
	Name    string
	Free    bool // a deployment-free server
	MaxBody int
	Signup  bool
}

// Probe asks base who it is. An address that answers but is not a pry server is an error.
func Probe(base string) (*PingInfo, error) {
	c := SafeClient(10 * time.Second)
	resp, err := c.Get(strings.TrimRight(base, "/") + "/api/ping")
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	var v struct {
		Pry     int
		Mode    string
		Name    string
		Free    int
		MaxBody int
		Signup  bool
	}
	if resp.StatusCode != 200 || json.NewDecoder(io.LimitReader(resp.Body, 1<<16)).Decode(&v) != nil || v.Pry == 0 {
		if resp.StatusCode == 404 {
			return nil, &NotFoundError{"no pry server answered at that address"}
		}
		return nil, fmt.Errorf("that address answered (%d), but it is not a pry server", resp.StatusCode)
	}
	return &PingInfo{Mode: v.Mode, Name: v.Name, Free: v.Free == 1, MaxBody: v.MaxBody, Signup: v.Signup}, nil
}

// Ping checks that base is a pry server and reports its mode.
func Ping(base string) (mode, name string, err error) {
	info, err := Probe(base)
	if err != nil {
		var nf *NotFoundError
		if errors.As(err, &nf) {
			return "", "", errors.New("that address answered, but it is not a pry server")
		}
		return "", "", err
	}
	return info.Mode, info.Name, nil
}

var _ = store.Sum
