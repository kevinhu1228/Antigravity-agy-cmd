package policy

import (
	"fmt"

	"github.com/zou172866/Antigravity-agy-cmd/internal/audit"
	"github.com/zou172866/Antigravity-agy-cmd/internal/evidence"
	"github.com/zou172866/Antigravity-agy-cmd/internal/intent"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

const reviewRetries = 2

type action uint8

const (
	done action = iota
	retryFailure
	retryGate
	retryPlan
	retryStub
	retryZeroEdits
	retryReview
	retryRejected
)

func (s *stopTurn) stubs() []Object {
	if num(s.next, "stubNudgeCount") >= 2 || len(list(s.facts, "execStubEntries")) == 0 ||
		on(s.next, "turnAllowStubPlaceholder") || audit.AllowsStubPlaceholder(s.user) {
		return nil
	}
	return audit.VerifyActiveExecStubsOnDisk(s.facts["execStubEntries"], str(s.payload, "cwd"), s.roots, obj(s.next, "turnStubBaselines"))
}

// Most stops need neither a repair reminder nor smart failure retries.
func (s *stopTurn) directFix() bool {
	if s.user == "" {
		return on(s.saved, "directFixIntent") && !on(s.saved, "explicitNoEdit")
	}
	return intent.HasDirectFixOrChangeIntent(s.full)
}

func (s *stopTurn) hasEdit() bool {
	return on(s.metrics, "hasTurnEdit") || on(s.plan, "wroteSource") || on(s.gate, "wroteSource")
}

func (s *stopTurn) falseCompletion() bool {
	if s.delegated || s.skipTests || s.compact || s.hasEdit() || on(s.next, "zeroEditNudged") || on(s.next, "postCompactCourtesyPending") {
		return false
	}
	if !audit.DetectZeroEditFalseCompletion(str(s.tail, "latestPlannerText")) || !s.directFix() || s.signal("debugDiscussion", intent.DebugDiscussion, intent.SampleProse(s.full)) {
		return false
	}
	return str(s.plan, "key") != "" && !on(s.plan, "reviewOnly") || obj(s.plan, "requested") != nil || len(obj(s.plan, "scopes")) > 0 ||
		obj(s.gate, "requested") != nil || len(obj(s.gate, "scopes")) > 0 || on(s.strict, "wroteSource") || on(s.strict, "reviewRequested") ||
		s.signal("hasCodeEditTaskSignal", intent.HasCodeEditTaskSignal, s.user)
}
func (s *stopTurn) reviewRejected() bool {
	return s.reviewOpen && p.OneOf(s.active.state, "fix_required", "insufficient_evidence")
}
func (s *stopTurn) reviewCode(code string) string {
	if !s.reviewOpen {
		return code
	}
	switch s.active.state {
	case "failed_service":
		return "review_service_unavailable"
	case "awaiting_reply":
		return "review_reply_unmatched"
	case "unknown_verdict":
		return "review_verdict_unknown"
	case "unverified_version":
		return "review_version_unverified"
	case "request_unrecoverable":
		return "review_request_unrecoverable"
	case "stale_after_edit":
		return "review_stale_after_edit"
	}
	if s.reviewRejected() && num(s.active.ledger, "reviewRejectRetries") >= reviewRetries || num(s.active.ledger, "reviewReminderResets") > reviewRetries {
		return "review_retry_exhausted"
	}
	return code
}
func (s *stopTurn) verification() string {
	switch {
	case s.skipTests || s.override["mode"] == "off" || s.noEdit:
		return "user_exempt"
	case s.unresolved:
		return "failed"
	case s.unknown, s.reviewOpen, len(list(s.status, "untestedScopes")) > 0, on(s.facts, "hasUnattributedPartialWrite"), len(list(s.status, "unattributedWrites")) > 0, len(list(s.plan, "unattributedWrites")) > 0,
		on(s.facts, "hasMissingStubBaseline"), !s.pass && (on(s.facts, "sawFakeGreenCmd") || s.delegated && (s.settings.GateEnabled() || s.settings.IntegrityGuardEnabled)):
		return "insufficient_evidence"
	case len(s.pending) == 0 && len(s.checks) == 0 && s.pass:
		return "passed"
	}
	return "not_run"
}
func (s *stopTurn) pendingStatus(includeReview bool) string {
	if s.unresolved {
		return "failed"
	}
	if s.unknown || includeReview && s.reviewOpen {
		return "insufficient_evidence"
	}
	return "not_run"
}
func (s *stopTurn) choose() (action, []Object) {
	switch {
	case s.unresolved:
		return retryFailure, nil
	case len(s.pending) > 0 && num(s.gate, "consecutiveNoTestNudges") < 2:
		return retryGate, nil
	case !s.settings.GateEnabled() && !on(s.plan, "reminded") && len(s.checks) > 0 && s.fullyIdle():
		return retryPlan, nil
	case s.settings.IntegrityGuardEnabled && s.fullyIdle() && !s.noEdit && !s.skipChecks:
		if stubs := s.stubs(); len(stubs) > 0 {
			return retryStub, stubs
		}
		if s.falseCompletion() {
			return retryZeroEdits, nil
		}
	}
	if s.reviewOpen {
		if num(s.active.ledger, "reviewReminderResets") <= reviewRetries && !on(s.active.ledger, "reviewReminded") && p.OneOf(s.active.state, "requested", "stale_after_edit") {
			return retryReview, nil
		}
		if s.reviewRejected() && num(s.active.ledger, "reviewRejectRetries") < reviewRetries {
			return retryRejected, nil
		}
	}
	return done, nil
}
func (s *stopTurn) budget(a action) retry {
	smart := !s.noEdit && (s.hasEdit() || on(s.strict, "wroteSource") || on(s.metrics, "lastFailureIsVerify") && s.directFix())
	budget := retryPolicy(s.settings, s.override, s.goal, smart)
	if budget.active || s.override["mode"] == "off" {
		return budget
	}
	if len(s.pending) > 0 || len(list(s.status, "failedChecks")) > 0 {
		if s.settings.AutoRetryMode != "off" {
			return retryPolicy(s.settings, nil, true, false)
		}
		if !s.unresolved && len(s.pending) > 0 {
			return retry{"count", 1, true}
		}
	} else if a >= retryStub && len(s.checks) == 0 && !s.noEdit {
		return retry{"count", reviewRetries + 1, true}
	}
	return budget
}
func (s *stopTurn) progress(a action) string {
	// Retransmissions are evidence, but do not create additional retry
	// credit. Leave the full journal untouched for failure reconciliation.
	type receipt struct {
		step            int
		kind, tool      string
		pending, failed bool
	}
	seen := map[receipt]bool{}
	commands := a == retryFailure || a == retryPlan
	var latest int64
	count := 0
	for _, e := range s.events {
		if commands && e["kind"] == "cmd" && on(e, "isReadOnlyCmd") {
			continue
		}
		if idx, ok := evidence.Step(e["stepIdx"]).(int); ok {
			key := receipt{idx, str(e, "kind"), str(e, "tool"), on(e, "pending"), on(e, "failed")}
			if seen[key] {
				continue
			}
			seen[key] = true
		}
		count++
		ts := i64(e["ts"])
		if ts == 0 {
			ts = int64(count)
		}
		latest = max(latest, ts)
	}
	if !commands {
		return fmt.Sprintf("%d:%d:%d:%s:%s", count, latest, num(s.tail, "researchInvokeCountSinceUserInput"), str(s.active.dispatch, "replyStepKey"), s.active.state)
	}
	return fmt.Sprintf("%d:%d", count, latest)
}
func (s *stopTurn) retries() int {
	count := num(s.next, "turnAutoRetries")
	n := hostNumber(s.payload, "executionNum", "execution_num")
	if n < 0 {
		return count
	}
	if base, ok := intent.ParseNonNegInt(s.next["turnBaseExecutionNum"]); ok {
		return max(count, n-base)
	}
	if on(s.payload, "continuationActive") {
		return max(count, n)
	}
	s.put("turnBaseExecutionNum", n)
	return count
}
func (s *stopTurn) decide() Object {
	a, stubs := s.choose()
	budget := s.budget(a)
	if !budget.active {
		return s.allow(s.reviewCode("retry_inactive"), s.verification())
	}
	if limit := num(s.next, "turnRetryLimit"); limit > 0 && (budget.mode == "infinite" || limit < budget.limit) {
		budget.mode, budget.limit = "count", limit
	}
	if a == done || a >= retryReview && !s.fullyIdle() {
		if s.plan == nil && s.gate == nil && s.strict == nil {
			s.put("turnAutoRetries", 0)
		}
		s.put("lastContinueEventSig", "")
		return s.allow(s.reviewCode("all_green_or_no_failure"), s.verification())
	}
	sig := s.progress(a)
	if num(s.next, "turnAutoRetries") > 0 && str(s.next, "lastContinueEventSig") == sig {
		return s.allow("no_progress_guard", s.pendingStatus(true))
	}
	count := s.retries()
	// Review, placeholder and false-completion reminders have independent caps.
	if a < retryStub && budget.mode == "count" && count >= budget.limit {
		return s.allow("retry_limit_reached", s.pendingStatus(false))
	}
	s.next["turnAutoRetries"], s.next["lastContinueEventSig"] = count+1, sig
	s.changed = true
	return s.continueTurn(a, budget, count+1, stubs)
}
