// Package store owns per-session files. All mutations of a snapshot and its
// event window are serialized by the original session lock.
package store

import (
	"encoding/json"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

type Object = protocol.Object

type Session struct{ base string }

func New(dir, id string) Session {
	key := protocol.Key(id)
	if key == "" || dir == "" {
		return Session{}
	}
	return Session{filepath.Join(dir, "sessions", key)}
}
func (s Session) path(suffix string) string { return s.base + suffix }

func Default() Object {
	d := Object{"version": 1, "lastDanglingAskRetryAskCount": -1, "turnAuditFloorStep": -1}
	// Retain the v1 wire defaults. Missing step and turn references differ from 0.
	for _, k := range strings.Fields("lastInitialNumSteps lastTurnInitialSteps lastTurnSignals lastPaidBoostTurn freePlan strictReview deliveryGate swarmLastActivityStep swarmClearedAtStep goalLastStartStep goalClearedAtStep turnRetryOverride turnBaseExecutionNum lastStopOutcome") {
		d[k] = nil
	}
	for _, k := range strings.Fields("rev userTurnCount debugTurnStreak lastBoostDetectedTurn lastBoostDetectedEventTs lastBoostAlertTurn lastBoostAlertEventTs lastBoostPassTs lastGoalAlertTurn lastTeamworkAlertTurn lastCompactAlertTurn lastPrePlanReviewTurn lastLightExecTurn lastContextTokens lastTurnStartTs turnAutoRetries stubNudgeCount turnAuditFloorTs") {
		d[k] = 0
	}
	for _, k := range strings.Fields("boostDetected boostAlerted lightExecOffNoticed sessionForbidsSubagents lastOrchestratorDetected swarmActive goalActive manualResumePending turnUnattendedGoal turnAllowTestWeakening turnAllowStubPlaceholder zeroEditNudged postCompactCourtesyPending") {
		d[k] = false
	}
	for _, k := range strings.Fields("lastUserInputHash lastPlanBlockAlertKey lastPlanBoostKey lastPlanBoostNoticeHash lastPlanBoostPromptKey lastPrePlanReviewedPromptKey lastLightExecKey lastActiveModel lastSettingsModel lastSettingsOverrideTailKey swarmLastActivityKey swarmClearedAfterKey goalLastStartKey goalClearedAfterKey lastTurnUserInputKey lastDanglingAskRetryStepKey lastDanglingAskRetryUserKey lastContinueEventSig testAuditNoticedSig todoAuditNoticedSig") {
		d[k] = ""
	}
	d["turnStubBaselines"], d["sessionUnbaselinedTests"], d["resolvedSteps"] = Object{}, Object{}, Object{}
	d["lightExecWorkerIds"], d["preToolInjectedCallIds"] = []any{}, []any{}
	return d
}

func stripPlaintext(d Object) {
	migrate := func(o Object, plain, hash string) {
		if s := protocol.Str(o[plain]); s != "" && protocol.Str(o[hash]) == "" {
			o[hash] = protocol.Digest(s, 24)
		}
		delete(o, plain)
	}
	migrate(d, "lastUserInput", "lastUserInputHash")
	for _, key := range []string{"strictReview", "freePlan"} {
		if o := protocol.Obj(d[key]); o != nil {
			copy := maps.Clone(o)
			migrate(copy, "originalRequest", "requestHash")
			d[key] = copy
		}
	}
}
func (s Session) Read() (Object, error) {
	d := Default()
	if s.base == "" {
		return d, nil
	}
	for i := 0; i < 4; i++ {
		data, err := fsx.ReadFileRetry(s.path(".state.json"))
		if os.IsNotExist(err) {
			return d, nil
		}
		if i < 3 && (err == nil && len(data) == 0) {
			time.Sleep(time.Duration(i+1) * 8 * time.Millisecond)
			continue
		}
		if err != nil {
			return d, err
		}
		parsed := protocol.Parse(data)
		if parsed == nil {
			return d, errors.New("invalid session snapshot")
		}
		maps.Copy(d, parsed)
		stripPlaintext(d)
		d["manualResumePending"] = d["manualResumePending"] == true
		rev := protocol.Int(d["rev"])
		if n, e := strconv.Atoi(protocol.Str(d["rev"])); e == nil {
			rev = n
		}
		d["rev"] = max(0, rev)
		return d, nil
	}
	return d, errors.New("session unavailable")
}

func waitTime(key string, fallback time.Duration) time.Duration {
	ms, e := strconv.ParseInt(os.Getenv(key), 10, 32)
	if e == nil && ms >= 0 {
		return time.Duration(ms) * time.Millisecond
	}
	return fallback
}

func (s Session) locked(fn func() error) error {
	if s.base == "" {
		return errors.New("missing session key")
	}
	return fsx.WithLock(s.path(".lock"), waitTime("AGY_CMD_SESSION_LOCK_WAIT_MS", time.Second), 5*time.Second, fn)
}

// UpdateState is for operations that never decide on, acknowledge or compact
// receipts. Use the same lock and revision as Transaction. A nil result skips
// the write. Only a full transaction may advance or retire a checkpoint.
func (s Session) UpdateState(fn func(Object) Object) error {
	return s.locked(func() error {
		state, err := s.Read()
		if err != nil {
			return err
		}
		_, bans, err := s.pending(state)
		if err != nil {
			return err
		}
		rev, checkpoint := protocol.Int(state["rev"]), state["journalCheckpoint"]
		next := fn(state)
		if next == nil && len(bans) > 0 {
			next = state
		}
		if next == nil {
			return nil
		}
		snapshot := maps.Clone(next)
		if checkpoint != nil {
			snapshot["journalCheckpoint"] = checkpoint
		} else {
			delete(snapshot, "journalCheckpoint")
		}
		return s.writeSnapshot(snapshot, rev, bans, fsx.WriteAtomic)
	})
}

func (s Session) writeSnapshot(snapshot Object, rev int, bans []string, write func(string, []byte) error) error {
	// A failed unlink must not reinstate a ban after an explicit release.
	if len(bans) > 0 {
		snapshot["banCheckpoint"] = bans
	} else {
		delete(snapshot, "banCheckpoint")
	}
	stripPlaintext(snapshot)
	snapshot["rev"] = rev + 1
	b, err := json.Marshal(snapshot)
	if err != nil {
		return err
	}
	if err := write(s.path(".state.json"), append(b, '\n')); err != nil {
		return err
	}
	for _, name := range bans {
		_ = os.Remove(filepath.Join(s.path(".pending"), name))
	}
	return nil
}

func (s Session) Transaction(fn func(*Tx) error) error {
	return s.locked(func() error {
		tx := s.Snapshot()
		if tx.readErr != nil {
			return tx.readErr
		}
		tx.locked = true
		defer func() { tx.locked = false }()
		return fn(tx)
	})
}

func (s Session) SetIdle(receipt Object) error {
	if s.base == "" {
		return errors.New("missing session key")
	}
	path := s.path(".idle-receipt")
	if receipt == nil {
		if e := os.Remove(path); !os.IsNotExist(e) {
			return e
		}
		return nil
	}
	data, e := json.Marshal(receipt)
	if e != nil {
		return e
	}
	return fsx.WriteAtomic(path, data)
}
func (s Session) Idle(now int64) Object {
	if s.base == "" {
		return nil
	}
	path := s.path(".idle-receipt")
	if st, e := os.Lstat(path); e != nil || !st.Mode().IsRegular() || st.Size() > 8192 {
		return nil
	}
	data, _ := os.ReadFile(path)
	d := protocol.Parse(data)
	if stamp, ok := protocol.Number(d["observedAt"]); ok && now >= stamp && now-stamp <= 30000 {
		return d
	}
	return nil
}
