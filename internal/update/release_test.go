package update

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestVersions(t *testing.T) {
	for _, bad := range []string{"", "2.5", "1.2.3-", "2.5.0-01", "1.2.3-rc..2", "v01.2.3", "V1.0.0", "1.2.3+_", "1.2.3.0"} {
		if NormalizeVersion(bad) != "" {
			t.Errorf("accepted %q", bad)
		}
	}
	if got := NormalizeVersion(" v2.4.1-beta.0+build.1 "); got != "2.4.1-beta.0+build.1" {
		t.Fatal(got)
	}
	versions := []string{"2.4.1", "v2.5.0-0", "2.5.0-1", "2.5.0-alpha", "2.5.0-alpha.1", "2.5.0-beta", "2.5.0-rc.1", "2.5.0", "2.10.0", "2.99999999999999999999999.0", "2.100000000000000000000000.0", "3.0.0"}
	for i := 1; i < len(versions); i++ {
		left, right := parseVersion(versions[i-1]), parseVersion(versions[i])
		if compare(left, right) != -1 || compare(right, left) != 1 || compare(left, left) != 0 {
			t.Errorf("%s < %s", versions[i-1], versions[i])
		}
	}
	if compare(parseVersion("2.3.4+x"), parseVersion("2.3.4+1")) != 0 {
		t.Error("build metadata affected precedence")
	}
	root := t.TempDir()
	put(t, root, "plugin.json", []byte("invalid"))
	put(t, root, "package.json", []byte("\ufeff{\"version\":\"v2.4.1\"}"))
	if got := LocalVersion(root); got != "2.4.1" {
		t.Fatal(got)
	}
}

func put(t testing.TB, base, name string, data []byte) {
	t.Helper()
	p := filepath.Join(base, filepath.FromSlash(name))
	if err := os.MkdirAll(filepath.Dir(p), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, data, 0644); err != nil {
		t.Fatal(err)
	}
}

func read(t testing.TB, base, name string) []byte {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(base, filepath.FromSlash(name)))
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func toJSON(t testing.TB, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestPublishedManifest(t *testing.T) {
	// Cross-language fixture from the frozen source tree. No private key is used.
	doc := read(t, "testdata", "latest-v2.18.4.json")
	s := New(t.TempDir())
	r, ok := s.staticRelease(doc)
	if !ok || r.AssetName == "" || r.SignatureKeyID != "agy-cmd-release-2026-01" {
		t.Fatal(r)
	}
	for _, field := range []string{"version", "tag", "publishedAt", "assetName", "assetUrl", "assetSha256", "assetFormat", "signature"} {
		var payload map[string]any
		if err := json.Unmarshal(doc, &payload); err != nil {
			t.Fatal(err)
		}
		payload[field] = fmt.Sprint(payload[field]) + "1"
		if _, ok := s.staticRelease(toJSON(t, payload)); ok {
			t.Errorf("accepted altered %q", field)
		}
	}
}

func signTestRelease(t testing.TB, s *Service, ver, digest string) []byte {
	return signTestAsset(t, s, ver, digest, "agy-cmd-v"+ver+".zip")
}

func signTestAsset(t testing.TB, s *Service, ver, digest, name string) []byte {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	s.keys = map[string]ed25519.PublicKey{"fixture": pub}
	return signedFixture(t, priv, ver, digest, name)
}

func signedFixture(t testing.TB, priv ed25519.PrivateKey, ver, digest, name string) []byte {
	t.Helper()
	// Construct independently of the Go canonicalizer to pin Node's exact field order and trailing LF.
	url := downloadPrefix + "v" + ver + "/" + name
	text := "agy-cmd-release-manifest-v1\nrepo=zou172866/Antigravity-agy-cmd\nversion=" + ver + "\ntag=v" + ver + "\npublishedAt=2026-11-01\nassetName=" + name + "\nassetUrl=" + url + "\nassetSha256=" + digest + "\nassetFormat=zip\n"
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, []byte(text)))
	return toJSON(t, map[string]any{
		"version": ver, "tag": "v" + ver, "publishedAt": "2026-11-01",
		"assetName": name, "assetUrl": url, "assetSha256": digest, "assetFormat": "zip",
		"signature": map[string]string{"alg": "ed25519", "keyId": "fixture", "value": sig},
	})
}

func TestVerifyAgainAndAutoInstallGuards(t *testing.T) {
	s := New(t.TempDir())
	raw := signTestRelease(t, s, "2.5.0", strings.Repeat("b", 64))
	r, ok := s.staticRelease(raw)
	if !ok {
		t.Fatal("test signature rejected")
	}
	r.Status = "update"
	for _, c := range []struct{ cur, failed, want string }{
		{"2.4.0", "", ""}, {"2.5.0", "", "notUpdate"}, {"bad", "", "invalidVersion"},
		{"1.0.0", "", "majorUpgrade"}, {"2.4.0", "v2.5.0", "failedCircuitOpen"},
	} {
		if got := s.Eligible(r, c.cur, c.failed); got != c.want {
			t.Errorf("%+v, got %q", c, got)
		}
	}
	check := func(mutate func(*Release), reason string) {
		t.Helper()
		copy := r
		mutate(&copy)
		if got := s.Eligible(copy, "2.4.0", ""); got != reason {
			t.Errorf("want %q, got %q", reason, got)
		}
	}
	check(func(r *Release) { r.AssetSHA256 = "bad" }, "noVerifiedAsset")
	check(func(r *Release) { r.AssetSHA256 = strings.Repeat("a", 64) }, "unverifiedSignature")
	check(func(r *Release) { r.ReleaseTag = "v2.4.9" }, "invalidVersion")
	check(func(r *Release) { r.Signature = nil }, "unverifiedSignature")
	check(func(r *Release) { r.SignatureKeyID = "other" }, "unverifiedSignature")
	check(func(r *Release) { r.PublishedAt = "x\nextra=1" }, "unverifiedSignature")
	check(func(r *Release) { r.AssetURL = downloadPrefix + "v2.5.1/" + r.AssetName }, "unverifiedSignature")
	for _, bad := range []string{"http://github.com/x.zip", r.AssetURL + "?x", r.AssetURL + "/y", downloadPrefix + "v2.5.0/other.zip"} {
		a := r.Asset
		a.AssetURL = bad
		if ValidAsset(a) {
			t.Errorf("accepted unbound asset %q", bad)
		}
	}
}

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func reply(code int, text string) *http.Response {
	return &http.Response{StatusCode: code, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(text)), ContentLength: int64(len(text))}
}

func testService(t *testing.T) *Service {
	root := filepath.Join(t.TempDir(), "plugins", "agy-cmd")
	put(t, root, "plugin.json", []byte("{\"name\":\"agy-cmd\",\"version\":\"2.4.0\"}"))
	s := New(root)
	s.transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		t.Errorf("unexpected network request %s", r.URL)
		return nil, errors.New("offline")
	})
	return s
}

func TestSourcePrioritiesAndConcurrentSwitch(t *testing.T) {
	s := testService(t)
	b := signTestRelease(t, s, "2.6.0", strings.Repeat("b", 64))
	// Give both replies the same trust anchors without mutating the checker during concurrent calls.
	sa := New("")
	a := signTestRelease(t, sa, "2.5.0", strings.Repeat("a", 64))
	s.keys["older"] = sa.keys["fixture"]
	a = []byte(strings.ReplaceAll(string(a), "\"fixture\"", "\"older\""))
	started, finish := make(chan struct{}), make(chan struct{})
	var mirrors, official atomic.Int32
	s.transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		switch r.URL.String() {
		case mirrorManifest:
			if mirrors.Add(1) == 1 {
				close(started)
			}
			<-finish
			return reply(200, string(a)), nil
		case rawManifest:
			official.Add(1)
			return reply(200, string(b)), nil
		default:
			t.Errorf("unexpected URL %s", r.URL)
			return reply(404, ""), nil
		}
	})
	var wg sync.WaitGroup
	for i := 0; i < 12; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if r := s.Check(context.Background(), "manual", "auto", "zh", false); r.LatestVersion != "2.5.0" {
				t.Errorf("mirror reply %+v", r)
			}
		}()
	}
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("mirror check never started")
	}
	r := s.Check(context.Background(), "manual", "auto", "en-US", false)
	close(finish)
	wg.Wait()
	if r.LatestVersion != "2.6.0" || mirrors.Load() != 1 || official.Load() != 1 {
		t.Errorf("inflight leaked across source: %+v %d/%d", r, mirrors.Load(), official.Load())
	}
	if got := s.Check(context.Background(), "manual", "official", "zh", false); got.LatestVersion != "2.6.0" || official.Load() != 1 {
		t.Fatal("stale response poisoned cache")
	}
	s.Check(context.Background(), "manual", "official", "zh", true)
	if official.Load() != 2 {
		t.Fatal("fresh check reused cache")
	}
}

func TestFallbackCacheRateLimits(t *testing.T) {
	s := testService(t)
	now := time.Unix(123456, 0)
	s.now = func() time.Time { return now }
	hits := 0
	digest := strings.Repeat("a", 64)
	api := fmt.Sprintf("{\"tag_name\":\"v2.5.0\",\"assets\":[{\"name\":\"agy-cmd-v2.5.0.zip\",\"digest\":\"sha256:%s\",\"browser_download_url\":\"%sv2.5.0/agy-cmd-v2.5.0.zip\"}]}", digest, downloadPrefix)
	s.transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		if r.URL.String() != latestAPI {
			return reply(200, "{}"), nil
		}
		hits++
		switch hits {
		case 1:
			return nil, errors.New("offline")
		case 2:
			return reply(200, api), nil
		default:
			res := reply(429, "{}")
			res.Header.Set("Retry-After", "120")
			return res, nil
		}
	})
	check := func(mode string) Release { return s.Check(context.Background(), mode, "cn", "", false) }
	if r := check("manual"); r.Reason != "network" {
		t.Fatal(r)
	}
	if r := check("manual"); r.Status != "update" || r.AssetSHA256 != digest || s.Eligible(r, r.CurrentVersion, "") != "unverifiedSignature" {
		t.Fatal(r)
	}
	if r := check("manual"); r.Status != "update" || hits != 2 {
		t.Fatal("manual dedupe")
	}
	now = now.Add(7 * time.Hour)
	if r := check("auto"); r.Status != "idle" {
		t.Fatal(r)
	}
	if r := check("manual"); r.Reason != "rateLimit" || r.RetryAt != now.Add(2*time.Minute).UnixMilli() || hits != 3 {
		t.Fatal(r, hits)
	}
}

func FuzzNormalizeVersion(f *testing.F) {
	for _, seed := range []string{"v1.2.3-alpha+7", "v", "000.1.0", "2.3.4+5"} {
		f.Add(seed)
	}
	f.Fuzz(func(t *testing.T, input string) {
		normalized := NormalizeVersion(input)
		if normalized != "" && (NormalizeVersion(normalized) != normalized || strings.ContainsAny(normalized, "/\\:\n\x00")) {
			t.Fatalf("unexpected version %q", normalized)
		}
	})
}
