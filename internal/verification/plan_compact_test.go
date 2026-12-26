package verification

import (
	"maps"
	"testing"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

func TestCarryPlanPreservesUnresolvedChecksAndRestrictions(t *testing.T) {
	const key = "approved:12"
	plan := Object{
		"key": key, "wroteSource": true, "reminded": true, "skipReview": true, "delegationProhibited": true, "modelSwitchProhibited": true,
		"requested": Object{"scope": "a", "command": "pnpm test"},
		"scopes": Object{
			"a": Object{"editStep": 120, "declared": "pnpm test", "checks": Object{"npm test": Object{"step": 121, "passed": false, "known": true}}},
			"b": Object{"editStep": 120, "declared": "pnpm test", "checks": Object{"npm test": Object{"step": 119, "passed": true, "known": true}}},
			"c": Object{"editStep": 120, "declared": "pnpm test", "checks": Object{"npm test": Object{"step": 121, "passed": true, "known": true}}},
			"d": Object{"editStep": 120, "checks": Object{"npm test": Object{"step": 118, "known": true, "passed": true}}},
		},
	}
	before := asJSON(t, plan)
	next := CarryPlanAcrossCompact(plan)
	if next == nil || next["key"] != key || next["reminded"] != false || next["carriedAcrossCompact"] != true || next["skipReview"] != true || next["delegationProhibited"] != true || next["modelSwitchProhibited"] != true {
		t.Fatalf("lost approval or restrictions: %v", next)
	}
	checkEqual(t, next["requested"], plan["requested"])
	if asJSON(t, plan) != before || p.At(next, "scopes", "c") != nil || p.At(next, "scopes", "b", "checks", "npm test") != nil {
		t.Fatal("mutated original, kept a settled scope or granted stale evidence")
	}
	want := []Object{{"dir": "a", "command": "pnpm test", "failed": true}, {"dir": "b", "command": "pnpm test", "failed": false}, {"dir": "d", "command": "npm test", "failed": false}}
	checkEqual(t, PendingPlanChecks(next), want)
	checkEqual(t, CarryPlanAcrossCompact(p.Parse([]byte(asJSON(t, next)))), next)
	receipt := func(dir string, step int, extra Object) Object {
		ev := Object{"kind": "cmd", "stepIdx": step, "terminal": true, "planEvidence": Object{"key": key, "checked": Object{"scope": dir, "command": "npm test"}}}
		maps.Copy(ev, extra)
		return ev
	}
	for _, extra := range []Object{{"pending": true}, {"backgroundRunning": true}, {"isFakeGreen": true}, {"terminal": false}} {
		checkEqual(t, PendingPlanChecks(AdvancePlan(next, []Object{receipt("a", 1, extra)})), want)
	}
	foreign := receipt("a", 1, nil)
	p.Obj(foreign["planEvidence"])["key"] = "other-plan"
	checkEqual(t, PendingPlanChecks(AdvancePlan(next, []Object{foreign, receipt("other", 2, nil)})), want)
	step0 := AdvancePlan(next, []Object{receipt("a", 0, nil)})
	checkEqual(t, PendingPlanChecks(step0), want[1:])
	red := AdvancePlan(step0, []Object{receipt("b", 1, Object{"failed": true}), receipt("b", 1, nil)})
	if checks := PendingPlanChecks(red); len(checks) != 2 || checks[0]["failed"] != true {
		t.Fatalf("step reuse erased current failure: %v", red)
	}
	done := AdvancePlan(red, []Object{receipt("b", 2, nil), receipt("d", 3, nil)})
	if len(PendingPlanChecks(done)) != 0 || CarryPlanAcrossCompact(done) != nil {
		t.Fatalf("settled plan survived: %v", done)
	}
}

func TestCarryPlanUnattributedWritesAndWaiver(t *testing.T) {
	plan := Object{"key": "approved:6", "skipReview": true, "reminded": true, "unattributedWrites": []Object{
		{"candidateScopes": []string{"a", "b"}, "writtenCount": 1, "order": Object{"stepIdx": 7, "ts": 44, "sub": 0}},
	}}
	next := CarryPlanAcrossCompact(plan)
	if next == nil || next["wroteSource"] == true || next["reminded"] != false {
		t.Fatalf("unattributed write lost or misreported: %v", next)
	}
	reused := Object{"kind": "edit", "stepIdx": 7, "planEvidence": Object{"key": plan["key"]}}
	after := AdvancePlan(next, []Object{reused})
	checkEqual(t, after["unattributedWrites"], []Object{
		{"candidateScopes": []string{"a", "b"}, "writtenCount": 1, "order": Object{"stepIdx": nil, "ts": 44, "sub": 0}},
	})
	for _, flag := range []string{"skipCheck", "reviewOnly"} {
		other := maps.Clone(plan)
		other[flag] = true
		if CarryPlanAcrossCompact(other) != nil {
			t.Fatalf("override ignored: %v", flag)
		}
	}
	if CarryPlanAcrossCompact(nil) != nil || CarryPlanAcrossCompact(newGate()) != nil {
		t.Fatal("empty plan carried")
	}
}
