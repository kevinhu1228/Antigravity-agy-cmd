package policy

import (
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/evidence"
	"github.com/zou172866/Antigravity-agy-cmd/internal/intent"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/settings"
	"github.com/zou172866/Antigravity-agy-cmd/internal/transcript"
)

// Stop processes host exits before touching the journal. For normal exits a
// single reduction supplies the failure, delivery and review decisions.
type stopTurn struct {
	turn
	user, full, prose                                              string
	saved, override                                                Object
	forbid, goal                                                   bool
	events                                                         []Object
	metrics, facts                                                 Object
	unknown                                                        bool
	floor                                                          int64
	step                                                           int
	plan, gate, strict, status                                     Object
	skipTests, skipReview, skipGate, skipPlan, compact, skipChecks bool
	checks, pending                                                []Object
	failure                                                        Object
	unresolved, pass, direct, noEdit, delegated                    bool
	reviewKind                                                     string
	active                                                         reviewState
	reviewOpen                                                     bool
}

func (c *Context) Stop() Object {
	s := stopTurn{turn: c.turn()}
	if c.payload == nil || p.Worker(c.payload) {
		return s.result("subagent_or_empty", "", "")
	}
	term := c.term()
	if strings.TrimPrefix(term, "EXECUTOR_TERMINATION_REASON_") == "TERMINAL_CUSTOM_HOOK" {
		receipt := obj(c.options, "idleStopEvidence")
		if receipt == nil {
			receipt = Object{}
		}
		if c.idle(receipt) {
			return s.result("term_terminal_custom_hook", "not_run", "")
		}
	}
	if !p.OneOf(term, "NO_TOOL_CALL", "MODEL_STOP") || on(c.tail, "hostRateLimitStop") {
		if on(s.next, "goalActive") || readable(c.tail) && intent.HasFreshTranscriptGoalActivity(c.tail, s.next) {
			s.clearGoal()
		}
		if p.OneOf(term, "NO_TOOL_CALL", "MODEL_STOP") {
			return s.allow("host_rate_limit_or_runaway", "insufficient_evidence")
		}
		status := "not_run"
		if term == "USER_CANCELED" {
			status = "user_exempt"
		}
		return s.allow("term_"+strings.ToLower(term), status)
	}
	if c.payload["fullyIdle"] == false || c.payload["fully_idle"] == false {
		return s.allow("not_fully_idle", "insufficient_evidence")
	}
	s.readTurn()
	if code := s.nativeMode(); code != "" {
		return s.allow(code, "user_exempt")
	}
	s.measure()
	if result := s.question(); result != nil {
		return result
	}
	s.delivery()
	if s.status["invalidCustomCommand"] != nil && on(s.gate, "wroteSource") {
		return s.allow("delivery_gate_invalid_custom_command", "insufficient_evidence")
	}
	s.reviews()
	s.failures()
	return s.decide()
}
func (s *stopTurn) result(code, status, reason string) Object {
	decision := "allow"
	if reason != "" {
		decision = "continue"
	}
	out := Object{"decision": decision, "reason": reason, "reasonCode": code, "nextState": s.next, "stateChanged": s.changed, "metrics": s.metrics}
	if status != "" {
		out["verificationStatus"], out["exitReason"] = status, code
	}
	return out
}
func (s *stopTurn) finish(code, status, reason string) Object {
	// The carry is a pending obligation, not a second failure log. Remove it
	// only once a covering rerun is recorded and every open check is resolved.
	if status == "passed" && on(obj(s.next, "verificationCarry"), "active") && len(list(s.metrics, "unresolvedVerifyFailures")) == 0 {
		delete(s.next, "verificationCarry")
		s.changed = true
	}
	out := s.result(code, status, reason)
	prior := obj(s.next, "lastStopOutcome")
	if prior["decision"] != out["decision"] || prior["verificationStatus"] != status || prior["exitReason"] != code || prior["reasonCode"] != code {
		s.next["lastStopOutcome"] = Object{"decision": out["decision"], "verificationStatus": status, "exitReason": code, "reasonCode": code, "ts": s.now}
		out["stateChanged"] = true
	}
	return out
}
func (s *stopTurn) allow(code, status string) Object { return s.finish(code, status, "") }
func (s *stopTurn) readTurn() {
	delete(s.next, "lastUserInput")
	s.events = s.reconcile()
	s.unknown = s.incompleteReceipts()
	latest := str(s.tail, "latestUserInput")
	s.user = p.UserText(s.envelope(false))
	if k := str(s.tail, "latestUserInputKey"); str(s.next, "lastTurnUserInputKey") == "" && k != "" && s.user != "" && (p.UserText(latest) == "" || p.UserText(latest) == s.user) {
		s.put("lastTurnUserInputKey", k)
	}
	s.saved = obj(s.next, "lastTurnSignals")
	if s.saved == nil && str(s.previous, "lastUserInput") != "" {
		s.saved = intent.DeriveTurnSignals(str(s.previous, "lastUserInput"), s.roots)
	}
	s.full = intent.ExtractProseForIntent(s.user, true)
	delta, changed := s.applyRestrictions(s.next, s.user, s.full)
	s.changed = s.changed || changed
	s.forbid = delta != "allow" && (delta == "forbid" || on(s.next, "sessionForbidsSubagents") || on(s.saved, "forbidsSubagents"))
}
func (s *stopTurn) signal(key string, detect func(string) bool, text string) bool {
	if s.user == "" {
		return on(s.saved, key)
	}
	return detect(text)
}
func (s *stopTurn) nativeMode() string {
	manual := on(s.next, "manualResumePending")
	resume := s.user != "" && transcript.Resume(s.user)
	if goal := s.goalStatus(manual, resume); goal != "" {
		return goal
	}
	if manual {
		s.clearSwarm()
	}
	swarm := !manual && s.signal("leadingSwarm", intent.LeadingSwarmSlash, s.user)
	hostEnd := intent.IsHostSwarmEndedPayload(s.payload)
	activity := position(s.tail, "latestSwarmActivity")
	switch {
	case swarm, intent.HasFreshTranscriptSwarmActivity(s.tail, s.next) && !hostEnd && !resume:
		s.activate("swarm", "swarmLastActivity", activity)
	case hostEnd, resume, on(s.next, "swarmActive") && intent.IsTranscriptUserTurnAfterSwarmEnd(s.tail):
		s.clear("swarm", activity.fallback(position(s.next, "swarmLastActivity")))
	}
	if on(s.next, "swarmActive") || !manual && s.signal("leadingAutonomy", intent.LeadingAutonomySlash, s.user) {
		return "native_autonomy_active"
	}
	return ""
}

func (s *stopTurn) goalStatus(manual, resume bool) string {
	leading := !manual && s.signal("leadingGoal", intent.LeadingGoalSlash, s.user)
	goalSlash := p.Slash(s.user)["goal"]
	if s.user == "" {
		for _, v := range p.TrimmedStrings(s.saved["activeSlash"]) {
			goalSlash = goalSlash || v == "goal"
		}
	}
	valid := readable(s.tail)
	ended := valid && intent.IsTranscriptGoalEnded(s.tail)
	fresh := valid && intent.HasFreshTranscriptGoalActivity(s.tail, s.next)
	input := p.UserText(s.input())
	unflushed := input != "" && input != p.UserText(str(s.tail, "latestUserInput"))
	end := p.Int(s.tail["latestGoalEndStep"], -1)
	if leading && ended && (end >= 0 && p.Int(s.next["goalLastStartStep"], -1) > end || unflushed && input != p.UserText(str(s.tail, "latestGoalStartInput"))) {
		ended = false
	}
	switch {
	case manual, !leading && resume, !leading && ended && (intent.IsTranscriptUserTurnAfterGoalEnd(s.tail) || unflushed), !valid && on(s.next, "goalActive") && s.user != "" && !leading && !goalSlash:
		s.clearGoal()
	case leading || goalSlash || fresh || on(s.next, "goalActive"):
		if ended {
			s.clearGoal()
			return "native_goal_ended"
		}
		if fresh && !on(s.next, "goalActive") {
			s.activate("goal", "goalLastStart", position(s.tail, "latestGoalStart"))
		}
		return "native_goal_active"
	}
	return ""
}

func (s *stopTurn) measure() {
	if s.user != "" {
		s.prose = intent.ExtractProseForIntent(s.user)
	}
	s.override = obj(s.next, "turnRetryOverride")
	if s.override == nil {
		s.override = settings.ParseRetryOverride(s.prose)
	}
	s.goal = on(s.next, "turnUnattendedGoal") || intent.RequestsUnattendedGoal(s.full) || s.override != nil && s.override["mode"] != "off"
	s.floor = max(0, i64(s.next["lastTurnStartTs"])-1000)
	s.step = p.Int(s.next["turnAuditFloorStep"], -1)
	s.metrics = evidence.AnalyzeTurn(s.events, s.floor, s.step, obj(s.next, "verificationCarry"))
}
func (s *stopTurn) question() Object {
	if ask := obj(s.tail, "danglingAskQuestion"); ask != nil && s.override["mode"] != "off" {
		key := p.First(s.tail["latestUserInputKey"], s.next["lastDanglingAskRetryUserKey"], s.next["lastTurnUserInputKey"])
		n := num(s.tail, "askQuestionCountSinceUserInput")
		if s.next["lastDanglingAskRetryStepKey"] == ask["stepKey"] || s.next["lastDanglingAskRetryUserKey"] == key && n <= num(s.next, "lastDanglingAskRetryAskCount") {
			return s.allow("dangling_ask_already_retried", "not_run")
		}
		s.next["lastDanglingAskRetryStepKey"], s.next["lastDanglingAskRetryAskCount"], s.next["lastDanglingAskRetryUserKey"] = ask["stepKey"], n, key
		s.changed = true
		return s.finish("dangling_grill_me_missing_ask_question", "not_run", "[agy-cmd 追问补弹] 检测到你刚输出的追问回复以冒号收尾但漏掉了 ask_question 工具调用，导致询问卡片未弹出。请立即直接调用 ask_question 弹出刚才要确认的选项卡片（不要重复刚才已输出的正文）；若无需弹窗确认，请直接用完整句号回复说明并停下（无需再调用工具）。")
	}
	if on(s.tail, "awaitingUserApprovalOrQuestion") {
		return s.allow("awaiting_user_input", "not_run")
	}
	if s.tail["latestUserPermissionDenial"] != nil {
		return s.allow("user_denied_tool_permission", "user_exempt")
	}
	return nil
}
