package policy

import "fmt"

// These strings are part of the public prompt contract. Separating the
// message catalog from routing lets the parity suite compare exact text.
const (
	forbiddenContext = "main-session reasoning, self-justifications, summaries, or chat history"
	searchCallers    = "—search repo-wide (grep/symbol) for cross-file callers, refs, and configs."
	classifyFindings = "Classify every finding as Blocking or non-blocking (不阻断/不改变结论); no hedging."
	reuseWorker      = "send_message to the SAME worker's conversationId—NEVER spawn a second DeepCoder/DeepInvestigator instance."
	verifyEdits      = "Trust subagent read-only conclusions backed by file:line evidence; verify only key edit points instead of re-investigating from scratch."
	sameLowFallback  = "light_executor_same_low_unsupported_fallback"
)

func coldContract(stage string) string {
	if stage == "flash" {
		return "Skip if user opted out, approved across windows or missing draft/context. " + "Call invoke_subagent once TypeName='research' and Workspace='inherit' (built-in read-only). " + "Send ONLY specs, draft edits/risks/checks and paths. No reasoning or history. " + "Audit assumptions, gaps, ownership and regressions" + searchCallers + " Reply: Verdict: 通过 | 需修订, Blocking: path:line or missing req, Assumptions & Edge Cases. " + classifyFindings + " Revise once. On failure note skipped and proceed."
	}
	next := "then proceed to plan approval (RequestFeedback: true or inline plan)"
	if stage == "flash_lite" {
		next = "then dispatch TypeName='self'"
	}
	return "Skip if no concrete draft plan/repo context, already-approved cross-window plan, or pure handoff brief (never invoke 'research' with empty or missing context). " + "Call invoke_subagent once (<=1 round; NEVER loop) with TypeName='research' and Workspace='inherit' (1x read-only; NEVER invoke custom/plugin agents). " + "Isolation: no main reasoning/justifications/thought traces/summaries/history; send ONLY (1) reqs/constraints, (2) draft plan (paths/edits/edge cases/checks), (3) repo-relative paths. " + fmt.Sprintf("Audit: (1) assumptions vs files/configs, (2) missing reqs/edge cases, (3) boundary/ownership conflicts or regressions; go beyond listed paths%s ", searchCallers) + "Reply: Verdict: 通过 | 需修订, Blocking: (item + repo-relative path:line 1-based line number/missing req, or None), Assumptions & Edge Cases: (list/None). " + fmt.Sprintf("%s Revise once for blockers, %s. ", classifyFindings, next) + "If unavailable/fails, note skipped & proceed unblocked. Honor user skip."
}
func (a *invocation) gateClause(skip bool) string {
	if skip || !a.settings.GateEnabled() {
		return ""
	}
	custom := a.settings.DeliveryTestCommand
	if custom == "" {
		return " Delivery Test Gate is enabled: run final verify cmd once on main thread so Stop hook records an authoritative receipt."
	}
	if a.settings.LightExecutorModel == "same_low" {
		return fmt.Sprintf(" Delivery Test Gate is enabled. Run once on main thread: %s.", quoted(custom))
	}
	return fmt.Sprintf(" Delivery Test Gate is enabled (%s): run once on main thread so Stop hook records an authoritative receipt.", quoted(custom))
}
func sameLowMessage(auto, review, fallback bool, hint, badge, gate string) string {
	initial := "Use approved Plan Mode exit first. Skip trivial edits."
	if auto {
		initial = "Plan read-only. Pause for ambiguity, destructive/contract changes or Plan Mode. Skip trivial/read-only/debug."
	}
	cold := ""
	if review {
		cold = " Before edits, unless skipped, approved across windows or missing context: invoke_subagent once TypeName='research' and Workspace='inherit' (built-in read-only). Send only specs, draft edits/tests and paths, no history/reasoning. Audit assumptions/gaps/risks" + searchCallers + " Reply: Verdict: 通过 | 需修订, Blocking: path:line or missing req, Assumptions & Edge Cases. " + classifyFindings + " Revise once. On failure disclose and proceed."
	}
	const mainOnly = "Finish in main session, explain why. No self dispatch, custom agents or switch to flash/flash_lite/pro."
	if fallback {
		return fmt.Sprintf("[agy-cmd] same_low unavailable for this model. %s%s %s%s", initial, cold, mainOnly, gate)
	}
	if hint != "" {
		hint = fmt.Sprintf(" (e.g. '%s')", hint)
	}
	return fmt.Sprintf("[agy-cmd] User explicitly chose same_low. %s%s "+"Match the current model family's exact (Low) in live invoke_subagent.Model enum%s. "+"If absent, uncertain or failed: %s Else invoke_subagent once TypeName='self', Model=match, Workspace='inherit' (1x built-in, no custom/plugin). "+"Only if launched show \"[agy-cmd → %s]\". Brief: OWNS / MUST NOT TOUCH (paths/edits), DONE_WHEN (checks), MAX_RETRIES=2 (stop on repeat failure). No full files. Return paths/raw outputs. Main verifies diff/tests.%s", initial, cold, hint, mainOnly, badge, gate)
}
func (a *invocation) lightMessage(auto, review, skip bool, gate Object) string {
	badge := "轻模型执行"
	if auto {
		badge = "强规划·轻执行"
	}
	clause := a.gateClause(skip)
	model := a.settings.LightExecutorModel
	if model == "same_low" {
		return sameLowMessage(auto, review, gate["reasonCode"] == sameLowFallback, str(gate, "sameLowTargetHint"), badge, clause)
	}
	pre := ""
	if review {
		pre = fmt.Sprintf(" Before dispatching TypeName='self', run one pre-code plan cold review: %s", coldContract(model))
	}
	call := fmt.Sprintf("call invoke_subagent once with TypeName='self', Model='%s', and Workspace='inherit' (1x built-in; NEVER invoke custom/plugin agents and NEVER pass Model='pro').", model)
	confirmation := "confirmed by self launch"
	if model == "flash" {
		call += " For fixes/rechecks send_message the same worker (conversationId) with an updated brief. " + "If unavailable, allow ONE replacement total. Pending/uncertain delivery or work in progress: wait, no duplicate. Never reset retry limits."
		if worker := a.worker(auto); worker != "" {
			call = fmt.Sprintf("For the same task first send_message the brief to Recipient='%s'. Only if unavailable, delivery rejected or task unrelated, ", worker) + call
			confirmation = "confirmed by self launch or delivery to that worker"
		}
	}
	prepare, edits := "If in read-only Plan Mode, use approved transition first. Skip delegation for trivial edits.", "approved edits"
	if auto {
		prepare, edits = "Inspect read-only & draft internal plan (paths/edits/checks). Pause ONLY on ambiguity, destructive/contract breaks, or read-only Plan Mode. Skip if trivial (1-2 files and <30 lines), coupled or read-only.", "planned edits"
	}
	brief := fmt.Sprintf("Brief (do NOT paste full source files): (1) OWNS / MUST NOT TOUCH (paths/symbols, %s, non-goals), (2) DONE_WHEN (verify cmds/criteria), (3) MAX_RETRIES=2 (stop & return raw output if same check fails 2 times in a row), (4) raw receipt (repo-relative paths & verbatim terminal command outputs).", edits)
	return fmt.Sprintf("[agy-cmd] %s Else%s %s Only if %s show \"[agy-cmd → %s]\". "+"%s Verify diff/evidence on main thread.%s On error, finish in main session & note why.", prepare, pre, call, confirmation, badge, brief, clause)
}
