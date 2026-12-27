package update

import (
	"bytes"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

func slot(t testing.TB) string {
	t.Helper()
	return filepath.Join(t.TempDir(), "plugins", "agy-cmd")
}

func plugin(v string) []byte { return []byte(`{"name":"agy-cmd","version":"` + v + `"}`) }

func absent(t testing.TB, p string) {
	t.Helper()
	if _, err := os.Lstat(p); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unexpected %s (%v)", p, err)
	}
}

// Use the effective mode for a fresh 0755 file on this volume. A private
// umask such as 077 must not turn into a request for group/other access.
func assertExecutable(t *testing.T, name string) {
	t.Helper()
	probe := filepath.Join(t.TempDir(), "mode-probe")
	if err := os.WriteFile(probe, nil, 0755); err != nil {
		t.Fatal(err)
	}
	want, err := os.Stat(probe)
	if err != nil {
		t.Fatal(err)
	}
	got, err := os.Stat(name)
	if err != nil {
		t.Fatal(err)
	}
	if got.Mode().Perm()&0100 == 0 || got.Mode().Perm() != want.Mode().Perm() {
		t.Errorf("%s mode %o, want effective executable mode %o", name, got.Mode().Perm(), want.Mode().Perm())
	}
}

func TestSyncInstallPreserveAndRefuseDowngrade(t *testing.T) {
	root := slot(t)
	t.Setenv("AGY_CMD_PLUGINS_DIR", "")
	for name, val := range map[string]string{
		".gitignore": "local", "rules/custom.local.md": "custom", "old.txt": "obsolete",
		"agents/cmd-verifier.md": "retired", sidecarPath: `{"command":"C:\\Program Files\\nodejs\\node.exe","args":["server.mjs"]}`,
	} {
		put(t, root, name, []byte(val))
	}
	put(t, filepath.Dir(root), "agy-dart/plugin.json", []byte("sibling"))
	put(t, root, "plugin.json", plugin("2.2.0"))
	if err := os.MkdirAll(filepath.Join(root, "agents", "empty"), 0700); err != nil {
		t.Fatal(err)
	}
	ok, status, err := Sync(repoRoot, root)
	if !ok || status != "" || err != nil {
		t.Fatal(ok, status, err)
	}
	if LocalVersion(root) != LocalVersion(repoRoot) {
		t.Fatal("wrong installed version")
	}
	if string(read(t, root, ".gitignore")) != "local" || string(read(t, root, "rules/custom.local.md")) != "custom" ||
		string(read(t, filepath.Dir(root), "agy-dart/plugin.json")) != "sibling" {
		t.Fatal("preserved file changed")
	}
	var sc sidecar
	if decode(read(t, root, sidecarPath), &sc) != nil || sc.Command != `C:\Program Files\nodejs\node.exe` {
		t.Fatal(sc)
	}
	for _, p := range []string{"old.txt", "agents/cmd-verifier.md", "agents", MarkerName} {
		absent(t, filepath.Join(root, p))
	}
	if !bytes.Equal(read(t, root, "hooks.json"), PinHooks(read(t, repoRoot, "hooks.json"), root)) {
		t.Fatal("missing pinned hook")
	}
	if runtime.GOOS != "windows" {
		assertExecutable(t, filepath.Join(root, "install.sh"))
	}
	put(t, root, "hooks.json", read(t, repoRoot, "hooks.json"))
	if ok, _, err := Sync(root, root); !ok || err != nil || bytes.Contains(read(t, root, "hooks.json"), []byte("node -e")) {
		t.Fatal(ok, err)
	}
	put(t, root, nativeRel(), image(runtime.GOOS, runtime.GOARCH))
	if _, _, err := Sync(repoRoot, root); Reason(err) != "noVerifiedAsset" {
		t.Fatal("silent downgrade", err)
	}
	if ok, _, err := Sync(t.TempDir(), root); ok || err != nil {
		t.Fatal(ok, err)
	}
}

func TestPruneLeavesNewContentsAndChangedPathsAlone(t *testing.T) {
	for _, kind := range []string{"nonempty", "file", "symlink"} {
		t.Run(kind, func(t *testing.T) {
			root := slot(t)
			put(t, root, "plugin.json", plugin("2.2.0"))
			put(t, root, "agents/cmd-verifier.md", []byte("retired"))
			dir := filepath.Join(root, "agents")
			outside := t.TempDir()
			put(t, outside, "keep.txt", []byte("external"))
			if err := os.Mkdir(filepath.Join(outside, "empty"), 0700); err != nil {
				t.Fatal(err)
			}
			link := filepath.Join(filepath.Dir(root), "link")
			if kind == "symlink" {
				// Replacing the parent must not let a previously planned
				// nested removal reach the external directory of that name.
				if err := os.Mkdir(filepath.Join(dir, "empty"), 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(outside, link); err != nil {
					if runtime.GOOS != "windows" || !errors.Is(err, syscall.Errno(1314)) {
						t.Fatal(err)
					}
					t.Log("testing parent replacement with a Windows junction (no symlink privilege)")
					if err := exec.Command("node", "-e", `require("node:fs").symlinkSync(process.argv[1],process.argv[2],"junction")`, outside, link).Run(); err != nil {
						t.Fatal(err)
					}
				}
			}
			tx := newTransaction(root, "2.2.0", "2.3.0")
			tx.move = func(from, to string) error {
				if err := os.Rename(from, to); err != nil || filepath.Base(from) != "cmd-verifier.md" {
					return err
				}
				// The old file has moved, but a user has just populated or
				// replaced the directory since the transaction was planned.
				if kind == "nonempty" {
					return os.WriteFile(filepath.Join(dir, "keep.txt"), []byte("user"), 0600)
				}
				if kind == "symlink" {
					if err := os.Remove(filepath.Join(dir, "empty")); err != nil {
						return err
					}
				}
				if err := os.Remove(dir); err != nil {
					return err
				}
				if kind == "file" {
					return os.WriteFile(dir, []byte("user"), 0600)
				}
				return os.Rename(link, dir)
			}
			if err := tx.apply(map[string][]byte{"plugin.json": plugin("2.3.0")}, false); err != nil {
				t.Fatal(err)
			}
			switch kind {
			case "nonempty":
				if string(read(t, dir, "keep.txt")) != "user" {
					t.Fatal("user file changed")
				}
			case "file":
				if string(read(t, root, "agents")) != "user" {
					t.Fatal("replacement file changed")
				}
			case "symlink":
				if _, err := os.Readlink(dir); err != nil || !exists(filepath.Join(outside, "empty")) || string(read(t, outside, "keep.txt")) != "external" {
					t.Fatal("pruning touched a symlink or its target", err)
				}
			}
		})
	}
}

func TestNativeInstallAndSlotGuards(t *testing.T) {
	if runtime.GOARCH != "amd64" && runtime.GOARCH != "arm64" {
		t.Skip("native release targets amd64/arm64")
	}
	src := nativeSource(t)
	root := slot(t)
	if _, _, err := Sync(src, root); err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(read(t, root, sidecarPath), []byte("panel")) || bytes.Count(read(t, root, "hooks.json"), []byte(" hook ")) != 5 {
		t.Fatal("inconsistent native pinning")
	}
	if runtime.GOOS != "windows" {
		assertExecutable(t, NativePath(root))
	}
	if _, _, err := Sync(root, root); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct{ file, data, want string }{
		{".git", "gitdir: elsewhere", "gitCheckout"},
		{"../../config.json", `{"plugins":{"agy-cmd":{"installedFrom":"host"}}}`, "managedByHost"},
		{"hooks", "conflict", "pathConflict"},
	} {
		target := slot(t)
		put(t, target, c.file, []byte(c.data))
		if _, _, err := Sync(src, target); Reason(err) != c.want {
			t.Errorf("%s: got %v", c.want, err)
		}
		absent(t, filepath.Join(target, "plugin.json"))
		if string(read(t, target, c.file)) != c.data {
			t.Fatal("conflict file changed")
		}
	}
}

func TestMarkerClassificationAndLocking(t *testing.T) {
	root := slot(t)
	path := filepath.Join(root, MarkerName)
	if state, _ := MarkerStatus(root); state != "clean" {
		t.Fatal(state)
	}
	put(t, root, MarkerName, toJSON(t, map[string]any{"phase": "staging", "pid": os.Getpid(), "startedAt": time.Now().UnixMilli()}))
	if _, err := Recover(root); Reason(err) != "busy" {
		t.Fatal("live marker ignored", err)
	}
	for _, phase := range []string{"staging", "replacing"} {
		put(t, root, MarkerName, toJSON(t, marker{Phase: phase, PID: os.Getpid(), StartedAt: time.Now().Add(-time.Hour).UnixMilli()}))
		if _, err := Recover(root); Reason(err) != "busy" {
			t.Fatal("reclaimed old live transaction", phase, err)
		}
	}
	put(t, root, MarkerName, toJSON(t, map[string]any{"phase": "committed", "pid": os.Getpid()}))
	if state, err := Recover(root); state != "cleaned_committed" || err != nil {
		t.Fatal(state, err)
	}
	then := time.Now().Add(-time.Hour)
	put(t, root, MarkerName, []byte(`{"phase":"staging","pid":"unknown"}`))
	if err := os.Chtimes(path, then, then); err != nil {
		t.Fatal(err)
	}
	if _, err := Recover(root); Reason(err) != "pathConflict" {
		t.Fatal("unknown owner reclaimed", err)
	}
	for _, data := range []string{`{"phase":"staging","schemaVersion":2}`, `{"phase":"staging","pid":0}`, `{"phase":"staging","pid":null}`} {
		put(t, root, MarkerName, []byte(data))
		if err := os.Chtimes(path, then, then); err != nil {
			t.Fatal(err)
		}
		if _, err := Recover(root); Reason(err) != "busy" {
			t.Fatal("reclaimed unknown owner", data, err)
		}
	}
	put(t, root, MarkerName, []byte("legacy marker"))
	if err := os.Chtimes(path, then, then); err != nil {
		t.Fatal(err)
	}
	if state, err := Recover(root); state != "cleaned_stale" || err != nil {
		t.Fatal(state, err)
	}
	put(t, root, MarkerName, []byte(`{"phase":"replacing","pid":99999999,"token":"lost"}`))
	if _, err := Recover(root); Reason(err) != "recovery" {
		t.Fatal("incomplete recovery", err)
	}
	if state, meta := MarkerStatus(root); state != "recovery" || meta["hasJournal"] != false {
		t.Fatal(state, meta)
	}
	lockPath := filepath.Join(filepath.Dir(root), ".agy-cmd-update.lock")
	t.Setenv("AGY_CMD_UPDATE_LOCK_WAIT_MS", "15")
	put(t, filepath.Dir(root), filepath.Base(lockPath), toJSON(t, map[string]any{"pid": os.Getpid(), "token": "held"}))
	if _, err := Recover(root); Reason(err) != "busy" {
		t.Fatal("lock not respected", err)
	}
}

func TestRecoveryLegacyTailAndConcurrentReaders(t *testing.T) {
	root := slot(t)
	work := filepath.Join(filepath.Dir(root), ".agy-cmd-update-test")
	server, cli := "sidecars/panel/server.mjs", "skills/agy-cmd/scripts/setup_auto_router.py"
	put(t, root, MarkerName, []byte(`{"phase":"recovery","token":"old","workDirName":".agy-cmd-update-test"}`))
	put(t, work, "journal.json", toJSON(t, map[string]any{
		"token": "old", "previousVersion": "2.13.4",
		"orderedInstall":   []string{cli, "hooks/a.mjs", "hooks/b.mjs", server, "plugin.json"},
		"preexistingPaths": []string{"hooks/a.mjs", "hooks/b.mjs", server, "plugin.json"}, "obsoleteFiles": []string{"old.txt"},
	}))
	put(t, work, "next/plugin.json", plugin("2.13.4"))
	put(t, work, "backup/prev/hooks/a.mjs", []byte("old"))
	put(t, work, "backup/prev/hooks/b.mjs", []byte("old"))
	put(t, work, "backup/obsolete/old.txt", []byte("restore me"))
	put(t, work, "next/hooks/b.mjs", []byte("new"))
	put(t, root, "hooks/a.mjs", []byte("new"))
	put(t, root, server, []byte("old server"))
	put(t, root, cli, []byte("new script"))
	if state, meta := MarkerStatus(root); state != "recovery" || meta["hasJournal"] != true {
		t.Fatal(state, meta)
	}
	var wg sync.WaitGroup
	states := make(chan string, 4)
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			state, err := Recover(root)
			if err != nil {
				t.Errorf("parallel recovery: %v", err)
			}
			states <- state
		}()
	}
	wg.Wait()
	close(states)
	seen := map[string]int{}
	for state := range states {
		seen[state]++
	}
	if seen["recovered"] != 1 || seen["clean"] != 3 {
		t.Fatal(seen)
	}
	if LocalVersion(root) != "2.13.4" || string(read(t, root, server)) != "old server" || string(read(t, root, "hooks/a.mjs")) != "old" ||
		string(read(t, root, "hooks/b.mjs")) != "old" || string(read(t, root, "old.txt")) != "restore me" {
		t.Fatal("partial recovery")
	}
	absent(t, filepath.Join(root, cli))
	absent(t, work)
	absent(t, filepath.Join(root, MarkerName))
}

func TestRejectEscapingOrForeignJournal(t *testing.T) {
	for _, c := range []struct{ token, rel string }{{"foreign", "plugin.json"}, {"active", "../sibling"}, {"active", "/absolute"}, {"active", MarkerName}} {
		root := slot(t)
		work := filepath.Join(filepath.Dir(root), ".agy-cmd-update-test")
		put(t, root, MarkerName, []byte(`{"phase":"recovery","token":"active","workDirName":".agy-cmd-update-test"}`))
		put(t, work, "journal.json", toJSON(t, map[string]any{"token": c.token, "orderedInstall": []string{c.rel}, "obsoleteFiles": []string{}}))
		put(t, filepath.Dir(root), "sibling", []byte("safe"))
		if _, err := Recover(root); Reason(err) != "recovery" {
			t.Fatal(c, err)
		}
		if string(read(t, filepath.Dir(root), "sibling")) != "safe" {
			t.Fatal("sibling changed")
		}
	}
}

func TestFaultsAcrossTransactionMoves(t *testing.T) {
	// Every filesystem mutation in this plan fails once. Repeat with a second
	// fault during restoration to exercise the legacy retry journal.
	before := map[string][]byte{"plugin.json": plugin("2.2.0"), "hooks/a.mjs": []byte("a"), "old.txt": []byte("retired"),
		"agents/cmd-verifier.md": []byte("previous verifier")}
	after := map[string][]byte{"plugin.json": plugin("2.3.0"), "hooks/a.mjs": []byte("new"), "hooks/b.mjs": []byte("added")}
	for fault := 1; fault <= 6; fault++ {
		root := slot(t)
		for name, b := range before {
			put(t, root, name, b)
		}
		tx := newTransaction(root, "2.2.0", "2.3.0")
		n := 0
		tx.move = func(a, b string) error {
			n++
			if n == fault {
				return syscall.EBUSY
			}
			return os.Rename(a, b)
		}
		if err := tx.apply(after, false); Reason(err) != "locked" {
			t.Fatalf("fault #%d: %v", fault, err)
		}
		for name, want := range before {
			if !bytes.Equal(read(t, root, name), want) {
				t.Fatal("rollback", fault, name)
			}
		}
		absent(t, filepath.Join(root, "hooks", "b.mjs"))
		absent(t, filepath.Join(root, MarkerName))
	}
	root := slot(t)
	for name, b := range before {
		put(t, root, name, b)
	}
	tx := newTransaction(root, "2.2.0", "2.3.0")
	tx.move = func(a, b string) error {
		switch {
		case strings.HasSuffix(filepath.ToSlash(b), "/hooks/b.mjs"):
			return syscall.EBUSY
		case strings.Contains(filepath.ToSlash(a), "/backup/prev/"):
			return syscall.EPERM
		}
		return os.Rename(a, b)
	}
	err := tx.apply(after, false)
	d := diagnostics(err, "replace")
	if Reason(err) != "recovery" || d.Code != "EPERM" || d.Path != "hooks/a.mjs" || d.Step != "rollback" {
		t.Fatal(err, d)
	}
	if state, err := Recover(root); state != "recovered" || err != nil {
		t.Fatal(state, err)
	}
	for name, want := range before {
		if !bytes.Equal(read(t, root, name), want) {
			t.Fatal("retry rollback", name)
		}
	}
}
