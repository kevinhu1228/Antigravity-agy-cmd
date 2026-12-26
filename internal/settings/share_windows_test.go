package settings

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestReadSurvivesExclusiveWindowsReader(t *testing.T) {
	dir := t.TempDir()
	name := filepath.Join(dir, "settings.json")
	if err := os.WriteFile(name, []byte(`{"deliveryTestGateEnabled":true,"lightExecutorMode":"off"}`), 0600); err != nil {
		t.Fatal(err)
	}
	path, err := syscall.UTF16PtrFromString(name)
	if err != nil {
		t.Fatal(err)
	}
	h, err := syscall.CreateFile(path, syscall.GENERIC_READ, 0, nil, syscall.OPEN_EXISTING, syscall.FILE_ATTRIBUTE_NORMAL, 0)
	if err != nil {
		t.Fatal(err)
	}
	closed := make(chan error, 1)
	time.AfterFunc(14*time.Millisecond, func() { closed <- syscall.CloseHandle(h) })
	got, err := ReadStrict(dir)
	if closeErr := <-closed; closeErr != nil {
		t.Fatal(closeErr)
	}
	if err != nil || !got.DeliveryTestGateEnabled || got.LightExecutorMode != "off" {
		t.Fatalf("lost configured gate or executor during sharing conflict: %v, %+v", err, got)
	}
}
