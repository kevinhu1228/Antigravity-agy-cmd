package main

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/admin"
	"github.com/zou172866/Antigravity-agy-cmd/internal/update"
)

// Separate only the bootstrap operands. The management CLI remains the single
// parser for settings, modes and target directories.
func installArgs(args []string) (update.Bootstrap, []string, error) {
	spec := update.Bootstrap{Version: strings.TrimSpace(os.Getenv("AGY_CMD_VERSION"))}
	forward := []string{"--install"}
	for i := 0; i < len(args); i++ {
		var target *string
		switch strings.ToLower(args[i]) {
		case "--version", "-version":
			target = &spec.Version
		case "--archive", "-archive":
			target = &spec.Archive
		case "--checksums", "-checksums":
			target = &spec.Checksums
		case "--sha256", "-sha256":
			target = &spec.SHA256
		default:
			forward = append(forward, args[i])
			continue
		}
		if i+1 == len(args) || strings.TrimSpace(args[i+1]) == "" || strings.HasPrefix(args[i+1], "--") {
			return spec, nil, fmt.Errorf("expected a value for %s", args[i])
		}
		i++
		*target = args[i]
	}
	if spec.Archive == "" && (spec.Checksums != "" || spec.Version == "" && spec.SHA256 != "") {
		return spec, nil, fmt.Errorf("missing --archive")
	}
	return spec, forward, nil
}

func installer(root string, args []string, out, errOut io.Writer) int {
	spec, forward, err := installArgs(args)
	if err != nil {
		fmt.Fprintln(errOut, err)
		return 1
	}
	if spec.Version == "" && spec.Archive == "" {
		if update.LocalVersion(root) == "" {
			fmt.Fprintln(errOut, "Missing local bundle. Use an extracted platform archive or --archive with --sha256 or --checksums.")
			return 1
		}
		return admin.Run(root, forward, out, errOut)
	}
	dir, err := os.MkdirTemp("", "agy-cmd-bootstrap-")
	if err != nil {
		fmt.Fprintln(errOut, err)
		return 1
	}
	defer os.RemoveAll(dir)
	absolute, err := filepath.Abs(dir)
	if err != nil {
		fmt.Fprintln(errOut, err)
		return 1
	}
	_, err = update.New("").Stage(context.Background(), spec, absolute)
	if err != nil {
		if update.Reason(err) == "portableArchive" {
			fmt.Fprintln(errOut, "This is a portable archive. Use its matching portable installer.")
		} else {
			fmt.Fprintln(errOut, "Cannot verify platform archive:", err)
		}
		return 1
	}
	// A pinned version may have a different CLI, assets or migration logic.
	// Execute only the selected verified entry point, never shell text.
	cmd := exec.Command(update.NativePath(absolute), forward...)
	cmd.Stdout, cmd.Stderr = out, errOut
	if err := cmd.Run(); err != nil {
		if exit, ok := err.(*exec.ExitError); ok && exit.ExitCode() > 0 {
			return exit.ExitCode()
		}
		fmt.Fprintln(errOut, "Cannot start verified installer:", err)
		return 1
	}
	return 0
}
