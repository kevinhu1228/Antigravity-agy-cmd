package policy

import (
	"testing"

	"github.com/zou172866/Antigravity-agy-cmd/internal/intent"
)

func TestPlanFeedbackFromFreshTranscript(t *testing.T) {
	state := Object{"lastTurnUserInputKey": "step:10", "lastUserInputHash": intent.HashUserInput("先写计划")}
	tail := Object{"latestUserInputKey": "step:12", "latestInputFollowsPlan": true}
	req := toolPayload("exit_plan_mode", nil, "")
	evaluate := func() string {
		return str(New(req, nil, state, Object{"transcriptTail": tail}).BeforeTool(), "reasonCode")
	}
	for _, msg := range []string{"# Plan Feedback\n请修改计划", "可以，但先修改第2步"} {
		tail["latestUserInput"] = msg
		if code := evaluate(); code != "plan_revision_exit_guard" {
			t.Errorf("%q: %s", msg, code)
		}
	}
	tail["latestUserInput"] = "按计划执行"
	if code := evaluate(); code != "plan_already_approved" {
		t.Error(code)
	}
	tail["latestPlanModeDenial"] = Object{"stepIdx": 9}
	tail["latestUserInputKey"] = "step:9"
	if code := evaluate(); code != "plan_mode_exit_guard" {
		t.Errorf("stale approval before the current turn: %s", code)
	}
	tail["latestUserInputKey"] = "step:12"
	tail["latestPlanModeDenial"] = Object{"stepIdx": 13}
	if code := evaluate(); code != "plan_mode_exit_guard" {
		t.Errorf("approval before later denial: %s", code)
	}
}

func TestEarlyRestrictionsSurviveDelayedInvocation(t *testing.T) {
	opts := Object{"settings": Object{"lightExecutorMode": "auto"}}
	tool := func(role, model, input string) Object {
		return toolPayload("invoke_subagent", Object{"TypeName": role, "Model": model}, input)
	}
	for _, origin := range []string{"tool", "stop"} {
		for _, direct := range []bool{true, false} {
			for _, text := range []string{"禁止调用子智能体", "禁止模型降级", "现在允许调用子智能体，禁止模型降级"} {
				state := Object{"lastTurnUserInputKey": "step:2", "lastUserInputHash": intent.HashUserInput("/boost 修复"), "lastTurnSignals": intent.DeriveTurnSignals("/boost 修复", nil)}
				body := tool("self", "flash", text)
				opts["transcriptTail"] = Object{"latestUserInputKey": "step:4", "latestUserInput": text, "latestModel": "Gemini Neon (XHigh)"}
				if !direct {
					delete(body, "lastUserInput")
				}
				ctx := New(body, nil, state, opts)
				var result Object
				if origin == "tool" {
					result = ctx.BeforeTool()
					if result["decision"] != "deny" {
						t.Errorf("direct=%t ignored early directive %q", direct, text)
					}
				} else {
					result = ctx.Stop()
				}
				state = obj(result, "nextState")
				for _, role := range []string{"self", "research"} {
					req := tool(role, "flash", "")
					r := New(req, nil, state, Object{"settings": opts["settings"]}).BeforeTool()
					if r["decision"] != "deny" {
						t.Errorf("origin=%s direct=%t role=%s lost restriction %q (%v)", origin, direct, role, text, r["reasonCode"])
					}
				}
				if text != "禁止调用子智能体" {
					r := New(tool("research", "inherit", ""), nil, state, opts).BeforeTool()
					if r["decision"] != "allow" {
						t.Error("model restriction blocked unrelated delegation", r)
					}
				}
			}
		}
	}
}

func TestReleasingDelegationDoesNotReleaseModelLimit(t *testing.T) {
	state := Object{"sessionForbidsSubagents": true, "lastTurnSignals": intent.DeriveTurnSignals("不要用轻量模型", nil)}
	req := toolPayload("invoke_subagent", Object{"TypeName": "self", "Model": "flash"}, "现在允许调用子智能体")
	res := New(req, nil, state, Object{"settings": Object{"lightExecutorMode": "auto"}}).BeforeTool()
	if res["decision"] != "deny" || on(obj(res, "nextState"), "sessionForbidsSubagents") {
		t.Errorf("separate restrictions conflated: %v", res["reasonCode"])
	}
}

func TestUnanchoredTranscriptCannotReleasePendingBan(t *testing.T) {
	req := toolPayload("invoke_subagent", Object{"TypeName": "self"}, "禁止调用子智能体")
	state := obj(New(req, nil, nil, nil).BeforeTool(), "nextState")
	tail := Object{"latestUserInput": "现在允许调用子智能体", "latestUserInputKey": "step:1"}
	body := Object{"invocationNum": 0, "initialNumSteps": 3}
	res := New(body, nil, state, Object{"transcriptTail": tail}).BeforeInvocation()
	if !on(obj(res, "nextState"), "sessionForbidsSubagents") {
		t.Fatal("unanchored grant overrode pending restriction")
	}
	body["lastUserInput"] = tail["latestUserInput"]
	res = New(body, nil, state, Object{"transcriptTail": tail}).BeforeInvocation()
	if on(obj(res, "nextState"), "sessionForbidsSubagents") {
		t.Fatal("explicit grant ignored")
	}
}

func TestTurnModelLimitGuardsPaidPlanAndDirectCalls(t *testing.T) {
	tail := Object{"latestModel": "Gemini Neon (XHigh)", "latestUserInputKey": "step:3", "latestInputFollowsPlan": true}
	opts := Object{"transcriptTail": tail, "settings": Object{"planTier": "paid", "lightExecutorMode": "auto"}}
	for _, msg := range []string{"锁定当前窗口模型", "不要用轻量模型", "do not use a light model", "不要使用 flash", "禁止模型降级"} {
		tail["planRequest"], tail["latestUserInput"] = msg, "按计划执行"
		state := obj(New(Object{"invocationNum": 0, "initialNumSteps": 4, "lastUserInput": "按计划执行"}, nil, nil, opts).BeforeInvocation(), "nextState")
		for _, saved := range []bool{true, false} {
			var prior Object
			input := msg
			if saved {
				prior = state
				input = ""
			}
			for _, model := range []string{"flash", "Gemini Neon (Low)", "same_low", "inherit", "Gemini Neon (XHigh)"} {
				want := "deny"
				if model == "inherit" || model == "Gemini Neon (XHigh)" {
					want = "allow"
				}
				req := toolPayload("invoke_subagent", Object{"TypeName": "self", "Model": model}, input)
				if r := New(req, nil, prior, opts).BeforeTool(); r["decision"] != want {
					t.Errorf("saved=%t %q %s: got %s want %s", saved, msg, model, r["decision"], want)
				}
			}
		}
	}
}

func TestBanFromUnindexedTranscript(t *testing.T) {
	run := func(state Object, key, text string, steps int) Object {
		tail := Object{"latestUserInputKey": key, "latestUserInput": text}
		body := Object{"invocationNum": 0, "initialNumSteps": steps}
		r := New(body, nil, state, Object{"transcriptTail": tail}).BeforeInvocation()
		return obj(r, "nextState")
	}
	for _, keys := range [][3]string{{"byte:0", "byte:900", "byte:1700"}, {"ts:1@0", "byte:900", "ts:3@1800"}, {"step:1", "step:3", "step:6"}} {
		state := run(nil, keys[0], "处理模块", 2)
		state = run(state, keys[1], "禁止调用子智能体", 4)
		if !on(state, "sessionForbidsSubagents") || num(state, "userTurnCount") != 2 {
			t.Errorf("newer ban discarded: %v", keys)
			continue
		}
		for _, stale := range []string{keys[0], keys[1], "unknown"} {
			next := run(state, stale, "现在允许调用子智能体", 5)
			if !on(next, "sessionForbidsSubagents") {
				t.Error("accepted stale or unordered permission", stale, keys)
			}
		}
		if on(run(state, keys[2], "现在允许调用子智能体", 7), "sessionForbidsSubagents") {
			t.Error("ignored newer release", keys)
		}
	}
}
func TestToolBanInvalidatesGrantAndOneTurnSlash(t *testing.T) {
	req := toolPayload("invoke_subagent", Object{"TypeName": "DeepCoder"}, "")
	for _, prev := range []string{"", "允许调用子智能体", "/boost 修复"} {
		tail := Object{"latestUserInputKey": "step:1", "latestUserInput": prev}
		opts := Object{"transcriptTail": tail}
		state := obj(New(Object{"invocationNum": 0, "lastUserInput": prev, "initialNumSteps": 2}, nil, nil, opts).BeforeInvocation(), "nextState")
		req["lastUserInput"] = "禁止调用子智能体"
		first := New(req, nil, state, opts).BeforeTool()
		state = obj(first, "nextState")
		if first["decision"] != "deny" || !on(state, "sessionForbidsSubagents") {
			t.Fatal(first)
		}
		req["lastUserInput"] = ""
		if prev == "" {
			tail["latestUserInput"] = "允许调用子智能体"
		}
		for _, stale := range []Object{opts, nil} {
			if r := New(req, nil, state, stale).BeforeTool(); r["decision"] != "deny" {
				t.Errorf("replayed %q: %s", prev, r["reasonCode"])
			}
		}
		if r := New(Object{}, nil, state, opts).Stop(); !on(obj(r, "nextState"), "sessionForbidsSubagents") {
			t.Errorf("Stop replayed %q", prev)
		}
		req["lastUserInput"] = "/boost 排查"
		if r := New(req, nil, state, opts).BeforeTool(); r["decision"] != "allow" {
			t.Errorf("ignored one-turn slash %v", r)
		}
		req["lastUserInput"] = "现在允许调用子智能体"
		if r := New(req, nil, state, opts).BeforeTool(); r["decision"] != "allow" || on(obj(r, "nextState"), "sessionForbidsSubagents") {
			t.Errorf("ignored explicit release %v", r)
		}
	}
}

func TestNegatedLightExecutorGrant(t *testing.T) {
	opts := Object{"settings": Object{"lightExecutorMode": "off"}}
	for _, msg := range []string{"不要用轻量模型", "禁止使用轻模型", "不要用 flash", "不要派 self 子代理", "do not use flash", "don't use a light model", "用子代理，但禁止模型降级"} {
		state := Object{"lastTurnSignals": intent.DeriveTurnSignals(msg, nil), "lightExecWorkerIds": []string{"lightworker"}}
		for _, input := range []string{msg, ""} {
			for _, tc := range []struct {
				tool string
				args Object
			}{
				{"invoke_subagent", Object{"TypeName": "self", "Model": "flash"}},
				{"send_message", Object{"Recipient": "lightworker"}},
			} {
				r := New(toolPayload(tc.tool, tc.args, input), nil, state, opts).BeforeTool()
				if r["decision"] != "deny" {
					t.Errorf("%q (%s) allowed %s", msg, input, tc.tool)
				}
			}
			r := New(toolPayload("invoke_subagent", Object{"TypeName": "research"}, input), nil, state, opts).BeforeTool()
			if r["decision"] != "allow" {
				t.Errorf("%q blocked unrelated research", msg)
			}
		}
	}
}
