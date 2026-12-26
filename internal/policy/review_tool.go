package policy

import (
	"cmp"
	"fmt"
	"slices"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/audit"
	"github.com/zou172866/Antigravity-agy-cmd/internal/delegation"
	"github.com/zou172866/Antigravity-agy-cmd/internal/evidence"
	"github.com/zou172866/Antigravity-agy-cmd/internal/intent"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/transcript"
	v "github.com/zou172866/Antigravity-agy-cmd/internal/verification"
)

func verifySummary(metrics, facts, gate Object, custom string, incomplete bool) string {
	var parts []string
	unresolved := metrics["turnUnresolvedVerifyFailures"]
	if incomplete {
		parts = append(parts, "INCOMPLETE: missing or incomplete test coverage, do not infer a pass")
	}
	if on(gate, "wroteSource") {
		status := v.EvaluateDeliveryGateStatus(gate, custom)
		line := func(row Object) string { return str(row, "dir") + " -> " + str(row, "command") }
		for _, pair := range [][2]string{{"failedChecks", "FAILED: "}, {"pendingChecks", "PENDING: "}} {
			if len(list(status, pair[0])) > 0 {
				parts = append(parts, pair[1]+joinRows(status[pair[0]], 0, "; ", line))
			}
		}
		if len(list(status, "untestedScopes")) > 0 {
			parts = append(parts, "UNTESTED_SCOPES: "+joinRows(status["untestedScopes"], 0, ", ", func(x Object) string { return str(x, "dir") }))
		} else if !incomplete && len(p.List(unresolved)) == 0 && on(status, "allPassed") {
			parts = append(parts, "Delivery test gate passed after latest edit")
		}
	}
	if len(list(gate, "unattributedWrites")) > 0 {
		parts = append(parts, "UNATTRIBUTED_PARTIAL_WRITES: partial apply_edits omitted applied filenames")
	}
	if a := unresolved; len(p.List(a)) > 0 {
		parts = append(parts, "UNRESOLVED_FAILS: "+joinRows(a, 3, "; ", func(d Object) string { return str(d, "cmd") }))
	} else if len(parts) == 0 && num(metrics, "latestVerifyPassTs") > 0 {
		if editedAfterVerification(facts, metrics) {
			return "Verification predates the latest edit. Re-run after the change."
		}
		parts = append(parts, "Latest verification command passed")
	}
	return p.First(strings.Join(parts, " | "), "No verified test pass recorded yet")
}
func (c *Context) reviewRequest(key string, ledger Object, user string) string {
	k, hash := str(ledger, "requestStepKey"), str(ledger, "requestHash")
	plan := p.UserText(str(c.tail, "planRequest"))
	direct := []string{p.UserText(p.Str(p.At(c.tail, "userInputsByKey", k))), user, p.UserText(str(c.tail, "latestUserInput"))}
	if key == "freePlan" {
		direct = append([]string{plan}, direct...)
	} else {
		direct = append(direct, plan)
	}
	for _, candidate := range direct {
		if candidate != "" && (hash == "" || intent.HashUserInput(candidate) == hash) {
			return candidate
		}
	}
	path := p.First(c.options["transcriptPath"], transcript.Path(c.payload))
	ref := obj(ledger, "requestRef")
	if ref == nil && k != "" {
		ref = Object{"stepKey": k}
	}
	return transcript.RecoverUser(path, ref, hash)
}
func stubDescription(row Object) string {
	return str(row, "label") + "(" + joinRows(row["execStubs"], 0, "/", func(item Object) string { return str(item, "label") }) + ")"
}
func todoDescription(row Object) string {
	return fmt.Sprintf("%s(%d)", str(row, "label"), num(row, "count"))
}
func weakSummary(weak, facts Object) string {
	if weak != nil {
		return strings.Join(p.TrimmedStrings(weak["files"]), ", ") + " (" + audit.FormatEnhancedWeakeningZh(weak) + ")"
	}
	return joinRows(facts["configTampering"], 3, " | ", func(x Object) string {
		return str(x, "label") + ": " + strings.Join(p.TrimmedStrings(x["reasons"]), "; ")
	})
}
func (c *Context) reviewTool(t p.Tool, user string, state Object, changed bool) Object {
	skip := func(code string) Object { return withState(allow(code), state, changed) }
	if !c.settings.FreePlanReviewEnabled && !c.settings.StrictDeliveryMode {
		return skip("no_active_blind_review")
	}
	plan, strict := obj(state, "freePlan"), obj(state, "strictReview")
	key, ledger := "freePlan", plan
	if !on(plan, "reviewRequested") || on(plan, "reviewCompleted") {
		if !on(strict, "reviewRequested") || strict["reviewStatus"] == "passed" {
			return skip("no_active_blind_review")
		}
		key, ledger = "strictReview", strict
	}
	id := p.Str(p.At(c.payload, "toolCall", "id"))
	previous := p.TrimmedStrings(state["preToolInjectedCallIds"])
	if id != "" && slices.Contains(previous, id) {
		return skip("ground_truth_already_injected")
	}
	events := c.resolve().Events
	floor, step := c.auditFloor()
	metrics := evidence.AnalyzeTurn(events, floor, step, obj(state, "verificationCarry"))
	facts, incomplete := c.verificationFacts(events, metrics)
	weak := evidence.Weakening(events, floor, c.settings.GateEnabled(), step)
	original := c.reviewRequest(key, ledger, user)
	missing := original == "" && str(ledger, "requestHash") != ""
	text := delegation.GroundTruth(Object{
		"originalRequest": original, "requestRecoveryFailed": missing,
		"planArtifactLabel":    p.First(ledger["planArtifactLabel"], c.tail["planArtifactLabel"]),
		"hasApprovedPlanSpec":  on(ledger, "hasApprovedPlanSpec") || on(c.tail, "hasPlanSpec"),
		"editedFiles":          unique(p.TrimmedStrings(ledger["editedFiles"]), p.TrimmedStrings(facts["editedFiles"])),
		"verificationSummary":  verifySummary(metrics, facts, c.gate(events), c.settings.DeliveryTestCommand, incomplete || c.incompleteReceipts()),
		"testWeakeningSummary": weakSummary(weak, facts),
		"stubSummary":          joinRows(facts["execStubEntries"], 4, ", ", stubDescription),
		"todoSummary":          joinRows(facts["todoEntries"], 4, ", ", todoDescription),
	})
	overwrite := delegation.Overwrite(t.Args, str(text, "text"))
	if overwrite == nil {
		return skip("overwrite_not_applicable")
	}
	snapshot := Object{"toolCallId": id, "dispatchTs": c.now, "editStepAtDispatch": facts["latestSourceEditStep"], "editTsAtDispatch": max(i64(facts["latestSourceEditTs"]), i64(p.At(facts, "sourceEditWatermarks", "unsteppedTs")))}
	snaps := copyWith(obj(ledger, "dispatchSnapshots"), nil)
	if len(snaps) > 7 {
		ids := []string{}
		for k := range snaps {
			ids = append(ids, k)
		}
		slices.SortFunc(ids, func(a, b string) int {
			if delta := cmp.Compare(i64(p.At(snaps, a, "dispatchTs")), i64(p.At(snaps, b, "dispatchTs"))); delta != 0 {
				return delta
			}
			return cmp.Compare(a, b)
		})
		for _, old := range ids[:len(ids)-7] {
			delete(snaps, old)
		}
	}
	if id != "" {
		snaps[id] = snapshot
		state["preToolInjectedCallIds"] = append(lastN(previous, 15), id)
	}
	state[key] = copyWith(ledger, Object{"requestRecoveryFailed": missing, "dispatchSnapshots": snaps, "lastDispatchSnap": snapshot})
	result := allow("research_ground_truth_injected")
	result["overwrite"] = overwrite
	return withState(result, state, true)
}
