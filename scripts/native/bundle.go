//go:build ignore

// Development-only ZIP helper for bundle.mjs. Build this file explicitly.
// Only the manifest and platform-specific CLI instructions differ from the portable archive.
package main

import (
	"archive/zip"
	"bytes"
	"debug/buildinfo"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	assets "github.com/zou172866/Antigravity-agy-cmd"
)

const manifest = "sidecars/panel/bundle-manifest.json"

func executable(binary, target string) error {
	info, err := buildinfo.ReadFile(binary)
	if err != nil {
		return err
	}
	settings := map[string]string{}
	for _, entry := range info.Settings {
		settings[entry.Key] = entry.Value
	}
	if len(info.Deps) != 0 {
		return fmt.Errorf("unexpected dependency for %s: %s", target, info.Deps[0].Path)
	}
	if info.Path != "github.com/zou172866/Antigravity-agy-cmd/cmd/agy-cmd" ||
		settings["GOOS"]+"-"+settings["GOARCH"] != target || settings["CGO_ENABLED"] != "0" || settings["-trimpath"] != "true" {
		return fmt.Errorf("incorrect build identity for %s", target)
	}
	return nil
}

func add(w *zip.Writer, name string, mode os.FileMode, src io.Reader) error {
	// Match the portable packager's fixed DOS date, 2026-01-01.
	h := zip.FileHeader{Name: name, Method: zip.Deflate, ModifiedDate: (2026-1980)<<9 | 1<<5 | 1}
	h.SetMode(mode)
	out, err := w.CreateHeader(&h)
	if err != nil {
		return err
	}
	_, err = io.Copy(out, src)
	return err
}

func build(portable, binary, target, dest string) error {
	if err := executable(binary, target); err != nil {
		return err
	}
	archive, err := zip.OpenReader(portable)
	if err != nil {
		return err
	}
	defer archive.Close()
	image, err := os.Open(binary)
	if err != nil {
		return err
	}
	defer image.Close()
	file, err := os.OpenFile(dest, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer file.Close()
	w := zip.NewWriter(file)
	root := strings.TrimSuffix(filepath.Base(portable), ".zip") + "/"
	rel := "hooks/agy-cmd"
	if strings.HasPrefix(target, "windows-") {
		rel += ".exe"
	}
	found := false
	for _, entry := range archive.File {
		name, ok := strings.CutPrefix(entry.Name, root)
		if !ok || name == "hooks/agy-cmd" || name == "hooks/agy-cmd.exe" {
			return errors.New("expected a portable source archive")
		}
		if name == manifest {
			if found {
				return errors.New("duplicate bundle manifest")
			}
			found = true
			if err := add(w, entry.Name, 0644, os.Stdin); err != nil {
				return err
			}
		} else if name == "skills/agy-cmd/SKILL.md" || name == "skills/agy-cmd/references/cli-config.md" {
			raw, err := assets.Files.ReadFile(name)
			if err != nil {
				return err
			}
			if err := add(w, entry.Name, 0644, bytes.NewReader(assets.NativeGuide(raw, rel))); err != nil {
				return err
			}
		} else if err := w.Copy(entry); err != nil {
			return err
		}
	}
	if !found {
		return errors.New("missing bundle manifest")
	}
	if err := add(w, root+rel, 0755, image); err != nil {
		return err
	}
	if err := w.Close(); err != nil {
		return err
	}
	return file.Sync()
}

func main() {
	if len(os.Args) != 5 {
		fmt.Fprintln(os.Stderr, "use scripts/native/bundle.mjs")
		os.Exit(2)
	}
	if err := build(os.Args[1], os.Args[2], os.Args[3], os.Args[4]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
