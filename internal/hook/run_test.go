package hook

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/settings"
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

func sessionMessage(t *testing.T, v Object) string {
	t.Helper()
	steps, ok := v["injectSteps"].([]Object)
	if !ok || len(steps) != 1 {
		t.Fatalf("expected 1 injectSteps entry, got %#v", v)
	}
	sys, ok := steps[0]["systemMessage"].(Object)
	if !ok || len(sys) != 1 {
		t.Fatalf("expected single systemMessage wrapper, got %#v", steps[0])
	}
	text, _ := sys["systemMessage"].(string)
	return text
}

func TestSessionStartDisciplineSwitches(t *testing.T) {
	root := isolate(t)
	stateDir := fsx.StateDir()
	if err := os.MkdirAll(stateDir, 0700); err != nil {
		t.Fatal(err)
	}
	seed := func(raw string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(stateDir, "settings.json"), []byte(raw), 0600); err != nil {
			t.Fatal(err)
		}
	}
	now := time.UnixMilli(1700000000000)

	// 1. Both off + configured -> fast exit {}
	seed(`{"version":3,"configuredByUser":true,"onboardingShown":true,"reproBeforeFixEnabled":false,"antiBloatGuardEnabled":false}`)
	if got := Run("SessionStart", root, Object{"conversationId": "c0", "workspacePaths": []any{root}}, now); len(got) != 0 {
		t.Fatalf("expected empty fast-exit, got %#v", got)
	}

	// 2. Solo repro / solo anti-bloat / both on when configured (onboardingShown stays false)
	for _, tc := range []struct {
		raw  string
		want string
	}{
		{`{"version":3,"configuredByUser":true,"onboardingShown":false,"reproBeforeFixEnabled":true,"antiBloatGuardEnabled":false}`, reproBeforeFixRule},
		{`{"version":3,"configuredByUser":true,"onboardingShown":false,"reproBeforeFixEnabled":false,"antiBloatGuardEnabled":true}`, antiBloatGuardRule},
		{`{"version":3,"configuredByUser":true,"onboardingShown":false,"reproBeforeFixEnabled":true,"antiBloatGuardEnabled":true}`, reproBeforeFixRule + "\n\n" + antiBloatGuardRule},
	} {
		seed(tc.raw)
		got := Run("SessionStart", root, Object{"conversationId": "c1", "workspacePaths": []any{root}}, now)
		if msg := sessionMessage(t, got); msg != tc.want {
			t.Fatalf("got %q, want %q", msg, tc.want)
		}
		if s := settings.Read(stateDir); s.OnboardingShown {
			t.Fatalf("configured state must not write onboardingShown: %+v", s)
		}
	}

	// 3. Unonboarded v3 + both switches on -> single merged message, onboarding claimed once
	seed(`{"version":3,"configuredByUser":false,"onboardingShown":false,"reproBeforeFixEnabled":true,"antiBloatGuardEnabled":true}`)
	first := Run("SessionStart", root, Object{"conversationId": "c2", "workspacePaths": []any{root}}, now)
	wantFirst := onboardingText(root, "app") + "\n\n" + reproBeforeFixRule + "\n\n" + antiBloatGuardRule
	if msg := sessionMessage(t, first); msg != wantFirst {
		t.Fatalf("merged onboarding mismatch:\ngot:  %q\nwant: %q", msg, wantFirst)
	}
	if s := settings.Read(stateDir); !s.OnboardingShown || s.ConfiguredByUser {
		t.Fatalf("expected onboardingShown=true, configuredByUser=false: %+v", s)
	}
	second := Run("SessionStart", root, Object{"conversationId": "c3", "workspacePaths": []any{root}}, now)
	if msg := sessionMessage(t, second); msg != reproBeforeFixRule+"\n\n"+antiBloatGuardRule {
		t.Fatalf("second session repeated onboarding: %q", msg)
	}

	// 4. Lock timeout on onboarding must NOT swallow enabled rules
	seed(`{"version":3,"configuredByUser":false,"onboardingShown":false,"reproBeforeFixEnabled":true,"antiBloatGuardEnabled":true}`)
	t.Setenv("AGY_CMD_SETTINGS_LOCK_WAIT_MS", "20")
	lockPath := filepath.Join(stateDir, ".settings.lock")
	if err := os.WriteFile(lockPath, []byte(fmt.Sprintf(`{"token":"holder","pid":%d}`, os.Getpid())), 0600); err != nil {
		t.Fatal(err)
	}
	lockedOut := Run("SessionStart", root, Object{"conversationId": "c4", "workspacePaths": []any{root}}, now)
	_ = os.Remove(lockPath)
	if msg := sessionMessage(t, lockedOut); msg != reproBeforeFixRule+"\n\n"+antiBloatGuardRule {
		t.Fatalf("lock timeout swallowed rules: %q", msg)
	}

	// 5. Implicit fork worker & empty workspacePaths skip injection even with both switches on
	seed(`{"version":3,"configuredByUser":true,"onboardingShown":true,"reproBeforeFixEnabled":true,"antiBloatGuardEnabled":true}`)
	if got := Run("SessionStart", root, Object{"conversationId": "c5", "workspacePaths": []any{}}, now); len(got) != 0 {
		t.Fatalf("empty workspace injected: %#v", got)
	}
	workerTx := filepath.Join(root, "worker.jsonl")
	if err := os.WriteFile(workerTx, []byte("{\"type\":\"USER_INPUT\",\"content\":\"hi\"}\n{\"type\":\"SYSTEM_MESSAGE\",\"content\":\"<swarm_worker>lane</swarm_worker>\"}\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if got := Run("SessionStart", root, Object{"conversationId": "c6", "workspacePaths": []any{root}, "transcriptPath": workerTx}, now); len(got) != 0 {
		t.Fatalf("implicit worker injected: %#v", got)
	}

	// 5b. Orca worker env skips only confirmRequirements & externalReview while preserving discipline rules
	seed(`{"version":3,"configuredByUser":true,"onboardingShown":true,"reproBeforeFixEnabled":true,"confirmRequirementsEnabled":true,"externalReviewEnabled":true,"externalReviewer":"codex"}`)
	t.Setenv("ORCA_DISPATCH_ID", " disp-99 ")
	if msg := sessionMessage(t, Run("SessionStart", root, Object{"conversationId": "c6-orca", "workspacePaths": []any{root}}, now)); msg != reproBeforeFixRule {
		t.Fatalf("orca worker env did not isolate new rules: %q", msg)
	}
	t.Setenv("ORCA_DISPATCH_ID", "")

	// 6. Byte-for-byte parity with Node session-start.mjs across solo, both, confirm/external modes, explicit-subagents suppression, and unonboarded App merge
	if _, err := exec.LookPath("node"); err == nil {
		t.Setenv("AGY_CMD_SETTINGS_LOCK_WAIT_MS", "1000")
		for _, tc := range []struct {
			name string
			raw  string
		}{
			{"repro", `{"version":3,"configuredByUser":true,"onboardingShown":true,"reproBeforeFixEnabled":true,"antiBloatGuardEnabled":false}`},
			{"anti", `{"version":3,"configuredByUser":true,"onboardingShown":true,"reproBeforeFixEnabled":false,"antiBloatGuardEnabled":true}`},
			{"both", `{"version":3,"configuredByUser":true,"onboardingShown":true,"reproBeforeFixEnabled":true,"antiBloatGuardEnabled":true}`},
			{"confirm-only", `{"version":3,"configuredByUser":true,"onboardingShown":true,"confirmRequirementsEnabled":true}`},
			{"ext-auto", `{"version":3,"configuredByUser":true,"onboardingShown":true,"externalReviewEnabled":true,"externalReviewer":"auto"}`},
			{"ext-codex", `{"version":3,"configuredByUser":true,"onboardingShown":true,"externalReviewEnabled":true,"externalReviewer":"codex","externalReviewEffort":"max"}`},
			{"ext-codex-def", `{"version":3,"configuredByUser":true,"onboardingShown":true,"externalReviewEnabled":true,"externalReviewer":"codex","externalReviewEffort":"default"}`},
			{"ext-codex-63", `{"version":3,"configuredByUser":true,"onboardingShown":true,"externalReviewEnabled":true,"externalReviewer":"codex","externalReviewEffort":"codex_63_ultra"}`},
			{"ext-claude", `{"version":3,"configuredByUser":true,"onboardingShown":true,"externalReviewEnabled":true,"externalReviewer":"claude"}`},
			{"ext-orca", `{"version":3,"configuredByUser":true,"onboardingShown":true,"externalReviewEnabled":true,"externalReviewer":"orca"}`},
			{"ext-suppressed", `{"version":3,"configuredByUser":true,"onboardingShown":true,"confirmRequirementsEnabled":true,"externalReviewEnabled":true,"externalReviewer":"codex","requireExplicitSubagents":true}`},
			{"all-four-merged", `{"version":3,"configuredByUser":false,"onboardingShown":false,"reproBeforeFixEnabled":true,"antiBloatGuardEnabled":true,"confirmRequirementsEnabled":true,"externalReviewEnabled":true,"externalReviewer":"auto"}`},
			{"merged-app", `{"version":3,"configuredByUser":false,"onboardingShown":false,"reproBeforeFixEnabled":true,"antiBloatGuardEnabled":true}`},
		} {
			seed(tc.raw)
			goMsg := sessionMessage(t, Run("SessionStart", root, Object{"conversationId": "p-" + tc.name, "workspacePaths": []any{root}}, now))
			nodeDir := filepath.Join(t.TempDir(), "state")
			if err := os.MkdirAll(nodeDir, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(nodeDir, "settings.json"), []byte(tc.raw), 0600); err != nil {
				t.Fatal(err)
			}
			cmd := exec.Command("node", "--input-type=module", "-e", `
import { runSessionStart } from "../../hooks/session-start.mjs";
const out = await runSessionStart({ conversationId: "node-p", workspacePaths: [process.cwd()] }, { AGY_CMD_STATE_DIR: process.argv[1] });
process.stdout.write(out.injectSteps?.[0]?.systemMessage?.systemMessage || "");
`, nodeDir)
			out, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("%s node parity failed: %v: %s", tc.name, err, out)
			}
			if string(out) != goMsg {
				t.Fatalf("%s Go/Node mismatch:\nGo:   %q\nNode: %q", tc.name, goMsg, string(out))
			}
		}
	}
}

func TestPreInvocationPlainExplainReminder(t *testing.T) {
	root := isolate(t)
	stateDir := fsx.StateDir()
	if err := os.MkdirAll(stateDir, 0700); err != nil {
		t.Fatal(err)
	}
	seed := func(raw string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(stateDir, "settings.json"), []byte(raw), 0600); err != nil {
			t.Fatal(err)
		}
	}
	now := time.UnixMilli(1700000000000)

	// 1. Default off -> {}
	seed(`{"version":3,"configuredByUser":true,"onboardingShown":true}`)
	if got := Run("PreInvocation", root, Object{"conversationId": "pe-off", "invocationNum": 0, "initialNumSteps": 1, "lastUserInput": "解释一下这段代码"}, now); len(got) != 0 {
		t.Fatalf("expected empty when off, got %#v", got)
	}

	// 2. Enabled -> fires on real new user turn (invocationNum 0 / "0"), skips same-turn repeat, bg wakeup, mid-turn (1), missing, and 0.5
	seed(`{"version":3,"configuredByUser":true,"onboardingShown":true,"plainExplainReminderEnabled":true}`)
	txPath := filepath.Join(root, "pe-turn.jsonl")
	if err := os.WriteFile(txPath, []byte(`{"step_index":1,"type":"USER_INPUT","content":"<USER_REQUEST>\n解释一下这段代码\n</USER_REQUEST>"}`+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if msg := sessionMessage(t, Run("PreInvocation", root, Object{"conversationId": "pe-1", "invocationNum": 0, "initialNumSteps": 1, "transcriptPath": txPath, "lastUserInput": "解释一下这段代码"}, now)); msg != plainExplainReminderText {
		t.Fatalf("got %q, want %q", msg, plainExplainReminderText)
	}
	for _, skip := range []Object{
		{"conversationId": "pe-1", "invocationNum": 0, "initialNumSteps": 1, "transcriptPath": txPath, "lastUserInput": "解释一下这段代码"}, // same turn repeat
		{"conversationId": "pe-1", "invocationNum": 1, "initialNumSteps": 1, "transcriptPath": txPath, "lastUserInput": "解释一下这段代码"}, // mid-turn
		{"conversationId": "pe-1", "invocationNum": 0, "initialNumSteps": 3, "transcriptPath": txPath, "lastUserInput": "解释一下这段代码"}, // bg wakeup / Stop retry on same tx key
		{"conversationId": "pe-1", "invocationNum": 0.5, "initialNumSteps": 3, "lastUserInput": "新的问题"},
		{"conversationId": "pe-1", "initialNumSteps": 4, "lastUserInput": "没有 invocationNum"},
	} {
		if got := Run("PreInvocation", root, skip, now.Add(time.Second)); len(got) != 0 {
			t.Fatalf("should skip %#v, got %#v", skip, got)
		}
	}

	// 3. Genuine second user turn (even same text with new transcript step) fires again
	if err := os.WriteFile(txPath, []byte(
		`{"step_index":1,"type":"USER_INPUT","content":"<USER_REQUEST>\n解释一下这段代码\n</USER_REQUEST>"}`+"\n"+
			`{"step_index":5,"type":"USER_INPUT","content":"<USER_REQUEST>\n解释一下这段代码\n</USER_REQUEST>"}`+"\n",
	), 0600); err != nil {
		t.Fatal(err)
	}
	if msg := sessionMessage(t, Run("PreInvocation", root, Object{"conversationId": "pe-1", "invocationNum": "0", "initialNumSteps": 5, "transcriptPath": txPath, "lastUserInput": "解释一下这段代码"}, now.Add(2*time.Second))); msg != plainExplainReminderText {
		t.Fatalf("second genuine turn got %q", msg)
	}

	// 4. Bare /compact (compact_reset) & Plan approval click (empty USER_REQUEST) skip; /compact <task> (compact_continue) fires
	if got := Run("PreInvocation", root, Object{"conversationId": "pe-1", "invocationNum": 0, "initialNumSteps": 6, "lastUserInput": "/compact"}, now.Add(3*time.Second)); len(got) != 0 {
		t.Fatalf("bare /compact should skip, got %#v", got)
	}
	approvalClick := "Comments on artifact URI: file:///tmp/implementation_plan.md\nThe user has approved this document.\n<USER_REQUEST>\n</USER_REQUEST>"
	if got := Run("PreInvocation", root, Object{"conversationId": "pe-1", "invocationNum": 0, "initialNumSteps": 7, "lastUserInput": approvalClick}, now.Add(4*time.Second)); len(got) != 0 {
		t.Fatalf("empty approval button click should skip, got %#v", got)
	}
	if msg := sessionMessage(t, Run("PreInvocation", root, Object{"conversationId": "pe-1", "invocationNum": 0, "initialNumSteps": 8, "lastUserInput": "/compact 接下来继续修单测"}, now.Add(5*time.Second))); msg != plainExplainReminderText {
		t.Fatalf("compact_continue got %q", msg)
	}

	// 5. Merges cleanly after existing PreInvocation routing message (/goal) without breaking single injectStep or leading badge
	merged := sessionMessage(t, Run("PreInvocation", root, Object{"conversationId": "pe-merge", "invocationNum": 0, "initialNumSteps": 1, "lastUserInput": "Keep going until all tests pass. I am going to sleep."}, now))
	if !strings.HasPrefix(merged, "[agy-cmd]") || !strings.HasSuffix(merged, "\n\n"+plainExplainReminderText) {
		t.Fatalf("merged message malformed: %q", merged)
	}

	// 6. No convId real turn fires; AGY_CMD_UI_ONLY=1 suppresses
	if msg := sessionMessage(t, Run("PreInvocation", root, Object{"invocationNum": 0, "initialNumSteps": 1, "lastUserInput": "无会话 ID 提问"}, now)); msg != plainExplainReminderText {
		t.Fatalf("no-convId turn got %q", msg)
	}
	t.Setenv("AGY_CMD_UI_ONLY", "1")
	if got := Run("PreInvocation", root, Object{"conversationId": "pe-ui", "invocationNum": 0, "initialNumSteps": 1, "lastUserInput": "静默模式"}, now); len(got) != 0 {
		t.Fatalf("UI_ONLY must suppress reminder, got %#v", got)
	}
	t.Setenv("AGY_CMD_UI_ONLY", "")

	// 7. Byte-for-byte Go/Node parity on plain turn, merged /goal turn, and bare /compact skip
	if _, err := exec.LookPath("node"); err == nil {
		for _, tc := range []struct {
			name    string
			payload Object
		}{
			{"plain", Object{"conversationId": "par-1", "invocationNum": 0, "initialNumSteps": 1, "lastUserInput": "讲讲这个函数"}},
			{"merged", Object{"conversationId": "par-2", "invocationNum": 0, "initialNumSteps": 1, "lastUserInput": "Keep going until all tests pass. I am going to sleep."}},
			{"compact-skip", Object{"conversationId": "par-3", "invocationNum": 0, "initialNumSteps": 1, "lastUserInput": "/compact"}},
		} {
			goOut := Run("PreInvocation", root, tc.payload, now)
			goMsg := ""
			if len(goOut) > 0 {
				goMsg = sessionMessage(t, goOut)
			}
			nodeDir := filepath.Join(t.TempDir(), "state")
			if err := os.MkdirAll(nodeDir, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(nodeDir, "settings.json"), []byte(`{"version":3,"configuredByUser":true,"onboardingShown":true,"plainExplainReminderEnabled":true}`), 0600); err != nil {
				t.Fatal(err)
			}
			payloadJSON, _ := json.Marshal(tc.payload)
			cmd := exec.Command("node", "--input-type=module", "-e", `
import { runPreInvocation } from "../../hooks/pre-invocation.mjs";
const out = await runPreInvocation(JSON.parse(process.argv[2]), { AGY_CMD_STATE_DIR: process.argv[1] }, 1700000000000);
process.stdout.write(out.injectSteps?.[0]?.systemMessage?.systemMessage || "");
`, nodeDir, string(payloadJSON))
			out, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("%s node parity failed: %v: %s", tc.name, err, out)
			}
			if string(out) != goMsg {
				t.Fatalf("%s Go/Node mismatch:\nGo:   %q\nNode: %q", tc.name, goMsg, string(out))
			}
		}
	}
}
