package admin

import (
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/zou172866/Antigravity-agy-cmd/internal/update"
)

func TestRecoveryCommandUsesExistingEntrypoint(t *testing.T) {
	h := tempCLI(t)
	plugin := filepath.Join(h.cfg, "plugins", pluginName)
	fallback := RecoveryCommand(plugin, h.cfg)
	if !strings.HasPrefix(fallback, "node \"") || !strings.Contains(fallback, "setup-auto-router.mjs\" --install --config-dir \"") {
		t.Fatal(fallback)
	}
	exe := update.NativePath(plugin)
	write(t, exe, "native")
	native := RecoveryCommand(plugin, h.cfg)
	want := "\"" + exe + "\" --install --config-dir \""
	if runtime.GOOS == "windows" {
		want = "& " + want
	}
	if !strings.HasPrefix(native, want) {
		t.Fatal(native)
	}
	if got := RecoveryCommand(plugin, filepath.Join(filepath.Dir(h.cfg), ".gemini", "config")); strings.Contains(got, "--config-dir") {
		t.Fatal(got)
	}
}
