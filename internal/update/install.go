package update

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
)

// Request contains only the identity the user or automatic cycle approved.
// URLs are always rediscovered by Check; none is fetched from the request body.
type Request struct {
	Version   string
	Source    string
	Lang      string
	Expected  *Asset
	Automatic bool
}

type LatestRelease struct {
	Asset
	CurrentVersion string `json:"currentVersion"`
	LatestVersion  string `json:"latestVersion"`
	ReleaseTag     string `json:"releaseTag"`
	ReleaseURL     string `json:"releaseUrl"`
	PublishedAt    string `json:"publishedAt,omitempty"`
}

type Result struct {
	OK                bool           `json:"ok"`
	Status            string         `json:"status"`
	PreviousVersion   string         `json:"previousVersion,omitempty"`
	Version           string         `json:"version,omitempty"`
	ReleaseTag        string         `json:"releaseTag,omitempty"`
	ReleaseURL        string         `json:"releaseUrl,omitempty"`
	VerifiedAssetName string         `json:"verifiedAssetName,omitempty"`
	VerifiedSHA256    string         `json:"verifiedSha256,omitempty"`
	Reason            string         `json:"reason,omitempty"`
	Diagnostics       *Diagnostics   `json:"diagnostics,omitempty"`
	LatestRelease     *LatestRelease `json:"latestRelease,omitempty"`
	AlreadyCurrent    bool           `json:"alreadyCurrent,omitempty"`
	CurrentVersion    string         `json:"currentVersion,omitempty"`
	RetryAt           int64          `json:"retryAt,omitempty"`
}

func failure(err error, step string) Result {
	return Result{Status: "error", Reason: Reason(err), Diagnostics: diagnostics(err, step)}
}

func (s *Service) inspect() (string, error) {
	if s.root == "" || !filepath.IsAbs(s.root) {
		return "", problem("notInstalled")
	}
	if err := guardTarget(s.root); err != nil {
		return "", err
	}
	if !standardSlot(s.root) {
		return "", problem("notInstalled")
	}
	if _, err := recoverForWrite(s.root); err != nil {
		return "", err
	}
	if err := checkParents(s.root, sidecarPath); err != nil {
		return "", err
	}
	raw, err := regularFile(s.root, "plugin.json")
	var id identity
	if err != nil || decode(raw, &id) != nil || id.Name != pluginName || NormalizeVersion(id.Version) == "" {
		return "", problem("notInstalled")
	}
	panel, err := regularFile(s.root, sidecarPath)
	if err != nil || !json.Valid(panel) {
		return "", problem("notInstalled")
	}
	if isNative(s.root) != s.native {
		return "", problem("releaseChanged")
	}
	return NormalizeVersion(id.Version), nil
}

func sameAsset(pinned *Asset, found Asset) bool {
	return pinned == nil || pinned.AssetURL == found.AssetURL &&
		strings.EqualFold(pinned.AssetSHA256, found.AssetSHA256) &&
		(pinned.AssetName == "" || pinned.AssetName == found.AssetName)
}

// A background install must not blacklist a new release because an older
// process is still running. Manual updates keep the precise locked-file error.
func (req Request) deploymentError(err error, step string) Result {
	r := failure(err, step)
	if req.Automatic && r.Reason == "locked" && r.Diagnostics.Step == "cleanup" {
		r.Reason = "busy"
	}
	return r
}

func (s *Service) verify(req Request, current string, r Release) *Result {
	fail := func(reason string) *Result {
		result := failure(problem(reason), "verify-release")
		return &result
	}
	if !r.OK {
		switch r.Reason {
		case "rateLimit":
			result := fail("rateLimit")
			result.RetryAt = r.RetryAt
			return result
		case "timeout":
			return fail("timeout")
		default:
			return fail("releaseCheck")
		}
	}
	latest := stableTag(r)
	changed := fail("releaseChanged")
	if latest.text == "" || r.CurrentVersion != current {
		return changed
	}
	if r.Status == "current" || compare(latest, parseVersion(current)) <= 0 {
		changed.AlreadyCurrent = true
		changed.CurrentVersion = current
		return changed
	}
	if r.Status != "update" {
		return changed
	}
	if latest.text != req.Version || !sameAsset(req.Expected, r.Asset) {
		if !req.Automatic || s.signed(r) {
			next := &LatestRelease{CurrentVersion: current, LatestVersion: r.LatestVersion, ReleaseTag: r.ReleaseTag, ReleaseURL: r.ReleaseURL, PublishedAt: r.PublishedAt}
			if ValidAsset(r.Asset) {
				next.Asset = r.Asset
			}
			if latest.text != req.Version || next.AssetURL != "" {
				changed.LatestRelease = next
			}
		}
		return changed
	}
	if !ValidAsset(r.Asset) || !s.allowedName(r.LatestVersion, r.AssetName) {
		return fail("noVerifiedAsset")
	}
	if req.Automatic {
		if reason := s.Eligible(r, current, ""); reason != "" {
			return fail(reason)
		}
	}
	return nil
}

// Install performs a fresh, independent check before downloading. Verification
// and download do not hold the installation lock. apply re-checks the installed
// version after taking that lock, preventing an intervening install being lost.
func (s *Service) Install(ctx context.Context, req Request) Result {
	if !s.installing.CompareAndSwap(false, true) {
		return failure(problem("busy"), "start")
	}
	defer s.installing.Store(false)
	req.Version = NormalizeVersion(req.Version)
	if req.Version == "" || req.Expected != nil && !ValidAsset(*req.Expected) || req.Automatic && req.Expected == nil {
		return failure(problem("releaseChanged"), "start")
	}
	current, err := s.inspect()
	if err != nil {
		return req.deploymentError(err, "inspect")
	}
	release := s.Check(ctx, "manual", req.Source, req.Lang, true)
	if fail := s.verify(req, current, release); fail != nil {
		return *fail
	}
	data, err := s.download(ctx, release.Asset, effectiveSource(req.Source, req.Lang))
	if err != nil {
		return failure(err, "download")
	}
	files, err := readArchive(data, maxUnpacked)
	if err != nil {
		return failure(err, "validate-archive")
	}
	selected, err := prepare(files, req.Version, s.root, s.native)
	if err != nil {
		return failure(err, "validate-archive")
	}
	if ctx.Err() != nil {
		return failure(problem("timeout"), "stage")
	}
	tx := newTransaction(s.root, current, req.Version)
	if err = tx.apply(selected, false); err != nil {
		return req.deploymentError(err, "replace")
	}
	return Result{
		OK: true, Status: "updated", PreviousVersion: current, Version: req.Version,
		ReleaseTag: release.ReleaseTag, ReleaseURL: release.ReleaseURL,
		VerifiedAssetName: release.AssetName, VerifiedSHA256: release.AssetSHA256,
	}
}
