package update

import (
	"errors"
	"io/fs"
	"runtime"
	"syscall"
)

type problem string

func (p problem) Error() string { return string(p) }

// Reason is the stable panel/CLI error name, never a host path.
func Reason(err error) string {
	if err == nil {
		return ""
	}
	var failure *fileFailure
	if errors.As(err, &failure) {
		return failure.reason
	}
	var p problem
	if errors.As(err, &p) {
		return string(p)
	}
	switch osCode(err) {
	case "EBUSY", "EPERM", "ETXTBSY":
		return "locked"
	case "EACCES":
		return "permission"
	}
	return "install"
}

func osCode(err error) string {
	switch {
	case errors.Is(err, syscall.EPERM):
		return "EPERM"
	case errors.Is(err, syscall.EBUSY):
		return "EBUSY"
	case errors.Is(err, syscall.ETXTBSY):
		return "ETXTBSY"
	case runtime.GOOS == "windows" && (errors.Is(err, syscall.Errno(32)) || errors.Is(err, syscall.Errno(33))):
		return "EBUSY"
	case errors.Is(err, fs.ErrPermission):
		return "EACCES"
	case errors.Is(err, fs.ErrNotExist):
		return "ENOENT"
	case errors.Is(err, fs.ErrExist):
		return "EEXIST"
	case errors.Is(err, syscall.ENOSPC):
		return "ENOSPC"
	case errors.Is(err, syscall.EIO):
		return "EIO"
	}
	return ""
}

type Diagnostics struct {
	Step     string `json:"step"`
	Path     string `json:"path,omitempty"`
	Code     string `json:"code,omitempty"`
	Restored bool   `json:"restored,omitempty"`
}

type fileFailure struct {
	reason  string
	details Diagnostics
	cause   error
}

func (f *fileFailure) Error() string { return f.reason + ": " + f.details.Path + " " + f.details.Code }
func (f *fileFailure) Unwrap() error { return f.cause }

func failed(err error, step, rel string, restored bool) error {
	reason := Reason(err)
	if step == "rollback" {
		reason = "recovery"
	}
	return &fileFailure{reason, Diagnostics{Step: step, Path: rel, Code: osCode(err), Restored: restored}, err}
}

func diagnostics(err error, step string) *Diagnostics {
	var failure *fileFailure
	if errors.As(err, &failure) {
		return &failure.details
	}
	return &Diagnostics{Step: step, Code: osCode(err)}
}
