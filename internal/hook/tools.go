package hook

import (
	"fmt"

	"github.com/zou172866/Antigravity-agy-cmd/internal/evidence"
	"github.com/zou172866/Antigravity-agy-cmd/internal/intent"
	"github.com/zou172866/Antigravity-agy-cmd/internal/policy"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/settings"
	"github.com/zou172866/Antigravity-agy-cmd/internal/store"
	"github.com/zou172866/Antigravity-agy-cmd/internal/transcript"
)

// A failed state write cannot revoke a direct restriction. Grants must go
// through a successful transaction and must never be replayed out of order.
func preserveBan(session store.Session, payload Object, event string) {
	user := p.UserText(p.Str(p.Pick(payload, "lastUserInput", "last_user_input")))
	if user == "" {
		return
	}
	prose := intent.ExtractProseForIntent(user, true)
	if intent.ResolveSubagentPolicyDelta(prose) == "forbid" {
		if err := session.PreserveBan(user); err != nil {
			record("ban_write_unavailable", event)
		}
	}
	if intent.DeclinesModelSwitch(prose) {
		if err := session.PreserveModelLimit(user); err != nil {
			record("model_limit_write_unavailable", event)
		}
	}
}

// Command-only guards need no event replay and never update state. A deny
// or confirmation decision always survives a later persistence failure.
func beforeTool(payload Object, source transcript.Source, dir, id string, now int64) Object {
	session := store.New(dir, id)
	cfg := settings.Read(dir)
	tool := p.ToolOf(payload)
	options := Object{"nowMs": now, "settings": cfg, "transcriptPath": transcript.Path(payload)}
	if transcript.Path(payload) != "" {
		options["transcriptTail"] = source.Inspect("")
	}
	var verdict Object
	evaluate := func(state Object, events []Object, gap bool) Object {
		options["journalGap"] = gap
		verdict = policy.New(payload, events, state, options).BeforeTool()
		if verdict["stateChanged"] == true {
			return p.Obj(verdict["nextState"])
		}
		return nil
	}
	// Only a blind review can inject journal evidence into a delegation.
	// Plan exits and edits always need their own receipt history.
	var err error
	switch {
	case id == "" || tool.Command():
		state, readErr := session.Read()
		if readErr != nil {
			record("guard_state_unavailable", "PreToolUse")
		}
		evaluate(state, nil, false)
	case tool.Delegation() && (tool.Name != "invoke_subagent" || !cfg.FreePlanReviewEnabled && !cfg.StrictDeliveryMode):
		err = session.UpdateState(func(state Object) Object { return evaluate(state, nil, false) })
	default:
		err = session.Transaction(func(tx *store.Tx) error {
			if next := evaluate(tx.State, tx.Events, tx.Gap); next != nil {
				return tx.Commit(next, false)
			}
			return nil
		})
	}
	if err != nil {
		preserveBan(session, payload, "PreToolUse")
		if verdict == nil {
			tx := session.Snapshot()
			options["stateUnavailable"] = tx.StateUnavailable()
			evaluate(tx.State, tx.Events, tx.Gap)
		}
		if verdict["stateChanged"] == true || options["stateUnavailable"] == true {
			record("guard_state_unavailable", "PreToolUse")
		}
	}
	out := Object{"decision": p.First(verdict["decision"], "allow")}
	if reason := p.Str(verdict["reason"]); reason != "" {
		out["reason"] = reason
	}
	if patch := p.Obj(verdict["overwrite"]); len(patch) > 0 {
		out["overwrite"] = patch
	}
	return out
}

func afterTool(payload Object, source transcript.Source, dir, id string, now int64, readStep bool) Object {
	session := store.New(dir, id)
	cfg := settings.Read(dir)
	state, err := session.Read()
	if err != nil {
		record("session_read_unavailable", "PostToolUse")
	}
	opts := Object{"hasTranscriptPath": transcript.Path(payload) != "", "plan": state["freePlan"], "deliveryTestCommand": cfg.DeliveryTestCommand, "turnStubBaselines": state["turnStubBaselines"]}
	if readStep {
		if i, ok := evidence.Step(p.Pick(payload, "stepIdx", "step_idx")).(int); ok {
			opts["transcriptStep"] = source.Tail.Find(i)
		}
	}
	if cfg.GateEnabled() {
		gate := p.Obj(state["deliveryGate"])
		if gate == nil {
			gate = Object{"key": fmt.Sprintf("turn:%d", p.Int(state["userTurnCount"])), "requested": nil}
		}
		opts["deliveryGate"] = gate
	}
	if err := session.Append(evidence.Classify(payload, now, opts)); err != nil {
		record("event_append_unavailable", "PostToolUse")
	}
	return Object{}
}
