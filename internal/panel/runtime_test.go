package panel

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/update"
)

func TestHostTargetAndIndependentSignals(t *testing.T) {
	for _, raw := range []string{"10.0.0.1:1234", "host:8080", "localhost:0", "[::1]:99999", "http://user:password@127.0.0.1:8080", "127.0.0.1:1234/abc", "localhost: 123"} {
		if _, ok := parseTarget(raw); ok {
			t.Errorf("accepted %q", raw)
		}
	}
	for _, raw := range []string{"127.0.0.1:8080", "[::1]:8080", "localhost:8080", "https://127.0.0.1:8080/"} {
		if target, ok := parseTarget(raw); !ok || target.port != 8080 {
			t.Errorf("rejected %q", raw)
		}
	}
	var pid, port signalState
	if pid.missing(up, false) || port.missing(down, false) || port.missing(down, false) {
		t.Fatal("armed unseen host port")
	}
	if pid.missing(down, true) || pid.missing(down, false) || pid.missing(unknown, false) || !pid.missing(down, false) {
		t.Fatal("grace or confirmation logic")
	}
	if pid.missing(up, false) || pid.missing(down, false) {
		t.Fatal("alive did not reset previous misses")
	}
}

func TestHostExclusiveBindLoopback(t *testing.T) {
	for _, address := range []string{"127.0.0.1:0", "[::1]:0"} {
		t.Run(address, func(t *testing.T) {
			listener, err := net.Listen("tcp", address)
			if err != nil {
				t.Fatal(err)
			}
			defer listener.Close()
			port := listener.Addr().(*net.TCPAddr).Port
			target, _ := parseTarget(fmt.Sprintf("localhost:%d", port))
			if got := target.probe(context.Background()); got != up {
				t.Fatalf("busy: %v", got)
			}
			listener.Close()
			if got := target.probe(context.Background()); got != down {
				t.Fatalf("released: %v", got)
			}
		})
	}
}

func TestBackendChangeAndShutdown(t *testing.T) {
	root, dir := isolate(t)
	ctl := newController(root, dir)
	writeFile(t, update.NativePath(root), "first")
	writeFile(t, filepath.Join(root, "sidecars", "panel", "sidecar.json"), "{}")
	writeFile(t, filepath.Join(root, "sidecars", "panel", "bundle-manifest.json"), "{}")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ready, stopped := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(stopped)
		ctl.watch(ctx, func() { close(ready) }, cancel)
	}()
	select {
	case <-ready:
	case <-time.After(3 * time.Second):
		t.Fatal("watcher not ready")
	}
	ctl.installing.Store(true)
	writeFile(t, update.NativePath(root), "second attempt")
	select {
	case <-stopped:
		t.Fatal("hot restart during update")
	case <-time.After(500 * time.Millisecond):
	}
	ctl.installing.Store(false)
	writeFile(t, filepath.Join(root, "plugin.json"), `{"name":"agy-cmd","version":"2.18.6"}`)
	select {
	case <-stopped:
	case <-time.After(4 * time.Second):
		t.Fatal("native notifications unavailable")
	}
}

func TestRuntimeLoopback(t *testing.T) {
	if !unsafeBrowserPort(6679) || unsafeBrowserPort(6680) {
		t.Fatal("fetch rejects 6679 but accepts 6680")
	}
	for _, app := range []bool{false, true} {
		t.Run(fmt.Sprintf("app=%t", app), func(t *testing.T) {
			root, _ := isolate(t)
			t.Setenv("AGY_CMD_DISABLE_AUTO_UPDATE_CHECK", "1")
			t.Setenv("AGY_CMD_PANEL_PORT", "0")
			t.Setenv("AGY_CMD_DISABLE_LIVENESS_GUARD", "1")
			if app {
				t.Setenv("ANTIGRAVITY_LS_ADDRESS", "127.0.0.1:0")
				t.Setenv("ANTIGRAVITY_CSRF_TOKEN", "fixture")
				t.Setenv("ANTIGRAVITY_SIDECAR_WEB_PORT", "0")
				t.Setenv("ANTIGRAVITY_SIDECAR_UI_TOKEN", "fixture")
				t.Setenv("ANTIGRAVITY_AGENTAPI_EXE", filepath.Join(t.TempDir(), "does-not-exist"))
				writeFile(t, filepath.Join(configForRoot(root), "node_modules", "sidecar_sdk", "preload.js"), "/* SDK fixture */")
			}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			ready := make(chan string, 1)
			var stderr bytes.Buffer
			done := make(chan int, 1)
			go func() { done <- run(ctx, root, statusWriter{ready}, &stderr) }()
			var host string
			select {
			case status := <-ready:
				match := regexp.MustCompile(`127\.0\.0\.1:\d+`).FindString(status)
				if match == "" || strings.HasSuffix(match, ":0") {
					t.Fatalf("bad startup %s", status)
				}
				if app != strings.HasPrefix(status, "[sidecar] listening on") {
					t.Fatalf("wrong transport: %s", status)
				}
				host = "http://" + match
			case code := <-done:
				t.Fatalf("start exited %d: %s", code, stderr.String())
			case <-time.After(4 * time.Second):
				t.Fatal("listen timeout")
			}
			client := http.Client{Timeout: 3 * time.Second, Transport: &http.Transport{Proxy: nil, DisableKeepAlives: true}}
			response, err := client.Get(host + "/")
			if err != nil {
				t.Fatal(err)
			}
			data, err := io.ReadAll(response.Body)
			response.Body.Close()
			if err != nil || response.StatusCode != 200 || !bytes.Contains(data, []byte("agy-cmd")) {
				t.Fatalf("page %d %v", response.StatusCode, err)
			}
			req, err := http.NewRequest("POST", host+"/api/settings", strings.NewReader(`{"autoRetryMax":8}`))
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set("Content-Type", "application/json")
			if app {
				req.Header.Set("x-sidecar-token", "fixture")
			} else {
				token := regexp.MustCompile(`const CSRF_TOKEN = "([0-9a-f]+)"`).FindSubmatch(data)
				if len(token) != 2 {
					t.Fatal("missing token")
				}
				req.Header.Set("x-agy-cmd-csrf", string(token[1]))
			}
			res, err := client.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			var body object
			err = json.NewDecoder(res.Body).Decode(&body)
			res.Body.Close()
			if err != nil || res.StatusCode != 200 || body["settings"].(object)["autoRetryMax"] != float64(8) {
				t.Fatalf("state %v %d %+v", err, res.StatusCode, body)
			}
			cancel()
			select {
			case code := <-done:
				if code != 0 || stderr.Len() != 0 {
					t.Fatalf("%d: %s", code, stderr.String())
				}
			case <-time.After(4 * time.Second):
				t.Fatal("shutdown hung")
			}
			if _, err := os.Stat(filepath.Join(root, ".update-in-progress")); !os.IsNotExist(err) {
				t.Error("unexpected update")
			}
		})
	}
}

type statusWriter struct{ messages chan string }

func (w statusWriter) Write(data []byte) (int, error) {
	w.messages <- string(data)
	return len(data), nil
}
