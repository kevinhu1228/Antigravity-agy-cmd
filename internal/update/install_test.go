package update

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
)

func fakeRelease(t *testing.T, native bool) (*Service, []byte, []byte, Asset) {
	t.Helper()
	root := slot(t)
	t.Setenv("AGY_CMD_PLUGINS_DIR", filepath.Dir(root))
	put(t, root, "plugin.json", plugin("2.4.0"))
	put(t, root, sidecarPath, read(t, repoRoot, sidecarPath))
	files := sourceFiles(t)
	files["plugin.json"] = plugin("2.5.0")
	files["package.json"] = plugin("2.5.0")
	if native {
		m := minimum()
		m.RequiredFiles = append(m.RequiredFiles, nativeRel())
		files[nativeRel()] = image(runtime.GOOS, runtime.GOARCH)
		files[bundlePath] = toJSON(t, m)
		put(t, root, nativeRel(), files[nativeRel()])
	}
	entries := map[string][]byte{}
	for p, b := range files {
		entries["agy-cmd-v2.5.0/"+p] = b
	}
	archive := zipFiles(t, entries)
	s := New(root)
	name := s.assetNames("2.5.0")[0]
	doc := signTestAsset(t, s, "2.5.0", digest(archive), name)
	asset := Asset{name, downloadPrefix + "v2.5.0/" + name, digest(archive)}
	s.transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		t.Errorf("unexpected request to %s", r.URL)
		return reply(404, ""), nil
	})
	return s, archive, doc, asset
}

func TestSignedInstallAndSecondCheck(t *testing.T) {
	for _, native := range []bool{false, true} {
		t.Run(fmt.Sprint("native=", native), func(t *testing.T) {
			s, archive, doc, asset := fakeRelease(t, native)
			checks, downloads := 0, 0
			s.transport = roundTrip(func(r *http.Request) (*http.Response, error) {
				switch r.URL.String() {
				case s.candidates("official")[0]:
					checks++
					return reply(200, string(doc)), nil
				case asset.AssetURL:
					downloads++
					return reply(200, string(archive)), nil
				}
				t.Errorf("unexpected URL %s", r.URL)
				return reply(404, ""), nil
			})
			ctx := context.Background()
			release := s.Check(ctx, "manual", "official", "", false)
			if reason := s.Eligible(release, "2.4.0", ""); reason != "" {
				t.Fatal(reason)
			}
			req := Request{Version: "2.5.0", Expected: &release.Asset, Automatic: true, Source: "official"}
			result := s.Install(ctx, req)
			if !result.OK || result.Version != "2.5.0" || result.VerifiedSHA256 != asset.AssetSHA256 || result.PreviousVersion != "2.4.0" ||
				LocalVersion(s.root) != "2.5.0" || downloads != 1 || checks != 2 || s.Busy() {
				t.Fatalf("%+v %d/%d", result, downloads, checks)
			}
			if isNative(s.root) != native {
				t.Error("changed runtime variant")
			}
			if again := s.Install(ctx, req); again.Reason != "releaseChanged" || !again.AlreadyCurrent || again.CurrentVersion != "2.5.0" || downloads != 1 {
				t.Fatal(again)
			}
		})
	}
}

func TestAssetPinAndUnsignedAPIFallback(t *testing.T) {
	s, archive, doc, a := fakeRelease(t, false)
	ctx := context.Background()
	downloads := 0
	api := fmt.Sprintf(`{"tag_name":"v2.5.0","assets":[{"name":%q,"digest":"sha256:%s","browser_download_url":%q}]}`, a.AssetName, a.AssetSHA256, a.AssetURL)
	s.transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		switch r.URL.String() {
		case a.AssetURL:
			downloads++
			return reply(200, string(archive)), nil
		case latestAPI:
			return reply(200, api), nil
		default:
			return reply(200, string(doc)), nil
		}
	})
	req := Request{Version: "2.4.1", Source: "official"}
	if changed := s.Install(ctx, req); changed.Reason != "releaseChanged" || changed.LatestRelease == nil || changed.LatestRelease.Asset != a || changed.Diagnostics.Step != "verify-release" {
		t.Fatal(changed)
	}
	req.Version = "2.5.0"
	mismatch := a
	mismatch.AssetSHA256 = strings.Repeat("f", 64)
	req.Expected = &mismatch
	if changed := s.Install(ctx, req); changed.Reason != "releaseChanged" || changed.LatestRelease == nil || changed.LatestRelease.Asset != a {
		t.Fatal(changed)
	}
	req.Automatic = true
	req.Expected = &a
	doc = []byte("{}")
	if got := s.Install(ctx, req); got.Reason != "unverifiedSignature" || downloads != 0 {
		t.Fatal(got, downloads)
	}
	req.Automatic = false
	if got := s.Install(ctx, req); !got.OK || downloads != 1 {
		t.Fatal(got, downloads)
	}
}

func TestBusyAndChangedDuringDownload(t *testing.T) {
	s, archive, doc, a := fakeRelease(t, false)
	entered, resume := make(chan struct{}), make(chan struct{})
	var count atomic.Int32
	s.transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		if r.URL.String() == a.AssetURL {
			if count.Add(1) == 1 {
				close(entered)
			}
			<-resume
			return reply(200, string(archive)), nil
		}
		return reply(200, string(doc)), nil
	})
	ctx := context.Background()
	req := Request{Source: "official", Version: "2.5.0", Expected: &a}
	out := make(chan Result, 1)
	go func() { out <- s.Install(ctx, req) }()
	select {
	case <-entered:
	case got := <-out:
		t.Fatal("unexpected early result", got)
	}
	if !s.Busy() {
		t.Error("missing busy flag")
	}
	if got := s.Install(ctx, req); got.Reason != "busy" || !s.Busy() {
		t.Error(got)
	}
	put(t, s.root, "plugin.json", plugin("2.4.1"))
	close(resume)
	got := <-out
	if got.Reason != "releaseChanged" || s.Busy() || LocalVersion(s.root) != "2.4.1" {
		t.Fatal(got)
	}
	if _, err := os.Lstat(filepath.Join(s.root, MarkerName)); !os.IsNotExist(err) {
		t.Fatal(err)
	}
}
