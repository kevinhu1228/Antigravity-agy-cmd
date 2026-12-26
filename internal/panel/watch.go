package panel

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/update"
)

// The native panel depends on its executable and manifests. The HTML
// template is independently refreshed on the next page load.
func backendFiles(root string) []string {
	var files []string
	for _, path := range []string{update.NativePath(root), filepath.Join(root, "plugin.json"), filepath.Join(root, "sidecars", "panel", "sidecar.json"), filepath.Join(root, "sidecars", "panel", "bundle-manifest.json")} {
		if st, err := os.Stat(path); err == nil && st.Mode().IsRegular() {
			files = append(files, path)
		}
	}
	return files
}

type stamp struct{ modified, size int64 }

func snapshot(files []string) []stamp {
	var states []stamp
	for _, path := range files {
		st, err := os.Stat(path)
		if err != nil || !st.Mode().IsRegular() || st.Size() == 0 {
			return nil
		}
		states = append(states, stamp{st.ModTime().UnixNano(), st.Size()})
	}
	return states
}

func (c *controller) busy() bool {
	if c.installing.Load() {
		return true
	}
	status, _ := update.MarkerStatus(c.root)
	return status == "active" || status == "recovery" || status == "interrupted"
}

func (c *controller) watch(ctx context.Context, ready func(), stop context.CancelFunc) {
	if c.root == "" {
		ready()
		return
	}
	files := backendFiles(c.root)
	initial := snapshot(files)
	if len(files) == 0 {
		ready()
		return
	}
	changed := make(chan struct{}, 1)
	notify := func() {
		select {
		case changed <- struct{}{}:
		default:
		}
	}
	started := sync.OnceFunc(ready)
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		defer started()
		watchNative(ctx, c.root, files, started, notify)
	}()
	defer func() { <-finished }()
	fallback := time.NewTicker(time.Minute)
	defer fallback.Stop()
	var debounce *time.Timer
	var check <-chan time.Time
	watchStopped := (<-chan struct{})(finished)
	for {
		select {
		case <-ctx.Done():
			if debounce != nil {
				debounce.Stop()
			}
			return
		case <-watchStopped:
			watchStopped = nil
			fallback.Reset(10 * time.Second)
			continue
		case <-changed:
			if debounce == nil {
				debounce = time.NewTimer(300 * time.Millisecond)
			} else {
				debounce.Reset(300 * time.Millisecond)
			}
			check = debounce.C
			continue
		case <-check:
			check = nil
		case <-fallback.C:
		}
		if c.restarting.Load() || c.busy() {
			continue
		}
		if current := snapshot(files); current != nil && !slices.Equal(initial, current) {
			stop()
			return
		}
	}
}
