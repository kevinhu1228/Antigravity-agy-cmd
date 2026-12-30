package hook

import (
	"os"
	"strings"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
	"github.com/zou172866/Antigravity-agy-cmd/internal/policy"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/settings"
	"github.com/zou172866/Antigravity-agy-cmd/internal/store"
	"github.com/zou172866/Antigravity-agy-cmd/internal/transcript"
)

const plainExplainReminderText = "宝宝我可能听不懂（思考、排查、写码与验证保持完整专业深度，仅最终回复用通俗大白话讲清）。"

func shouldAppendPlainExplain(payload, decision Object, s settings.Settings, uiOnly bool, prevTurns int) bool {
	if !s.PlainExplainReminderEnabled || uiOnly || decision == nil {
		return false
	}
	n := p.Pick(payload, "invocationNum", "invocation_num")
	if p.Int(n, -1) != 0 && n != "0" {
		return false
	}
	if p.Str(decision["reasonCode"]) == "compact_reset" {
		return false
	}
	base := prevTurns
	if decision["shouldResetEvents"] == true {
		base = 0
	}
	next := p.Obj(decision["nextState"])
	return p.Int(next["userTurnCount"], 0) > base && p.Str(next["lastUserInputHash"]) != ""
}

func injection(decision, payload Object, s settings.Settings, uiOnly bool, prevTurns int) Object {
	step := p.Obj(decision["injectStep"])
	if shouldAppendPlainExplain(payload, decision, s, uiOnly, prevTurns) {
		if step != nil {
			if existing := p.Str(p.At(step, "systemMessage", "systemMessage")); existing != "" {
				return Object{"injectSteps": []Object{{"systemMessage": Object{"systemMessage": existing + "\n\n" + plainExplainReminderText}}}}
			}
		}
		return Object{"injectSteps": []Object{{"systemMessage": Object{"systemMessage": plainExplainReminderText}}}}
	}
	if step != nil {
		return Object{"injectSteps": []Object{step}}
	}
	return Object{}
}

func beforeInvocation(payload Object, source transcript.Source, dir, id, root string, clock time.Time) Object {
	if source.Status == "unknown" && source.Identity.Source != "fork_window_gap" {
		store.Diagnostic(dir, payload, "worker_identity_unknown")
	}
	n := p.Pick(payload, "invocationNum", "invocation_num")
	idleID := ""
	if p.Int(n, -1) == 0 || n == "0" {
		idleID = id
	}
	tail := inspect(payload, source, dir, idleID)
	if tail["tailRolledOverWithoutUserInput"] == true && !p.OneOf(p.Str(p.At(tail, "adapter", "readStatus")), "malformed", "unreadable", "truncated_empty") {
		store.Diagnostic(dir, payload, "transcript_rolled_over_unknown")
	}
	s := settings.Read(dir)
	uiOnly := p.OneOf(strings.ToLower(strings.TrimSpace(os.Getenv("AGY_CMD_UI_ONLY"))), "1", "true", "yes")
	opts := Object{
		"nowMs": clock.UnixMilli(), "settings": s, "transcriptTail": tail, "uiOnly": uiOnly,
	}
	if p.OneOf(p.Surface(payload), "ide", "cli") {
		opts["retryCLI"] = fsx.RouterCommand(root) + " --auto-retry 5"
	}
	if id == "" {
		return injection(policy.New(payload, nil, nil, opts).BeforeInvocation(), payload, s, uiOnly, 0)
	}
	session := store.New(dir, id)
	var decision Object
	var prevTurns int
	err := session.Transaction(func(tx *store.Tx) error {
		prevTurns = p.Int(tx.State["userTurnCount"], 0)
		opts["journalGap"] = tx.Gap
		decision = policy.New(payload, tx.Events, tx.State, opts).BeforeInvocation()
		next := p.Obj(decision["nextState"])
		reset := decision["shouldResetEvents"] == true
		if reset && tx.Gap {
			next["journalGap"] = true
		}
		pending := decision["reasonCode"] == "host_idle_wakeup" && len(p.List(tail["pendingIdleIds"])) > 0 && p.Str(tail["idlePlannerBoundary"]) != ""
		if pending {
			// Don't advance the revision during a pure wakeup. A real turn or
			// status change will invalidate this short-lived receipt.
			return session.SetIdle(Object{"boundary": tail["idlePlannerBoundary"], "rev": tx.State["rev"], "observedAt": clock.UnixMilli()})
		}
		if !reset {
			tx.CompactResolved(next)
		}
		if e := session.SetIdle(nil); e != nil || decision["stateChanged"] == true || reset || tx.NeedsMaintenance() {
			return tx.Commit(next, reset)
		}
		return nil
	})
	if err != nil {
		preserveBan(session, payload, opts, "PreInvocation")
		record("invocation_state_unavailable", "PreInvocation")
		return Object{}
	}
	store.GC(dir, id, clock)
	return injection(decision, payload, s, uiOnly, prevTurns)
}
