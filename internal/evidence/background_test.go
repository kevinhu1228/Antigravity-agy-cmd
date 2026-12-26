package evidence

import (
	"testing"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/transcript"
)

func backgroundEvent() Object {
	return Classify(payload("run_command", Object{"CommandLine": "node --test"}, "Tool is running as a background task with task id: session/task-7"), 700, nil)[0]
}

// Use the real host envelope. Only the result after the task header is a
// receipt. stdout may contain copied exit-code banners or a partial log.
func taskTail(text string) Object {
	message := "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-10T05:29:00Z sender=session/task-7 priority=MESSAGE_PRIORITY_HIGH content=Task id \"session/task-7\" finished with result:\n" + text
	src := transcript.Source{Tail: transcript.Window{Status: "ok", Entries: []transcript.Entry{
		{Step: Object{"step_index": 7, "type": "GENERIC", "status": "RUNNING", "content": "Tool is running as a background task with task id: session/task-7"}},
		{Step: Object{"step_index": 9, "type": "SYSTEM_MESSAGE", "source": "SYSTEM", "content": message}},
	}}}
	return src.Inspect("")
}

func TestBackgroundRolloverKeepsGap(t *testing.T) {
	events := []Object{backgroundEvent()}
	for _, sample := range []struct {
		name             string
		tail             Object
		unknown, outside int
	}{
		{"visible", Object{"stepsByIndex": Object{"7": Object{"status": "RUNNING"}}}, 0, 0},
		{"waiting", nil, 0, 0},
		{"rolled past", Object{"truncated": true}, 0, 1},
		{"unreadable", Object{"truncated": true, "adapter": Object{"states": Object{"toolReceipts": "unknown"}}}, 1, 0},
	} {
		got := Reconcile(events, sample.tail, nil)
		if got.Unknown != sample.unknown || got.OutOfWindow != sample.outside || len(got.Events) != 0 {
			t.Errorf("%s: %+v", sample.name, got)
		}
	}
	resolved := Reconcile(events, taskTail("Command exited with code 0."), nil)
	got := Reconcile(events, Object{"truncated": true}, resolved.Cache)
	if got.OutOfWindow != 0 || got.Unknown != 0 || got.Changed || len(got.Events) != 1 || got.Events[0]["terminal"] != true {
		t.Fatal(got)
	}
}

func TestBackgroundFailureIsStickyForOneStep(t *testing.T) {
	raw := payload("run_command", Object{"CommandLine": "node --test"}, "Command exited with code 1.\nAssertionError: failed")
	raw["stepIdx"] = 7
	failed := Classify(raw, 700, nil)[0]
	cached := Reconcile([]Object{backgroundEvent()}, taskTail("Command exited with code 1.\nAssertionError: failed"), nil).Cache
	cachedPass := Reconcile([]Object{backgroundEvent()}, taskTail("Command exited with code 0."), nil).Cache
	for _, sample := range []struct {
		name                  string
		event, previous, tail Object
	}{
		{"incomplete task", failed, nil, taskTail("output truncated")},
		{"same-step success", failed, nil, taskTail("Command exited with code 0.")},
		{"stale running step", failed, nil, Object{"stepsByIndex": Object{"7": Object{"status": "RUNNING"}}}},
		{"partial task after cached failure", backgroundEvent(), cached, taskTail("log:\nCommand exited with code 0.")},
		{"late success after cached failure", backgroundEvent(), cached, taskTail("Command exited with code 0.")},
		{"running after cached failure", backgroundEvent(), cached, Object{"stepsByIndex": Object{"7": Object{"status": "RUNNING"}}}},
		{"late failure after cached success", failed, cachedPass, nil},
	} {
		t.Run(sample.name, func(t *testing.T) {
			events := []Object{sample.event}
			first := Reconcile(events, sample.tail, sample.previous)
			replay := Reconcile(events, nil, first.Cache)
			for _, result := range []Resolved{first, replay} {
				if len(result.Events) != 1 {
					t.Fatalf("missing failure: %+v", result)
				}
				ev := result.Events[0]
				if ev["failed"] != true || ev["terminal"] != true || ev["failurePhase"] != "runtime" || ev["errSig"] != failed["errSig"] {
					t.Fatalf("lost receipt: %+v", ev)
				}
				if len(p.List(Analyze(result.Events, 0, -1)["unresolvedVerifyFailures"])) != 1 {
					t.Fatal("failed verification disappeared")
				}
				fresh := append(result.Events, line(10, "node --test", "", false))
				if len(p.List(Analyze(fresh, 0, -1)["unresolvedVerifyFailures"])) != 0 {
					t.Fatal("a newer full verification must be able to recover")
				}
			}
		})
	}
}

func TestBackgroundTaskNeedsTrustedTerminalHeader(t *testing.T) {
	events := []Object{backgroundEvent()}
	for _, sample := range []struct {
		text             string
		terminal, failed bool
	}{
		{"Duration: 37s\nCommand exited with code 0.\n\nCommand output:\nok", true, false},
		{"The tool's output was truncated due to being too long.\n\nHere is a preview with the middle of the output truncated:\nDuration: 3m44s\nCommand exited with code 0.\n\nCommand output:\nPASS", true, false},
		{"Command exited with code 1.\n\nCommand output:\nCommand exited with code 0.", true, true},
		{"Command output:\nnot ok 1\nCommand exited with code 0.", false, false},
		{"Command exited with code 0oops", false, false},
		{"message cut off", false, false},
	} {
		first := Reconcile(events, taskTail(sample.text), nil)
		replay := Reconcile(events, nil, first.Cache)
		for _, got := range []Resolved{first, replay} {
			if len(got.Events) != 1 || got.Events[0]["terminal"] != sample.terminal || got.Events[0]["failed"] != sample.failed || (got.Unknown > 0) != !sample.terminal {
				t.Errorf("%q: %+v", sample.text, got)
			}
		}
	}
}

func TestBackgroundSameStepIsNotANewerPass(t *testing.T) {
	failed := line(7, "node --test", "", true)
	pass := line(7, "node --test", "", false)
	pass["ts"] = 710
	for _, late := range []bool{false, true} {
		pass["lateReceipt"] = late
		m := Analyze([]Object{failed, pass}, 0, -1)
		if len(p.List(m["unresolvedVerifyFailures"])) != 1 {
			t.Errorf("late=%v: same step cleared prior failure", late)
		}
	}
}

func TestBackgroundNonterminalFailureCannotBecomeSuccess(t *testing.T) {
	ev := Object{"kind": "cmd", "tool": "run_command", "stepIdx": 7, "isVerify": true, "cmd": "node --test", "failed": true, "errSig": "AssertionError: broken"}
	for _, body := range []string{"truncated log", "Command exited with code 0."} {
		first := Reconcile([]Object{ev}, taskTail(body), nil)
		for _, got := range []Resolved{first, Reconcile([]Object{ev}, nil, first.Cache)} {
			if len(got.Events) != 1 || got.Events[0]["failed"] != true || got.Events[0]["errSig"] != ev["errSig"] || got.Events[0]["terminal"] == true {
				t.Errorf("%q: %+v", body, got)
			}
		}
	}
}

func TestBackgroundExplicitStepErrorTakesPriority(t *testing.T) {
	tail := taskTail("Command exited with code 0.")
	tail["stepsByIndex"] = Object{"7": Object{"status": "ERROR", "error": "command failed: AssertionError"}}
	got := Reconcile([]Object{backgroundEvent()}, tail, nil)
	if len(got.Events) != 1 || got.Events[0]["failed"] != true || got.Events[0]["errSig"] != "command failed: AssertionError" {
		t.Fatal(got)
	}
}

func TestBackgroundTerminalStepFailureSurvivesContradictoryTask(t *testing.T) {
	for _, task := range []string{"message cut off", "Command exited with code 0."} {
		tail := taskTail(task)
		tail["stepsByIndex"] = Object{"7": Object{"status": "DONE", "content": "Command exited with code 1.\nAssertionError"}}
		got := Reconcile([]Object{backgroundEvent()}, tail, nil)
		if len(got.Events) != 1 || got.Events[0]["failed"] != true || got.Events[0]["failurePhase"] != "runtime" {
			t.Errorf("task %q hid the terminal step failure: %+v", task, got)
		}
	}
}

func TestLateUnindexedPassCannotCoverAnEdit(t *testing.T) {
	for _, row := range []struct {
		name, tool            string
		late, fail, uncertain bool
	}{
		{"late", "run_command", true, false, true},
		{"known failure", "run_command", true, true, false},
		{"on time", "run_command", false, false, false},
		{"paired inline", "apply_edits:verify", true, false, false},
	} {
		event := Object{"kind": "cmd", "tool": row.tool, "isVerify": true, "terminal": true, "lateReceipt": row.late, "failed": row.fail}
		if row.tool == "apply_edits:verify" {
			event["inlineBatch"] = "identified-batch"
		}
		got := Reconcile([]Object{event}, nil, nil)
		if got.Unordered != row.uncertain || len(got.Events) != 1 || got.Events[0]["failed"] != row.fail || got.Events[0]["terminal"] != !row.uncertain || (got.Events[0]["evidenceUnknown"] == true) != row.uncertain || event["terminal"] != true {
			t.Errorf("%s: %+v", row.name, got)
		}
	}
}
