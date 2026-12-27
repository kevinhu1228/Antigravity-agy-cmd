package update

import (
	"encoding/binary"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"

	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
)

const platformID = runtime.GOOS + "-" + runtime.GOARCH

func nativeRel() string             { return fsx.NativeRel() }
func NativePath(root string) string { return fsx.NativePath(root) }

func isNative(root string) bool {
	if root == "" {
		return false
	}
	if _, err := os.Lstat(NativePath(root)); err == nil {
		return true
	}
	// Preserve the installed variant even if the executable is currently
	// unavailable; never select a universal archive as an automatic fallback.
	return Bundle(root).RequiresNative()
}

func (m Manifest) RequiresNative() bool {
	for _, name := range m.RequiredFiles {
		if name == "hooks/agy-cmd.exe" || name == "hooks/agy-cmd" {
			return true
		}
	}
	return false
}

// Target check, not a trust decision. The release digest and signature are
// verified before extraction. These six targets use little-endian 64-bit images.
func nativeImage(b []byte) bool {
	if len(b) < 64 || (runtime.GOARCH != "amd64" && runtime.GOARCH != "arm64") {
		return false
	}
	le := binary.LittleEndian
	arm := runtime.GOARCH == "arm64"
	switch runtime.GOOS {
	case "windows":
		offset := int64(le.Uint32(b[60:]))
		if string(b[:2]) != "MZ" || offset < 64 || offset+24 > int64(len(b)) || string(b[offset:offset+4]) != "PE\x00\x00" {
			return false
		}
		machine := le.Uint16(b[offset+4:])
		return !arm && machine == 0x8664 || arm && machine == 0xaa64
	case "darwin":
		cpu := le.Uint32(b[4:])
		return le.Uint32(b) == 0xfeedfacf && (!arm && cpu == 0x1000007 || arm && cpu == 0x100000c)
	case "linux":
		machine := le.Uint16(b[18:])
		return string(b[:6]) == "\x7fELF\x02\x01" && (!arm && machine == 62 || arm && machine == 183)
	}
	return false
}

func hasControl(s string) bool {
	return strings.IndexFunc(s, func(r rune) bool { return r < 32 }) >= 0
}

func driveAbsolute(s string) bool {
	return len(s) >= 3 && (s[0] >= 'A' && s[0] <= 'Z' || s[0] >= 'a' && s[0] <= 'z') && s[1] == ':' && (s[2] == '/' || s[2] == '\\')
}

func PinnedNode(s string) bool {
	if s == "" || hasControl(s) {
		return false
	}
	if driveAbsolute(s) {
		return strings.EqualFold(path.Base(strings.ReplaceAll(s, `\`, "/")), "node.exe")
	}
	return strings.HasPrefix(s, "/") && !strings.HasPrefix(s, "//") && path.Base(s) == "node"
}

func safeRoot(root string) bool {
	if hasControl(root) {
		return false
	}
	if runtime.GOOS == "windows" {
		return driveAbsolute(root) && !strings.ContainsAny(root, "\"%!")
	}
	return strings.HasPrefix(root, "/") && !strings.HasPrefix(root, "//")
}

func quoted(p string) string {
	if runtime.GOOS == "windows" {
		return `"` + p + `"`
	}
	return "'" + strings.ReplaceAll(p, "'", "'\\''") + "'"
}

// PinHooks preserves the handler structure, timeouts, matchers and every
// metadata field. A malformed handler prevents the entire five-hook rewrite.
func PinHooks(raw []byte, root string) []byte {
	result, _ := renderHooks(raw, root, isNative(root))
	return result
}

var handlerTail = sync.OnceValue(func() *regexp.Regexp {
	return regexp.MustCompile(`\s+(\w+)\s+([A-Za-z0-9_.-]+\.mjs)\s*$`)
})

func renderHooks(raw []byte, root string, native bool) ([]byte, bool) {
	return bindHooks(raw, root, native, nil, root)
}

func bindHooks(raw []byte, root string, native bool, selected map[string][]byte, localSource string) ([]byte, bool) {
	var doc map[string]any
	if decode(raw, &doc) != nil {
		return raw, false
	}
	spec, _ := doc["agy-cmd-router"].(map[string]any)
	rewrite := func(h any, event string) bool {
		handler, _ := h.(map[string]any)
		cmd, _ := handler["command"].(string)
		if native && strings.HasSuffix(cmd, " hook "+event) {
			if selected != nil && (!safeRoot(localSource) || cmd != quoted(NativePath(localSource))+" hook "+event) {
				return false
			}
			handler["command"] = quoted(NativePath(root)) + " hook " + event
			return true
		}
		m := handlerTail().FindStringSubmatch(cmd)
		if m == nil || m[1] != event || strings.EqualFold(m[2], "bootstrap.mjs") || strings.Contains(m[2], "..") {
			return false
		}
		if selected != nil && len(selected["hooks/"+m[2]]) == 0 {
			return false
		}
		if native {
			handler["command"] = quoted(NativePath(root)) + " hook " + event
		} else {
			handler["command"] = "node " + quoted(filepath.Join(root, "hooks", "bootstrap.mjs")) + " " + event + " " + m[2]
		}
		return true
	}
	for _, event := range []string{"SessionStart", "PreInvocation", "PreToolUse", "PostToolUse", "Stop"} {
		rawList, exists := spec[event]
		if event == "PreToolUse" && !native && !exists {
			continue
		}
		list, _ := rawList.([]any)
		if len(list) == 0 {
			return raw, false
		}
		for _, item := range list {
			if event == "PreToolUse" || event == "PostToolUse" {
				group, _ := item.(map[string]any)
				handlers, _ := group["hooks"].([]any)
				if len(handlers) == 0 {
					return raw, false
				}
				for _, h := range handlers {
					if !rewrite(h, event) {
						return raw, false
					}
				}
			} else if !rewrite(item, event) {
				return raw, false
			}
		}
	}
	if !safeRoot(root) {
		return raw, true
	}
	return pretty(doc), true
}

func PinSidecar(raw []byte, root string) []byte {
	return renderSidecar(raw, root, isNative(root))
}

func renderSidecar(raw []byte, root string, native bool) []byte {
	var doc map[string]any
	if decode(raw, &doc) != nil || doc == nil {
		return raw
	}
	if native {
		doc["command"] = NativePath(root)
		doc["args"] = []string{"panel"}
	} else {
		installed, err := regularFile(root, sidecarPath)
		var current sidecar
		if err != nil || decode(installed, &current) != nil || !PinnedNode(current.Command) {
			return raw
		}
		doc["command"] = current.Command
	}
	return pretty(doc)
}
