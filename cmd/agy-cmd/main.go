// Command agy-cmd is the sole native entry point. The host starts a short-lived
// process for a hook. Only the panel and an explicitly requested MCP use a loop.
package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/admin"
	"github.com/zou172866/Antigravity-agy-cmd/internal/hook"
	"github.com/zou172866/Antigravity-agy-cmd/internal/mcp"
	"github.com/zou172866/Antigravity-agy-cmd/internal/panel"
)

func bundleRoot() string {
	exe, _ := os.Executable()
	if real, err := filepath.EvalSymlinks(exe); err == nil {
		exe = real
	}
	dir := filepath.Dir(exe)
	if strings.EqualFold(filepath.Base(dir), "hooks") {
		return filepath.Dir(dir)
	}
	// A development build can live outside its bundle. Never trust a tool's cwd.
	for _, key := range []string{"AGY_CMD_DEV_ROOT", "PLUGIN_ROOT", "AGY_PLUGIN_ROOT"} {
		if v := strings.TrimSpace(os.Getenv(key)); filepath.IsAbs(v) {
			return filepath.Clean(v)
		}
	}
	return dir
}

func run(args []string) int {
	root := bundleRoot()
	if len(args) > 0 {
		switch args[0] {
		case "installer":
			return installer(root, args[1:], os.Stdout, os.Stderr)
		case "panel":
			return panel.Run(root, args[1:], os.Stdin, os.Stdout, os.Stderr)
		case "mcp":
			return mcp.Run(root, args[1:], os.Stdin, os.Stdout, os.Stderr, panel.DispatchFor(root))
		case "hook":
			if len(args) != 2 || !hook.Valid(args[1]) {
				fmt.Fprintln(os.Stderr, "usage: agy-cmd hook <event>")
				return 2
			}
			if err := hook.Serve(args[1], root, os.Stdin, os.Stdout); err != nil {
				return 1
			}
			return 0
		}
	}
	return admin.Run(root, args, os.Stdout, os.Stderr)
}
func main() { os.Exit(run(os.Args[1:])) }
