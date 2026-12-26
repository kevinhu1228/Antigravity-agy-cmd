package update

import (
	"bufio"
	"context"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

const imageChild = "AGY_CMD_TEST_IMAGE_CHILD"

func startImage(t *testing.T, ctx context.Context, root, mode string) func() {
	t.Helper()
	t.Setenv("AGY_CMD_PLUGINS_DIR", filepath.Dir(root))
	old, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	live := NativePath(root)
	if err = copyAtomic(old, live); err != nil {
		t.Fatal(err)
	}
	child := exec.CommandContext(ctx, live, "-test.run=^TestRunningImageReplacement$")
	child.Dir = root
	home := t.TempDir()
	child.Env = append(os.Environ(), imageChild+"="+mode, "HOME="+home, "USERPROFILE="+home, "LOCALAPPDATA="+home, "APPDATA="+home, "TMP="+home, "TEMP="+home)
	stdout, err := child.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdin, err := child.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err = child.Start(); err != nil {
		t.Fatal(err)
	}
	stop := func() {
		if child.ProcessState == nil {
			_ = stdin.Close()
			if err := child.Wait(); err != nil {
				t.Error(err)
			}
		}
	}
	t.Cleanup(stop)
	ready, err := bufio.NewReader(stdout).ReadString('\n')
	if err != nil || strings.TrimSpace(ready) != "ready" {
		t.Fatal("child not ready", ready, err)
	}
	return stop
}

// Run an image under a fake plugin slot and hold it open through replacement.
// On Windows the mapped backup cannot always be deleted before process exit.
func TestRunningImageReplacement(t *testing.T) {
	if mode := os.Getenv(imageChild); mode == "hold" || mode == "rollback" {
		if mode == "rollback" {
			if ok, status, err := Sync(".", "."); ok || status != "recovered" || err != nil {
				t.Fatal("fresh slot incorrectly enabled", ok, status, err)
			}
		}
		fmt.Println("ready")
		_, _ = bufio.NewReader(os.Stdin).ReadString('\n')
		return
	}
	root := slot(t)
	put(t, root, "plugin.json", plugin("2.3.0"))
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	t.Cleanup(cancel)
	stop := startImage(t, ctx, root, "hold")
	live := NativePath(root)
	tx := newTransaction(root, "2.3.0", "2.4.0")
	files := map[string][]byte{"plugin.json": plugin("2.4.0"), nativeRel(): read(t, filepath.Dir(live), filepath.Base(live)),
		"hooks.json": PinHooks(read(t, repoRoot, "hooks.json"), root), sidecarPath: PinSidecar(read(t, repoRoot, sidecarPath), root)}
	if err := tx.apply(files, false); err != nil {
		t.Fatal(err)
	}
	state, _ := MarkerStatus(root)
	if state != "clean" && state != "committed_stale" {
		t.Fatal("unexpected post-commit state", state)
	}
	t.Log("marker while initial image is mapped:", state)
	if status, recoverErr := Recover(root); recoverErr != nil || status != state {
		t.Fatalf("mapped old executable blocked recovery (%s): %#v", status, recoverErr)
	}
	if ok, _, err := Sync(root, root); !ok || err != nil {
		t.Fatal("no-op repin blocked", err)
	}
	files["plugin.json"] = plugin("2.5.0")
	if state == "committed_stale" {
		if !owned(root, tx.record) {
			t.Fatal("committed backup lost ownership while mapped")
		}
		// Never overwrite the only marker pointing at the old mapped image.
		replacement := newTransaction(root, "2.4.0", "2.5.0")
		err := replacement.apply(files, false)
		if Reason(err) != "locked" || diagnostics(err, "").Path != nativeRel() || !owned(root, tx.record) || LocalVersion(root) != "2.4.0" {
			t.Fatal("second install ignored mapped image or lost ownership", err)
		}
		absent(t, replacement.work)
		s := New(root)
		s.transport = roundTrip(func(req *http.Request) (*http.Response, error) {
			t.Errorf("must reject a blocked deployment before download: %s", req.URL)
			return reply(404, ""), nil
		})
		name := s.assetNames("2.5.0")[0]
		asset := Asset{name, downloadPrefix + "v2.5.0/" + name, strings.Repeat("a", 64)}
		for _, auto := range []bool{false, true} {
			res := s.Install(ctx, Request{Version: "2.5.0", Expected: &asset, Automatic: auto})
			want := "locked"
			if auto {
				want = "busy"
			}
			if res.Reason != want || res.Diagnostics == nil || res.Diagnostics.Step != "cleanup" || res.Diagnostics.Path != nativeRel() {
				t.Fatal(res)
			}
		}
	}
	stop()
	if _, err := Recover(root); err != nil {
		t.Fatal(err)
	}
	if err := newTransaction(root, "2.4.0", "2.5.0").apply(files, false); err != nil {
		t.Fatal("update should succeed after the old process exits", err)
	}
	if LocalVersion(root) != "2.5.0" || !exists(live) {
		t.Fatal("entrypoint missing after commit")
	}
	absent(t, tx.work)
	absent(t, filepath.Join(root, MarkerName))
}

func TestRunningFreshRollbackRetainsCleanupOwner(t *testing.T) {
	root := slot(t)
	source := nativeSource(t)
	m := marker{SchemaVersion: 2, Source: "go", Phase: "replacing", PID: 99999999, StartedAt: 1,
		Token: "fresh", Target: LocalVersion(source), WorkName: workPrefix + "fresh", Journal: journalFile}
	work := filepath.Join(filepath.Dir(root), m.WorkName)
	unknown := filepath.Join(filepath.Dir(root), workPrefix+"unknown")
	put(t, unknown, "user.txt", []byte("unrelated"))
	put(t, root, MarkerName, toJSON(t, m))
	put(t, work, "next/plugin.json", read(t, source, "plugin.json"))
	put(t, work, journalFile, toJSON(t, journal{SchemaVersion: 2, Source: m.Source, Token: m.Token, Target: m.Target,
		Fresh: true, Ordered: []string{nativeRel(), "plugin.json"}, Existed: []string{}, Obsolete: []string{}}))
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	t.Cleanup(cancel)
	stop := startImage(t, ctx, root, "rollback")
	absent(t, filepath.Join(root, "plugin.json"))
	absent(t, NativePath(root))
	if exists(work) {
		now, state, err := readMarker(root)
		if err != nil || state != "committed_stale" || !owned(root, m) || now.Target != "" {
			t.Fatal("mapped rollback lost ownership or advertises an installed version", state, now, err)
		}
		if _, _, err := Sync(source, root); Reason(err) != "locked" || !owned(root, m) {
			t.Fatal("new install overwrote the only cleanup owner", err)
		}
	}
	stop()
	put(t, root, "user.txt", []byte("unrelated"))
	if _, _, err := Sync(source, root); Reason(err) != "pathConflict" || string(read(t, root, "user.txt")) != "unrelated" {
		t.Fatal("claimed an unidentified directory after rollback", err)
	}
	if err := os.Remove(filepath.Join(root, "user.txt")); err != nil {
		t.Fatal(err)
	}
	syncTo(t, source, root)
	if LocalVersion(root) != m.Target || !exists(NativePath(root)) || string(read(t, unknown, "user.txt")) != "unrelated" {
		t.Fatal("failed to reinstall into fresh slot or touched unrelated work")
	}
	absent(t, work)
	absent(t, filepath.Join(root, MarkerName))
}

func TestReplacementCleanupDoesNotEraseForeignMarker(t *testing.T) {
	root := slot(t)
	old := marker{Token: "A", WorkName: ".agy-cmd-update-A", Phase: "committed"}
	current := marker{Token: "B", WorkName: ".agy-cmd-update-B", Phase: "recovery"}
	put(t, root, MarkerName, toJSON(t, current))
	if err := clearMarker(root, old); err != nil {
		t.Fatal(err)
	}
	markRecovery(root, old)
	got, state, err := readMarker(root)
	if err != nil || state != "recovery" || got.Token != "B" {
		t.Fatal(got, state, err)
	}
}

func TestCommittedMarkerDoesNotEraseReassignedWork(t *testing.T) {
	root := slot(t)
	m := marker{Source: "go", Token: "previous", Phase: "committed", WorkName: workPrefix + "reused"}
	work := filepath.Join(filepath.Dir(root), m.WorkName)
	put(t, root, MarkerName, toJSON(t, m))
	put(t, work, journalFile, toJSON(t, journal{Source: "go", Token: "current"}))
	put(t, work, "next/plugin.json", plugin("2.9.0"))
	if _, err := Recover(root); Reason(err) != "pathConflict" || !owned(root, m) || !exists(filepath.Join(work, "next/plugin.json")) {
		t.Fatal("stale marker deleted another transaction", err)
	}
}

func TestRecheckDeploymentAtCommit(t *testing.T) {
	root := slot(t)
	put(t, root, "plugin.json", plugin("2.4.0"))
	tx := newTransaction(root, "2.4.0", "2.5.0")
	// A concurrent same-version switch to native is invisible to SemVer.
	put(t, root, nativeRel(), image(runtime.GOOS, runtime.GOARCH))
	if err := tx.apply(map[string][]byte{"plugin.json": plugin("2.5.0")}, false); Reason(err) != "noVerifiedAsset" {
		t.Fatal("universal install replaced a native deployment", err)
	}
	if !isNative(root) || LocalVersion(root) != "2.4.0" {
		t.Fatal("slot changed")
	}
	put(t, root, ".git", []byte("gitdir: source"))
	put(t, root, MarkerName, []byte(`{"phase":"committed","token":"old"}`))
	if _, err := Recover(root); Reason(err) != "gitCheckout" {
		t.Fatal("recovery touched a checkout", err)
	}
	if !exists(filepath.Join(root, MarkerName)) {
		t.Fatal("marker removed")
	}
}
