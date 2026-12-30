package hook

import (
	"strings"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/policy"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/settings"
	"github.com/zou172866/Antigravity-agy-cmd/internal/store"
	"github.com/zou172866/Antigravity-agy-cmd/internal/transcript"
)

func inspect(payload Object, source transcript.Source, dir, idleID string) Object {
	if transcript.Path(payload) == "" {
		return nil
	}
	tail := source.Inspect(idleID)
	if p.OneOf(p.Str(p.At(tail, "adapter", "readStatus")), "malformed", "unreadable", "truncated_empty") {
		store.Diagnostic(dir, payload, "transcript_parse_unknown")
	}
	return tail
}

// No continuation is emitted before the ledger and debit share a commit.
// The settings counter is observational and never controls the retry budget.
func stop(payload Object, source transcript.Source, dir, id string, clock time.Time) Object {
	now := clock.UnixMilli()
	term := strings.ToUpper(p.Str(p.Pick(payload, "terminationReason", "termination_reason")))
	idleID := ""
	if strings.TrimPrefix(term, "EXECUTOR_TERMINATION_REASON_") == "TERMINAL_CUSTOM_HOOK" {
		idleID = id
	}
	opts := Object{"nowMs": now, "settings": settings.Read(dir), "transcriptTail": inspect(payload, source, dir, idleID)}
	session := store.New(dir, id)
	var verdict Object
	err := session.Transaction(func(tx *store.Tx) error {
		if idleID != "" {
			opts["idleStopEvidence"] = session.Idle(now)
		}
		opts["journalGap"] = tx.Gap
		verdict = policy.New(payload, tx.Events, tx.State, opts).Stop()
		if idleID != "" && verdict["reasonCode"] == "term_terminal_custom_hook" && verdict["stateChanged"] != true {
			return nil
		}
		tx.CompactResolved(p.Obj(verdict["nextState"]))
		if e := session.SetIdle(nil); e != nil || verdict["stateChanged"] == true || tx.NeedsMaintenance() {
			return tx.Commit(p.Obj(verdict["nextState"]), false)
		}
		return nil
	})
	if err != nil {
		preserveBan(session, payload, opts, "Stop")
		record("stop_state_unavailable", "Stop")
		return neutral("Stop")
	}
	if verdict["decision"] != "continue" {
		return neutral("Stop")
	}
	if verdict["reasonCode"] == "auto_continue" {
		if err := settings.RecordRetry(dir, id, p.ISO(clock)); err != nil {
			record("retry_stats_unavailable", "Stop")
		}
	}
	return Object{"decision": "continue", "reason": verdict["reason"]}
}
