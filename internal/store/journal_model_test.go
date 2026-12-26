package store

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

// Replay the cuts in docs/go-runtime/models/Journal.tla on real files.
// Per receipt, exactly one of the journal and the committed carry must
// account for it. File count alone cannot detect a duplicate plus a loss.
func TestJournalCommitInterleavings(t *testing.T) {
	t.Setenv("AGY_CMD_SESSION_LOCK_WAIT_MS", "0")
	for _, reset := range []bool{false, true} {
		for _, cut := range []string{"before save", "after save", "after replace", "partial cleanup", "complete"} {
			for _, arrive := range []string{"before read", "after read", "after save", "after transaction"} {
				t.Run(fmt.Sprintf("reset=%t/%s/%s", reset, cut, arrive), func(t *testing.T) {
					replayCommit(t, reset, cut, arrive)
				})
			}
		}
	}
}

func replayCommit(t *testing.T, reset bool, cut, arrive string) {
	t.Helper()
	s := New(t.TempDir(), "primary")
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	publish := func(name string) {
		ev := sample("fail")
		ev["label"] = name
		must(s.Append([]Object{ev}))
	}
	publish("main")
	must(s.Transaction(func(*Tx) error {
		publish("spill1")
		publish("spill2")
		if arrive == "before read" {
			publish("late")
		}
		return nil
	}))
	fault := errors.New("injected I/O failure")
	err := s.Transaction(func(tx *Tx) error {
		if arrive == "after read" {
			publish("late")
		}
		if reset {
			var saved []string
			for _, ev := range tx.Events {
				saved = append(saved, protocol.Str(ev["label"]))
			}
			tx.State["carry"] = saved
		}
		tx.write = func(name string, b []byte) error {
			if strings.HasSuffix(name, ".state.json") {
				if cut == "before save" {
					return fault
				}
				must(fsx.WriteAtomic(name, b))
				if arrive == "after save" {
					publish("late")
				}
				return nil
			}
			if cut == "after save" {
				return fault
			}
			return fsx.WriteAtomic(name, b)
		}
		removed := 0
		tx.remove = func(name string) error {
			if cut == "after save" {
				return fault
			}
			if filepath.Dir(name) == s.path(".pending") {
				removed++
				if cut == "after replace" || cut == "partial cleanup" && removed > 1 {
					return fault
				}
			}
			return os.Remove(name)
		}
		return tx.Commit(tx.State, reset)
	})
	if cut == "before save" {
		if !errors.Is(err, fault) {
			t.Fatalf("missing fault: %v", err)
		}
	} else {
		must(err)
	}
	if arrive == "after transaction" || arrive == "after save" && cut == "before save" {
		publish("late")
	}
	check := func(tx *Tx) {
		t.Helper()
		counts := map[string]int{}
		for _, v := range protocol.List(tx.State["carry"]) {
			counts[protocol.Str(v)]++
		}
		saved := len(counts)
		want := 0
		if reset && cut != "before save" {
			want = 3
			if arrive == "before read" {
				want++
			}
		}
		if saved != want || tx.Gap {
			t.Fatalf("saved %d, want %d, gap %t", saved, want, tx.Gap)
		}
		for _, ev := range tx.Events {
			if ev["failed"] != true {
				t.Fatalf("lost failure %v", ev)
			}
			counts[protocol.Str(ev["label"])]++
		}
		for _, label := range []string{"main", "spill1", "spill2", "late"} {
			if counts[label] != 1 || len(counts) != 4 {
				t.Fatalf("receipt mismatch: %v", counts)
			}
		}
	}
	check(s.Snapshot())
	for range 2 {
		must(s.Transaction(func(tx *Tx) error { check(tx); return tx.Commit(tx.State, false) }))
	}
	check(s.Snapshot())
	if left, e := os.ReadDir(s.path(".pending")); e != nil || len(left) != 0 {
		t.Fatalf("residue: %v %v", left, e)
	}
}
