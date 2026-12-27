//go:build !windows

package fsx

import "syscall"

func IsAlive(pid int) bool {
	if pid <= 0 || pid > 1<<31-1 {
		return false
	}
	for {
		if err := syscall.Kill(pid, 0); err != syscall.EINTR {
			return err != syscall.ESRCH
		}
	}
}
