package hook

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

func TestMarkedRootsRespectUpdaterAndReportAllHooks(t *testing.T) {
	root := filepath.Join(isolate(t), "agy-cmd")
	if err := os.MkdirAll(root, 0700); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(root, ".update-in-progress")
	lock := filepath.Join(filepath.Dir(root), ".agy-cmd-update.lock")
	log := filepath.Join(fsx.StateDir(), "hook-bootstrap.log")
	write := func(path string, record Object) {
		b, err := json.Marshal(record)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, b, 0600); err != nil {
			t.Fatal(err)
		}
	}
	blocked := func(event string) {
		t.Helper()
		req := Object{"conversationId": "n", "toolCall": Object{"name": "run_command", "args": Object{"CommandLine": "npm test || true"}}}
		if got := Run(event, root, req, time.Now()); !reflect.DeepEqual(got, neutral(event)) {
			t.Errorf("unprotected %s: %v", event, got)
		}
		b, err := os.ReadFile(log)
		msg := protocol.Parse(b)
		if err != nil || msg["hook"] != event || msg["reason"] != "update_in_progress" || len(msg) != 3 {
			t.Errorf("invalid log %s: %s (%v)", event, b, err)
		}
		if err == nil {
			if err := os.Remove(log); err != nil {
				t.Fatal(err)
			}
		}
	}
	write(marker, Object{"pid": os.Getpid(), "phase": "replacing"})
	for _, event := range []string{"SessionStart", "PreToolUse", "PostToolUse", "PreInvocation", "Stop"} {
		blocked(event)
	}
	if _, err := os.Stat(filepath.Join(fsx.StateDir(), "sessions")); !os.IsNotExist(err) {
		t.Fatal("blocked hooks modified sessions")
	}
	const dead = 2147483644
	if fsx.IsAlive(dead) {
		t.Fatal("expected dead fixture PID")
	}
	for _, stage := range []string{"committed", "staging"} {
		write(marker, Object{"phase": stage, "pid": dead})
		write(lock, Object{"pid": os.Getpid(), "token": "another"})
		blocked("PreToolUse")
		if b, e := os.ReadFile(lock); e != nil || protocol.Parse(b)["token"] != "another" {
			t.Fatal("disturbed lock", e)
		}
		if err := os.Remove(lock); err != nil {
			t.Fatal(err)
		}
		payload := Object{"conversationId": "yes", "toolCall": Object{"name": "run_command", "args": Object{"CommandLine": "npm test || true"}}}
		if r := Run("PreToolUse", root, payload, time.Now()); r["decision"] != "deny" {
			t.Errorf("safe %s blocked: %v", stage, r)
		}
		if _, err := os.Stat(lock); !os.IsNotExist(err) {
			t.Fatal("leaked update lock")
		}
		if b, err := os.ReadFile(marker); err != nil || protocol.Parse(b)["phase"] != stage {
			t.Fatal("modified marker", err)
		}
	}
}

func TestSafeMarkerDoesNotSerializeHooks(t *testing.T) {
	root := isolate(t)
	marker := filepath.Join(root, ".update-in-progress")
	if err := os.WriteFile(marker, []byte(`{"phase":"committed"}`), 0600); err != nil {
		t.Fatal(err)
	}
	started, release, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		guarded("Stop", root, func(string) Object {
			close(started)
			<-release
			return Object{}
		})
	}()
	defer func() { close(release); <-done }()
	select {
	case <-started:
	case <-done:
		t.Fatal("first hook did not run")
	}
	payload := Object{"conversationId": "two", "toolCall": Object{"name": "run_command", "args": Object{"CommandLine": "npm test || true"}}}
	if r := Run("PreToolUse", root, payload, time.Now()); r["decision"] != "deny" {
		t.Fatalf("second hook lost policy decision: %v", r)
	}
	if _, busy := updateMarker(root); busy {
		t.Fatal("committed marker busy")
	}
	if err := os.WriteFile(marker, []byte(`{"phase":"replacing"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if safeAfterLock(root) {
		t.Fatal("did not recheck marker under lock")
	}
}

func TestDevOverrideIsExclusive(t *testing.T) {
	root := isolate(t)
	const req = `{"conversationId":"host","toolCall":{"name":"run_command","args":{"CommandLine":"npm test || true"}}}`
	t.Setenv("AGY_CMD_DEV_ROOT", filepath.Join(root, "absent"))
	var out bytes.Buffer
	if err := Serve("PreToolUse", root, bytes.NewBufferString(req), &out); err != nil || protocol.Parse(out.Bytes())["decision"] != "allow" {
		t.Errorf("dev fallback: %v %s", err, out.String())
	}
	if b, err := os.ReadFile(filepath.Join(fsx.StateDir(), "hook-bootstrap.log")); err != nil || protocol.Parse(b)["reason"] != "invalid_dev_root" {
		t.Errorf("missing diagnostic %v %s", err, b)
	}
	t.Setenv("AGY_CMD_DEV_ROOT", root)
	if err := os.WriteFile(filepath.Join(root, "plugin.json"), []byte(`{"name":"agy-cmd"}`), 0600); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	if err := Serve("PreToolUse", "", bytes.NewBufferString(req), &out); err != nil || protocol.Parse(out.Bytes())["decision"] != "deny" {
		t.Fatal("valid dev root skipped", err, out.String())
	}
}
