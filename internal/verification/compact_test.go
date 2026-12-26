package verification

import (
	"fmt"
	"path/filepath"
	"testing"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

func TestLegacyDeclaredCommandAfterCompact(t *testing.T) {
	old := Object{"family": "node", "kind": "npm_script", "script": "test", "display": "npm test"}
	order := Object{"stepIdx": nil, "ts": 1000, "sub": 0}
	for _, nested := range []bool{false, true} {
		scope := Object{"dir": "pkg", "root": "pkg", "editOrder": order}
		if nested {
			scope["obligations"] = Object{"node:test": Object{"family": "node", "declared": old, "editOrder": order}}
		} else {
			scope["declared"] = old
		}
		gate := Object{"key": "turn:1", "wroteSource": true, "carriedAcrossCompact": true, "scopes": Object{"pkg": scope}}
		status := EvaluateDeliveryGateStatus(gate, "")
		items := p.Objects(status["pendingChecks"])
		if status["allPassed"] == true || len(items) != 1 || items[0]["command"] != "npm test" {
			t.Fatalf("legacy command was ignored or rendered incorrectly: %v", status)
		}
		red := AdvanceDeliveryGate(gate, []Object{eventCheck(2, 1200, "pkg", "npm test", false)}, "")
		next := CarryDeliveryGateAcrossCompact(red, "", 1300)
		if len(p.Objects(EvaluateDeliveryGateStatus(next, "")["failedChecks"])) != 1 {
			t.Fatalf("legacy failure lost: %v", next)
		}
		clean := AdvanceDeliveryGate(next, []Object{eventCheck(1, 1500, "pkg", "npm test", true)}, "")
		if EvaluateDeliveryGateStatus(clean, "")["allPassed"] != true {
			t.Fatalf("legacy obligation could not be cleared: %v", clean)
		}
	}
}

func TestLateEditBoundaryExpiresOnCompact(t *testing.T) {
	const command = "npm test"
	for _, custom := range []string{"", command} {
		edit := eventEdit(nil, 10, "pkg", command, "node")
		edit["minVerifyStep"] = 14
		for _, oldPass := range []bool{false, true} {
			before := AdvanceDeliveryGate(newGate(), []Object{eventCheck(13, 20, "pkg", command, true), edit}, custom)
			if oldPass {
				before = AdvanceDeliveryGate(before, []Object{eventCheck(14, 30, "pkg", command, true)}, custom)
			}
			after := CarryDeliveryGateAcrossCompact(before, custom, 100)
			if ok := EvaluateDeliveryGateStatus(after, custom)["allPassed"] == true; ok != oldPass {
				t.Errorf("custom=%q changed prior coverage from %t to %t", custom, oldPass, ok)
			}
			after = AdvanceDeliveryGate(after, []Object{eventCheck(0, 110, "pkg", command, true)}, custom)
			if EvaluateDeliveryGateStatus(after, custom)["allPassed"] != true {
				t.Errorf("custom=%q real rerun under new clock must satisfy obligation", custom)
			}
		}
	}
}

func TestFailureRequiresNewDispatch(t *testing.T) {
	const cmd = "npm test"
	check := func(i, ts any, pass bool) Object { return eventCheck(i, ts, "pkg", cmd, pass) }
	for _, tc := range []struct {
		name   string
		events []Object
	}{
		{"duplicate callback", []Object{check(4, 10, false), check(4, 11, true)}},
		{"late completion", []Object{check(4, 10, false), check(3, 30, true)}},
		{"tied clock", []Object{check(4, 10, false), check(nil, 10, true)}},
		{"missing clock", []Object{check(4, nil, false), check(nil, 20, true)}},
		{"indexed clock reversal", []Object{check(4, 30, false), check(5, 10, false), check(nil, 20, true)}},
		{"partially indexed", []Object{check(nil, 15, false), check(4, 20, false), check(5, 10, true)}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for _, custom := range []string{"", cmd} {
				for _, reverse := range []bool{false, true} {
					state := AdvanceDeliveryGate(newGate(), []Object{eventEdit(1, 1, "pkg", cmd, "node")}, custom)
					for i := range tc.events {
						j := i
						if reverse {
							j = len(tc.events) - 1 - i
						}
						state = AdvanceDeliveryGate(state, []Object{tc.events[j]}, custom)
					}
					requireFailure := func(state Object) {
						t.Helper()
						status := EvaluateDeliveryGateStatus(state, custom)
						if status["allPassed"] == true || len(p.Objects(status["failedChecks"])) != 1 {
							t.Fatalf("custom=%q reverse=%v lost failure: %s", custom, reverse, asJSON(t, state))
						}
					}
					requireFailure(state)
					carried := CarryDeliveryGateAcrossCompact(p.Parse([]byte(asJSON(t, state))), custom, 40)
					requireFailure(carried)
					for _, flag := range []string{"pending", "backgroundRunning", "isFakeGreen", "terminal"} {
						pass := check(1, 41, true)
						pass[flag] = flag != "terminal"
						requireFailure(AdvanceDeliveryGate(carried, []Object{pass}, custom))
					}
					recovered := AdvanceDeliveryGate(carried, []Object{check(1, 41, true)}, custom)
					if EvaluateDeliveryGateStatus(recovered, custom)["allPassed"] != true {
						t.Fatalf("a proven post-compact pass did not clear %q: %s", custom, asJSON(t, recovered))
					}
				}
			}
		})
	}
}

func TestEarlierPassCannotOverrideNewerIndexedFailure(t *testing.T) {
	const cmd = "npm test"
	// The aggregate first held a clock-only pass. A later indexed pass
	// supersedes it. The failing successor's wall clock happens to run behind.
	for _, custom := range []string{"", cmd} {
		events := []Object{eventEdit(1, 1, "pkg", cmd, "node"), eventCheck(nil, 10, "pkg", cmd, true),
			eventCheck(4, 20, "pkg", cmd, true), eventCheck(5, 5, "pkg", cmd, false)}
		state := AdvanceDeliveryGate(newGate(), events, custom)
		if len(p.Objects(EvaluateDeliveryGateStatus(state, custom)["failedChecks"])) != 1 {
			t.Fatalf("obsolete pass suppressed indexed failure: %v", state)
		}
	}
}

func TestReceiptCacheNeverEvictsAnActiveFailure(t *testing.T) {
	const cmd = "npm test"
	events := []Object{eventEdit(1, 1, "pkg", cmd, "node"), eventCheck(2, 2, "pkg", cmd, false)}
	for i := 3; i < 50; i++ {
		events = append(events, eventCheck(i, i, fmt.Sprintf("other-%d", i), cmd, true))
	}
	next := AdvanceDeliveryGate(newGate(), events, cmd)
	if len(p.Obj(next["customReceipts"])) != 32 || len(p.Objects(EvaluateDeliveryGateStatus(next, cmd)["failedChecks"])) != 1 {
		t.Fatal("unrelated work displaced a required failed check")
	}
}

func TestReceiptOrderingSmallModel(t *testing.T) {
	// Exhaust all 12^3 action histories: indexed/clock-only, clocks that
	// can tie or run backwards, and both outcomes. This reference rule is
	// deliberately independent of the production comparator and frontier.
	type event struct {
		step, clock int
		pass        bool
	}
	receipt := func(e event) Object {
		var idx any
		if e.step != 0 {
			idx = e.step
		}
		return Object{"order": Object{"stepIdx": idx, "sub": 0, "ts": e.clock}, "passed": e.pass}
	}
	var choices []event
	for step := 0; step <= 2; step++ {
		for clock := 2; clock <= 3; clock++ {
			choices = append(choices, event{step, clock, true}, event{step, clock, false})
		}
	}
	edits := []Object{{"stepIdx": 0, "ts": 1, "sub": 0}}
	for _, a := range choices {
		for _, b := range choices {
			for _, c := range choices {
				history := []event{a, b, c}
				var result Object
				for _, ev := range history {
					result = mergeReceipt(result, receipt(ev))
				}
				for _, failure := range history {
					if failure.pass {
						continue
					}
					covered := false
					for _, success := range history {
						if !success.pass {
							continue
						}
						later := success.clock > failure.clock
						if success.step != 0 && failure.step != 0 {
							later = success.step > failure.step
						}
						covered = covered || later
					}
					if !covered && receiptStatus(result, edits) != failed {
						t.Fatalf("lost failure for %v: %v", history, result)
					}
				}
				if receiptStatus(mergeReceipt(result, receipt(event{3, 4, true})), edits) != passed {
					t.Fatalf("a proven rerun could not recover from %v", history)
				}
			}
		}
	}
}

func TestCompactStoresUniformSharedChecksOnce(t *testing.T) {
	root := t.TempDir()
	const chain = "npm test && pytest"
	var events []Object
	for i := 1; i <= 6; i++ {
		dir := filepath.Join(root, fmt.Sprintf("pkg-%d", i))
		edit := eventEdit(i, i, dir, "npm test", "node")
		p.Objects(p.At(edit, "deliveryEvidence", "edited"))[0]["root"] = root
		events = append(events, edit)
	}
	events = append(events, eventCheck(7, 7, root, "npm test", true))
	before := AdvanceDeliveryGate(newGate(), events, chain)
	carried := CarryDeliveryGateAcrossCompact(before, chain, 10)
	checkEqual(t, EvaluateDeliveryGateStatus(carried, chain), EvaluateDeliveryGateStatus(before, chain))
	if n := len(p.Obj(carried["customReceipts"])); n != 1 {
		t.Fatalf("one shared root receipt expanded to %d records", n)
	}
	clean := AdvanceDeliveryGate(carried, []Object{eventCheck(1, 11, root, "pytest", true)}, chain)
	if EvaluateDeliveryGateStatus(clean, chain)["allPassed"] != true {
		t.Fatal(clean)
	}
}

func TestCompactKeepsSharedRootPassWithoutMaskingFailedSibling(t *testing.T) {
	root := t.TempDir()
	a, b := filepath.Join(root, "a"), filepath.Join(root, "b")
	const cmd = "npm test"
	edit := func(idx int, dir string) Object {
		ev := eventEdit(idx, idx, dir, cmd, "node")
		p.Objects(p.At(ev, "deliveryEvidence", "edited"))[0]["root"] = root
		return ev
	}
	for _, events := range [][]Object{
		{edit(1, a), edit(2, b), eventCheck(3, 3, root, cmd, true), eventCheck(4, 4, b, cmd, false)},
		{edit(1, a), eventCheck(2, 2, root, cmd, true), edit(3, b)},
	} {
		before := AdvanceDeliveryGate(newGate(), events, cmd)
		after := CarryDeliveryGateAcrossCompact(before, cmd, 10)
		checkEqual(t, EvaluateDeliveryGateStatus(after, cmd), EvaluateDeliveryGateStatus(before, cmd))
		fixed := AdvanceDeliveryGate(after, []Object{eventCheck(1, 11, b, cmd, true)}, cmd)
		if EvaluateDeliveryGateStatus(fixed, cmd)["allPassed"] != true {
			t.Fatalf("sibling was asked to repeat a proven check: %v", fixed)
		}
	}
}

func TestCompactNestedRootsDoNotWidenChecks(t *testing.T) {
	const cmd = "npm test"
	root := t.TempDir()
	a := filepath.Join(root, "a")
	b := filepath.Join(a, "b")
	outer := eventEdit(1, 7, a, cmd, "node")
	inner := eventEdit(3, 7, b, cmd, "node")
	p.Objects(p.At(outer, "deliveryEvidence", "edited"))[0]["root"] = root
	p.Objects(p.At(inner, "deliveryEvidence", "edited"))[0]["root"] = a
	before := AdvanceDeliveryGate(newGate(), []Object{outer, eventCheck(2, 7, a, cmd, true), inner}, cmd)
	carried := CarryDeliveryGateAcrossCompact(before, cmd, 10)
	checkEqual(t, EvaluateDeliveryGateStatus(carried, cmd), EvaluateDeliveryGateStatus(before, cmd))
}

func TestCompactHonorsRequestedAndAutomaticCommandsTogether(t *testing.T) {
	for _, requested := range []string{"npm run lint", "npm test && npm run lint"} {
		gate := newGate()
		gate["requested"] = Object{"scope": "a", "command": requested}
		events := []Object{
			eventEdit(1, 1, "a", "npm test", "node"), eventEdit(2, 2, "b", "pytest", "python"),
			eventCheck(3, 3, "a", "npm test", true), eventCheck(4, 4, "a", "npm run lint", false), eventCheck(5, 5, "b", "pytest", false),
		}
		before := AdvanceDeliveryGate(gate, events, "")
		carried := CarryDeliveryGateAcrossCompact(before, "", 10)
		checkEqual(t, EvaluateDeliveryGateStatus(carried, ""), EvaluateDeliveryGateStatus(before, ""))
		wrong := AdvanceDeliveryGate(carried, []Object{eventCheck(1, 11, "b", "npm run lint", true), eventCheck(2, 12, "b", "pytest -k foo", true)}, "")
		if len(p.Objects(EvaluateDeliveryGateStatus(wrong, "")["failedChecks"])) != 2 {
			t.Fatalf("different or filtered command cleared a failure: %s", asJSON(t, wrong))
		}
		fixed := AdvanceDeliveryGate(wrong, []Object{eventCheck(3, 13, "a", "npm run lint", true), eventCheck(4, 14, "b", "pytest", true)}, "")
		if EvaluateDeliveryGateStatus(fixed, "")["allPassed"] != true {
			t.Fatalf("proper rerun could not clear %q: %s", requested, asJSON(t, fixed))
		}
	}
}
