package update

import (
	"context"
	"crypto/ed25519"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	rawManifest    = "https://raw.githubusercontent.com/" + repo + "/main/latest.json"
	mirrorManifest = "https://cdn.jsdelivr.net/gh/" + repo + "@main/latest.json"
	latestAPI      = "https://api.github.com/repos/" + repo + "/releases/latest"
	mirror1        = "https://ghfast.top/"
	mirror2        = "https://gh-proxy.com/"
)

// Service is shared by the manual panel endpoints and the opt-in automatic cycle.
// Separate slots keep a source switch independent from any pending request.
type Service struct {
	root       string
	native     bool
	transport  http.RoundTripper
	now        func() time.Time
	keys       map[string]ed25519.PublicKey
	slots      map[string]*checkSlot
	installing atomic.Bool
}

type checkSlot struct {
	sync.Mutex
	pending               *flight
	cached                Release
	manualUntil, nextAuto time.Time
	rateLimits            int
}

type flight struct {
	version  string
	done     chan struct{}
	result   Release
	canceled bool
}

func New(root string) *Service {
	return &Service{root: root, native: isNative(root), now: time.Now, keys: trustedKeys(), transport: http.DefaultTransport,
		slots: map[string]*checkSlot{"cn": {}, "official": {}},
	}
}

func (s *Service) Busy() bool { return s.installing.Load() }

func effectiveSource(source, lang string) string {
	switch strings.TrimSpace(source) {
	case "cn":
		return "cn"
	case "official":
		return "official"
	}
	if strings.HasPrefix(strings.ToLower(strings.TrimSpace(lang)), "en") {
		return "official"
	}
	return "cn"
}

func (s *Service) candidates(source string) []string {
	raw, mirror := rawManifest, mirrorManifest
	if source == "cn" {
		return []string{mirror, mirror1 + raw, mirror2 + raw, raw, latestAPI}
	}
	return []string{raw, mirror, latestAPI}
}

// Ordinary checks share a request per source and installed version. An
// installation always obtains a fresh response, independent of that request.
func (s *Service) Check(ctx context.Context, mode, source, lang string, fresh bool) Release {
	current := LocalVersion(s.root)
	auto := mode == "auto"
	idle := Release{OK: true, Status: "idle", CurrentVersion: current}
	fail := func(reason string) Release { return Release{Status: "error", CurrentVersion: current, Reason: reason} }
	if !auto && mode != "manual" {
		return fail("invalidMode")
	}
	if current == "" {
		if auto {
			return idle
		}
		return fail("localVersion")
	}
	key := effectiveSource(source, lang)
	slot := s.slots[key]
	for ctx.Err() == nil {
		slot.Lock()
		now := s.now()
		cached := slot.cached
		if cached.Reason == "rateLimit" && (now.UnixMilli() < cached.RetryAt || (auto && slot.rateLimits >= 4)) {
			slot.Unlock()
			if auto {
				return idle
			}
			return cached
		}
		if active := slot.pending; !fresh && active != nil && active.version == current {
			slot.Unlock()
			select {
			case <-ctx.Done():
				continue
			case <-active.done:
			}
			// The prior caller disconnected. Retry using our own live context.
			if active.canceled {
				continue
			}
			if auto && !active.result.OK {
				return idle
			}
			return active.result
		}
		if !fresh && cached.CurrentVersion == current && (auto && now.Before(slot.nextAuto) ||
			!auto && cached.OK && now.Before(slot.manualUntil)) {
			slot.Unlock()
			if auto && !cached.OK {
				return idle
			}
			return cached
		}
		p := &flight{version: current, done: make(chan struct{})}
		slot.pending = p
		slot.Unlock()
		result := s.checkLatest(ctx, current, key)
		slot.Lock()
		p.canceled = ctx.Err() != nil
		if slot.pending == p {
			slot.pending = nil
			if !p.canceled {
				slot.save(&result, s.now(), !auto && !fresh)
			}
		}
		p.result = result
		close(p.done)
		slot.Unlock()
		if p.canceled {
			break
		}
		if auto && !result.OK {
			return idle
		}
		return result
	}
	if auto {
		return idle
	}
	return fail("timeout")
}

func (slot *checkSlot) save(r *Release, now time.Time, dedupe bool) {
	slot.manualUntil = time.Time{}
	if dedupe && r.OK {
		slot.manualUntil = now.Add(5 * time.Second)
	}
	if r.Reason == "rateLimit" && r.RetryAt == 0 {
		slot.rateLimits = min(slot.rateLimits+1, 4)
		r.RetryAt = now.Add(time.Minute << (slot.rateLimits - 1)).UnixMilli()
	} else {
		slot.rateLimits = 0
	}
	switch {
	case r.RetryAt != 0:
		slot.nextAuto = time.UnixMilli(r.RetryAt)
	case r.OK:
		slot.nextAuto = now.Add(6 * time.Hour)
	default:
		slot.nextAuto = now.Add(30 * time.Minute)
	}
	slot.cached = *r
}

func (s *Service) checkLatest(ctx context.Context, current, source string) Release {
	failure := Release{Status: "error", CurrentVersion: current, Reason: "network"}
	for _, candidate := range s.candidates(source) {
		if ctx.Err() != nil {
			failure.Reason = "timeout"
			break
		}
		api := candidate == latestAPI
		kind := manifestRequest
		if api {
			kind = apiRequest
		}
		res, err := s.get(ctx, candidate, kind)
		if err != nil {
			failure.Reason = Reason(err)
			continue
		}
		if !res.ok() {
			if !api {
				continue
			}
			switch {
			case res.limited():
				failure.Reason = "rateLimit"
				failure.RetryAt = res.retryAt(s.now())
			case res.code == http.StatusNotFound:
				failure.Reason = "noRelease"
			default:
				failure.Reason = "http"
				failure.HTTPStatus = res.code
			}
			return failure
		}
		var r Release
		var valid bool
		if api {
			r, valid = s.apiRelease(res.data)
		} else {
			r, valid = s.staticRelease(res.data)
		}
		if !valid {
			failure.Reason = "invalidRelease"
			continue
		}
		r.OK = true
		r.CurrentVersion = current
		r.ReleaseURL = releases + "/tag/" + strings.ReplaceAll(url.PathEscape(r.ReleaseTag), "+", "%2B")
		if compare(parseVersion(r.LatestVersion), parseVersion(current)) <= 0 {
			return Release{OK: true, Status: "current", CurrentVersion: current, LatestVersion: r.LatestVersion, ReleaseTag: r.ReleaseTag, ReleaseURL: r.ReleaseURL}
		}
		r.Status = "update"
		return r
	}
	return failure
}

func (s *Service) apiRelease(data []byte) (Release, bool) {
	var doc struct {
		Tag         string `json:"tag_name"`
		PublishedAt string `json:"published_at"`
		Draft       bool   `json:"draft"`
		Prerelease  bool   `json:"prerelease"`
		Assets      []struct {
			Name   string `json:"name"`
			URL    string `json:"browser_download_url"`
			Digest string `json:"digest"`
		} `json:"assets"`
	}
	if decode(data, &doc) != nil || doc.Draft || doc.Prerelease {
		return Release{}, false
	}
	latest := parseVersion(doc.Tag)
	if latest.text == "" || len(latest.pre) > 0 {
		return Release{}, false
	}
	verified := false
	r := Release{LatestVersion: latest.text, ReleaseTag: strings.TrimSpace(doc.Tag), PublishedAt: doc.PublishedAt, ManifestVerified: &verified}
	for _, name := range s.assetNames(latest.text) {
		expected := downloadPrefix + r.ReleaseTag + "/" + name
		for _, item := range doc.Assets {
			if item.Name != name || strings.TrimSpace(item.URL) != expected {
				continue
			}
			hash, ok := strings.CutPrefix(strings.ToLower(strings.TrimSpace(item.Digest)), "sha256:")
			if ok && validDigest(hash) {
				r.Asset = Asset{name, expected, hash}
				r.AssetFormat = "zip"
				return r, true
			}
		}
	}
	// A release without a bound digest can be displayed, never installed.
	return r, true
}

func (r response) limited() bool {
	return r.code == 429 || (r.code == 403 && (r.headers.Get("Retry-After") != "" || r.headers.Get("X-Ratelimit-Remaining") == "0" ||
		strings.Contains(strings.ToLower(string(r.data)), "secondary rate limit")))
}

func (r response) retryAt(now time.Time) int64 {
	var at int64
	for _, name := range []string{"Retry-After", "X-Ratelimit-Reset"} {
		if name == "X-Ratelimit-Reset" && r.headers.Get("X-Ratelimit-Remaining") != "0" {
			continue
		}
		n, err := strconv.ParseInt(strings.TrimSpace(r.headers.Get(name)), 10, 64)
		if err != nil || n < 0 || n > 8640000000000 {
			continue
		}
		deadline := n * 1000
		if name == "Retry-After" {
			deadline += now.UnixMilli()
		}
		if deadline > now.UnixMilli() {
			at = max(at, deadline)
		}
	}
	return at
}
