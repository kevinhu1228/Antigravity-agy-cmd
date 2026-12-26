package evidence

import (
	"reflect"
	"testing"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

func TestResolvedReceiptsAreStable(t *testing.T) {
	ev := []Object{{"kind": "edit", "tool": "apply_edits", "stepIdx": 1, "ts": 10, "editPaths": []string{"x/a.go", "z/b.go"}, "pending": true, "hasVerify": true, "verifyCmd": "go test ./..."}}
	tx := Object{"stepsByIndex": Object{"1": Object{"content": "Partial edit applied (1/2 file(s) written)\nApplied:\n- x/a.go: updated\n\nVerify [FAIL]"}}, "plannerKeyByStepIdx": Object{"1": "step:0"}}
	a := Reconcile(ev, tx, nil)
	if len(a.Events) != 2 || !a.Changed || a.Events[1]["failed"] != true || len(p.List(a.Events[0]["editPaths"])) != 1 {
		t.Fatal(a)
	}
	b := Reconcile(ev, nil, a.Cache)
	if b.Changed || !reflect.DeepEqual(a.Events, b.Events) || ev[0]["pending"] != true {
		t.Fatal(a, b)
	}
}
func TestBlindSpotIsNotPass(t *testing.T) {
	e := Object{"kind": "cmd", "tool": "run_command", "stepIdx": 2, "pending": true, "isVerify": true}
	a := Reconcile([]Object{e}, Object{"truncated": true}, nil)
	if a.OutOfWindow != 1 || a.Events[0]["evidenceUnknown"] != true || a.Events[0]["terminal"] != false {
		t.Fatal(a)
	}
	e["backgroundRunning"] = true
	if v := Reconcile([]Object{e}, nil, nil); len(v.Events) > 0 {
		t.Error(v)
	}
	a = Reconcile([]Object{e}, Object{"taskResultsByStepIdx": Object{"2": Object{"text": "Command exited with code 1."}}}, nil)
	if len(a.Events) != 1 || a.Events[0]["failed"] != true || a.Events[0]["pending"] != false {
		t.Error(a)
	}
}
func TestKnownFailureSurvivesIncompleteResult(t *testing.T) {
	ev := []Object{{"kind": "cmd", "tool": "run_command", "failed": true, "errSig": "AssertionError: bug", "isVerify": true, "stepIdx": 3}}
	tx := Object{"stepsByIndex": Object{"3": Object{"status": "DONE", "content": "log truncated"}}}
	if c := Reconcile(ev, tx, nil); len(c.Events) != 1 || c.Events[0]["failed"] != true || c.Events[0]["errSig"] == "" {
		t.Error(c)
	}
}
