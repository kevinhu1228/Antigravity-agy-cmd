package textutil

import (
	"strings"
	"testing"
	"unicode/utf16"
	"unicode/utf8"
)

func TestTailDoesNotSplitSurrogatePairs(t *testing.T) {
	for _, test := range []struct {
		in    string
		limit int
		want  string
	}{
		{"😀x", 2, "x"}, {"a😀", 1, ""}, {"😀x", 3, "😀x"},
		{"前中😀末", 4, "中😀末"}, {"end", 0, ""},
	} {
		if got := Tail(test.in, test.limit); got != test.want {
			t.Errorf("Tail(%q, %d)=%q want %q", test.in, test.limit, got, test.want)
		}
	}
}

func FuzzTextBudget(f *testing.F) {
	f.Add("前😀末", uint16(2))
	f.Add("这是内容 \n sk-ZZZZZZZZZZZZZZZZ", uint16(16))
	f.Fuzz(func(t *testing.T, s string, n uint16) {
		if len(s) > 32768 || !utf8.ValidString(s) {
			t.Skip()
		}
		limit := int(n) % (len(s) + 1)
		head, tail := Cut(s, limit), Tail(s, limit)
		if !strings.HasPrefix(s, head) || !strings.HasSuffix(s, tail) {
			t.Fatal("lost edge of input")
		}
		units := func(x string) int { return len(utf16.Encode([]rune(x))) }
		for _, part := range []string{head, tail} {
			if !utf8.ValidString(part) || units(part) > limit || units(part) < min(limit, units(s))-1 {
				t.Fatalf("invalid cut for budget %d, length %d", limit, units(part))
			}
		}
		budget := max(limit, 9)
		short := Snippet(s, budget)
		if !utf8.ValidString(short) || units(short) > budget {
			t.Fatalf("snippet exceeded budget %d", budget)
		}
	})
}
