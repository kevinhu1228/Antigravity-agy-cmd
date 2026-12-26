package update

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func TestRepinPanelRequiresVerifiedLocalVersion(t *testing.T) {
	root := slot(t)
	syncTo(t, nativeSource(t), root)
	manifest := read(t, root, "plugin.json")
	pristine := read(t, root, sidecarPath)
	// A valid launcher plus a damaged panel must not be mistaken for
	// an intact sidebar. Neither package.json nor the running build suffices.
	broken := toJSON(t, sidecar{NativePath(root), []string{"panel"}, "always"})
	put(t, root, sidecarPath, broken)
	for _, invalid := range [][]byte{plugin("999.0.0"), []byte(`{"name":"agy-cmd"}`)} {
		put(t, root, "plugin.json", invalid)
		if ok, _, err := Sync(root, root); ok || Reason(err) != "incomplete" {
			t.Fatalf("repaired from a different or unknown build: %t %v", ok, err)
		}
		if !bytes.Equal(read(t, root, sidecarPath), broken) {
			t.Fatal("invalid version rewrote the panel")
		}
	}
	put(t, root, "plugin.json", manifest)
	for _, input := range [][]byte{broken, []byte("{malformed"), nil} {
		if input == nil {
			if err := os.Remove(filepath.Join(root, sidecarPath)); err != nil {
				t.Fatal(err)
			}
		} else {
			put(t, root, sidecarPath, input)
		}
		syncTo(t, root, root)
		if !bytes.Equal(read(t, root, sidecarPath), pristine) {
			t.Fatal("the version-matched template did not restore pinned panel metadata")
		}
		absent(t, filepath.Join(root, MarkerName))
	}
	// Repairing the command must not clobber other valid host metadata.
	var valid map[string]any
	if err := decode(pristine, &valid); err != nil {
		t.Fatal(err)
	}
	valid["display_name"] = "local label"
	valid["command"] = "node"
	put(t, root, sidecarPath, toJSON(t, valid))
	syncTo(t, root, root)
	valid["command"] = NativePath(root)
	if !bytes.Equal(read(t, root, sidecarPath), pretty(valid)) {
		t.Fatal("repinning replaced healthy custom fields")
	}
}
