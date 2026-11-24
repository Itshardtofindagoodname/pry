package diff

import (
	"math/rand"
	"reflect"
	"strconv"
	"strings"
	"testing"
)

func replay(ops []Op) (a, b []string) {
	for _, o := range ops {
		if o.T != '+' {
			a = append(a, o.S)
		}
		if o.T != '-' {
			b = append(b, o.S)
		}
	}
	return
}

func TestLinesReplay(t *testing.T) {
	rng := rand.New(rand.NewSource(7))
	for n := 0; n < 300; n++ {
		mk := func() []string {
			var s []string
			for i := 0; i < rng.Intn(40); i++ {
				s = append(s, strconv.Itoa(rng.Intn(8)))
			}
			return s
		}
		a, b := mk(), mk()
		ra, rb := replay(Lines(a, b))
		if !reflect.DeepEqual(append([]string{}, a...), append([]string{}, ra...)) || !reflect.DeepEqual(append([]string{}, b...), append([]string{}, rb...)) {
			t.Fatalf("replay mismatch\na=%v\nb=%v", a, b)
		}
	}
}

func TestMerge3(t *testing.T) {
	base := Split("a\nb\nc\nd\ne\nf\ng\n")
	ours := Split("a\nB\nc\nd\ne\nf\ng\n")
	theirs := Split("a\nb\nc\nd\ne\nF\ng\n")
	got, c := Merge3(base, ours, theirs, "ours", "theirs")
	if c != 0 || strings.Join(got, ",") != "a,B,c,d,e,F,g" {
		t.Fatalf("clean merge wrong: %v %d", got, c)
	}
	theirs2 := Split("a\nX\nc\nd\ne\nf\ng\n")
	got, c = Merge3(base, ours, theirs2, "ours", "theirs")
	if c != 1 || !strings.Contains(strings.Join(got, ","), "<<<<<<< ours,B,=======,X,>>>>>>> theirs") {
		t.Fatalf("conflict wrong: %v %d", got, c)
	}
}

func TestHunks(t *testing.T) {
	a := Split("1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n")
	b := Split("1\n2\n3\n4\nFIVE\n6\n7\n8\n9\n10\n11\n12\n")
	h := Hunks(Lines(a, b), 2)
	if len(h) != 1 || h[0].OldStart != 3 || h[0].OldLines != 5 || h[0].NewLines != 5 {
		t.Fatalf("%+v", h)
	}
}
