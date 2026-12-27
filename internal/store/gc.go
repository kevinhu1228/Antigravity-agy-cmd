package store

import (
	"bytes"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

const (
	ttl          = 7 * 24 * time.Hour
	sessionLimit = 200
)

type candidate struct {
	key    string
	latest time.Time
}

// GC groups files before considering age so an older snapshot cannot disappear
// under a recently appended event log. It never waits on a busy conversation.
func GC(root, active string, now time.Time) int {
	if root == "" {
		return 0
	}
	dir := filepath.Join(root, "sessions")
	stamp := filepath.Join(dir, ".last-gc")
	if info, e := os.Stat(stamp); e == nil && now.Sub(info.ModTime()) < 24*time.Hour {
		return 0
	}
	removed := cleanTemps(root, now) + cleanTemps(dir, now)
	trimLog(filepath.Join(root, "hook-bootstrap.log"))
	pruneWorkers(root, now.UnixMilli())
	entries, e := os.ReadDir(dir)
	if e != nil {
		return removed
	}
	grouped := map[string]time.Time{}
	for _, entry := range entries {
		if !entry.Type().IsRegular() {
			continue
		}
		for _, suffix := range []string{".events.jsonl", ".state.json", ".idle-receipt"} {
			key, ok := strings.CutSuffix(entry.Name(), suffix)
			if !ok || key == "" || key != protocol.Key(key) {
				continue
			}
			if st, e := entry.Info(); e == nil && st.ModTime().After(grouped[key]) {
				grouped[key] = st.ModTime()
			}
		}
	}
	var queue []candidate
	for key, stamp := range grouped {
		if key != protocol.Key(active) {
			queue = append(queue, candidate{key, stamp})
		}
	}
	slices.SortFunc(queue, func(a, b candidate) int { return a.latest.Compare(b.latest) })
	count := len(grouped)
	for _, c := range queue {
		if now.Sub(c.latest) < ttl && count <= sessionLimit {
			break
		}
		s := New(root, c.key)
		_ = fsx.WithLock(s.path(".lock"), 0, 5*time.Second, func() error {
			for _, suffix := range []string{".events.jsonl", ".state.json", ".idle-receipt"} {
				if st, e := os.Stat(s.path(suffix)); e == nil && st.ModTime().After(c.latest) {
					return nil
				}
			}
			tx := s.Snapshot()
			if tx.Gap || tx.NeedsMaintenance() || outstanding(tx) {
				return nil
			}
			for _, suffix := range []string{".idle-receipt", ".events.jsonl", ".state.json"} {
				if os.Remove(s.path(suffix)) == nil {
					removed++
				}
			}
			_ = os.Remove(s.path(".pending")) // only removes an empty directory
			count--
			return nil
		})
	}
	_ = fsx.WriteAtomic(stamp, []byte(strconv.FormatInt(now.UnixMilli(), 10)))
	return removed
}
func outstanding(tx *Tx) bool {
	d := tx.State
	if d["journalGap"] == true || d["sessionForbidsSubagents"] == true || len(protocol.List(protocol.At(d, "verificationCarry", "failures"))) > 0 {
		return true
	}
	outcome := protocol.Obj(d["lastStopOutcome"])
	if outcome["verificationStatus"] == "failed" {
		return true
	}
	verifiedAt, _ := protocol.Number(outcome["ts"])
	proven := outcome["decision"] == "allow" && outcome["verificationStatus"] == "passed" && verifiedAt > 0
	for _, key := range []string{"strictReview", "freePlan"} {
		row := protocol.Obj(d[key])
		if row != nil && (!proven || row["reviewRequested"] == true && row["reviewCompleted"] != true) {
			return true
		}
	}
	gate := protocol.Obj(d["deliveryGate"])
	if !proven && gate != nil && (gate["wroteSource"] != false || len(protocol.Obj(gate["scopes"])) > 0 || len(protocol.List(gate["unattributedWrites"])) > 0) {
		return true
	}
	for _, ev := range tx.Events {
		if ev["pending"] == true || ev["evidenceUnknown"] == true {
			return true
		}
		if ev["failed"] == true && ev["isVerify"] == true || ev["kind"] == "edit" && gate != nil {
			stamp, ok := protocol.Number(ev["ts"])
			if !proven || !ok || stamp >= verifiedAt || ev["lateReceipt"] == true {
				return true
			}
		}
	}
	return false
}

func cleanTemps(root string, now time.Time) int {
	entries, _ := os.ReadDir(root)
	n := 0
	for _, e := range entries {
		name := e.Name()
		if strings.HasSuffix(name, ".reclaim.lock") || strings.Contains(name, ".reclaim.") && strings.HasSuffix(name, ".tmp") {
			continue
		}
		lock := strings.HasSuffix(name, ".lock")
		if !e.Type().IsRegular() || (!lock && !strings.HasSuffix(name, ".tmp")) {
			continue
		}
		st, err := e.Info()
		if err != nil || now.Sub(st.ModTime()) < time.Hour {
			continue
		}
		path := filepath.Join(root, name)
		if lock {
			if fsx.Reclaim(path, ttl, time.Hour) {
				n++
			}
			continue
		}
		if os.Remove(path) == nil {
			n++
		}
	}
	return n
}
func trimLog(path string) {
	st, err := os.Lstat(path)
	if err != nil || !st.Mode().IsRegular() || st.Size() <= 64<<10 {
		return
	}
	f, err := os.Open(path)
	if err != nil {
		return
	}
	b := make([]byte, 32<<10)
	_, err = f.ReadAt(b, st.Size()-int64(len(b)))
	f.Close()
	if err != nil {
		return
	}
	if pos := bytes.IndexByte(b, '\n'); pos >= 0 {
		b = b[pos+1:]
	}
	_ = fsx.WriteAtomic(path, b)
}
