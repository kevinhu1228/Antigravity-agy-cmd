package verification

import (
	"encoding/json"
	"testing"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

func asJSON(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func checkEqual(t *testing.T, got, want any) {
	t.Helper()
	if a, b := asJSON(t, got), asJSON(t, want); a != b {
		t.Fatalf("got %s\nwant %s", a, b)
	}
}

func newGate() Object { return Object{"key": "turn:1", "scopes": Object{}} }
func eventEdit(idx, ts any, dir, cmd, family string) Object {
	ed := Object{"scope": dir, "root": dir, "command": cmd, "family": family}
	return Object{"stepIdx": idx, "ts": ts, "kind": "edit", "applied": true, "deliveryEvidence": Object{"key": "turn:1", "wroteSource": true, "edited": []Object{ed}}}
}
func eventCheck(idx, ts any, dir, cmd string, success bool) Object {
	entry := Object{"runDir": dir, "root": dir, "autoKey": AutoCheckCanonicalKey(cmd), "segments": []string{cmd}}
	return Object{"kind": "cmd", "stepIdx": idx, "ts": ts, "terminal": true, "failed": !success, "deliveryEvidence": Object{"key": "turn:1", "checked": []Object{entry}}}
}

func TestDispatchOrderAndReplay(t *testing.T) {
	// Host step indexes and clock times are partial orders. A late background
	// receipt uses dispatch time, never completion time.
	edit := func(i, ts any) Object { return eventEdit(i, ts, "pkg", "npm test", "node") }
	pass := func(i, ts any) Object { return eventCheck(i, ts, "pkg", "npm test", true) }
	fail := func(i, ts any) Object { return eventCheck(i, ts, "pkg", "npm test", false) }
	inline := func(batch string) Object {
		ev := pass(nil, 30)
		ev["tool"] = "apply_edits:verify"
		ev["inlineBatch"] = batch
		return ev
	}
	inlineEdit := edit(nil, 30)
	inlineEdit["inlineBatch"] = "batch"
	for _, tc := range []struct {
		name   string
		events []Object
		want   string
	}{
		{"delayed background", []Object{pass(3, 10), edit(nil, 20)}, "pending"},
		{"unknown order", []Object{edit(nil, 10), pass(5, 10)}, "pending"},
		{"no clock", []Object{edit(1, nil), edit(nil, 20), pass(nil, 30)}, "pending"},
		{"covers both", []Object{edit(1, nil), edit(nil, 20), pass(3, 30)}, "passed"},
		{"reversed clocks", []Object{edit(1, 30), edit(2, 10), pass(nil, 20)}, "pending"},
		{"reversed but covered", []Object{edit(1, 30), edit(2, 10), pass(3, 5)}, "passed"},
		{"reversed but covered by clock", []Object{edit(1, 30), edit(2, 10), pass(nil, 31)}, "passed"},
		{"failure beats tie", []Object{edit(1, 1), fail(4, 20), pass(nil, 20)}, "failed"},
		{"failure beats replayed pass", []Object{edit(1, 1), pass(4, 20), fail(4, 20)}, "failed"},
		{"known rerun", []Object{edit(1, 1), fail(4, 20), pass(5, 21)}, "passed"},
		{"inline", []Object{inlineEdit, inline("batch")}, "passed"},
		{"different batch", []Object{inlineEdit, inline("other")}, "pending"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for _, custom := range []string{"", "npm test"} {
				original := newGate()
				got := AdvanceDeliveryGate(original, tc.events, custom)
				checkEqual(t, original, newGate())
				roundtrip := p.Parse([]byte(asJSON(t, got)))
				checkEqual(t, AdvanceDeliveryGate(roundtrip, tc.events, custom), got)
				status := EvaluateDeliveryGateStatus(got, custom)
				if (status["allPassed"] == true) != (tc.want == "passed") || (len(p.List(status["failedChecks"])) > 0) != (tc.want == "failed") {
					t.Fatalf("custom %q status %s; want %s", custom, asJSON(t, status), tc.want)
				}
			}
		})
	}
}

func TestLegacyOrder(t *testing.T) {
	legacy := Object{"wroteSource": true, "scopes": Object{"a": Object{"dir": "a", "editStep": 1, "declared": "npm test", "autoChecks": Object{"node:test": Object{"step": 2, "passed": true}}}}}
	if EvaluateDeliveryGateStatus(legacy, "")["allPassed"] != true {
		t.Fatal("lost legacy pass")
	}
	for _, tc := range []struct {
		a, b any
		cmp  int
		ok   bool
	}{
		{nil, 2, 0, false}, {1, 2, -1, true}, {1.5, 2, 0, false}, {-1, 1, 0, false},
		{int64(1700000000000005), int64(1700000000000021), 0, false},
		{int64(1700000000001005), int64(1700000000000021), 1, true},
		{Object{"stepIdx": 1, "sub": 0}, Object{"ts": 50, "sub": 0}, 0, false},
	} {
		if got, ok := CompareDeliveryOrder(tc.a, tc.b); ok != tc.ok || got != tc.cmp {
			t.Errorf("compare(%v,%v) = %d,%v", tc.a, tc.b, got, ok)
		}
	}
}

func TestGateCompactPreservesBothPassedAndFailedObligations(t *testing.T) {
	for _, custom := range []string{"", "npm test && pytest"} {
		events := []Object{eventEdit(1, 20, "pkg", "npm test", "node"), eventEdit(2, 20, "pkg", "pytest", "python"), eventCheck(3, 20, "pkg", "npm test", true), eventCheck(4, 20, "pkg", "pytest", false)}
		before := AdvanceDeliveryGate(newGate(), events, custom)
		after := CarryDeliveryGateAcrossCompact(before, custom, 22)
		checkEqual(t, EvaluateDeliveryGateStatus(after, custom), EvaluateDeliveryGateStatus(before, custom))
		if len(p.List(EvaluateDeliveryGateStatus(after, custom)["failedChecks"])) != 1 {
			t.Fatalf("failure erased: %v", after)
		}
		checkEqual(t, after["progressOrders"], []any{})
		next := AdvanceDeliveryGate(after, []Object{eventCheck(1, 23, "pkg", "pytest", true)}, custom)
		if EvaluateDeliveryGateStatus(next, custom)["allPassed"] != true || CarryDeliveryGateAcrossCompact(next, custom, 25) != nil {
			t.Fatal(asJSON(t, next))
		}
		dirty := AdvanceDeliveryGate(next, []Object{eventEdit(2, 25, "pkg", "npm test", "node")}, custom)
		if EvaluateDeliveryGateStatus(dirty, custom)["allPassed"] == true {
			t.Fatal("pre-compact pass authorized later edits")
		}
	}
}

func TestRunChecksPartialAndAmbiguousLabels(t *testing.T) {
	gate := AdvanceDeliveryGate(newGate(), []Object{eventEdit(1, 1, "web", "npm test", "node"), eventEdit(1, 1, "api", "pytest", "python")}, "")
	labels := []Object{{"runDir": "web", "checkLabel": "web", "autoKey": "node:test"}, {"runDir": "api", "checkLabel": "api", "autoKey": "python:pytest"}}
	batch := Object{"kind": "cmd", "stepIdx": 2, "tool": "run_checks", "terminal": true, "failed": true, "passedLabels": []string{"Web [exit 0] (20ms)"}, "failedLabels": []string{"API — failed"}, "deliveryEvidence": Object{"key": "turn:1", "checked": labels}}
	next := AdvanceDeliveryGate(gate, []Object{batch}, "")
	st := EvaluateDeliveryGateStatus(next, "")
	if len(p.List(st["pendingChecks"])) != 0 || len(p.List(st["failedChecks"])) != 1 {
		t.Fatal(st)
	}
	batch["failedLabels"] = []string{"Web", "API"}
	next = AdvanceDeliveryGate(gate, []Object{batch}, "")
	st = EvaluateDeliveryGateStatus(next, "")
	if len(p.List(st["pendingChecks"])) != 1 || len(p.List(st["failedChecks"])) != 1 {
		t.Fatal(st)
	}
	batch["failedLabels"] = nil
	batch["passedLabels"] = nil
	labels[0]["isChain"] = true
	labels[1]["isChain"] = true
	next = AdvanceDeliveryGate(gate, []Object{batch}, "")
	if len(p.List(EvaluateDeliveryGateStatus(next, "")["pendingChecks"])) != 2 {
		t.Fatal("short-circuit inferred segment")
	}
}

func FuzzReceiptOrder(f *testing.F) {
	f.Add(int64(2), int64(3), int64(500), int64(10))
	f.Add(int64(-1), int64(0), int64(11), int64(11))
	f.Fuzz(func(t *testing.T, a, b, ta, tb int64) {
		left := DeliveryEventOrder(Object{"stepIdx": a, "ts": ta})
		right := DeliveryEventOrder(Object{"stepIdx": b, "ts": tb})
		ab, ok1 := CompareDeliveryOrder(left, right)
		ba, ok2 := CompareDeliveryOrder(right, left)
		if ab != -ba || ok1 != ok2 {
			t.Fatalf("asymmetric order %v and %v", left, right)
		}
		if (a < 0 || b < 0) && ta == tb && ok1 {
			t.Fatal("equal clocks cannot resolve missing host index")
		}
	})
}
