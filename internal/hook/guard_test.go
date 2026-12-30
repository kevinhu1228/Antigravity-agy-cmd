package hook

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
	"github.com/zou172866/Antigravity-agy-cmd/internal/store"
)

func TestExplicitSubagents(t *testing.T) {
	root := isolate(t)
	if err := os.MkdirAll(fsx.StateDir(), 0700); err != nil {
		t.Fatal(err)
	}
	set := func(data string) {
		if err := os.WriteFile(filepath.Join(fsx.StateDir(), "settings.json"), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	set(`{"requireExplicitSubagents":true,"lightExecutorMode":"auto"}`)
	now := time.Now()
	turn := func(msg string, step int) {
		Run("PreInvocation", root, Object{"conversationId": "main", "invocationNum": 0, "initialNumSteps": step, "lastUserInput": msg}, now)
	}
	check := func(msg string, worker bool, decision string) {
		t.Helper()
		tool := Object{"name": "invoke_subagent", "args": Object{"TypeName": "self", "Model": "Gemini Hydrogen (High)"}}
		r := Run("PreToolUse", root, Object{"conversationId": "main", "isSubagent": worker, "lastUserInput": msg, "toolCall": tool}, now)
		if r["decision"] != decision {
			t.Fatalf("msg=%q worker=%t want %s got %v", msg, worker, decision, r)
		}
	}
	const request = "请调用子智能体修复"
	turn(request, 1)
	check(request, true, "deny")
	check("", false, "allow")
	check(request, false, "deny")
	turn(request, 5)
	check("", false, "allow")
	// An ordinary command may see the repeated request before the turn
	// starts. It has not consumed any of the new dispatch budget.
	for _, msg := range []string{"算了，不派了", request} {
		Run("PreToolUse", root, Object{"conversationId": "main", "lastUserInput": msg,
			"toolCall": Object{"name": "run_command", "args": Object{"CommandLine": "git status"}}}, now)
	}
	turn(request, 7)
	check("", false, "allow")
	check("", false, "deny")
	turn("继续", 9)
	check("", false, "deny")
	check("请调用子智能体排查失败原因", false, "allow")
	turn("请调用子智能体排查失败原因", 15)
	check("", false, "deny")
	turn("请派两个子代理", 20)
	check("", false, "allow")
	check("", false, "allow")
	check("", false, "deny")
	set("{}")
	check("", false, "allow")
}

func TestBanOutlivesBusySession(t *testing.T) {
	for _, hook := range []string{"PreToolUse", "PreInvocation", "Stop"} {
		t.Run(hook, func(t *testing.T) {
			root := isolate(t)
			t.Setenv("AGY_CMD_SESSION_LOCK_WAIT_MS", "0")
			now := time.Now()
			const id = "blocked"
			tool := Object{"name": "send_message", "args": Object{"Recipient": "w"}}
			payload := Object{"conversationId": id, "invocationNum": 0, "initialNumSteps": 1, "lastUserInput": "/boost 修复"}
			Run("PreInvocation", root, payload, now)
			delete(payload, "lastUserInput")
			check := func(session, user, decision string) {
				t.Helper()
				r := Run("PreToolUse", root, Object{"conversationId": session, "toolCall": tool, "lastUserInput": user}, now)
				if r["decision"] != decision {
					t.Fatalf("session=%s input=%q want %s got %v", session, user, decision, r)
				}
			}
			base := filepath.Join(fsx.StateDir(), "sessions", id)
			err := fsx.WithLock(base+".lock", 0, time.Second, func() error {
				for range 2 {
					body := Object{"conversationId": id, "toolCall": tool, "lastUserInput": "禁止调用子智能体", "invocationNum": 0, "initialNumSteps": 3, "terminationReason": "NO_TOOL_CALL"}
					r := Run(hook, root, body, now)
					if hook == "PreToolUse" && r["decision"] != "deny" {
						t.Fatal(r)
					}
				}
				check(id, "", "deny")
				return nil
			})
			if err != nil {
				t.Fatal(err)
			}
			check("other", "", "allow")
			check(id, "", "deny")
			if got := store.New(fsx.StateDir(), id).Snapshot(); got.State["sessionForbidsSubagents"] != true || got.Gap {
				t.Fatal("restriction or ledger lost")
			}
			check(id, "允许调用子智能体", "allow")
			check(id, "", "allow")
			Run("PreInvocation", root, Object{"conversationId": id, "invocationNum": 0, "initialNumSteps": 5, "lastUserInput": "继续"}, now)
			check(id, "", "allow")
			if entries, _ := os.ReadDir(base + ".pending"); len(entries) > 0 {
				t.Errorf("stale barriers after acknowledgement: %v", entries)
			}
		})
	}
}

func TestRestrictionsBeforeOtherTools(t *testing.T) {
	root := isolate(t)
	dir := fsx.StateDir()
	if err := fsx.WriteAtomic(filepath.Join(dir, "settings.json"), []byte(`{"requireExplicitSubagents":true,"lightExecutorMode":"auto"}`)); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	const request = "请派一个子代理复核接口"
	for _, name := range []string{"run_command", "run_checks", "edit_file", "exit_plan_mode"} {
		t.Run(name, func(t *testing.T) {
			turn := Object{"conversationId": name, "invocationNum": 0, "initialNumSteps": 1, "lastUserInput": request}
			Run("PreInvocation", root, turn, now)
			call := func(tool, msg string, args Object) string {
				body := Object{"conversationId": name, "lastUserInput": msg, "toolCall": Object{"name": tool, "args": args}}
				return Run("PreToolUse", root, body, now)["decision"].(string)
			}
			args := Object{"CommandLine": "git status", "commands": []string{"git status"}}
			worker := Object{"TypeName": "self", "Model": "inherit"}
			call(name, "算了，不派了。", args)
			if call("invoke_subagent", "", worker) != "deny" {
				t.Error("old dispatch revived")
			}
			turn["initialNumSteps"] = 5
			Run("PreInvocation", root, turn, now)
			call(name, request, args)
			if call("invoke_subagent", "", worker) != "allow" {
				t.Error("same input lost its grant")
			}
			call(name, "禁止使用轻模型", args)
			if call("invoke_subagent", "请用 Flash 子代理检查", Object{"TypeName": "self", "Model": "flash"}) != "deny" {
				t.Error("lost the model constraint")
			}
			call(name, "禁止调用子智能体", args)
			if call("invoke_subagent", "请派一个子代理复核文档", worker) != "deny" {
				t.Error("lost a session ban")
			}
		})
	}
}

func withBusySession(t *testing.T, id string, run func()) {
	t.Helper()
	lock := filepath.Join(fsx.StateDir(), "sessions", id+".lock")
	if err := fsx.WithLock(lock, 0, time.Second, func() error {
		run()
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestWithdrawnTestWaiverWhileBusy(t *testing.T) {
	root := isolate(t)
	t.Setenv("AGY_CMD_SESSION_LOCK_WAIT_MS", "0")
	now := time.Now()
	const grant = "允许删除旧测试"
	for _, hook := range []string{"Stop", "PreInvocation", "PreToolUse"} {
		begin := func(n int) {
			Run("PreInvocation", root, Object{"conversationId": hook, "lastUserInput": grant, "initialNumSteps": n, "invocationNum": 0}, now)
		}
		check := func(want string) {
			t.Helper()
			tool := Object{"name": "run_command", "args": Object{"CommandLine": "rm example.test.mjs"}}
			if got := Run("PreToolUse", root, Object{"conversationId": hook, "toolCall": tool}, now); got["decision"] != want {
				t.Errorf("%s: want %s, got %v", hook, want, got)
			}
		}
		begin(1)
		check("allow")
		withBusySession(t, hook, func() {
			tool := Object{"name": "run_command", "args": Object{"CommandLine": "git status"}}
			Run(hook, root, Object{"conversationId": hook, "toolCall": tool, "initialNumSteps": 3, "invocationNum": 0, "lastUserInput": "别删除旧测试了"}, now)
			check("force_ask")
		})
		check("force_ask")
		begin(5)
		check("allow")
	}
}

func TestExplicitDispatchWhileBusy(t *testing.T) {
	root := isolate(t)
	t.Setenv("AGY_CMD_SESSION_LOCK_WAIT_MS", "0")
	dir := fsx.StateDir()
	if err := fsx.WriteAtomic(filepath.Join(dir, "settings.json"), []byte(`{"requireExplicitSubagents":true}`)); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	const request = "请派一个子代理复核接口"
	begin := func(id string, step int) {
		Run("PreInvocation", root, Object{"conversationId": id, "invocationNum": 0, "initialNumSteps": step, "lastUserInput": request}, now)
	}
	check := func(id, input, want string) {
		t.Helper()
		tool := Object{"conversationId": id, "lastUserInput": input, "toolCall": Object{"name": "invoke_subagent", "args": Object{"TypeName": "self"}}}
		if got := Run("PreToolUse", root, tool, now); got["decision"] != want {
			t.Errorf("%s: want %s got %v", id, want, got)
		}
	}
	busy := func(id string, run func()) {
		begin(id, 1)
		withBusySession(t, id, run)
	}
	busy("dispatch", func() { check("dispatch", "", "deny") })
	check("dispatch", "", "allow")
	check("dispatch", "", "deny")

	for _, hook := range []string{"PreToolUse", "PreInvocation", "Stop"} {
		for _, step := range []string{"direct", "1", "4"} {
			id := hook + step
			body := Object{"conversationId": id, "invocationNum": 0, "initialNumSteps": 4, "terminationReason": "NO_TOOL_CALL",
				"toolCall": Object{"name": "run_command", "args": Object{"CommandLine": "git status"}}}
			if step == "direct" {
				body["lastUserInput"] = "算了，不派了"
			} else {
				path := filepath.Join(t.TempDir(), "steps.jsonl")
				if err := os.WriteFile(path, []byte(`{"step_index":`+step+`,"type":"USER_INPUT","content":"<USER_REQUEST>算了，不派了</USER_REQUEST>"}`+"\n"), 0600); err != nil {
					t.Fatal(err)
				}
				body["transcriptPath"] = path
			}
			busy(id, func() { Run(hook, root, body, now) })
			if step == "1" {
				check(id, "", "allow")
				continue
			}
			check(id, "", "deny")
			if step == "4" {
				// A delayed invocation with an older transcript cannot revive
				// the withdrawn request, even after the marker was consumed.
				path := body["transcriptPath"].(string)
				if err := os.WriteFile(path, []byte(`{"step_index":2,"type":"USER_INPUT","content":"<USER_REQUEST>请派一个子代理排查失败</USER_REQUEST>"}`+"\n"), 0600); err != nil {
					t.Fatal(err)
				}
				Run("PreInvocation", root, Object{"conversationId": id, "transcriptPath": path, "invocationNum": 0, "initialNumSteps": 2}, now)
				check(id, "", "deny")
			}
			check(id, request, "allow")
			begin(id, 5)
			check(id, "", "deny")
			begin(id, 7)
			check(id, "", "allow")
		}
	}
}

func TestRetryChangesWhileBusy(t *testing.T) {
	root := isolate(t)
	t.Setenv("AGY_CMD_SESSION_LOCK_WAIT_MS", "0")
	now := time.Now()
	for _, tc := range []struct {
		name, term, input string
		want              int
	}{
		{"stop", "USER_CANCELED", "", 0},
		{"veto", "NO_TOOL_CALL", "这轮别重试", 0},
		{"limit", "NO_TOOL_CALL", "最多重试一次", 1},
		{"question", "NO_TOOL_CALL", "为什么要重试？", 2},
	} {
		Run("PreInvocation", root, Object{"conversationId": tc.name, "lastUserInput": "修复接口，一直重试", "invocationNum": 0, "initialNumSteps": 1}, now)
		withBusySession(t, tc.name, func() {
			Run("Stop", root, Object{"conversationId": tc.name, "terminationReason": tc.term, "lastUserInput": tc.input, "fullyIdle": true}, now)
		})
		for i := range 2 {
			tool := Object{"name": "run_command", "args": Object{"CommandLine": "node --test"}}
			Run("PostToolUse", root, Object{"conversationId": tc.name, "stepIdx": 4 + i, "toolCall": tool, "toolResponse": "Command exited with code 1.\nFAIL fixture"}, now)
			r := Run("Stop", root, Object{"conversationId": tc.name, "terminationReason": "NO_TOOL_CALL", "fullyIdle": true}, now)
			if (r["decision"] == "continue") != (i < tc.want) {
				t.Errorf("%s failure #%d: %v", tc.name, i+1, r)
			}
		}
	}
}
