package store

import (
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

// A deny can outlive a timed-out writer. Never queue a grant or store the
// original request. Unique names let the lock owner retire only observed bans.
func (s Session) PreserveBan(user, pos string) error        { return s.preserve(user, pos, ".ban") }
func (s Session) PreserveModelLimit(user, pos string) error { return s.preserve(user, pos, ".model") }

func turnMarker(state Object, kind string) string {
	return "." + strconv.Itoa(protocol.Int(state["userTurnCount"])) + kind
}

func HasTestWaiver(state Object) bool {
	return state["turnAllowTestWeakening"] == true || protocol.At(state, "freePlan", "allowTestWeakening") == true ||
		protocol.At(state, "deliveryGate", "allowTestWeakening") == true
}

// Only invalidate an existing single-turn grant. A concurrent writer may
// start a new turn before this marker is consumed.
func (s Session) PreserveGrantChange(state Object, user, pos string) error {
	if !HasTestWaiver(state) && protocol.At(state, "lastTurnSignals", "explicitDelegation") == nil ||
		protocol.Digest(user, 24) == protocol.Str(state["lastUserInputHash"]) {
		return nil
	}
	return s.preserve(user, pos, turnMarker(state, ".guard"))
}

// An early ceiling must not enable retries. Actual eligibility, including
// smart mode's edit evidence, is known only when Stop evaluates the budget.
func RestrictRetry(state Object, n int) bool {
	prior := protocol.Obj(state["turnRetryOverride"])
	if n < 0 || prior["mode"] == "off" {
		return false
	}
	if n == 0 {
		state["turnRetryOverride"] = Object{"mode": "off", "max": 0}
		delete(state, "turnRetryLimit")
		return true
	}
	current := protocol.Int(state["turnRetryLimit"])
	if current > 0 && n >= current || prior["mode"] == "count" && n >= protocol.Int(prior["max"]) {
		return false
	}
	state["turnRetryLimit"] = n
	return true
}

// Use the same checkpoint and cleanup as other restrictions, without storing user text.
func (s Session) PreserveRetry(state Object, n int, canceled bool) error {
	if s.base == "" || !canceled && !RestrictRetry(state, n) {
		return nil
	}
	value := strconv.Itoa(n)
	if canceled {
		value = "cancel"
	}
	name := value + "-" + fsx.Token() + turnMarker(state, ".retry")
	return fsx.WriteAtomic(filepath.Join(s.path(".pending"), name), nil)
}

func (s Session) preserve(user, pos, suffix string) error {
	if s.base == "" || user == "" {
		return nil
	}
	name := protocol.Digest(user, 24) + "-"
	if pos != "" {
		name += strings.Replace(pos, ":", "_", 1) + "-"
	}
	name += fsx.Token() + suffix
	return fsx.WriteAtomic(filepath.Join(s.path(".pending"), name), nil)
}

// A turn's model constraint can arrive independently of its delegation ban.
func LockModel(state Object) bool {
	signals := protocol.Obj(state["lastTurnSignals"])
	if signals["declinesModelSwitch"] == true && signals["requestsLightSelf"] != true {
		return false
	}
	next := Object{}
	maps.Copy(next, signals)
	next["declinesModelSwitch"], next["requestsLightSelf"] = true, false
	state["lastTurnSignals"] = next
	return true
}

// Inspect the existing spill directory once. Even a delegation that does not
// read the event journal must honor an earlier, as yet unmerged restriction.
func (s Session) pending(state Object) ([]os.DirEntry, []string, error) {
	entries, err := os.ReadDir(s.path(".pending"))
	if os.IsNotExist(err) {
		return nil, nil, nil
	}
	var bans []string
	seen := protocol.List(state["banCheckpoint"])
	for _, entry := range entries {
		name := entry.Name()
		kind := filepath.Ext(name)
		if !protocol.OneOf(kind, ".model", ".ban", ".guard", ".retry") {
			continue
		}
		bans = append(bans, name)
		if slices.Contains(seen, any(name)) {
			continue
		}
		if (kind == ".guard" || kind == ".retry") && !strings.HasSuffix(name, turnMarker(state, kind)) {
			continue
		}
		value, rest, _ := strings.Cut(name, "-")
		switch kind {
		case ".model":
			LockModel(state)
		case ".ban":
			state["sessionForbidsSubagents"] = true
		case ".retry":
			if value == "cancel" {
				state["turnCanceled"] = true
			} else if n, err := strconv.Atoi(value); err == nil {
				RestrictRetry(state, n)
			}
			continue
		}
		// Old and direct-only markers contain no position. Keep the
		// newest ordered digest regardless of directory traversal order.
		if stamp, _, ok := strings.Cut(rest, "-"); ok {
			key := strings.Replace(stamp, "_", ":", 1)
			if key < protocol.Str(state["guardInputKey"]) {
				continue
			}
			state["guardInputKey"] = key
		}
		state["guardInputHash"] = value
	}
	return entries, bans, err
}
