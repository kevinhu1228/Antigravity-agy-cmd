package update

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
)

func fakeRelease(t *testing.T, native bool) (*Service, []byte, []byte, Asset) {
	t.Helper()
	s, files := releaseFiles(t, native)
	archive, doc, asset := packageRelease(t, s, files)
	return s, archive, doc, asset
}

func releaseFiles(t *testing.T, native bool) (*Service, map[string][]byte) {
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
	s := New(root)
	s.transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		t.Errorf("unexpected request to %s", r.URL)
		return reply(404, ""), nil
	})
	return s, files
}

func packageRelease(t *testing.T, s *Service, files map[string][]byte) ([]byte, []byte, Asset) {
	t.Helper()
	entries := map[string][]byte{}
	for p, b := range files {
		entries["agy-cmd-v2.5.0/"+p] = b
	}
	archive := zipFiles(t, entries)
	name := s.assetNames("2.5.0")[0]
	asset := Asset{name, downloadPrefix + "v2.5.0/" + name, digest(archive)}
	doc := signTestAsset(t, s, "2.5.0", asset.AssetSHA256, name)
	return archive, doc, asset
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

func TestCandidateValidationMatrix(t *testing.T) {
	for _, native := range []bool{false, true} {
		for _, variant := range []string{"valid", "schema", "root", "directory", "core", "runtime", "handler", "bootstrap", "absent", "no-pre"} {
			t.Run(fmt.Sprintf("native=%t/%s", native, variant), func(t *testing.T) {
				s, files := releaseFiles(t, native)
				var m Manifest
				if err := decode(files[bundlePath], &m); err != nil {
					t.Fatal(err)
				}
				var hooks map[string]map[string]any
				if err := decode(files["hooks.json"], &hooks); err != nil {
					t.Fatal(err)
				}
				router := hooks["agy-cmd-router"]
				switch variant {
				case "schema":
					m.SchemaVersion = 2
				case "root":
					m.BundleRootFiles = append(m.BundleRootFiles, "extra.json")
				case "directory":
					m.BundleDirs = append(m.BundleDirs, "agents")
				case "core":
					m.BundleRootFiles = m.BundleRootFiles[1:]
				case "runtime":
					const name = "sidecars/panel/server-runtime.mjs"
					m.RequiredFiles = slices.DeleteFunc(m.RequiredFiles, func(s string) bool { return s == name })
					delete(files, name)
				case "handler":
					router["Stop"] = []any{map[string]any{}}
				case "bootstrap":
					router["Stop"] = []any{map[string]any{"command": "node Stop bootstrap.mjs"}}
				case "absent":
					router["Stop"] = []any{map[string]any{"command": "node Stop missing.mjs"}}
				case "no-pre":
					delete(router, "PreToolUse")
				}
				files[bundlePath], files["hooks.json"] = toJSON(t, m), toJSON(t, hooks)
				valid := variant == "valid" || variant == "no-pre" && !native
				src := t.TempDir()
				for name, b := range files {
					put(t, src, name, b)
				}
				archive, doc, asset := packageRelease(t, s, files)
				put(t, src, "input.zip", archive)
				input := Bootstrap{Archive: filepath.Join(src, "input.zip"), SHA256: asset.AssetSHA256}
				if !valid {
					before, err := sourceBundle(s.root)
					if err != nil {
						t.Fatal(err)
					}
					defer func() {
						after, err := sourceBundle(s.root)
						if err != nil || !reflect.DeepEqual(before, after) {
							t.Error("installed contents changed", err)
						}
						absent(t, filepath.Join(s.root, MarkerName))
						siblings, err := os.ReadDir(filepath.Dir(s.root))
						if err != nil || len(siblings) != 1 {
							t.Error("unexpected transaction", siblings, err)
						}
					}()
					stageReject(t, s, input, "incomplete")
					if _, _, err := Sync(src, s.root); Reason(err) != "incomplete" {
						t.Fatalf("sync: %v", err)
					}
				} else if !native {
					stageReject(t, s, input, "portableArchive")
				}
				api := fmt.Sprintf(`{"tag_name":"v2.5.0","assets":[{"name":%q,"digest":"sha256:%s","browser_download_url":%q}]}`, asset.AssetName, asset.AssetSHA256, asset.AssetURL)
				for _, fallback := range []bool{false, true} {
					if valid && !fallback {
						continue
					} // signed success is covered by TestSignedInstallAndSecondCheck
					downloads := 0
					s.transport = roundTrip(func(r *http.Request) (*http.Response, error) {
						switch r.URL.String() {
						case asset.AssetURL:
							downloads++
							return reply(200, string(archive)), nil
						case latestAPI:
							return reply(200, api), nil
						}
						if fallback {
							return reply(404, ""), nil
						}
						return reply(200, string(doc)), nil
					})
					req := Request{Source: "official", Version: "2.5.0", Expected: &asset, Automatic: true}
					if fallback {
						if result := s.Install(context.Background(), req); result.Reason != "unverifiedSignature" || downloads != 0 {
							t.Fatal("unsigned automatic", result, downloads)
						}
						req.Automatic = false
					}
					result := s.Install(context.Background(), req)
					if downloads != 1 || result.OK != valid || !valid && (result.Reason != "incomplete" || result.Diagnostics.Step != "validate-archive") {
						t.Fatalf("fallback=%t: %+v downloads=%d", fallback, result, downloads)
					}
					if valid && !bytes.Equal(read(t, s.root, "plugin.json"), files["plugin.json"]) {
						t.Fatal("candidate not committed")
					}
				}
			})
		}
	}
}
