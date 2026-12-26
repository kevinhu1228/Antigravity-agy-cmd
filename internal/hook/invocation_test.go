package hook

import (
	"testing"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/store"
)

func TestInvocationSession(t *testing.T) {
	root := isolate(t)
	id := "approval"
	cfg := Object{"invocationNum": 0, "initialNumSteps": 7, "conversationId": id, "lastUserInput": "禁止调用子智能体。请一直修到全部测试通过，中途别停"}
	t.Setenv("AGY_CMD_UI_ONLY", "yes")
	if out := Run("PreInvocation", root, cfg, time.Now()); len(out) != 0 {
		t.Fatal(out)
	}
	session := store.New(fsx.StateDir(), id)
	state, err := session.Read()
	if err != nil || p.Int(state["userTurnCount"]) != 1 || state["sessionForbidsSubagents"] != true || state["lastUserInput"] != nil {
		t.Fatal(state, err)
	}
	t.Setenv("AGY_CMD_UI_ONLY", "")
	cfg["lastUserInput"] = "/compact"
	cfg["initialNumSteps"] = 12
	if out := Run("PreInvocation", root, cfg, time.Now()); len(out) != 0 {
		t.Fatal(out)
	}
	state, err = session.Read()
	if err != nil || state["sessionForbidsSubagents"] != true || state["postCompactCourtesyPending"] != true {
		t.Fatal(state, err)
	}
	cfg["lastUserInput"] = "请一直修到全部测试通过，中途别停"
	cfg["initialNumSteps"] = 1
	if result := Run("PreInvocation", root, cfg, time.Now()); len(p.List(result["injectSteps"])) != 1 {
		t.Fatal(result)
	}
}
