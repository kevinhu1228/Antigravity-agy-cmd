package fsx

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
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
		return owner{}, nil
	}
	return o, nil
}

func abandoned(path string, stale, grace time.Duration) (owner, bool) {
	st, err := os.Lstat(path)
	if err != nil || !st.Mode().IsRegular() {
		return owner{}, false
	}
	age := time.Since(st.ModTime())
	if age < grace {
		return owner{}, false
	}
	o, err := readOwner(path)
	if err != nil {
		return owner{}, false
	}
	if o.PID > 0 {
		return o, !IsAlive(o.PID)
	}
	return o, age > stale
}

// Reclaim serializes competing reclaimers. An ordinary acquisition always starts with
// O_EXCL. Only a stale file needs a second claim and an ownership recheck.
func Reclaim(path string, stale, grace time.Duration) bool {
	expected, ok := abandoned(path, stale, grace)
	if !ok {
		return false
	}
	claim := path + ".reclaim.tmp"
	f, err := os.OpenFile(claim, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		if st, e := os.Lstat(claim); e == nil && time.Since(st.ModTime()) > time.Minute {
			os.Remove(claim)
		}
		return false
	}
	f.Close()
	defer os.Remove(claim)
	current, ok := abandoned(path, stale, grace)
	return ok && current == expected && os.Remove(path) == nil
}

// Check ownership again after every sharing violation: another writer may
// have acquired the same path in the meantime.
func unlock(path, token string) {
	for i := 1; ; i++ {
		o, err := readOwner(path)
		if err == nil {
			if o.Token != token {
				return
			}
			err = os.Remove(path)
		}
		if err == nil || i >= 6 || !WindowsSharingError(err) {
			return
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
	record, _ := json.Marshal(owner{os.Getpid(), token, time.Now().UnixMilli()})
	record = append(record, '\n')
	deadline := time.Now().Add(wait)
	grace := 100 * time.Millisecond
	if strings.HasSuffix(path, "-update.lock") {
		grace = 200 * time.Millisecond
	}
	for {
		f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0600)
		if err == nil {
			_, err = f.Write(record)
			if closeErr := f.Close(); err == nil {
				err = closeErr
			}
			if err != nil {
				os.Remove(path)
				return err
			}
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
