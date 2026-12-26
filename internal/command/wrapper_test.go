package command

import (
	"encoding/base64"
	"testing"
)

func TestDartBuiltInReadOnlyRewrites(t *testing.T) {
	enc := func(s string) string { return "b:" + base64.RawURLEncoding.EncodeToString([]byte(s)) }
	for _, prefix := range []string{`node "X:/a b/cli-filter.mjs"`, `&"X:/a b/agy-dart.exe" cli-filter`, `&   "X:/a b/agy-dart.exe" cli-filter`} {
		for _, tc := range []struct {
			rule, orig, actual string
			conflict           bool
		}{
			{"git-log", "git log --oneline", "git log -n 30 --oneline", false},
			{"git-diff", "git diff --word-diff=color", "git diff --word-diff=plain", false},
			{"test-runner", "go test ./a", "go test ./b", true},
			{"test-runner", "npm test", "npm test -- -t a", true},
			{"test-runner", "npm test", "npm test || true", true},
			{"rg", "rg foo .", "npm test", true},
		} {
			wrapper := prefix + " --rule " + tc.rule + " --b64 " + enc(tc.actual) + " --orig-b64 " + enc(tc.orig) + " --session " + enc("abc") + " --note " + enc("bounded unbounded git log to -n 30")
			if got := Unwrap(wrapper); !got.Wrapped || got.Executed != tc.actual || got.Original != tc.orig || got.Conflict != tc.conflict {
				t.Errorf("%s (%s) %#v", prefix, tc.rule, got)
			}
			if got := Unwrap(wrapper + " && echo fake"); got.Wrapped && !got.Conflict {
				t.Fatal("outside wrapper accepted")
			}
		}
	}
}
