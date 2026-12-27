package update

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
)

const (
	workPrefix   = ".agy-cmd-update-"
	journalFile  = "journal.json"
	legacyExpiry = 10 * time.Minute
)

// Schema 2 is shared by the Node CLI, cold-start bootstrap, and panel.
// Paths inside the journal are always relative, with POSIX separators.
type marker struct {
	SchemaVersion int    `json:"schemaVersion"`
	PID           int    `json:"pid"`
	Token         string `json:"token"`
	Source        string `json:"source"`
	StartedAt     int64  `json:"startedAt"`
	Phase         string `json:"phase"`
	Previous      string `json:"previousVersion"`
	Target        string `json:"targetVersion"`
	WorkName      string `json:"workDirName"`
	Journal       string `json:"journalFile"`
}

type journal struct {
	SchemaVersion int      `json:"schemaVersion"`
	Token         string   `json:"token"`
	Source        string   `json:"source"`
	Previous      string   `json:"previousVersion"`
	Target        string   `json:"targetVersion"`
	Fresh         bool     `json:"freshInstall"`
	Ordered       []string `json:"orderedInstall"`
	Existed       []string `json:"preexistingPaths"`
	Obsolete      []string `json:"obsoleteFiles"`
}

func withLock(root string, fn func() error) error {
	if root == "" || filepath.Dir(root) == root {
		return problem("notInstalled")
	}
	wait := 10 * time.Second
	if ms, err := strconv.Atoi(os.Getenv("AGY_CMD_UPDATE_LOCK_WAIT_MS")); err == nil && ms >= 0 {
		wait = time.Duration(min(ms, 60000)) * time.Millisecond
	}
	p := filepath.Join(filepath.Dir(root), "."+filepath.Base(root)+"-update.lock")
	err := fsx.WithLock(p, wait, 2*time.Second, fn)
	if errors.Is(err, fsx.ErrLockTimeout) {
		return problem("busy")
	}
	return err
}

func readMarker(root string) (marker, string, error) {
	var m marker
	info, err := os.Lstat(filepath.Join(root, MarkerName))
	if errors.Is(err, os.ErrNotExist) {
		return m, "clean", nil
	}
	if err != nil {
		return m, "pathConflict", err
	}
	if !info.Mode().IsRegular() {
		return m, "pathConflict", problem("pathConflict")
	}
	raw, err := regularFile(root, MarkerName)
	if err != nil {
		return m, "pathConflict", err
	}
	if decode(raw, &m) != nil {
		if strings.HasPrefix(strings.TrimLeft(string(raw), "\ufeff \t\r\n"), "{") {
			return marker{}, "pathConflict", problem("pathConflict")
		}
		m = marker{}
	}
	switch m.Phase {
	case "recovery":
		return m, "recovery", nil
	case "committed":
		return m, "committed_stale", nil
	}
	if m.PID != 0 {
		if m.PID < 0 || m.PID > 1<<31-1 || fsx.IsAlive(m.PID) {
			return m, "active", nil
		}
		if m.Phase == "replacing" {
			return m, "interrupted", nil
		}
		return m, "stale", nil
	}
	// Only legacy markers with no PID field may expire by age.
	var fields map[string]json.RawMessage
	hasPID := decode(raw, &fields) == nil && fields["pid"] != nil
	if m.SchemaVersion >= 2 || hasPID || time.Since(info.ModTime()) <= legacyExpiry {
		return m, "active", nil
	}
	if m.Phase == "replacing" {
		return m, "interrupted", nil
	}
	return m, "stale", nil
}

// A marker can only reference a real sibling transaction directory.
func sibling(root, name string) string {
	if !strings.HasPrefix(name, workPrefix) || len(name) <= len(workPrefix) || len(name) > 96 ||
		strings.Contains(name, "..") || !filepath.IsAbs(root) {
		return ""
	}
	for _, c := range name {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-' || c == '_' || c == '.') {
			return ""
		}
	}
	p := filepath.Join(filepath.Dir(root), name)
	if samePath(p, root) {
		return ""
	}
	if info, err := os.Lstat(p); err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return ""
	}
	return p
}

func readJournal(root string, m marker) (*transaction, bool) {
	work := sibling(root, m.WorkName)
	if work == "" || m.Journal != "" && m.Journal != journalFile {
		return nil, false
	}
	data, err := regularFile(work, journalFile)
	var j journal
	if err != nil || decode(data, &j) != nil || j.Ordered == nil || j.Obsolete == nil ||
		(m.Token != "" && j.Token != m.Token) {
		return nil, false
	}
	manifest := minimum()
	for _, rel := range slices.Concat(j.Ordered, j.Obsolete, j.Existed) {
		if !safeRel(rel) || manifest.preserve(rel) || strings.EqualFold(strings.SplitN(rel, "/", 2)[0], ".git") {
			return nil, false
		}
	}
	return &transaction{root: root, work: work, record: m, plan: j, move: rename}, true
}

// MarkerStatus is observational and does not acquire, reclaim, or remove locks.
func MarkerStatus(root string) (string, map[string]any) {
	if root == "" {
		return "clean", nil
	}
	root, err := filepath.Abs(root)
	if err != nil {
		return "pathConflict", nil
	}
	m, state, _ := readMarker(root)
	if state == "clean" {
		return state, nil
	}
	hasJournal := false
	if state == "interrupted" || state == "recovery" {
		_, hasJournal = readJournal(root, m)
	}
	return state, map[string]any{"hasJournal": hasJournal, "phase": m.Phase, "workDirName": m.WorkName}
}

func writeMarker(root string, m marker) error {
	data, err := json.Marshal(m)
	if err != nil {
		return err
	}
	return fsx.WriteAtomic(filepath.Join(root, MarkerName), append(data, '\n'))
}

func owned(root string, m marker) bool {
	now, state, err := readMarker(root)
	return err == nil && state != "clean" && now.Token == m.Token && now.WorkName == m.WorkName
}

func clearMarker(root string, m marker) error {
	now, state, err := readMarker(root)
	if err != nil || state == "clean" || now.Token != m.Token || now.WorkName != m.WorkName {
		return err
	}
	return remove(filepath.Join(root, MarkerName))
}

func markRecovery(root string, m marker) {
	if owned(root, m) {
		m.PID, m.StartedAt, m.Phase = os.Getpid(), time.Now().UnixMilli(), "recovery"
		// A failed write leaves "replacing" intact so recovery can be retried.
		_ = writeMarker(root, m)
	}
}

// Windows may keep an executable mapped after it has moved to backup during
// installation or back into next during rollback.
func mappedImage(m marker, work string, err error) bool {
	var op *os.PathError
	return runtime.GOOS == "windows" && m.Phase == "committed" && m.Source == "go" && m.Token != "" &&
		errors.As(err, &op) && (samePath(op.Path, filepath.Join(work, "backup", "prev", nativeRel())) ||
		samePath(op.Path, filepath.Join(work, "next", nativeRel()))) &&
		(Reason(err) == "locked" || Reason(err) == "permission")
}

// The marker is the last thing to go. A partially cleaned work directory
// may have lost its journal, but a different journal must never be consumed.
func finishMarked(root string, m marker) (deferred bool, err error) {
	if !owned(root, m) {
		return false, problem("busy")
	}
	work := sibling(root, m.WorkName)
	if work != "" {
		if m.Source == "go" && m.Token != "" {
			raw, err := regularFile(work, journalFile)
			var id struct{ Token string }
			if err != nil && !errors.Is(err, os.ErrNotExist) {
				return false, err
			}
			if err == nil && (decode(raw, &id) != nil || id.Token != m.Token) {
				return false, problem("pathConflict")
			}
		}
		if err := os.RemoveAll(work); err != nil {
			return mappedImage(m, work, err), err
		}
	}
	return false, clearMarker(root, m)
}

// A completed rollback is terminal. On Windows publish that fact before
// cleanup can consume the journal while leaving the running image mapped.
func (tx *transaction) finishRollback() error {
	m := tx.record
	if !owned(tx.root, m) {
		return problem("busy")
	}
	if runtime.GOOS == "windows" && m.Source == "go" && m.Token != "" && slices.Contains(tx.plan.Ordered, nativeRel()) {
		m.Phase, m.Target = "committed", tx.plan.Previous
		if err := writeMarker(tx.root, m); err != nil {
			markRecovery(tx.root, tx.record)
			return err
		}
		if deferred, err := finishMarked(tx.root, m); !deferred {
			return err
		}
		return nil
	}
	if err := clearMarker(tx.root, m); err != nil {
		markRecovery(tx.root, m)
		return err
	}
	return tx.cleanup()
}

// Recover leaves a committed, still-mapped image owned by its marker. The
// deployed plugin can run normally. A new write waits for a later retry.
func Recover(root string) (status string, err error) {
	status, err = recoverForWrite(root)
	if status == "committed_stale" {
		return status, nil
	}
	return status, err
}

func recoverForWrite(root string) (status string, err error) {
	if root == "" {
		return "clean", nil
	}
	abs, err := filepath.Abs(root)
	if err != nil {
		return "", err
	}
	if err = checkDirectory(abs); err != nil {
		return "", err
	}
	if !exists(filepath.Join(abs, MarkerName)) {
		return "clean", nil
	}
	if err = guardTarget(abs); err != nil {
		return "", err
	}
	err = withLock(abs, func() error {
		status, err = recoverLocked(abs)
		return err
	})
	return status, err
}

func recoverLocked(root string) (string, error) {
	m, state, err := readMarker(root)
	if err != nil {
		return "", err
	}
	switch state {
	case "clean":
		return state, nil
	case "active":
		return "", problem("busy")
	}
	var recoveryWork string
	if state == "interrupted" || state == "recovery" {
		recoveryWork = sibling(root, m.WorkName)
	}
	if err := guardIdentity(root, recoveryWork); err != nil {
		return "", err
	}
	if state == "stale" || state == "committed_stale" {
		deferred, err := finishMarked(root, m)
		if deferred {
			return state, &fileFailure{"locked", Diagnostics{Step: "cleanup", Path: nativeRel(), Code: osCode(err)}, err}
		}
		if err != nil {
			return "", err
		}
		if state == "committed_stale" {
			return "cleaned_committed", nil
		}
		return "cleaned_stale", nil
	}
	tx, ok := readJournal(root, m)
	if !ok {
		markRecovery(root, m)
		return "", problem("recovery")
	}
	if err := tx.rollback(); err != nil {
		markRecovery(root, m)
		return "", err
	}
	if err := tx.finishRollback(); err != nil {
		return "", failed(err, "rollback", MarkerName, false)
	}
	return "recovered", nil
}

func (tx *transaction) rollback() error {
	for _, rel := range slices.Backward(tx.plan.Obsolete) {
		saved := filepath.Join(tx.work, "backup", "obsolete", rel)
		live := filepath.Join(tx.root, rel)
		if err := checkParents(tx.work, "backup/obsolete/"+rel); err != nil {
			return failed(err, "rollback", rel, false)
		}
		if exists(saved) && !exists(live) {
			if err := checkParents(tx.root, rel); err != nil {
				return failed(err, "rollback", rel, false)
			}
			if err := tx.transfer(saved, live); err != nil {
				return failed(err, "rollback", rel, false)
			}
		}
	}
	for _, rel := range slices.Backward(tx.plan.Ordered) {
		if err := tx.undo(rel); err != nil {
			return failed(err, "rollback", rel, false)
		}
	}
	if !tx.plan.Fresh && tx.plan.Previous != "" && installedVersion(tx.root) != tx.plan.Previous {
		return failed(problem("recovery"), "rollback", "plugin.json", false)
	}
	return nil
}

func (tx *transaction) undo(rel string) error {
	if err := checkParents(tx.root, rel); err != nil {
		return err
	}
	for _, dir := range []string{"next", "backup/prev"} {
		if err := checkParents(tx.work, dir+"/"+rel); err != nil {
			return err
		}
	}
	live := filepath.Join(tx.root, rel)
	stage := filepath.Join(tx.work, "next", rel)
	prev := filepath.Join(tx.work, "backup", "prev", rel)
	hasLive, hasStage, hasPrev := exists(live), exists(stage), exists(prev)
	tail := tx.isTail(rel)
	if slices.Contains(tx.plan.Existed, rel) && !hasPrev {
		// A legacy rollback may already have consumed prev, or left the
		// recovered bootstrap in next. Never retire that file on a retry.
		if hasLive {
			return nil
		}
		if tail && hasStage {
			return tx.transfer(stage, live)
		}
		return problem("recovery")
	}
	if tail && !hasStage && hasPrev {
		// Bootstrap must stay addressable. Retain its backup through all retries.
		return copyAtomic(prev, live)
	}
	if !hasStage && hasLive {
		if err := tx.transfer(live, stage); err != nil {
			return err
		}
		hasLive = false
	}
	if hasPrev && !hasLive {
		return tx.transfer(prev, live)
	}
	return nil
}
