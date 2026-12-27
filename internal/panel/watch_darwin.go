package panel

import (
	"context"
	"path/filepath"
	"syscall"
)

func watchNative(ctx context.Context, _ string, files []string, ready, notify func()) {
	watchQueue(ctx, files, ready, notify, syscall.Kevent)
}

func watchQueue(ctx context.Context, files []string, ready, notify func(),
	kevent func(int, []syscall.Kevent_t, []syscall.Kevent_t, *syscall.Timespec) (int, error)) {
	queue, err := syscall.Kqueue()
	if err != nil {
		return
	}
	defer syscall.Close(queue)
	syscall.CloseOnExec(queue)
	changes := []syscall.Kevent_t{{Ident: 1, Filter: syscall.EVFILT_USER, Flags: syscall.EV_ADD | syscall.EV_CLEAR}}
	paths := map[string]bool{}
	for _, path := range files {
		paths[path] = true
		paths[filepath.Dir(path)] = true
	}
	for path := range paths {
		fd, err := syscall.Open(path, syscall.O_EVTONLY|syscall.O_CLOEXEC, 0)
		if err != nil {
			return
		}
		defer syscall.Close(fd)
		changes = append(changes, syscall.Kevent_t{Ident: uint64(fd), Filter: syscall.EVFILT_VNODE, Flags: syscall.EV_ADD | syscall.EV_CLEAR, Fflags: syscall.NOTE_WRITE | syscall.NOTE_RENAME | syscall.NOTE_DELETE})
	}
	submit := func(changes, events []syscall.Kevent_t) error {
		for {
			_, err := kevent(queue, changes, events, nil)
			if err != syscall.EINTR {
				return err
			}
		}
	}
	if err := submit(changes, nil); err != nil {
		return
	}
	canceled := make(chan struct{})
	stop := context.AfterFunc(ctx, func() {
		_ = submit([]syscall.Kevent_t{{Ident: 1, Filter: syscall.EVFILT_USER, Fflags: syscall.NOTE_TRIGGER}}, nil)
		close(canceled)
	})
	defer func() {
		if !stop() {
			<-canceled
		}
	}()
	ready()
	var events [8]syscall.Kevent_t
	for ctx.Err() == nil {
		if err := submit(nil, events[:]); err != nil || ctx.Err() != nil {
			return
		}
		notify()
	}
}
