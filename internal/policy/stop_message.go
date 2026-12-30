package policy

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/audit"
	"github.com/zou172866/Antigravity-agy-cmd/internal/evidence"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

func quoted(s string) string {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(s)
	return strings.TrimSuffix(b.String(), "\n")
}
func checkLabel(d Object) string { return quoted(str(d, "dir")) + " → " + str(d, "command") }
func (s *stopTurn) auditNote() string {
	if s.signal("allowTestWeakening", audit.AllowsTestWeakening, s.directives) || on(s.plan, "allowTestWeakening") || on(s.gate, "allowTestWeakening") || on(s.next, "turnAllowTestWeakening") {
		return ""
	}
	ts, step := s.auditFloor()
	weak := evidence.Weakening(s.events, ts, s.settings.GateEnabled(), step)
	if weak == nil {
		return ""
	}
	return fmt.Sprintf("另检测到测试文件（%s）存在疑似弱化校验改动（%s），请核对并恢复必要断言，或在交付时向用户明示删改/跳过原因。", strings.Join(p.TrimmedStrings(weak["files"]), "、"), audit.FormatEnhancedWeakeningZh(weak))
}
func (s *stopTurn) continueTurn(a action, budget retry, n int, stubs []Object) Object {
	switch a {
	case retryGate:
		s.next["deliveryGate"] = copyWith(s.gate, Object{"consecutiveNoTestNudges": num(s.gate, "consecutiveNoTestNudges") + 1})
		return s.finish("delivery_gate_missing_verification", s.pendingStatus(false), "[agy-cmd 交付测试门禁] 本轮已修改源码，尚缺最后一次修改之后的完整测试通过结果。请在以下目录运行对应验证命令并确认全部通过后再交付："+joinRows(s.pending, 0, "；", checkLabel)+"。若环境不可用或存在必须由用户确认的阻塞，请直接说明缺测项与原因并停下（无需再运行命令）。"+s.auditNote())
	case retryPlan:
		s.next["freePlan"] = copyWith(s.plan, Object{"reminded": true})
		return s.finish("approved_plan_missing_verification", s.pendingStatus(false), "[agy-cmd 计划补验] 本次计划已修改源码，尚缺最后一次修改之后的项目验证结果。请在以下目录运行对应检查并等待终态："+joinRows(s.checks, 0, "；", checkLabel)+"。若环境不可用或用户要求跳过，请在交付中说明缺测项和原因。"+s.auditNote())
	case retryStub:
		s.next["stubNudgeCount"] = num(s.next, "stubNudgeCount") + 1
		names := joinRows(stubs, 4, "；", func(e Object) string {
			return str(e, "label") + "（" + joinRows(e["execStubs"], 0, "、", func(d Object) string { return str(d, "label") }) + "）"
		})
		return s.finish("stub_placeholder_detected", "failed", fmt.Sprintf("[agy-cmd 空壳占位拦截] 检测到本轮新增的未实现可执行空壳仍残留在磁盘源码中：%s。", names)+"禁止带未实现桩代码交差，请补全真实实现并重新验证；若用户确实要求先写骨架/占位，请直接说明原因并停下（无需再改代码）。"+s.auditNote())
	case retryZeroEdits:
		s.next["zeroEditNudged"] = true
		return s.finish("zero_edit_false_completion", "not_run", "[agy-cmd 零改动核验] 本轮为明确的代码修改/修复需求，且你在回复中宣称已完成，但宿主未检测到任何实际源码写入记录。请核实并执行真实文件修改与验证；若确实无需修改现有代码，请在回复中明确说明「无需修改」及代码证据后停下。")
	case retryReview, retryRejected:
		return s.reviewMessage(a)
	}
	tag := fmt.Sprintf("%d/%d", n, budget.limit)
	if budget.mode == "infinite" {
		tag = fmt.Sprintf("#%d (无限模式)", n)
	}
	label := str(s.metrics, "lastFailureCmd")
	if s.failure != nil {
		label = checkLabel(s.failure)
	} else if pending := p.Objects(s.metrics["turnUnresolvedVerifyFailures"]); len(pending) > 0 {
		label = p.First(pending[0]["cmd"], label)
	}
	if label != "" {
		label = "（最近失败：" + label + "）"
	}
	return s.finish("auto_continue", "failed", fmt.Sprintf("[agy-cmd 自动续跑 %s] 检测到验证/测试尚未全绿通过%s。", tag, label)+"请勿提前收工，继续定位根因、修改代码并重新运行验证命令；若遇到必须由用户确认的阻塞问题而无法自行推进，请直接说明原因并停下（无需再运行命令）。"+s.auditNote())
}

const manualReview = "面板已禁止自动调用子智能体。请在主会话完成修改和测试，保留人工待审状态，不得将未复核记为通过。"

func (s *stopTurn) reviewMessage(a action) Object {
	ledger := copyWith(s.active.ledger, nil)
	forbid := s.forbid || on(ledger, "delegationProhibited")
	if forbid {
		ledger["delegationProhibited"] = true
	}
	s.next[s.reviewKind] = ledger
	if a == retryReview {
		ledger["reviewReminded"] = true
		ledger["reviewRemindedEditStep"] = s.facts["latestSourceEditStep"]
		ledger["reviewRemindedEditTs"] = i64(s.facts["latestSourceEditTs"])
		code := "strict_review_missing"
		if s.reviewKind == "freePlan" {
			code = "approved_plan_missing_review"
		}
		msg := "[agy-cmd 盲审补验] 本次任务已开启完工独立盲审，但尚未检测到调起内置只读 research 子智能体。请在最终交付前调用 1 次 invoke_subagent（TypeName='research', Workspace='inherit'，严格隔离聊天历史，并要求其独立全局搜索所有被改动符号的跨文件引用方）完成独立盲审。若 research 不可用、超额或用户要求跳过，请直接在交付中说明原因并停下（无需再调用工具）。"
		if forbid {
			msg = "[agy-cmd 盲审补验] 本次任务已开启完工独立盲审，但你已禁止调用子智能体。盲审门槛仍有效，不得跳过或记为通过，请在跑通测试后停下并保留人工待审状态。"
		}
		if s.active.state == "stale_after_edit" {
			code = "review_stale_after_edit"
			msg = "[agy-cmd 审后复核] 检测到你在上次盲审派发之后又修改了源码，原盲审结论已失效。请在跑通测试后重新调用 1 次 invoke_subagent（TypeName='research', Workspace='inherit'）核验最新改动并取得 Verdict: 通过后再交付。"
			if forbid {
				msg = "[agy-cmd 审后复核] 检测到你在上次盲审派发之后又修改了源码，原盲审结论已失效。你已禁止调用子智能体，本次独立盲审不得跳过或记为通过，请在跑通测试后停下并保留人工待审状态。"
			}
		}
		if s.settings.RequireExplicitSubagents {
			msg = "[agy-cmd 盲审补验] " + manualReview
		}
		return s.finish(code, "insufficient_evidence", msg+s.auditNote())
	}
	n := num(ledger, "reviewRejectRetries") + 1
	ledger["reviewCompleted"], ledger["reviewReminded"], ledger["reviewRejectRetries"], ledger["reviewRequestedBaselineValid"] = false, false, n, false
	step := p.Int(s.active.dispatch["stepIdx"], -1)
	if last := p.Int(s.active.dispatch["replyStepIdx"], step); last >= 0 {
		ledger["reviewRequestedMinStep"] = last + 1
	}
	if step >= 0 {
		ledger["reviewRequestedLatestResearchStep"] = step
	} else if !has(ledger, "reviewRequestedLatestResearchStep") {
		ledger["reviewRequestedLatestResearchStep"] = nil
	}
	v := s.active.verdict
	detail := ""
	if raw(v["summary"]) != "" {
		detail = "（" + raw(v["summary"]) + "）"
	}
	if on(v, "contradictoryPass") {
		detail = "（Verdict 虽写通过但仍列有阻断或遗漏项，按未通过处理）" + detail
	}
	instruction := "禁止带遗漏或阻断项收工，请逐项补齐实现、复跑完整验证命令，并在修复后重新调用 1 次 invoke_subagent（TypeName='research', Workspace='inherit'）取得 Verdict: 通过后再交付。"
	if forbid {
		instruction = "你已禁止调用子智能体，盲审否决仍有效，不得跳过或记为通过。请逐项补齐实现、复跑完整验证命令，并停下保留人工待审状态。"
	}
	if s.settings.RequireExplicitSubagents {
		instruction = "请逐项补齐实现并复跑完整验证命令。" + manualReview
	}
	desc := fmt.Sprintf("[agy-cmd 盲审未通过 %d/%d] 独立盲审返回 %s%s。", n, reviewRetries, p.First(v["verdictRaw"], s.active.state), detail)
	return s.finish("review_verdict_rejected", "failed", desc+instruction+s.auditNote())
}
