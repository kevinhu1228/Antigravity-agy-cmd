package fsx

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

var ErrLockTimeout = errors.New("file is busy (lock timeout)")

func Token() string {
	var data [12]byte
	rand.Read(data[:])
	return hex.EncodeToString(data[:])
}

// WindowsSharingError reports a Windows access or file-sharing conflict.
func WindowsSharingError(err error) bool {
	return runtime.GOOS == "windows" && (errors.Is(err, os.ErrPermission) || errors.Is(err, syscall.Errno(32)) || errors.Is(err, syscall.Errno(33)))
}

// WriteAtomic never removes the previous file on a failed write or replacement.
func WriteAtomic(path string, data []byte) error {
	return writeAtomic(path, data, 0600)
}

// WriteExecutable stages execute permission before publishing the file.
func WriteExecutable(path string, data []byte) error {
	return writeAtomic(path, data, 0700)
}

func writeAtomic(path string, data []byte, mode os.FileMode) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, "."+filepath.Base(path)+".*.tmp")
	if err != nil {
		return err
	}
	name := f.Name()
	defer func() {
		if name != "" {
			os.Remove(name)
		}
	}()
	_, err = f.Write(data)
	if err == nil && mode != 0600 && runtime.GOOS != "windows" {
		err = f.Chmod(mode)
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	for i := 1; ; i++ {
		err = os.Rename(name, path)
		if err == nil {
			name = ""
			return nil
		}
		if i >= 8 || !WindowsSharingError(err) {
			return err
		}
		time.Sleep(time.Duration(i) * 10 * time.Millisecond)
	}
}

type owner struct {
	PID       int    `json:"pid"`
	Token     string `json:"token"`
	Timestamp int64  `json:"ts"`
}

// OpenRetry handles short Windows file-sharing conflicts without retrying writes.
func OpenRetry(path string, flags int, perm os.FileMode) (*os.File, error) {
	for attempt := 1; ; attempt++ {
		f, err := os.OpenFile(path, flags, perm)
		if err == nil || attempt >= 4 || !WindowsSharingError(err) {
			return f, err
		}
		time.Sleep(time.Duration(attempt) * 8 * time.Millisecond)
	}
}
func ReadFileRetry(path string) ([]byte, error) {
	f, err := OpenRetry(path, os.O_RDONLY, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(f)
}

func readOwner(path string) (owner, error) {
	b, err := ReadFileRetry(path)
	if err != nil {
		return owner{}, err
	}
	var o owner
	if json.Unmarshal(bytes.TrimPrefix(b, []byte("\xef\xbb\xbf")), &o) != nil {
		// A malformed token or timestamp must not hide a readable live PID.
		return owner{PID: o.PID}, nil
	}
	return o, nil
}

type staleLock struct {
	owner
	file os.FileInfo
}

func abandoned(path string, stale, grace time.Duration) (staleLock, bool) {
	st, err := os.Lstat(path)
	if err != nil || !st.Mode().IsRegular() || time.Since(st.ModTime()) < grace {
		return staleLock{}, false
	}
	o, err := readOwner(path)
	if err != nil {
		return staleLock{}, false
	}
	if o.PID > 0 {
		return staleLock{o, st}, !IsAlive(o.PID)
	}
	return staleLock{o, st}, time.Since(st.ModTime()) > stale
}

// Verify identity before and after moving, including tokenless legacy files.
// Link never overwrites a successor. Preserve the moved file if restore fails.
func retire(path string, expected staleLock, stale, grace time.Duration) bool {
	same := func(name string) bool {
		cur, ok := abandoned(name, stale, grace)
		return ok && expected.owner == cur.owner && os.SameFile(expected.file, cur.file)
	}
	moved := path + ".reclaim." + strconv.Itoa(os.Getpid()) + "." + Token() + ".tmp"
	if !same(path) || os.Rename(path, moved) != nil {
		return false
	}
	if same(moved) && os.Remove(moved) == nil {
		return true
	}
	if os.Link(moved, path) == nil {
		_ = os.Remove(moved)
	}
	return false
}

func createLock(path, token string) error {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	err = json.NewEncoder(f).Encode(owner{os.Getpid(), token, time.Now().UnixMilli()})
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		_ = os.Remove(path)
	}
	return err
}

// Reclaim shares the JS guard protocol. Never age out a live owner.
func Reclaim(path string, stale, grace time.Duration) bool {
	expected, ok := abandoned(path, stale, grace)
	if !ok {
		return false
	}
	guard, token := path+".reclaim.lock", Token()
	retryUnlock(guard)
	if err := createLock(guard, token); err != nil {
		if !errors.Is(err, os.ErrExist) {
			return false
		}
		const expiry = 5 * time.Second
		old, ok := abandoned(guard, expiry, 0)
		if !ok || !retire(guard, old, expiry, 0) || createLock(guard, token) != nil {
			return false
		}
	}
	defer unlock(guard, token)
	return retire(path, expected, stale, grace)
}

// Only completed callbacks can enqueue a release. Never use PID alone or
// turn a successful commit into a failed write when cleanup is deferred.
var pendingUnlocks sync.Map // path -> token

func retryUnlock(path string) {
	if token, ok := pendingUnlocks.LoadAndDelete(path); ok {
		if err := release(path, token.(string)); err != nil {
			pendingUnlocks.LoadOrStore(path, token)
		}
	}
}

func unlock(path, token string) {
	if err := release(path, token); err != nil {
		pendingUnlocks.Store(path, token)
		log.Printf("lock release deferred (%s): %v", filepath.Base(path), errors.Unwrap(err))
		// Give other processes a chance even if this panel stays idle. Later
		// acquisitions also retry, without starting another timer.
		time.AfterFunc(time.Second, func() { retryUnlock(path) })
	}
}

func release(path, token string) error {
	for i := 1; ; i++ {
		o, err := readOwner(path)
		if err == nil {
			if o.Token != token {
				return nil
			}
			err = os.Remove(path)
		}
		if err == nil || errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if i >= 6 || !WindowsSharingError(err) {
			return err
		}
		time.Sleep(time.Duration(i) * 8 * time.Millisecond)
	}
}

// WithLock uses the same JSON lock as the JavaScript CLI and panel. Callers
// pass an already-locked transaction to nested operations instead of relying
// on process-wide reentrancy, which would allow concurrent goroutines in.
func WithLock(path string, wait, stale time.Duration, fn func() error) error {
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	token := Token()
	deadline := time.Now().Add(wait)
	grace := 100 * time.Millisecond
	if strings.HasSuffix(path, "-update.lock") {
		grace = 200 * time.Millisecond
	}
	for {
		retryUnlock(path)
		err := createLock(path, token)
		if err == nil {
			defer unlock(path, token)
			return fn()
		}
		if errors.Is(err, os.ErrExist) {
			if Reclaim(path, stale, grace) {
				continue
			}
		} else if !WindowsSharingError(err) {
			return err
		}
		remaining := time.Until(deadline)
		if remaining <= 0 {
			return ErrLockTimeout
		}
		time.Sleep(min(remaining, 8*time.Millisecond))
	}
}
