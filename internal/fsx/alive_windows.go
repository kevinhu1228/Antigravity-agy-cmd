package fsx

import (
	"syscall"
)

// Inaccessible processes are possible owners. Never steal on access denied.
func IsAlive(pid int) bool {
	if pid <= 0 || uint64(pid) > 1<<32-1 {
		return false
	}
	const queryLimitedInformation = 0x1000
	h, err := syscall.OpenProcess(queryLimitedInformation, false, uint32(pid))
	if err != nil {
		return err != syscall.Errno(87)
	} // ERROR_INVALID_PARAMETER: no such PID
	defer syscall.CloseHandle(h)
	var code uint32
	return syscall.GetExitCodeProcess(h, &code) != nil || code == 259
}
