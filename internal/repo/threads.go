package repo

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// A thread is a pull request or an issue. Both live next to the project's moments as threads/<n>.json,
// so a backup, a fork-less clone of the server folder, or a restore carries them along.
//
// shortcut: one lock for every project's threads and a full directory read per list, fine for hundreds of
// threads per project; add an index file when a project reaches thousands.
var threadMu sync.Mutex

const (
	KindPR    = "pr"
	KindIssue = "issue"
)

// LineComment is one note on one line of a pull request's diff (line numbers are in the new version of the file).
type LineComment struct {
	Path string `json:"path"`
	Line int    `json:"line"`
	Text string `json:"text"`
}

// Event is one entry in a thread's timeline. A review is a single event that carries all of its line
// comments, so the other people get one update instead of one per comment.
type Event struct {
	ID       int           `json:"id"`
	Kind     string        `json:"kind"` // comment | review | state | push
	Author   string        `json:"author"`
	Time     int64         `json:"time"`
	Body     string        `json:"body,omitempty"`
	Verdict  string        `json:"verdict,omitempty"` // review: comment | approve | changes
	Comments []LineComment `json:"comments,omitempty"`
	Head     Hash          `json:"head,omitempty"` // review/push: the moment it refers to
}

type Thread struct {
	N         int      `json:"n"`
	Kind      string   `json:"kind"`
	Title     string   `json:"title"`
	Body      string   `json:"body"`
	Summary   string   `json:"summary"` // short, editable status shown above the conversation
	SummaryBy string   `json:"summaryBy,omitempty"`
	SummaryAt int64    `json:"summaryAt,omitempty"`
	Author    string   `json:"author"`
	State     string   `json:"state"` // open | closed | merged
	Labels    []string `json:"labels"`
	Created   int64    `json:"created"`
	Updated   int64    `json:"updated"`
	Events    []Event  `json:"events"`

	// pull requests only
	HeadRepo string `json:"headRepo,omitempty"` // empty: the same project
	HeadLane string `json:"headLane,omitempty"`
	BaseLane string `json:"baseLane,omitempty"`
	Head     Hash   `json:"head,omitempty"` // newest moment of the head lane seen so far
	MergeHow string `json:"mergeHow,omitempty"`
	MergedBy string `json:"mergedBy,omitempty"`
	MergedAt int64  `json:"mergedAt,omitempty"`
	MergedID Hash   `json:"mergedId,omitempty"` // new tip of the base lane after the merge
	BaseTip  Hash   `json:"baseTip,omitempty"`  // where the base lane was just before the merge (keeps the diff stable afterwards)
}

func (r *Repo) threadDir() string       { return filepath.Join(r.Dir, "threads") }
func (r *Repo) threadPath(n int) string { return filepath.Join(r.threadDir(), strconv.Itoa(n)+".json") }

func (r *Repo) readThread(n int) (*Thread, error) {
	b, err := os.ReadFile(r.threadPath(n))
	if err != nil {
		return nil, err
	}
	t := &Thread{}
	if err := json.Unmarshal(b, t); err != nil {
		return nil, err
	}
	if t.Labels == nil {
		t.Labels = []string{}
	}
	if t.Events == nil {
		t.Events = []Event{}
	}
	return t, nil
}

func (r *Repo) writeThread(t *Thread) error {
	b, _ := json.MarshalIndent(t, "", "  ")
	return atomicWrite(r.threadPath(t.N), b)
}

// GetThread returns an error satisfying errors.Is(err, os.ErrNotExist) when there is no such thread.
func (r *Repo) GetThread(n int) (*Thread, error) {
	threadMu.Lock()
	defer threadMu.Unlock()
	return r.readThread(n)
}

// ListThreads returns every thread, most recently active first. Unreadable files are skipped.
func (r *Repo) ListThreads() []*Thread {
	threadMu.Lock()
	defer threadMu.Unlock()
	return r.listThreadsLocked()
}

func (r *Repo) listThreadsLocked() []*Thread {
	ents, _ := os.ReadDir(r.threadDir())
	out := []*Thread{}
	for _, e := range ents {
		n, err := strconv.Atoi(strings.TrimSuffix(e.Name(), ".json"))
		if err != nil || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		if t, err := r.readThread(n); err == nil {
			out = append(out, t)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Updated > out[j].Updated })
	return out
}

// NewThread numbers the thread (1, 2, 3 … per project, shared by pull requests and issues) and saves it.
func (r *Repo) NewThread(t *Thread) (*Thread, error) {
	threadMu.Lock()
	defer threadMu.Unlock()
	max := 0
	for _, x := range r.listThreadsLocked() {
		if x.N > max {
			max = x.N
		}
	}
	t.N = max + 1
	t.Created = time.Now().Unix()
	t.Updated = t.Created
	if t.Labels == nil {
		t.Labels = []string{}
	}
	if t.Events == nil {
		t.Events = []Event{}
	}
	return t, r.writeThread(t)
}

// UpdateThread reads, changes and saves a thread as one step. An error from fn leaves the file untouched.
func (r *Repo) UpdateThread(n int, fn func(*Thread) error) (*Thread, error) {
	threadMu.Lock()
	defer threadMu.Unlock()
	t, err := r.readThread(n)
	if err != nil {
		return nil, err
	}
	if err := fn(t); err != nil {
		return t, err
	}
	t.Updated = time.Now().Unix()
	return t, r.writeThread(t)
}

// AddEvent appends to the timeline with the next id.
func (t *Thread) AddEvent(e Event) {
	e.ID = len(t.Events) + 1
	if e.Time == 0 {
		e.Time = time.Now().Unix()
	}
	t.Events = append(t.Events, e)
}

// ThreadHeads lists every pull request's head moment: a squeeze must keep them, or a pull request
// opened from a fork would lose its moments the next time the project is compacted.
func (r *Repo) ThreadHeads() []Hash {
	var out []Hash
	for _, t := range r.ListThreads() {
		if t.Kind == KindPR && !t.Head.IsZero() {
			out = append(out, t.Head)
		}
	}
	return out
}

var ErrNoThread = errors.New("no such thread")
