package policy

import (
	"github.com/zou172866/Antigravity-agy-cmd/internal/evidence"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

// A verdict belongs both to a specific request and to a version of the edited
// files. Step IDs and wall clock receipts are separate clocks.
type reviewState struct {
	ledger, dispatch, verdict Object
	state                     string
	changed                   bool
}

func (r *reviewState) mark(state string, fields Object) {
	r.state = state
	if state == str(r.ledger, "reviewStatus") && !on(r.ledger, "reviewCompleted") {
		if !p.OneOf(state, "fix_required", "insufficient_evidence") ||
			(r.ledger["lastVerdictSummary"] == fields["lastVerdictSummary"] && r.ledger["lastReplyStepKey"] == fields["lastReplyStepKey"]) {
			return
		}
	}
	r.changed = true
	r.ledger = copyWith(r.ledger, fields)
	r.ledger["reviewCompleted"], r.ledger["reviewStatus"] = state == "passed", state
}

type editClock struct {
	step          int
	ts, unstepped int64
}

func edits(facts Object) editClock {
	marks := obj(facts, "sourceEditWatermarks")
	latest := obj(marks, "stepped")
	edit := editClock{step: p.Int(facts["latestSourceEditStep"], -1), ts: i64(facts["latestSourceEditTs"]), unstepped: i64(marks["unsteppedTs"])}
	if edit.step < 0 && edit.unstepped == 0 {
		edit.unstepped = edit.ts
	}
	if latest != nil {
		edit.step = p.Int(latest["stepIdx"], -1)
		edit.ts = i64(latest["ts"])
	}
	return edit
}
func later(ts, a, b int64) bool { return a > 0 && ts > a || b > 0 && ts > b }
func (e editClock) after(step int, ts, edit int64) bool {
	return e.step >= 0 && (step >= 0 && e.step > step || step < 0 && later(e.ts, ts, edit)) ||
		e.unstepped > 0 && (ts == 0 && edit == 0 || later(e.unstepped, ts, edit))
}
func (c *Context) verificationFacts(events []Object, metrics Object) (Object, bool) {
	floor, step := c.auditFloor()
	check := !c.settings.GateEnabled() && on(metrics, "hasTurnEdit") && i64(metrics["latestVerifyPassTs"]) > 0
	facts, incomplete := evidence.AssessIntegrity(events, floor, step, c.cwd, check)
	return facts, incomplete && !editedAfterVerification(facts, metrics)
}

func editedAfterVerification(facts, metrics Object) bool {
	return edits(facts).after(p.Int(metrics["latestVerifyPassStep"], -1), i64(metrics["latestVerifyPassTs"]), 0)
}
func (r *reviewState) invalidate(e editClock) bool {
	d := r.ledger
	if on(d, "reviewReminded") && e.after(p.Int(d["reviewRemindedEditStep"], -1), i64(d["reviewRemindedEditTs"]), 0) {
		r.ledger = copyWith(d, Object{"reviewReminded": false, "reviewRemindedEditStep": nil, "reviewRemindedEditTs": 0,
			// Editing invalidates a reminder, not the turn's total allowance.
			"reviewReminderResets": num(d, "reviewReminderResets") + 1})
		r.changed = true
	}
	if !on(d, "reviewCompleted") && str(d, "reviewStatus") != "passed" {
		return true
	}
	step := p.Int(d["reviewedDispatchStep"], -1)
	if !e.after(step, i64(d["reviewedDispatchTs"]), i64(d["reviewedEditTs"])) {
		r.state = "passed"
		return false
	}
	next := Object{"reviewReminded": false, "reviewRequestedBaselineValid": false, "reviewRequestedLatestResearchStep": d["reviewRequestedLatestResearchStep"]}
	if step >= 0 {
		next["reviewRequestedLatestResearchStep"] = step
	}
	if e.step >= 0 {
		next["reviewRequestedMinStep"] = e.step + 1
	}
	r.mark("stale_after_edit", next)
	return true
}
func (r reviewState) dispatchTimes() (int64, int64) {
	id := str(r.dispatch, "toolCallId")
	snap := obj(obj(r.ledger, "dispatchSnapshots"), id)
	if id == "" || snap == nil {
		last := obj(r.ledger, "lastDispatchSnap")
		if other := str(last, "toolCallId"); id == "" || other == "" || id == other {
			snap = last
		}
	}
	ts := i64(r.dispatch["createdAtMs"])
	if ts == 0 {
		ts = i64(snap["dispatchTs"])
	}
	return ts, i64(snap["editTsAtDispatch"])
}
func review(ledger, tail, facts Object) reviewState {
	r := reviewState{ledger: ledger, state: "idle"}
	if !on(ledger, "reviewRequested") {
		return r
	}
	e := edits(facts)
	if !r.invalidate(e) {
		return r
	}
	active, known := lastReview(r.ledger, tail)
	lost := on(ledger, "requestRecoveryFailed") && !on(ledger, "hasApprovedPlanSpec")
	if active == nil {
		switch {
		case lost:
			r.mark("request_unrecoverable", nil)
		case !known:
			r.state = "unknown_transcript"
		case str(r.ledger, "reviewStatus") == "stale_after_edit":
			r.state = "stale_after_edit"
		default:
			r.state = "requested"
		}
		return r
	}
	r.dispatch = active
	ts, snap := r.dispatchTimes()
	step := p.Int(active["stepIdx"], -1)
	if (e.step >= 0 && step >= 0 && e.step > step) || (e.step >= 0 && step < 0 && later(e.ts, ts, snap)) || later(e.unstepped, ts, snap) {
		r.mark("stale_after_edit", nil)
		return r
	}
	if on(active, "failed") {
		r.mark("failed_service", nil)
		return r
	}
	target := ""
	if ids := p.TrimmedStrings(active["subagentIds"]); len(ids) > 0 {
		target = ids[0]
	}
	v := obj(active, "verdict")
	if v == nil {
		r.mark("awaiting_reply", Object{"dispatchedStepIdx": active["stepIdx"], "targetSubagentId": target})
		return r
	}
	r.verdict = v
	fields := Object{"targetSubagentId": p.First(active["replySubagentId"], target), "lastReplyStepKey": str(active, "replyStepKey")}
	switch status := str(v, "status"); status {
	case "pass":
		fields["lastVerdict"] = p.First(v["verdictRaw"], "通过")
		switch {
		case (e.step >= 0 && step < 0 || e.unstepped > 0) && ts == 0 && snap == 0:
			r.mark("unverified_version", fields)
		case lost:
			r.mark("request_unrecoverable", fields)
		default:
			delete(fields, "lastReplyStepKey")
			fields["reviewedDispatchStep"], fields["reviewedDispatchTs"] = active["stepIdx"], ts
			fields["reviewedEditStep"], fields["reviewedEditTs"] = nullableStep(e.step), max(i64(facts["latestSourceEditTs"]), e.unstepped)
			fields["lastVerdictSummary"] = ""
			r.mark("passed", fields)
		}
	case "fix_required", "insufficient_evidence":
		fallback := status
		if status == "insufficient_evidence" && lost {
			status, fallback = "request_unrecoverable", "证据不足"
		}
		fields["lastVerdict"], fields["lastVerdictSummary"] = p.First(v["verdictRaw"], fallback), raw(v["summary"])
		r.mark(status, fields)
	default:
		r.mark("unknown_verdict", fields)
	}
	return r
}
func nullableStep(step int) any {
	if step < 0 {
		return nil
	}
	return step
}
