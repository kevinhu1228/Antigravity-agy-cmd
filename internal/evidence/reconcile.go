package evidence

import (
	"bytes"
	"encoding/json"
	"maps"
	"strconv"

	"github.com/zou172866/Antigravity-agy-cmd/internal/audit"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	v "github.com/zou172866/Antigravity-agy-cmd/internal/verification"
)

type Resolved struct {
	Events      []Object `json:"resolvedEvents"`
	Cache       Object   `json:"nextResolvedSteps"`
	Changed     bool     `json:"cacheChanged"`
	Unknown     int      `json:"unknownReceipts"`
	OutOfWindow int      `json:"pendingOutOfWindow"`
	Unordered   bool     `json:"-"`
}

func SameJSON(a, b any) bool {
	x, e := json.Marshal(a)
	if e != nil {
		return false
	}
	y, e := json.Marshal(b)
	return e == nil && bytes.Equal(x, y)
}

// Resolve only receipts for steps still in the journal. The cache carries no
// raw host output. Replaying after tail rollover follows the same reduction.
func Reconcile(events []Object, tail, previous Object) Resolved {
	r := Resolved{Events: make([]Object, 0, len(events)), Cache: Object{}}
	uncertain := p.At(tail, "adapter", "states", "toolReceipts") == "unknown"
	minVerifyStep := 0
	for _, event := range events {
		if event == nil {
			continue
		}
		key := ""
		if i := Step(event["stepIdx"]); i != nil {
			key = strconv.Itoa(i.(int))
			minVerifyStep = max(minVerifyStep, i.(int)+1)
		}
		cached, step, task := p.Obj(previous[key]), p.Obj(p.At(tail, "stepsByIndex", key)), p.Obj(p.At(tail, "taskResultsByStepIdx", key))
		planner := p.First(p.At(tail, "plannerKeyByStepIdx", key), cached["plannerStepKey"], event["plannerStepKey"])
		d := maps.Clone(event)
		nonempty(d, "plannerStepKey", planner)
		var next Object
		switch {
		case d["tool"] == "apply_edits:verify":
			// Classify already emitted this event immediately after its edit.
			// Update it in place without losing scope, timestamps or ordering.
			if v := p.Obj(p.At(r.Cache, key, "verifyResult")); strongerVerify(v, d) {
				delete(d, "noTestsRun")
				verifyOutcome(v).write(d)
			}
		case d["kind"] == "cmd":
			var running bool
			next, running = r.resolveCommand(d, cached, step, task, key != "")
			if running {
				continue
			}
		case d["kind"] == "edit":
			// The spill became visible only after the preceding dispatches.
			// Keep its real timestamp. Replaying any of those steps with a
			// newer callback time cannot prove that this write was covered.
			if key == "" && d["lateReceipt"] == true {
				d["minVerifyStep"] = minVerifyStep
			}
			if step != nil {
				if step["status"] == "RUNNING" {
					continue
				}
				next = editReceipt(d, readResult(nil, step, false))
				if prior := p.Obj(cached["verifyResult"]); strongerVerify(prior, p.Obj(next["verifyResult"])) {
					next["verifyResult"] = prior
				}
			} else if cached["kind"] == "edit" {
				next = maps.Clone(cached)
			}
		}
		if next != nil {
			nonempty(next, "plannerStepKey", planner)
			if key != "" {
				r.Cache[key] = next
			}
			if d["kind"] == "edit" {
				r.resolveEdit(d, next)
				continue
			}
		} else if (d["pending"] == true || d["backgroundRunning"] == true) && (uncertain || tail["truncated"] == true && key != "") {
			if uncertain {
				r.Unknown++
			} else {
				r.OutOfWindow++
			}
			d["evidenceUnknown"] = true
			if d["kind"] == "edit" {
				d["applied"] = false
			} else {
				d["terminal"] = false
			}
		}
		if d["backgroundRunning"] == true {
			continue
		}
		r.Events = append(r.Events, d)
	}
	r.Changed = len(previous) != len(r.Cache) || len(previous) > 0 && !SameJSON(previous, r.Cache)
	return r
}

// A RUNNING host step is withheld from the resolved stream. A missing
// receipt is different: the raw event may already contain the terminal result.
func (r *Resolved) resolveCommand(d, cached, step, task Object, indexed bool) (next Object, running bool) {
	if cached["kind"] != "cmd" {
		cached = nil
	}
	if task != nil || step != nil {
		next = hostCommandReceipt(d, cached, step, task)
		if next == nil {
			return nil, true
		}
	} else if cached != nil {
		next = maps.Clone(cached)
	}
	if next != nil {
		next = preserveFailure(next, d, cached)
		if next["terminal"] != true && next["failed"] != true && next["noTestsRun"] != true && (task != nil || d["backgroundRunning"] == true || next["evidenceUnknown"] == true) {
			next["evidenceUnknown"] = true
			r.Unknown++
		}
		maps.Copy(d, next)
		d["pending"], d["backgroundRunning"] = false, false
		d["failed"], d["errSig"] = next["failed"] == true, p.Str(next["errSig"])
	}
	// A spill's clock measures when the callback arrived. Without a
	// step it cannot prove that this pass followed the latest edit.
	// A fresh ordered run can still satisfy the gate.
	if !indexed && d["lateReceipt"] == true && d["isVerify"] == true && d["failed"] != true && d["terminal"] != false && d["pending"] != true {
		d["terminal"], d["evidenceUnknown"] = false, true
		r.Unordered = true
	}
	return next, false
}

// A completion normally replaces the RUNNING placeholder. If a finished
// generic step also exists, a task message cannot undo its explicit failure.
func hostCommandReceipt(event, cached, step, task Object) Object {
	direct := readResult(nil, step, false)
	if task == nil {
		if direct.running && event["failed"] != true && cached["failed"] != true {
			return nil
		}
		return commandReceipt(event, cached, direct, false)
	}
	if step != nil && !direct.running {
		observed := commandReceipt(event, cached, direct, false)
		if direct.explicit || observed["failed"] == true {
			return observed
		}
		if observed["noTestsRun"] == true || observed["emptyChecks"] != nil || observed["emptyFamilies"] != nil {
			cached = observed
		}
	}
	completion := readResult(Object{"toolResponse": task["text"]}, nil, false)
	return commandReceipt(event, cached, completion, true)
}

// These observations all describe one dispatch. Only a later dispatch can
// clear a failure. Retain the compact receipt fields, never the raw event.
func preserveFailure(next, event, cached Object) Object {
	for _, prior := range []Object{event, cached} {
		if prior["failed"] != true || next["failed"] == true && (next["terminal"] == true || prior["terminal"] != true) {
			continue
		}
		next = Object{"kind": "cmd", "failed": true, "terminal": prior["terminal"] == true, "errSig": p.Str(prior["errSig"])}
		for _, key := range []string{"isVerify", "failurePhase", "missingTargetError", "failedLabels", "passedLabels", "emptyChecks", "emptyFamilies"} {
			if value, ok := prior[key]; ok {
				next[key] = value
			}
		}
	}
	return next
}

func commandReceipt(event, cached Object, r result, task bool) Object {
	meta := p.Objects(event["checkMeta"])
	out := r.command(p.Str(event["tool"]), p.Str(event["cmd"]), event["isBenignSearchCmd"] == true, event["isVerify"] == true, meta)
	for _, prior := range []Object{event, cached} {
		out.emptyChecks |= p.Int(prior["emptyChecks"])
		for family, rows := range p.Obj(prior["emptyFamilies"]) {
			out.excludeFamily(family, p.Int(rows))
		}
	}
	out.excludeEmpty(meta)
	// A less detailed observation of the same dispatch cannot turn a
	// known empty suite into a successful run. A real failure still wins.
	if !out.failed && (out.empty || event["noTestMode"] == true || event["noTestsRun"] == true || cached["noTestsRun"] == true) {
		out.empty, out.terminal = true, false
	} else if !out.terminal && !out.failed && !r.explicit && !task {
		out.terminal = event["terminal"] == true || cached["terminal"] == true
	}
	if out.failed {
		out.phase = p.First(out.phase, cached["failurePhase"], event["failurePhase"])
		out.missing = out.missing || cached["missingTargetError"] == true || event["missingTargetError"] == true
		out.signature = p.First(out.signature, cached["errSig"], event["errSig"])
	}
	if event["wrapperConflict"] == true && !out.failed {
		out.terminal = false
	}
	d := Object{"kind": "cmd"}
	out.write(d)
	if !out.qualified {
		delete(d, "isVerify")
	}
	return d
}

// A short PASS or a missing summary cannot supersede a failure or an
// empty test run on the same edit. A later dispatch has its own step.
func strongerVerify(candidate, other Object) bool {
	switch {
	case candidate == nil || other["failed"] == true:
		return false
	case other == nil || candidate["failed"] == true:
		return true
	case other["noTestsRun"] == true:
		return false
	default:
		return candidate["noTestsRun"] == true || candidate["emptyFamilies"] != nil && other["emptyFamilies"] == nil
	}
}

func verifyOutcome(v Object) commandResult {
	empty := v["noTestsRun"] == true
	return commandResult{terminal: !empty, empty: empty, emptyFamilies: p.Obj(v["emptyFamilies"]), isVerify: true, failed: v["failed"] == true, signature: p.Str(v["errSig"]), phase: p.Str(v["failurePhase"])}
}

func editReceipt(ev Object, r result) Object {
	out := r.edit(p.Str(ev["tool"]), ev["hasArtifactMeta"] == true || ev["looksLikePlanPath"] == true, p.Str(ev["verifyCmd"]))
	partial := out.partial
	if partial["isPartial"] != true && !out.failed && !out.applied {
		partial = p.Obj(ev["partialReceipt"])
	}
	applied := partial["isPartial"] != true && !out.failed && (out.applied || ev["applied"] == true)
	d := Object{"kind": "edit", "failed": out.failed, "planModeWriteBlocked": out.planBlocked, "verifyResult": nil}
	if applied || ev["planEvidence"] != nil || ev["deliveryEvidence"] != nil {
		d["applied"] = applied
	}
	if partial["isPartial"] == true {
		d["partialReceipt"] = partial
	}
	if result := out.verify; result != nil {
		entry := Object{"failed": result.failed, "errSig": result.signature}
		flag(entry, "noTestsRun", result.empty || !result.failed && ev["noTestMode"] == true)
		if result.emptyFamilies != nil {
			entry["emptyFamilies"] = result.emptyFamilies
		}
		nonempty(entry, "failurePhase", result.phase)
		d["verifyResult"] = entry
	}
	return d
}
func (r *Resolved) resolveEdit(ev, receipt Object) {
	partial := p.Obj(receipt["partialReceipt"])
	cwd := p.Str(ev["editCwd"])
	failed, applied := receipt["failed"] == true, receipt["applied"] == true
	d := maps.Clone(ev)
	d["failed"], d["abortedNoWrite"], d["pending"] = failed, failed, false
	d["planModeWriteBlocked"] = ev["planModeWriteBlocked"] == true || receipt["planModeWriteBlocked"] == true
	maps.Copy(d, v.ApplyEditReceipt(ev, partial, applied, cwd, ev))
	d["partialReceipt"] = nil
	if partial != nil {
		d["partialReceipt"] = partial
	}
	weak, stubs := p.Obj(ev["testWeakening"]), p.Obj(ev["stubAudit"])
	if failed {
		weak, stubs = nil, nil
	} else if partial != nil {
		if weak != nil {
			weak = audit.FilterTestWeakeningByAppliedFiles(weak, ev["testWeakeningDetails"], partial, cwd)
		}
		if detail := p.Obj(ev["stubAuditDetails"]); detail != nil {
			stubs = detail
		}
		if stubs != nil {
			stubs = audit.FilterStubsByAppliedFiles(stubs, partial, cwd)
		}
	}
	d["testWeakening"], d["stubAudit"] = weak, stubs
	if !failed && (partial != nil || applied) {
		paths := p.TrimmedStrings(ev["attemptedEditPaths"])
		if len(paths) == 0 {
			paths = p.TrimmedStrings(ev["editPaths"])
		}
		if partial != nil {
			if len(paths) > 0 {
				d["attemptedEditPaths"] = paths
			}
			paths = matchPaths(paths, partial, cwd)
			d["editPaths"], d["files"] = paths, fileLabels(paths, partial)
		} else if len(paths) > 0 {
			d["editPaths"], d["files"] = paths, fileLabels(paths, Object{"isPartial": true})
		}
	}
	r.Events = append(r.Events, d)
	if verify := p.Obj(receipt["verifyResult"]); verify != nil && ev["hasVerify"] == true && ev["verifyEmitted"] != true {
		inline := inlineVerify(ev, verifyOutcome(verify))
		inline["cmd"] = p.First(ev["verifyCmd"], "verify")
		nonempty(inline, "plannerStepKey", p.Str(ev["plannerStepKey"]))
		r.Events = append(r.Events, inline)
	}
}
