package panel

import (
	"context"
	"errors"
	"net"
	"net/url"
	"os"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode"

	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
)

type hostTarget struct {
	host string
	port int
}

func parseTarget(raw string) (hostTarget, bool) {
	value := strings.TrimSpace(raw)
	if strings.ContainsRune(value, '@') || strings.IndexFunc(value, func(r rune) bool { return unicode.IsSpace(r) || r < 32 }) >= 0 {
		return hostTarget{}, false
	}
	if strings.Contains(value, "://") {
		u, err := url.Parse(value)
		if err != nil || u.User != nil || (u.Scheme != "http" && u.Scheme != "https") {
			return hostTarget{}, false
		}
		value = u.Host
	}
	host, port, err := net.SplitHostPort(value)
	if err != nil || len(port) > 5 {
		return hostTarget{}, false
	}
	n, err := strconv.ParseUint(port, 10, 16)
	if err != nil || n == 0 {
		return hostTarget{}, false
	}
	switch host = strings.ToLower(host); host {
	case "127.0.0.1", "localhost", "::1":
		return hostTarget{host, int(n)}, true
	}
	return hostTarget{}, false
}

type observation uint8

const (
	unknown observation = iota
	up
	down
	unsupported
)

func bind(ctx context.Context, host string, port int) observation {
	var config net.ListenConfig
	l, err := config.Listen(ctx, "tcp", net.JoinHostPort(host, strconv.Itoa(port)))
	if err == nil {
		l.Close()
		return down
	}
	switch {
	case errors.Is(err, syscall.EADDRINUSE) || runtime.GOOS == "windows" && errors.Is(err, syscall.Errno(10048)):
		return up
	case errors.Is(err, syscall.EAFNOSUPPORT) || errors.Is(err, syscall.EADDRNOTAVAIL) || runtime.GOOS == "windows" && (errors.Is(err, syscall.Errno(10047)) || errors.Is(err, syscall.Errno(10049))):
		return unsupported
	}
	return unknown
}

// A bind probe sends no traffic to the language server. localhost is gone
// only when each supported loopback family has independently released it.
func (t hostTarget) probe(ctx context.Context) observation {
	if t.port == 0 {
		return unknown
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	if t.host != "localhost" {
		return bind(ctx, t.host, t.port)
	}
	a, b := bind(ctx, "127.0.0.1", t.port), bind(ctx, "::1", t.port)
	if a == up || b == up {
		return up
	}
	if a == unknown || b == unknown || a == unsupported && b == unsupported {
		return unknown
	}
	return down
}

type signalState struct {
	armed  bool
	misses int
}

func (s *signalState) missing(result observation, inGrace bool) bool {
	switch result {
	case up:
		s.armed = true
		s.misses = 0
	case down:
		if s.armed && !inGrace {
			s.misses++
			return s.misses >= 2
		}
	}
	return false
}

func guardHost(ctx context.Context, stop context.CancelFunc) {
	if os.Getenv("AGY_CMD_DISABLE_LIVENESS_GUARD") == "1" {
		return
	}
	pid := os.Getppid()
	target, valid := parseTarget(os.Getenv("ANTIGRAVITY_LS_ADDRESS"))
	if pid <= 1 && !valid {
		return
	}
	alive := func() observation {
		if pid <= 1 {
			return unknown
		}
		if fsx.IsAlive(pid) {
			return up
		}
		return down
	}
	start := time.Now()
	var parent, port signalState
	parent.missing(alive(), true)
	port.missing(target.probe(ctx), true)
	ppidTick, probeTick := time.NewTicker(time.Minute), time.NewTicker(5*time.Minute)
	defer ppidTick.Stop()
	defer probeTick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ppidTick.C:
			before := parent.misses
			if parent.missing(alive(), time.Since(start) < time.Minute) {
				stop()
				return
			}
			if parent.misses <= before {
				continue
			}
		case <-probeTick.C:
		}
		if port.missing(target.probe(ctx), time.Since(start) < time.Minute) {
			stop()
			return
		}
	}
}
