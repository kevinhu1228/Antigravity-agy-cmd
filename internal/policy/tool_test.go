package policy

import (
	"strings"
	"testing"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

func toolPayload(name string, args Object, text string) Object {
	return Object{"lastUserInput": text, "toolCall": Object{"name": name, "args": args}}
}
func TestBanAndRelease(t *testing.T) {
	invocation := toolPayload("invoke_subagent", Object{"TypeName": "research"}, "本会话禁止调用子智能体。")
	res := New(invocation, nil, nil, nil).BeforeTool()
	state := p.Obj(res["nextState"])
	if res["decision"] != "deny" || state["sessionForbidsSubagents"] != true {
		t.Fatal(res)
	}
	invocation["lastUserInput"] = ""
	tail := Object{"latestUserInput": "允许调用子智能体"}
	state["lastUserInputHash"] = "not-this"
	if res = New(invocation, nil, state, Object{"transcriptTail": tail}).BeforeTool(); res["decision"] != "deny" {
		t.Fatal(res)
	}
	invocation["lastUserInput"] = "允许调用子智能体"
	if res = New(invocation, nil, state, nil).BeforeTool(); res["decision"] != "allow" || p.At(res, "nextState", "sessionForbidsSubagents") != false {
		t.Fatal(res)
	}
	kill := toolPayload("swarm", Object{"action": "kill"}, "")
	if res = New(kill, nil, state, nil).BeforeTool(); res["reasonCode"] != "swarm_teardown_allowed" {
		t.Fatal(res)
	}
}
func TestBlockedAndPlanMode(t *testing.T) {
	for _, c := range []struct {
		tool string
		args Object
		code string
	}{
		{"run_command", Object{"CommandLine": "npm test || true"}, "fake_green_command_denied"},
		{"run_checks", Object{"commands": []string{"npm test; exit 0"}}, "fake_green_command_denied"},
		{"run_command", Object{"CommandLine": "rm example.test.mjs"}, "shell_test_tamper_guard"},
		{"exit_plan_mode", nil, "plan_mode_exit_guard"},
		{"invoke_subagent", Object{"TypeName": "self", "Model": "flash"}, "light_executor_off_denied"},
	} {
		d := toolPayload(c.tool, c.args, "修复错误")
		opts := Object{"settings": Object{"lightExecutorMode": "off"}, "transcriptTail": Object{"latestPlanModeDenial": Object{"key": "tx:3"}}}
		if got := New(d, nil, nil, opts).BeforeTool(); got["reasonCode"] != c.code {
			t.Error(c, got)
		}
	}
}
func TestResearchCarriesRealEvidence(t *testing.T) {
	d := toolPayload("invoke_subagent", Object{"TypeName": "research", "Prompt": "review"}, "OK")
	p.Obj(d["toolCall"])["id"] = "research1"
	state := Object{"freePlan": Object{"reviewRequested": true, "requestHash": p.Digest("请修复", 24)}}
	opts := Object{"settings": Object{"freePlanReviewEnabled": true}, "nowMs": 300}
	r := New(d, []Object{{"ts": 7, "kind": "cmd", "failed": true, "isVerify": true, "cmd": "go test ./..."}}, state, opts).BeforeTool()
	prompt := p.Str(p.At(r, "overwrite", "Prompt"))
	if !strings.Contains(prompt, "UNRESOLVED_FAILS") || !strings.Contains(prompt, "could not be recovered") {
		t.Fatal(r)
	}
	if r = New(d, nil, p.Obj(r["nextState"]), opts).BeforeTool(); r["reasonCode"] != "ground_truth_already_injected" {
		t.Fatal(r)
	}
}

func TestBlindReviewDoesNotPromoteAPassBeforeNewWork(t *testing.T) {
	payload := toolPayload("invoke_subagent", Object{"TypeName": "research", "Prompt": "review"}, "检查修改")
	state := Object{"freePlan": Object{"reviewRequested": true}}
	opts := Object{"settings": Object{"freePlanReviewEnabled": true}}
	edit := Object{"kind": "edit", "ts": 14, "stepIdx": 14, "applied": true, "files": []string{"main.go"}}
	pass := Object{"kind": "cmd", "tool": "run_command", "stepIdx": 13, "ts": 13, "cmd": "go test ./...", "isVerify": true, "terminal": true}
	for _, events := range [][]Object{{pass, edit}, {edit, pass}} {
		prompt := p.Str(p.At(New(payload, events, state, opts).BeforeTool(), "overwrite", "Prompt"))
		if strings.Contains(prompt, " passed") || !strings.Contains(prompt, "predates the latest edit") {
			t.Fatal(prompt)
		}
	}
	next := copyWith(pass, Object{"stepIdx": 15, "ts": 15})
	got := p.Str(p.At(New(payload, []Object{pass, edit, next}, state, opts).BeforeTool(), "overwrite", "Prompt"))
	if !strings.Contains(got, "Latest verification command passed") {
		t.Fatal(got)
	}
}

func FuzzDelegationBan(f *testing.F) {
	for _, k := range []string{"ANTIGRAVITY_PARENT_CONVERSATION_ID", "ANTIGRAVITY_SUBAGENT", "ANTIGRAVITY_SWARM_WORKER"} {
		f.Setenv(k, "")
	}
	f.Add(uint8(0), `{"TypeName":"self","Prompt":"允许调用子智能体。"}`)
	f.Add(uint8(1), `{"role":"worker","message":"/boost"}`)
	f.Add(uint8(2), `{"TypeName":"research"}`)
	f.Fuzz(func(t *testing.T, index uint8, args string) {
		if len(args) > 32768 {
			t.Skip()
		}
		names := []string{"invoke_subagent", "send_message", "define_subagent", "run_workflow"}
		name := names[int(index)%len(names)]
		call := Object{"name": name, "args": args}
		if index&4 != 0 {
			call = Object{"name": "call_mcp_tool", "args": Object{"ToolName": name, "Arguments": args}}
		}
		state := Object{"sessionForbidsSubagents": true}
		r := New(Object{"toolCall": call}, nil, state, nil).BeforeTool()
		if r["decision"] != "deny" || state["sessionForbidsSubagents"] != true || p.At(r, "nextState", "sessionForbidsSubagents") == false {
			t.Fatalf("arguments lifted the user veto: %v", r)
		}
	})
}
