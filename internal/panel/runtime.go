package panel

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
	"github.com/zou172866/Antigravity-agy-cmd/internal/update"
)

func sidecarMode() bool {
	if os.Getenv("SIDECAR_FORCE_HTTP") == "1" {
		return false
	}
	for _, key := range []string{"ANTIGRAVITY_LS_ADDRESS", "ANTIGRAVITY_CSRF_TOKEN", "ANTIGRAVITY_SIDECAR_WEB_PORT", "ANTIGRAVITY_SIDECAR_UI_TOKEN"} {
		if strings.TrimSpace(os.Getenv(key)) == "" {
			return false
		}
	}
	return true
}

func unsafeBrowserPort(port int) bool {
	switch port {
	case 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080:
		return true
	}
	return false
}

func listen(app bool) (net.Listener, error) {
	key := "AGY_CMD_PANEL_PORT"
	if app {
		key = "ANTIGRAVITY_SIDECAR_WEB_PORT"
	}
	port, err := strconv.ParseUint(strings.TrimSpace(os.Getenv(key)), 10, 16)
	if err != nil {
		port = 0
	}
	for attempt := 1; ; attempt++ {
		listener, err := net.Listen("tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(int(port))))
		if err != nil {
			return nil, err
		}
		if port != 0 || attempt == 24 || !unsafeBrowserPort(listener.Addr().(*net.TCPAddr).Port) {
			return listener, nil
		}
		listener.Close()
	}
}

func Run(root string, _ []string, _ io.Reader, out, errOut io.Writer) int {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	return run(ctx, root, out, errOut)
}

func run(parent context.Context, root string, out, errOut io.Writer) int {
	app := sidecarMode()
	// Recover before loading the UI. An unresolved marker remains visible in
	// /api/state so failed recovery does not create a sidecar restart loop.
	if status, _ := update.MarkerStatus(root); status != "clean" {
		before := snapshot(backendFiles(root))
		recovered, err := update.Recover(root)
		if err == nil && app && recovered == "recovered" {
			after := snapshot(backendFiles(root))
			if len(before) != len(after) || len(after) > 0 && before[0] != after[0] {
				return 0
			}
		}
	}
	listener, err := listen(app)
	if err != nil {
		fmt.Fprintln(errOut, "[agy-cmd panel] failed to listen:", err)
		return 1
	}
	defer listener.Close()
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	controller := newController(root, fsx.StateDir())
	controller.errors = errOut
	controller.onUpdated = func(result update.Result) bool {
		if app || os.Getenv("AGY_CMD_STANDALONE_EXIT_ON_UPDATE") == "1" {
			time.AfterFunc(450*time.Millisecond, cancel)
			return true
		}
		fmt.Fprintf(out, "[agy-cmd panel] updated to v%s; restart standalone server to apply updated backend modules.\n", result.Version)
		return false
	}
	handler := newWeb(ctx, controller, app)
	server := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second, ReadTimeout: 30 * time.Second, IdleTimeout: 90 * time.Second,
		MaxHeaderBytes: 64 << 10, BaseContext: func(net.Listener) context.Context { return ctx },
	}
	var group sync.WaitGroup
	launch := func(fn func()) {
		group.Add(1)
		go func() { defer group.Done(); fn() }()
	}
	if app {
		launch(func() { guardHost(ctx, cancel) })
		launch(func() { controller.watch(ctx, func() {}, cancel) })
	}
	launch(func() { controller.schedule(ctx, 1500*time.Millisecond, 6*time.Hour) })
	served := make(chan error, 1)
	go func() { served <- server.Serve(listener) }()
	if app {
		fmt.Fprintf(out, "[sidecar] listening on %s\n", listener.Addr())
	} else {
		fmt.Fprintf(out, "[agy-cmd panel] listening at http://%s\n", listener.Addr())
	}
	result := 0
	select {
	case <-ctx.Done():
	case err := <-served:
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			fmt.Fprintln(errOut, "[agy-cmd panel] server error:", err)
			result = 1
		}
	}
	cancel()
	deadline, release := context.WithTimeout(context.Background(), 15*time.Second)
	defer release()
	if server.Shutdown(deadline) != nil {
		server.Close()
	}
	group.Wait()
	for controller.busy() {
		select {
		case <-deadline.Done():
			return result
		case <-time.After(500 * time.Millisecond):
		}
	}
	return result
}
