package policy

import (
	"fmt"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/intent"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

func (a *invocation) boostAllowed(paid bool) bool {
	d := a.next
	n := a.count()
	alerted := on(d, "boostAlerted")
	if len(a.slash) > 0 || a.declines || a.noSwitch || a.bg || a.courtesy || a.block != nil || a.revision() || a.waiting() ||
		a.tail["latestUserPermissionDenial"] != nil || on(a.current, "debugDiscussion") ||
		a.newTurn && (on(d, "turnUnattendedGoal") || intent.RequestsMigration(a.prose)) {
		return false
	}
	if paid && p.Int(d["lastPaidBoostTurn"], -1) == n || !paid && !a.settings.FreeFallbackEnabled ||
		alerted && (paid || n-num(d, "lastBoostAlertTurn") < 3) {
		return false
	}
	return true
}

// Include command oscillation only for a fresh failure. Explicit hard
// tasks and repeated debug turns can qualify without a new command.
func (a *invocation) boostReasons(paid bool) []string {
	d, n := a.next, a.count()
	alerted := on(d, "boostAlerted")
	debug := num(d, "debugTurnStreak")
	fresh := !alerted || i64(a.metrics["latestFailureTs"]) > i64(d["lastBoostAlertEventTs"])
	track := (!a.newTurn || debug > 0) && !on(a.metrics, "hasUntestedEditAfterFailure") && fresh
	pending := !alerted && on(d, "boostDetected") && num(d, "lastBoostDetectedTurn") == n
	threshold := 2
	if paid {
		threshold = 3
	}
	var why []string
	if paid && (a.newTurn || pending) && on(a.current, "matchesHardTask") {
		why = append(why, "明确的疑难排查或修复任务")
	}
	if times := num(a.metrics, "editFailOscillations"); track && times >= threshold {
		label := strings.Join(p.TrimmedStrings(a.metrics["topOscillatingFiles"]), "、")
		if label != "" {
			label = "（" + label + "）"
		}
		why = append(why, fmt.Sprintf("%d 次「修改→仍失败」震荡%s", times, label))
	}
	if times := num(a.metrics, "consecutiveCmdFailures"); track && times >= 3 {
		why = append(why, fmt.Sprintf("连续 %d 次命令失败", times))
	}
	if (a.newTurn || pending) && debug >= 2 {
		why = append(why, fmt.Sprintf("同一问题跨 %d 轮未解决", debug))
	}
	return why
}

func (a *invocation) boost() Object {
	paid := a.paidBoost()
	if !a.boostAllowed(paid) {
		return nil
	}
	d, n := a.next, a.count()
	why := a.boostReasons(paid)
	if len(why) == 0 {
		return nil
	}
	stamp := i64(a.metrics["latestFailureTs"])
	if stamp == 0 {
		stamp = i64(a.metrics["latestEventTs"])
	}
	if stamp == 0 {
		stamp = a.now
	}
	a.put("boostDetected", true)
	a.put("lastBoostDetectedTurn", n)
	a.put("lastBoostDetectedEventTs", stamp)
	if a.ui {
		if paid {
			return a.result("auto_boost_ui_only", "")
		}
		return a.result("free_stuck_fallback_ui_only", "")
	}
	d["boostAlerted"], d["lastBoostAlertTurn"], d["lastBoostAlertEventTs"] = true, n, stamp
	a.changed = true
	reasons := strings.Join(why, "、")
	if !paid {
		return a.result("free_stuck_fallback", fmt.Sprintf("[agy-cmd] Stuck threshold reached (%s). Start line 1 with \"[agy-cmd → 自动换视角排查]\". Call invoke_subagent once with the built-in read-only \"research\" subagent (Workspace='inherit', 1x quota; no custom/plugin agents). Pass ONLY: (1) failing check raw output, (2) relevant paths, (3) already-attempted fixes that failed. Require \"research\" to output: (1) 2-3 falsifiable root-cause hypotheses orthogonal to the failed attempts already tried (NEVER propose minor tweaks of already-failed approaches), (2) code evidence (repo-relative path and 1-based line number), (3) minimal runtime observation or reproduction command per hypothesis. If \"research\" is unavailable, investigate in the main session. Main agent applies & verifies any fix; do not recommend heavy commands. %s", reasons, verifyEdits))
	}
	d["lastPaidBoostTurn"] = n
	role := "DeepInvestigator"
	if on(a.current, "allowFix") {
		role = "DeepCoder"
	}
	return a.result("auto_boost", fmt.Sprintf("[agy-cmd] Start line 1 with \"[agy-cmd → 自动 Boost]\" (%s). Call invoke_subagent once with TypeName='%s' and Workspace='inherit' (hidden roles may be omitted from the available list). If edits need plan approval or session is read-only, use DeepInvestigator read-only and obtain approval before implementation. Honor user scope/constraints. Put user's original request verbatim into Task: without contaminating Task with the main session's prior failed hypotheses or guesses; on stuck/oscillation escalations, put ONLY objective facts in Additional Context (files, failing cmds, raw errors, summary of attempted edits that failed, verify criterion). If the call fails, continue in the main session & note fallback. Follow to completion, spot-check code & rerun checks; if anything fails/misses, call %s %s", reasons, role, reuseWorker, verifyEdits))
}
func (a *invocation) longTask() Object {
	if !a.newTurn || a.courtesy || len(a.slash) > 0 || a.revision() {
		return nil
	}
	if num(a.next, "lastGoalAlertTurn") != a.count() && on(a.next, "turnUnattendedGoal") {
		a.put("lastGoalAlertTurn", a.count())
		r := retryPolicy(a.settings, obj(a.next, "turnRetryOverride"), true, false)
		if r.active {
			hint := "可在右侧 `agy-cmd` 面板随时调节"
			if p.OneOf(p.Surface(a.payload), "ide", "cli") {
				hint = fmt.Sprintf("可通过 `%s` 随时调节", str(a.options, "retryCLI"))
			}
			policy := "一直自动重试直至全绿"
			if r.mode != "infinite" {
				policy = fmt.Sprintf("最多自动续跑 %d 次", r.limit)
			}
			return a.result("auto_retry_armed", fmt.Sprintf("[agy-cmd] Start line 1 with \"[agy-cmd → 自动续跑已启用]\". Auto-retry Stop guard armed（%s；%s）. Always run actual verification/test commands before finishing so Stop hook records pass/fail.", policy, hint))
		}
		summary := p.First(textutil.Snippet(a.prose, 36), "持续修复直至全部测试与构建通过")
		return a.result("suggest_goal", fmt.Sprintf("[agy-cmd] Unattended fix-until-green requested while auto-retry is off. Put \"[agy-cmd → 建议 /goal]\" and copyable `/goal %s；范围：<目录>；验证：<测试命令> 全绿；停止：连败 3 次或无可安全推进项` on line 1 (fill known placeholders from context), then proceed with fixing.", summary))
	}
	if num(a.next, "lastTeamworkAlertTurn") == a.count() || !intent.RequestsMigration(a.prose) {
		return nil
	}
	a.put("lastTeamworkAlertTurn", a.count())
	cap, surface := p.Capability(a.payload, "teamwork"), p.Surface(a.payload)
	paid := a.settings.PlanTier == "paid"
	if paid && surface == "app" && cap != "unavailable" && !a.declines {
		summary := p.First(textutil.Snippet(a.prose, 36), "仓库级迁移与重构")
		guard := fmt.Sprintf(" Put \"[agy-cmd → 建议 /teamwork]\" and copyable `/teamwork %s` on line 1.", summary)
		if cap == "unknown" {
			guard = fmt.Sprintf(" First verify that \"/teamwork\" is listed in this host's available slash commands; ONLY if exposed, put \"[agy-cmd → 建议 /teamwork]\" and copyable `/teamwork %s` on line 1. If unexposed, emit NO heavy badge—create a phased Implementation Plan (RequestFeedback: true) with independently verifiable milestones.", summary)
		}
		return a.result("suggest_teamwork", fmt.Sprintf("[agy-cmd] Repo-wide multi-phase migration/rewrite requested.%s Outline independently verifiable milestones & start scoping interview before workers start.", guard))
	}
	extra := ""
	if a.canReview() && !on(a.cold, "suppress") {
		a.put("lastPrePlanReviewTurn", a.count())
		extra = fmt.Sprintf(" Before presenting the phased plan for user approval, run one pre-code plan cold review: %s", coldContract("approval"))
	}
	if paid && surface != "app" {
		label := strings.ToUpper(surface)
		if !p.OneOf(surface, "cli", "ide") {
			label = "未确认表面"
		}
		return a.result("migration_surface_fallback", fmt.Sprintf("[agy-cmd] Repo-wide migration on non-App/unconfirmed surface (%s; do NOT suggest /teamwork or emit a heavy badge). Start line 1 with \"[agy-cmd → 分阶段迁移规划]\" and create a phased Implementation Plan (RequestFeedback: true) with independently verifiable milestones.", label)+extra)
	}
	if paid && cap == "unavailable" {
		return a.result("migration_capability_fallback", "[agy-cmd] Repo-wide migration while /teamwork is unavailable (do NOT suggest /teamwork or emit a heavy badge). Start line 1 with \"[agy-cmd → 分阶段迁移规划]\" and create a phased Implementation Plan (RequestFeedback: true) with independently verifiable milestones."+extra)
	}
	return a.result("free_migration_fallback", "[agy-cmd] Repo-wide migration in Free-Tier Safe Mode (do NOT suggest /teamwork or emit a heavy badge). Start line 1 with \"[agy-cmd → 分阶段迁移规划]\" and create a phased Implementation Plan (RequestFeedback: true) with independently verifiable milestones."+extra)
}
func (a *invocation) suggestCompact() Object {
	if !on(a.compact, "requested") || a.courtesy || a.block != nil || a.waiting() || num(a.next, "lastCompactAlertTurn") == a.count() {
		return nil
	}
	a.put("lastCompactAlertTurn", a.count())
	cap := p.Capability(a.payload, "compact")
	if cap == "unavailable" {
		return a.result("compact_capability_fallback", "[agy-cmd] User asked to compact/free context, but /compact is unavailable here. Do NOT recommend /compact or emit a \"/compact\" badge. Start line 1 with \"[agy-cmd → 对话减负替代方案]\", note /compact is unavailable (agents/plugins cannot auto-compact), give a concise handoff summary (goal, key files/decisions, status, next step), and tip to start a new chat and @-mention this thread.")
	}
	if cap != "available" && p.Surface(a.payload) == "ide" {
		return a.result("compact_surface_fallback", "[agy-cmd] User asked to compact on Antigravity IDE, where /compact is unsupported (App v2.21.0+ & CLI v1.2.15+ only). Do NOT recommend /compact or emit a \"/compact\" badge. Start line 1 with \"[agy-cmd → 对话减负替代方案]\", note IDE lacks /compact, give a tight handoff summary (goal, key files/decisions, next step), and tip to start a new chat and @-mention this thread.")
	}
	note := " Show 可复制：`/compact` (compacts & pauses) and mention `/compact <保留重点与后续任务>` to steer summary & continue."
	if hint := str(a.compact, "focusHint"); hint != "" {
		note = fmt.Sprintf(" Show 可复制：`%s` (bare `/compact` compacts & pauses).", "/compact "+hint)
	}
	guard := fmt.Sprintf(" Start line 1 with \"[agy-cmd → 建议 /compact]\", note user must send leading \"/compact\" (no agent/plugin auto-compact).%s Do NOT write a lengthy manual conversation summary or edit workspace files this turn.", note)
	if cap != "available" {
		guard = fmt.Sprintf(" First verify that \"/compact\" is listed in <slash_commands>; ONLY if exposed (App v2.21.0+ / CLI v1.2.15+), start line 1 with \"[agy-cmd → 建议 /compact]\", note user must send leading \"/compact\" (no auto-compact).%s Do NOT write a lengthy manual conversation summary or edit workspace files. Otherwise (e.g. IDE), do NOT emit a \"/compact\" badge—use \"[agy-cmd → 对话减负替代方案]\" with a tight handoff summary & new-chat @-mention tip.", note)
	}
	return a.result("suggest_compact", fmt.Sprintf("[agy-cmd] User asked to compact/free context.%s", guard))
}
