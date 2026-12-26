package panel

import (
	"context"
	"runtime"
	"syscall"
)

// ReadDirectoryChangesW waits without polling or a helper process. The
// completion port carries only the constant key 0 (fits syscall's uint32).
func watchNative(ctx context.Context, root string, _ []string, ready, notify func()) {
	name, err := syscall.UTF16PtrFromString(root)
	if err != nil {
		return
	}
	const share = syscall.FILE_SHARE_READ | syscall.FILE_SHARE_WRITE | syscall.FILE_SHARE_DELETE
	const flags = syscall.FILE_FLAG_BACKUP_SEMANTICS | syscall.FILE_FLAG_OVERLAPPED
	h, err := syscall.CreateFile(name, syscall.FILE_LIST_DIRECTORY, share, nil, syscall.OPEN_EXISTING, flags, 0)
	if err != nil {
		return
	}
	defer syscall.CloseHandle(h)
	port, err := syscall.CreateIoCompletionPort(h, 0, 0, 1)
	if err != nil {
		return
	}
	defer syscall.CloseHandle(port)
	const mask = syscall.FILE_NOTIFY_CHANGE_FILE_NAME | syscall.FILE_NOTIFY_CHANGE_DIR_NAME | syscall.FILE_NOTIFY_CHANGE_LAST_WRITE | syscall.FILE_NOTIFY_CHANGE_SIZE
	var buf [8192]byte
	var ov syscall.Overlapped
	var pin runtime.Pinner
	pin.Pin(&buf[0])
	pin.Pin(&ov)
	defer pin.Unpin()
	for ctx.Err() == nil {
		ov = syscall.Overlapped{}
		err = syscall.ReadDirectoryChanges(h, &buf[0], uint32(len(buf)), true, mask, nil, &ov, 0)
		if err != nil && err != syscall.ERROR_IO_PENDING {
			return
		}
		ready()
		canceled := make(chan struct{})
		stop := context.AfterFunc(ctx, func() { syscall.CancelIoEx(h, &ov); close(canceled) })
		var n, key uint32
		var done *syscall.Overlapped
		err = syscall.GetQueuedCompletionStatus(port, &n, &key, &done, syscall.INFINITE)
		if !stop() {
			<-canceled
		}
		if err != nil || done != &ov {
			return
		}
		notify()
	}
}
