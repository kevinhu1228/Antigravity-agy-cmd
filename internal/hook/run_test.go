package hook

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/store"
)

func isolate(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	for _, k := range []string{"ANTIGRAVITY_SUBAGENT", "ANTIGRAVITY_SWARM_WORKER", "ANTIGRAVITY_PARENT_CONVERSATION_ID", "ANTIGRAVITY_CONVERSATION_ID", "AGY_CMD_UI_ONLY"} {
		t.Setenv(k, "")
	}
	t.Setenv("AGY_CMD_STATE_DIR", filepath.Join(root, "data"))
	return root
}

func TestIdentityBeforeIO(t *testing.T) {
	root := isolate(t)
	for _, event := range []string{"SessionStart", "PreInvocation", "PreToolUse", "PostToolUse", "Stop"} {
		for _, raw := range []string{"", "null", "[]", "invalid", `{"metadata":{"parent_session_id":"p"},"conversationId":"worker"}`} {
			var out bytes.Buffer
			if e := Serve(event, root, strings.NewReader(raw), &out); e != nil {
				t.Fatal(e)
			}
			if !json.Valid(out.Bytes()) || bytes.Count(out.Bytes(), []byte{'\n'}) != 1 {
				t.Fatal(event, out.String())
			}
			if protocol.OneOf(event, "Stop", "PreToolUse") && (protocol.Parse(out.Bytes())["decision"] != "allow") {
				t.Fatal(event, out.String())
			}
		}
	}
	if _, err := os.Stat(fsx.StateDir()); !os.IsNotExist(err) {
		t.Fatal("worker created state")
	}
}

func TestDelegationBanSavesWithoutConsumingReceipts(t *testing.T) {
	root := isolate(t)
	for _, tool := range []string{"invoke_subagent", "send_message", "swarm"} {
		base := filepath.Join(fsx.StateDir(), "sessions", tool)
		late := filepath.Join(base+".pending", "receipt.jsonl")
		if err := os.MkdirAll(filepath.Dir(late), 0700); err != nil {
			t.Fatal(err)
		}
		data := []byte(`{"eventId":"1","kind":"cmd","cmd":"go test","failed":true,"isVerify":true}` + "\n")
		if err := os.WriteFile(late, data, 0600); err != nil {
			t.Fatal(err)
		}
		r := Run("PreToolUse", root, Object{"conversationId": tool, "lastUserInput": "禁止调用子智能体", "toolCall": Object{"name": tool, "args": Object{"TypeName": "deepcoder"}}}, time.Now())
		s, e := store.New(fsx.StateDir(), tool).Read()
		if e != nil || r["decision"] != "deny" || s["sessionForbidsSubagents"] != true {
			t.Fatalf("missing ban: %s %v %v", tool, e, r)
		}
		if got, err := os.ReadFile(late); err != nil || !bytes.Equal(got, data) {
			t.Errorf("delegation consumed pending %s: %v", tool, err)
		}
	}
}

func TestUnreadableSnapshotProtectsDelegationWithoutARepeatedBan(t *testing.T) {
	root := isolate(t)
	file := filepath.Join(fsx.StateDir(), "sessions", "session.state.json")
	if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
		t.Fatal(err)
	}
	const broken = `{"sessionForbidsSubagents":true,`
	if err := os.WriteFile(file, []byte(broken), 0600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		tool string
		args Object
		want string
	}{
		{"invoke_subagent", Object{"TypeName": "research"}, "force_ask"},
		{"send_message", Object{"Recipient": "peer", "Message": "retry"}, "force_ask"},
		{"post_board", Object{"message": "[done] @peer 帮忙完成"}, "force_ask"},
		{"post_message", Object{"message": "[done]"}, "allow"},
		{"swarm", Object{"action": "kill"}, "allow"},
		{"swarm", Object{"action": "status"}, "allow"},
		{"run_command", Object{"CommandLine": "npm test || true"}, "deny"},
	} {
		r := Run("PreToolUse", root, Object{"conversationId": "session", "toolCall": Object{"name": tc.tool, "args": tc.args}}, time.Now())
		if r["decision"] != tc.want {
			t.Errorf("%s %v %v", tc.tool, tc.args, r)
		}
	}
	if b, err := os.ReadFile(file); err != nil || string(b) != broken {
		t.Fatalf("corrupt state was changed: %s %v", b, err)
	}
	if b, err := os.ReadFile(filepath.Join(fsx.StateDir(), "hook-bootstrap.log")); err != nil || !bytes.Contains(b, []byte("guard_state_unavailable")) {
		t.Error("missing diagnostic", err)
	}
}

func TestUnreadableTranscriptDiagnostics(t *testing.T) {
	root := isolate(t)
	Run("PreInvocation", root, Object{"conversationId": "c", "transcriptPath": filepath.Join(root, "unreadable.jsonl"), "lastUserInput": "解释一下", "invocationNum": 0}, time.Now())
	totals := protocol.Obj(store.Diagnostics(fsx.StateDir())["totals"])
	for _, key := range []string{"worker_identity_unknown", "transcript_parse_unknown"} {
		if protocol.Int(totals[key]) != 1 {
			t.Errorf("%s: %v", key, totals)
		}
	}
}
func TestConcurrentStopsDebitOnce(t *testing.T) {
	root := isolate(t)
	session := store.New(fsx.StateDir(), "retry")
	if e := session.Append([]Object{{"kind": "cmd", "tool": "run_command", "cmd": "node --test", "stepIdx": 2, "ts": 101, "failed": true, "terminal": true, "isVerify": true}}); e != nil {
		t.Fatal(e)
	}
	var wg sync.WaitGroup
	var n atomic.Int32
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if v := Run("Stop", root, Object{"conversationId": "retry", "lastUserInput": "fix the tests and keep going until all tests pass", "fullyIdle": true}, time.UnixMilli(200)); v["decision"] == "continue" {
				n.Add(1)
			}
		}()
	}
	wg.Wait()
	state, err := session.Read()
	if err != nil || n.Load() != 1 || protocol.Int(state["turnAutoRetries"]) != 1 || protocol.At(state, "lastStopOutcome", "verificationStatus") != "failed" {
		t.Fatal(n.Load(), state, err)
	}
}

func TestOnboardingExactlyOnce(t *testing.T) {
	root := isolate(t)
	if len(Run("SessionStart", root, Object{"workspacePaths": []any{}}, time.Now())) != 0 {
		t.Fatal("empty workspace")
	}
	p := Object{"conversationId": "c", "hostSurface": "ide"}
	var count atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			v := Run("SessionStart", root, p, time.Now())
			if len(v) > 0 {
				count.Add(1)
				b, _ := json.Marshal(v)
				if !strings.Contains(string(b), "setup-auto-router.mjs") || strings.Contains(string(b), "sidecar://") {
					t.Error(string(b))
				}
			}
		}()
	}
	wg.Wait()
	if count.Load() != 1 {
		t.Fatal(count.Load())
	}
}

func TestUpdateGuard(t *testing.T) {
	root := isolate(t)
	for _, text := range []string{"?", `{"phase":"replacing","pid":2147483644}`, `{"phase":"recovery"}`} {
		if e := os.WriteFile(filepath.Join(root, ".update-in-progress"), []byte(text), 0600); e != nil {
			t.Fatal(e)
		}
		if len(Run("SessionStart", root, Object{"conversationId": "a"}, time.Now())) > 0 {
			t.Fatal("active updater ignored")
		}
	}
}
func TestLivePreAndPost(t *testing.T) {
	root := isolate(t)
	now := time.UnixMilli(12345)
	request := Object{"conversationId": "abc", "lastUserInput": "当前会话禁止调用子智能体。", "toolCall": Object{"name": "invoke_subagent", "args": Object{"TypeName": "research"}}}
	if got := Run("PreToolUse", root, request, now); got["decision"] != "deny" {
		t.Fatal(got)
	}
	request["lastUserInput"] = ""
	if got := Run("PreToolUse", root, request, now); got["decision"] != "deny" {
		t.Fatal(got)
	}
	request["toolCall"] = Object{"name": "run_command", "args": Object{"CommandLine": "npm test"}}
	request["stepIdx"], request["toolResponse"] = 3, "Command exited with code 1."
	Run("PostToolUse", root, request, now)
	tx := store.New(fsx.StateDir(), "abc").Snapshot()
	if len(tx.Events) != 1 || tx.Events[0]["failed"] != true || tx.State["sessionForbidsSubagents"] != true {
		t.Fatal(tx)
	}
	request["toolCall"] = Object{"name": "run_command", "args": Object{"CommandLine": "npm test || true"}}
	if got := Run("PreToolUse", root, request, now); got["decision"] != "deny" {
		t.Fatal(got)
	}
}

func TestEncodedToolArgumentsKeepGuardsAndEvidence(t *testing.T) {
	root := isolate(t)
	now := time.UnixMilli(12345)
	request := Object{"conversationId": "encoded", "lastUserInput": "本次会话禁止调用任何子智能体。"}
	for _, call := range []Object{
		{"name": "call_mcp_tool", "args": `{"ToolName":"invoke_subagent","Arguments":"{\"TypeName\":\"research\"}"}`},
		{"name": "run_command", "args": `{"CommandLine":"npm test || true"}`},
		{"name": "call_mcp_tool", "args": `{"toolName":"run_checks","arguments":{"commands":["npm test; exit 0"]}}`},
	} {
		request["toolCall"] = call
		if got := Run("PreToolUse", root, request, now); got["decision"] != "deny" {
			t.Errorf("lost guard for %v: %v", call, got)
		}
	}
	request["toolCall"] = Object{"name": "call_mcp_tool", "args": `{"ToolName":"apply_edits","Arguments":{"dryRun":true}}`}
	Run("PostToolUse", root, request, now)
	request["toolCall"] = Object{"name": "run_command", "args": `{"CommandLine":"npm test"}`}
	request["stepIdx"], request["toolResponse"] = 3, "Command exited with code 1."
	Run("PostToolUse", root, request, now)
	tx := store.New(fsx.StateDir(), "encoded").Snapshot()
	if len(tx.Events) != 1 || tx.Events[0]["failed"] != true || tx.Events[0]["cmd"] != "npm test" || tx.State["sessionForbidsSubagents"] != true {
		t.Fatalf("encoded receipt or ban lost: %+v", tx)
	}
}

func TestDenySurvivesBlockedPersistence(t *testing.T) {
	root := isolate(t)
	t.Setenv("AGY_CMD_SESSION_LOCK_WAIT_MS", "3")
	if err := os.MkdirAll(fsx.StateDir(), 0700); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	if err := os.MkdirAll(filepath.Join(fsx.StateDir(), "sessions", "abc.state.json"), 0700); err != nil {
		t.Fatal(err)
	}
	r := Run("PreToolUse", root, Object{"conversationId": "abc", "lastUserInput": "不要调用任何子智能体", "toolCall": Object{"name": "invoke_subagent", "args": Object{"TypeName": "self"}}}, now)
	if r["decision"] != "deny" {
		t.Fatal(r)
	}
}

func TestNativeCLIHintsNeedNoNode(t *testing.T) {
	root := filepath.Join(isolate(t), "installed with spaces")
	exe := filepath.Join(root, "hooks", "agy-cmd")
	if runtime.GOOS == "windows" {
		exe += ".exe"
	}
	if err := os.MkdirAll(filepath.Dir(exe), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(exe, []byte("native"), 0700); err != nil {
		t.Fatal(err)
	}
	want := "\"" + exe + "\" --status"
	if runtime.GOOS == "windows" {
		want = "& " + want
	}
	if got := CLIStatus(root); got != want {
		t.Fatalf("unexpected native hint %q", got)
	}
	for _, surface := range []string{"ide", "cli"} {
		payload := Object{"hostSurface": surface, "lastUserInput": "Keep going until all tests pass. I am going to sleep."}
		check := func(v Object, arg string) {
			b, err := json.Marshal(v)
			if err != nil || !bytes.Contains(b, []byte("agy-cmd")) || !bytes.Contains(b, []byte(arg)) || bytes.Contains(b, []byte("setup-auto-router.mjs")) {
				t.Errorf("%s %s %s", surface, arg, b)
			}
		}
		check(onboarding(root, surface), "--status")
		check(Run("PreInvocation", root, payload, time.Now()), "--auto-retry 5")
	}
}
