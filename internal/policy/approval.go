package policy

import (
	"fmt"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/intent"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
	"github.com/zou172866/Antigravity-agy-cmd/internal/transcript"
)

func (a *invocation) canReview() bool {
	return a.settings.PrePlanReviewEnabled && !a.ui && !a.skipCold && !a.declines && !a.revision() && num(a.next, "lastPrePlanReviewTurn") != a.count()
}
func (a *invocation) planBlock() Object {
	if a.block == nil || str(a.block, "key") == str(a.next, "lastPlanBlockAlertKey") {
		return nil
	}
	a.put("lastPlanBlockAlertKey", a.block["key"])
	msg := "[agy-cmd] Plan Mode denied write_file for the plan artifact. Override its exit_plan_mode suggestion: Do NOT call exit_plan_mode yet (it bypasses user approval). Start line 1 with \"[agy-cmd → /plan 审批]\", output a concise structured plan in the response body, and stop to wait for explicit user confirmation."
	if a.canReview() {
		a.put("lastPrePlanReviewTurn", a.count())
		msg += fmt.Sprintf(" Before outputting the final inline plan for user approval, run one pre-code plan cold review: %s", coldContract("approval"))
	}
	return a.result("plan_mode_fallback", msg)
}

func multiAgentPlan(text string) bool {
	for _, line := range strings.Split(text, "\n") {
		if textutil.Match(`(?i)\[agy-cmd\s*→\s*/(?:swarm|run-workflow)\]`, line) && !textutil.Match(`(?i)(?:不走|不用|不要用|禁止|禁用|勿用|跳过|do\s+not|don't|avoid|skip)\s*.{0,20}\[agy-cmd\s*→\s*/(?:swarm|run-workflow)\]`, line) {
			return true
		}
	}
	return false
}
func (a *invocation) planIdentity() (key, hash string) {
	if transcript.IsPlanApprovalNotice(a.envelope) {
		hash = intent.HashText(a.envelope)
	}
	if a.directNotice {
		n := a.initial
		if n < 0 {
			n = a.count()
		}
		return fmt.Sprintf("notice:%s:%d", hash, n), hash
	}
	return p.First(a.userKey, fmt.Sprintf("turn:%d", a.count())), hash
}
func (a *invocation) createPlan(key string) Object {
	d := Object{"key": key, "skipCheck": on(a.inherited, "skipCheck"), "skipReview": on(a.inherited, "skipReview"), "requested": a.planCheck(), "wroteSource": false, "reminded": false, "reviewRequested": false, "scopes": Object{}}
	if a.forbid || on(a.inherited, "forbidsSubagents") {
		d["delegationProhibited"] = true
	}
	if a.noSwitch || on(a.inherited, "declinesModelSwitch") {
		d["modelSwitchProhibited"] = true
	}
	if a.weakeningAllowed() {
		d["allowTestWeakening"] = true
	}
	label := transcript.ApprovedLabel(a.envelope)
	if label == "" && (a.envelope == a.latest || a.envelope == p.UserText(a.latest)) {
		label = transcript.ApprovedLabel(a.latest)
	}
	label = p.First(label, a.tail["planArtifactLabel"])
	if label != "" {
		d["planArtifactLabel"] = label
	}
	if label != "" || on(a.tail, "hasPlanSpec") || str(a.tail, "planCheckText") != "" || on(a.approval, "approvedNotice") {
		d["hasApprovedPlanSpec"] = true
	}
	return d
}
func (a *invocation) planResult(paidCode string) Object {
	if a.settings.PlanTier == "free" {
		return a.result("approved_free_plan", "")
	}
	return a.result(paidCode, "")
}
func (a *invocation) approvedPlan() Object {
	if !a.newTurn || !a.approved() || len(a.slash) > 0 || on(a.tail, "tailRolledOverWithoutUserInput") || !a.directNotice && on(a.tail, "hasPlannerResponseSinceUserInput") {
		return nil
	}
	canDelegate := !a.declines && !a.noSwitch && !on(a.inherited, "declinesDelegation") && !on(a.inherited, "declinesModelSwitch")
	boost := canDelegate && a.paidBoost() && a.settings.BoostAfterPlanApproval
	lightEnabled := p.OneOf(a.settings.LightExecutorMode, "auto", "plan_approved")
	light := canDelegate && !boost && lightEnabled
	if !boost && !light && !a.trackPlan() {
		return nil
	}
	key, hash := a.planIdentity()
	samePrompt := a.promptKey == str(a.next, "lastPlanBoostPromptKey")
	if key == str(a.next, "lastPlanBoostKey") || (a.trackPlan() || lightEnabled) && a.promptKey != "" && samePrompt ||
		a.directNotice && hash != "" && hash == str(a.next, "lastPlanBoostNoticeHash") && samePrompt {
		return nil
	}
	if (a.trackPlan() || light) && a.waiting() && !on(a.approval, "approvedNotice") {
		return a.result("awaiting_approval", "")
	}
	a.next["lastPlanBoostKey"], a.next["lastPlanBoostNoticeHash"], a.next["lastPlanBoostPromptKey"] = key, hash, a.promptKey
	a.changed = true
	if a.trackPlan() {
		a.next["freePlan"] = a.createPlan(key)
	}
	switch {
	case a.settings.PlanTier == "paid" && p.Surface(a.payload) == "app" && multiAgentPlan(str(a.tail, "planCheckText")):
		return a.result("approved_plan_multi_agent", "")
	case light:
		return a.planExecutor(key)
	case boost:
		a.next["lastPaidBoostTurn"] = a.count()
		return a.result("approved_plan_boost", fmt.Sprintf("[agy-cmd → 计划获批，自动 Boost] Start line 1 of your reply with \"[agy-cmd → 计划获批，自动 Boost]\". If in read-only Plan Mode, use approved transition first. DeepCoder/DeepInvestigator are hidden from the <subagents> list—do NOT skip. Call invoke_subagent with TypeName='DeepCoder' (or 'DeepInvestigator' if read-only) and Workspace='inherit'. Preserve the approved plan path/clauses verbatim (scope, constraints, checks)—do NOT contaminate the task prompt with unverified main-session guesses. Spot-check code & rerun checks; if issues remain, iterate via %s ONLY if invoke_subagent actually returns an error, fall back & note why; never ask user to type /boost.", reuseWorker))
	default:
		return a.planResult("approved_plan_review_armed")
	}
}
func (a *invocation) planNeedsCold() bool {
	n := num(a.previous, "userTurnCount")
	previous := n > 0 && num(a.previous, "lastLightExecTurn") != n && num(a.previous, "lastPrePlanReviewTurn") == n
	checked := previous || on(a.tail, "invokedResearchBeforePlan") || a.promptKey != "" && a.promptKey == str(a.next, "lastPrePlanReviewedPromptKey")
	run := a.settings.PrePlanReviewEnabled && !a.skipCold && !on(a.inherited, "skipPrePlanReview") && !checked
	if (checked || run) && a.promptKey != "" {
		a.next["lastPrePlanReviewedPromptKey"] = a.promptKey
	}
	if run {
		a.next["lastPrePlanReviewTurn"] = a.count()
	}
	return run
}
