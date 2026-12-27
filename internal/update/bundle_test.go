package update

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
)

const repoRoot = "../.."

func sourceFiles(t testing.TB) map[string][]byte {
	t.Helper()
	files := map[string][]byte{}
	for _, name := range Bundle(repoRoot).RequiredFiles {
		files[name] = read(t, repoRoot, name)
	}
	return files
}

func TestFrozenBundleAndStaticImports(t *testing.T) {
	var source Manifest
	if err := json.Unmarshal(read(t, repoRoot, bundlePath), &source); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(source, Bundle("")) {
		t.Fatal("review minimum installation schema against current source")
	}
	v := LocalVersion(repoRoot)
	root := t.TempDir()
	files := sourceFiles(t)
	files["docs/research.md"] = []byte("do not ship")
	files["hooks/old.pyc"] = []byte("cache")
	files["rules/personal.local.md"] = []byte("not local")
	files["hooks/extra.mjs"] = []byte("import './stop.mjs'\nexport {\n x\n} from './lib/detector.mjs'")
	if got, err := prepare(files, v, root, false); err != nil || got["docs/research.md"] != nil || got["hooks/old.pyc"] != nil || got["rules/personal.local.md"] != nil {
		t.Fatal("source fixture", err)
	}
	for _, src := range []string{"import './absent.mjs'", "export { a } from '../missing.js'", "import {\n a, b\n} from './absent.cjs'", "import '../../outside.mjs'"} {
		files["hooks/extra.mjs"] = []byte(src)
		if _, err := prepare(files, v, root, false); Reason(err) != "incomplete" {
			t.Errorf("missing import %s: %v", src, err)
		}
	}
	delete(files, "hooks/extra.mjs")
	if _, err := prepare(files, "0.1.0", root, false); Reason(err) != "version" {
		t.Fatal(err)
	}
	for _, name := range []string{"hooks/stop.mjs", "sidecars/panel/sidecar.json", "plugin.json", "rules/AGENTS.md", "hooks.json", bundlePath} {
		save := files[name]
		delete(files, name)
		if _, err := prepare(files, v, root, false); Reason(err) != "incomplete" {
			t.Errorf("%q missing: %v", name, err)
		}
		files[name] = save
	}
	for _, req := range []string{"../x", "docs/research.md", "hooks/future.mjs", "agents/a.md"} {
		m := minimum()
		m.RequiredFiles = append(m.RequiredFiles, req)
		files[bundlePath] = toJSON(t, m)
		if _, err := prepare(files, v, root, false); Reason(err) != "incomplete" {
			t.Errorf("%q allowed: %v", req, err)
		}
	}
}

func TestPinnedCommands(t *testing.T) {
	hooks := read(t, repoRoot, "hooks.json")
	root := filepath.Join(t.TempDir(), "中文 root's", "agy-cmd")
	node := PinHooks(hooks, root)
	if !json.Valid(node) || bytes.Count(node, []byte("bootstrap.mjs")) != 5 || bytes.Contains(node, []byte("node -e")) {
		t.Fatal("legacy Mode A missing")
	}
	if !bytes.Equal(PinHooks(node, root), node) {
		t.Fatal("pin not idempotent")
	}
	for _, bad := range []string{"relative", "", root + "\nunsafe"} {
		if !bytes.Equal(PinHooks(hooks, bad), hooks) {
			t.Errorf("unsafe path %q", bad)
		}
	}
	if runtime.GOOS == "windows" {
		for _, bad := range []string{root + "%appdata%", root + "!", `\\share\path`} {
			if !bytes.Equal(PinHooks(hooks, bad), hooks) {
				t.Errorf("unsafe Windows path %q", bad)
			}
		}
	}
	for _, valid := range []string{"/usr/local/bin/node", `C:\Program Files\nodejs\node.EXE`} {
		if !PinnedNode(valid) {
			t.Errorf("pinned path rejected: %q", valid)
		}
	}
	for _, bad := range []string{"node", "./node", "/usr/local/bin/other", "/usr/bin/node --arg", "//remote/node", `\\share\path\node.exe`} {
		if PinnedNode(bad) {
			t.Errorf("unsafe Node command %q", bad)
		}
	}
	sc := read(t, repoRoot, sidecarPath)
	put(t, root, nativeRel(), image(runtime.GOOS, runtime.GOARCH))
	goHooks := PinHooks(hooks, root)
	for _, event := range []string{"SessionStart", "PreInvocation", "PreToolUse", "PostToolUse", "Stop"} {
		if bytes.Count(goHooks, []byte(" hook "+event)) != 1 {
			t.Errorf("%s: %s", event, goHooks)
		}
	}
	if !bytes.Equal(PinHooks(goHooks, root), goHooks) {
		t.Fatal("native pin not idempotent")
	}
	var parsed struct {
		Command string
		Args    []string
	}
	if decode(PinSidecar(sc, root), &parsed) != nil || parsed.Command != NativePath(root) || !reflect.DeepEqual(parsed.Args, []string{"panel"}) {
		t.Fatal(parsed)
	}
}

func TestLegacyVerifier(t *testing.T) {
	role := "---\nname: cmd-verifier\ndescription: Read only\nmainAgent: false\nsubagent: true\nmodel: inherit\ninheritMcp: false\ninheritCustomizations: true\ntools: [\"read_file\"]\ncommandExecutionPolicy: off\n---\n"
	if !ValidVerifier(strings.ReplaceAll(role, "\n", "\r\n")) {
		t.Fatal("legacy role rejected")
	}
	for _, pair := range [][2]string{{"off", "auto"}, {"read_file", "run_command"}, {"model: inherit", "model: inherit\nmodel: pro"}, {"description: Read only", "description: Read only\nextra: data"}, {"inheritMcp: false", "inheritMcp: true"}} {
		if ValidVerifier(strings.Replace(role, pair[0], pair[1], 1)) {
			t.Fatal(pair)
		}
	}
}

// Minimal headers exercise OS/architecture discrimination. No executable is run.
func image(goos, arch string) []byte {
	b := make([]byte, 512)
	switch goos {
	case "windows":
		copy(b, "MZ")
		binary.LittleEndian.PutUint32(b[60:], 128)
		copy(b[128:], "PE\x00\x00")
		binary.LittleEndian.PutUint16(b[132:], map[string]uint16{"amd64": 0x8664, "arm64": 0xaa64}[arch])
	case "linux":
		copy(b, "\x7fELF\x02\x01")
		binary.LittleEndian.PutUint16(b[18:], map[string]uint16{"amd64": 62, "arm64": 183}[arch])
	case "darwin":
		binary.LittleEndian.PutUint32(b, 0xfeedfacf)
		binary.LittleEndian.PutUint32(b[4:], map[string]uint32{"amd64": 0x1000007, "arm64": 0x100000c}[arch])
	}
	return b
}

func TestNativePlatformAndRequiredFiles(t *testing.T) {
	if runtime.GOARCH != "amd64" && runtime.GOARCH != "arm64" {
		t.Skip("native release targets amd64/arm64")
	}
	for _, osName := range []string{"windows", "darwin", "linux"} {
		for _, arch := range []string{"amd64", "arm64"} {
			if nativeImage(image(osName, arch)) != (osName == runtime.GOOS && arch == runtime.GOARCH) {
				t.Error(osName, arch)
			}
		}
	}
	if nativeImage(nil) || nativeImage([]byte("not an executable")) {
		t.Error("invalid image accepted")
	}
	path, err := os.Executable()
	if err != nil || !nativeImage(read(t, filepath.Dir(path), filepath.Base(path))) {
		t.Fatal("test image rejected", err)
	}
	root := t.TempDir()
	files := sourceFiles(t)
	v := LocalVersion(repoRoot)
	m := Bundle(repoRoot)
	m.RequiredFiles = append(m.RequiredFiles, nativeRel())
	files[bundlePath] = toJSON(t, m)
	if _, err := prepare(files, v, root, true); Reason(err) != "incomplete" {
		t.Fatal("missing binary", err)
	}
	files[nativeRel()] = []byte("not an executable")
	if _, err := prepare(files, v, root, true); Reason(err) != "incomplete" {
		t.Fatal("invalid binary", err)
	}
	files[nativeRel()] = image(runtime.GOOS, runtime.GOARCH)
	if _, err := prepare(files, v, root, false); Reason(err) != "incomplete" {
		t.Fatal("native from universal", err)
	}
	if got, err := prepare(files, v, root, true); err != nil || bytes.Count(got["hooks.json"], []byte(" hook ")) != 5 {
		t.Fatal(err)
	}
	s := testService(t)
	put(t, s.root, nativeRel(), files[nativeRel()])
	service := New(s.root)
	releaseName := fmt.Sprintf("agy-cmd-v2.5.0-%s-%s.zip", runtime.GOOS, runtime.GOARCH)
	if !service.allowedName("2.5.0", releaseName) || service.allowedName("2.5.0", "agy-cmd-v2.5.0.zip") {
		t.Fatal("platform selector")
	}
	if _, ok := service.staticRelease(signTestRelease(t, service, "2.5.0", strings.Repeat("a", 64))); ok {
		t.Fatal("universal selected as native")
	}
}

func TestNarrowedIncomingManifest(t *testing.T) {
	root := t.TempDir()
	files := sourceFiles(t)
	v := LocalVersion(repoRoot)
	m := minimum()
	// A retired optional requirement from the installed bundle must not
	// widen or veto a valid newer layout.
	installed := minimum()
	installed.RequiredFiles = append(installed.RequiredFiles, "test/retired.js")
	put(t, root, bundlePath, toJSON(t, installed))
	m.BundleDirs = m.BundleDirs[:len(m.BundleDirs)-1]
	m.BundleRootFiles = []string{"plugin.json", "package.json", "hooks.json"}
	files["test/retired.js"] = []byte("ignored")
	files["LICENSE"] = []byte("ignored")
	files[bundlePath] = toJSON(t, m)
	got, err := prepare(files, v, root, false)
	if err != nil || got["LICENSE"] != nil || got["test/retired.js"] != nil {
		t.Fatal("layout widened", err)
	}
	delete(files, "test/retired.js")
	if _, err = prepare(files, v, root, false); err != nil {
		t.Fatal("stale installed requirements vetoed candidate", err)
	}
	files["test/retired.js"] = []byte("present but excluded")
	m.RequiredFiles = append(m.RequiredFiles, "test/retired.js")
	files[bundlePath] = toJSON(t, m)
	if _, err = prepare(files, v, root, false); Reason(err) != "incomplete" {
		t.Fatal(err)
	}
}

func TestUntrustedNativeHookPin(t *testing.T) {
	src := nativeSource(t)
	files, err := sourceBundle(src)
	if err != nil {
		t.Fatal(err)
	}
	files["hooks.json"] = PinHooks(files["hooks.json"], src)
	if _, err := prepare(files, LocalVersion(src), slot(t), true); Reason(err) != "incomplete" {
		t.Fatal("archive supplied a local pin", err)
	}
	put(t, src, "hooks.json", PinHooks(files["hooks.json"], nativeSource(t)))
	if _, _, err = Sync(src, slot(t)); Reason(err) != "incomplete" {
		t.Fatal("foreign hook pin", err)
	}
}
