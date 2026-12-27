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
