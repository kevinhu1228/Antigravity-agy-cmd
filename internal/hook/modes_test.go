package hook

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/store"
)

// Replay real transcript positions, not a precomputed coordinator flag. A
// wakeup, teardown and later re-entry all share the same on-disk session.
func TestCoordinatorRoundTrip(t *testing.T) {
	for _, mode := range []string{"swarm", "goal"} {
		t.Run(mode, func(t *testing.T) {
			root := isolate(t)
			session := store.New(fsx.StateDir(), mode)
			file := filepath.Join(root, "transcript.jsonl")
			clock := time.UnixMilli(1800000000000)
			step := 0
			add := func(row Object) {
				t.Helper()
				row["step_index"] = step
				step++
				out, err := os.OpenFile(file, os.O_APPEND|os.O_WRONLY|os.O_CREATE, 0600)
				if err != nil {
					t.Fatal(err)
				}
				defer out.Close()
				if err := json.NewEncoder(out).Encode(row); err != nil {
					t.Fatal(err)
				}
			}
			user := func(request string) {
				add(Object{"type": "USER_INPUT", "content": "<USER_REQUEST>\n" + request + "\n</USER_REQUEST>"})
			}
			action := func(op string) {
				add(Object{"type": "PLANNER_RESPONSE", "tool_calls": []Object{{"name": "swarm", "args": Object{"action": op, "name": "one"}}}})
			}
			check := func(event, request string, active bool) Object {
				t.Helper()
				clock = clock.Add(time.Second)
				in := Object{"conversationId": mode, "transcriptPath": file, "initialNumSteps": step, "lastUserInput": request}
				if event == "Stop" {
					in["terminationReason"], in["fullyIdle"] = "NO_TOOL_CALL", true
				} else {
					in["invocationNum"] = 0
				}
				out := Run(event, root, in, clock)
				if event == "Stop" && out["decision"] != "allow" || event != "Stop" && len(out) != 0 {
					t.Fatal(mode, event, out)
				}
				state, err := session.Read()
				if err != nil || state[mode+"Active"] != active || state["lastUserInput"] != nil {
					t.Fatalf("%s %s at %d active=%v want %v, error=%v", mode, event, step, state[mode+"Active"], active, err)
				}
				return state
			}
			start := "/" + mode + " 检查模块"
			user(start)
			if mode == "swarm" {
				action("add")
			}
			first := check("PreInvocation", start, true)
			add(Object{"type": "PLANNER_RESPONSE", "content": "Example:\n~~~\n<!-- GOAL_COMPLETE -->\n~~~"})
			wake := check("PreInvocation", start, true)
			if p.Int(wake["userTurnCount"]) != p.Int(first["userTurnCount"]) {
				t.Fatal("worker wake spent another user turn")
			}
			check("Stop", start, true)
			if mode == "swarm" {
				action("kill")
				add(Object{"type": "GENERIC", "status": "DONE", "content": "Swarm status:\n- one: killed\nNo active workers remaining."})
				check("Stop", start, true) // allow coordinator wrap-up
			} else {
				add(Object{"type": "PLANNER_RESPONSE", "content": "Done.\n<!-- GOAL_COMPLETE -->"})
				check("Stop", start, false)
			}
			user("解释文档")
			check("PreInvocation", "解释文档", false)
			check("Stop", "解释文档", false)
			repeat := "/" + mode + " 下一轮"
			user(repeat)
			if mode == "swarm" {
				action("add")
			}
			check("PreInvocation", repeat, true)
			user("恢复普通会话")
			check("PreInvocation", "恢复普通会话", false)
			check("Stop", "恢复普通会话", false)
		})
	}
}
