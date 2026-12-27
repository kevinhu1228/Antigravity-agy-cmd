package policy

import (
	"fmt"
	"path"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/intent"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/store"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
	"github.com/zou172866/Antigravity-agy-cmd/internal/transcript"
	v "github.com/zou172866/Antigravity-agy-cmd/internal/verification"
)

func (a *invocation) compress(resume bool) Object {
	d := a.next
	syncBan(d, a.delta)
	var plan, gate, strict Object
	if existing := obj(d, "deliveryGate"); a.settings.GateEnabled() && existing != nil && !on(existing, "skipCheck") {
		custom := a.settings.DeliveryTestCommand
		gate = v.CarryDeliveryGateAcrossCompact(v.AdvanceDeliveryGate(existing, a.events, custom), custom, a.now)
	}
	if a.trackPlan() {
		advanced := v.AdvancePlan(obj(d, "freePlan"), a.events)
		checks := v.CarryPlanAcrossCompact(advanced)
		if a.reviewEnabled() {
			plan = carryReview(advanced)
		}
		switch {
		case plan == nil:
			plan = checks
		case checks != nil:
			restore(plan, checks, "scopes reminded unattributedWrites")
		default:
			plan["scopes"] = Object{}
		}
	}
	if a.settings.StrictDeliveryMode {
		strict = carryReview(obj(d, "strictReview"))
	}
	defaults := store.Default()
	restore(d, defaults, "swarmActive swarmLastActivityKey swarmLastActivityStep swarmClearedAfterKey swarmClearedAtStep goalActive goalLastStartKey goalLastStartStep goalClearedAfterKey goalClearedAtStep")
	restore(d, defaults, "debugTurnStreak boostDetected lastBoostDetectedTurn lastBoostDetectedEventTs boostAlerted lastBoostPassTs lastPaidBoostTurn lastBoostAlertEventTs")
	restore(d, defaults, "turnAuditFloorTs turnAuditFloorStep lastPlanBoostKey lastPlanBoostNoticeHash lastPlanBoostPromptKey lastPrePlanReviewTurn lastPrePlanReviewedPromptKey lastLightExecKey lastLightExecTurn lastSettingsOverrideTailKey lastContextTokens lastInitialNumSteps resolvedSteps")
	a.retainFailures(resume, gate != nil || strict != nil || plan != nil)
	d["postCompactCourtesyPending"] = !resume
	a.reset = true
	code := "compact_reset"
	if !resume {
		restore(d, defaults, "turnUnattendedGoal turnRetryOverride turnAllowTestWeakening turnAllowStubPlaceholder lastTurnSignals")
	} else {
		code = "compact_continue"
		for _, row := range []Object{plan, strict} {
			if row != nil {
				row["carriedAcrossCompact"] = false
			}
		}
		if a.settings.GateEnabled() {
			gate = a.newGate(gate, false, true)
		}
	}
	d["freePlan"], d["strictReview"], d["deliveryGate"] = plan, strict, gate
	return a.result(code, "")
}

// Preserve scoped failures even with the optional delivery gate disabled.
// Store neither the prompt nor raw output. The first unrelated task starts
// independently, and each genuine rerun must cover the original scope.
func (a *invocation) retainFailures(active, hasLedger bool) {
	prior := obj(a.next, "verificationCarry")
	failures := p.Objects(a.metrics["unresolvedVerifyFailures"])
	if !on(prior, "active") && len(failures) == 0 {
		failures = p.Objects(prior["failures"])
	}
	if len(failures) == 0 && !hasLedger {
		delete(a.next, "verificationCarry")
		return
	}
	files := p.TrimmedStrings(prior["files"])
	for _, ev := range a.events {
		if ev["kind"] != "edit" || on(ev, "failed") || on(ev, "looksLikePlanPath") || on(ev, "hasArtifactMeta") {
			continue
		}
		for _, name := range p.TrimmedStrings(ev["editPaths"]) {
			file := path.Base(strings.ReplaceAll(name, "\\", "/"))
			if strings.Contains(file, ".") {
				files = append(files, file)
			}
		}
	}
	if len(failures) > 0 || len(files) > 0 {
		a.next["verificationCarry"] = Object{"active": active, "failures": failures, "files": unique(files)}
	} else {
		delete(a.next, "verificationCarry")
	}
}
func refersToEdit(text string, saved Object) bool {
	if saved == nil || !strings.Contains(text, ".") || !intent.HasDirectFixOrChangeIntent(text) {
		return false
	}
	for _, f := range p.TrimmedStrings(saved["files"]) {
		if strings.Contains(text, f) {
			return true
		}
	}
	return false
}

const newTaskPattern = `(?i)(?:^|[\s，,。；;])(?:换个任务|换一个任务|新任务|全新任务|切换(?:到|成)?新任务|另起一个|不用管刚才|先不管刚才|忘掉刚才|忽略刚才|switch\s+to\s+a\s+new\s+task|new\s+unrelated\s+task|different\s+task|forget\s+the\s+previous|ignore\s+the\s+previous)`

func continuation(prose, text string) bool {
	return textutil.Match(`^(?:(?:好的?|嗯|行|那|现在|接下来|然后)?[，,\s]*(?:请你?|帮我|麻烦|咱们|我们)?\s*)?(?:继续|接着|接续|恢复上下文|回到刚才|把(?:刚才|前面|上面|剩下|剩余|未完成|原|当前)|完成(?:刚才|前面|上面|剩下|剩余|未完成|原|当前))`, prose) ||
		textutil.Match(`(?i)^(?:(?:ok(?:ay)?|sure|great|now|next|then)[,\s]+)?(?:(?:please|kindly|let['’]s|can\s+(?:you|we)|could\s+(?:you|we)|help\s+me)\s+)?(?:continue|resume|proceed|finish|complete|pick\s+up|carry\s+on|go\s+ahead)\b`, prose) ||
		textutil.Match(`(?i)(?:(?:刚才|前面|上面|上次|原|当前)(?:那个|这个|的)?(?:任务|改动|修改|修复|测试|验证|工作|问题)|(?:the\s+)?(?:same|previous|prior|remaining|unfinished|original)\s+(?:[\w-]+\s+){0,4}(?:task|fix|change|changes|work|test|tests|issue|bug)\b)`, prose) ||
		textutil.Match(`(?i)\bctx_resume\s*\(`, text)
}
func (a *invocation) agentLift(row Object) bool {
	lift := a.delta == "allow" && on(row, "delegationProhibited")
	review := a.settings.RequireExplicitSubagents && p.At(a.current, "explicitDelegation", "scope") == "research"
	return a.newTurn && !a.pivot && (lift || review) && on(row, "reviewRequested") && !on(row, "reviewCompleted")
}
func (a *invocation) planCheck() Object {
	if !a.approved() {
		return nil
	}
	text := raw(a.tail["planCheckText"])
	if a.planRequest != "" {
		return v.RequestedProjectCheck(a.planRequest+"\n"+text, a.roots)
	}
	if request := v.RequestedProjectCheck(text, a.roots); request != nil {
		return request
	}
	return obj(a.inherited, "requestedCheck")
}
func (a *invocation) newGate(prior Object, carry, compact bool) Object {
	d := gateTemplate(a.count())
	if prior != nil {
		d = copyWith(prior, Object{"key": fmt.Sprintf("turn:%d", a.count()), "carriedAcrossCompact": carry})
	} else if compact {
		d["progressOrders"] = []Object{}
	}
	prefs := v.PlanPreferences(transcript.NoFences(a.user))
	d["skipCheck"] = on(prefs, "skipCheck") || !compact && on(a.inherited, "skipCheck")
	if on(a.current, "allowTestWeakening") || !compact && on(a.inherited, "allowTestWeakening") {
		d["allowTestWeakening"] = true
	}
	requested := obj(a.current, "requestedCheck")
	if requested == nil && !compact {
		requested = a.planCheck()
	}
	if requested == nil {
		requested = obj(prior, "requested")
	}
	d["requested"] = requested
	return d
}
func (a *invocation) ledgers(pending bool) {
	keep := a.resumeAfterCompact(pending)
	a.advanceReviews(keep)
	a.advanceGate(keep)
	a.reviewPreferences(pending)
	if a.newTurn && syncBan(a.next, a.delta) {
		a.changed = true
	}
	a.forbid = a.delta != "allow" && (a.delta == "forbid" || on(a.next, "sessionForbidsSubagents") || on(a.current, "forbidsSubagents"))
	a.declines = a.settings.RequireExplicitSubagents || a.forbid || a.delta != "allow" && on(a.current, "declinesDelegation")
	a.noSwitch = on(a.current, "declinesModelSwitch")
	if on(a.approval, "requiresConfirmation") {
		a.block = obj(a.approval, "activePlanBlock")
	}
}

// An empty wakeup or a request for compaction advice preserves the
// ledgers without activating a previously paused task.
func (a *invocation) resumeAfterCompact(pending bool) bool {
	if a.newTurn && len(a.slash) == 0 && !a.approved() && !a.revision() {
		a.compact = intent.DetectCompactConversationRequest(a.user)
	}
	native := !on(a.next, "manualResumePending") && (on(a.next, "swarmActive") || on(a.next, "goalActive"))
	guide := on(a.compact, "requested") && !native && !on(a.approval, "requiresConfirmation")
	plan, strict, gate := obj(a.next, "freePlan"), obj(a.next, "strictReview"), obj(a.next, "deliveryGate")
	carried := on(plan, "carriedAcrossCompact") || on(strict, "carriedAcrossCompact") || on(gate, "carriedAcrossCompact")
	prose := strings.TrimSpace(a.prose)
	a.pivot = textutil.Match(newTaskPattern, prose)
	keep := a.user == "" || guide
	saved := obj(a.next, "verificationCarry")
	resumable := pending || on(a.tail, "sawCompactInTail") || carried || saved != nil
	a.carry = a.newTurn && resumable && !a.pivot && (continuation(prose, a.user) || refersToEdit(a.full, saved))
	if a.newTurn && !keep {
		if saved != nil {
			if a.carry {
				a.next["verificationCarry"] = copyWith(saved, Object{"active": true})
			} else {
				delete(a.next, "verificationCarry")
			}
			a.metrics = a.analyze()
		}
		if a.pivot && !on(a.options, "journalGap") {
			delete(a.next, "journalGap")
		}
	}
	return keep
}

func (a *invocation) advanceReviews(keep bool) {
	plan, strict := obj(a.next, "freePlan"), obj(a.next, "strictReview")
	if plan != nil {
		resume := on(plan, "carriedAcrossCompact") && (a.carry || keep)
		approved := a.sameTurn && intent.ConfirmsPlan(a.user) || on(a.approval, "approvedNotice")
		retain := resume || a.agentLift(plan) || approved
		if !a.trackPlan() || a.revision() || a.newTurn && !retain {
			plan = nil
		} else {
			if a.newTurn && !keep && on(plan, "carriedAcrossCompact") {
				plan = copyWith(plan, Object{"carriedAcrossCompact": false})
			}
			plan = v.AdvancePlan(plan, a.events)
		}
		a.put("freePlan", plan)
	}
	if !a.settings.StrictDeliveryMode {
		a.put("strictReview", nil)
	} else if a.newTurn && strict != nil {
		switch {
		case on(strict, "carriedAcrossCompact") && keep:
		case on(strict, "carriedAcrossCompact") && a.carry:
			a.put("strictReview", copyWith(strict, Object{"carriedAcrossCompact": false}))
		case !a.agentLift(strict):
			a.put("strictReview", nil)
		}
	}
}

func (a *invocation) advanceGate(keep bool) {
	if !a.settings.GateEnabled() {
		a.put("deliveryGate", nil)
		return
	}
	gate := obj(a.next, "deliveryGate")
	if a.newTurn || gate == nil {
		if !on(gate, "carriedAcrossCompact") || !keep && !a.carry {
			gate = nil
		}
		gate = a.newGate(gate, keep, false)
		a.changed = true
	}
	a.put("deliveryGate", v.AdvanceDeliveryGate(gate, a.events, a.settings.DeliveryTestCommand))
}

func (a *invocation) reviewPreferences(pending bool) {
	a.skipCold = on(a.current, "skipPrePlanReview")
	if a.user != "" {
		a.cold = intent.ClassifyPrePlanColdReviewSuppression(a.reviewInput())
	} else {
		a.cold = Object{"suppress": on(a.saved, "suppressPrePlanColdReview")}
	}
	prose := strings.TrimSpace(a.prose)
	first := on(a.tail, "sawCompactInTail") && (a.tail["hasNonCompactUserInputAfterCompact"] == false || num(a.tail, "nonCompactUserInputsAfterCompact") == 1 && a.user != "" && p.UserText(a.latest) == a.user)
	why := str(a.cold, "reason")
	a.courtesy = a.newTurn && (pending || first) && len(a.slash) == 0 && !p.OneOf(why, "explicit_request", "replan_override") && (why == "post_compact_resume" || textutil.Match(`(?i)^(?:继续|接着|continue|resume|go\s+on|proceed)(?:[，,。.!\s]*)$`, prose))
}

func (a *invocation) reviewInput() Object {
	return Object{"rawText": a.user, "intentProse": a.prose, "activeSlash": a.slash}
}
