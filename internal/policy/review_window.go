package policy

import p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"

func readable(tail Object) bool {
	return tail != nil && !p.OneOf(p.Str(p.At(tail, "adapter", "readStatus")), "missing", "unreadable", "malformed", "truncated_empty")
}
func reviewReadable(tail Object) bool {
	return readable(tail) && p.At(tail, "adapter", "readStatus") != "empty"
}
func has(d Object, keys ...string) bool {
	for _, key := range keys {
		if _, ok := d[key]; ok {
			return true
		}
	}
	return false
}

// lastReview returns the last eligible dispatch. If a rolled window lost all
// anchors, the caller must distinguish that from a known empty window.
func lastReview(d, tail Object) (Object, bool) {
	if !reviewReadable(tail) {
		return nil, false
	}
	valid, explicit := d["reviewRequestedBaselineValid"].(bool)
	if !explicit {
		if !has(d, "reviewRequestedResearchCount", "reviewRequestedLatestResearchStep", "reviewRequestedLatestResearchKey") {
			return nil, false
		}
		valid = true
	}
	lower := p.Int(d["reviewRequestedMinStep"], -1)
	base := p.Int(d["reviewRequestedLatestResearchStep"], -1)
	ref := p.Int(p.At(d, "requestRef", "stepIdx"), stepKey(str(d, "requestStepKey")))
	rolled := on(tail, "tailRolledOverWithoutUserInput")
	if rolled && lower < 0 && base < 0 && ref < 0 {
		return nil, false
	}
	prev, cur := str(d, "reviewRequestedUserInputKey"), str(tail, "latestUserInputKey")
	user := stepKey(cur)
	newTurn := cur != "" && prev != "" && cur != prev
	count, key := num(d, "reviewRequestedResearchCount"), str(d, "reviewRequestedLatestResearchKey")
	_, carried := d["carriedAcrossCompact"].(bool)
	all := p.Objects(tail["researchDispatchesSinceUserInput"])
	for i := len(all) - 1; i >= 0; i-- {
		dispatch := all[i]
		if on(dispatch, "hookDenied") {
			continue
		}
		step := p.Int(dispatch["stepIdx"], -1)
		if rolled {
			if step > ref && (base >= 0 && step > base || base < 0 && step >= lower) {
				return dispatch, true
			}
			continue
		}
		if step >= 0 && step <= user {
			continue
		}
		var ok bool
		switch {
		case !valid && lower >= 0:
			ok = step >= lower
		case !valid:
			ok = base >= 0 && step > base || carried && i >= count
		case step >= 0 && base >= 0:
			ok = step > base
		case step >= 0 && lower >= 0:
			ok = step >= lower
		default:
			ok = (newTurn || i >= count) && (key == "" || str(dispatch, "stepKey") != key)
		}
		if ok {
			return dispatch, true
		}
	}
	return nil, true
}
func reviewBaseline(tail Object, events []Object, initial int) Object {
	valid := reviewReadable(tail) && !on(tail, "tailRolledOverWithoutUserInput")
	d := Object{"reviewRequestedBaselineValid": valid}
	if initial < 0 {
		for _, ev := range events {
			if n := p.Int(ev["stepIdx"], -1); n >= 0 {
				initial = max(initial, n+1)
			}
		}
	}
	if initial >= 0 {
		d["reviewRequestedMinStep"] = initial
	}
	if valid {
		d["reviewRequestedUserInputKey"] = str(tail, "latestUserInputKey")
		d["reviewRequestedResearchCount"] = max(0, num(tail, "researchInvokeCountSinceUserInput"))
		d["reviewRequestedLatestResearchStep"] = nullableStep(p.Int(tail["latestResearchInvokeStep"], -1))
		d["reviewRequestedLatestResearchKey"] = str(tail, "latestResearchInvokeKey")
	}
	return d
}
func carryReview(d Object) Object {
	if d == nil || on(d, "skipReview") || on(d, "reviewCompleted") || str(d, "reviewStatus") == "passed" || !on(d, "wroteSource") && !on(d, "armed") {
		return nil
	}
	state := "idle"
	if on(d, "reviewRequested") {
		state = "requested"
	}
	return copyWith(d, Object{
		"carriedAcrossCompact": true, "reviewReminded": false, "reviewCompleted": false, "reviewStatus": state,
		"reviewRequestedBaselineValid": false, "reviewRequestedMinStep": nil, "reviewRequestedUserInputKey": "",
		"reviewRequestedResearchCount": 0, "reviewRequestedLatestResearchStep": nil, "reviewRequestedLatestResearchKey": "",
		"reviewedDispatchStep": nil, "reviewedDispatchTs": 0, "reviewedEditStep": nil, "reviewedEditTs": 0,
		"requestRecoveryFailed": false, "dispatchSnapshots": Object{}, "lastDispatchSnap": nil,
		"dispatchedStepIdx": nil, "targetSubagentId": "", "lastReplyStepKey": "",
	})
}
