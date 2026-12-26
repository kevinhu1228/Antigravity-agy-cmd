package update

import (
	"bytes"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
)

func configSlot(root string) bool {
	return samePath(root, filepath.Join(filepath.Dir(filepath.Dir(root)), "plugins", pluginName))
}

func standardSlot(root string) bool {
	if plugins := os.Getenv("AGY_CMD_PLUGINS_DIR"); plugins != "" {
		target, err := filepath.Abs(filepath.Join(plugins, pluginName))
		return err == nil && samePath(root, target)
	}
	return configSlot(root)
}

func homeDir() string {
	home, _ := os.UserHomeDir()
	if real, err := filepath.EvalSymlinks(home); err == nil {
		return real
	}
	return home
}

// ContainsState checks a replacement boundary before any obsolete-file
// cleanup. Compare existing ancestors too, including Windows junction aliases.
func ContainsState(root, state string) bool {
	if root == "" || state == "" {
		return false
	}
	if rel, err := filepath.Rel(key(root), key(state)); err == nil && filepath.IsLocal(rel) {
		return true
	}
	info, err := os.Stat(root)
	if err != nil {
		return false
	}
	for dir := state; dir != filepath.Dir(dir); dir = filepath.Dir(dir) {
		if found, err := os.Stat(dir); err == nil && os.SameFile(info, found) {
			return true
		}
	}
	return false
}

// Check both local installs and panel updates. Never overwrite a host-owned
// slot, source checkout, or symlink standing in for the plugin directory.
func guardTarget(root string) error {
	if !filepath.IsAbs(root) || filepath.Dir(root) == root || samePath(root, homeDir()) {
		return problem("notInstalled")
	}
	if ContainsState(root, fsx.StateDir()) {
		return problem("pathConflict")
	}
	if err := checkDirectory(root); err != nil {
		return err
	}
	if exists(filepath.Join(root, ".git")) {
		return problem("gitCheckout")
	}
	// A command-line config directory can differ from the panel's plugin root.
	// Consult the owner of the actual destination in either case.
	if !configSlot(root) && !standardSlot(root) {
		home := homeDir()
		for dir := filepath.Dir(root); filepath.Dir(dir) != dir && !samePath(dir, home); dir = filepath.Dir(dir) {
			if exists(filepath.Join(dir, ".git")) {
				return problem("gitCheckout")
			}
		}
		return nil
	}
	cfg, err := regularFile(filepath.Dir(filepath.Dir(root)), "config.json")
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var data struct{ Plugins map[string]json.RawMessage }
	if decode(cfg, &data) != nil {
		return problem("managedByHost")
	}
	var entry map[string]any
	if json.Unmarshal(data.Plugins[pluginName], &entry) == nil {
		if value := entry["installedFrom"]; value != nil && value != false && value != "" && value != float64(0) {
			return problem("managedByHost")
		}
	}
	return nil
}

func manifestName(root, rel string) (string, error) {
	raw, err := regularFile(root, rel)
	var id struct{ Name string }
	if err != nil || decode(raw, &id) != nil {
		return "", err
	}
	return id.Name, nil
}

// A matching version, directory name or stray journal is not proof of
// ownership. An interrupted install may have moved plugin.json into the
// transaction directory. Check both locations before writing anything.
func guardIdentity(root, recoveryWork string) error {
	name, err := manifestName(root, "plugin.json")
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if name != "" {
		if name != pluginName {
			return problem("pathConflict")
		}
		return nil
	}
	if recoveryWork != "" {
		for _, rel := range []string{"backup/prev/plugin.json", "next/plugin.json"} {
			if saved, _ := manifestName(recoveryWork, rel); saved == pluginName {
				return nil
			}
		}
	}
	// A damaged legacy plugin can identify itself through two independent
	// artifacts. A package.json from an ordinary project alone is insufficient.
	if pkg, _ := manifestName(root, "package.json"); pkg == pluginName {
		if skill, err := regularFile(root, "skills/agy-cmd/SKILL.md"); err == nil && bytes.HasPrefix(bytes.ReplaceAll(skill, []byte("\r\n"), []byte("\n")), []byte("---\nname: agy-cmd\n")) {
			return nil
		}
	}
	// A failed fresh install can leave empty subdirectories. No unowned file
	// may enter the transaction's list of obsolete files.
	m := minimum()
	return filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if p == root && errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		rel, err := filepath.Rel(root, p)
		if err != nil || !m.preserve(filepath.ToSlash(rel)) {
			return problem("pathConflict")
		}
		return nil
	})
}

func sourceBundle(root string) (map[string][]byte, error) {
	m := minimum()
	files := map[string][]byte{}
	remaining := int64(maxUnpacked)
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if p == root {
			return nil
		}
		rel, err := filepath.Rel(root, p)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		if d.IsDir() {
			if !strings.Contains(rel, "/") && !slices.Contains(m.BundleDirs, rel) || d.Name() == "__pycache__" {
				return filepath.SkipDir
			}
			return nil
		}
		if !d.Type().IsRegular() || !m.includes(rel) {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		remaining -= info.Size()
		if remaining < 0 {
			return problem("size")
		}
		files[rel], err = regularFile(root, rel)
		return err
	})
	return files, err
}

func repin(root string) error {
	version := installedVersion(root)
	native := isNative(root)
	if native {
		if !safeRoot(root) {
			return problem("pathConflict")
		}
		if err := checkParents(root, nativeRel()); err != nil {
			return err
		}
		data, err := regularFile(root, nativeRel())
		if err != nil || !nativeImage(data) {
			return incomplete
		}
	}
	changes := map[string][]byte{}
	hooks, err := regularFile(root, "hooks.json")
	if err != nil && !native && errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	pinned, ok := renderHooks(hooks, root, native)
	if !ok {
		return incomplete
	}
	if !bytes.Equal(hooks, pinned) {
		changes["hooks.json"] = pinned
	}
	if native {
		raw, err := regularFile(root, sidecarPath)
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		template, err := panelTemplate(root, version, raw)
		if err != nil {
			return err
		}
		newSidecar := renderSidecar(template, root, true)
		if !bytes.Equal(raw, newSidecar) {
			changes[sidecarPath] = newSidecar
		}
	}
	return newTransaction(root, version, version).apply(changes, true)
}

// Sync installs an explicitly selected local plugin bundle, including an
// older version requested via --version or --archive. Online Install always
// requires a strictly newer version. A standalone skill may have no plugin
// source; it can still recover an interrupted installation. The empty recovery
// string preserves the CLI's omission of recoveredUpdate on the ordinary path.
func Sync(sourceDir, targetDir string) (synced bool, recovered string, err error) {
	if targetDir == "" {
		return false, "", problem("notInstalled")
	}
	root, err := filepath.Abs(targetDir)
	if err != nil {
		return false, "", err
	}
	src := ""
	if sourceDir != "" {
		src, err = filepath.Abs(sourceDir)
		if err != nil {
			return false, "", err
		}
	}
	same := samePath(src, root)
	if same && exists(filepath.Join(root, ".git")) {
		if err = guardIdentity(root, ""); err != nil {
			return false, "", err
		}
		return exists(filepath.Join(root, "plugin.json")), "", nil
	}
	if err = guardTarget(root); err != nil {
		return false, "", err
	}
	if exists(filepath.Join(root, MarkerName)) {
		recovered, err = Recover(root)
		if err != nil {
			return false, recovered, err
		}
	}
	if err = guardIdentity(root, ""); err != nil {
		return false, recovered, err
	}
	if src == "" || !exists(filepath.Join(src, "plugin.json")) {
		return false, recovered, nil
	}
	if same {
		err = repin(root)
		return err == nil, recovered, err
	}
	if err := checkDirectory(src); err != nil {
		return false, recovered, err
	}
	native := isNative(src)
	if !native && isNative(root) {
		return false, recovered, problem("noVerifiedAsset")
	}
	files, err := sourceBundle(src)
	if err != nil {
		return false, recovered, err
	}
	current, target := installedVersion(root), installedVersion(src)
	selected, err := prepareBundle(files, target, root, native, src)
	if err != nil {
		return false, recovered, err
	}
	err = newTransaction(root, current, target).apply(selected, false)
	return err == nil, recovered, err
}
