package policy

import (
	"fmt"

	"github.com/zou172866/Antigravity-agy-cmd/internal/intent"
)

func (a *invocation) worker(auto bool) string {
	if a.pivot {
		return ""
	}
	draft := a.approved() && on(a.tail, "awaitingPlanReply") && !on(a.tail, "invokedNonResearchSubagentSinceUserInput")
	key := "currentFlash"
	if a.matches || draft {
		key = "previousFlash"
	}
	req := a.user
	if !auto && a.planRequest != "" {
		req = a.planRequest
	}
	return intent.FlashContinuationID(obj(a.tail, key), req)
}
func (a *invocation) executorGate(auto bool) Object {
	opts := Object{
		"targetModel": a.settings.LightExecutorModel, "activeModel": a.activeModel, "settingsModel": a.settingsModel,
		"orchestratorDetected": a.orchestrator, "contextTokens": a.tokens, "prevDebugTurnStreak": a.prevStreak,
		"debugTurnStreak": num(a.next, "debugTurnStreak"), "metrics": a.metrics,
	}
	if auto {
		opts["mode"], opts["intentProse"] = "auto", a.full
		if !a.pivot {
			opts["metrics"] = a.previousMetrics
		}
	} else {
		opts["mode"], opts["intentProse"], opts["rawText"], opts["planCheckText"] = "plan_approved", a.prose, a.user, str(a.tail, "planCheckText")
		if a.planRequest != "" {
			opts["intentProse"], opts["rawText"] = intent.ExtractProseForIntent(a.planRequest), a.planRequest
		}
	}
	return intent.EvaluateLightExecutorGate(opts)
}
func (a *invocation) planExecutor(key string) Object {
	if key == str(a.next, "lastLightExecKey") {
		return a.planResult("steady_state")
	}
	gate := a.executorGate(false)
	code := "approved_plan_light_executor"
	if gate["reasonCode"] == sameLowFallback {
		code = sameLowFallback
	} else {
		if !on(gate, "eligible") {
			return a.result(str(gate, "reasonCode"), "")
		}
		a.next["lastLightExecKey"], a.next["lastLightExecTurn"] = key, a.count()
		if plan := obj(a.next, "freePlan"); plan != nil && !a.ui {
			a.next["freePlan"] = copyWith(plan, Object{"lightExecutorSuggested": true, "lightExecutorDispatched": false})
		}
	}
	if a.ui {
		return a.planResult("approved_plan_light_executor_ui_only")
	}
	return a.result(code, a.lightMessage(false, a.planNeedsCold(), on(obj(a.next, "deliveryGate"), "skipCheck"), gate))
}
func (a *invocation) canPlan() bool {
	return a.newTurn && !a.courtesy && !a.ui && !a.declines && a.block == nil && !a.waiting() && !a.approved() && !a.revision()
}
func (a *invocation) autoExecutor() Object {
	if a.settings.LightExecutorMode != "auto" || !a.canPlan() || a.cold["reason"] == "post_compact_resume" ||
		len(a.slash) > 0 || a.noSwitch || on(a.current, "debugDiscussion") || num(a.next, "lastLightExecTurn") == a.count() || !intent.HasSubstantiveExecutionIntent(a.full) {
		return nil
	}
	gate := a.executorGate(true)
	fallback := gate["reasonCode"] == sameLowFallback
	if !on(gate, "eligible") && !fallback {
		a.lightSkip = str(gate, "reasonCode")
		return nil
	}
	code := "light_executor_auto"
	if fallback {
		code = sameLowFallback
	} else {
		a.next["lastLightExecTurn"] = a.count()
	}
	cold := a.canReview() && !on(a.cold, "suppress") && (!fallback || intent.ShouldTriggerPrePlanColdReview(a.reviewInput()))
	if cold {
		a.next["lastPrePlanReviewTurn"] = a.count()
	}
	if a.reviewEnabled() && !on(a.current, "skipReview") {
		plan := Object{"key": fmt.Sprintf("light_auto:%d", a.count()), "skipCheck": on(a.current, "skipCheck"), "skipReview": false,
			"reviewOnly": true, "requested": nil, "wroteSource": false, "reminded": false, "reviewRequested": false, "scopes": Object{}}
		if !fallback {
			plan["lightExecutorSuggested"], plan["lightExecutorDispatched"] = true, false
		}
		if on(a.current, "allowTestWeakening") {
			plan["allowTestWeakening"] = true
		}
		a.next["freePlan"] = plan
	}
	a.changed = true
	skip := on(a.current, "skipCheck") || on(obj(a.next, "deliveryGate"), "skipCheck")
	return a.result(code, a.lightMessage(true, cold, skip, gate))
}
func (a *invocation) coldReview() Object {
	if !a.canPlan() || !a.canReview() || on(a.cold, "suppress") || !intent.ShouldTriggerPrePlanColdReview(a.reviewInput()) {
		return nil
	}
	a.put("lastPrePlanReviewTurn", a.count())
	return a.result("pre_plan_cold_review", "[agy-cmd → 写码前计划冷审] Inspect read-only & draft plan first; skip trivial (1-2 low-risk files). Before approval: "+coldContract("approval"))
}
