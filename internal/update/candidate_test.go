//go:build nativebundle

package update

import (
	"archive/zip"
	"bytes"
	"context"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

// TestNativeCandidateLifecycle runs only via scripts/native/bundle.test.mjs.
// No filesystem, key or HTTP endpoint from a real installation is used.
func TestNativeCandidateLifecycle(t *testing.T) {
	path := os.Getenv("AGY_CMD_TEST_NATIVE_ZIP")
	if !filepath.IsAbs(path) {
		t.Fatal("provide a candidate using scripts/native/bundle.test.mjs")
	}
	archive, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	hash := digest(archive)
	if hash != os.Getenv("AGY_CMD_TEST_NATIVE_SHA256") {
		t.Fatal("candidate SHA-256 mismatch")
	}
	files, err := readArchive(archive, maxUnpacked)
	if err != nil {
		t.Fatal(err)
	}
	zr, err := zip.NewReader(bytes.NewReader(archive), int64(len(archive)))
	if err != nil {
		t.Fatal(err)
	}
	executable := false
	for _, f := range zr.File {
		if strings.HasSuffix(f.Name, "/"+nativeRel()) {
			executable = f.Mode().IsRegular() && f.Mode().Perm() == 0755
		}
	}
	if !executable {
		t.Fatal("missing executable mode in archive")
	}
	root := slot(t)
	t.Setenv("AGY_CMD_PLUGINS_DIR", filepath.Dir(root))
	version := LocalVersion(repoRoot)
	selected, err := prepare(files, version, root, true)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := prepare(files, version, root, false); err == nil {
		t.Fatal("portable mode accepted native asset")
	}
	// Automatic installation must start within the same major, including at x.0.0.
	prior := version + "-rc.1"
	old := maps.Clone(selected)
	old["plugin.json"], old["package.json"] = plugin(prior), plugin(prior)
	old["README.md"] = []byte("previous package")
	old["retired.txt"] = []byte("old")
	if err := newTransaction(root, "", prior).apply(old, false); err != nil {
		t.Fatal(err)
	}
	put(t, root, "rules/keep.local.md", []byte("local rule"))
	put(t, filepath.Dir(root), "agy-dart/plugin.json", []byte("neighbor"))
	check := func(expected map[string][]byte) {
		t.Helper()
		for name, b := range expected {
			if !bytes.Equal(read(t, root, name), b) {
				t.Fatalf("different bytes for %s", name)
			}
		}
		if string(read(t, root, "rules/keep.local.md")) != "local rule" || string(read(t, filepath.Dir(root), "agy-dart/plugin.json")) != "neighbor" {
			t.Fatal("user file or sibling changed")
		}
		absent(t, filepath.Join(root, MarkerName))
	}
	check(old)
	for _, failUndo := range []bool{false, true} {
		tx := newTransaction(root, prior, version)
		tx.move = func(from, to string) error {
			if samePath(from, filepath.Join(tx.work, "next", "plugin.json")) || failUndo && strings.Contains(filepath.ToSlash(from), "/backup/prev/") {
				return syscall.EBUSY
			}
			return rename(from, to)
		}
		err = tx.apply(selected, false)
		if err == nil {
			t.Fatal("injected failure ignored")
		}
		if failUndo {
			if Reason(err) != "recovery" {
				t.Fatal(err)
			}
			if status, detail := MarkerStatus(root); status != "recovery" || detail["hasJournal"] != true {
				t.Fatal(status, detail)
			}
			if recovered, err := Recover(root); err != nil || recovered != "recovered" {
				t.Fatal(recovered, err)
			}
		} else if details := diagnostics(err, "replace"); !details.Restored || details.Path != "plugin.json" {
			t.Fatal(details)
		}
		absent(t, tx.work)
		check(old)
	}
	s := New(root)
	name := s.assetNames(version)[0]
	if filepath.Base(path) != name {
		t.Fatal("platform asset name mismatch")
	}
	doc := signTestAsset(t, s, version, hash, name)
	asset := Asset{name, downloadPrefix + "v" + version + "/" + name, hash}
	if _, ok := New(root).staticRelease(doc); ok {
		t.Fatal("temporary fixture key accepted by production trust roots")
	}
	checks, downloads := 0, 0
	s.transport = roundTrip(func(req *http.Request) (*http.Response, error) {
		switch req.URL.String() {
		case s.candidates("official")[0]:
			checks++
			return reply(200, string(doc)), nil
		case asset.AssetURL:
			downloads++
			return reply(200, string(archive)), nil
		}
		t.Errorf("unexpected request %s", req.URL)
		return reply(404, ""), nil
	})
	ctx := context.Background()
	latest := s.Check(ctx, "manual", "official", "", true)
	if reason := s.Eligible(latest, "2.18.4", ""); reason != "majorUpgrade" {
		t.Fatalf("v2 automatic upgrade: %q", reason)
	}
	if latest.Asset != asset || s.Eligible(latest, prior, "") != "" {
		t.Fatal(latest)
	}
	result := s.Install(ctx, Request{Version: version, Expected: &asset, Automatic: true, Source: "official"})
	if !result.OK || result.VerifiedSHA256 != hash || result.PreviousVersion != prior || result.Version != version || checks != 2 || downloads != 1 {
		t.Fatal(result, checks, downloads)
	}
	check(selected)
	absent(t, filepath.Join(root, "retired.txt"))
	t.Logf("%s bytes=%d sha256=%s signed install, rollback and recovery passed", name, len(archive), hash)
}
