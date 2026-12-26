package evidence

import (
	"path/filepath"
	"testing"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

func line(step int, cmd, dir string, failed bool) Object {
	return Object{"kind": "cmd", "tool": "run_command", "cmd": cmd, "ts": step * 10, "stepIdx": step, "runDir": dir, "terminal": true, "isVerify": true, "failed": failed}
}
func TestScopeCoverage(t *testing.T) {
	dir := t.TempDir()
	initial := line(3, "go test ./...", dir, true)
	for _, ev := range []Object{line(4, "go test ./foo", dir, false), line(4, "go test ./...", filepath.Join(dir, "sub"), false), line(4, "npm test", dir, false), line(2, "go test ./...", dir, false)} {
		if m := Analyze([]Object{initial, ev}, 0, -1); len(p.List(m["unresolvedVerifyFailures"])) != 1 {
			t.Error("overbroad pass", ev, m)
		}
	}
	m := Analyze([]Object{initial, line(6, "go test ./...", dir, false)}, 0, -1)
	if len(p.List(m["unresolvedVerifyFailures"])) != 0 || m["latestVerifyPassStep"] != 6 {
		t.Error(m)
	}
}

func TestSpilledEditCannotUseAnOlderPass(t *testing.T) {
	dir := t.TempDir()
	fail := line(8, "go test ./...", dir, true)
	pass := line(10, "go test ./...", dir, false)
	spill := Object{"kind": "edit", "editCwd": dir, "editPaths": []string{"main.go"}, "ts": 90, "lateReceipt": true}
	for _, tc := range []struct {
		events []Object
		open   int
	}{
		{[]Object{pass, spill, fail}, 1},
		{[]Object{fail, spill, line(11, "go test ./...", dir, false)}, 0},
		{[]Object{fail, spill, line(7, "go test ./...", dir, false)}, 1},
	} {
		m := Analyze(tc.events, 0, -1)
		if got := len(p.List(m["unresolvedVerifyFailures"])); got != tc.open {
			t.Errorf("open=%d, want %d for %v", got, tc.open, tc.events)
		}
	}
}
func TestLatePassCannotClear(t *testing.T) {
	initial := line(10, "go test ./...", "", true)
	for _, idx := range []any{nil, 8, 10} {
		pass := line(11, "go test ./...", "", false)
		pass["stepIdx"], pass["lateReceipt"] = idx, true
		m := Analyze([]Object{initial, pass}, 0, -1)
		if len(p.List(m["unresolvedVerifyFailures"])) != 1 {
			t.Error("stale", pass, m)
		}
	}
}
func TestOnePlannerFailureAndFirstRed(t *testing.T) {
	d := t.TempDir()
	a, b := line(2, "go test ./...", d, true), line(3, "go vet ./...", d, true)
	a["plannerStepKey"], b["plannerStepKey"] = "step:1", "step:1"
	ev := []Object{{"kind": "edit", "editCwd": d, "editPaths": []string{"main_test.go"}, "ts": 1}, a, b}
	m := Analyze(ev, 0, -1)
	if m["editFailOscillations"] != 0 || m["consecutiveCmdFailures"] != 1 {
		t.Error(m)
	}
	ev = append(ev, Object{"kind": "edit", "editCwd": d, "editPaths": []string{"main.go"}, "ts": 40}, line(5, "go test ./...", d, true))
	m = Analyze(ev, 0, -1)
	if m["editFailOscillations"] != 1 || m["consecutiveCmdFailures"] != 2 {
		t.Error(m)
	}
}
