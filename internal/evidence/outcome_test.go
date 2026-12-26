package evidence

import (
	"testing"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

func TestCommandReceipts(t *testing.T) {
	for _, tc := range []struct {
		cmd, text                string
		verify, failed, terminal bool
		phase                    string
	}{
		{"rg x", "Command exited with code 1.", false, false, true, ""},
		{"rg x", "Command exited with code 1.\nfatal: file corruption", false, true, true, ""},
		{"go test", "Command exited with code 1.\na.go:1:2: undefined: F", true, true, true, "compile"},
		{"npm test", "Command exited with code 1.\nAssertionError: a", true, true, true, "runtime"},
		{"npm test", "log: Command exited with code 0", true, false, false, ""},
		{"pytest", "Command exited with code 1.\n  + FullyQualifiedErrorId : NativeCommandError\nRan 42 tests in 1.2s\n\nOK", true, false, true, ""},
		{"node --test", "Command exited with code 1.\n + FullyQualifiedErrorId : NativeCommandError\nℹ pass 4\nℹ fail 0\nℹ cancelled 1", true, true, true, ""},
	} {
		c := result{body: tc.text}
		v := c.command("run_command", tc.cmd, benignSearch(tc.cmd), tc.verify, nil)
		if v.failed != tc.failed || v.terminal != tc.terminal || v.phase != tc.phase {
			t.Error(tc, v)
		}
	}
}
func TestPartialEditProof(t *testing.T) {
	e := result{explicit: true, body: "Partial edit applied (1/2 file(s) written)\nApplied:\n- a.go: updated\n\nRejected:\n- b.go\nVerify [FAIL]"}
	out := e.edit("apply_edits", false)
	if out.failed || p.Int(out.partial["writtenCount"]) != 1 || len(p.List(out.partial["appliedFiles"])) != 1 || out.verify == nil || !out.verify.failed {
		t.Fatal(out)
	}
	e.body = "Validation failed (0 files modified)\nVerify [PASS]"
	if out = e.edit("apply_edits", false); !out.failed || out.verify != nil {
		t.Fatal(out)
	}
}
func TestChecksMixedResults(t *testing.T) {
	results := result{body: "Checks: 1/2 passed, 1 failed\n## [PASS] a (1s)\n## [FAIL] b"}
	checks := []Object{{"l": "a", "v": 1}, {"l": "b", "ro": 1}}
	out := results.command("run_checks", "", false, true, checks)
	if out.failed || !out.terminal || len(out.passed) != 1 || len(out.failures) != 1 {
		t.Fatal(out)
	}
	checks[1] = Object{"l": "b", "v": 1}
	if got := results.command("run_checks", "", false, true, checks); !got.failed || !got.isVerify {
		t.Fatal(got)
	}
}
