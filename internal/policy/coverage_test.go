package policy

import (
	"path/filepath"
	"strings"
	"testing"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

func TestStopAndBlindReviewRequireCoverage(t *testing.T) {
	root := t.TempDir()
	a, b := filepath.Join(root, "a"), filepath.Join(root, "b")
	check := func(label string, events []Object, want bool) {
		t.Helper()
		state := Object{"freePlan": Object{"reviewRequested": true}}
		opts := Object{"settings": Object{"freePlanReviewEnabled": true}}
		call := toolPayload("invoke_subagent", Object{"TypeName": "research", "Prompt": "review"}, "复查")
		text := p.Str(p.At(New(call, events, state, opts).BeforeTool(), "overwrite", "Prompt"))
		stop := New(Object{"terminationReason": "NO_TOOL_CALL", "fullyIdle": true, "cwd": root}, events, nil, nil).Stop()
		status := "insufficient_evidence"
		if want {
			status = "passed"
		}
		if stop["verificationStatus"] != status || stop["decision"] != "allow" ||
			strings.Contains(text, "Latest verification command passed") != want ||
			!want && !strings.Contains(text, "INCOMPLETE") {
			t.Errorf("%s: Stop=%s/%s, prompt=%s", label, stop["decision"], stop["verificationStatus"], text)
		}
	}
	edit := Object{"kind": "edit", "ts": 10, "stepIdx": 10, "editCwd": root, "editPaths": []string{"a/app.mjs"}}
	pass := Object{"kind": "cmd", "tool": "run_command", "ts": 13, "stepIdx": 13, "runDir": a, "cmd": "npm test", "isVerify": true, "terminal": true}
	subset := copyWith(pass, Object{"cmd": "npm test -- -t single", "isFilteredSubset": true})
	other := copyWith(pass, Object{"runDir": b})
	check("subset", []Object{edit, subset}, false)
	check("other", []Object{edit, other}, false)
	check("real pass followed by other", []Object{edit, pass, other}, true)
	check("real pass followed by subset", []Object{edit, pass, subset}, true)
	check("workspace", []Object{edit, copyWith(pass, Object{"runDir": root})}, true)
	both := copyWith(edit, Object{"editPaths": []string{"a/app.mjs", "b/app.mjs"}})
	check("missing second suite", []Object{both, pass}, false)
	check("both suites", []Object{both, pass, other}, true)
	run := copyWith(pass, Object{"tool": "run_checks", "checkMeta": []Object{
		{"v": 1, "c": "npm test", "d": a}, {"v": 1, "c": "npm test -- -t single", "sub": 1, "d": b},
	}})
	check("filtered second suite", []Object{both, run}, false)
	check("covered by rerun", []Object{both, run, other}, true)
	for _, ts := range []int{10, 13} {
		spill := copyWith(edit, Object{"stepIdx": nil, "lateReceipt": true, "ts": ts})
		check("unindexed spill", []Object{pass, spill}, false)
		fresh := copyWith(pass, Object{"stepIdx": 15, "ts": 15})
		check("fresh rerun after merge", []Object{pass, spill, fresh}, true)
	}
	write := copyWith(edit, Object{"tool": "apply_edits", "stepIdx": nil, "inlineBatch": "batch"})
	inline := copyWith(pass, Object{"tool": "apply_edits:verify", "stepIdx": nil, "ts": 10, "inlineBatch": "batch"})
	check("same batch", []Object{write, inline}, true)
	check("different batches", []Object{write, copyWith(inline, Object{"inlineBatch": "other"})}, false)
	check("same clock without proof", []Object{write, copyWith(pass, Object{"ts": 10})}, false)
}
