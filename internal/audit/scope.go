package audit

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

func FormatRedPhaseFileFingerprint(f Object) string {
	if f == nil {
		return ""
	}
	label := p.Field(f, "label", "path")
	s := p.Obj(f["summary"])
	before, after := p.Int(s["beforeAsserts"]), p.Int(s["afterAsserts"])
	added, removed := p.Int(s["addedLines"]), p.Int(s["removedLines"])
	if f["writeMode"] == "overwrite" {
		label += "：全量覆写"
	} else if added > 0 || removed > 0 {
		label += fmt.Sprintf("：+%d/-%d 行", added, removed)
	} else {
		return label
	}
	if before > 0 || after > 0 {
		label += fmt.Sprintf("，断言 %d→%d", before, after)
	}
	return label
}

func enclosingRoot(resolved string, roots []string) string {
	root := ""
	for _, dir := range roots {
		if len(dir) > len(root) && Inside(dir, resolved) {
			root = dir
		}
	}
	return root
}

func scopeFor(name string, roots []string) string {
	resolved := hostAbsolute(name)
	if resolved == "" {
		return ""
	}
	root := enclosingRoot(resolved, roots)
	if root == "" {
		return ""
	}
	dir := filepath.Dir(resolved)
	if st, err := os.Stat(resolved); err == nil && st.IsDir() {
		dir = resolved
	}
	for Inside(root, dir) && PathKey(dir) != PathKey(root) {
		for _, marker := range []string{".git", "package.json", "go.mod", "Cargo.toml", "pyproject.toml", "setup.cfg"} {
			if _, err := os.Stat(filepath.Join(dir, marker)); err == nil {
				return dir
			}
		}
		if filepath.Dir(dir) == dir {
			break
		}
		dir = filepath.Dir(dir)
	}
	return root
}

// A failure can be ignored only when every affected file is known to be in a
// separate repository. An unresolved scope keeps the red-phase guard active.
func IsTargetFilesInRedPhaseScope(files, dirs, roots any) bool {
	targets := p.List(files)
	if len(targets) == 0 {
		return false
	}
	allowed := workspaceRoots(roots)
	if len(p.List(dirs)) == 0 || len(allowed) == 0 {
		return true
	}
	failures := map[string]string{}
	for _, failure := range asStrings(dirs) {
		dir := strings.TrimSpace(failure)
		scope := scopeFor(dir, allowed)
		if scope == "" {
			return true
		}
		failures[dir] = scope
	}
	for _, v := range targets {
		abs := raw(p.Obj(v)["absPath"])
		scope := scopeFor(abs, allowed)
		if scope == "" {
			return true
		}
		for dir, failed := range failures {
			if Inside(dir, abs) || Inside(failed, scope) || Inside(scope, failed) {
				return true
			}
		}
	}
	return false
}
