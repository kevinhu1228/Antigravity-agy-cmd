package hook

import (
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

// A development override may select the package's data and update boundary.
// Handlers remain compiled into the executable; no code is loaded from cwd.
func devRoot(root string) string {
	if !filepath.IsAbs(root) {
		return ""
	}
	real, err := filepath.EvalSymlinks(root)
	if err != nil {
		return ""
	}
	file := filepath.Join(real, "plugin.json")
	if info, e := os.Lstat(file); e != nil || !info.Mode().IsRegular() || info.Size() > 64<<10 {
		return ""
	}
	data, err := fsx.ReadFileRetry(file)
	if err != nil || protocol.Parse(data)["name"] != "agy-cmd" {
		return ""
	}
	return real
}

// The clean path is a single lstat. A marker is never removed by a hook.
func updateMarker(root string) (present, blocked bool) {
	path := filepath.Join(root, ".update-in-progress")
	st, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return false, false
	}
	if err != nil || !st.Mode().IsRegular() || st.Size() > 64<<10 {
		return true, true
	}
	b, err := fsx.ReadFileRetry(path)
	if err != nil {
		return true, true
	}
	m := protocol.Parse(b)
	if m["phase"] == "committed" {
		return true, false
	}
	pid := protocol.Int(m["pid"])
	return true, m["phase"] != "staging" || pid <= 0 || pid > 1<<31-1 || fsx.IsAlive(pid)
}

func guarded(event, root string, run func(string) Object) Object {
	if dev := strings.TrimSpace(os.Getenv("AGY_CMD_DEV_ROOT")); dev != "" {
		if root = devRoot(dev); root == "" {
			record("invalid_dev_root", event)
			return neutral(event)
		}
	}
	if root == "" {
		return run(root)
	}
	present, blocked := updateMarker(root)
	if !present {
		return run(root)
	}
	if !blocked && safeAfterLock(root) {
		return run(root)
	}
	record("update_in_progress", event)
	return neutral(event)
}

func safeAfterLock(root string) bool {
	lock := filepath.Join(filepath.Dir(root), "."+filepath.Base(root)+"-update.lock")
	var busy bool
	err := fsx.WithLock(lock, 200*time.Millisecond, 2*time.Second, func() error {
		_, busy = updateMarker(root)
		return nil
	})
	return err == nil && !busy
}
