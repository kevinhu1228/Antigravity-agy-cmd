package admin

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
	"github.com/zou172866/Antigravity-agy-cmd/internal/update"
)

// RecoveryCommand is displayed, never executed. The portable installer
// refuses to overwrite a native slot if its required program is missing.
func RecoveryCommand(root, cfg string) string {
	command := fsx.RouterCommand(root)
	if strings.HasPrefix(command, "node ") && update.Bundle(root).RequiresNative() {
		return ""
	}
	command += " --install"
	home, _ := os.UserHomeDir()
	if cfg != "" && !same(cfg, filepath.Join(home, ".gemini", "config")) {
		command += " --config-dir " + fsx.DisplayPath(cfg)
	}
	return command
}
