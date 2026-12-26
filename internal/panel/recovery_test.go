package panel

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
	"github.com/zou172866/Antigravity-agy-cmd/internal/update"
)

func TestRecoveryWithJournalButNoExecutable(t *testing.T) {
	root, state := isolate(t)
	panel := management{root: root, dir: state}
	work := ".agy-cmd-update-fixture"
	add := func(path string, data object) {
		t.Helper()
		raw, err := json.Marshal(data)
		if err != nil {
			t.Fatal(err)
		}
		writeFile(t, path, string(raw))
	}
	rel := fsx.NativeRel()
	add(filepath.Join(root, "sidecars", "panel", "bundle-manifest.json"), object{"requiredFiles": []string{rel}})
	add(filepath.Join(root, update.MarkerName), object{"token": "fixture", "phase": "recovery", "workDirName": work})
	add(filepath.Join(filepath.Dir(root), work, "journal.json"), object{"token": "fixture", "orderedInstall": []string{rel}, "obsoleteFiles": []string{}})
	program := update.NativePath(root)
	writeFile(t, program, "native")
	ready := panel.snapshot("", false)
	if ready["updateRecoveryHasJournal"] != true || !strings.Contains(ready["recoveryCliCommand"].(string), "--install") {
		t.Fatal(ready)
	}
	if err := os.Rename(program, filepath.Join(filepath.Dir(root), work, "previous")); err != nil {
		t.Fatal(err)
	}
	broken := panel.snapshot("", false)
	if broken["updateRecoveryHasJournal"] != true || broken["recoveryCliCommand"] != "" || broken["recoveryPluginDir"] != root || broken["recoveryConfigDir"] != configForRoot(root) {
		t.Fatalf("dead command: %q, root: %v, config: %v", broken["recoveryCliCommand"], broken["recoveryPluginDir"], broken["recoveryConfigDir"])
	}
}
