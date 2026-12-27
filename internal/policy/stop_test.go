package policy

import (
	"testing"

	"github.com/zou172866/Antigravity-agy-cmd/internal/audit"
)

func TestStopDoesNotDebitTwiceOrForgetFailure(t *testing.T) {
	f := Object{"kind": "cmd", "tool": "run_command", "cmd": "node --test", "stepIdx": 2, "ts": 101, "failed": true, "terminal": true, "isVerify": true}
	args := Object{"lastUserInput": "fix the test", "fullyIdle": true}
	cfg := Object{"nowMs": 200, "settings": Object{"autoRetryMode": "infinite", "autoRetryScope": "all_failures"}, "journalGap": true}
	run := func(state Object) Object { return New(args, []Object{f}, state, cfg).Stop() }
	first := run(nil)
	if first["decision"] != "continue" || first["verificationStatus"] != "failed" {
		t.Fatal(first)
	}
	next := obj(first, "nextState")
	again := run(next)
	if again["reasonCode"] != "no_progress_guard" || again["verificationStatus"] != "failed" || num(obj(again, "nextState"), "turnAutoRetries") != 1 {
		t.Fatal(again)
	}
	args["fullyIdle"] = false
	if x := run(next); x["reasonCode"] != "not_fully_idle" {
		t.Fatal(x)
	}
	args["terminationReason"] = "USER_CANCELED"
	if x := run(next); x["verificationStatus"] != "user_exempt" {
		t.Fatal(x)
	}
}
func TestStopRetransmittedFailureIsNotProgress(t *testing.T) {
	f := Object{"kind": "cmd", "tool": "run_command", "cmd": "node --test", "stepIdx": 2, "ts": 101, "failed": true, "terminal": true, "isVerify": true}
	for _, mode := range []string{"count", "infinite"} {
		cfg := Object{"settings": Object{"autoRetryMode": mode, "autoRetryMax": 2, "autoRetryScope": "all_failures"}}
		state := Object{}
		events := []Object{f}
		check := func(term, want string, used int) {
			t.Helper()
			body := Object{"terminationReason": term, "fullyIdle": true, "lastUserInput": "修好测试"}
			result := New(body, events, state, cfg).Stop()
			state = obj(result, "nextState")
			if result["reasonCode"] != want || (result["decision"] == "continue") != (want == "auto_continue") || num(state, "turnAutoRetries") != used {
				t.Errorf("mode=%s want %s and %d, got %s and %d", mode, want, used, result["reasonCode"], num(state, "turnAutoRetries"))
			}
		}
		check("model_stop", "auto_continue", 1)
		for _, ts := range []int{101, 112, 116} {
			events = append(events, copyWith(f, Object{"ts": ts}))
			check("model_stop", "no_progress_guard", 1)
		}
		events = append(events, copyWith(f, Object{"stepIdx": 3, "ts": 120}))
		check("model_stop", "auto_continue", 2)
		events = append(events, copyWith(f, Object{"stepIdx": 4, "ts": 140}))
		if mode == "count" {
			check("model_stop", "retry_limit_reached", 2)
		}
		check("USER_CANCELED", "term_user_canceled", 2)
	}
}

func TestGapCannotManufactureGreen(t *testing.T) {
	events := []Object{{"kind": "cmd", "tool": "run_command", "cmd": "node --test", "stepIdx": 3, "ts": 200, "terminal": true, "isVerify": true}}
	for _, kind := range []string{"transient", "saved"} {
		cfg := Object{"journalGap": kind == "transient"}
		res := New(Object{"fullyIdle": true}, events, Object{"journalGap": kind == "saved"}, cfg).Stop()
		if res["verificationStatus"] != "insufficient_evidence" {
			t.Fatal(res)
		}
	}
}
func TestCustomIdleHonorsCurrentRevision(t *testing.T) {
	tail := Object{"idlePlannerBoundary": "step:4", "latestUserInput": "继续", "lastFlushedStepIndex": 4}
	args := Object{"terminationReason": "TERMINAL_CUSTOM_HOOK", "lastUserInput": "继续"}
	opts := Object{"transcriptTail": tail, "idleStopEvidence": Object{"boundary": "step:4", "rev": 3}}
	if v := New(args, nil, Object{"rev": 3}, opts).Stop(); on(v, "stateChanged") {
		t.Fatal(v)
	}
	if v := New(args, nil, Object{"rev": 4}, opts).Stop(); !on(v, "stateChanged") {
		t.Fatal(v)
	}
}

func TestPlanFailureBeforeRepair(t *testing.T) {
	scope := "Project"
	s := stopTurn{plan: Object{"key": "p", "scopes": Object{audit.PathKey(scope): Object{"editStep": 4}}},
		metrics: Object{"latestFailureTs": 9}, events: []Object{{"ts": 9, "kind": "cmd", "stepIdx": 3, "failed": true, "planEvidence": Object{"key": "p", "checked": Object{"scope": scope}}}}}
	if !s.staleFailure() {
		t.Fatal("repair failed to supersede older failure")
	}
}
