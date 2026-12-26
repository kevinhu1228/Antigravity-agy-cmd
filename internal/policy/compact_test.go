package policy

import (
	"testing"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

func TestCompactKeepsFailuresForTheSameWork(t *testing.T) {
	dir := t.TempDir()
	opts := Object{"nowMs": 1000, "settings": Object{"autoRetryMode": "count", "autoRetryScope": "all_failures", "deliveryTestGateEnabled": false, "freePlanReviewEnabled": false}}
	fail := Object{"kind": "cmd", "stepIdx": 15, "ts": 120, "isVerify": true, "terminal": true, "cmd": "go test ./...", "runDir": dir, "failed": true}
	edit := Object{"kind": "edit", "stepIdx": 14, "ts": 110, "applied": true, "editPaths": []string{"src/auth.go"}, "files": []string{"src/auth.go"}}
	state := Object{"userTurnCount": 1, "lastInitialNumSteps": 6}
	pre := func(input string, n int, events []Object, state Object) Object {
		return obj(New(Object{"lastUserInput": input, "initialNumSteps": n, "invocationNum": 0}, events, state, opts).BeforeInvocation(), "nextState")
	}
	compact := pre("/compact", 20, []Object{edit, fail}, state)
	for _, msg := range []string{"请继续上次的任务", "修 auth.go 空指针再跑单测", "continue the same task", "切换到新任务，解释一下 CSS grid", "请解释一下 CSS grid"} {
		t.Run(msg, func(t *testing.T) {
			next := pre(msg, 1, nil, compact)
			stop := func(cmd string) Object {
				pass := Object{"kind": "cmd", "stepIdx": 2, "ts": 1020, "isVerify": true, "terminal": true, "cmd": cmd, "runDir": dir, "failed": false}
				return New(Object{"lastUserInput": msg, "fullyIdle": true}, []Object{pass}, next, opts).Stop()
			}
			unrelated := stop("npm test")
			if msg == "请解释一下 CSS grid" || msg == "切换到新任务，解释一下 CSS grid" {
				if unrelated["decision"] != "allow" {
					t.Error("new task inherited an old failure")
				}
				return
			}
			if unrelated["verificationStatus"] != "failed" {
				t.Errorf("unrelated pass cleared original failure: %v", unrelated["verificationStatus"])
			}
			if good := stop("go test ./..."); good["verificationStatus"] != "passed" {
				t.Errorf("real rerun did not recover: %v", good["verificationStatus"])
			} else if len(p.List(p.At(good, "nextState", "verificationCarry", "failures"))) > 0 {
				t.Error("successful rerun left a stale outstanding carry")
			} else if again := New(Object{"lastUserInput": msg, "fullyIdle": true}, nil, obj(good, "nextState"), opts).Stop(); again["verificationStatus"] == "failed" {
				t.Error("rotating the journal resurrected a completed failure")
			}
		})
	}
}
func TestRewindRespectsManualExit(t *testing.T) {
	state := Object{"lastInitialNumSteps": 25, "lastTurnUserInputKey": "step:20", "manualResumePending": true, "sessionForbidsSubagents": true}
	tail := Object{"hasSwarmActivity": true, "latestSwarmActivityStep": 7, "latestSwarmActivityKey": "step:7", "latestUserInputKey": "step:5", "latestUserInput": "现在允许调用子智能体"}
	r := New(Object{"initialNumSteps": 12, "invocationNum": 0}, nil, state, Object{"transcriptTail": tail}).BeforeInvocation()
	next := obj(r, "nextState")
	if !on(next, "sessionForbidsSubagents") || on(next, "swarmActive") || !on(next, "manualResumePending") {
		t.Fatal("rewind resurrected prior choice", r["reasonCode"])
	}
}
func TestCompactRecoveryAfterGap(t *testing.T) {
	last := Object{"journalGap": true, "postCompactCourtesyPending": true, "lastInitialNumSteps": nil, "userTurnCount": 2}
	req := Object{"lastUserInput": "切换到新任务，修复另一个项目", "invocationNum": 0, "initialNumSteps": 1}
	step := New(req, nil, last, nil).BeforeInvocation()
	if p.At(step, "nextState", "journalGap") == true {
		t.Error("quarantined damage permanently affects independent work")
	}
}
func TestCompactPreservesApprovedPlanCheckWithoutBlindReview(t *testing.T) {
	dir := t.TempDir()
	check := Object{"editStep": 33, "declared": "npm test", "checks": Object{"npm test": Object{"step": 37, "passed": false, "known": true}}}
	plan := Object{"key": "old", "wroteSource": true, "skipReview": true, "scopes": Object{dir: check}, "modelSwitchProhibited": true}
	opts := Object{"settings": Object{"planTier": "free", "freePlanReviewEnabled": false, "deliveryTestGateEnabled": false, "autoRetryScope": "all_failures"}}
	req := Object{"lastUserInput": "/compact", "invocationNum": 0, "initialNumSteps": 44}
	next := obj(New(req, nil, Object{"freePlan": plan}, opts).BeforeInvocation(), "nextState")
	if !on(obj(next, "freePlan"), "modelSwitchProhibited") {
		t.Fatal("lost approved restrictions")
	}
	if v := New(req, nil, next, opts).Stop(); v["decision"] != "allow" {
		t.Fatal("compact itself must not trigger reruns")
	}
	req["lastUserInput"], req["initialNumSteps"] = "继续", 1
	continued := obj(New(req, nil, next, opts).BeforeInvocation(), "nextState")
	if v := New(req, nil, continued, opts).Stop(); v["verificationStatus"] != "failed" {
		t.Error("lost failed approved check", v["verificationStatus"])
	}
}
