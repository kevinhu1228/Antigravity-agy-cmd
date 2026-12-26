package store

import (
	"bytes"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

const (
	recentWindow      = 120
	maxJournalBytes   = 8 << 20
	maxPendingBytes   = 2 << 20
	maxJournalRecords = 8192
)

// Tx is read-only except inside Transaction. The watermark is an exact unique
// record ID, never a time, step number, byte count or hash of repeated text.
type Tx struct {
	Session
	State     Object
	Events    []Object
	Gap       bool
	locked    bool
	readErr   error
	watermark string
	spillIDs  []string
	pending   []string
	bans      []string
	main      []Object
	roll      bool
	write     func(string, []byte) error
	remove    func(string) error
}

func encodeEvents(events []Object) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	for _, event := range events {
		if err := enc.Encode(event); err != nil {
			return nil, err
		}
	}
	return buf.Bytes(), nil
}

// Append normally takes just one append and does not parse previous events.
// Failure to get the lock must never silently lose a tool receipt.
func (s Session) Append(events []Object) error {
	if len(events) == 0 || s.base == "" {
		return nil
	}
	id := fsx.Token()
	batch := make([]Object, len(events))
	for i, event := range events {
		if event == nil {
			return errors.New("missing event")
		}
		batch[i] = maps.Clone(event)
		key := id
		if i > 0 {
			key = fsx.Token()
		}
		batch[i]["eventId"] = key
	}
	data, err := encodeEvents(batch)
	if err != nil {
		return err
	}
	wait := waitTime("AGY_CMD_SESSION_LOCK_WAIT_MS", 200*time.Millisecond)
	err = fsx.WithLock(s.path(".lock"), wait, 5*time.Second, func() error {
		f, e := fsx.OpenRetry(s.path(".events.jsonl"), os.O_CREATE|os.O_RDWR|os.O_APPEND, 0600)
		if e != nil {
			return e
		}
		// A previous process may have died in the middle of a JSON line.
		// Delimit that fragment so it cannot swallow this new receipt.
		info, statErr := f.Stat()
		if statErr != nil {
			f.Close()
			return statErr
		}
		if info.Size() != 0 {
			var last [1]byte
			if _, e = f.ReadAt(last[:], info.Size()-1); e != nil {
				f.Close()
				return e
			}
			if last[0] != '\n' {
				data = append([]byte{'\n'}, data...)
			}
		}
		_, e = f.Write(data)
		if e2 := f.Close(); e == nil {
			e = e2
		}
		return e
	})
	if err == nil {
		return nil
	}
	// A short main write may already contain some complete rows. Both copies
	// have the same IDs and the next reader will de-duplicate them.
	if e := fsx.WriteAtomic(filepath.Join(s.path(".pending"), id+".jsonl"), data); e != nil {
		return errors.Join(err, e)
	}
	return nil
}

func (tx *Tx) readRows(path string, remaining *int64) []Object {
	f, err := fsx.OpenRetry(path, os.O_RDONLY, 0)
	if err != nil {
		if !os.IsNotExist(err) {
			tx.Gap = true
		}
		return nil
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() {
		tx.Gap = true
		return nil
	}
	n := min(*remaining, st.Size())
	b := make([]byte, n)
	if _, err = f.ReadAt(b, st.Size()-n); err != nil {
		tx.Gap = true
		return nil
	}
	*remaining -= n
	if n < st.Size() {
		tx.Gap = true
		_, b, _ = bytes.Cut(b, []byte{'\n'})
	}
	// Keep the most recent evidence on overload and preserve the entire
	// original in quarantine on explicit reset. Do not infer success.
	if extra := bytes.Count(b, []byte{'\n'}) - maxJournalRecords; extra > 0 {
		tx.Gap = true
		for ; extra > 0; extra-- {
			_, b, _ = bytes.Cut(b, []byte{'\n'})
		}
	}
	var rows []Object
	for line := range bytes.SplitSeq(b, []byte{'\n'}) {
		if len(bytes.TrimSpace(line)) == 0 {
			continue
		}
		ev := protocol.Parse(line)
		if ev == nil {
			tx.Gap = true
			continue
		}
		if len(rows) >= maxJournalRecords {
			tx.Gap = true
			break
		}
		rows = append(rows, ev)
	}
	return rows
}

// Read-only successes may leave the recent activity window. A failed check,
// mutation, audit finding or unknown/pending receipt never expires that way.
func forgettable(e Object) bool {
	return e["kind"] == "cmd" && e["isReadOnlyCmd"] == true && e["terminal"] == true && e["failed"] != true && e["pending"] != true && e["isVerify"] != true && e["isMutatingShell"] != true && e["isFakeGreen"] != true
}

// Coalesce only after reconciliation. An apparent success in the raw log
// may have been contradicted by the host or by a previously cached receipt.
func (tx *Tx) CompactResolved(state Object) {
	if !tx.locked || tx.Gap || len(tx.main) <= recentWindow || (len(tx.main) <= 180 && !tx.roll) {
		return
	}
	resolved := protocol.Obj(state["resolvedSteps"])
	keep := make([]Object, 0, len(tx.Events))
	for i, ev := range tx.Events {
		if i < len(tx.main)-recentWindow && supersededSuccess(ev, tx.Events[i+1], resolved) {
			tx.roll = true
			continue
		}
		keep = append(keep, ev)
	}
	tx.Events = keep
}

func supersededSuccess(prior, next, cache Object) bool {
	if prior["tool"] != "run_command" || prior["kind"] != "cmd" || prior["terminal"] != true || prior["isVerify"] != true || prior["failed"] != false ||
		prior["backgroundRunning"] == true || prior["pending"] == true || prior["lateReceipt"] == true || prior["evidenceUnknown"] == true || prior["isFakeGreen"] == true ||
		prior["isMutatingShell"] == true || len(prior) != len(next) {
		return false
	}
	ts, ok := protocol.Number(prior["ts"])
	newer, valid := protocol.Number(next["ts"])
	if !ok || !valid || ts > newer {
		return false
	}
	if prior["stepIdx"] != nil || next["stepIdx"] != nil {
		a, b := protocol.Int(prior["stepIdx"], -1), protocol.Int(next["stepIdx"], -1)
		if a < 0 || a >= b {
			return false
		}
		for _, n := range []int{a, b} {
			r := protocol.Obj(cache[strconv.Itoa(n)])
			if r != nil && (r["kind"] != "cmd" || r["terminal"] != true || r["failed"] != false || r["evidenceUnknown"] == true) {
				return false
			}
		}
	}
	for k, v := range prior {
		if k == "ts" || k == "eventId" || k == "stepIdx" {
			continue
		}
		if x, found := next[k]; !found || !reflect.DeepEqual(v, x) {
			return false
		}
	}
	return true
}

func (s Session) Snapshot() *Tx {
	tx := &Tx{Session: s, write: fsx.WriteAtomic, remove: os.Remove}
	tx.State, tx.readErr = s.Read()
	if tx.readErr != nil {
		tx.Gap = true
	}
	if s.base == "" {
		return tx
	}
	remaining := int64(maxJournalBytes)
	main := tx.readRows(s.path(".events.jsonl"), &remaining)
	cp := protocol.Obj(tx.State["journalCheckpoint"])
	if until := protocol.Str(cp["through"]); until != "" {
		for i, ev := range main {
			if ev["eventId"] == until {
				tx.watermark = until
				main = main[i+1:]
				tx.roll = true
				break
			}
		}
	}
	seen := map[string]bool{}
	for i, ev := range main {
		id := protocol.Str(ev["eventId"])
		if id != "" {
			if seen[id] {
				continue
			}
			seen[id] = true
		}
		if i < len(main)-recentWindow && forgettable(ev) {
			if len(main) > 180 || maxJournalBytes-remaining > 64<<10 {
				tx.roll = true
			}
			continue
		}
		tx.main = append(tx.main, ev)
	}
	tx.Events = tx.main
	dir := s.path(".pending")
	files, bans, err := s.pending(tx.State)
	tx.bans = bans
	if err != nil {
		tx.Gap, tx.readErr = true, err
	}
	covered := map[string]bool{}
	for _, id := range protocol.List(cp["pending"]) {
		covered[protocol.Str(id)] = true
	}
	// A full main log must not starve fresh receipts saved by competing
	// processes. Neither budget is an authorization to assume success.
	remaining = maxPendingBytes
	for _, entry := range files {
		if !strings.HasSuffix(entry.Name(), ".jsonl") {
			continue
		}
		if entry.Type()&os.ModeSymlink != 0 || entry.IsDir() {
			tx.Gap = true
			continue
		}
		name := entry.Name()
		tx.pending = append(tx.pending, name)
		if covered[name] {
			tx.spillIDs = append(tx.spillIDs, name)
			continue
		}
		records := tx.readRows(filepath.Join(dir, name), &remaining)
		if len(records) == 0 {
			tx.Gap = true
		}
		for _, ev := range records {
			id := protocol.Str(ev["eventId"])
			if id == "" {
				tx.Gap = true
				continue
			}
			if seen[id] {
				continue
			}
			seen[id] = true
			// Activation after a lock timeout is not proof the command ran later.
			// The evaluator requires comparable steps before crediting a late pass.
			ev["lateReceipt"] = true
			tx.Events = append(tx.Events, ev)
		}
		tx.roll = true
	}
	return tx
}

func (tx *Tx) replaceLog(rows []Object) error {
	if len(rows) == 0 {
		err := tx.remove(tx.path(".events.jsonl"))
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	b, err := encodeEvents(rows)
	if err != nil {
		return err
	}
	return tx.write(tx.path(".events.jsonl"), b)
}

// A missing session is new. An unreadable existing snapshot may hide user
// restrictions even when the rest of its journal is intact.
func (tx *Tx) StateUnavailable() bool { return tx.readErr != nil }

func (tx *Tx) NeedsMaintenance() bool {
	return tx.roll || len(tx.bans) > 0 || len(tx.pending) > 0 || tx.State["journalCheckpoint"] != nil
}

// Commit publishes all obligations, permissions and the discard boundary in a
// single replacement. Cleanup is idempotent. Retain acknowledgements until a
// later snapshot confirms physical removal, even after repeated sharing errors.
func (tx *Tx) Commit(next Object, reset bool) error {
	if !tx.locked || next == nil {
		return errors.New("session commit outside a transaction")
	}
	if tx.Gap && reset && next["journalGap"] != true {
		return errors.New("cannot discard an incomplete journal")
	}
	snapshot := maps.Clone(next)
	through, ids := tx.watermark, tx.spillIDs
	if reset {
		if len(tx.main) > 0 {
			last := tx.main[len(tx.main)-1]
			if !tx.Gap && protocol.Str(last["eventId"]) == "" {
				// One-time import of a v2 prefix. A crash before state commit only
				// adds an opaque ID, leaving all decisions and obligations replayable.
				last["eventId"] = fsx.Token()
				if err := tx.replaceLog(tx.main); err != nil {
					return err
				}
			}
			through = protocol.Str(last["eventId"])
		}
		ids = tx.pending
	}
	if through != "" || len(ids) > 0 {
		snapshot["journalCheckpoint"] = Object{"through": through, "pending": ids}
	} else {
		delete(snapshot, "journalCheckpoint")
	}
	if err := tx.writeSnapshot(snapshot, protocol.Int(tx.State["rev"]), tx.bans, tx.write); err != nil {
		return err
	}
	tx.locked = false
	if tx.Gap {
		if reset {
			// Never overwrite the damaged original or discard a late arrival.
			// Only files observed by this transaction are moved.
			suffix := ".quarantine." + fsx.Token()
			for _, name := range tx.pending {
				p := filepath.Join(tx.path(".pending"), name)
				_ = os.Rename(p, p+suffix)
			}
			p := tx.path(".events.jsonl")
			_ = os.Rename(p, p+suffix)
		}
		return nil
	}
	if reset {
		if through != "" {
			_ = tx.replaceLog(nil)
		}
	} else if tx.roll {
		// A replay between this replacement and the pending-file removals is
		// harmless: pending rows carry the exact same IDs in both locations.
		if tx.replaceLog(tx.Events) != nil {
			return nil
		}
	}
	for _, name := range tx.pending[:min(len(tx.pending), 32)] {
		_ = tx.remove(filepath.Join(tx.path(".pending"), name))
	}
	return nil
}
