package intent

import (
	"encoding/json"
	"strings"
	"testing"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

func equal(t *testing.T, got, want any) {
	t.Helper()
	a, err := json.Marshal(got)
	if err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(want)
	if err != nil {
		t.Fatal(err)
	}
	if string(a) != string(b) {
		t.Fatalf("got %s, want %s", a, b)
	}
}

func TestUserRestrictionsAndSingleTurnSlash(t *testing.T) {
	for _, tc := range []struct{ text, policy, slash string }{
		{"不允许调用子智能体", "forbid", ""}, {"不要允许调用子智能体", "forbid", ""},
		{"刚才禁止调用子智能体，现在允许调用子智能体", "allow", ""},
		{"刚才允许调用子智能体，现在禁止调用子智能体", "forbid", ""},
		{"Do not call any subagents, allow subagents", "allow", ""},
		{"don't allow subagents", "", ""},
		{"为什么禁止调用子智能体后仍然执行？", "", ""},
		{"比如用户说「禁止调用子智能体」时怎么处理", "", ""},
		{"不要使用轻模型", "", ""}, {"不要使用 boost", "", ""},
		{"/swarm 怎么使用", "", ""}, {"/boost 有什么用？", "", ""},
		{"/boost 排查竞态，禁止调用子智能体", "forbid", ""},
		{"/boost 排查 auth 竞态", "", "boost"}, {"/swarm 并行审阅模块", "", "swarm"},
		{"/boosted 查一下", "", ""}, {"/run-workflow 编写测试", "", "run-workflow"},
	} {
		if got := ResolveSubagentPolicyDelta(tc.text); got != tc.policy {
			t.Errorf("policy(%q)=%q want %q", tc.text, got, tc.policy)
		}
		if got := ParseLeadingAuthorizedSlashCommand(tc.text); got != tc.slash {
			t.Errorf("slash(%q)=%q want %q", tc.text, got, tc.slash)
		}
	}
	head := "重构 src/a.mjs 和 src/b.mjs。" + strings.Repeat("检查范围已列明。", 55)
	tail := strings.Repeat("验收结果要可核对。", 30)
	for _, veto := range []string{"不要用子智能体", "只在主会话改", "不要用子代理", "不要委派", "不要使用轻模型", "不要调用轻模型", "Do not delegate"} {
		for _, msg := range []string{veto + "。" + head + tail, head + veto + "。" + tail, head + tail + veto} {
			sig := DeriveTurnSignals(msg, nil)
			if sig["declinesDelegation"] != true {
				t.Errorf("lost %q in long request", veto)
			}
		}
	}
	sig := DeriveTurnSignals("/goal 修复 app.ts。\n\x60\x60\x60\n不要调用子代理\n\x60\x60\x60\n保持当前窗口模型", nil)
	if sig["forbidsSubagents"] != false || sig["declinesModelSwitch"] != true || sig["subagentPolicyDelta"] != nil {
		t.Fatal(sig)
	}
}

func TestRepeatedNegatedPermissionNeverLiftsBan(t *testing.T) {
	for _, s := range []string{"do not allow subagents ", "don’t   enable sub-agents ", "不要  允许调用子代理 ", "禁止 启用子智能体 "} {
		msg := strings.Repeat(s, 1024)
		if AllowsSubagents(msg) {
			t.Fatalf("negated permission recognized: %q", s)
		}
		if !AllowsSubagents(msg + " Allow subagents") {
			t.Fatalf("new permission missed: %q", s)
		}
	}
}

func TestProtectedTargetsRequireSeparateWork(t *testing.T) {
	for _, input := range []string{
		"修好 a.go，b.go 先不要改",
		"请修复 src/file.go，别改变对外 API，测试能过吗？",
		"修复 a.go，配置先不要改",
		"请修复 a.go，不用先等我批准",
		"先修改配置，别动数据库结构",
		"修复 src/a.go，tests/a.go 先不要改",
	} {
		if HasExplicitNoEditIntent(input) || !HasDirectFixOrChangeIntent(input) {
			t.Errorf("missed independent task %q", input)
		}
	}
	for _, input := range []string{
		"修复 a.go，不要修改 a.go",
		"修好 src/a.go，a.go 先不要改，b.go 修好了吗？",
		"修好 src/a.go，src/tmp/../a.go 不要改",
		"修复 src/a.go，禁止修改 ./",
		"修复 src/a.go，别改变 src/",
		"修好 a.go，b.go 和其他源码不要改",
		"修复 a.go，b.go 先不要改，先别写代码",
		"修改对外 API，别改变对外 API",
		"修改 a.go 里的测试，测试不要改",
		"修复 a.go，先等我同意",
		"修复 a.go\n等我批准",
		"先给方案再改代码",
	} {
		if !HasExplicitNoEditIntent(input) || HasDirectFixOrChangeIntent(input) || HasSubstantiveExecutionIntent(input) {
			t.Errorf("lost veto %q", input)
		}
	}
}

func TestExecutorCostExcludesProtectedFiles(t *testing.T) {
	for _, tc := range []struct {
		input string
		files int
	}{
		{"重构 src/a.go 并补测试，src/b.go 先不要改", 1},
		{"重构 src/a.go 和 src/b.go 并补测试，b.go 先不要改", 1},
		{"重构 src/a.go 和 src/b.go 并补测试，src/c.go 先不要改", 2},
		{"Refactor src/a.go and src/b.go. Do not edit src/b.go.", 1},
		{"请分别重构 src/a.go 和 src/b.go", 2},
		{"分别重构 src/a.go 和 src/b.go，src/b.go 先不要改", 1},
		{"不用问我直接重构 src/a.go 和 src/b.go", 2},
	} {
		gate := EvaluateLightExecutorGate(Object{"mode": "auto", "activeModel": "Neon (High)", "rawText": tc.input})
		if gate["distinctFileCount"] != tc.files || gate["eligible"] != (tc.files > 1) {
			t.Errorf("%q: %v", tc.input, gate)
		}
	}
}

func TestRepairRequestsAndQuestions(t *testing.T) {
	for _, tc := range []struct {
		input string
		want  bool
	}{
		{"登录 bug 修好了吗", false},
		{"未经确认，不得修正测试断言", false},
		{"不要对 app.go 做任何修正", false},
		{"不用问我，也不要对 app.go 做任何修正", false},
		{"别用子代理也别对 app.go 做修正", false},
		{"Do not attempt to fix this bug.", false},
		{"先加载 config.json，告诉我当前配置", false},
		{"请对 app.go 做必要修正", true},
		{"先加载配置，再修复解析错误", true},
		{"请分别修复这两个 bug", true},
		{"先加一个配置项", true},
		{"不要修改配置，能否优化 app.go？", false},
		{"不要重构 src/app.go", false},
		{"Do not change the public API. Can you explain how to fix this bug?", false},
		{"Never fix this bug", false},
		{"请修正测试断言", true},
		{"实现只读模式", true},
		{"修复只读模式下的死锁", true},
		{"修复\n只读模式。", false},
		{"修复死锁，开启只读模式", false},
		{"修复死锁，等我确认后再修复", false},
		{"修复死锁，等我批准后再发布", true},
		{"修复死锁，等我批准后再做检查", true},
		{"修复死锁，不必等我确认后再改", true},
		{"不用问我直接修复这个问题", true},
		{"能不能修复这个 bug？", false},
		{"这个问题要怎么修复", false},
		{"解释一下如何排查并修复失败的测试", false},
		{"翻译这句话：修复竞态", false},
		{"可以先改一下计划吗？", false},
		{"别动配置，先说修复计划", false},
		{"只要修复方案", false},
		{"给出并发模块的重构方案", false},
		{"请给出修改方案", false},
		{"修复计划任务的启动错误", true},
		{"执行我给出的修复方案", true},
		{"请给我实现已批准的方案", true},
		{"先写测试再执行我给出的修复方案", true},
		{"先给出修复方案，然后修复 api.go", true},
		{"Create an implementation plan.", false},
		{"Create a plan editor to fix the bug in src/app.go.", true},
		{"Draft a plan to diagnose and fix the error.", false},
		{"Write a plan to fix it then implement it.", true},
		{"实现文件上传时，怎么处理空文件？", false},
		{"这个 bug 修复后，是否会影响登录？", false},
		{"如果修复 src/a.go，会影响测试吗？", false},
		{"用户说“修复这个 bug”，代表什么意思？", false},
		{"Did you fix the failing test", false},
		{"Please explain how to diagnose and fix this issue.", false},
		{"Please explain why we should diagnose and fix this bug", false},
		{"登录修好了吗？还没好的话请修复", true},
		{"请修复前端崩溃，能说说原因吗？", true},
		{"修复后端登录。如何验证？", true},
		{"修复上传超时，原因是什么？", true},
		{"分析一下为什么挂了，顺便修好", true},
		{"解释原因并修好", true},
		{"先分析再修复", true},
		{"Review the fix and fix the failing tests", true},
		{"修复「点不开？」按钮的 bug", true},
		{"If the test is broken fix the bug.", true},
		{"Explain the error and fix the code.", true},
	} {
		if HasDirectFixOrChangeIntent(tc.input) != tc.want || HasSubstantiveExecutionIntent(tc.input) != tc.want {
			t.Errorf("expected repair request=%v for %q", tc.want, tc.input)
		}
	}
	if !HasSubstantiveExecutionIntent("Write a plan to fix it then update src/a.go.") {
		t.Fatal("lost the action after the plan")
	}
}

func TestIntentScopeAndDecisionPriority(t *testing.T) {
	for _, tc := range []struct {
		text string
		veto bool
	}{
		{"修复 handler.go，不要修改配置", false},
		{"修复 handler.go，不要修改配置和代码", true},
		{"先确认方案再改代码", true},
		{"只读审查功能，修复 app.go", true},
		{"do not edit src/locked.js", true},
		{"Refactor src/handler.mjs with tests. Do not edit src/lock.mjs.", false},
		{"修改 src/handler.mjs，不要改其他文件", false},
		{"只分析为什么失败", true},
	} {
		if got := HasExplicitNoEditIntent(tc.text); got != tc.veto {
			t.Errorf("veto(%q)=%v", tc.text, got)
		}
		if tc.veto && HasSubstantiveExecutionIntent(tc.text) {
			t.Errorf("veto bypassed: %q", tc.text)
		}
	}
	if !HasCodeEditTaskSignal("把 \x60fn()\x60 改名") || HasCodeEditTaskSignal("修改这段话里的测试文案") {
		t.Fatal("copy edit misclassified")
	}
	if !HasSubstantiveExecutionIntent("修复 src/a.js 的 bug 并补测试") || HasSubstantiveExecutionIntent("能不能修复这个 bug？") {
		t.Fatal("intent question")
	}
	if !HasDirectFixOrChangeIntent("先分析原因，然后请修复") || HasDirectFixOrChangeIntent("为什么测试失败") {
		t.Fatal("direct intent")
	}
	for _, msg := range []string{"请优化《Deadlock》游戏视频的开场解说，并顺便介绍下游戏里的调试面板", "实现异常重试防限流机制", "增加运行期异常自动定点修复方案文档"} {
		if DebugInitial(SanitizeProseForDebugIntent(msg)) || DeriveTurnSignals(msg, nil)["matchesHardTask"] == true {
			t.Error(msg)
		}
	}
	if !DebugInitial("接口抛异常了") || !ExplicitErrorContinuation("还是报错") || !SoftContinuation("还是不行") || !DebugDiscussion("如何定位死锁") || !HardDebugTask("内存泄漏") {
		t.Fatal("lost debug signals")
	}
	if !DeclinesModelSwitch("严禁模型降级") || DeclinesModelSwitch("不要切换到后台页面") || !ExplicitlyRequestsLightSelf("使用 Flash 子代理") {
		t.Fatal("model signals")
	}
	if !RequestsMigration("启动仓库级迁移") || RequestsMigration("不要进行仓库级迁移") || RequestsMigration("解释仓库级迁移") {
		t.Fatal("migration intent")
	}
}

func TestGoalSwarmAndWatermarks(t *testing.T) {
	if !RequestsUnattendedGoal("先确认。无人值守执行测试") || RequestsUnattendedGoal("禁止使用无人值守") || RequestsUnattendedGoal("无人值守期间仅记录失败") {
		t.Fatal("goal constraints")
	}
	tail := Object{"goalLifecycle": "active", "latestGoalStartKey": "ts:t@310", "latestGoalStartStep": 10, "hasSwarmActivity": true, "latestSwarmActivityKey": "step:7"}
	state := Object{"goalClearedAfterKey": "byte:312", "swarmClearedAtStep": 6}
	if HasFreshTranscriptGoalActivity(tail, state) || !HasFreshTranscriptSwarmActivity(tail, state) {
		t.Fatal("activity boundary")
	}
	tail["goalLifecycle"] = "ended"
	tail["swarmLifecycle"] = "ended"
	tail["latestGoalEndKey"] = "ts:t@500"
	tail["latestSwarmEndKey"] = "byte:500"
	tail["latestUserInputKey"] = "ts:x@501"
	if !IsTranscriptUserTurnAfterGoalEnd(tail) || !IsTranscriptUserTurnAfterSwarmEnd(tail) {
		t.Fatal("byte fallback")
	}
	if !IsHostSwarmEndedPayload(Object{"metadata": Object{"swarm_active": false}}) || IsHostSwarmEndedPayload(Object{"metadata": Object{}}) {
		t.Fatal("host lifecycle")
	}
	equal(t, MergeMonotonicClearPosition("byte:101", 7, "step:9", 9), Object{"key": "byte:101", "step": 9})
	equal(t, MergeMonotonicClearPosition("step:10", 10, "step:8", 8), Object{"key": "step:10", "step": 10})
}

func TestApprovalUnflushedRevisionAndDenial(t *testing.T) {
	input := "好的"
	tail := Object{"latestUserInput": input, "latestInputFollowsPlan": true, "latestUserInputKey": "step:5"}
	block := Object{"stepIdx": 4, "ts": 999}
	if !ConfirmsPlan(input) || ResolvePendingPlanApprovalState(input, tail, block, 1000, true)["isApproved"] != true {
		t.Fatal("missing flushed approval")
	}
	tail["latestPlanModeDenial"] = Object{"stepIdx": 6}
	if ResolvePendingPlanApprovalState(input, tail, block, 1000, true)["isApproved"] == true {
		t.Fatal("old reply erased later denial")
	}
	tail = Object{"awaitingPlanReply": true, "latestUserInput": "请写计划"}
	if ResolvePendingPlanApprovalState(input, tail, block, 1000, true)["isApproved"] == true {
		t.Fatal("unflushed consent trusted")
	}
	if got := ResolvePendingPlanApprovalState("请修改计划并补充回滚方案", tail, block, 1000, true); got["isRevisionRequested"] != true || got["requiresConfirmation"] != true {
		t.Fatal(got)
	}
	tail["adapter"] = Object{"states": Object{"planApproval": "unknown"}}
	if ResolvePendingPlanApprovalState(input, tail, block, 1000, true)["isApproved"] == true {
		t.Fatal("unknown adapter approved")
	}
}

func TestCompactRequestAndFocus(t *testing.T) {
	for _, msg := range []string{"帮我压缩本次对话", "把本次会话上下文压缩一下吧", "给当前上下文瘦个身", "总结并释放上下文", "对话太长了，帮我压缩一下", "compact this conversation", "summarize and free up context", "Our conversation is getting too long, let's compact it"} {
		if DetectCompactConversationRequest(msg)["requested"] != true {
			t.Error(msg)
		}
	}
	for _, msg := range []string{"不要压缩本次对话", "解释上下文压缩", "给我实现上下文压缩功能", "压缩图片文件", "压缩上下文菜单", "刚完成 /compact", "[agy-dart post-compact anchor] compact this conversation", "/compact 有什么用？", "\x60compact this conversation\x60"} {
		if DetectCompactConversationRequest(msg)["requested"] == true {
			t.Error(msg)
		}
	}
	focus := DetectCompactConversationRequest("帮我压缩本次对话，保留 OAuth token=sk-abcdefghijk12345 的结论，然后补单测")
	hint := p.Str(focus["focusHint"])
	if !strings.Contains(hint, "[REDACTED]") || strings.Contains(hint, "abcdefghijk") {
		t.Fatal(hint)
	}
	if got := DetectCompactConversationRequest("保留刚才的数据库索引结论，帮我压缩本次对话"); !strings.Contains(p.Str(got["focusHint"]), "保留刚才") {
		t.Fatal(got)
	}
}

func TestRoutingThresholdsAndOverrides(t *testing.T) {
	two := "重构 src/a.js 与 src/b.js，并补齐单测"
	one := "重构 src/a.js 并补齐单测，不要修改 src/locked.js"
	for _, tc := range []struct {
		task, model, target string
		tokens              int
		reason              string
	}{
		{two, "Neon (High)", "flash", 0, "eligible"},
		{one, "Neon (High)", "flash", 99999, "light_executor_skip_small_scope"},
		{one, "Neon (High)", "flash", 100000, "eligible"},
		{one, "Neon (XHigh)", "flash", 59999, "light_executor_skip_small_scope"},
		{one, "Neon (XHigh)", "flash", 60000, "eligible"},
		{two, "Neon (Minimal)", "same_low", 150000, "light_executor_skip_no_spread"},
		{two, "Neon (Low)", "same_low", 120000, "eligible"},
		{two, "GPT-5 (High)", "same_low", 100000, "light_executor_same_low_unsupported_fallback"},
		{two, "Orchestrator", "flash", 150000, "light_executor_skip_orchestrator"},
		{"修一下错别字", "Neon (High)", "flash", 180000, "light_executor_skip_trivial"},
		{"重构两个模块，必须串行", "Neon (High)", "flash", 180000, "light_executor_skip_coupled_scope"},
		{"还是报错，重构两个模块", "Neon (High)", "flash", 180000, "light_executor_skip_tight_debug"},
	} {
		opts := Object{"mode": "auto", "targetModel": tc.target, "activeModel": tc.model, "rawText": tc.task, "contextTokens": tc.tokens}
		got := EvaluateLightExecutorGate(opts)
		if got["reasonCode"] != tc.reason {
			t.Errorf("%v -> %v, want %s", opts, got, tc.reason)
		}
		if tc.task == one && p.Int(got["distinctFileCount"]) != 1 {
			t.Errorf("protected file counted: %v", got)
		}
	}
	if CountDistinctFileRefs("src/a.ts, src/A.ts, src\\b.ts. https://example.org/x.ts \x60\x60\x60 c.ts \x60\x60\x60") != 1 {
		t.Fatal("file boundary")
	}
	worker := Object{"id": "worker", "request": two}
	if FlashContinuationID(worker, "继续修复 src/a.js") != "worker" || FlashContinuationID(worker, "新任务，修复 src/b.js") != "" || FlashContinuationID(worker, "继续修复 src/new.js") != "" {
		t.Fatal("worker reused outside task")
	}
}

func TestFileExtensionsSharingAPrefix(t *testing.T) {
	const task = "实现 package.json、inventory.mjs、inventory.test.mjs、report.mjs、report.test.mjs、style.css、index.html、include/app.hpp 与 include/app.h，并使用 Node.js"
	if n := CountDistinctFileRefs(task); n != 10 {
		t.Fatalf("only %d distinct files", n)
	}
	if n := CountDistinctFileRefs("foo.jsonl dir/api.jsx.bak include/app.hppz"); n != 0 {
		t.Fatalf("partial extensions accepted %d", n)
	}
}

func TestColdPlanEntryAndHandoffPriority(t *testing.T) {
	for _, tc := range []struct {
		s, reason         string
		suppress, trigger bool
	}{
		{"请先冷审这份计划。交接简报", "explicit_request", false, true},
		{"请按上述实施计划分批执行", "pre_approved_plan_handoff", true, false},
		{"交接简报：重构路由", "handoff_brief", true, false},
		{"请实现交接简报组件", "", false, false},
		{"[agy-dart post-compact anchor] 重构 API", "post_compact_resume", true, false},
		{"[agy-dart post-compact anchor] 重新制定实施计划", "replan_override", false, true},
		{"/plan 重构验证模块", "", false, true},
		{"/plan 怎么用", "", false, false},
		{"/swarm 重构多个文件", "", false, false},
		{"修改 12 个文件，重构鉴权", "", false, true},
		{"请修改 2 个文件", "", false, false},
	} {
		o := Object{"rawText": tc.s, "intentProse": tc.s}
		got := ClassifyPrePlanColdReviewSuppression(o)
		if got["suppress"] != tc.suppress || got["reason"] != tc.reason || ShouldTriggerPrePlanColdReview(o) != tc.trigger {
			t.Errorf("%s: %v trigger %v", tc.s, got, ShouldTriggerPrePlanColdReview(o))
		}
	}
}

func TestShortColdReviewMarkers(t *testing.T) {
	for text, want := range map[string]string{
		"不用重复提审": "pre_approved_plan_handoff", "不用重新调研": "pre_approved_plan_handoff",
		"无需审批": "pre_approved_plan_handoff", "请先做一次预审": "explicit_request",
		"总结一份转移摘要": "handoff_brief", "压缩后恢复": "post_compact_resume",
		"pre-approved plan": "pre_approved_plan_handoff", "handing off from previous chat": "handoff_brief",
	} {
		if got := ClassifyPrePlanColdReviewSuppression(Object{"rawText": text}); got["reason"] != want {
			t.Errorf("%q: %v want %q", text, got, want)
		}
	}
}

func FuzzProseRetention(f *testing.F) {
	f.Add("任务\n- 禁止调用子代理\n- 帮我改代码")
	f.Add("foo\x60\x60\x60ignored\x60\x60\x60bar")
	f.Fuzz(func(t *testing.T, s string) {
		if len(s) > 1<<17 {
			t.Skip()
		}
		full := ExtractProseForIntent(s, true)
		sample := ExtractProseForIntent(s)
		if textutil.Len(full) <= 600 && sample != full || textutil.Len(sample) > 601 {
			t.Fatalf("invalid projection lengths %d %d", textutil.Len(full), textutil.Len(sample))
		}
		if delta := ResolveSubagentPolicyDelta(full); delta != "" && delta != "allow" && delta != "forbid" {
			t.Fatalf("invalid delta %q", delta)
		}
	})
}
