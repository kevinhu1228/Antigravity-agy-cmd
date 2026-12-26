package admin

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zou172866/Antigravity-agy-cmd/internal/update"
)

func copyNativeCLI(t *testing.T, root string) {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(exe)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "hooks"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(update.NativePath(root), data, 0700); err != nil {
		t.Fatal(err)
	}
}

func TestFreshInstallRollbackDoesNotEnableEmptyPlugin(t *testing.T) {
	h := tempCLI(t)
	repo := h.source
	version := update.LocalVersion(repo)
	h.source = filepath.Join(h.cfg, "plugins", pluginName)
	copyNativeCLI(t, h.source)
	work := filepath.Join(filepath.Dir(h.source), ".agy-cmd-update-fresh")
	marker := filepath.Join(h.source, update.MarkerName)
	// The native entrypoint is already live, but plugin.json is still staged.
	// Rollback therefore leaves no installation for the executing CLI to enable.
	native := "hooks/" + filepath.Base(update.NativePath(h.source))
	write(t, filepath.Join(work, "next", "plugin.json"), read(t, filepath.Join(repo, "plugin.json")))
	writeJSON(t, filepath.Join(work, "journal.json"), object{
		"schemaVersion": 2, "source": "go", "token": "fresh-cli", "targetVersion": version,
		"freshInstall": true, "orderedInstall": []string{native, "plugin.json"},
		"preexistingPaths": []string{}, "obsoleteFiles": []string{},
	})
	writeJSON(t, marker, object{
		"schemaVersion": 2, "source": "go", "token": "fresh-cli", "targetVersion": version,
		"phase": "replacing", "pid": 99999999, "startedAt": 1,
		"workDirName": filepath.Base(work), "journalFile": "journal.json",
	})
	preserve := map[string]string{
		filepath.Join(h.cfg, "config.json"):                    `{"plugins":{"agy-cmd":{"enabled":false},"agy-dart":{"enabled":true}}}`,
		filepath.Join(h.cfg, "rules", ruleName):                "standalone rule",
		filepath.Join(h.cfg, "skills", pluginName, "SKILL.md"): "standalone skill",
		filepath.Join(h.state, "settings.json"):                `{"version":2,"planTier":"paid","boostAfterPlanApproval":true}`,
	}
	for file, data := range preserve {
		write(t, file, data)
	}
	result := h.json(2, "--install")
	if result["ok"] != false || result["reason"] != "incomplete" || !strings.Contains(result["error"].(string), "完整插件包") {
		t.Fatal(result)
	}
	for _, path := range []string{marker, work, update.NativePath(h.source), filepath.Join(h.source, "plugin.json"), filepath.Join(h.source, "rules", "AGENTS.md")} {
		if exists(path) {
			t.Errorf("unexpected path after rollback: %s", path)
		}
	}
	for file, data := range preserve {
		if read(t, file) != data {
			t.Errorf("rollback modified %s", file)
		}
	}
	h.source = repo
	h.json(0, "--install")
	h.json(0, "--sync-check")
}

func TestLegacyPluginWithoutVersionStillEnables(t *testing.T) {
	h := tempCLI(t)
	h.source = filepath.Join(h.cfg, "plugins", pluginName)
	write(t, filepath.Join(h.source, "plugin.json"), `{"name":"agy-cmd"}`)
	if result := h.json(0, "--install"); result["enabled"] != true || result["mode"] != "plugin" {
		t.Fatal(result)
	}
}

func TestNativeSidecarHealthBeforeAndAfterRepair(t *testing.T) {
	h := tempCLI(t)
	h.json(0, "--install")
	h.source = filepath.Join(h.cfg, "plugins", pluginName)
	copyNativeCLI(t, h.source)
	h.json(0, "--install")
	path := filepath.Join(h.source, "sidecars", "panel", "sidecar.json")
	original := read(t, path)
	for _, defect := range []string{"restart_policy", "has_web_ui", "ui_config", "AUX_PANE", "{}", "null"} {
		t.Run(defect, func(t *testing.T) {
			h := h
			h.t = t
			write(t, path, original)
			doc, err := readObject(path)
			if err != nil {
				t.Fatal(err)
			}
			switch defect {
			case "{}", "null":
				write(t, path, defect)
			case "AUX_PANE":
				write(t, path, strings.Replace(original, "SIDECAR_UI_ENTRYPOINT_AUX_PANE", "OTHER_VIEW", 1))
			default:
				delete(doc, defect)
				writeJSON(t, path, doc)
			}
			bad := read(t, path)
			for _, check := range []struct {
				flag   string
				status int
			}{{"--status", 0}, {"--sync-check", 2}} {
				result := h.json(check.status, check.flag)
				if result["ok"] != false || !strings.Contains(result["issues"].([]any)[0].(string), "sidecar.json") {
					t.Fatalf("%s accepted broken panel: %v", check.flag, result)
				}
			}
			if read(t, path) != bad {
				t.Fatal("status probe mutated the panel")
			}
			h.json(0, "--install")
			if read(t, path) != original {
				t.Fatal("same-version install did not restore the bundled panel")
			}
			h.json(0, "--sync-check")
		})
	}
}
