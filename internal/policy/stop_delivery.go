package policy

import (
	"fmt"
	"slices"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/audit"
	"github.com/zou172866/Antigravity-agy-cmd/internal/intent"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/transcript"
	v "github.com/zou172866/Antigravity-agy-cmd/internal/verification"
)

func (s *stopTurn) delivery() {
	facts, incomplete := s.verificationFacts(s.events, s.metrics)
	s.facts = facts
	s.unknown = s.unknown || incomplete
	if s.settings.PlanTier == "free" || s.reviewEnabled() {
		s.plan = lightDispatch(v.AdvancePlan(obj(s.next, "freePlan"), s.events), s.tail)
	}
	if s.plan != nil || obj(s.next, "freePlan") != nil {
		s.put("freePlan", s.plan)
	}
	if s.settings.GateEnabled() {
		gate := obj(s.next, "deliveryGate")
		if gate == nil {
			gate = gateTemplate(num(s.next, "userTurnCount"))
		}
		s.gate = v.AdvanceDeliveryGate(gate, s.events, s.settings.DeliveryTestCommand)
		s.put("deliveryGate", s.gate)
	}
	strict := obj(s.next, "strictReview")
	if s.settings.StrictDeliveryMode {
		s.strict = strict
	}
	prefs := s.saved
	if s.user != "" {
		prefs = v.PlanPreferences(transcript.NoFences(s.user))
	}
	s.skipTests = on(prefs, "skipCheck") || on(s.gate, "skipCheck")
	s.skipReview = on(prefs, "skipReview") || on(s.plan, "skipReview") || on(strict, "skipReview")
	s.skipPlan = s.plan != nil && (on(s.plan, "skipCheck") || on(prefs, "skipCheck"))
	compact := p.Compact(s.user)
	carry := on(s.gate, "carriedAcrossCompact") || on(s.plan, "carriedAcrossCompact") || on(strict, "carriedAcrossCompact")
	courtesy := on(s.next, "postCompactCourtesyPending")
	alert := num(s.next, "lastCompactAlertTurn")
	s.compact = compact.Requested && !compact.Continue || carry && (courtesy || alert > 0 && alert == num(s.next, "userTurnCount") && !on(s.metrics, "hasTurnEdit"))
	s.skipChecks = s.tail["latestPlanModeDenial"] != nil
	s.skipGate = s.gate == nil || s.skipTests || s.override["mode"] == "off" || s.skipChecks || s.compact
	if !s.skipGate {
		s.status = v.EvaluateDeliveryGateStatus(s.gate, s.settings.DeliveryTestCommand)
		s.pending = p.Objects(s.status["pendingChecks"])
		if failed := p.Objects(s.status["failedChecks"]); len(failed) > 0 {
			s.failure = failed[0]
		}
	}
	if s.plan != nil && !s.skipPlan && !on(s.plan, "reviewOnly") && !s.skipChecks && !s.compact {
		s.checks = v.PendingPlanChecks(s.plan)
	}
}

func strictReason(facts, gate, status Object, user string) string {
	edited := len(list(facts, "sourceEditedFiles"))
	if edited >= 2 {
		return "multi_file"
	}
	if edited > 0 || on(gate, "wroteSource") {
		if audit.HasMultiItemRequirements(user) {
			return "multi_req"
		}
		if len(list(status, "untestedScopes")) > 0 {
			return "untested_scope"
		}
	}
	return ""
}
func (s *turn) arm(reason, user string, facts Object, events []Object, initial int, forbid bool) Object {
	d := reviewBaseline(s.tail, events, initial)
	record := copyWith(d, Object{
		"key": fmt.Sprintf("strict:%d", num(s.next, "userTurnCount")), "armed": true, "armedReason": reason,
		"wroteSource": true, "skipReview": false, "reviewRequested": true, "reviewReminded": false, "reviewCompleted": false,
		"reviewStatus": "requested", "reviewRejectRetries": 0, "requestHash": intent.HashUserInput(user),
		"requestStepKey": p.First(s.tail["latestUserInputKey"], s.next["lastTurnUserInputKey"]),
		"requestRef":     s.tail["latestUserInputRef"], "editedFiles": facts["editedFiles"],
	})
	if forbid {
		record["delegationProhibited"] = true
	}
	return record
}
func (s *stopTurn) reviews() {
	open := !s.skipReview && !s.skipChecks && !s.compact
	if open && s.settings.StrictDeliveryMode && s.plan == nil && !on(s.strict, "reviewRequested") {
		if why := strictReason(s.facts, s.gate, s.status, s.user); why != "" {
			s.strict = s.arm(why, s.user, s.facts, s.events, -1, s.forbid)
			s.put("strictReview", s.strict)
		}
	}
	plan := review(s.plan, s.tail, s.facts)
	strict := review(s.strict, s.tail, s.facts)
	if plan.changed {
		s.plan = plan.ledger
		s.put("freePlan", s.plan)
	}
	if strict.changed {
		s.strict = strict.ledger
		s.put("strictReview", s.strict)
	}
	switch {
	case s.reviewEnabled() && on(s.plan, "reviewRequested"):
		s.reviewKind, s.active = "freePlan", plan
	case s.settings.StrictDeliveryMode && on(s.strict, "reviewRequested"):
		s.reviewKind, s.active = "strictReview", strict
	default:
		s.active.state = "idle"
	}
	s.reviewOpen = s.reviewKind != "" && open && !on(s.active.ledger, "reviewCompleted")
}

func (s *stopTurn) inTurn(name string) bool {
	ts := i64(s.metrics[name+"Ts"])
	if ts <= 0 {
		return false
	}
	if step := p.Int(s.metrics[name+"Step"], -1); s.step >= 0 && step >= 0 {
		return step > s.step
	}
	return ts >= s.floor
}

func (s *stopTurn) failures() {
	if s.failure == nil {
		for _, check := range s.checks {
			if on(check, "failed") {
				s.failure = check
				break
			}
		}
	}
	verify := on(s.metrics, "lastFailureIsVerify")
	exempt := s.skipPlan || s.settings.GateEnabled() && s.skipTests
	stale := verify && s.staleFailure()
	scoped := !exempt && len(list(s.metrics, "turnUnresolvedVerifyFailures")) > 0
	consecutive := num(s.metrics, "consecutiveCmdFailures") > 0 && s.inTurn("latestFailure") && !(exempt && verify)
	s.unresolved = s.failure != nil || !stale && (scoped || consecutive)
	s.pass = s.inTurn("latestVerifyPass") && !editedAfterVerification(s.facts, s.metrics)
	s.unknown = s.unknown || s.journal.Unordered && (!s.pass || len(s.pending) > 0 || len(s.checks) > 0)
	s.noEdit = !s.goal && !on(s.metrics, "hasTurnEdit") && s.signal("explicitNoEdit", intent.HasExplicitNoEditIntent, s.full)
	s.direct = s.signal("directFixIntent", intent.HasDirectFixOrChangeIntent, s.prose)
	launched, known := s.tail["hasLaunchedExecutor"].(bool)
	if !known {
		launched = on(s.tail, "invokedSelfSubagentSinceUserInput") || on(s.tail, "invokedNonResearchSubagentSinceUserInput")
	}
	s.delegated = launched || on(s.plan, "lightExecutorDispatched") || on(s.facts, "hasMutatingShellCmd") || on(s.metrics, "hasMutatingShellCmd")
}

// A failure can be superseded by newer work in the same scope. In that
// case the gate queues a fresh run. An unrelated edit has no effect.
func (s *stopTurn) staleFailure() bool {
	gate := !s.skipGate && len(s.pending) > 0 && s.failure == nil
	if !gate && s.plan == nil {
		return false
	}
	found := false
	for _, ev := range s.events {
		if !on(ev, "failed") || i64(ev["ts"]) != i64(s.metrics["latestFailureTs"]) {
			continue
		}
		found = true
		if s.plan != nil && ev["kind"] == "cmd" && p.At(ev, "planEvidence", "key") == s.plan["key"] {
			scope := p.Str(p.At(ev, "planEvidence", "checked", "scope"))
			if step := p.Int(ev["stepIdx"], -1); step >= 0 && p.Int(p.At(s.plan, "scopes", audit.PathKey(scope), "editStep"), -1) > step {
				return true
			}
		}
		if gate {
			gate = s.superseded(ev)
		}
	}
	return found && gate
}
func (s *stopTurn) superseded(ev Object) bool {
	data := obj(ev, "deliveryEvidence")
	rows := p.Objects(data["checked"])
	if ev["kind"] != "cmd" || data["key"] != s.gate["key"] || len(rows) == 0 {
		return false
	}
	order := v.DeliveryEventOrder(ev)
	for _, row := range rows {
		root := audit.PathKey(str(row, "runDir"))
		if root == "" {
			return false
		}
		keys := p.TrimmedStrings(row["autoKeys"])
		if single := str(row, "autoKey"); single != "" && len(keys) == 0 {
			keys = []string{single}
		}
		seen := false
		for k, item := range obj(s.gate, "scopes") {
			scope := p.Obj(item)
			if k != root && audit.PathKey(str(scope, "root")) != root || len(v.DeliveryEditOrders(scope)) == 0 {
				continue
			}
			seen = true
			if !newerEdits(scope, order, keys, s.settings.DeliveryTestCommand) {
				return false
			}
		}
		if !seen {
			return false
		}
	}
	return true
}
func family(key string) string {
	switch {
	case strings.HasPrefix(key, "node:"), strings.HasPrefix(key, "static:tsc"), strings.HasPrefix(key, "static:npm"):
		return "node"
	case strings.HasPrefix(key, "python:"):
		return "python"
	case strings.HasPrefix(key, "go:"), strings.HasPrefix(key, "static:go "):
		return "go"
	case strings.HasPrefix(key, "rust:"), strings.HasPrefix(key, "static:cargo "):
		return "rust"
	}
	return ""
}
func newerEdits(scope, order Object, keys []string, custom string) bool {
	after := func(row Object) bool {
		for _, edit := range v.DeliveryEditOrders(row) {
			if d, ok := v.CompareDeliveryOrder(edit, order); ok && d > 0 {
				return true
			}
		}
		return false
	}
	duties := obj(scope, "obligations")
	if len(duties) == 0 || len(keys) == 0 || custom != "" {
		return after(scope)
	}
	var exact, same []Object
	families := map[string]bool{}
	for _, key := range keys {
		if f := family(key); f != "" {
			families[f] = true
		}
	}
	for _, item := range duties {
		row := p.Obj(item)
		if id := v.AutoCheckCanonicalKey(str(row, "declared")); id != "" && slices.Contains(keys, id) {
			exact = append(exact, row)
		}
		if families[str(row, "family")] {
			same = append(same, row)
		}
	}
	if len(exact) == 0 {
		if len(families) == 0 {
			return after(scope)
		}
		exact = same
	}
	for _, row := range exact {
		if !after(row) {
			return false
		}
	}
	return len(exact) > 0
}
