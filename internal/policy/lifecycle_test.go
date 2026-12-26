package policy

import (
	"testing"

	"github.com/zou172866/Antigravity-agy-cmd/internal/intent"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

func TestOlderTranscriptCannotGrantPermission(t *testing.T) {
	deny := "禁止调用子智能体"
	allow := "现在允许调用子智能体"
	for _, withHash := range []bool{false, true} {
		state := Object{"lastTurnUserInputKey": "step:10", "lastTurnInitialSteps": 11, "sessionForbidsSubagents": true, "userTurnCount": 1}
		if withHash {
			state["lastUserInputHash"] = intent.HashUserInput(deny)
		}
		tail := Object{"latestUserInputKey": "step:5", "latestUserInput": allow}
		opts := Object{"transcriptTail": tail}
		req := Object{"invocationNum": 0, "initialNumSteps": 15, "toolCall": Object{"name": "invoke_subagent", "args": Object{"TypeName": "research"}}}
		ctx := New(req, nil, state, opts)
		if v := ctx.Stop(); !on(obj(v, "nextState"), "sessionForbidsSubagents") {
			t.Error("Stop applied an older grant")
		}
		if v := ctx.BeforeInvocation(); !on(obj(v, "nextState"), "sessionForbidsSubagents") {
			t.Error("wakeup lifted ban")
		}
		if v := ctx.BeforeTool(); v["decision"] != "deny" {
			t.Error("stale tail allowed delegation")
		}
		req["lastUserInput"] = allow
		if v := New(req, nil, state, opts).Stop(); on(obj(v, "nextState"), "sessionForbidsSubagents") {
			t.Error("direct grant ignored")
		}
	}
}
func TestBlindReviewCannotSpinOnEdits(t *testing.T) {
	opts := Object{"settings": Object{"freePlanReviewEnabled": true, "autoRetryMode": "infinite", "autoRetryScope": "all_failures"}, "transcriptTail": Object{"latestUserInputKey": "step:1"}}
	state := Object{"freePlan": Object{"key": "plan:1", "scopes": Object{}, "wroteSource": true, "reviewRequested": true, "reviewStatus": "requested", "reviewRequestedBaselineValid": true}}
	var events []Object
	n := 0
	for i := 2; i < 10; i++ {
		events = append(events, Object{"kind": "edit", "stepIdx": i, "ts": 100 + i, "applied": true, "editPaths": []string{"main.go"}, "files": []string{"main.go"}})
		res := New(Object{"fullyIdle": true}, events, state, opts).Stop()
		state = obj(res, "nextState")
		if res["decision"] == "continue" {
			n++
		}
		if res["verificationStatus"] == "passed" {
			t.Fatal("unreviewed edits promoted to pass")
		}
	}
	if n < 1 || n > 3 {
		t.Fatalf("unbounded review reminders: %d", n)
	}
}
func TestUnorderedReceiptNeedsNewPass(t *testing.T) {
	edit := Object{"kind": "edit", "stepIdx": 10, "ts": 120, "applied": true, "editPaths": []string{"main.go"}, "files": []string{"main.go"}}
	line := func(step any, ts int) Object {
		return Object{"kind": "cmd", "tool": "run_command", "cmd": "go test ./...", "isVerify": true, "stepIdx": step, "ts": ts, "terminal": true, "failed": false}
	}
	late := line(nil, 130)
	late["lateReceipt"] = true
	if status := New(Object{"fullyIdle": true}, []Object{late}, nil, nil).Stop()["verificationStatus"]; status != "insufficient_evidence" {
		t.Fatal("unordered only", status)
	}
	for _, events := range [][]Object{{line(6, 110), edit, late}, {edit, line(7, 135), late}, {edit, late, line(14, 160)}} {
		status := New(Object{"fullyIdle": true}, events, nil, nil).Stop()["verificationStatus"]
		if p.Int(events[2]["stepIdx"]) == 14 {
			if status != "passed" {
				t.Fatal("fresh pass ignored", status)
			}
		} else if status != "insufficient_evidence" {
			t.Error("stale receipt marked green", status)
		}
	}
}
