package policy

import (
	"maps"
	"slices"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/audit"
	"github.com/zou172866/Antigravity-agy-cmd/internal/command"
	"github.com/zou172866/Antigravity-agy-cmd/internal/delegation"
	"github.com/zou172866/Antigravity-agy-cmd/internal/evidence"
	"github.com/zou172866/Antigravity-agy-cmd/internal/intent"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/store"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

func toolResult(decision, code, reason string) Object {
	return Object{"decision": decision, "reason": reason, "reasonCode": code}
}
func allow(code string) Object        { return toolResult("allow", code, "") }
func ask(code, reason string) Object  { return toolResult("force_ask", code, reason) }
func deny(code, reason string) Object { return toolResult("deny", code, reason) }
func withState(result, state Object, changed bool) Object {
	if changed {
		result["nextState"], result["stateChanged"] = state, true
	}
	return result
}

func (c *Context) BeforeTool() Object {
	if c.payload == nil || p.Worker(c.payload) {
		return WorkerTool(p.ToolOf(c.payload), c.settings.RequireExplicitSubagents)
	}
	t := p.ToolOf(c.payload)
	if t.Name == "" {
		return allow("non_target_tool")
	}
	if t.Delegation() {
		return c.delegation(t, p.UserText(c.envelope(false)))
	}
	verdict := c.checkTool(t)
	if !t.Relevant() || c.input() == "" && str(c.tail, "latestUserInput") == "" {
		return verdict
	}
	update := turn{Context: c, next: obj(verdict, "nextState")}
	update.applyRestrictions("", "")
	return withState(verdict, update.next, update.changed)
}

func (c *Context) checkTool(t p.Tool) Object {
	if t.Name == "exit_plan_mode" {
		return c.planExit(c.envelope(true))
	}
	if !c.settings.IntegrityGuardEnabled {
		return allow("integrity_guard_disabled")
	}
	if t.Command() {
		return c.checkShell(t)
	}
	if t.Edit() {
		return c.checkWrite(t, c.waivesTestGuard())
	}
	return allow("non_target_tool")
}
func (c *Context) planExit(input string) Object {
	if !c.settings.PlanFallbackEnabled {
		return allow("plan_fallback_disabled")
	}
	metrics := evidence.Analyze(c.resolve().Events, 0, -1)
	rule := intent.ResolvePendingPlanApprovalState(input, c.tail, obj(metrics, "latestPlanModeBlock"), i64(c.previous["lastTurnStartTs"]), true)
	switch {
	case on(rule, "isApproved"):
		return allow("plan_already_approved")
	case on(rule, "isRevisionRequested"):
		return ask("plan_revision_exit_guard", "[agy-cmd → /plan 审批] 检测到用户发回了计划批注或打回修订意见，当前方案尚未获批。请先按修订意见更新计划并等待用户明确批准后再调用 exit_plan_mode。")
	case on(rule, "requiresConfirmation"):
		return ask("plan_mode_exit_guard", "[agy-cmd → /plan 审批] 检测到当前只读 Plan Mode 拒绝了方案产物写入且尚未收到用户明确批准。请确认已审阅正文方案后再允许调用 exit_plan_mode。")
	default:
		return allow("no_plan_denial")
	}
}

func donePost(t p.Tool) bool {
	s := p.Unquote(p.Pick(t.Args, "message", "Message", "content", "Content", "body", "Body"))
	return p.OneOf(t.Name, "post_message", "post_board") && textutil.Match(`(?i)^\[done\]`, s) && !textutil.Match(`(?:^|[\s(（\[【,;，；])@[A-Za-z0-9_#-]`, s)
}

func cleanup(t p.Tool) bool {
	return donePost(t) || t.Name == "swarm" && p.OneOf(strings.ToLower(p.Unquote(p.Pick(t.Args, "action", "Action"))), "kill", "status")
}

// Counted dispatches require a committed debit before the worker starts.
func CountedDispatch(t p.Tool) bool {
	return t.Delegation() && !p.OneOf(t.Name, "post_message", "post_board") && !cleanup(t)
}

func explicitOnly() Object {
	return deny("subagent_explicit_required", "[agy-cmd 禁止子智能体拦截] 面板已开启「禁止自动调用子智能体」。仅执行用户本轮明确要求的派工，不得自动补派或续派。请在主会话继续。")
}

// Workers receive task briefs, not fresh user authorization.
func WorkerTool(t p.Tool, restricted bool) Object {
	if restricted && t.Delegation() && !cleanup(t) {
		return explicitOnly()
	}
	return allow("subagent_or_empty")
}

func explicitTarget(scope string, t p.Tool, req delegation.Request) bool {
	if scope == "" {
		return false
	}
	if t.Name == "invoke_subagent" {
		if len(req.Items) == 0 {
			return false
		}
		if scope == "agent" {
			return !slices.ContainsFunc(req.Items, func(x delegation.Item) bool { return !p.OneOf(x.Role, "self", "research") })
		}
		if p.OneOf(scope, "flash", "flash_lite") {
			return !slices.ContainsFunc(req.Items, func(x delegation.Item) bool { return x.Role != "self" || p.Role(x.Model) != scope })
		}
		if p.OneOf(scope, "research", "self", "deepcoder", "deepinvestigator") {
			return !slices.ContainsFunc(req.Items, func(x delegation.Item) bool { return x.Role != scope })
		}
	}
	return delegatedBySlash(scope, t, req) || p.OneOf(scope, "send_message", "define_subagent") && scope == t.Name
}

func delegatedBySlash(slash string, t p.Tool, req delegation.Request) bool {
	switch slash {
	case "swarm":
		return p.OneOf(t.Name, "swarm", "post_message", "post_board")
	case "run-workflow":
		return t.Name == "run_workflow"
	case "boost", "teamwork":
		if t.Name != "invoke_subagent" || len(req.Items) == 0 {
			return false
		}
		for _, item := range req.Items {
			if slash == "boost" && !p.OneOf(item.Role, "deepcoder", "deepinvestigator") || slash == "teamwork" && item.Role != "teamwork" {
				return false
			}
		}
		return true
	}
	return false
}

func (c *Context) delegation(t p.Tool, user string) Object {
	state := maps.Clone(c.previous)
	workers, merged := mergeWorkers(state, c.tail)
	if merged {
		state["lightExecWorkerIds"] = workers
	}
	prose := intent.ExtractProseForIntent(user, true)
	update := turn{Context: c, next: state, changed: merged}
	delta := update.applyRestrictions(user, intent.DirectiveText(prose))
	signals := obj(state, "lastTurnSignals")
	if str(state, "guardInputHash") != "" {
		signals = Object{"declinesModelSwitch": on(signals, "declinesModelSwitch")}
	}
	forbidden := delta != "allow" && (delta == "forbid" || on(state, "sessionForbidsSubagents") || on(signals, "forbidsSubagents") || p.At(state, "freePlan", "delegationProhibited") == true || p.At(state, "strictReview", "delegationProhibited") == true)
	slash := str(signals, "leadingAuthorizedSlash")
	if user != "" {
		slash = intent.ParseLeadingAuthorizedSlashCommand(user)
	}
	var req delegation.Request
	if t.Name == "invoke_subagent" {
		req = delegation.Parse(t.Args)
	}
	finish := func(d Object) Object { return withState(d, state, update.changed) }
	unavailable := on(c.options, "stateUnavailable")
	if (forbidden || unavailable || c.settings.RequireExplicitSubagents) && cleanup(t) {
		if t.Name == "swarm" {
			return finish(allow("swarm_teardown_allowed"))
		}
		return finish(allow("swarm_done_post_allowed"))
	}
	if forbidden && !delegatedBySlash(slash, t, req) {
		update.changed = syncBan(state, "forbid") || update.changed
		return finish(deny("subagent_forbidden_denied", "[agy-cmd 禁止子智能体拦截] 当前会话已禁止调用子智能体或多代理派工，已硬拒绝此次调用。请直接在主会话完成全部操作，不要尝试绕过或改用其他代理/板面派工工具；如需解除，请等待用户明确说「允许调用子智能体」。"))
	}
	var dispatch Object
	if c.settings.RequireExplicitSubagents {
		grant, hash := obj(signals, "explicitDelegation"), str(state, "lastUserInputHash")
		if user != "" {
			grant, hash = intent.ExplicitDelegation(user), intent.HashUserInput(user)
		} else if c.input() != "" || str(c.tail, "latestUserInput") != "" {
			grant = nil // A stale transcript or empty approval cannot revive an old grant.
		}
		if hash == "" || on(state, "turnCanceled") && hash == str(state, "lastUserInputHash") ||
			!explicitTarget(str(grant, "scope"), t, req) {
			return finish(explicitOnly())
		}
		if CountedDispatch(t) {
			used, limit := 0, p.Int(grant["limit"], 1)
			// Before PreInvocation, an actual dispatch belongs to the next turn.
			// Seeing its text on an ordinary command is not a debit.
			turn := num(state, "userTurnCount")
			if hash != str(state, "lastUserInputHash") || str(state, "guardInputHash") != "" {
				turn++
			}
			if prior := obj(state, "explicitDispatch"); str(prior, "hash") == hash && p.Int(prior["turn"], turn) == turn {
				used = num(prior, "used")
			}
			total := used + max(1, len(req.Items))
			if limit == 0 && used > 0 || limit > 0 && total > limit {
				return finish(explicitOnly())
			}
			dispatch = Object{"hash": hash, "used": total, "turn": turn}
		}
	}
	if block := c.lightGuard(t, req, workers, signals, user, prose, slash); block != nil {
		return finish(block)
	}
	if unavailable {
		return ask("subagent_state_unavailable", "[agy-cmd 派工确认] 无法读取既有会话限制，请确认用户已授权本次派工。未确认时请在主会话内继续。")
	}
	if dispatch != nil {
		state["explicitDispatch"], update.changed = dispatch, true
	}
	if t.Name != "invoke_subagent" {
		return finish(allow("subagent_guard_allowed"))
	}
	if !req.Has("research") {
		return finish(allow("non_research_subagent"))
	}
	return c.reviewTool(t, user, state, update.changed)
}

// A user restriction also applies when the panel permits automatic light
// execution. Normal research, same-model workers and teardown are unaffected.
func (c *Context) lightGuard(t p.Tool, req delegation.Request, workers []string, signals Object, user, prose, slash string) Object {
	reuse := t.Name == "send_message" && slices.Contains(workers, p.Role(p.Pick(t.Args, "Recipient", "recipient")))
	active := p.First(c.tail["latestModel"], c.previous["lastActiveModel"])
	configured := p.First(c.tail["latestSettingsModel"], c.previous["lastSettingsModel"])
	locked := on(signals, "declinesModelSwitch") || p.At(c.previous, "freePlan", "modelSwitchProhibited") == true ||
		p.At(c.previous, "strictReview", "modelSwitchProhibited") == true
	light := reuse || req.Light(active, configured)
	if locked && (light || slices.ContainsFunc(req.Items, func(item delegation.Item) bool {
		return p.Downgraded(item.Model, active, configured)
	})) {
		return deny("model_switch_prohibited", "[agy-cmd 模型限制] 用户已限制切换模型或轻执行。请在主会话继续，不要向轻量 worker 派单。")
	}
	if !light || c.settings.LightExecutorMode != "off" || slash != "" || on(c.previous, "swarmActive") || on(c.previous, "goalActive") {
		return nil
	}
	authorized := on(signals, "leadingGoal") || on(signals, "requestsLightSelf")
	if user != "" {
		authorized = intent.LeadingGoalSlash(user) || intent.ExplicitlyRequestsLightSelf(prose)
	}
	if authorized {
		return nil
	}
	if reuse {
		return deny("light_executor_off_send_denied", "[agy-cmd 强规划·轻执行拦截] 面板「强规划·轻执行」当前已关闭，禁止继续通过 send_message 向此前的轻执行 worker 派单。请直接在主会话完成本轮任务。")
	}
	return deny("light_executor_off_denied", "[agy-cmd 强规划·轻执行拦截] 面板「强规划·轻执行」当前为关闭（仅关轻执行），禁止未经用户明确要求私自派发降档/轻量 self 子智能体执行。请直接在主会话完成规划与修改，不要输出「[agy-cmd → 强规划·轻执行]」。")
}

func testMutation(cmd string) string {
	if !command.Mutates(cmd) {
		return ""
	}
	files := []string{}
	for _, s := range textutil.RE(`[^\s"'\x60()\[\]{},;<>|]+`).FindAllString(cmd, -1) {
		if audit.IsTestFilePath(s) {
			path := audit.NormalizeRelativeAuditPath(s)
			if !slices.Contains(files, path) {
				files = append(files, path)
			}
			if len(files) == 3 {
				break
			}
		}
	}
	if len(files) == 0 {
		return ""
	}
	return "Shell 命令直接修改或删除测试文件（" + strings.Join(files, "、") + "）"
}
func (c *Context) waivesTestGuard() bool {
	user := c.RestrictionInput()
	if user == "" || intent.HashUserInput(user) == str(c.previous, "lastUserInputHash") {
		if on(c.previous, "turnCanceled") || str(c.previous, "guardInputHash") != "" {
			return false
		}
		if store.HasTestWaiver(c.previous) {
			return true
		}
		if p.At(c.previous, "lastTurnSignals", "allowTestWeakening") == false {
			return false
		}
	}
	// Transcript-only input can retire a waiver but cannot grant a new one.
	return c.input() != "" && audit.AllowsTestWeakening(intent.DirectiveText(intent.ExtractProseForIntent(user, true)))
}

func (c *Context) checkShell(t p.Tool) Object {
	commands := []string{}
	if t.Name == "run_command" {
		commands = append(commands, evidence.Command(t).Executed)
	} else {
		for _, entry := range p.List(audit.Decoded(t.Args["commands"])) {
			commands = append(commands, command.Unwrap(p.First(entry, p.Obj(entry)["command"])).Executed)
		}
	}
	for _, s := range commands {
		if hit := command.Mask(s); hit.Hard {
			return deny("fake_green_command_denied", "[agy-cmd 防伪绿拦截] "+hit.Reason+"。禁止用掩盖退出码的写法制造假通过，请去掉伪绿后缀按真实退出码运行测试。")
		}
	}
	for _, s := range commands {
		if reason := testMutation(s); reason != "" {
			if c.waivesTestGuard() {
				break
			}
			return ask("shell_test_tamper_guard", "[agy-cmd 测试完整性保护] 检测到 "+reason+"。请确认是否允许通过 Shell 修改测试文件。")
		}
	}
	return allow("cmd_integrity_ok")
}
