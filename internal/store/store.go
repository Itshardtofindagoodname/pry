// Package store is pry's object store: content-addressed, deduplicated,
// and compressed in solid zstd blocks. Objects are appended to pack files and
// located through an append-only index log, so writes are sequential and safe
// across processes (a short lock file guards each block flush).
package store

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/klauspost/compress/zstd"
)

type Hash [32]byte

func Sum(b []byte) Hash                     { return sha256.Sum256(b) }
func (h Hash) String() string               { return hex.EncodeToString(h[:]) }
func (h Hash) Short() string                { return hex.EncodeToString(h[:4]) }
func (h Hash) IsZero() bool                 { return h == Hash{} }
func (h Hash) MarshalText() ([]byte, error) { return []byte(h.String()), nil }
func (h *Hash) UnmarshalText(b []byte) error {
	p, err := Parse(string(b))
	*h = p
	return err
}

func Parse(s string) (Hash, error) {
	var h Hash
	b, err := hex.DecodeString(s)
	if err != nil || len(b) != 32 {
		return h, fmt.Errorf("bad hash %q", s)
	}
	copy(h[:], b)
	return h, nil
}

var ErrNotFound = errors.New("object not found")

const (
	recSize   = 32 + 4 + 8 + 4 + 4 + 4
	packMax   = 1 << 30
	lockStale = 30 * time.Second
)

type loc struct {
	Pack uint32
	BOff uint64
	CLen uint32
	IOff uint32
	ILen uint32
}

type blockKey struct {
	pack uint32
	off  uint64
}

type pent struct {
	h      Hash
	off, n uint32
}

type Store struct {
	dir string
	mu  sync.Mutex
	idx map[Hash]loc
	off int64 // bytes of index.log consumed

	pend    []byte
	pendRec []pent
	pendSet map[Hash]int
	touched map[uint32]bool

	cache  map[blockKey][]byte
	corder []blockKey

	enc *zstd.Encoder
	dec *zstd.Decoder

	BlockSize int
}

// Open opens (creating if needed) a store in dir. level is the zstd level used for new blocks.
func Open(dir string, level zstd.EncoderLevel, blockSize int) (*Store, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	win := 8 << 20
	if blockSize > win {
		win = blockSize
	}
	enc, err := zstd.NewWriter(nil, zstd.WithEncoderLevel(level), zstd.WithWindowSize(win), zstd.WithEncoderCRC(true))
	if err != nil {
		return nil, err
	}
	dec, err := zstd.NewReader(nil, zstd.WithDecoderMaxWindow(1<<29))
	if err != nil {
		return nil, err
	}
	s := &Store{dir: dir, idx: map[Hash]loc{}, pendSet: map[Hash]int{}, touched: map[uint32]bool{},
		cache: map[blockKey][]byte{}, enc: enc, dec: dec, BlockSize: blockSize}
	s.mu.Lock()
	s.refreshLocked()
	s.mu.Unlock()
	return s, nil
}

func (s *Store) Close() error {
	err := s.Flush()
	s.enc.Close()
	s.dec.Close()
	return err
}

func (s *Store) idxPath() string { return filepath.Join(s.dir, "index.log") }
func (s *Store) packPath(n uint32) string {
	return filepath.Join(s.dir, fmt.Sprintf("pack-%06d.pak", n))
}

func (s *Store) flock() (func(), error) {
	p := filepath.Join(s.dir, "lock")
	for i := 0; ; i++ {
		f, err := os.OpenFile(p, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
		if err == nil {
			f.Close()
			return func() { os.Remove(p) }, nil
		}
		if st, e := os.Stat(p); e == nil && time.Since(st.ModTime()) > lockStale {
			os.Remove(p)
			continue
		}
		if i > 8000 {
			return nil, errors.New("store is locked by another pry process")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// refreshLocked pulls index records appended by other processes (or reloads after a squeeze).
func (s *Store) refreshLocked() {
	st, err := os.Stat(s.idxPath())
	if err != nil {
		return
	}
	if st.Size() < s.off {
		s.idx = map[Hash]loc{}
		s.off = 0
		s.cache = map[blockKey][]byte{}
		s.corder = nil
	}
	if st.Size() == s.off {
		return
	}
	f, err := os.Open(s.idxPath())
	if err != nil {
		return
	}
	defer f.Close()
	n := (st.Size() - s.off) / recSize * recSize
	if n <= 0 {
		return
	}
	buf := make([]byte, n)
	if _, err := f.ReadAt(buf, s.off); err != nil && err != io.EOF {
		return
	}
	for i := 0; i+recSize <= len(buf); i += recSize {
		var h Hash
		copy(h[:], buf[i:])
		b := buf[i+32:]
		s.idx[h] = loc{binary.LittleEndian.Uint32(b), binary.LittleEndian.Uint64(b[4:]),
			binary.LittleEndian.Uint32(b[12:]), binary.LittleEndian.Uint32(b[16:]), binary.LittleEndian.Uint32(b[20:])}
	}
	s.off += n
}

func (s *Store) reloadLocked() {
	s.idx = map[Hash]loc{}
	s.off = 0
	s.cache = map[blockKey][]byte{}
	s.corder = nil
	s.refreshLocked()
}

// Put stores data and returns its hash; the bool reports whether it was new.
func (s *Store) Put(data []byte) (Hash, bool, error) {
	h := Sum(data)
	n, err := s.PutHash(h, data)
	return h, n, err
}

// PutHash stores data under a hash the caller has already computed and verified.
func (s *Store) PutHash(h Hash, data []byte) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.idx[h]; ok {
		return false, nil
	}
	if _, ok := s.pendSet[h]; ok {
		return false, nil
	}
	s.pendSet[h] = len(s.pendRec)
	s.pendRec = append(s.pendRec, pent{h, uint32(len(s.pend)), uint32(len(data))})
	s.pend = append(s.pend, data...)
	if len(s.pend) >= s.BlockSize {
		return true, s.flushLocked()
	}
	return true, nil
}

func (s *Store) Has(h Hash) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.idx[h]; ok {
		return true
	}
	if _, ok := s.pendSet[h]; ok {
		return true
	}
	s.refreshLocked()
	_, ok := s.idx[h]
	return ok
}

func (s *Store) flushLocked() error {
	if len(s.pend) == 0 {
		return nil
	}
	unlock, err := s.flock()
	if err != nil {
		return err
	}
	defer unlock()
	return s.flushNoLock()
}

// flushNoLock writes the pending block; the caller holds both s.mu and the file lock.
func (s *Store) flushNoLock() error {
	if len(s.pend) == 0 {
		return nil
	}
	s.refreshLocked()
	comp := s.enc.EncodeAll(s.pend, nil)

	var pack uint32 = 1
	ents, _ := os.ReadDir(s.dir)
	for _, e := range ents {
		var n uint32
		if _, err := fmt.Sscanf(e.Name(), "pack-%06d.pak", &n); err == nil && n > pack {
			pack = n
		}
	}
	size := int64(0)
	if st, err := os.Stat(s.packPath(pack)); err == nil {
		size = st.Size()
		if size > packMax {
			pack++
			size = 0
		}
	}
	pf, err := os.OpenFile(s.packPath(pack), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return err
	}
	if _, err := pf.Write(comp); err != nil {
		pf.Close()
		return err
	}
	pf.Close()

	rec := make([]byte, 0, len(s.pendRec)*recSize)
	for _, p := range s.pendRec {
		l := loc{pack, uint64(size), uint32(len(comp)), p.off, p.n}
		rec = append(rec, p.h[:]...)
		rec = binary.LittleEndian.AppendUint32(rec, l.Pack)
		rec = binary.LittleEndian.AppendUint64(rec, l.BOff)
		rec = binary.LittleEndian.AppendUint32(rec, l.CLen)
		rec = binary.LittleEndian.AppendUint32(rec, l.IOff)
		rec = binary.LittleEndian.AppendUint32(rec, l.ILen)
		s.idx[p.h] = l
	}
	xf, err := os.OpenFile(s.idxPath(), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return err
	}
	_, err = xf.Write(rec)
	xf.Close()
	if err != nil {
		return err
	}
	s.off += int64(len(rec))
	s.touched[pack] = true
	s.pend = s.pend[:0]
	s.pendRec = s.pendRec[:0]
	s.pendSet = map[Hash]int{}
	return nil
}

// Flush writes pending objects and fsyncs everything touched since the last Flush.
func (s *Store) Flush() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.flushLocked(); err != nil {
		return err
	}
	for p := range s.touched {
		if f, err := os.OpenFile(s.packPath(p), os.O_WRONLY, 0); err == nil {
			f.Sync()
			f.Close()
		}
	}
	s.touched = map[uint32]bool{}
	if f, err := os.OpenFile(s.idxPath(), os.O_WRONLY, 0); err == nil {
		f.Sync()
		f.Close()
	}
	return nil
}

func (s *Store) block(l loc) ([]byte, error) {
	k := blockKey{l.Pack, l.BOff}
	if b, ok := s.cache[k]; ok {
		return b, nil
	}
	f, err := os.Open(s.packPath(l.Pack))
	if err != nil {
		return nil, err
	}
	defer f.Close()
	comp := make([]byte, l.CLen)
	if _, err := f.ReadAt(comp, int64(l.BOff)); err != nil {
		return nil, err
	}
	raw, err := s.dec.DecodeAll(comp, nil)
	if err != nil {
		return nil, err
	}
	s.cache[k] = raw
	s.corder = append(s.corder, k)
	if len(s.corder) > 8 {
		delete(s.cache, s.corder[0])
		s.corder = s.corder[1:]
	}
	return raw, nil
}

// Get returns the object's bytes. The result must be treated as read-only.
func (s *Store) Get(h Hash) ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if i, ok := s.pendSet[h]; ok {
		p := s.pendRec[i]
		return append([]byte(nil), s.pend[p.off:p.off+p.n]...), nil
	}
	l, ok := s.idx[h]
	if !ok {
		s.refreshLocked()
		if l, ok = s.idx[h]; !ok {
			return nil, ErrNotFound
		}
	}
	b, err := s.block(l)
	if err != nil || int(l.IOff+l.ILen) > len(b) {
		s.reloadLocked() // the store may have been squeezed under us
		if l, ok = s.idx[h]; !ok {
			return nil, ErrNotFound
		}
		if b, err = s.block(l); err != nil {
			return nil, err
		}
	}
	return b[l.IOff : l.IOff+l.ILen], nil
}

// Prefix returns every object hash that starts with the hex prefix.
func (s *Store) Prefix(p string) []Hash {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.refreshLocked()
	var out []Hash
	for h := range s.idx {
		if strings.HasPrefix(h.String(), p) {
			out = append(out, h)
		}
	}
	sort.Slice(out, func(i, j int) bool { return string(out[i][:]) < string(out[j][:]) })
	return out
}

type Stats struct {
	Objects int
	Raw     int64 // uncompressed bytes of all objects
	Stored  int64 // bytes on disk (packs)
	Blocks  int
}

func (s *Store) Stats() Stats {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.refreshLocked()
	st := Stats{Objects: len(s.idx)}
	seen := map[blockKey]bool{}
	for _, l := range s.idx {
		st.Raw += int64(l.ILen)
		k := blockKey{l.Pack, l.BOff}
		if !seen[k] {
			seen[k] = true
			st.Stored += int64(l.CLen)
		}
	}
	st.Blocks = len(seen)
	return st
}

// Compact rewrites live objects (in the given order) into fresh solid blocks at max
// compression, dropping everything else. It holds the store lock for the whole run.
func Compact(dir string, s *Store, live []Hash, progress func(done, total int)) (before, after int64, err error) {
	unlock, err := s.flock()
	if err != nil {
		return
	}
	defer unlock()
	if err = s.flushLocked2(); err != nil {
		return
	}
	before = s.Stats().Stored
	nd := dir + ".new"
	os.RemoveAll(nd)
	ns, err := Open(nd, zstd.SpeedBestCompression, 16<<20)
	if err != nil {
		return
	}
	lock := filepath.Join(dir, "lock")
	for i, h := range live {
		var b []byte
		if b, err = s.Get(h); err != nil {
			ns.Close()
			os.RemoveAll(nd)
			return
		}
		if _, err = ns.PutHash(h, b); err != nil {
			ns.Close()
			os.RemoveAll(nd)
			return
		}
		if i%64 == 0 {
			now := time.Now()
			os.Chtimes(lock, now, now)
			if progress != nil {
				progress(i, len(live))
			}
		}
	}
	if err = ns.Close(); err != nil {
		os.RemoveAll(nd)
		return
	}
	after = ns.Stats().Stored
	old := dir + ".old"
	os.RemoveAll(old)
	if err = os.Rename(dir, old); err != nil {
		os.RemoveAll(nd)
		return
	}
	if err = os.Rename(nd, dir); err != nil {
		os.Rename(old, dir)
		return
	}
	os.RemoveAll(old)
	s.mu.Lock()
	s.reloadLocked()
	s.mu.Unlock()
	return
}

func (s *Store) flushLocked2() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	// the caller already holds the file lock, so write without re-locking
	return s.flushNoLock()
}

// Recover finishes or rolls back an interrupted Compact.
func Recover(dir string) {
	nd, old := dir+".new", dir+".old"
	if _, err := os.Stat(dir); err != nil {
		if _, e := os.Stat(nd); e == nil {
			os.Rename(nd, dir)
		} else if _, e := os.Stat(old); e == nil {
			os.Rename(old, dir)
		}
	}
	os.RemoveAll(nd)
	os.RemoveAll(old)
}
