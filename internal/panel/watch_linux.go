package panel

import (
	"context"
	"os"
	"path/filepath"
	"syscall"
)

func watchNative(ctx context.Context, _ string, files []string, ready, notify func()) {
	fd, err := syscall.InotifyInit1(syscall.IN_NONBLOCK | syscall.IN_CLOEXEC)
	if err != nil {
		return
	}
	file := os.NewFile(uintptr(fd), "panel-inotify")
	defer file.Close()
	const mask = syscall.IN_CREATE | syscall.IN_DELETE | syscall.IN_MOVED_TO | syscall.IN_MOVED_FROM | syscall.IN_CLOSE_WRITE | syscall.IN_MOVE_SELF
	for _, path := range files {
		if _, err := syscall.InotifyAddWatch(fd, filepath.Dir(path), mask); err != nil {
			return
		}
	}
	stop := context.AfterFunc(ctx, func() { file.Close() })
	defer stop()
	ready()
	var buf [8192]byte
	for ctx.Err() == nil {
		if _, err := file.Read(buf[:]); err != nil {
			return
		}
		notify()
	}
}
