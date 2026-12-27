// Package hook owns the stdin/stdout contract. No handler writes directly to
// stdout, so a failed pipe never triggers another decision or double debit.
package hook

import (
	"encoding/json"
	"io"
	"os"
	"path/filepath"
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
	if event == "SessionStart" {
		if ws, ok := protocol.Pick(p, "workspacePaths", "workspace_paths").([]any); ok && len(ws) == 0 {
			return Object{}
		}
		s := settings.Read(dir)
		if s.OnboardingShown || s.ConfiguredByUser {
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
		if ok, err := settings.ClaimOnboarding(dir, protocol.ISO(now)); err == nil && ok {
			return onboarding(root, protocol.Surface(p))
		}
		return Object{}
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
func onboarding(root, surface string) Object {
	const lead = "[agy-cmd 首次启用引导] agy-cmd 已就绪（当前默认：免费版安全模式、Boost 自动接入关闭、智能无感自动重试 3 次）。"
	msg := "请在正常回答完用户本轮问题后，于回复末尾顺带附 1 句简短提醒：附上 [agy-cmd 自动路由](sidecar://agy-cmd/panel/)（Antigravity App v2.35.1+ 将自动在右侧打开面板），方便手动调节「自动重试次数（不用重试 / N 次 / 一直重试）」及「是否开启 Boost（Pro/Ultra 会员）自动接入」。"
	if protocol.OneOf(surface, "ide", "cli") {
		msg = "请在正常回答完用户本轮问题后，于回复末尾顺带附 1 句简短提醒：当前环境无右侧边栏面板，可运行 \x60" + CLIStatus(root) + "\x60 调节「自动重试次数（off / N / infinite）」及「是否开启 Boost（Pro/Ultra 会员）自动接入」。"
	}
	return Object{"injectSteps": []Object{{"systemMessage": Object{"systemMessage": lead + msg}}}}
}
