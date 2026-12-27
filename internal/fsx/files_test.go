package fsx

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestPaths(t *testing.T) {
	d := t.TempDir()
	for _, k := range []string{"USERPROFILE", "HOME"} {
		t.Setenv(k, d)
	}
	for _, k := range []string{"AGY_CMD_STATE_DIR", "PLUGIN_DATA", "ANTIGRAVITY_CONFIG_DIR", "GEMINI_CONFIG_DIR", "ANTIGRAVITY_GEMINI_DIR", "GEMINI_HOME"} {
		t.Setenv(k, "")
	}
	if ConfigDir() != filepath.Join(d, ".gemini", "config") || StateDir() != filepath.Join(d, ".gemini", "antigravity", "plugin_data", "agy-cmd") {
		t.Fatal(ConfigDir(), StateDir())
	}
	t.Setenv("GEMINI_HOME", filepath.Join(d, "other"))
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", "relative")
	if ConfigDir() != filepath.Join(d, "other", ".gemini", "config") {
		t.Fatal(ConfigDir())
	}
	direct := filepath.Join(d, "other", "config")
	if err := os.MkdirAll(direct, 0700); err != nil {
		t.Fatal(err)
	}
	if ConfigDir() != direct {
		t.Fatal(ConfigDir())
	}
	t.Setenv("PLUGIN_DATA", filepath.Join(d, "plugin_data", "agy-dart"))
	if StateDir() != filepath.Join(d, "plugin_data", "agy-cmd") {
		t.Fatal(StateDir())
	}
	t.Setenv("AGY_CMD_STATE_DIR", d)
	if StateDir() != d {
		t.Fatal(StateDir())
	}
}
func TestLockOwnership(t *testing.T) {
	p := filepath.Join(t.TempDir(), "sessions", "a.lock")
	newer := []byte(`{"pid":123,"token":"successor"}`)
	err := WithLock(p, time.Second, time.Second, func() error {
		b, e := os.ReadFile(p)
		var info map[string]any
		if e != nil || json.Unmarshal(b, &info) != nil || info["token"] == "" || info["pid"] != float64(os.Getpid()) || !IsAlive(os.Getpid()) {
			t.Fatalf("invalid owner %q %v", b, e)
		}
		before := time.Now().Add(-time.Hour)
		if e = os.Chtimes(p, before, before); e != nil {
			return e
		}
		if !errors.Is(WithLock(p, 0, time.Second, func() error { return nil }), ErrLockTimeout) {
			t.Error("took a live lock")
		}
		return os.WriteFile(p, newer, 0600)
	})
	if err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(p); string(b) != string(newer) {
		t.Fatal("removed successor's lock")
	}
	for _, payload := range []string{"", `{"pid":2147483646,"token":"old"}`} {
		if err = os.WriteFile(p, []byte(payload), 0600); err != nil {
			t.Fatal(err)
		}
		past := time.Now().Add(-time.Hour)
		if err = os.Chtimes(p, past, past); err != nil {
			t.Fatal(err)
		}
		if err = WithLock(p, time.Second, time.Second, func() error { return nil }); err != nil {
			t.Fatal(err)
		}
		if _, err = os.Stat(p); !errors.Is(err, os.ErrNotExist) {
			t.Fatal("lock left behind")
		}
	}
}

func TestReclaimGuard(t *testing.T) {
	path := filepath.Join(t.TempDir(), "a.lock")
	guard := path + ".reclaim.lock"
	write := func(p string, data owner, age time.Duration) {
		t.Helper()
		b, _ := json.Marshal(data)
		if err := os.WriteFile(p, b, 0600); err != nil {
			t.Fatal(err)
		}
		then := time.Now().Add(-age)
		if err := os.Chtimes(p, then, then); err != nil {
			t.Fatal(err)
		}
	}
	malformed, _ := json.Marshal(map[string]any{"pid": os.Getpid(), "ts": "unknown"})
	if err := os.WriteFile(path, malformed, 0600); err != nil {
		t.Fatal(err)
	}
	if Reclaim(path, -1, 0) {
		t.Fatal("invalid timestamp hid a live owner")
	}
	dead := owner{PID: 2147483646, Token: "old"}
	for _, tc := range []struct {
		o    owner
		age  time.Duration
		want bool
	}{
		{owner{PID: os.Getpid(), Token: "live"}, time.Hour, false},
		{owner{}, time.Second, false}, {owner{}, 6 * time.Second, true}, {dead, time.Second, true},
	} {
		write(path, dead, time.Hour)
		write(guard, tc.o, tc.age)
		if Reclaim(path, time.Minute, 0) != tc.want {
			t.Fatalf("guard %+v", tc)
		}
		if _, err := os.Stat(guard); os.IsNotExist(err) != tc.want {
			t.Fatalf("guard cleanup %+v: %v", tc, err)
		}
	}
}

func TestMutualExclusion(t *testing.T) {
	var active atomic.Int32
	var wg sync.WaitGroup
	p := filepath.Join(t.TempDir(), "l")
	for i := 0; i < 12; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := WithLock(p, 3*time.Second, 2*time.Second, func() error {
				if active.Add(1) != 1 {
					t.Error("multiple owners")
				}
				time.Sleep(time.Millisecond)
				active.Add(-1)
				return nil
			}); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
}
func TestAtomicReplace(t *testing.T) {
	d := t.TempDir()
	f := filepath.Join(d, "state.json")
	for _, s := range []string{"first", "second"} {
		if err := WriteAtomic(f, []byte(s)); err != nil {
			t.Fatal(err)
		}
		if b, e := os.ReadFile(f); e != nil || string(b) != s {
			t.Fatal(e, string(b))
		}
	}
	if err := WriteAtomic(d, []byte("bad")); err == nil {
		t.Error("overwrote directory")
	}
	if names, _ := os.ReadDir(filepath.Dir(d)); len(names) != 1 {
		t.Fatal("leaked temp file", names)
	}
}
