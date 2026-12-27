package fsx

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestDeferredUnlockAfterWindowsSharingViolation(t *testing.T) {
	for _, successor := range []bool{false, true} {
		path := filepath.Join(t.TempDir(), "state.lock")
		var reader *os.File
		err := WithLock(path, 0, time.Second, func() error {
			var err error
			reader, err = os.Open(path)
			return err
		})
		if err != nil {
			t.Fatal("committed operation reported failure", err)
		}
		if err = reader.Close(); err != nil {
			t.Fatal(err)
		}
		if _, err = os.Stat(path); err != nil {
			t.Fatal("expected sharing violation", err)
		}
		if successor {
			if err = os.WriteFile(path, []byte(`{"token":"successor"}`), 0600); err != nil {
				t.Fatal(err)
			}
		}
		err = WithLock(path, 0, time.Hour, func() error { return nil })
		if successor && !errors.Is(err, ErrLockTimeout) || !successor && err != nil {
			t.Fatal(successor, err)
		}
	}
}

func TestUnreadableLockCannotBeReclaimed(t *testing.T) {
	path := filepath.Join(t.TempDir(), "a.lock")
	if err := os.WriteFile(path, nil, 0600); err != nil {
		t.Fatal(err)
	}
	name, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		t.Fatal(err)
	}
	h, err := syscall.CreateFile(name, syscall.GENERIC_READ, syscall.FILE_SHARE_DELETE, nil, syscall.OPEN_EXISTING, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer syscall.CloseHandle(h)
	if Reclaim(path, 0, 0) {
		t.Fatal("unreadable lock removed")
	}
}

// A concurrent reader may briefly hold the file without FILE_SHARE_DELETE.
// In a resident panel the PID stays live after the callback returns.
func TestLockReleaseWithWindowsReader(t *testing.T) {
	path := filepath.Join(t.TempDir(), ".settings.lock")
	closed := make(chan error, 1)
	err := WithLock(path, time.Second, time.Second, func() error {
		f, err := os.Open(path)
		if err != nil {
			return err
		}
		time.AfterFunc(25*time.Millisecond, func() { closed <- f.Close() })
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if err = <-closed; err != nil {
		t.Fatal(err)
	}
	if err = WithLock(path, 0, time.Second, func() error { return nil }); err != nil {
		t.Fatal("owner left a live lock after reader closed", err)
	}
}

func TestDeferredUnlockRetriesWhilePanelIdle(t *testing.T) {
	path := filepath.Join(t.TempDir(), "idle.lock")
	var reader *os.File
	committed := errors.New("callback result")
	if err := WithLock(path, 0, time.Second, func() error {
		var err error
		reader, err = os.Open(path)
		if err != nil {
			return err
		}
		return committed
	}); err != committed {
		t.Fatal(err)
	}
	if err := reader.Close(); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(4 * time.Second)
	for {
		if _, err := os.Stat(path); os.IsNotExist(err) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("idle panel blocked other processes")
		}
		time.Sleep(25 * time.Millisecond)
	}
}
