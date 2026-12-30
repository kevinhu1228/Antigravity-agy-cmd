package policy

import (
	"strings"
	"testing"

	"github.com/zou172866/Antigravity-agy-cmd/internal/audit"
)

func TestRepairConstraintsOutsideSample(t *testing.T) {
	padding := strings.Repeat("这是问题复现时的调用记录。", 40)
	opts := Object{"settings": Object{"planTier": "paid", "boostEnabled": true, "integrityGuardEnabled": true}}
	for _, tc := range []struct{ middle, role, decision string }{
		{"先只读审查，等我确认。", "DeepInvestigator", "allow"},
		{"Read-only review. ", "DeepInvestigator", "allow"},
		{"本轮只读。", "DeepInvestigator", "allow"},
		{"\n- 等我确认。\n", "DeepInvestigator", "allow"},
		{"\n2. 本轮只读。\n", "DeepInvestigator", "allow"},
		{"\n- 不必等我确认。\n", "DeepCoder", "continue"},
		{"Read-only.", "DeepInvestigator", "allow"},
		{"等我确认后再修复。", "DeepInvestigator", "allow"},
		{"不要改测试。", "DeepCoder", "continue"},
	} {
		input := "修复 api.go 的死锁。" + padding + tc.middle + padding
		pre := New(Object{"invocationNum": 0, "initialNumSteps": 1, "lastUserInput": input}, nil, nil, opts).BeforeInvocation()
		msg := str(obj(obj(pre, "injectStep"), "systemMessage"), "systemMessage")
		if pre["reasonCode"] != "auto_boost" || !strings.Contains(msg, "TypeName='"+tc.role+"'") {
			t.Errorf("%s: expected %s, got %v", tc.middle, tc.role, pre["reasonCode"])
		}

		// A retry budget doesn't waive approval, even when the host
		// only sends the saved signals at Stop.
		input += "最多自动重试两次。"
		pre = New(Object{"invocationNum": 0, "initialNumSteps": 1, "lastUserInput": input}, nil, nil, opts).BeforeInvocation()
		cfg := copyWith(opts, Object{"transcriptTail": Object{"latestPlannerText": "上一轮已经修好了。"}})
		for _, user := range []string{input, ""} {
			body := Object{"fullyIdle": true, "terminationReason": "NO_TOOL_CALL", "lastUserInput": user}
			got := New(body, nil, obj(pre, "nextState"), cfg).Stop()
			if got["decision"] != tc.decision {
				t.Errorf("%s saved=%v: %v", tc.middle, user == "", got["reasonCode"])
			}
		}
	}
}

func TestStopRespectsRepairQuestions(t *testing.T) {
	failed := Object{"kind": "cmd", "cmd": "node --test", "stepIdx": 2, "ts": 101, "isVerify": true, "failed": true, "terminal": true}
	cfg := Object{"nowMs": 100, "settings": Object{"autoRetryMode": "count", "autoRetryScope": "smart", "integrityGuardEnabled": true}}
	padding := strings.Repeat("日志记录。", 78)
	for i, tc := range []struct{ input, decision string }{
		{"登录 bug 修好了吗？", "allow"},
		{"请针对登录失败制定修复计划", "allow"},
		{"Write a plan to fix the bug.", "allow"},
		{"修好登录 bug", "continue"},
		// Sampling at 400 characters drops the question ending.
		{padding + "修复死锁和所有错误了吗？api.go" + padding, "allow"},
		{padding + padding + "请修复 api.go 的死锁。" + padding, "continue"},
	} {
		input, decision := tc.input, tc.decision
		pre := New(Object{"invocationNum": 0, "initialNumSteps": 1, "lastUserInput": input}, nil, nil, cfg).BeforeInvocation()
		opts := copyWith(cfg, Object{"nowMs": 200, "transcriptTail": Object{"latestPlannerText": "上一轮已经修好了。"}})
		for _, user := range []string{input, ""} {
			for _, events := range [][]Object{nil, {failed}} {
				body := Object{"fullyIdle": true, "terminationReason": "NO_TOOL_CALL", "lastUserInput": user}
				out := New(body, events, obj(pre, "nextState"), opts).Stop()
				if out["decision"] != decision || len(events) > 0 && out["verificationStatus"] != "failed" {
					t.Errorf("case %d saved=%v failed=%v: %v", i, user == "", len(events) > 0, out["reasonCode"])
				}
			}
		}
	}
}

func TestDispatchRequiresExecutionRequest(t *testing.T) {
	cfg := Object{
		"settings":       Object{"lightExecutorMode": "auto", "lightExecutorModel": "same_low", "prePlanReviewEnabled": false, "freePlanReviewEnabled": false},
		"transcriptTail": Object{"latestUserInputKey": "step:0", "latestModel": "Gemini Neon (High)"},
	}
	const files = "src/pay.mjs、src/auth.mjs 和 src/a.mjs"
	const work = "实现 " + files
	for _, input := range []string{work, "给出 " + files + " 的重构方案", work + "会很复杂吗", "用户说“" + work + "”，会触发派工吗？"} {
		payload := Object{"invocationNum": 0, "initialNumSteps": 1, "lastUserInput": input}
		pre := New(payload, nil, nil, cfg).BeforeInvocation()
		if (pre["reasonCode"] == "light_executor_auto") != (input == work) {
			t.Errorf("dispatch for %q: %v", input, pre["reasonCode"])
		}
	}
}

func TestStopDoesNotDebitTwiceOrForgetFailure(t *testing.T) {
	f := Object{"kind": "cmd", "tool": "run_command", "cmd": "node --test", "stepIdx": 2, "ts": 101, "failed": true, "terminal": true, "isVerify": true}
	args := Object{"lastUserInput": "fix the test", "fullyIdle": true}
	cfg := Object{"nowMs": 200, "settings": Object{"autoRetryMode": "infinite", "autoRetryScope": "all_failures"}, "journalGap": true}
	run := func(state Object) Object { return New(args, []Object{f}, state, cfg).Stop() }
	first := run(nil)
	if first["decision"] != "continue" || first["verificationStatus"] != "failed" {
		t.Fatal(first)
	}
	next := obj(first, "nextState")
	again := run(next)
	if again["reasonCode"] != "no_progress_guard" || again["verificationStatus"] != "failed" || num(obj(again, "nextState"), "turnAutoRetries") != 1 {
		t.Fatal(again)
	}
	args["fullyIdle"] = false
	if x := run(next); x["reasonCode"] != "not_fully_idle" {
		t.Fatal(x)
	}
	args["terminationReason"] = "USER_CANCELED"
	if x := run(next); x["verificationStatus"] != "user_exempt" {
		t.Fatal(x)
	}
}
func TestStopRetransmittedFailureIsNotProgress(t *testing.T) {
	f := Object{"kind": "cmd", "tool": "run_command", "cmd": "node --test", "stepIdx": 2, "ts": 101, "failed": true, "terminal": true, "isVerify": true}
	for _, mode := range []string{"count", "infinite"} {
		cfg := Object{"settings": Object{"autoRetryMode": mode, "autoRetryMax": 2, "autoRetryScope": "all_failures"}}
		state := Object{}
		events := []Object{f}
		check := func(term, want string, used int) {
			t.Helper()
			body := Object{"terminationReason": term, "fullyIdle": true, "lastUserInput": "修好测试"}
			result := New(body, events, state, cfg).Stop()
			state = obj(result, "nextState")
			if result["reasonCode"] != want || (result["decision"] == "continue") != (want == "auto_continue") || num(state, "turnAutoRetries") != used {
				t.Errorf("mode=%s want %s and %d, got %s and %d", mode, want, used, result["reasonCode"], num(state, "turnAutoRetries"))
			}
		}
		check("model_stop", "auto_continue", 1)
		for _, ts := range []int{101, 112, 116} {
			events = append(events, copyWith(f, Object{"ts": ts}))
			check("model_stop", "no_progress_guard", 1)
		}
		events = append(events, copyWith(f, Object{"stepIdx": 3, "ts": 120}))
		check("model_stop", "auto_continue", 2)
		events = append(events, copyWith(f, Object{"stepIdx": 4, "ts": 140}))
		if mode == "count" {
			check("model_stop", "retry_limit_reached", 2)
		}
		check("USER_CANCELED", "term_user_canceled", 2)
	}
}

// Replay a new failure on each attempt. On the second Stop the host
// supplies no user text, so any tighter limit has to survive in state.
func checkRetryLimit(t *testing.T, scope, prior, input string, want int, status string) {
	t.Helper()
	cfg := Object{"nowMs": 100, "settings": Object{"autoRetryMode": "count", "autoRetryMax": 3, "autoRetryScope": scope}}
	var state Object
	if prior != "" {
		state = obj(New(Object{"invocationNum": 0, "initialNumSteps": 1, "lastUserInput": prior}, nil, nil, cfg).BeforeInvocation(), "nextState")
	}
	body := Object{"fullyIdle": true, "lastUserInput": input}
	var events []Object
	for i := 0; i < 2; i++ {
		events = append(events, Object{"kind": "cmd", "tool": "run_command", "cmd": "node --test", "stepIdx": 2 + i, "ts": 101 + i, "failed": true, "terminal": true, "isVerify": true})
		r := New(body, events, state, cfg).Stop()
		state = obj(r, "nextState")
		if r["verificationStatus"] != status || (r["decision"] == "continue") != (i < want) || num(state, "turnAutoRetries") != min(i+1, want) {
			t.Errorf("%.40q then %.40q attempt %d: want %d retries and %s, got %v (%v, %v)", prior, input, i+1, want, status, r["reasonCode"], state["turnAutoRetries"], r["verificationStatus"])
			return
		}
		delete(body, "lastUserInput")
	}
}

func TestRetryInstructionsSurviveTurnAndStopFallback(t *testing.T) {
	checkRetryLimit(t, "goal_only", "这次一直重试", "", 2, "failed")
	before := "修好测试。" + strings.Repeat("检查行为并保留结果。", 48)
	after := strings.Repeat("核对修复结果。", 35)
	for _, tc := range []struct {
		input  string
		want   int
		status string
	}{
		{"不要一直重试，最多重试 1 次", 1, "failed"},
		{"retry until green, retry at most 1 time", 1, "failed"},
		{"这次不用重试，最多重试 1 次", 0, "user_exempt"},
		{"不要无限重试", 0, "user_exempt"},
		{"这次不要再重试了", 0, "user_exempt"},
		{"请解释失败原因并且不要重试", 0, "user_exempt"},
		{"No infinite retries.", 0, "user_exempt"},
		{"Do not retry forever, retry at most 1 time.", 1, "failed"},
		{"一直重试。算了，这次不要一直重试。", 0, "user_exempt"},
		{"先重试 3 次。改为最多重试 1 次。", 1, "failed"},
		{"把自动重试次数改成 5 次，这次不用重试", 0, "user_exempt"},
		{"示例：“这次一直重试”。", 0, "failed"},
		{"请解释这句话：“修复。一直重试。”", 0, "failed"},
		{before + "这次不用重试。" + after + "重试到全绿", 0, "user_exempt"},
		{before + "这次最多重试一次。" + after, 1, "failed"},
		{before + "示例：“这次一直重试”。" + after, 0, "failed"},
		{"为什么会一直重试？", 0, "failed"},
		{"可以开启无人值守模式吗？", 0, "failed"},
		{"如果一直重试，会多用多少额度？", 0, "failed"},
		{"如果测试失败，最多重试一次。", 1, "failed"},
	} {
		checkRetryLimit(t, "goal_only", tc.input, "", tc.want, tc.status)
		checkRetryLimit(t, "goal_only", "", tc.input, tc.want, tc.status)
	}
}

func TestStopRetainsTighterRetryLimit(t *testing.T) {
	// An outstanding failure may arrive after the first idle notification.
	cfg := Object{"settings": Object{"autoRetryScope": "all_failures"}}
	first := New(Object{"lastUserInput": "这轮别重试", "fullyIdle": true}, nil, nil, cfg).Stop()
	late := []Object{{"kind": "cmd", "tool": "run_command", "cmd": "node --test", "stepIdx": 1, "failed": true, "terminal": true, "isVerify": true}}
	if r := New(Object{"fullyIdle": true}, late, obj(first, "nextState"), cfg).Stop(); r["decision"] != "allow" || r["verificationStatus"] != "user_exempt" {
		t.Fatal(r)
	}
	for _, tc := range []struct {
		prior, input string
		want         int
		status       string
	}{
		{"这次一直重试", "这次不用重试", 0, "user_exempt"},
		{"这次一直重试", "先暂停，等我确认", 0, "user_exempt"},
		{"这次一直重试", "先暂停一下吧", 0, "user_exempt"},
		{"这次一直重试", "先停下来", 0, "user_exempt"},
		{"这次一直重试", "Stop retrying, please wait for me.", 0, "user_exempt"},
		{"这次一直重试", "停下来重试", 2, "failed"},
		{"这次一直重试", "停止重试，但不是现在，等我确认后再停。", 2, "failed"},
		{"这次一直重试", "Stop retrying.", 0, "user_exempt"},
		{"这次一直重试", "不要停止重试", 2, "failed"},
		{"这次一直重试", "If tests pass, stop retrying.", 2, "failed"},
		{"", "修复 src.stop.go 和暂停按钮", 2, "failed"},
		{"这次一直重试", "最多重试一次", 1, "failed"},
		{"最多重试一次", "这次一直重试", 1, "failed"},
		{"这次不用重试", "最多重试一次", 0, "user_exempt"},
		{"", "这次不用重试", 0, "user_exempt"},
		{"", "最多重试一次", 1, "failed"},
	} {
		checkRetryLimit(t, "all_failures", tc.prior, tc.input, tc.want, tc.status)
	}
}

func TestRetryChangesBeforeIdle(t *testing.T) {
	cfg := Object{"nowMs": 100, "settings": Object{"requireExplicitSubagents": true, "autoRetryScope": "all_failures"}}
	begin := func(state Object, input string, step int) Object {
		msg := Object{"lastUserInput": input, "invocationNum": 0, "initialNumSteps": step}
		return obj(New(msg, nil, state, cfg).BeforeInvocation(), "nextState")
	}
	start := begin(nil, "请派一个子代理复核接口，这轮一直重试", 1)
	cmd := toolPayload("run_command", Object{"CommandLine": "git status"}, "这轮别重试")
	tail := Object{"latestUserInput": "最多重试一次", "latestUserInputKey": "step:3"}
	for _, tc := range []struct {
		first Object
		want  int
	}{
		{New(cmd, nil, start, cfg).BeforeTool(), 0},
		{New(Object{"fullyIdle": false, "lastUserInput": "最多重试一次"}, nil, start, cfg).Stop(), 1},
		{New(Object{"fullyIdle": true}, nil, start, copyWith(cfg, Object{"transcriptTail": tail})).Stop(), 1},
		{New(Object{"fullyIdle": false, "lastUserInput": "为什么要重试？"}, nil, start, cfg).Stop(), 2},
	} {
		state := obj(tc.first, "nextState")
		if state == nil {
			state = start
		}
		var events []Object
		for i := range 2 {
			events = append(events, Object{"kind": "cmd", "cmd": "node --test", "stepIdx": 4 + i, "ts": 101 + i, "failed": true, "terminal": true, "isVerify": true})
			res := New(Object{"fullyIdle": true}, events, state, cfg).Stop()
			state = obj(res, "nextState")
			if (res["decision"] == "continue") != (i < tc.want) || num(state, "turnAutoRetries") != min(i+1, tc.want) {
				t.Errorf("after %v expected %d retries, got %v at %d", tc.first["reasonCode"], tc.want, res["reasonCode"], i+1)
			}
		}
	}

	cancel := New(Object{"terminationReason": "USER_CANCELED"}, nil, start, cfg).Stop()
	// A later busy notification has its own outcome. It does not lift
	// cancellation or debit another attempt.
	busy := New(Object{"fullyIdle": false}, nil, obj(cancel, "nextState"), cfg).Stop()
	if busy["reasonCode"] != "not_fully_idle" || busy["stateChanged"] != true || !on(obj(busy, "nextState"), "turnCanceled") {
		t.Fatalf("lost busy outcome after cancellation: %v", busy["reasonCode"])
	}
	state := begin(obj(busy, "nextState"), "", 3)
	tool := toolPayload("invoke_subagent", Object{"TypeName": "self"}, "")
	if New(tool, nil, state, cfg).BeforeTool()["decision"] != "deny" {
		t.Error("dispatch survived cancellation")
	}
	late := []Object{{"kind": "cmd", "cmd": "node --test", "stepIdx": 6, "ts": 101, "failed": true, "terminal": true, "isVerify": true}}
	r := New(Object{"fullyIdle": true}, late, state, cfg).Stop()
	if r["decision"] != "allow" || r["verificationStatus"] != "user_exempt" || num(obj(r, "nextState"), "turnAutoRetries") != 0 {
		t.Fatal(r)
	}
	// A native task can reach Stop directly. Usage questions cannot resume work.
	for _, msg := range []string{"/goal", "/goal 是什么？", "/boost 怎么用"} {
		stop := New(Object{"fullyIdle": true, "lastUserInput": msg}, nil, state, cfg).Stop()
		if on(obj(stop, "nextState"), "turnCanceled") == (msg == "/goal") {
			t.Errorf("wrong cancellation state after %q", msg)
		}
	}
	next := begin(obj(r, "nextState"), "修好测试，最多重试一次", 5)
	if New(Object{"fullyIdle": true}, late, next, cfg).Stop()["decision"] != "continue" {
		t.Error("blocked fresh turn")
	}
}

func TestEarlyCeilingDoesNotAuthorizeRetries(t *testing.T) {
	const limit = "最多重试一次"
	const request = "帮忙整理接口文档"
	tail := Object{"latestUserInput": limit, "latestUserInputKey": "step:7"}
	edit := Object{"kind": "edit", "tool": "edit_file", "applied": true, "stepIdx": 7, "ts": 101}
	for _, tc := range []struct {
		mode, scope, input string
		want               int
	}{
		{"off", "all_failures", limit, 0},
		{"count", "goal_only", limit, 0},
		{"count", "smart", "", 1},
		{"count", "all_failures", "最多重试三次", 2},
	} {
		cfg := Object{"nowMs": 100, "settings": Object{"autoRetryMode": tc.mode, "autoRetryMax": 2, "autoRetryScope": tc.scope}}
		start := New(Object{"invocationNum": 0, "initialNumSteps": 6, "lastUserInput": request}, nil, nil, cfg).BeforeInvocation()
		state := obj(start, "nextState")
		cmd := toolPayload("run_command", Object{"CommandLine": "git status"}, tc.input)
		r := New(cmd, nil, state, copyWith(cfg, Object{"transcriptTail": tail})).BeforeTool()
		if r["stateChanged"] == true {
			state = obj(r, "nextState")
		}
		events := []Object{edit}
		for i := range 3 {
			events = append(events, Object{"kind": "cmd", "cmd": "node --test", "stepIdx": 8 + i, "ts": 102 + i, "failed": true, "terminal": true, "isVerify": true})
			r = New(Object{"fullyIdle": true}, events, state, cfg).Stop()
			state = obj(r, "nextState")
			if (r["decision"] == "continue") != (i < tc.want) {
				t.Errorf("%v attempt %d: %v", tc, i+1, r["reasonCode"])
			}
		}
	}
}

func TestStaleCancellationDoesNotEndCurrentTurn(t *testing.T) {
	state := Object{"lastTurnUserInputKey": "step:6", "goalActive": true}
	tail := Object{"latestUserInput": "上一个任务", "latestUserInputKey": "step:1"}
	r := New(Object{"terminationReason": "USER_CANCELED"}, nil, state, Object{"transcriptTail": tail}).Stop()
	if r["decision"] != "allow" || r["stateChanged"] == true || !on(obj(r, "nextState"), "goalActive") {
		t.Fatal(r)
	}
}

func TestGapCannotManufactureGreen(t *testing.T) {
	events := []Object{{"kind": "cmd", "tool": "run_command", "cmd": "node --test", "stepIdx": 3, "ts": 200, "terminal": true, "isVerify": true}}
	for _, kind := range []string{"transient", "saved"} {
		cfg := Object{"journalGap": kind == "transient"}
		res := New(Object{"fullyIdle": true}, events, Object{"journalGap": kind == "saved"}, cfg).Stop()
		if res["verificationStatus"] != "insufficient_evidence" {
			t.Fatal(res)
		}
	}
}
func TestCustomIdleHonorsCurrentRevision(t *testing.T) {
	tail := Object{"idlePlannerBoundary": "step:4", "latestUserInput": "继续", "lastFlushedStepIndex": 4}
	args := Object{"terminationReason": "TERMINAL_CUSTOM_HOOK", "lastUserInput": "继续"}
	opts := Object{"transcriptTail": tail, "idleStopEvidence": Object{"boundary": "step:4", "rev": 3}}
	if v := New(args, nil, Object{"rev": 3}, opts).Stop(); on(v, "stateChanged") {
		t.Fatal(v)
	}
	if v := New(args, nil, Object{"rev": 4}, opts).Stop(); !on(v, "stateChanged") {
		t.Fatal(v)
	}
}

func TestPlanFailureBeforeRepair(t *testing.T) {
	scope := "Project"
	s := stopTurn{plan: Object{"key": "p", "scopes": Object{audit.PathKey(scope): Object{"editStep": 4}}},
		metrics: Object{"latestFailureTs": 9}, events: []Object{{"ts": 9, "kind": "cmd", "stepIdx": 3, "failed": true, "planEvidence": Object{"key": "p", "checked": Object{"scope": scope}}}}}
	if !s.staleFailure() {
		t.Fatal("repair failed to supersede older failure")
	}
}
