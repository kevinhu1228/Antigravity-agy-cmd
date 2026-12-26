package evidence

import (
	"path/filepath"
	"strings"
	"testing"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

func checkOutstanding(t *testing.T, want int, ev ...Object) {
	t.Helper()
	got := Analyze(ev, 0, -1)
	if n := len(p.List(got["unresolvedVerifyFailures"])); n != want {
		t.Fatalf("want %d outstanding, got %d: %v", want, n, got)
	}
}
func TestScopeCommandIdentityIgnoresShellEnvelope(t *testing.T) {
	root := t.TempDir()
	sub := filepath.Join(root, "nested")
	test := "node --test tests/a.test.mjs"
	missing := line(161, test, root, true)
	missing["missingTargetError"] = true
	wrapped := line(163, "Push-Location "+strings.Repeat("X", 60)+"…", sub, false)
	wrapped["cmdFingerprint"] = "different-shell-prefix"
	wrapped["verifyScopes"] = []Object{{"c": test, "d": sub, "sub": 1}}
	checkOutstanding(t, 0, missing, wrapped)
}
func TestScopeAfterNestedEdit(t *testing.T) {
	root := t.TempDir()
	sub := filepath.Join(root, "a")
	sibling := filepath.Join(root, "b")
	for _, tc := range []struct {
		name, run, edit, path string
		stale                 bool
	}{
		{"ancestor", root, sub, "", true}, {"descendant", sub, root, "", true},
		{"noCwd", root, "", filepath.Join(sub, "a.go"), true},
		{"unrelated", sibling, sub, "", false},
		{"unrelatedFile", sibling, "", filepath.Join(sub, "a.go"), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			failed := line(5, "go test ./...", tc.run, true)
			edit := Object{"kind": "edit", "stepIdx": 10, "ts": 100, "editCwd": tc.edit, "editPaths": []string{tc.path}}
			want := 0
			if tc.stale {
				want = 1
			}
			for _, i := range []int{8, 10} {
				ok := line(i, "go test ./...", tc.run, false)
				checkOutstanding(t, want, failed, edit, ok)
			}
			checkOutstanding(t, 0, failed, edit, line(11, "go test ./...", tc.run, false))
		})
	}
}
func TestNoProgressAtSameTimestamp(t *testing.T) {
	failed, pass := line(5, "go test ./...", "", true), line(6, "go test ./...", "", false)
	pass["ts"] = failed["ts"]
	checkOutstanding(t, 0, failed, pass)
	delete(pass, "stepIdx")
	checkOutstanding(t, 1, failed, pass)
}
func TestLongSelectionCannotAlias(t *testing.T) {
	for _, tool := range []string{"run_command", "apply_edits", "run_checks"} {
		for _, size := range []int{84, 272} {
			t.Run(tool+strings.Repeat("x", size/40), func(t *testing.T) {
				prefix := "go test ./pkg -run Test" + strings.Repeat("X", size)
				run := func(id string, n int, failed bool) []Object {
					cmd := prefix + id
					args := Object{"CommandLine": cmd}
					body := "Command exited with code 0."
					if failed {
						body = "Command exited with code 1."
					}
					switch tool {
					case "apply_edits":
						args = Object{"edits": []Object{{"path": "a.go"}}, "verify": cmd}
						body = "Edit applied\nVerify [PASS]"
						if failed {
							body = "Edit applied\nVerify [FAIL]"
						}
					case "run_checks":
						args = Object{"commands": []Object{{"name": "test", "command": cmd}}}
						body = "Checks: 1/1 passed\n## [PASS] test (1s)"
						if failed {
							body = "Checks: 0/1 passed, 1 failed\n## [FAIL] test"
						}
					}
					d := payload(tool, args, body)
					d["stepIdx"] = n
					rows := Classify(d, int64(n*10), nil)
					if len(rows) == 0 {
						t.Fatal("empty")
					}
					command := rows[len(rows)-1]
					if command["kind"] != "cmd" || command["isVerify"] != true || command["failed"] != failed || command["terminal"] != true {
						t.Fatal(command)
					}
					return rows
				}
				failed := run("A", 2, true)
				checkOutstanding(t, 1, failed...)
				checkOutstanding(t, 1, append(failed, run("B", 3, false)...)...)
				checkOutstanding(t, 0, append(failed, run("A", 3, false)...)...)
			})
		}
	}
}
