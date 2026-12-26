//go:build !windows

package fsx

import "syscall"

func IsAlive(pid int) bool {
	return pid > 0 && pid <= 1<<31-1 && syscall.Kill(pid, 0) != syscall.ESRCH
}
