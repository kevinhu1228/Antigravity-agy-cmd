package fsx

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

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
