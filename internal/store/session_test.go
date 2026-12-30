package store

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

func TestCleanTempsLeavesReclaimFiles(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{"a.lock.reclaim.lock", "a.lock.reclaim.12.token.tmp", "ordinary.tmp"} {
		if err := os.WriteFile(filepath.Join(root, name), nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	if n := cleanTemps(root, time.Now().Add(2*ttl)); n != 1 {
		t.Fatal(n)
	}
	if _, err := os.Stat(filepath.Join(root, "ordinary.tmp")); !os.IsNotExist(err) {
		t.Fatal(err)
	}
}

func sample(kind string) Object {
	switch kind {
	case "fail":
		return Object{"kind": "cmd", "cmd": "npm test", "isVerify": true, "failed": true, "terminal": true, "ts": 1}
	case "pass":
		return Object{"kind": "cmd", "cmd": "npm test", "isVerify": true, "failed": false, "terminal": true, "ts": 1}
	case "edit":
		return Object{"kind": "edit", "files": []string{"app.ts"}, "ts": 1}
	}
	return Object{"kind": "cmd", "cmd": "git status", "isReadOnlyCmd": true, "terminal": true, "ts": 1}
}

func TestWindowKeepsObligations(t *testing.T) {
	for _, n := range []int{119, 120, 179, 180, 600} {
		s := New(t.TempDir(), "conv")
		batch := []Object{sample("fail")}
		for i := 0; i < n; i++ {
			batch = append(batch, sample("read"))
		}
		if err := s.Append(batch); err != nil {
			t.Fatal(err)
		}
		check := func(tx *Tx) error {
			if len(tx.Events) > 121 || len(tx.Events) == 0 || tx.Events[0]["failed"] != true {
				t.Errorf("lost failure at %d, retained %d", n, len(tx.Events))
			}
			return tx.Commit(tx.State, false)
		}
		if err := s.Transaction(check); err != nil {
			t.Fatal(err)
		}
		if err := s.Transaction(check); err != nil {
			t.Fatal(err)
		}
	}
}

func TestBanAcknowledgementCoversOnlyObservedMarkers(t *testing.T) {
	s := New(t.TempDir(), "abc")
	if err := s.PreserveBan("do not delegate", ""); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(s.path(".pending"))
	if err != nil || len(entries) != 1 {
		t.Fatal(err, entries)
	}
	err = s.Transaction(func(tx *Tx) error {
		if tx.State["sessionForbidsSubagents"] != true {
			t.Fatal("missing restriction")
		}
		tx.State["sessionForbidsSubagents"] = false
		return tx.Commit(tx.State, false)
	})
	if err != nil {
		t.Fatal(err)
	}
	// Simulate a Windows handle preventing cleanup after the release commit.
	if err := os.WriteFile(filepath.Join(s.path(".pending"), entries[0].Name()), nil, 0600); err != nil {
		t.Fatal(err)
	}
	if got := s.Snapshot(); got.State["sessionForbidsSubagents"] == true {
		t.Fatal("old marker revived a released ban")
	}
	err = s.UpdateState(func(d Object) Object {
		if d["sessionForbidsSubagents"] == true {
			t.Fatal("fast path replayed old marker")
		}
		if err := s.PreserveBan("do not delegate", ""); err != nil {
			t.Fatal(err)
		}
		return d
	})
	if err != nil {
		t.Fatal(err)
	}
	if got := s.Snapshot(); got.State["sessionForbidsSubagents"] != true || len(got.bans) != 1 {
		t.Fatal("writer lost concurrent restriction")
	}
}

func TestOversizeJournalStillReadsSpilledFailures(t *testing.T) {
	s := New(t.TempDir(), "full")
	raw := bytes.Repeat([]byte{' '}, maxJournalBytes+1)
	if err := fsx.WriteAtomic(s.path(".events.jsonl"), raw); err != nil {
		t.Fatal(err)
	}
	late := sample("fail")
	late["eventId"] = "latest"
	rows, err := encodeEvents([]Object{late})
	if err != nil {
		t.Fatal(err)
	}
	if err = fsx.WriteAtomic(filepath.Join(s.path(".pending"), "latest.jsonl"), rows); err != nil {
		t.Fatal(err)
	}
	tx := s.Snapshot()
	if !tx.Gap || len(tx.Events) != 1 || tx.Events[0]["failed"] != true || tx.Events[0]["lateReceipt"] != true {
		t.Fatal("oversized main file hid newest spill", tx.Gap, tx.Events)
	}
}

func TestGCStampFormat(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "sessions")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	now := time.UnixMilli(1798293669475)
	GC(root, "", now)
	if b, err := os.ReadFile(filepath.Join(dir, ".last-gc")); err != nil || string(b) != "1798293669475" {
		t.Fatalf("expected v2.18.4 millisecond stamp, got %q, %v", b, err)
	}
}

func TestGCRetainsRealObligationsAndReleasesCompletedWork(t *testing.T) {
	root := t.TempDir()
	passed := Object{"decision": "allow", "verificationStatus": "passed", "ts": 200}
	settled := Object{"key": "turn:1", "wroteSource": true, "scopes": Object{"app": Object{"declared": "npm test", "editStep": 7}}}
	type check struct {
		id     string
		state  Object
		events []Object
		keep   bool
	}
	cases := []check{
		{"chat", Object{"deliveryGate": Object{"key": "turn:1", "wroteSource": false, "scopes": Object{}}}, nil, false},
		{"waiting", Object{"deliveryGate": settled}, nil, true},
		{"verified", Object{"deliveryGate": settled, "lastStopOutcome": passed}, []Object{sample("pass")}, false},
		{"after", Object{"deliveryGate": settled, "lastStopOutcome": passed}, []Object{{"kind": "edit", "ts": 210}}, true},
		{"failed", Object{"lastStopOutcome": Object{"verificationStatus": "failed", "ts": 200}}, nil, true},
		{"unsettled", Object{"lastStopOutcome": passed}, []Object{{"kind": "cmd", "lateReceipt": true, "isVerify": true, "failed": true, "ts": 150}}, true},
		{"review", Object{"strictReview": Object{"reviewRequested": true, "reviewCompleted": false}}, nil, true},
		{"done", Object{"strictReview": Object{"reviewRequested": true, "reviewCompleted": true}, "lastStopOutcome": passed}, nil, false},
		{"ban", Object{"lastStopOutcome": passed, "sessionForbidsSubagents": true}, nil, true},
	}
	for _, tc := range cases {
		s := New(root, tc.id)
		if err := s.Transaction(func(tx *Tx) error { return tx.Commit(tc.state, false) }); err != nil {
			t.Fatal(err)
		}
		if err := s.Append(tc.events); err != nil {
			t.Fatal(err)
		}
	}
	GC(root, "different", time.Now().Add(9*24*time.Hour))
	for _, tc := range cases {
		if _, err := os.Stat(New(root, tc.id).path(".state.json")); (err == nil) != tc.keep {
			t.Errorf("%s preserved=%v expected %v", tc.id, err == nil, tc.keep)
		}
	}
}

func TestLegacyStateAndCommitOrdering(t *testing.T) {
	s := New(t.TempDir(), "x")
	old := []byte(`{"lastUserInput":"private","rev":5,"strictReview":{"originalRequest":"private"},"extraKey":true}`)
	if err := fsx.WriteAtomic(s.path(".state.json"), old); err != nil {
		t.Fatal(err)
	}
	if err := fsx.WriteAtomic(s.path(".events.jsonl"), []byte("{\"kind\":\"edit\"}\n")); err != nil {
		t.Fatal(err)
	}
	expected := protocol.Digest("private", 24)
	got, err := s.Read()
	if err != nil || got["lastUserInputHash"] != expected || protocol.At(got, "strictReview", "requestHash") != expected {
		t.Fatal(got, err)
	}
	if b, _ := os.ReadFile(s.path(".state.json")); !bytes.Equal(b, old) {
		t.Fatal("read rewrote file")
	}
	fail := errors.New("ENOSPC")
	err = s.Transaction(func(tx *Tx) error {
		tx.write = func(path string, b []byte) error {
			if strings.HasSuffix(path, ".state.json") {
				return fail
			}
			return fsx.WriteAtomic(path, b)
		}
		return tx.Commit(tx.State, true)
	})
	if !errors.Is(err, fail) {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(s.path(".state.json")); !bytes.Equal(b, old) {
		t.Fatal("replaced previous state")
	}
	if err = s.Transaction(func(tx *Tx) error {
		if len(tx.Events) != 1 || tx.Events[0]["kind"] != "edit" {
			t.Fatal("lost edit before commit")
		}
		tx.State["deliveryGate"] = Object{"pending": true}
		tx.remove = func(string) error { return errors.New("simulated interrupt after state replacement") }
		return tx.Commit(tx.State, true)
	}); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(s.path(".state.json")); bytes.Contains(b, []byte("private")) {
		t.Fatal("leaked old plaintext")
	}
	if err = s.Append([]Object{sample("edit")}); err != nil {
		t.Fatal(err)
	}
	if err = s.Transaction(func(tx *Tx) error {
		if len(tx.Events) != 1 || tx.State["extraKey"] != true || protocol.Int(tx.State["rev"]) != 6 {
			t.Fatal(tx.Events, tx.State)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestLateReceiptsAreDurableAndIdempotent(t *testing.T) {
	t.Setenv("AGY_CMD_SESSION_LOCK_WAIT_MS", "0")
	s := New(t.TempDir(), "a")
	if err := s.Append([]Object{sample("pass")}); err != nil {
		t.Fatal(err)
	}
	if err := s.Transaction(func(tx *Tx) error {
		return s.Append([]Object{sample("fail")})
	}); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 4; i++ {
		err := s.Transaction(func(tx *Tx) error {
			if i == 0 && (len(tx.Events) != 2 || tx.Events[1]["failed"] != true) {
				t.Errorf("lost failure: %+v", tx.Events)
			}
			if i > 0 && len(tx.Events) != 0 {
				t.Errorf("replayed: %+v", tx.Events)
			}
			if i < 2 {
				tx.remove = func(string) error { return errors.New("busy") }
			}
			return tx.Commit(tx.State, i == 0)
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	if list, _ := os.ReadDir(s.path(".pending")); len(list) != 0 {
		t.Fatal(list)
	}
}

func TestTornJournalIsNotSilentlyCleared(t *testing.T) {
	s := New(t.TempDir(), "broken")
	path := s.path(".events.jsonl")
	raw := []byte("{\"kind\":\"cmd\",\"failed\":true}\n{\"kin")
	if err := fsx.WriteAtomic(path, raw); err != nil {
		t.Fatal(err)
	}
	if err := s.Transaction(func(tx *Tx) error {
		if !tx.Gap || len(tx.Events) != 1 {
			t.Error("missing failure or gap")
		}
		if tx.Commit(tx.State, true) == nil {
			t.Error("acknowledged unparsed event")
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(path); !bytes.Equal(b, raw) {
		t.Fatal("changed torn log")
	}
	if e := s.Append([]Object{sample("fail")}); e != nil {
		t.Fatal(e)
	}
	tx := s.Snapshot()
	if !tx.Gap || len(tx.Events) != 2 {
		t.Fatalf("torn tail obscured new evidence: %+v", tx.Events)
	}
}

func TestOversizePreservesLatestFailure(t *testing.T) {
	s := New(t.TempDir(), "long")
	raw := strings.Repeat("{\"kind\":\"edit\"}\n", 8200) + "{\"kind\":\"cmd\",\"failed\":true,\"isVerify\":true}\n"
	if e := fsx.WriteAtomic(s.path(".events.jsonl"), []byte(raw)); e != nil {
		t.Fatal(e)
	}
	if e := s.Transaction(func(tx *Tx) error {
		if !tx.Gap || len(tx.Events) == 0 || tx.Events[len(tx.Events)-1]["failed"] != true {
			t.Error("missing last failure")
		}
		tx.State["journalGap"] = true
		return tx.Commit(tx.State, true)
	}); e != nil {
		t.Fatal(e)
	}
	list, _ := filepath.Glob(s.path(".events.jsonl.quarantine.*"))
	if len(list) != 1 {
		t.Fatal("no preserved journal", list)
	}
	if b, _ := os.ReadFile(list[0]); string(b) != raw {
		t.Error("damaged raw evidence")
	}
	if e := s.Append([]Object{sample("edit")}); e != nil {
		t.Fatal(e)
	}
	if tx := s.Snapshot(); len(tx.Events) != 1 || tx.State["journalGap"] != true {
		t.Fatal("failed to rotate")
	}
}

func TestConcurrentAppendsIsolated(t *testing.T) {
	dir := t.TempDir()
	s := New(dir, "a")
	t.Setenv("AGY_CMD_SESSION_LOCK_WAIT_MS", "5")
	var wg sync.WaitGroup
	for i := 0; i < 32; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			ev := sample("fail")
			ev["toolCallId"] = fmt.Sprint(i)
			if err := s.Append([]Object{ev}); err != nil {
				t.Error(err)
			}
		}(i)
	}
	wg.Wait()
	if err := s.Transaction(func(tx *Tx) error {
		if len(tx.Events) != 32 {
			t.Fatal(len(tx.Events))
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if len(New(dir, "b").Snapshot().Events) > 0 {
		t.Fatal("leak")
	}
}

func TestGCProtectsOutstandingWork(t *testing.T) {
	root := t.TempDir()
	for _, id := range []string{"active", "settled", "unverified"} {
		s := New(root, id)
		d := Object{}
		if id == "unverified" {
			d["deliveryGate"] = Object{"status": "failed"}
		}
		if err := s.Transaction(func(tx *Tx) error { return tx.Commit(d, false) }); err != nil {
			t.Fatal(err)
		}
	}
	GC(root, "active", time.Now().Add(10*24*time.Hour))
	for _, id := range []string{"active", "settled", "unverified"} {
		_, err := os.Stat(filepath.Join(root, "sessions", id+".state.json"))
		if (err == nil) != (id != "settled") {
			t.Error(id, err)
		}
	}
}
