package panel

import (
	"context"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/settings"
	"github.com/zou172866/Antigravity-agy-cmd/internal/update"
)

type fakeUpdater struct {
	checks, installs   atomic.Int32
	release            update.Release
	result             update.Result
	checkHook          func()
	requested          update.Request
	mode, source, lang string
	fresh              bool
}

func (f *fakeUpdater) Check(ctx context.Context, mode, source, lang string, fresh bool) update.Release {
	f.checks.Add(1)
	f.mode, f.source, f.lang, f.fresh = mode, source, lang, fresh
	if f.checkHook != nil {
		f.checkHook()
	}
	return f.release
}
func (f *fakeUpdater) Install(ctx context.Context, req update.Request) update.Result {
	f.installs.Add(1)
	f.requested = req
	return f.result
}
func (f *fakeUpdater) Eligible(r update.Release, current, failed string) string {
	if current == r.LatestVersion {
		return "notUpdate"
	}
	if failed == r.LatestVersion {
		return "failedCircuitOpen"
	}
	if r.ManifestVerified == nil || !*r.ManifestVerified {
		return "unverifiedSignature"
	}
	return ""
}

func setupUpdate(t *testing.T) (*controller, *fakeUpdater) {
	t.Helper()
	root, state := isolate(t)
	verified := true
	asset := update.Asset{AssetName: "agy-cmd-v2.18.5.zip", AssetURL: settings.RepositoryURL + "/releases/download/v2.18.5/agy-cmd-v2.18.5.zip", AssetSHA256: strings.Repeat("a", 64)}
	backend := &fakeUpdater{
		release: update.Release{OK: true, Status: "update", CurrentVersion: "2.18.4", LatestVersion: "2.18.5", Asset: asset, ManifestVerified: &verified},
		result:  update.Result{OK: true, Status: "updated", Version: "2.18.5", PreviousVersion: "2.18.4", VerifiedAssetName: asset.AssetName, VerifiedSHA256: asset.AssetSHA256, ReleaseURL: settings.RepositoryURL + "/releases/tag/v2.18.5"},
	}
	ctl := newController(root, state)
	ctl.service = backend
	return ctl, backend
}

func TestUpdateAPI(t *testing.T) {
	ctl, fake := setupUpdate(t)
	ctx := context.Background()
	for _, sample := range []struct {
		path string
		body object
	}{
		{"/api/version", object{"mode": "bad"}}, {"/api/version", object{"fresh": 1}}, {"/api/version", object{"other": 1}},
		{"/api/update", object{"version": "not-semver"}}, {"/api/update", object{"version": "2.18.5", "source": "any"}},
		{"/api/update", object{"version": "2.18.5", "assetUrl": "file:///unknown"}},
		{"/api/update", object{"version": "2.18.5", "assetUrl": fake.release.AssetURL, "assetSha256": fake.release.AssetSHA256, "assetName": ""}},
		{"/api/auto-update-ack", object{"dismissNotice": false}},
	} {
		if code, _ := ctl.handle(ctx, sample.path, sample.body); code != 400 {
			t.Fatalf("%s %+v: %d", sample.path, sample.body, code)
		}
	}
	if fake.checks.Load() != 0 || fake.installs.Load() != 0 {
		t.Fatal("contacted updater on malformed input")
	}
	t.Setenv("AGY_CMD_DISABLE_AUTO_UPDATE_CHECK", "yes")
	if code, value := ctl.handle(ctx, "/api/version", object{"mode": "auto"}); code != 200 || value.(object)["disabled"] != true || fake.checks.Load() != 0 {
		t.Fatal("disabled check bypassed")
	}
	if _, err := settings.Update(ctl.dir, object{"updateSource": "official"}, true); err != nil {
		t.Fatal(err)
	}
	if code, _ := ctl.handle(ctx, "/api/version", object{"lang": "en", "fresh": true}); code != 200 || fake.source != "official" || fake.lang != "en" || !fake.fresh || fake.mode != "manual" {
		t.Fatal("missing saved source")
	}
	a := fake.release.Asset
	if code, _ := ctl.handle(ctx, "/api/update", object{"version": "2.18.5", "assetName": a.AssetName, "assetUrl": a.AssetURL, "assetSha256": a.AssetSHA256}); code != 200 || fake.requested.Automatic || !reflect.DeepEqual(fake.requested.Expected, &a) || fake.requested.Source != "official" {
		t.Fatalf("%d %+v", code, fake.requested)
	}
}

func TestAutoInstallEligibilityRecheckAndCircuit(t *testing.T) {
	ctl, fake := setupUpdate(t)
	ctx := context.Background()
	ctl.cycle(ctx)
	if fake.checks.Load() != 0 {
		t.Fatal("install is opt-in")
	}
	enable := func(on bool) {
		if _, err := settings.Update(ctl.dir, object{"autoUpdateInstall": on}, true); err != nil {
			t.Fatal(err)
		}
	}
	enable(true)
	fake.checkHook = func() { enable(false) }
	ctl.cycle(ctx)
	if fake.installs.Load() != 0 {
		t.Error("late disable ignored")
	}
	enable(true)
	fake.checkHook = nil
	verified := fake.release.ManifestVerified
	fake.release.ManifestVerified = nil
	ctl.cycle(ctx)
	if fake.installs.Load() != 0 {
		t.Error("unsigned update")
	}
	fake.release.ManifestVerified = verified
	success := fake.result
	fake.result = update.Result{Status: "error", Reason: "busy"}
	ctl.cycle(ctx)
	if settings.Read(ctl.dir).AutoUpdateState.FailedVersion != "" {
		t.Fatal("busy tripped circuit")
	}
	fake.result = update.Result{Status: "error", Reason: "download"}
	ctl.cycle(ctx)
	failed := settings.Read(ctl.dir).AutoUpdateState
	if failed.FailedVersion != "2.18.5" || failed.FailedReason != "download" || failed.FailedAt == "" {
		t.Fatal(failed)
	}
	count := fake.installs.Load()
	ctl.cycle(ctx)
	if fake.installs.Load() != count {
		t.Error("repeated failed version")
	}
	fake.result = success
	fake.release.LatestVersion = "2.18.6"
	fake.result.Version = "2.18.6"
	ctl.cycle(ctx)
	saved := settings.Read(ctl.dir).AutoUpdateState
	if !fake.requested.Automatic || fake.requested.Expected == nil || saved.FailedVersion != "" || saved.LastAutoUpdatedVersion != "2.18.6" || saved.LastAutoUpdatedSHA256 != fake.release.AssetSHA256 {
		t.Fatal(saved)
	}
	if code, _ := ctl.handle(ctx, "/api/auto-update-ack", object{"dismissNotice": true}); code != 200 || settings.Read(ctl.dir).AutoUpdateState.LastAutoUpdatedVersion != "" {
		t.Fatal("ack failed")
	}
}

func TestSchedulerWakeAndShutdown(t *testing.T) {
	ctl, fake := setupUpdate(t)
	signal := make(chan struct{}, 1)
	fake.checkHook = func() { signal <- struct{}{} }
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan struct{})
	go func() { defer close(done); ctl.schedule(ctx, time.Hour, 2*time.Hour) }()
	if code, _ := ctl.handle(ctx, "/api/settings", object{"autoUpdateInstall": true}); code != 200 {
		t.Fatal(code)
	}
	select {
	case <-signal:
	case <-time.After(2 * time.Second):
		t.Fatal("enable did not wake scheduler")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("scheduler leaked")
	}
}

func TestAutoCheckRevalidatesInstalledVersion(t *testing.T) {
	ctl, fake := setupUpdate(t)
	if _, err := settings.Update(ctl.dir, object{"autoUpdateInstall": true}, true); err != nil {
		t.Fatal(err)
	}
	fake.checkHook = func() {
		writeFile(t, filepath.Join(ctl.root, "plugin.json"), `{"name":"agy-cmd","version":"2.18.5"}`)
	}
	ctl.cycle(t.Context())
	if fake.checks.Load() != 1 || fake.installs.Load() != 0 {
		t.Fatal("retried installation after concurrent upgrade")
	}
}
