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
	var needOnboarding, needRules bool
	if event == "SessionStart" {
		if ws, ok := protocol.Pick(p, "workspacePaths", "workspace_paths").([]any); ok && len(ws) == 0 {
			return Object{}
		}
		sessionSettings = settings.Read(dir)
		needOnboarding = !sessionSettings.OnboardingShown && !sessionSettings.ConfiguredByUser
		needRules = sessionSettings.ReproBeforeFixEnabled || sessionSettings.AntiBloatGuardEnabled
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
	reproBeforeFixRule = "[agy-cmd 工程纪律：缺陷先复现] 运行时行为修前须在授权内实测留证（自动化测试须隔离）：仅就所测场景，不符预期判缺陷，符合判通过，仅只读推理或证据不足一律归为无法定论、待核不改（纯静态事实以原文或静态检查为准）。优先复用单测，仅补覆盖缺口；保留必要回归，临时排查脚本用后即弃。仅安全绕过/数据损毁或丢失/不可逆破坏/崩溃死锁等高危项在实跑、单测、隔离复现均受阻时，可凭源码逐行证据（入口→触发→违规→后果）立项修复并标静态确证待验收（不豁免授权与验收）。"
	antiBloatGuardRule = "[agy-cmd 工程纪律：反过度设计] 高危确证即做最小防护，低频低危不设特例；新增分支/特例/用例须按频次与成本举证（高频/低成本边界或确证高危），否则删并；提案与审后列删减及理由（无则写无）；交付前逐块审本次源码与测试全量差异（含暂存与新文件）。"
)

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
