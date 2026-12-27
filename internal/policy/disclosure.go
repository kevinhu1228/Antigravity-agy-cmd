package policy

import (
	"fmt"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/audit"
	"github.com/zou172866/Antigravity-agy-cmd/internal/evidence"
	"github.com/zou172866/Antigravity-agy-cmd/internal/intent"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	v "github.com/zou172866/Antigravity-agy-cmd/internal/verification"
)

func (a *invocation) inspectWork() {
	ts := i64(a.next["turnAuditFloorTs"])
	if ts == 0 {
		ts = i64(a.next["lastTurnStartTs"])
	}
	step := p.Int(a.next["turnAuditFloorStep"], -1)
	a.facts = evidence.Integrity(a.events, ts, step, a.cwd)
	if !on(a.current, "allowTestWeakening") && !on(obj(a.next, "freePlan"), "allowTestWeakening") && !on(obj(a.next, "deliveryGate"), "allowTestWeakening") && !on(a.next, "turnAllowTestWeakening") {
		a.weak = evidence.Weakening(a.events, ts, a.settings.GateEnabled(), step)
	}
	for _, k := range []string{"freePlan", "strictReview"} {
		record := obj(a.next, k)
		if record == nil {
			continue
		}
		if k == "freePlan" {
			record = lightDispatch(record, a.tail)
		}
		result := review(record, a.tail, a.facts)
		if result.changed {
			record = result.ledger
		}
		a.put(k, record)
	}
}
func (a *invocation) reviewPlan() Object {
	plan := obj(a.next, "freePlan")
	if plan == nil || !a.reviewEnabled() || a.ui || on(plan, "reviewRequested") || on(plan, "skipReview") || len(a.slash) != 0 || a.block != nil || a.waiting() {
		return nil
	}
	worker := (on(plan, "lightExecutorSuggested") || on(plan, "lightExecutorDispatched")) && on(a.tail, "invokedSelfSubagentSinceUserInput") && a.tail["selfDispatchStatus"] != "failed" &&
		(on(a.tail, "hasSubagentReplySinceUserInput") || a.bg && !on(a.tail, "hasBgTaskCompletionSinceUserInput"))
	if !worker && !on(plan, "wroteSource") {
		return nil
	}
	record := copyWith(plan, reviewBaseline(a.tail, a.events, a.initial))
	if a.forbid {
		record["delegationProhibited"] = true
	}
	if a.noSwitch {
		record["modelSwitchProhibited"] = true
	}
	record["reviewRequested"], record["reviewReminded"], record["reviewCompleted"] = true, false, false
	record["reviewStatus"], record["reviewRejectRetries"] = "requested", 0
	record["requestHash"] = intent.HashUserInput(p.First(a.planRequest, a.user))
	record["requestStepKey"] = p.First(a.tail["planRequestStepKey"], a.userKey)
	record["requestRef"] = p.Pick(a.tail, "planRequestRef", "latestUserInputRef")
	record["editedFiles"] = a.facts["editedFiles"]
	a.next["freePlan"] = record
	a.changed = true
	extra := ""
	if a.weak != nil {
		a.next["testAuditNoticedSig"] = a.weak["sig"]
		extra = fmt.Sprintf(" Flag strict assertion-integrity review: %s (%s).", strings.Join(p.TrimmedStrings(a.weak["files"]), ", "), audit.FormatEnhancedWeakeningZh(a.weak))
	}
	intro := "Approved plan review; finish edits/checks first."
	if worker || on(plan, "lightExecutorDispatched") {
		intro = "Light-executor implementation finished; verify diff/checks first."
	} else if on(plan, "reviewOnly") {
		intro = "Main-session implementation finished; verify diff/checks first."
	}
	const code = "approved_free_plan_review"
	if a.settings.RequireExplicitSubagents {
		return a.result(code, "[agy-cmd] "+intro+" "+manualReview+extra)
	}
	if on(record, "delegationProhibited") {
		return a.result(code, fmt.Sprintf("[agy-cmd] %s 用户已明确禁止调用子智能体。独立盲审仍是必需门槛，不得跳过或将未复核改记为通过，请保留人工待审状态。", intro)+extra)
	}
	item, dimension, format := "acceptance criteria", "(1) correctness & edge cases vs criteria/boundaries", "Reply: Verdict: 通过 | 需修复 | 证据不足, Blocking: (repo-relative path:line 1-based line number/None), Missing Evidence: (cmd/None)."
	if on(plan, "hasApprovedPlanSpec") {
		item = fmt.Sprintf("plan (%s / approved plan clauses verbatim) & criteria", p.First(plan["planArtifactLabel"], "implementation_plan.md"))
		dimension, format = "(1) plan-to-diff (mark each clause 已实现 / 遗漏 / 偏离原方案; omissions/unjustified deviations block) & edge cases", "Reply: Verdict: 通过 | 需修复 | 证据不足, Plan Reconciliation: (per clause: 已实现 | 遗漏 | 偏离原方案 + path:line), Blocking: (repo-relative path:line 1-based line number/None), Missing Evidence: (cmd/None)."
	}
	msg := fmt.Sprintf("[agy-cmd] %s Call invoke_subagent once with TypeName='research' and Workspace='inherit'"+" (1x; no custom/plugin agents; read-only, no edits/scope expansion). Isolation: no main/subagent/worker reasoning, justifications, thought traces, summaries, or history. Send ONLY: (1) %s, (2) repo-relative paths & diff excerpts, (3) root/nested AGENTS.md/GEMINI.md paths, (4) check cmds & raw outputs.", intro, item) + extra + fmt.Sprintf(" Audit: %s; (2) API/deps, no deleted/skipped/weakened existing test assertions; (3) terminal evidence (unverified=证据不足; note missing /browser for UI); go beyond listed paths/diffs%s %s %s Fix blockers & verify (passing self-tests don't refute gaps unless testing that boundary). If unavailable/fails: note skipped; max 1; honor user skip.", dimension, searchCallers, format, classifyFindings)
	return a.result(code, msg)
}
func (a *invocation) disclose() Object {
	if a.ui || a.block != nil || a.waiting() {
		return nil
	}
	plan := obj(a.next, "freePlan")
	if len(a.slash) == 0 {
		if result := a.deliveryNotice(plan); result != nil {
			return result
		}
		if a.weak != nil && a.weak["sig"] != a.next["testAuditNoticedSig"] {
			return a.testNotice(plan)
		}
		if a.settings.IntegrityGuardEnabled && !on(a.next, "turnAllowStubPlaceholder") && !audit.AllowsStubPlaceholder(a.user) &&
			len(list(a.facts, "todoEntries")) > 0 && a.facts["todoSig"] != a.next["todoAuditNoticedSig"] {
			a.put("todoAuditNoticedSig", a.facts["todoSig"])
			files := joinRows(a.facts["todoEntries"], 4, "、", todoDescription)
			return a.result("todo_comment_soft_audit", fmt.Sprintf("[agy-cmd 占位注释提醒] 检测到本轮在生产代码中新增了 TODO/FIXME/占位注释（%s）。请核实是否属于尚未补齐的需求实现；若确为合理延后项，请在交付回复中明确向用户披露（本次仅作提示，不阻断正常交付）。", files))
		}
	}
	if a.settings.LightExecutorMode == "off" && !on(a.next, "lightExecOffNoticed") && !a.courtesy &&
		(num(a.next, "lastLightExecTurn") > 0 || str(a.next, "lastLightExecKey") != "" || on(plan, "lightExecutorSuggested") ||
			on(plan, "lightExecutorDispatched") || len(list(a.next, "lightExecWorkerIds")) > 0) {
		a.put("lightExecOffNoticed", true)
		return a.result("light_executor_disabled_notice", "[agy-cmd] 面板「强规划·轻执行」当前已关闭（仅关轻执行）。请忽略本会话早前的轻执行派工指令，不要再派发降档 self 轻执行子智能体、通过 send_message 复用旧轻执行 worker 或输出「[agy-cmd → 强规划·轻执行]」，直接在主会话完成后续修改（已发生的执行记录与盲审/测试门禁仍保留生效）。")
	}
	return nil
}
func (a *invocation) deliveryNotice(plan Object) Object {
	gate := obj(a.next, "deliveryGate")
	strict := obj(a.next, "strictReview")
	var status Object
	if on(gate, "wroteSource") && !on(gate, "skipCheck") {
		status = v.EvaluateDeliveryGateStatus(gate, a.settings.DeliveryTestCommand)
	}
	skip := on(a.current, "skipReview") || on(a.saved, "skipReview") || on(strict, "skipReview")
	if a.settings.StrictDeliveryMode && plan == nil && !skip && !on(strict, "reviewRequested") {
		if reason := strictReason(a.facts, gate, status, a.user); reason != "" {
			record := a.arm(reason, a.user, a.facts, a.events, a.initial, a.forbid)
			if a.noSwitch {
				record["modelSwitchProhibited"] = true
			}
			a.put("strictReview", record)
			label := fmt.Sprintf("实质跨文件改动（%d 个文件）", len(list(a.facts, "sourceEditedFiles")))
			if reason == "untested_scope" {
				label = "改动目录缺少自动测试命令（无测兜底盲审）"
			} else if reason == "multi_req" {
				label = "多条需求清单逐项核销"
			}
			if a.settings.RequireExplicitSubagents {
				return a.result("strict_delivery_review", fmt.Sprintf("[agy-cmd 严格交付盲审] 已触发（%s）。%s", label, manualReview))
			}
			if a.forbid {
				return a.result("strict_delivery_review", fmt.Sprintf("[agy-cmd 严格交付盲审] 已触发（%s）。你已明确禁止调用子智能体，盲审门槛仍保留且不得记为通过。改完源码并跑通测试后请停留待人工复核，原测试失败、审查否决和审批要求仍有效。", label))
			}
			return a.result("strict_delivery_review", fmt.Sprintf("[agy-cmd 严格交付盲审] 已触发（%s）。改完源码并跑通测试后，交付前请调用 1 次 invoke_subagent（TypeName='research', Workspace='inherit'，隔离聊天历史，宿主将自动注入原始需求与改动文件真值清单）。仅当 research 返回 Verdict: 通过且无遗漏/阻断项时方可交付；首次盲审 1 次，若未通过修完最多复审 2 次。用户说「跳过盲审」可豁免。", label))
		}
	}
	if status == nil || on(gate, "noCmdNoticed") {
		return nil
	}
	if invalid := obj(status, "invalidCustomCommand"); invalid != nil {
		a.put("deliveryGate", copyWith(gate, Object{"noCmdNoticed": true}))
		detail := p.First(invalid["error"], "语法或分段数不符合要求")
		return a.result("delivery_gate_invalid_custom_command", fmt.Sprintf("[agy-cmd 交付测试门禁 · 自定义命令无效（需修正）] 检测到已保存的自定义验证命令无效（%s），本次不会静默截断，也不会静默回退到自动探测。", detail)+"请在最终交付回复末尾明确提醒用户在面板或 CLI 修正 `deliveryTestCommand` 后重新验证，严禁宣称已通过交付测试门禁。")
	}
	if !a.settings.StrictDeliveryMode && len(list(status, "untestedScopes")) > 0 && len(list(status, "pendingChecks")) == 0 && len(list(status, "failedChecks")) == 0 {
		a.put("deliveryGate", copyWith(gate, Object{"noCmdNoticed": true}))
		dirs := joinRows(status["untestedScopes"], 0, "、", func(item Object) string { return quoted(str(item, "dir")) })
		return a.result("delivery_gate_no_test_disclosure", fmt.Sprintf("[agy-cmd 交付测试门禁 · 保守放行提示] 本轮在以下目录修改了源码，但未检测到现成的自动测试命令，且面板未配置自定义验证命令：%s。", dirs)+"请保持保守放行，不要私自修改仓库或强行新增测试框架；但在最终交付回复末尾必须明确说明「未检测到现成测试命令 / 缺测项及原因」（如已执行其他手动检查请一并如实列出），严禁宣称测试已通过。")
	}
	return nil
}
func (a *invocation) testNotice(plan Object) Object {
	a.put("testAuditNoticedSig", a.weak["sig"])
	files := p.TrimmedStrings(a.weak["files"])
	detail := audit.FormatEnhancedWeakeningZh(a.weak)
	msg := fmt.Sprintf("[agy-cmd 测试断言审计] 检测到在近期测试失败或交付门禁开启期间，对测试文件（%s）存在疑似弱化校验的改动（%s）。", strings.Join(files, "、"), detail) + "请自查是否为强行跑绿而删改/跳过断言；若属于合法测试重构，请在最终交付回复中向用户明确列出删改/跳过的用例与原因（本次仅做软审计提醒，不阻断正常交付）。"
	if on(plan, "reviewRequested") && a.reviewEnabled() && !on(plan, "skipReview") && !on(plan, "delegationProhibited") && !a.forbid && !a.settings.RequireExplicitSubagents {
		note := ""
		if on(plan, "hasApprovedPlanSpec") {
			note = fmt.Sprintf(" Retain the approved implementation plan (%s / approved plan clauses verbatim) for clause-by-clause reconciliation (已实现 / 遗漏 / 偏离原方案).", p.First(plan["planArtifactLabel"], "implementation_plan.md"))
		}
		msg += fmt.Sprintf(" For this approved plan's single TypeName='research' (Workspace='inherit') independent review dispatch, also include these newly flagged test edits for strict assertion-integrity review (do NOT start a second reviewer): %s (%s). Keep context isolation mandatory — pass ONLY: (1) the acceptance criteria, (2) this task's repo-relative paths and diff excerpts, (3) applicable root/nested AGENTS.md or GEMINI.md paths, and (4) actual check commands with raw terminal results (do NOT pass %s).%s", strings.Join(files, ", "), detail, forbiddenContext, note)
	}
	return a.result("test_assertion_weakening_audit", msg)
}
