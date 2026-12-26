package admin

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/update"
)

func writeJSON(t *testing.T, path string, v any) {
	t.Helper()
	data, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	write(t, path, string(data))
}

func TestRecoverInterruptedFromInstalledCLI(t *testing.T) {
	h := tempCLI(t)
	h.json(0, "--install")
	h.source = filepath.Join(h.cfg, "plugins", pluginName)
	work := filepath.Join(filepath.Dir(h.source), ".agy-cmd-update-inplace-dmg1")
	vars := []string{"hooks/stop.mjs", "hooks/lib/settings.mjs", "sidecars/panel/version-update.mjs", "plugin.json"}
	version := update.LocalVersion(h.source)
	if err := os.MkdirAll(filepath.Join(work, "next"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, rel := range vars {
		dst := filepath.Join(work, "backup", "prev", rel)
		if err := os.MkdirAll(filepath.Dir(dst), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(filepath.Join(h.source, rel), dst); err != nil {
			t.Fatal(err)
		}
	}
	writeJSON(t, filepath.Join(work, "journal.json"), object{"schemaVersion": 2, "token": "tok-dmg-inplace", "previousVersion": version, "targetVersion": "9.9.9", "freshInstall": false, "orderedInstall": vars, "preexistingPaths": vars, "obsoleteFiles": []string{}})
	marker := filepath.Join(h.source, update.MarkerName)
	writeJSON(t, marker, object{"schemaVersion": 2, "pid": 99999999, "token": "tok-dmg-inplace", "phase": "replacing", "startedAt": time.Now().Add(-5 * time.Second).UnixMilli(), "previousVersion": version, "workDirName": filepath.Base(work), "journalFile": "journal.json"})
	if got := h.json(0, "--install"); got["recoveredUpdate"] != "recovered" {
		t.Fatal(got)
	}
	if exists(work) || exists(marker) {
		t.Error("left stale recovery files")
	}
	for _, rel := range vars {
		if !safeRegular(filepath.Join(h.source, rel)) {
			t.Fatal("not restored", rel)
		}
	}
	h.json(0, "--sync-check")
}

func TestNativeEntrypointsAndDrift(t *testing.T) {
	h := tempCLI(t)
	h.json(0, "--install")
	h.source = filepath.Join(h.cfg, "plugins", pluginName)
	native := update.NativePath(h.source)
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(exe)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(native, data, 0700); err != nil {
		t.Fatal(err)
	}
	h.json(0, "--install")
	hooks := filepath.Join(h.source, "hooks.json")
	original := read(t, hooks)
	if strings.Count(original, " hook ") != 5 || strings.Contains(original, "node ") {
		t.Fatal("expected five direct native hooks")
	}
	if v := h.json(0, "--sync-check"); v["ok"] != true {
		t.Fatal(v)
	}
	if v := h.json(0, "--status"); v["ok"] != true {
		t.Fatal(v)
	}
	for _, body := range []string{"{}", strings.Replace(original, " hook Stop", " hook PreToolUse", 1)} {
		write(t, hooks, body)
		h.json(2, "--sync-check")
	}
	write(t, hooks, original)
	writeJSON(t, filepath.Join(h.source, "sidecars", "panel", "sidecar.json"), object{"command": "node", "args": []string{"server.mjs"}})
	h.json(2, "--sync-check")
}

func TestEmbeddedStandaloneAndPrune(t *testing.T) {
	h := tempCLI(t)
	h.source = ""
	h.json(0, "--install", "--standalone")
	h.json(0, "--sync-check", "--standalone")
	skill := filepath.Join(h.cfg, "skills", pluginName)
	for _, file := range update.Bundle("").StandaloneSkillFiles {
		if !safeRegular(filepath.Join(skill, file)) {
			t.Fatalf("embedded asset missing %s", file)
		}
	}
	receipt := filepath.Join(h.cfg, receiptName)
	prior, err := readObject(receipt)
	if err != nil {
		t.Fatal(err)
	}
	for _, file := range []string{"edited.md", "retired.md", "../external.md", ".gitignore"} {
		write(t, filepath.Join(skill, file), "prior")
		prior[file] = digest([]byte("prior"))
	}
	write(t, filepath.Join(skill, "edited.md"), "mine")
	writeJSON(t, receipt, prior)
	h.json(0, "--install", "--standalone")
	if exists(filepath.Join(skill, "retired.md")) {
		t.Error("retired file retained")
	}
	for _, file := range []string{"edited.md", "../external.md", ".gitignore"} {
		if !safeRegular(filepath.Join(skill, file)) {
			t.Fatalf("unexpected delete %s", file)
		}
	}
	h.json(0, "--remove", "--standalone")
	if v := h.json(0, "--status", "--standalone"); v["installed"] != false {
		t.Fatal(v)
	}
}

func TestConfigPathsAndPluginDataIsolation(t *testing.T) {
	h := tempCLI(t)
	parent := filepath.Join(h.state, "plugin_data")
	t.Setenv("PLUGIN_DATA", filepath.Join(parent, "agy-dart"))
	t.Setenv("ANTIGRAVITY_CONFIG_DIR", h.cfg)
	cfg, state, err := resolveDirs(options{})
	if err != nil || cfg != h.cfg || state != filepath.Join(parent, pluginName) {
		t.Fatalf("dirs %s %s %v", cfg, state, err)
	}
	t.Setenv("AGY_CMD_STATE_DIR", "~/runtime")
	_, state, err = resolveDirs(options{})
	if err != nil || state != filepath.Join(filepath.Dir(h.state), "runtime") {
		t.Fatalf("home expansion %s %v", state, err)
	}
	dst := filepath.Join(h.cfg, "state")
	_, state, err = resolveDirs(options{state: dst})
	if err != nil || state != dst {
		t.Fatalf("explicit override %s %v", state, err)
	}
}

func FuzzFlags(f *testing.F) {
	for _, sample := range []string{"--status", "--strict-delivery on", "--delivery-test-cmd --tier", "--auto-retry=-1", "--boost=on --plan-tier=free", "--install --help"} {
		f.Add(sample)
	}
	f.Fuzz(func(t *testing.T, line string) {
		opt, err := parse(strings.Fields(line))
		if err != nil {
			return
		}
		if opt.action == "" && len(opt.values) == 0 {
			t.Fatalf("empty action accepted")
		}
		if opt.values["--boost"] == "on" && opt.values["--plan-tier"] == "free" {
			if _, err := opt.patch(); err == nil {
				t.Fatalf("accepted contradictory settings")
			}
		}
	})
}
