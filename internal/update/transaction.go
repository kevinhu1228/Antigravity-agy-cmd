package update

import (
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
)

type transaction struct {
	root, work string
	record     marker
	plan       journal
	dirs       []string
	move       func(string, string) error
}

func newTransaction(root, previous, target string) *transaction {
	return &transaction{
		root: root, move: rename,
		record: marker{
			SchemaVersion: 2, Token: fsx.Token(), PID: os.Getpid(), Source: "go",
			Previous: previous, Target: target, Journal: journalFile,
		},
	}
}

func retry(fn func() error) error {
	for n := 1; ; n++ {
		err := fn()
		if err == nil || runtime.GOOS != "windows" || n >= 5 || (Reason(err) != "locked" && Reason(err) != "permission") {
			return err
		}
		time.Sleep(time.Duration(n) * 12 * time.Millisecond)
	}
}

func rename(a, b string) error { return retry(func() error { return os.Rename(a, b) }) }
func remove(p string) error    { return retry(func() error { return os.Remove(p) }) }

func (tx *transaction) transfer(from, to string) error {
	if err := os.MkdirAll(filepath.Dir(to), 0755); err != nil {
		return err
	}
	return tx.move(from, to)
}

// Copy via a same-directory temporary so a short write never turns into a
// seemingly complete backup. Keep the executable mode on POSIX.
func copyAtomic(from, to string) error {
	info, err := os.Lstat(from)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return problem("pathConflict")
	}
	src, err := os.Open(from)
	if err != nil {
		return err
	}
	defer src.Close()
	if err = os.MkdirAll(filepath.Dir(to), 0755); err != nil {
		return err
	}
	out, err := os.CreateTemp(filepath.Dir(to), ".restore-*.tmp")
	if err != nil {
		return err
	}
	tmp := out.Name()
	defer os.Remove(tmp)
	_, err = io.Copy(out, src)
	if err == nil && runtime.GOOS != "windows" {
		err = out.Chmod(info.Mode().Perm())
	}
	if closeErr := out.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return rename(tmp, to)
}

func checkDirectory(dir string) error {
	info, err := os.Lstat(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return problem("pathConflict")
	}
	return nil
}

func checkParents(root, rel string) error {
	parts := strings.Split(rel, "/")
	current := root
	for _, part := range parts[:len(parts)-1] {
		current = filepath.Join(current, part)
		if err := checkDirectory(current); err != nil {
			return err
		}
	}
	return nil
}

func exists(p string) bool {
	_, err := os.Lstat(p)
	return !errors.Is(err, fs.ErrNotExist)
}

func samePath(a, b string) bool {
	if runtime.GOOS == "windows" {
		return strings.EqualFold(a, b)
	}
	return a == b
}

func key(rel string) string {
	if runtime.GOOS == "windows" || runtime.GOOS == "darwin" {
		return strings.ToLower(rel)
	}
	return rel
}

func installedVersion(root string) string {
	raw, err := regularFile(root, "plugin.json")
	var info identity
	if err != nil || decode(raw, &info) != nil {
		return ""
	}
	if normalized := NormalizeVersion(info.Version); normalized != "" {
		return normalized
	}
	return info.Version
}

func (tx *transaction) isTail(rel string) bool {
	if tx.plan.Source == "go" && (rel == "hooks.json" || rel == sidecarPath || runtime.GOOS != "windows" && rel == nativeRel()) {
		return true
	}
	return slices.Contains(bootstrapFiles[:], rel)
}

func (tx *transaction) makePlan(files map[string][]byte, patchOnly bool) error {
	m := minimum()
	selected := make(map[string]bool, len(files))
	plan := journal{
		SchemaVersion: 2, Token: tx.record.Token, Source: tx.record.Source,
		Previous: tx.record.Previous, Target: tx.record.Target,
		Fresh:   !exists(filepath.Join(tx.root, "plugin.json")),
		Existed: []string{}, Obsolete: []string{},
	}
	tail := append([]string{nativeRel(), "hooks.json", sidecarPath}, m.ReplaceTailFiles...)
	for _, rel := range slices.Sorted(maps.Keys(files)) {
		if selected[key(rel)] {
			return problem("pathConflict")
		}
		selected[key(rel)] = true
		if !slices.Contains(tail, rel) {
			plan.Ordered = append(plan.Ordered, rel)
		}
		if err := checkParents(tx.root, rel); err != nil {
			return err
		}
		info, err := os.Lstat(filepath.Join(tx.root, rel))
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() {
			return problem("pathConflict")
		}
		plan.Existed = append(plan.Existed, rel)
	}
	// Bind launchers only after their targets exist, with plugin.json last.
	for _, rel := range tail {
		if _, ok := files[rel]; ok {
			plan.Ordered = append(plan.Ordered, rel)
		}
	}
	if !patchOnly {
		err := filepath.WalkDir(tx.root, func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if p == tx.root {
				return nil
			}
			rel, err := filepath.Rel(tx.root, p)
			if err != nil {
				return err
			}
			rel = filepath.ToSlash(rel)
			if d.IsDir() {
				tx.dirs = append(tx.dirs, rel)
				return nil
			}
			if !safeRel(rel) {
				return problem("pathConflict")
			}
			if !m.preserve(rel) && !selected[key(rel)] {
				plan.Obsolete = append(plan.Obsolete, rel)
			}
			return nil
		})
		if err != nil {
			return err
		}
	}
	tx.plan = plan
	return nil
}

func (tx *transaction) stage(files map[string][]byte) error {
	if err := os.MkdirAll(filepath.Dir(tx.root), 0755); err != nil {
		return err
	}
	work, err := os.MkdirTemp(filepath.Dir(tx.root), workPrefix)
	if err != nil {
		return err
	}
	tx.work = work
	tx.record.WorkName = filepath.Base(work)
	for rel, b := range files {
		if !safeRel(rel) {
			return badArchive
		}
		p := filepath.Join(work, "next", rel)
		if err := os.MkdirAll(filepath.Dir(p), 0755); err != nil {
			return failed(err, "stage", rel, false)
		}
		mode := fs.FileMode(0644)
		if rel == nativeRel() || strings.HasSuffix(rel, ".sh") || len(b) >= 2 && string(b[:2]) == "#!" {
			mode = 0755
		}
		if err := os.WriteFile(p, b, mode); err != nil {
			return failed(err, "stage", rel, false)
		}
	}
	return nil
}

func (tx *transaction) cleanup() error {
	if tx.work != "" && sibling(tx.root, filepath.Base(tx.work)) == tx.work {
		return os.RemoveAll(tx.work)
	}
	return nil
}

func (tx *transaction) replace(rel string) error {
	live := filepath.Join(tx.root, rel)
	if slices.Contains(tx.plan.Existed, rel) {
		prev := filepath.Join(tx.work, "backup", "prev", rel)
		if tx.isTail(rel) {
			if err := copyAtomic(live, prev); err != nil {
				return err
			}
		} else if err := tx.transfer(live, prev); err != nil {
			return err
		}
	}
	return tx.transfer(filepath.Join(tx.work, "next", rel), live)
}

func (tx *transaction) commit() (string, error) {
	for _, rel := range tx.plan.Ordered {
		if err := tx.replace(rel); err != nil {
			return rel, err
		}
	}
	for _, rel := range tx.plan.Obsolete {
		if err := tx.transfer(filepath.Join(tx.root, rel), filepath.Join(tx.work, "backup", "obsolete", rel)); err != nil {
			return rel, err
		}
	}
	if !owned(tx.root, tx.record) {
		return MarkerName, problem("busy")
	}
	// Reverse WalkDir order so children go first. Include the directory
	// itself in the link check. Rmdir cannot unlink a newly created file.
	for _, dir := range slices.Backward(tx.dirs) {
		if checkParents(tx.root, dir+"/") == nil {
			_ = syscall.Rmdir(filepath.Join(tx.root, dir))
		}
	}
	tx.record.Phase = "committed"
	return MarkerName, writeMarker(tx.root, tx.record)
}

// All mutations from journal creation through cleanup are under the same lock.
// Node clients also honor the marker while their own lock is released.
// patchOnly updates entrypoints in-place, leaving every other file untouched.
func (tx *transaction) apply(files map[string][]byte, patchOnly bool) error {
	if len(files) == 0 {
		return nil
	}
	keep := false
	defer func() {
		if !keep {
			_ = tx.cleanup()
		}
	}()
	if err := tx.stage(files); err != nil {
		return err
	}
	return withLock(tx.root, func() error {
		if err := guardTarget(tx.root); err != nil {
			return err
		}
		if _, err := recoverLocked(tx.root); err != nil {
			return err
		}
		if err := guardIdentity(tx.root, ""); err != nil {
			return err
		}
		if installedVersion(tx.root) != tx.record.Previous {
			return problem("releaseChanged")
		}
		if !patchOnly && files[nativeRel()] == nil && isNative(tx.root) {
			return problem("noVerifiedAsset")
		}
		if err := os.MkdirAll(tx.root, 0755); err != nil {
			return err
		}
		if err := tx.makePlan(files, patchOnly); err != nil {
			return err
		}
		data, err := json.Marshal(tx.plan)
		if err != nil {
			return err
		}
		if err = fsx.WriteAtomic(filepath.Join(tx.work, journalFile), data); err != nil {
			return err
		}
		// Staging never mutates the live plugin. Publish the first marker only
		// when a complete rollback plan exists, before the first live change.
		tx.record.StartedAt = time.Now().UnixMilli()
		tx.record.Phase = "replacing"
		if err = writeMarker(tx.root, tx.record); err != nil {
			return err
		}
		// From this point the published marker owns cleanup on every path.
		keep = true
		rel, err := tx.commit()
		if err != nil {
			if !owned(tx.root, tx.record) {
				return failed(err, "rollback", rel, false)
			}
			if undoErr := tx.rollback(); undoErr != nil {
				markRecovery(tx.root, tx.record)
				return undoErr
			}
			if removeErr := tx.finishRollback(); removeErr != nil {
				return failed(removeErr, "rollback", MarkerName, false)
			}
			return failed(err, "replace", rel, true)
		}
		if deferred, err := finishMarked(tx.root, tx.record); !deferred && err != nil {
			return failed(err, "replace", MarkerName, false)
		}
		return nil
	})
}
