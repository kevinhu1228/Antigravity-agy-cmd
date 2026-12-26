package update

import (
	"context"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// Signal when the second caller has entered Check's wait or transport, so
// there are no sleeps or assumptions about scheduler order.
type waitingContext struct {
	context.Context
	once    sync.Once
	waiting chan struct{}
}

func (c *waitingContext) Done() <-chan struct{} {
	c.once.Do(func() { close(c.waiting) })
	return c.Context.Done()
}

func TestCancelledCheckOwnerDoesNotCancelManualWaiter(t *testing.T) {
	s := testService(t)
	manifest := signTestRelease(t, s, "2.6.0", strings.Repeat("b", 64))
	var calls atomic.Int32
	started := make(chan struct{})
	s.transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		if calls.Add(1) == 1 {
			close(started)
			<-r.Context().Done()
			return nil, r.Context().Err()
		}
		return reply(200, string(manifest)), nil
	})
	owner, cancel := context.WithCancel(context.Background())
	defer cancel()
	auto := make(chan Release, 1)
	go func() { auto <- s.Check(owner, "auto", "official", "", false) }()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("auto never started")
	}
	manual := make(chan Release, 1)
	waiter := &waitingContext{Context: context.Background(), waiting: make(chan struct{})}
	go func() { manual <- s.Check(waiter, "manual", "official", "", false) }()
	select {
	case <-waiter.waiting:
	case <-time.After(3 * time.Second):
		t.Fatal("manual never started")
	}
	cancel()
	if out := <-auto; out.Status != "idle" {
		t.Fatal("cancelled automatic check", out)
	}
	if out := <-manual; out.Status != "update" || out.LatestVersion != "2.6.0" || calls.Load() != 2 {
		t.Fatal("unrelated live waiter inherited cancellation", out, calls.Load())
	}
	if out := s.Check(context.Background(), "auto", "official", "", false); out.Status != "update" || calls.Load() != 2 {
		t.Fatal("cache did not retain live caller's verified answer", out)
	}
}

func TestCancelledCheckDoesNotStartAutoBackoff(t *testing.T) {
	s := testService(t)
	manifest := signTestRelease(t, s, "2.6.0", strings.Repeat("b", 64))
	owner, cancel := context.WithCancel(context.Background())
	defer cancel()
	calls := 0
	s.transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		calls++
		if calls == 1 {
			cancel()
			return nil, context.Canceled
		}
		return reply(200, string(manifest)), nil
	})
	if r := s.Check(owner, "auto", "official", "", false); r.Status != "idle" {
		t.Fatal(r)
	}
	if r := s.Check(context.Background(), "auto", "official", "", false); r.Status != "update" || calls != 2 {
		t.Fatal("cancelled request poisoned the normal 30-minute error cache", r, calls)
	}
}

func TestCancelledWaiterLeavesSharedRequestAlive(t *testing.T) {
	s := testService(t)
	manifest := signTestRelease(t, s, "2.6.0", strings.Repeat("c", 64))
	started, finish := make(chan struct{}), make(chan struct{})
	var calls atomic.Int32
	s.transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		if calls.Add(1) == 1 {
			close(started)
		}
		select {
		case <-r.Context().Done():
			return nil, r.Context().Err()
		case <-finish:
			return reply(200, string(manifest)), nil
		}
	})
	ctx, stop := context.WithTimeout(context.Background(), 5*time.Second)
	defer stop()
	auto := make(chan Release, 1)
	go func() { auto <- s.Check(ctx, "auto", "official", "", false) }()
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("owner did not start")
	}
	other, cancel := context.WithCancel(ctx)
	defer cancel()
	waiter := &waitingContext{Context: other, waiting: make(chan struct{})}
	manual := make(chan Release, 1)
	go func() { manual <- s.Check(waiter, "manual", "official", "", false) }()
	select {
	case <-waiter.waiting:
	case <-ctx.Done():
		t.Fatal("waiter did not start")
	}
	cancel()
	if r := <-manual; r.Reason != "timeout" {
		t.Fatal("cancelled waiter did not exit independently", r)
	}
	close(finish)
	if r := <-auto; !r.OK || r.Status != "update" || calls.Load() != 1 {
		t.Fatal("cancelled waiter disturbed owner", r, calls.Load())
	}
}

func TestFreshInstallNeverReusesPendingCheck(t *testing.T) {
	s, archive, manifest, asset := fakeRelease(t, false)
	started := make(chan struct{})
	var checks atomic.Int32
	s.transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		switch r.URL.String() {
		case rawManifest:
			if checks.Add(1) == 1 {
				close(started)
				<-r.Context().Done()
				return nil, r.Context().Err()
			}
			return reply(200, string(manifest)), nil
		case asset.AssetURL:
			return reply(200, string(archive)), nil
		default:
			t.Errorf("unexpected request %s", r.URL)
			return reply(404, ""), nil
		}
	})
	owner, cancel := context.WithCancel(context.Background())
	defer cancel()
	auto := make(chan Release, 1)
	go func() { auto <- s.Check(owner, "auto", "official", "", false) }()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("auto never started")
	}
	ctx, stop := context.WithTimeout(context.Background(), 3*time.Second)
	defer stop()
	result := s.Install(ctx, Request{Version: "2.5.0", Source: "official", Expected: &asset})
	cancel()
	if old := <-auto; old.Status != "idle" || !result.OK || checks.Load() != 2 || LocalVersion(s.root) != "2.5.0" {
		t.Fatal("fresh install did not make an independent request", result, old, checks.Load())
	}
}
