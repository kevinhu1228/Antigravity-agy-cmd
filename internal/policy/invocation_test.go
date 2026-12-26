package policy

import (
	"strings"
	"testing"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

func TestInvocationBoundaries(t *testing.T) {
	invoke := func(input string, step int, state, tail Object) Object {
		return New(Object{"invocationNum": 0, "initialNumSteps": step, "lastUserInput": input}, nil, state, Object{"transcriptTail": tail, "nowMs": 200}).BeforeInvocation()
	}
	req := "不要调用子智能体。帮我修复 a.go"
	first := invoke(req, 12, nil, nil)
	state := obj(first, "nextState")
	if !on(state, "sessionForbidsSubagents") || num(state, "userTurnCount") != 1 || first["injectStep"] != nil {
		t.Fatal(first)
	}
	wake := invoke(req, 15, state, Object{"latestUserInput": req, "latestUserInputKey": "step:11"})
	if num(obj(wake, "nextState"), "userTurnCount") != 1 {
		t.Fatal(wake)
	}
	for _, tc := range []struct {
		input string
		step  int
	}{{"/compact", 15}, {"继续", 2}} {
		v := invoke(tc.input, tc.step, state, nil)
		if !on(v, "shouldResetEvents") || !on(obj(v, "nextState"), "sessionForbidsSubagents") {
			t.Fatal("restriction lost on reset", v)
		}
	}
	allow := invoke("现在允许调用子智能体", 16, state, nil)
	if on(obj(allow, "nextState"), "sessionForbidsSubagents") {
		t.Fatal(allow)
	}
	if !on(state, "sessionForbidsSubagents") {
		t.Error("mutated previous state")
	}
}
func TestInvocationHonorsUIOnlyAndNoDoubleDispatch(t *testing.T) {
	input := Object{"invocationNum": 0, "lastUserInput": "请一直修到全部测试通过，中途别停", "initialNumSteps": 1}
	for _, ui := range []bool{true, false} {
		opts := Object{"uiOnly": ui}
		first := New(input, nil, nil, opts).BeforeInvocation()
		msg := p.Str(p.At(first, "injectStep", "systemMessage", "systemMessage"))
		if ui && msg != "" || !ui && !strings.Contains(msg, "自动续跑") || first["reasonCode"] != "auto_retry_armed" {
			t.Fatal(first)
		}
		repeat := New(input, nil, obj(first, "nextState"), opts).BeforeInvocation()
		if repeat["injectStep"] != nil || num(obj(repeat, "nextState"), "userTurnCount") != 1 {
			t.Fatal(repeat)
		}
	}
}
func TestInvocationDoesNotReplayQuotedConsent(t *testing.T) {
	for _, msg := range []string{"示例：“允许调用子智能体”。", "原文『允许调用子智能体』只是一句引述"} {
		res := New(Object{"invocationNum": 0, "lastUserInput": msg}, nil, Object{"sessionForbidsSubagents": true}, nil).BeforeInvocation()
		if !on(obj(res, "nextState"), "sessionForbidsSubagents") {
			t.Fatal(res)
		}
	}
}
