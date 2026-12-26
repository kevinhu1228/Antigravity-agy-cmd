package store

import (
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

// A deny can outlive a timed-out writer. Never queue a grant or store the
// original request. Unique names let the lock owner retire only observed bans.
func (s Session) PreserveBan(user string) error        { return s.preserve(user, ".ban") }
func (s Session) PreserveModelLimit(user string) error { return s.preserve(user, ".model") }

func (s Session) preserve(user, suffix string) error {
	if s.base == "" || user == "" {
		return nil
	}
	name := protocol.Digest(user, 24) + "-" + fsx.Token() + suffix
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
		model := strings.HasSuffix(name, ".model")
		if !model && !strings.HasSuffix(name, ".ban") {
			continue
		}
		bans = append(bans, name)
		if !slices.Contains(seen, any(name)) {
			if model {
				LockModel(state)
			} else {
				state["sessionForbidsSubagents"] = true
			}
			state["guardInputHash"], _, _ = strings.Cut(name, "-")
		}
	}
	return entries, bans, err
}
