package store

import "io"

// Content-defined chunking (gear hash): edits only change nearby chunks, so
// successive versions of a large file share almost all of their stored bytes.
const (
	minChunk = 16 << 10
	maxChunk = 256 << 10
	// MaxChunk is the largest chunk the store ever makes (used to size download batches).
	MaxChunk = maxChunk
	cutMask  = (1 << 16) - 1
)

var gear [256]uint64

func init() {
	x := uint64(0x9E3779B97F4A7C15)
	for i := range gear {
		x += 0x9E3779B97F4A7C15
		z := x
		z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9
		z = (z ^ (z >> 27)) * 0x94D049BB133111EB
		gear[i] = z ^ (z >> 31)
	}
}

func cutPoint(b []byte) int {
	if len(b) <= minChunk {
		return len(b)
	}
	lim := len(b)
	if lim > maxChunk {
		lim = maxChunk
	}
	var h uint64
	for i := minChunk; i < lim; i++ {
		h = h<<1 + gear[b[i]]
		if h&cutMask == 0 {
			return i + 1
		}
	}
	return lim
}

// ChunkBytes splits b and calls fn for each chunk (fn must not retain the slice).
func ChunkBytes(b []byte, fn func([]byte) error) error {
	for len(b) > 0 {
		n := cutPoint(b)
		if err := fn(b[:n]); err != nil {
			return err
		}
		b = b[n:]
	}
	return nil
}

// ChunkReader streams r through the chunker.
func ChunkReader(r io.Reader, fn func([]byte) error) error {
	buf := make([]byte, 4*maxChunk)
	n := 0
	eof := false
	for {
		for !eof && n < len(buf) {
			m, err := r.Read(buf[n:])
			n += m
			if err == io.EOF {
				eof = true
			} else if err != nil {
				return err
			}
			if m == 0 && err == nil {
				break
			}
		}
		pos := 0
		for n-pos >= maxChunk || (eof && n-pos > 0) {
			c := cutPoint(buf[pos:n])
			if err := fn(buf[pos : pos+c]); err != nil {
				return err
			}
			pos += c
		}
		if eof && pos == n {
			return nil
		}
		copy(buf, buf[pos:n])
		n -= pos
	}
}
