package policy

import (
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/audit"
	"github.com/zou172866/Antigravity-agy-cmd/internal/evidence"
	"github.com/zou172866/Antigravity-agy-cmd/internal/intent"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/settings"
	"github.com/zou172866/Antigravity-agy-cmd/internal/store"
	"github.com/zou172866/Antigravity-agy-cmd/internal/transcript"
)

// One invocation may emit at most one intervention. The lifecycle and ledger
// reductions run before routing; no rule mutates persistent state on its own.
type invocation struct {
	turn
	initial, number, prevStreak                                  int
	reset, ui, newTurn, bg, sameTurn, matches, directNotice      bool
	envelope, latest, user, inputHash, prose, full, directives   string
	userKey, promptKey, planRequest                              string
	prior, saved, current, approval, inherited                   Object
	slash                                                        map[string]bool
	events                                                       []Object
	previousMetrics, metrics, facts, weak                        Object
	activeModel, settingsModel                                   string
	orchestrator                                                 bool
	tokens                                                       int
	compact, cold, block                                         Object
	courtesy, carry, pivot, forbid, declines, noSwitch, skipCold bool
	delta, lightSkip                                             string
}

func (c *Context) BeforeInvocation() Object {
	a := invocation{turn: c.turn(), initial: hostNumber(c.payload, "initialNumSteps", "initial_num_steps"),
		number: hostNumber(c.payload, "invocationNum", "invocation_num"), ui: on(c.options, "uiOnly")}
	switch {
	case c.payload == nil:
		return a.result("empty_payload", "")
	case p.Worker(c.payload):
		return a.result("subagent_skip", "")
	case a.number == 0 && c.idle(nil):
		return a.result("host_idle_wakeup", "")
	}
	a.load()
	a.models()
	a.identify()
	// A wakeup or a tool notification cannot restart a canceled turn.
	if on(a.previous, "turnCanceled") && (!a.newTurn || a.user == "") {
		return a.result("steady_state", "")
	}
	previousCourtesy := on(a.next, "postCompactCourtesyPending")
	if a.newTurn {
		a.begin()
		if cmd := p.Compact(a.user); cmd.Requested {
			return a.compress(cmd.Continue)
		}
		a.debug()
	}
	a.ledgers(previousCourtesy)
	if hit := a.planBlock(); hit != nil {
		return hit
	}
	if code := a.nativeMode(); code != "" {
		return a.result(code, "")
	}
	if hit := a.approvedPlan(); hit != nil {
		return hit
	}
	a.inspectWork()
	if hit := a.reviewPlan(); hit != nil {
		return hit
	}
	if hit := a.suggestCompact(); hit != nil {
		return hit
	}
	if hit := a.boost(); hit != nil {
		return hit
	}
	if hit := a.longTask(); hit != nil {
		return hit
	}
	if hit := a.autoExecutor(); hit != nil {
		return hit
	}
	if hit := a.coldReview(); hit != nil {
		return hit
	}
	if hit := a.disclose(); hit != nil {
		return hit
	}
	if a.courtesy {
		return a.result("post_compact_courtesy", "")
	}
	return a.result(p.First(a.lightSkip, "steady_state"), "")
}
func (a *invocation) result(code, msg string) Object {
	d := Object{"nextState": a.next, "injectStep": nil, "shouldResetEvents": a.reset, "reasonCode": code, "stateChanged": a.changed, "metrics": a.metrics}
	if msg != "" && !a.ui {
		d["injectStep"] = Object{"systemMessage": Object{"systemMessage": msg}}
	}
	return d
}
func (a *invocation) load() {
	a.latest = str(a.tail, "latestUserInput")
	a.envelope = a.Context.envelope(a.number <= 0)
	a.user = p.UserText(a.envelope)
	a.userKey = str(a.tail, "latestUserInputKey")
	a.promptKey = str(a.tail, "latestPlanPromptKey")
	a.inputHash = intent.HashUserInput(a.user)
	a.prior = obj(a.previous, "lastTurnSignals")
	legacy := str(a.previous, "lastUserInput")
	if a.prior == nil && legacy != "" {
		a.prior = intent.DeriveTurnSignals(legacy, a.roots)
	}
	if a.initial >= 0 && a.initial < p.Int(a.previous["lastInitialNumSteps"], -1) {
		// A host rewind changes the step timeline. User restrictions, unknown
		// extension fields and worker isolation are session scoped.
		reset := copyWith(a.previous, store.Default())
		for _, k := range []string{"sessionForbidsSubagents", "lightExecWorkerIds", "sessionUnbaselinedTests", "manualResumePending"} {
			reset[k] = a.previous[k]
		}
		if a.input() == "" {
			a.envelope, a.user, a.inputHash = "", "", ""
			a.latest, a.userKey = "", ""
		}
		delete(reset, "verificationCarry")
		for _, mode := range []string{"swarm", "goal"} {
			if on(reset, "manualResumePending") || str(a.previous, mode+"ClearedAfterKey") != "" {
				m := stepMark(a.initial)
				reset[mode+"ClearedAfterKey"], reset[mode+"ClearedAtStep"] = m.key, m.step
			}
		}
		a.next = reset
		a.reset, a.changed = true, true
		a.events = []Object{}
	} else {
		if legacy != "" && str(a.next, "lastUserInputHash") == "" {
			a.next["lastUserInputHash"] = intent.HashUserInput(legacy)
		}
		if a.prior != nil {
			a.next["lastTurnSignals"] = a.prior
		}
		a.events = a.reconcile()
	}
	delete(a.next, "lastUserInput")
	if a.initial >= 0 {
		a.put("lastInitialNumSteps", a.initial)
	}
	a.prevStreak = num(a.next, "debugTurnStreak")
	a.metrics = a.analyze()
	a.previousMetrics = a.metrics
	if ids, changed := mergeWorkers(a.next, a.tail); changed {
		a.next["lightExecWorkerIds"] = ids
		a.changed = true
	}
	if a.settings.LightExecutorMode != "off" && on(a.next, "lightExecOffNoticed") {
		a.put("lightExecOffNoticed", false)
	}
	if ts := i64(a.metrics["latestPassTs"]); ts > i64(a.next["lastBoostPassTs"]) && ts >= max(i64(a.next["lastBoostAlertEventTs"]), i64(a.next["lastBoostDetectedEventTs"])) && num(a.metrics, "consecutiveCmdFailures") == 0 && num(a.metrics, "editFailOscillations") == 0 {
		a.next["boostAlerted"], a.next["boostDetected"], a.next["lastBoostPassTs"] = false, false, ts
		a.changed = true
	}
}
func (a *invocation) analyze() Object {
	return evidence.AnalyzeTurn(a.events, max(0, i64(a.next["lastTurnStartTs"])-1000), p.Int(a.next["turnAuditFloorStep"], -1), obj(a.next, "verificationCarry"))
}

// A wakeup can arrive before the transcript contains the new user
// message. A repeated approval click is distinguished by its prompt key.
func (a *invocation) resolveTurnBoundary() {
	last := str(a.next, "lastTurnUserInputKey")
	latest := p.UserText(a.latest)
	a.matches = a.userKey != "" && (latest == "" || latest == a.user)
	same := a.inputHash == str(a.next, "lastUserInputHash")
	key := stepKey(a.userKey)
	priorStep := p.Int(a.next["lastTurnInitialSteps"], -1)
	flushed := last == "" && a.matches && same && key >= 0 && key <= priorStep
	a.sameTurn = flushed || a.userKey != "" && a.userKey == last
	rolled := on(a.tail, "tailRolledOverWithoutUserInput")
	notice := a.input() != "" && transcript.IsPlanApprovalNotice(a.input()) && !rolled
	a.directNotice = notice && a.input() != a.latest
	clicked := a.directNotice || notice && a.waiting() && a.promptKey != "" && a.promptKey != str(a.next, "lastPlanBoostPromptKey")
	unflushed := a.latest != "" && a.envelope == ""
	repeated := (a.input() == "" || !clicked && same) && a.count() > 0 && (a.sameTurn || rolled)
	a.bg = a.reset && a.input() == "" || a.number == 0 && (unflushed || repeated)
	first := a.number == 0 && (a.initial != priorStep || !same || a.count() == 0)
	implicit := a.number < 0 && a.user != "" && !same
	a.newTurn = !a.bg && (first || implicit)
	if !a.newTurn && last == "" && a.matches && (a.number > 0 || flushed) {
		a.put("lastTurnUserInputKey", a.userKey)
	}
}

func (a *invocation) identify() {
	if a.number > 0 {
		a.saved = obj(a.next, "lastTurnSignals")
	}
	a.slash = p.Slash(a.user)
	if a.user == "" {
		for _, cmd := range p.TrimmedStrings(a.saved["activeSlash"]) {
			a.slash[cmd] = true
		}
	}
	a.resolveTurnBoundary()
	stamp := i64(a.next["lastTurnStartTs"])
	if a.newTurn {
		stamp = a.now
	}
	a.approval = intent.ResolvePendingPlanApprovalState(a.envelope, a.tail, obj(a.metrics, "latestPlanModeBlock"), stamp, a.settings.PlanFallbackEnabled)
	if a.approved() {
		a.planRequest = p.UserText(str(a.tail, "planRequest"))
		a.inherited = a.prior
		if a.planRequest != "" {
			a.inherited = intent.DeriveTurnSignals(a.planRequest, a.roots)
		}
	}
	if a.user != "" {
		a.current, a.full, a.prose, a.directives = intent.AnalyzeTurn(a.user, a.roots)
		a.delta = str(a.current, "subagentPolicyDelta")
	} else {
		a.current = a.saved
	}
}
func (a *invocation) begin() {
	d := a.next
	if a.user != "" {
		d["postCompactCourtesyPending"] = false
	}
	floor := -1
	for _, e := range a.events {
		if n, ok := intent.ParseNonNegInt(e["stepIdx"]); ok {
			floor = max(floor, n)
		}
	}
	d["userTurnCount"] = a.count() + 1
	// A tool callback can precede the first invocation of the same turn.
	prior := obj(d, "explicitDispatch")
	if a.inputHash != str(prior, "hash") || (a.inputHash == str(d, "lastUserInputHash") && num(prior, "turn") != num(d, "userTurnCount")) {
		delete(d, "explicitDispatch")
	}
	delete(d, "guardInputHash")
	delete(d, "guardInputKey")
	delete(d, "turnCanceled")
	delete(d, "turnRetryLimit")
	if a.settings.RequireExplicitSubagents {
		if grant := intent.ExplicitDelegation(a.user); grant != nil {
			a.current = copyWith(a.current, Object{"explicitDelegation": grant})
		}
	}
	d["lastUserInputHash"] = a.inputHash
	// Paid plans may have no review ledger. Keep the approved task's model
	// constraint in the turn itself for subsequent tool callbacks.
	if a.approved() && on(a.inherited, "declinesModelSwitch") {
		a.current = copyWith(a.current, Object{"declinesModelSwitch": true, "requestsLightSelf": false})
	}
	d["lastTurnSignals"] = a.current
	if a.matches && a.userKey != str(d, "lastTurnUserInputKey") {
		d["lastTurnUserInputKey"] = a.userKey
	} else {
		d["lastTurnUserInputKey"] = ""
	}
	if !transcript.IsPlanApprovalNotice(a.envelope) {
		d["lastPlanBoostNoticeHash"] = ""
	}
	d["lastTurnInitialSteps"] = nullableStep(a.initial)
	d["lastTurnStartTs"], d["turnAuditFloorTs"], d["turnAuditFloorStep"] = a.now, a.now, floor
	d["turnAllowTestWeakening"] = a.weakeningAllowed()
	d["turnAllowStubPlaceholder"] = audit.AllowsStubPlaceholder(a.user) || a.planRequest != "" && audit.AllowsStubPlaceholder(a.planRequest)
	defaults := store.Default()
	restore(d, defaults, "turnStubBaselines turnAutoRetries lastDanglingAskRetryStepKey lastDanglingAskRetryAskCount lastDanglingAskRetryUserKey turnBaseExecutionNum lastContinueEventSig testAuditNoticedSig todoAuditNoticedSig stubNudgeCount zeroEditNudged preToolInjectedCallIds")
	override := settings.ParseRetryOverride(a.directives)
	d["turnRetryOverride"] = override
	d["turnUnattendedGoal"] = intent.RequestsUnattendedGoal(a.directives) || override != nil && override["mode"] != "off"
	a.changed = true
}
func restore(d, defaults Object, names string) {
	for _, k := range strings.Fields(names) {
		d[k] = defaults[k]
	}
}
func (a *invocation) weakeningAllowed() bool {
	return on(a.current, "allowTestWeakening") || on(a.inherited, "allowTestWeakening")
}
func (a *invocation) count() int      { return num(a.next, "userTurnCount") }
func (a *invocation) waiting() bool   { return on(a.tail, "awaitingUserApprovalOrQuestion") }
func (a *invocation) approved() bool  { return on(a.approval, "isApproved") }
func (a *invocation) revision() bool  { return on(a.approval, "isRevisionRequested") }
func (a *invocation) trackPlan() bool { return a.settings.PlanTier == "free" || a.reviewEnabled() }
func (a *invocation) paidBoost() bool {
	return a.settings.PlanTier == "paid" && a.settings.BoostEnabled
}
func (a *invocation) debug() {
	had := num(a.metrics, "consecutiveCmdFailures") > 0 || num(a.metrics, "editFailOscillations") > 0 || len(list(a.metrics, "turnUnresolvedVerifyFailures")) > 0
	prose := intent.SanitizeProseForDebugIntent(a.prose)
	streak := 0
	switch {
	case intent.ExplicitErrorContinuation(prose):
		streak = 1
		if a.count() >= 2 {
			streak = max(2, a.prevStreak+1)
		}
	case intent.SoftContinuation(prose):
		if a.prevStreak > 0 || had {
			streak = max(2, a.prevStreak+1)
		}
	case intent.DebugInitial(prose):
		streak = a.prevStreak + 1
	default:
		if !had {
			a.next["boostAlerted"], a.next["boostDetected"] = false, false
		}
	}
	a.next["debugTurnStreak"] = streak
	if len(a.events) > 0 {
		a.metrics = a.analyze()
	}
}
