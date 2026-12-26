package update

import (
	"bytes"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"testing"
)

func nativeSource(t *testing.T) string {
	t.Helper()
	src := t.TempDir()
	for rel, b := range sourceFiles(t) {
		put(t, src, rel, b)
	}
	m := minimum()
	m.RequiredFiles = append(m.RequiredFiles, nativeRel())
	put(t, src, bundlePath, toJSON(t, m))
	put(t, src, nativeRel(), image(runtime.GOOS, runtime.GOARCH))
	return src
}

func syncTo(t *testing.T, source, target string) {
	t.Helper()
	if ok, _, err := Sync(source, target); !ok || err != nil {
		t.Fatalf("Sync(%q, %q): %v", source, target, err)
	}
}

func TestReinstallFromPinnedNativeSource(t *testing.T) {
	source := slot(t)
	syncTo(t, nativeSource(t), source)
	original := read(t, source, sidecarPath)
	syncTo(t, source, source)
	files, err := sourceBundle(source)
	if err != nil {
		t.Fatal(err)
	}
	// The identical pinned document is never a valid downloaded manifest.
	if _, err := prepare(files, LocalVersion(source), source, true); Reason(err) != "incomplete" {
		t.Fatal("pinned native command entered the network path", err)
	}
	target := filepath.Join(t.TempDir(), "不同 config", "plugins", pluginName)
	syncTo(t, source, target)
	syncTo(t, target, target)
	if !bytes.Equal(read(t, source, sidecarPath), original) ||
		!bytes.Equal(read(t, target, sidecarPath), PinSidecar(read(t, repoRoot, sidecarPath), target)) ||
		!bytes.Equal(read(t, target, "hooks.json"), PinHooks(read(t, repoRoot, "hooks.json"), target)) {
		t.Fatal("reinstallation changed its source or retained a stale absolute entrypoint")
	}
	for _, broken := range []bool{false, true} {
		if broken {
			if err := os.Remove(NativePath(target)); err != nil {
				t.Fatal(err)
			}
		}
		if _, _, err := Sync(repoRoot, target); Reason(err) != "noVerifiedAsset" || !isNative(target) {
			t.Fatal("portable source replaced an installed native variant", broken, err)
		}
	}
}

func TestLocalNativeSourceRejectsForeignEntrypoints(t *testing.T) {
	source := nativeSource(t)
	target := slot(t)
	for _, invalid := range []sidecar{
		{NativePath(target), []string{"panel"}, "always"},
		{NativePath(""), []string{"panel"}, "always"},
		{NativePath(source), []string{"panel", "--extra"}, "always"},
		{NativePath(source), []string{"server.mjs"}, "always"},
		{NativePath(source), []string{"panel"}, "never"},
		{"/usr/bin/node", []string{"server.mjs"}, "always"},
	} {
		put(t, source, sidecarPath, toJSON(t, invalid))
		if _, _, err := Sync(source, target); Reason(err) != "incomplete" {
			t.Fatalf("accepted foreign entrypoint %+v: %v", invalid, err)
		}
		absent(t, target)
	}
}

func TestInvalidNativePaneCannotReplaceWorkingPanel(t *testing.T) {
	source, target := nativeSource(t), slot(t)
	syncTo(t, source, target)
	before := read(t, target, sidecarPath)
	var spec map[string]any
	if err := decode(read(t, source, sidecarPath), &spec); err != nil {
		t.Fatal(err)
	}
	delete(spec, "has_web_ui")
	put(t, source, sidecarPath, toJSON(t, spec))
	if _, _, err := Sync(source, target); Reason(err) != "incomplete" || !bytes.Equal(read(t, target, sidecarPath), before) {
		t.Fatal("invalid pane replaced the installed one", err)
	}
}

func TestPanelCannotUpdateOverSessionData(t *testing.T) {
	target := slot(t)
	syncTo(t, nativeSource(t), target)
	t.Setenv("AGY_CMD_STATE_DIR", target+"-sibling")
	svc := New(target)
	if _, err := svc.inspect(); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AGY_CMD_STATE_DIR", filepath.Join(target, "data"))
	if _, err := svc.inspect(); Reason(err) != "pathConflict" {
		t.Fatalf("unsafe target accepted: %v", err)
	}
}

func TestReinstallFromPinnedNodeSource(t *testing.T) {
	src, dst := slot(t), slot(t)
	node, targetNode := "/usr/local/bin/node", "/opt/node"
	if runtime.GOOS == "windows" {
		node, targetNode = `C:\Program Files\nodejs\node.exe`, `C:\target\node.exe`
	}
	command := func(root string) string {
		t.Helper()
		var sc sidecar
		if decode(read(t, root, sidecarPath), &sc) != nil || !slices.Equal(sc.Args, []string{"server.mjs"}) {
			t.Fatal("invalid Node panel arguments", sc)
		}
		return sc.Command
	}
	syncTo(t, repoRoot, src)
	pin := sidecar{node, []string{"server.mjs"}, "always"}
	put(t, src, sidecarPath, toJSON(t, pin))
	syncTo(t, src, src)
	files, err := sourceBundle(src)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := prepare(files, LocalVersion(src), src, false); Reason(err) != "incomplete" {
		t.Fatal("pinned Node command entered the network path", err)
	}
	syncTo(t, src, dst)
	if command(src) != node || command(dst) != node || !bytes.Equal(read(t, dst, "hooks.json"), PinHooks(read(t, repoRoot, "hooks.json"), dst)) {
		t.Fatal("valid local Node installation was not rebound")
	}
	pin.Command = targetNode
	put(t, dst, sidecarPath, toJSON(t, pin))
	syncTo(t, src, dst)
	if command(dst) != targetNode {
		t.Fatal("source command overrode the target's Node setting")
	}
	pin.Command = "./untrusted/node"
	put(t, src, sidecarPath, toJSON(t, pin))
	if _, _, err := Sync(src, dst); Reason(err) != "incomplete" || command(dst) != targetNode {
		t.Fatal("unsafe source pin", err)
	}
}
