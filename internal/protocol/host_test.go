package protocol

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
)

func TestWorkerBoundary(t *testing.T) {
	for _, k := range []string{"ANTIGRAVITY_CONVERSATION_ID", "ANTIGRAVITY_PARENT_CONVERSATION_ID", "ANTIGRAVITY_SUBAGENT", "ANTIGRAVITY_SWARM_WORKER"} {
		t.Setenv(k, "")
	}
	for _, p := range []Object{{"metadata": Object{"role": "worker"}}, {"parent_session_id": "parent"}, {"rootConversationId": "parent", "session_id": "child"}, {"swarmWorker": true}} {
		if !Worker(p) {
			t.Errorf("missed worker %+v", p)
		}
	}
	p := Object{"toolCall": Object{"name": "invoke_subagent", "args": Object{"dryRun": true, "isSubagent": true}}}
	if Worker(p) || !ToolOf(p).Relevant() {
		t.Fatal("trusted an untrusted argument")
	}
	p["toolCall"] = Object{"name": "call_mcp_tool", "args": Object{"ToolName": "apply_edits", "Arguments": `{"dryRun":true}`}}
	if ToolOf(p).Relevant() {
		t.Error("dry run")
	}
	t.Setenv("ANTIGRAVITY_SWARM_WORKER", "true")
	if !Worker(Object{}) {
		t.Error("worker environment")
	}
}
func TestSession(t *testing.T) {
	t.Setenv("ANTIGRAVITY_CONVERSATION_ID", "")
	if id := Conversation(Object{"metadata": Object{"transcriptPath": "relative/tx"}}); !strings.HasPrefix(id, "tx_") {
		t.Error(id)
	}
	if Conversation(Object{}) != "" || Key("") != "" {
		t.Fatal("shared default session")
	}
	for _, s := range []string{"../evil", ".", "x..y", "E:/x", "你好", strings.Repeat("a", 97)} {
		if !strings.HasPrefix(Key(s), "h_") {
			t.Error(s)
		}
	}
}
func TestCapabilities(t *testing.T) {
	p := Object{"availableSlashCommands": []any{"/boost"}, "metadata": Object{"disabled_commands": []any{"boost"}}}
	if Capability(p, "boost") != "unavailable" {
		t.Fatal("ignored veto")
	}
	if Capability(Object{}, "boost") != "unknown" {
		t.Fatal("invented a capability")
	}
	if Surface(Object{"transcriptPath": `C:\u\.gemini\antigravity-cli\brain\x`}) != "cli" {
		t.Error("surface")
	}
}
func TestUserText(t *testing.T) {
	wrapped := "metadata <user_request> \n先解释\n<code>plan</code> </USER_REQUEST><USER_REQUEST>修改</USER_REQUEST>"
	if got := UserText(wrapped); got != "先解释\n<code>plan</code>" {
		t.Errorf("first request = %q", got)
	}
	if got := UserText("  <USER_REQUEST>未结束\n"); got != "<USER_REQUEST>未结束" {
		t.Errorf("incomplete request = %q", got)
	}
}

func TestIntent(t *testing.T) {
	if Compact("/compact 怎么用？").Requested || !Compact("/compact 然后修好").Continue {
		t.Fatal("compact intent")
	}
	s := Slash("https://a/boost a/goal /plan /boost，/teamwork")
	if len(s) != 3 || !s["boost"] || s["goal"] {
		t.Error(s)
	}
	if Downgraded("neon-low", "Neon", "Neon (Low)") || !Downgraded("flash", "neon-xhigh", "") {
		t.Error("tier")
	}
	if Model("gemini-4-neon-xhigh").Effort != "xhigh" {
		t.Error("xhigh")
	}
}

func FuzzSessionAndToolBoundary(f *testing.F) {
	for _, k := range []string{"ANTIGRAVITY_PARENT_CONVERSATION_ID", "ANTIGRAVITY_SUBAGENT", "ANTIGRAVITY_SWARM_WORKER"} {
		f.Setenv(k, "")
	}
	f.Add("../session", `{"subagent":true,"parentConversationId":"x"}`)
	f.Add("😀", `{"role":"worker","TypeName":"self","Model":"flash"}`)
	f.Add("A.B", "not-json")
	f.Fuzz(func(t *testing.T, id, args string) {
		if len(id)+len(args) > 32768 {
			t.Skip()
		}
		key := Key(id)
		if Key(key) != key || (key == "") != (strings.TrimSpace(id) == "") || key != "" && (!filepath.IsLocal(key) || filepath.Base(key) != key || strings.Contains(key, "..") || len(key) > 96) {
			t.Fatalf("unsafe session key %q", key)
		}
		outer, err := json.Marshal(Object{"ToolName": "invoke_subagent", "Arguments": args})
		if err != nil {
			t.Fatal(err)
		}
		payload := Object{"conversationId": id, "toolCall": Object{"name": "call_mcp_tool", "args": string(outer)}}
		if Worker(payload) || !ToolOf(payload).Delegation() {
			t.Fatalf("tool arguments changed host identity")
		}
		payload["parentConversationId"] = "parent"
		if !Worker(payload) {
			t.Fatal("lost parent identity")
		}
	})
}
