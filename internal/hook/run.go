// Package hook owns the stdin/stdout contract. No handler writes directly to
// stdout, so a failed pipe never triggers another decision or double debit.
package hook

import (
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
	"github.com/zou172866/Antigravity-agy-cmd/internal/policy"
	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/settings"
	"github.com/zou172866/Antigravity-agy-cmd/internal/transcript"
)

type Object = protocol.Object

func Valid(event string) bool {
	return protocol.OneOf(event, "SessionStart", "PreInvocation", "PreToolUse", "PostToolUse", "Stop")
}
func neutral(event string) Object {
	if protocol.OneOf(event, "PreToolUse", "Stop") {
		return Object{"decision": "allow"}
	}
	return Object{}
}

func Serve(event, root string, in io.Reader, out io.Writer) error {
	// Match the host's short stdin deadline. No side effects occur in the reader.
	ch := make(chan []byte, 1)
	go func() {
		data, e := io.ReadAll(in)
		if e != nil {
			data = nil
		}
		ch <- data
	}()
	var raw []byte
	select {
	case raw = <-ch:
	case <-time.After(time.Second):
	}
	result := Run(event, root, protocol.Parse(raw), time.Now())
	enc := json.NewEncoder(out)
	enc.SetEscapeHTML(false)
	return enc.Encode(result)
}

// Run is also the replay boundary for matching host fixtures with a fixed clock.
func Run(event, root string, p Object, now time.Time) (out Object) {
	defer func() {
		if recover() != nil {
			out = neutral(event)
			record("hook_exception", event)
		}
	}()
	return guarded(event, root, func(active string) Object {
		if p == nil {
			return neutral(event)
		}
		if protocol.Worker(p) {
			return workerResult(event, protocol.ToolOf(p))
		}
		return dispatch(event, active, p, now)
	})
}

func workerResult(event string, tool protocol.Tool) Object {
	if event == "PreToolUse" && tool.Delegation() {
		v := policy.WorkerTool(tool, settings.Read(fsx.StateDir()).RequireExplicitSubagents)
		if v["decision"] == "deny" {
			return Object{"decision": "deny", "reason": v["reason"]}
		}
	}
	return neutral(event)
}

func dispatch(event, root string, p Object, now time.Time) Object {
	tool := protocol.ToolOf(p)
	if event == "PreToolUse" && !tool.Relevant() || event == "PostToolUse" && !tool.Trackable() {
		return neutral(event)
	}
	dir := fsx.StateDir()
	var sessionSettings settings.Settings
	var needOnboarding, needRules, confirmRequirementsActive, externalReviewActive bool
	if event == "SessionStart" {
		if ws, ok := protocol.Pick(p, "workspacePaths", "workspace_paths").([]any); ok && len(ws) == 0 {
			return Object{}
		}
		sessionSettings = settings.Read(dir)
		orcaWorker := isOrcaWorkerEnv()
		confirmRequirementsActive = sessionSettings.ConfirmRequirementsEnabled && !orcaWorker
		externalReviewActive = sessionSettings.ExternalReviewEnabled && !sessionSettings.RequireExplicitSubagents && !orcaWorker
		needOnboarding = !sessionSettings.OnboardingShown && !sessionSettings.ConfiguredByUser
		needRules = sessionSettings.ReproBeforeFixEnabled || sessionSettings.AntiBloatGuardEnabled || confirmRequirementsActive || externalReviewActive
		if !needOnboarding && !needRules {
			return Object{}
		}
	}
	id := protocol.Conversation(p)
	if id == "" && protocol.OneOf(event, "PostToolUse", "Stop") {
		return neutral(event)
	}
	inline := protocol.Pick(p, "toolResponse", "tool_response", "response", "result", "output")
	needTail := event != "SessionStart" && (event != "PostToolUse" || (inline == nil || inline == "") && protocol.Pick(p, "stepIdx", "step_idx") != nil)
	source := transcript.Read(transcript.Path(p), dir, id, now.UnixMilli(), needTail)
	if source.Worker {
		return workerResult(event, tool)
	}
	if event == "SessionStart" {
		var parts []string
		if needOnboarding {
			if ok, err := settings.ClaimOnboarding(dir, protocol.ISO(now)); err == nil && ok {
				parts = append(parts, onboardingText(root, protocol.Surface(p)))
			}
		}
		if sessionSettings.ReproBeforeFixEnabled {
			parts = append(parts, reproBeforeFixRule)
		}
		if sessionSettings.AntiBloatGuardEnabled {
			parts = append(parts, antiBloatGuardRule)
		}
		if confirmRequirementsActive {
			parts = append(parts, confirmRequirementsRule)
		}
		if externalReviewActive {
			parts = append(parts, externalReviewRule(sessionSettings.ExternalReviewer, sessionSettings.ExternalReviewEffort))
		}
		if len(parts) == 0 {
			return Object{}
		}
		return Object{"injectSteps": []Object{{"systemMessage": Object{"systemMessage": strings.Join(parts, "\n\n")}}}}
	}
	switch event {
	case "PreToolUse":
		return beforeTool(p, source, dir, id, now.UnixMilli())
	case "PreInvocation":
		return beforeInvocation(p, source, dir, id, root, now)
	case "Stop":
		return stop(p, source, dir, id, now)
	case "PostToolUse":
		return afterTool(p, source, dir, id, now.UnixMilli(), needTail)
	}
	return neutral(event)
}

func record(reason, event string) {
	dir := fsx.StateDir()
	if dir == "" || os.MkdirAll(dir, 0700) != nil {
		return
	}
	f, e := os.OpenFile(filepath.Join(dir, "hook-bootstrap.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
	if e != nil {
		return
	}
	defer f.Close()
	_ = json.NewEncoder(f).Encode(Object{"ts": protocol.ISO(time.Now()), "hook": event, "reason": reason})
}

func CLIStatus(root string) string {
	return fsx.RouterCommand(root) + " --status"
}
const (
	reproBeforeFixRule      = "[agy-cmd 工程纪律：缺陷先复现] 运行时行为修前须在授权内实测留证（自动化测试须隔离）：仅就所测场景，不符预期判缺陷，符合判通过，仅只读推理或证据不足一律归为无法定论、待核不改（纯静态事实以原文或静态检查为准）。优先复用单测，仅补覆盖缺口；保留必要回归，临时排查脚本用后即弃。仅安全绕过/数据损毁或丢失/不可逆破坏/崩溃死锁等高危项在实跑、单测、隔离复现均受阻时，可凭源码逐行证据（入口→触发→违规→后果）立项修复并标静态确证待验收（不豁免授权与验收）。"
	antiBloatGuardRule      = "[agy-cmd 工程纪律：反过度设计] 高危确证即做最小防护，低频低危不设特例；新增分支/特例/用例须按频次与成本举证（高频/低成本边界或确证高危），否则删并；提案与审后列删减及理由（无则写无）；交付前逐块审本次源码与测试全量差异（含暂存与新文件）。"
	confirmRequirementsRule = "[agy-cmd 动工前先复述需求] 纯提问直答；worker/子智能体跳过。收到改码/写文件任务时，动工（含自动规划/派工）前先正文大白话复述目标与改/不改范围（有歧义一并问清），等用户确认再继续；禁带 [agy-cmd → /plan 审批] 徽标或审批产物，仅锁范围不替代计划审批与只读 Plan Mode。"
)

func isOrcaWorkerEnv() bool {
	return strings.TrimSpace(os.Getenv("ORCA_DISPATCH_ID")) != "" || strings.TrimSpace(os.Getenv("ORCA_TASK_ID")) != ""
}

func externalReviewRule(reviewer, effort string) string {
	mode := "自动：Orca 运行中优先 Orca 只读编排（orca agent installed --json 选异构，Linux 非 Orca 终端用 orca-ide；以实回执为准，仅复用只读会话），否则只读调已装异构 CLI；不可用不擅自启装，告知退常规。"
	switch reviewer {
	case "codex":
		mode = "指定 Codex：经 stdin 只读调用（codex exec -s read-only --ephemeral -，输出勿写符号链接路径），或在 Orca 内调只读 codex；不可用不擅自换家，如实告知退常规流程。"
	case "claude":
		mode = "指定 Claude：须显式限纯只读工具并禁写入与未授权 MCP（勿凭 -p 假定只读），或在 Orca 内调只读 claude；无法确认只读或不可用不擅自换家，如实告知退常规流程。"
	case "orca":
		mode = "指定 Orca：仅走 Orca 只读编排（orca agent installed --json 选异构智能体，Linux 非 Orca 终端用 orca-ide；优先复用只读会话并以真实回执为准）；未运行/不可用不擅自启换，如实告知退常规流程。"
	}
	depth := "深度：尽量用当前主力模型最高思考档（禁写死模型名、禁降级已有更高配）：Orca 查 orca agent models 取最高非 persistent 档；仅 Codex 读 $CODEX_HOME/models_cache.json 取最高非 persistent 档，无缓存按 xhigh→high→默认回退；Claude 只读下选最高支持档，不支持回退默认。"
	switch effort {
	case "default":
		depth = ""
	case "codex_63_ultra":
		depth = "深度：调用 Codex 时显式传 -m gpt-6.3-astra --effort ultra（Orca 用 --model gpt-6.3-astra --effort ultra）；若账号不支持或非 Codex 通道则告知并回退默认。"
	}
	return "[agy-cmd 外部跨模型复核] 纯提问直答；worker/子智能体或本轮/本会话禁派工/禁外审时跳过。仅管只读复核不接管施工（施工走现设；若开复述先确认需求；不抵扣内置盲审与门禁）。流程：方案出稿→外部只读初审→主会话定稿；施工验证后主会话核全量 diff（含暂存与新文件）并请外部只读复查→主会话汇总交付。" +
		mode +
		depth +
		"安全：CLI 须经 stdin 传正文（禁命令行拼 diff/测试或重定向，禁绕沙盒）；测试已过而外审报错退出勿混为测试失败并按需复跑；已开缺陷先复现/反过度设计必附；未经同意不提 PR/推远程。"
}

func onboardingText(root, surface string) string {
	const lead = "[agy-cmd 首次启用引导] agy-cmd 已就绪（当前默认：免费版安全模式、Boost 自动接入关闭、智能无感自动重试 3 次）。"
	msg := "请在正常回答完用户本轮问题后，于回复末尾顺带附 1 句简短提醒：附上 [agy-cmd 自动路由](sidecar://agy-cmd/panel/)（Antigravity App v2.35.1+ 将自动在右侧打开面板），方便手动调节「自动重试次数（不用重试 / N 次 / 一直重试）」及「是否开启 Boost（Pro/Ultra 会员）自动接入」。"
	if protocol.OneOf(surface, "ide", "cli") {
		msg = "请在正常回答完用户本轮问题后，于回复末尾顺带附 1 句简短提醒：当前环境无右侧边栏面板，可运行 \x60" + CLIStatus(root) + "\x60 调节「自动重试次数（off / N / infinite）」及「是否开启 Boost（Pro/Ultra 会员）自动接入」。"
	}
	return lead + msg
}

func onboarding(root, surface string) Object {
	return Object{"injectSteps": []Object{{"systemMessage": Object{"systemMessage": onboardingText(root, surface)}}}}
}
