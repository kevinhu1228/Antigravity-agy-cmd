package transcript

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

func TestApprovalIsNotRevision(t *testing.T) {
	for _, tc := range []struct{ raw, decision string }{
		{"批准，开始实施。", "approved"},
		{"ok", "approved"},
		{"可以，但先修改第2步", "revision_requested"},
		{"先别执行", "revision_requested"},
		{"# Plan Feedback\n- Remove this: X", "revision_requested"},
		{"\x60\x60\x60\napproved\n\x60\x60\x60", "none"},
		{"这是别人的回复：通过", "none"},
	} {
		if d := PlanReply(tc.raw, true, false); d["decision"] != tc.decision {
			t.Error(tc, d)
		}
	}
}
func TestExplicitRoleWinsOverBatchPosition(t *testing.T) {
	for _, review := range []string{`"error":"quota"`, `"conversationId":"reviewer"`} {
		path := filepath.Join(t.TempDir(), "mixed")
		fixture(t, path, Object{"type": "USER_INPUT", "content": "test"},
			Object{"type": "PLANNER_RESPONSE", "tool_calls": []Object{{"name": "invoke_subagent", "args": Object{"Subagents": []Object{{"TypeName": "research"}, {"TypeName": "self", "Model": "flash"}}}}}},
			Object{"type": "GENERIC", "content": `{"subagents":[{"typeName":"self","conversationId":"worker"},{"typeName":"research",` + review + `}]}`},
			Object{"type": "SYSTEM_MESSAGE", "content": "[Message] timestamp=3 sender=worker content=Verdict: 通过"})
		v := Read(path, "", "", 0, true).Inspect("")
		ids := protocol.List(v["launchedLightExecutorIds"])
		if len(ids) != 1 || ids[0] != "worker" || v["selfDispatchStatus"] != "launched" || v["latestResearchReply"] != nil {
			t.Errorf("roles crossed: %v %v", ids, v["selfDispatchStatus"])
		}
	}
}
func TestPlanFeedbackSurvivesReadOnlyInterlude(t *testing.T) {
	path := filepath.Join(t.TempDir(), "tx")
	show := Object{"type": "PLANNER_RESPONSE", "tool_calls": []Object{{"name": "write_file", "args": Object{"Path": "implementation_plan.md", "ArtifactMetadata": Object{"RequestFeedback": true}}}}}
	fixture(t, path, Object{"type": "USER_INPUT", "content": "重构支付模块"}, show,
		Object{"type": "PLANNER_RESPONSE", "tool_calls": []Object{{"name": "update_steps"}}},
		Object{"type": "USER_INPUT", "content": "第2步加锁"}, show)
	v := Read(path, "", "", 0, true).Inspect("")
	if v["planRequest"] != "重构支付模块" || v["latestUserInput"] != "第2步加锁" || v["awaitingPlanReply"] != true {
		t.Error(v["planRequest"], v["latestUserInput"])
	}
}
func TestRoleLabeledNoIDAndAmbiguousNoID(t *testing.T) {
	for _, role := range []string{"", "research"} {
		path := filepath.Join(t.TempDir(), "tx")
		fixture(t, path, Object{"type": "USER_INPUT", "content": "test"},
			Object{"type": "PLANNER_RESPONSE", "tool_calls": []Object{{"name": "invoke_subagent", "args": Object{"TypeName": "research"}}, {"name": "invoke_subagent", "args": Object{"TypeName": "self", "Model": "flash"}}}},
			Object{"type": "GENERIC", "content": `{"typeName":"` + role + `","conversationId":"reviewer"}`},
			Object{"type": "SYSTEM_MESSAGE", "content": "[Message] timestamp=1 sender=reviewer content=Verdict: pass"})
		v := Read(path, "", "", 0, true).Inspect("")
		if (role == "research") != (v["latestResearchReply"] != nil) {
			t.Error(role, v["latestResearchReply"])
		}
	}
}
func TestLightHistorySurvivesUserTurn(t *testing.T) {
	steps := []Object{
		{"type": "USER_INPUT", "content": "fix"},
		{"type": "PLANNER_RESPONSE", "tool_calls": []Object{{"name": "invoke_subagent", "args": Object{"TypeName": "self", "Model": "flash", "Workspace": "inherit"}}}},
		{"type": "GENERIC", "content": `{"conversationId":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"}`},
		{"type": "USER_INPUT", "content": "continue"},
	}
	path := filepath.Join(t.TempDir(), "turn")
	fixture(t, path, steps...)
	v := Read(path, "", "", 0, true).Inspect("")
	if len(protocol.List(v["launchedLightExecutorIds"])) != 1 || v["invokedSelfSubagentSinceUserInput"] != false || v["previousFlash"] != nil {
		t.Fatal(v)
	}
}
func TestTranscriptReceipts(t *testing.T) {
	path := filepath.Join(t.TempDir(), "tx")
	fixture(t, path, Object{"step_index": 0, "type": "USER_INPUT", "content": "/goal 检查"},
		Object{"step_index": 1, "type": "PLANNER_RESPONSE", "model": "Neon (High)", "input_tokens": 100, "cache_read_tokens": 200, "tool_calls": []Object{
			{"name": "invoke_subagent", "id": "r", "args": Object{"TypeName": "research"}},
			{"name": "invoke_subagent", "id": "s", "args": Object{"TypeName": "self", "Model": "flash", "Workspace": "inherit"}},
		}},
		Object{"step_index": 2, "type": "GENERIC", "tool_call_id": "s", "content": `{"conversationId":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"}`},
		Object{"step_index": 3, "type": "GENERIC", "tool_call_id": "r", "content": `{"conversationId":"review1"}`},
		Object{"step_index": 4, "type": "SYSTEM_MESSAGE", "content": "[Message] timestamp=x sender=review1 content=Verdict: pass\nBlocking: broken checks"},
		Object{"step_index": 5, "type": "SYSTEM_MESSAGE", "content": "[Message] timestamp=x sender=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee content=Done"},
		Object{"step_index": 6, "type": "SYSTEM_MESSAGE", "content": "[Message] timestamp=x sender=system/task-7 content=finished with result:\nCommand exited with code 1."})
	v := Read(path, "", "", 0, true).Inspect("")
	if v["selfDispatchStatus"] != "launched" || protocol.At(v, "currentFlash", "id") == nil || protocol.At(v, "latestResearchReply", "verdict", "status") != "fix_required" {
		t.Fatalf("unpaired result: %+v", v)
	}
	if v["latestContextTokens"] != 300 || v["goalLifecycle"] != "active" || protocol.At(v, "taskResultsByStepIdx", "7", "text") != "Command exited with code 1." {
		t.Fatal(v)
	}
}
func TestMarkers(t *testing.T) {
	marker := "<!-- GOAL_COMPLETE -->"
	if GoalEnd(marker) != "complete" {
		t.Fatal("missing end")
	}
	for _, x := range []string{"\\", "> ", "    ", "\x60", "\x60\x60\x60\n"} {
		if GoalEnd(x+marker+"\x60") != "" {
			t.Error("counted example", x)
		}
	}
	if !Resume("退出 swarm 并开始") || Resume("不要退出 swarm") || Resume("如何退出 swarm？") {
		t.Fatal("resume")
	}
}
func TestPendingIdleQueue(t *testing.T) {
	dir := t.TempDir()
	id := "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
	gen := filepath.Join(dir, "main", ".system_generated")
	path := filepath.Join(gen, "logs", "transcript_full.jsonl")
	ts := "2026-01-01T00:00:00Z"
	fixture(t, path, Object{"type": "USER_INPUT", "content": "hey", "step_index": 0}, Object{"type": "PLANNER_RESPONSE", "created_at": ts, "step_index": 1})
	messages := filepath.Join(gen, "messages")
	fixture(t, filepath.Join(messages, id+".json"), Object{"id": id, "recipient": "main", "sender": "system", "timestamp": time.Now().Add(100 * 365 * 24 * time.Hour).Format(time.RFC3339), "content": "[Notice] The conversation has been idle for 2m with background tasks or subagents still running."})
	queue := filepath.Join(messages, "undelivered")
	if err := os.Mkdir(queue, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(queue, id), nil, 0600); err != nil {
		t.Fatal(err)
	}
	s := Read(path, "", "", 0, true)
	v := s.Inspect("main")
	if len(protocol.List(v["pendingIdleIds"])) != 1 || protocol.Str(v["idlePlannerBoundary"]) == "" {
		t.Fatal(v)
	}
	if err := os.WriteFile(filepath.Join(queue, "fake"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	if v := s.Inspect("main"); strings.TrimSpace(protocol.Str(v["idlePlannerBoundary"])) != "" {
		t.Fatal("ambiguous queue accepted")
	}
}
