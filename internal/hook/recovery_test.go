package hook

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/store"
)

func TestReviewCannotClaimSuccessWithIncompleteReceipts(t *testing.T) {
	for _, tc := range []struct {
		name                string
		torn, prior, failed bool
		want                string
	}{
		{"pass", false, false, false, "Latest verification command passed"},
		{"partial transcript", false, false, false, "INCOMPLETE"},
		{"partial transcript with failure", false, false, true, "UNRESOLVED_FAILS"},
		{"torn", true, false, false, "INCOMPLETE"},
		{"quarantined", false, true, false, "INCOMPLETE"},
		{"torn with failure", true, false, true, "UNRESOLVED_FAILS"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := isolate(t)
			dir := fsx.StateDir()
			session := store.New(dir, "review")
			err := session.Transaction(func(tx *store.Tx) error {
				return tx.Commit(Object{"freePlan": Object{"reviewRequested": true}, "journalGap": tc.prior}, false)
			})
			if err != nil {
				t.Fatal(err)
			}
			if err := fsx.WriteAtomic(filepath.Join(dir, "settings.json"), []byte(`{"freePlanReviewEnabled":true}`)); err != nil {
				t.Fatal(err)
			}
			if tc.torn {
				if err := os.WriteFile(filepath.Join(dir, "sessions", "review.events.jsonl"), []byte(`{"ts":`), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if err := session.Append([]Object{{"ts": 10, "kind": "cmd", "terminal": true, "cmd": "go test ./...", "failed": tc.failed, "isVerify": true}}); err != nil {
				t.Fatal(err)
			}
			payload := Object{"conversationId": "review", "lastUserInput": "请修复", "toolCall": Object{"name": "invoke_subagent", "args": Object{"TypeName": "research", "Prompt": "review"}}}
			partial := strings.HasPrefix(tc.name, "partial transcript")
			if partial {
				path := filepath.Join(dir, "transcript.jsonl")
				data := `{"type":"USER_INPUT","content":"请修复","step_index":1}
{"type":"GENERIC","content":`
				if err := os.WriteFile(path, []byte(data), 0600); err != nil {
					t.Fatal(err)
				}
				payload["transcriptPath"] = path
			}
			result := Run("PreToolUse", root, payload, time.UnixMilli(50))
			prompt := p.Str(p.At(result, "overwrite", "Prompt"))
			if !strings.Contains(prompt, tc.want) || (tc.torn || tc.prior || partial) && (strings.Contains(prompt, " passed") || !strings.Contains(prompt, "INCOMPLETE")) {
				t.Fatal(prompt)
			}
		})
	}
}

func TestNativeSteppedJournalKeepsRealFailures(t *testing.T) {
	root := isolate(t)
	dir := fsx.StateDir()
	s := store.New(dir, "many")
	var rows []Object
	for i := 1; i <= 190; i++ {
		rows = append(rows, Object{"kind": "cmd", "tool": "run_command", "ts": i * 10, "stepIdx": i * 2, "cmd": "pytest", "runDir": "app", "isVerify": true, "terminal": true, "failed": false})
		rows = append(rows, Object{"kind": "cmd", "tool": "run_command", "ts": i*10 + 1, "stepIdx": i*2 + 1, "cmd": "git status", "isReadOnlyCmd": true, "terminal": true, "failed": false})
	}
	rows[6]["runDir"] = "other"
	rows[8]["cmd"] = "go test ./..."
	rows[10]["pending"] = true
	rows[12]["stepIdx"] = 8
	rows = append(rows, Object{"kind": "cmd", "tool": "run_command", "ts": 2000, "stepIdx": 400, "cmd": "pytest", "runDir": "app", "isVerify": true, "terminal": true, "failed": true})
	if err := s.Append(rows); err != nil {
		t.Fatal(err)
	}
	if err := s.Transaction(func(tx *store.Tx) error {
		tx.State["resolvedSteps"] = Object{"4": Object{"kind": "cmd", "failed": true, "terminal": true}}
		return tx.Commit(tx.State, false)
	}); err != nil {
		t.Fatal(err)
	}
	Run("PreInvocation", root, Object{"conversationId": "many", "invocationNum": 1, "initialNumSteps": 405}, time.UnixMilli(2020))
	data, err := os.ReadFile(filepath.Join(dir, "sessions", "many.events.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	if n := bytes.Count(data, []byte{'\n'}); n > 132 {
		t.Errorf("retained %d raw events", n)
	}
	for _, key := range []string{`"stepIdx":4,`, `"stepIdx":8,`, `"stepIdx":10,`, `"pending":true`, `"stepIdx":400,`, `"runDir":"other"`} {
		if !bytes.Contains(data, []byte(key)) {
			t.Errorf("lost evidence %s", key)
		}
	}
	tx := s.Snapshot()
	if p.At(tx.State, "resolvedSteps", "4", "failed") != true {
		t.Error("discarded transcript failure")
	}
}

func TestGCProtectsCompressedFailures(t *testing.T) {
	root := isolate(t)
	dir := fsx.StateDir()
	session := store.New(dir, "compact")
	if err := session.Append([]Object{{"ts": 110, "stepIdx": 9, "kind": "cmd", "terminal": true, "cmd": "go test ./...", "failed": true, "isVerify": true}}); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	Run("PreInvocation", root, Object{"conversationId": "compact", "lastUserInput": "/compact", "invocationNum": 0, "initialNumSteps": 14}, now)
	if err := session.Transaction(func(tx *store.Tx) error {
		if len(p.List(p.At(tx.State, "verificationCarry", "failures"))) != 1 || len(tx.Events) > 0 {
			t.Fatal("missing failure at compact", tx.State["verificationCarry"])
		}
		return tx.Commit(tx.State, false)
	}); err != nil {
		t.Fatal(err)
	}
	store.GC(dir, "another", now.Add(10*24*time.Hour))
	if state, err := session.Read(); err != nil || len(p.List(p.At(state, "verificationCarry", "failures"))) != 1 {
		t.Error("GC deleted the sole copy of a check failure", err)
	}
}

func TestNativeJournalRepeatedSuccess(t *testing.T) {
	root := isolate(t)
	dir := fsx.StateDir()
	post := func(ts int64, failed bool) {
		raw := Object{"conversationId": "long", "toolCall": Object{"name": "run_command", "args": Object{"CommandLine": "pytest"}}}
		if failed {
			raw["error"] = "exit status 1"
		} else {
			raw["toolResponse"] = "Command exited with code 0"
		}
		Run("PostToolUse", root, raw, time.UnixMilli(ts))
	}
	invoke := func(ts int64) Object {
		return Run("PreInvocation", root, Object{"conversationId": "long", "invocationNum": 1, "initialNumSteps": 20, "lastUserInput": "修测试"}, time.UnixMilli(ts))
	}
	for i := range 190 {
		post(10000+int64(i), false)
	}
	for i := range 3 {
		post(10300+int64(i), true)
	}
	if len(p.List(invoke(10400)["injectSteps"])) != 1 {
		t.Fatal("repeated failures did not trigger recovery")
	}
	log, err := os.ReadFile(filepath.Join(dir, "sessions", "long.events.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	if n := bytes.Count(log, []byte{'\n'}); n > 120 {
		t.Errorf("uncompacted raw journal, %d rows, first: %s", n, bytes.SplitN(log, []byte{'\n'}, 2)[0])
	}
	if n := bytes.Count(log, []byte(`"failed":true`)); n != 3 {
		t.Errorf("missing failures: %d", n)
	}
	post(10500, false)
	invoke(10600)
	d, err := store.New(dir, "long").Read()
	if err != nil || d["boostAlerted"] == true {
		t.Error("a passing rerun must reset Boost", err)
	}
}
