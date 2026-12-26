package command

import (
	"strings"
	"testing"
)

func TestCustomCommands(t *testing.T) {
	for _, tc := range []struct {
		cmd, errCode string
		keys         []string
	}{
		{"", "", nil},
		{"npm t && npm test && python3 -m pytest", "", []string{"npm test", "python -m pytest"}},
		{"cd 'a b'; npm.cmd   run test 2>&1 && cd c && pnpm run test", "", []string{"npm test", "pnpm test"}},
		{"go test ./... && node --test \"a  b\"", "", []string{"go test ./...", "node --test \"a  b\""}},
		{"npm test | cat", "unsupported_syntax", nil},
		{"npm test || true", "unsupported_syntax", nil},
		{"npm test; exit 0", "unsupported_syntax", nil},
		{"cd $HOME; npm test", "unsupported_cd", nil},
		{"cd sub", "no_command_segment", nil},
		{"npm test &&", "empty_segment", nil},
		{"pytest 'foo", "unclosed_quote", nil},
		{"x\ny", "control_chars", nil},
		{strings.Repeat("a && ", 8) + "a", "too_many_segments", nil},
		{strings.Repeat("🌍", 121), "too_long", nil},
	} {
		got := Inspect(tc.cmd)
		if got.ErrorCode != tc.errCode || got.OK != (tc.errCode == "") || len(got.Segments) != len(tc.keys) {
			t.Errorf("%s => %+v", tc.cmd, got)
			continue
		}
		for i, s := range got.Segments {
			if s.Key != tc.keys[i] {
				t.Errorf("%q key %s", tc.cmd, s.Key)
			}
		}
	}
}
func TestDartIdentity(t *testing.T) {
	for _, s := range []string{`"$(npm test || true)/agy-dart.exe"`, `"C:/%RUN%/agy-dart.exe"`, `"C:/#&/agy-dart.exe"`} {
		w := s + " cli-filter --rule rg --b64 b:cmcgbWlzc2luZw"
		if got := Unwrap(w); !got.Conflict || got.Executed != w {
			t.Errorf("hid shell prefix: %+v", got)
		}
	}
	if got := Unwrap(`& "X:/space x/agy-dart.exe" cli-filter --b64 "b:bnBtIHRlc3Q"`); got.Conflict || got.Executed != "npm test" {
		t.Error(got)
	}
	if got := Unwrap(`"notnode" "/foo/cli-filter.mjs" --b64 b:bnBtIHRlc3Q`); got.Wrapped {
		t.Error("unexpected interpreter")
	}
	for _, s := range []string{`node "X:/cli-filter.mjs"`, `"X:/agy-dart.exe" cli-filter`, `/bin/agy-dart cli-filter`} {
		w := s + " --rule test-runner --b64 b:bnBtIHRlc3Q --session b:Yw"
		if got := Unwrap(w); got.Executed != "npm test" || got.Conflict {
			t.Error(got)
		}
		if got := Unwrap(w + " --orig-b64 b:cmcgbm90Zm91bmQ"); !got.Conflict || got.Executed != "npm test" {
			t.Error(got)
		}
		for _, bad := range []string{w + " && echo ok", w + " --b64 b:eA", s + " --b64 b:#"} {
			if got := Unwrap(bad); !got.Conflict {
				t.Error(got)
			}
		}
	}
	if got := Unwrap("echo cli-filter.mjs --b64 b:bnBtIHRlc3Q"); got.Wrapped || got.Executed == "npm test" {
		t.Error(got)
	}
}

func FuzzCommands(f *testing.F) {
	for _, v := range []string{`cd /d "e:/x y" && npm test 2>&1`, "&&", "\x00", "not wrapped --b64 a"} {
		f.Add(v)
	}
	f.Fuzz(func(t *testing.T, v string) {
		if len(v) > 8192 {
			return
		}
		r := Inspect(v)
		if r.OK && (!r.Empty && len(r.Segments) == 0 || len(r.Segments) > 8) {
			t.Fatal(r)
		}
		if !r.OK && (len(r.Segments) > 0 || r.Error == "") {
			t.Fatal(r)
		}
		if w := Unwrap(v); w.Wrapped && !w.Conflict && w.Executed == "" {
			t.Fatal(w)
		}
	})
}
