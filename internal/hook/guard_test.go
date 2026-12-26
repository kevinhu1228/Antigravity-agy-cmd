package hook

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
	"github.com/zou172866/Antigravity-agy-cmd/internal/store"
)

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
