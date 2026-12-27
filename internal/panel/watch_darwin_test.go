package panel

import (
	"context"
	"syscall"
	"testing"
	"time"
)

func TestKeventRetryAndCancel(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	waiting, done := make(chan struct{}), make(chan struct{})
	var waits, wakes int
	go func() {
		defer close(done)
		watchQueue(ctx, nil, func() {}, func() { t.Error("cancel notification") },
			func(q int, changes, events []syscall.Kevent_t, timeout *syscall.Timespec) (int, error) {
				if len(events) > 0 {
					waits++
					if waits == 1 {
						return 0, syscall.EINTR
					}
					if waits == 2 {
						close(waiting)
					}
				} else if changes[0].Fflags == syscall.NOTE_TRIGGER {
					wakes++
					if wakes == 1 {
						return 0, syscall.EINTR
					}
				}
				return syscall.Kevent(q, changes, events, timeout)
			})
	}()
	select {
	case <-waiting:
		cancel()
	case <-time.After(3 * time.Second):
		t.Fatal("wait was not retried")
	}
	select {
	case <-done:
		if wakes < 2 {
			t.Fatal("wake was not retried")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("cancel did not wake waiter")
	}
}
