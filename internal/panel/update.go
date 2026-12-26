package panel

import (
	"context"
	"fmt"
	"io"
	"strings"
	"sync/atomic"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/settings"
	"github.com/zou172866/Antigravity-agy-cmd/internal/update"
)

type updater interface {
	Check(context.Context, string, string, string, bool) update.Release
	Eligible(update.Release, string, string) string
	Install(context.Context, update.Request) update.Result
}

type controller struct {
	management
	service                         updater
	wake                            chan struct{}
	installing, restarting, cycling atomic.Bool
	onUpdated                       func(update.Result) bool
	errors                          io.Writer
}

func newController(root, dir string) *controller {
	c := &controller{
		management: management{root: root, dir: dir, instance: fsx.Token()[:16]},
		service:    update.New(root), wake: make(chan struct{}, 1), errors: io.Discard,
	}
	c.running = c.version()
	return c
}

func (c *controller) handle(ctx context.Context, route string, data object) (int, any) {
	switch route {
	case "/api/version":
		return c.check(ctx, data)
	case "/api/update":
		return c.manualUpdate(ctx, data)
	case "/api/auto-update-ack":
		if msg := unexpected(data, "dismissNotice"); msg != "" {
			return problem(400, msg)
		}
		if val, ok := data["dismissNotice"]; ok && val != true {
			return problem(400, "Field 'dismissNotice' must be true")
		}
		if _, err := settings.UpdateAutoState(c.dir, clearNotice()); err != nil {
			return apiError(err)
		}
		return 200, object{"ok": true, "autoUpdateNotice": nil}
	}
	status, body := c.dispatch(route, data, true)
	if route == "/api/settings" && status == 200 && body["autoUpdateInstallEffective"] == true && (data["autoUpdateInstall"] == true || data["autoUpdateCheck"] == true) {
		select {
		case c.wake <- struct{}{}:
		default:
		}
	}
	return status, body
}

func (c *controller) check(ctx context.Context, data object) (int, any) {
	if msg := unexpected(data, "mode", "fresh", "lang"); msg != "" {
		return problem(400, msg)
	}
	mode := "manual"
	if raw, ok := data["mode"]; ok {
		if raw != "manual" && raw != "auto" {
			return problem(400, "Invalid 'mode' value: expected 'manual' or 'auto'")
		}
		mode = raw.(string)
	}
	fresh, boolean := data["fresh"].(bool)
	if _, ok := data["fresh"]; ok && !boolean {
		return problem(400, "Field 'fresh' must be a boolean")
	}
	s := settings.Read(c.dir)
	if mode == "auto" && !effective(s).check {
		return 200, object{"ok": true, "status": "idle", "currentVersion": c.version(), "disabled": true}
	}
	return 200, c.service.Check(ctx, mode, s.UpdateSource, protocol.Str(data["lang"]), fresh)
}

func (c *controller) manualUpdate(ctx context.Context, data object) (int, any) {
	if msg := unexpected(data, "version", "assetName", "assetUrl", "assetSha256", "lang"); msg != "" {
		return problem(400, msg)
	}
	req := update.Request{Version: update.NormalizeVersion(protocol.Str(data["version"])), Lang: protocol.Str(data["lang"])}
	if req.Version == "" {
		return problem(400, "Invalid or missing 'version' SemVer string")
	}
	name, hasName := data["assetName"]
	url, hasURL := data["assetUrl"]
	sha, hasSHA := data["assetSha256"]
	if hasName || hasURL || hasSHA {
		asset := update.Asset{}
		asset.AssetName, _ = name.(string)
		asset.AssetURL, _ = url.(string)
		asset.AssetSHA256, _ = sha.(string)
		asset.AssetSHA256 = strings.ToLower(asset.AssetSHA256)
		if (hasName && asset.AssetName == "") || !update.ValidAsset(asset) {
			return problem(400, "Expected a release asset URL and SHA-256 digest, with an optional archive filename")
		}
		req.Expected = &asset
	}
	req.Source = settings.Read(c.dir).UpdateSource
	result := c.install(ctx, req)
	if result.Reason == "busy" {
		return 200, object{"ok": false, "status": "error", "reason": "busy", "step": "start"}
	}
	return 200, result
}

func clearNotice() object {
	return object{
		"lastAutoUpdatedVersion": "", "lastAutoUpdatedFrom": "", "lastAutoUpdatedAt": "",
		"lastAutoUpdatedUrl": "", "lastAutoUpdatedAssetName": "", "lastAutoUpdatedSha256": "",
	}
}

func (c *controller) record(patch object) {
	if _, err := settings.UpdateAutoState(c.dir, patch); err != nil {
		fmt.Fprintf(c.errors, "[agy-cmd panel] could not persist update state: %v\n", err)
	}
}

func (c *controller) install(ctx context.Context, req update.Request) update.Result {
	if c.restarting.Load() || !c.installing.CompareAndSwap(false, true) {
		return update.Result{Status: "error", Reason: "busy"}
	}
	defer c.installing.Store(false)
	result := c.service.Install(ctx, req)
	if result.Status == "updated" {
		state := clearNotice()
		state["failedVersion"], state["failedReason"], state["failedAt"] = "", "", ""
		if req.Automatic {
			state["lastAutoUpdatedVersion"] = protocol.First(result.Version, req.Version)
			state["lastAutoUpdatedFrom"] = result.PreviousVersion
			state["lastAutoUpdatedAt"] = protocol.ISO(time.Now())
			state["lastAutoUpdatedUrl"] = result.ReleaseURL
			state["lastAutoUpdatedAssetName"] = protocol.First(result.VerifiedAssetName, req.Expected.AssetName)
			state["lastAutoUpdatedSha256"] = protocol.First(result.VerifiedSHA256, req.Expected.AssetSHA256)
		}
		c.record(state)
		if c.onUpdated != nil {
			c.restarting.Store(c.onUpdated(result))
		}
	} else if req.Automatic && ctx.Err() == nil {
		reason := protocol.First(result.Reason, "install")
		switch reason {
		case "gitCheckout", "notInstalled", "managedByHost", "busy", "releaseChanged", "unverifiedSignature":
		default:
			c.record(object{"failedVersion": req.Version, "failedReason": reason, "failedAt": protocol.ISO(time.Now())})
		}
	}
	return result
}

// A successful check never grants permission to install. Re-read settings
// after I/O and pass the exact verified identity to the transactional updater,
// which fetches and verifies it afresh before touching installed files.
func (c *controller) cycle(ctx context.Context) {
	if ctx.Err() != nil || !c.cycling.CompareAndSwap(false, true) {
		return
	}
	defer c.cycling.Store(false)
	s, err := settings.ReadStrict(c.dir)
	if err != nil || !effective(s).install || c.restarting.Load() || c.installing.Load() {
		return
	}
	release := c.service.Check(ctx, "auto", s.UpdateSource, "", false)
	current, err := settings.ReadStrict(c.dir)
	if err != nil || ctx.Err() != nil || !effective(current).install || current.UpdateSource != s.UpdateSource {
		return
	}
	if c.service.Eligible(release, c.version(), current.AutoUpdateState.FailedVersion) != "" {
		return
	}
	c.install(ctx, update.Request{Version: release.LatestVersion, Source: current.UpdateSource, Expected: &release.Asset, Automatic: true})
}

func (c *controller) schedule(ctx context.Context, delay, interval time.Duration) {
	initial := time.NewTimer(delay)
	defer initial.Stop()
	periodic := time.NewTicker(interval)
	defer periodic.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-initial.C:
		case <-periodic.C:
		case <-c.wake:
		}
		c.cycle(ctx)
	}
}
