// Package fsx shares paths and the on-disk locking protocol with v2 clients.
package fsx

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

func absolute(value string) string {
	if v := strings.TrimSpace(value); filepath.IsAbs(v) {
		return filepath.Clean(v)
	}
	return ""
}

func ConfigDir() string {
	for _, k := range []string{"ANTIGRAVITY_CONFIG_DIR", "GEMINI_CONFIG_DIR"} {
		if s := absolute(os.Getenv(k)); s != "" {
			return s
		}
	}
	if s := absolute(os.Getenv("ANTIGRAVITY_GEMINI_DIR")); s != "" {
		return filepath.Join(s, "config")
	}
	if s := absolute(os.Getenv("GEMINI_HOME")); s != "" {
		direct := filepath.Join(s, "config")
		if strings.EqualFold(filepath.Base(s), ".gemini") {
			return direct
		}
		nested := filepath.Join(s, ".gemini", "config")
		if st, e := os.Stat(direct); e == nil && st.IsDir() {
			if _, e = os.Stat(nested); os.IsNotExist(e) {
				return direct
			}
		}
		return nested
	}
	a, b := os.Getenv("HOME"), os.Getenv("USERPROFILE")
	if runtime.GOOS == "windows" {
		a, b = b, a
	}
	home, _ := os.UserHomeDir()
	for _, s := range []string{a, b, home, os.TempDir()} {
		if d := absolute(s); d != "" {
			return filepath.Join(d, ".gemini", "config")
		}
	}
	return ""
}

func StateDir() string {
	for _, k := range []string{"AGY_CMD_STATE_DIR", "PLUGIN_DATA"} {
		v := strings.TrimSpace(os.Getenv(k))
		if v == "" {
			continue
		}
		d, e := filepath.Abs(v)
		if e != nil {
			continue
		}
		parent := filepath.Dir(d)
		if k == "PLUGIN_DATA" && strings.EqualFold(filepath.Base(parent), "plugin_data") && !strings.EqualFold(filepath.Base(d), "agy-cmd") {
			return filepath.Join(parent, "agy-cmd")
		}
		return d
	}
	d := absolute(os.Getenv("ANTIGRAVITY_GEMINI_DIR"))
	if d == "" {
		d = absolute(os.Getenv("GEMINI_HOME"))
		if d == "" {
			h, e := os.UserHomeDir()
			if e != nil || !filepath.IsAbs(h) {
				return filepath.Join(os.TempDir(), "agy-cmd-state")
			}
			d = filepath.Join(h, ".gemini")
		} else if !strings.EqualFold(filepath.Base(d), ".gemini") {
			d = filepath.Join(d, ".gemini")
		}
	}
	return filepath.Join(d, "antigravity", "plugin_data", "agy-cmd")
}

// NativeRel names the one executable shipped in a platform bundle.
func NativeRel() string {
	if runtime.GOOS == "windows" {
		return "hooks/agy-cmd.exe"
	}
	return "hooks/agy-cmd"
}

func NativePath(root string) string {
	if root == "" {
		return ""
	}
	p, err := filepath.Abs(filepath.Join(root, filepath.FromSlash(NativeRel())))
	if err != nil {
		return ""
	}
	return p
}

// DisplayPath quotes a CLI argument for a copyable command, never for execution.
func DisplayPath(path string) string {
	if runtime.GOOS == "windows" && strings.ContainsAny(path, "$\x60") {
		return "'" + strings.ReplaceAll(path, "'", "''") + "'"
	}
	if runtime.GOOS != "windows" {
		path = strings.NewReplacer("\\", "\\\\", "\"", "\\\"", "$", "\\$", "\x60", "\\\x60").Replace(path)
	}
	return "\"" + path + "\""
}

// RouterCommand keeps legacy instructions available during incomplete updates.
func RouterCommand(root string) string {
	native := NativePath(root)
	if st, err := os.Lstat(native); err == nil && st.Mode().IsRegular() && st.Size() > 0 {
		// PowerShell treats a quoted executable without & as a string.
		if runtime.GOOS == "windows" {
			return "& " + DisplayPath(native)
		}
		return DisplayPath(native)
	}
	return "node " + DisplayPath(filepath.Join(root, "skills", "agy-cmd", "scripts", "setup-auto-router.mjs"))
}

// NativeProgram returns the running program only if it is the requested
// bundle's own entrypoint (or a standalone copy). Never execute or copy a
// binary discovered in the current directory or in a development override.
func NativeProgram(root string) string {
	exe, err := os.Executable()
	if root == "" || err != nil || filepath.Base(exe) != filepath.Base(NativeRel()) {
		return ""
	}
	info, err := os.Stat(exe)
	if err != nil || !info.Mode().IsRegular() {
		return ""
	}
	for _, name := range []string{NativePath(root), filepath.Join(root, filepath.Base(exe))} {
		if entry, e := os.Lstat(name); e == nil && entry.Mode().IsRegular() && os.SameFile(entry, info) {
			return exe
		}
	}
	return ""
}
