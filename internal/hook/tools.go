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
func preserveBan(session store.Session, payload, options Object, event string) {
	state, readErr := session.Read()
	ctx := policy.New(payload, nil, state, options)
	user := ctx.RestrictionInput()
	if readErr != nil {
		user = p.UserText(p.Str(p.Pick(payload, "lastUserInput", "last_user_input")))
		record("guard_state_unavailable", event)
	}
	directives := intent.DirectiveText(intent.ExtractProseForIntent(user, true))
	if readErr == nil {
		limit := settings.ParseRetryOverride(directives)
		if err := session.PreserveRetry(state, p.Int(limit["max"], -1), event == "Stop" && ctx.UserCanceled()); err != nil {
			record("guard_state_unavailable", event)
		}
	}
	if user == "" {
		return
	}
	var pos string
	if p.UserText(p.Str(p.At(options, "transcriptTail", "latestUserInput"))) == user {
		pos = intent.GuardPosition(p.Str(p.At(options, "transcriptTail", "latestUserInputKey")))
	}
	delta, locked := intent.DelegationRestrictions(directives)
	if delta == "forbid" && session.PreserveBan(user, pos) != nil {
		record("ban_write_unavailable", event)
	}
	if locked && session.PreserveModelLimit(user, pos) != nil {
		record("model_limit_write_unavailable", event)
	}
	if readErr == nil && !locked && delta != "forbid" {
		if err := session.PreserveGrantChange(state, user, pos); err != nil {
			record("guard_state_unavailable", event)
		}
	}
}

// Command guards need no event replay. A denial or confirmation decision
// must survive a later persistence failure.
func beforeTool(payload Object, source transcript.Source, dir, id string, now int64) Object {
	session := store.New(dir, id)
	cfg := settings.Read(dir)
	tool := p.ToolOf(payload)
	path := transcript.Path(payload)
	options := Object{"nowMs": now, "settings": cfg, "transcriptPath": path}
	if path != "" {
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
	evaluateState := func(state Object) Object { return evaluate(state, nil, false) }
	// Only a blind review can inject journal evidence into a delegation.
	// Plan exits and edits always need their own receipt history.
	var err error
	switch {
	case id == "" || tool.Command():
		state, readErr := session.Read()
		if readErr != nil {
			record("guard_state_unavailable", "PreToolUse")
		}
		// A saved waiver may have been withdrawn while another hook held
		// the lock. Check pending restrictions before using that waiver.
		checkPending := id != "" && cfg.IntegrityGuardEnabled && store.HasTestWaiver(state)
		if checkPending || evaluateState(state) != nil && id != "" {
			err = session.UpdateState(evaluateState)
		}
	case tool.Delegation() && (tool.Name != "invoke_subagent" || !cfg.FreePlanReviewEnabled && !cfg.StrictDeliveryMode):
		err = session.UpdateState(evaluateState)
	default:
		err = session.Transaction(func(tx *store.Tx) error {
			if next := evaluate(tx.State, tx.Events, tx.Gap); next != nil {
				return tx.Commit(next, false)
			}
			return nil
		})
	}
	if err != nil {
		preserveBan(session, payload, options, "PreToolUse")
		if verdict == nil {
			tx := session.Snapshot()
			options["stateUnavailable"] = tx.StateUnavailable()
			evaluate(tx.State, tx.Events, tx.Gap)
		}
		if verdict["stateChanged"] == true || options["stateUnavailable"] == true {
			record("guard_state_unavailable", "PreToolUse")
		}
		if cfg.RequireExplicitSubagents && verdict["decision"] == "allow" && policy.CountedDispatch(tool) {
			return Object{"decision": "deny", "reason": "[agy-cmd 派工保护] 暂时无法记录本轮派工次数，本次未派出。请稍后重试或在主会话继续。"}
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
