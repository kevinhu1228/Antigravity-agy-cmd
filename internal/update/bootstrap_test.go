package update

import (
	"bytes"
	"context"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
)

func bootstrapArchive(t *testing.T, files map[string][]byte) []byte {
	t.Helper()
	entries := make(map[string][]byte, len(files))
	for rel, data := range files {
		entries["agy-cmd-v"+LocalVersion(repoRoot)+"/"+rel] = data
	}
	return zipFiles(t, entries)
}

func stageReject(t *testing.T, s *Service, input Bootstrap, reason string) {
	t.Helper()
	dir := t.TempDir()
	if got, err := s.Stage(context.Background(), input, dir); got != "" || Reason(err) != reason {
		t.Fatalf("want %s, got digest %q, error %v", reason, got, err)
	}
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 {
		t.Fatal("invalid package left staged files", entries, err)
	}
}

func TestStageOfflineVerifiedContents(t *testing.T) {
	s := testService(t)
	files, err := sourceBundle(nativeSource(t))
	if err != nil {
		t.Fatal(err)
	}
	files["docs/not-shipped.txt"] = []byte("ignored")
	archive := bootstrapArchive(t, files)
	hash := digest(archive)
	base := t.TempDir()
	name := "my local.zip"
	put(t, base, name, archive)
	put(t, base, "SHA256SUMS.txt", []byte("\ufeff# comment\r\n"+strings.ToUpper(hash)+"  *sub\\"+name+"\r\n"+hash+"\tfiles/"+name+"\n"))
	offline := Bootstrap{Archive: filepath.Join(base, name), Checksums: filepath.Join(base, "SHA256SUMS.txt")}
	for _, input := range []Bootstrap{offline, {Archive: offline.Archive, SHA256: strings.ToUpper(hash), Version: "v" + LocalVersion(repoRoot)}} {
		dir := filepath.Join(t.TempDir(), "private!% stage")
		if err := os.Mkdir(dir, 0700); err != nil {
			t.Fatal(err)
		}
		got, err := s.Stage(context.Background(), input, dir)
		if err != nil || got != hash {
			t.Fatal(got, err)
		}
		for _, rel := range []string{"plugin.json", nativeRel(), "hooks.json", sidecarPath, bundlePath} {
			if !bytes.Equal(read(t, dir, rel), files[rel]) {
				t.Fatal("archive bytes changed before installation", rel)
			}
		}
		if info, err := os.Stat(NativePath(dir)); err != nil || runtime.GOOS != "windows" && info.Mode().Perm()&0100 == 0 {
			t.Fatal("native executable missing", err)
		}
		absent(t, filepath.Join(dir, "docs"))
		target := slot(t)
		syncTo(t, dir, target)
		if !bytes.Equal(read(t, target, sidecarPath), PinSidecar(files[sidecarPath], target)) {
			t.Fatal("did not rebind staged sidecar")
		}
	}
	if LocalVersion(s.root) != "2.4.0" {
		t.Fatal("staging modified the installed version")
	}
	wrong := strings.Repeat("0", 64)
	for _, input := range []Bootstrap{{Archive: offline.Archive}, {Archive: offline.Archive, SHA256: "bad"}, {Archive: offline.Archive, SHA256: wrong}} {
		stageReject(t, s, input, "integrity")
	}
	for _, sums := range []string{hash + "  other.zip", hash + "  " + name + "\n" + wrong + "  " + name} {
		put(t, base, "SHA256SUMS.txt", []byte(sums))
		stageReject(t, s, offline, "integrity")
	}
	offline.SHA256 = hash // Explicit digest wins over the offline sums file.
	offline.Version = "1.0.1"
	stageReject(t, s, offline, "version")
	offline.Version = ""
	if _, err := s.Stage(context.Background(), offline, base); Reason(err) != "pathConflict" || !bytes.Equal(read(t, base, name), archive) {
		t.Fatal("nonempty output changed", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := s.Stage(ctx, offline, t.TempDir()); Reason(err) != "timeout" {
		t.Fatal("cancelled staging", err)
	}
}

func TestStageRejectsInvalidArchiveBeforeWriting(t *testing.T) {
	s := testService(t)
	files, err := sourceBundle(nativeSource(t))
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		file   string
		data   []byte
		reason string
	}{
		{"../outside", []byte("bad"), "archive"},
		{nativeRel(), []byte("wrong image"), "incomplete"},
		{nativeRel(), nil, "incomplete"},
		{"hooks/stop.mjs", nil, "incomplete"},
		{"package.json", plugin("99.0.1"), "version"},
		{bundlePath, toJSON(t, minimum()), "incomplete"},
		{sidecarPath, renderSidecar(files[sidecarPath], t.TempDir(), true), "incomplete"},
		{"", nil, "portableArchive"},
	} {
		fixture := maps.Clone(files)
		if tc.file == "" {
			fixture = sourceFiles(t)
		} else if tc.data == nil {
			delete(fixture, tc.file)
		} else {
			fixture[tc.file] = tc.data
		}
		archive := bootstrapArchive(t, fixture)
		dir := t.TempDir()
		put(t, dir, "input.zip", archive)
		stageReject(t, s, Bootstrap{Archive: filepath.Join(dir, "input.zip"), SHA256: digest(archive)}, tc.reason)
		absent(t, filepath.Join(dir, "outside"))
	}
}

func TestStageBoundsAndDownloadFailures(t *testing.T) {
	s := testService(t)
	tmp := t.TempDir()
	put(t, tmp, "large", []byte("x"))
	large := filepath.Join(tmp, "large")
	if err := os.Truncate(large, maxDownload+1); err != nil {
		t.Fatal(err)
	}
	stageReject(t, s, Bootstrap{Archive: large, SHA256: strings.Repeat("1", 64)}, "size")
	stageReject(t, s, Bootstrap{Archive: "not-opened", Checksums: large}, "size")

	v := LocalVersion(repoRoot)
	name := "agy-cmd-v" + v + "-" + platformID + ".zip"
	generic := bootstrapArchive(t, sourceFiles(t))
	for _, tc := range []struct {
		status int
		sums   string
		want   string
		count  int
	}{
		{404, "", "download", 1},
		{200, strings.Repeat("x", maxChecksums+1), "size", 1},
		{200, digest(generic) + "  agy-cmd-v" + v + ".zip", "integrity", 1},
		{200, strings.Repeat("0", 64) + "  " + name, "integrity", 2},
		{200, digest(generic) + "  " + name, "incomplete", 2},
	} {
		hits := 0
		s.transport = roundTrip(func(r *http.Request) (*http.Response, error) {
			hits++
			if strings.HasSuffix(r.URL.Path, "/SHA256SUMS.txt") {
				res := reply(tc.status, tc.sums)
				res.ContentLength = -1
				return res, nil
			}
			return reply(200, string(generic)), nil
		})
		stageReject(t, s, Bootstrap{Version: v}, tc.want)
		if hits != tc.count {
			t.Fatalf("expected %d requests, made %d", tc.count, hits)
		}
	}
}

func TestStageRechecksOutputAfterDownload(t *testing.T) {
	s := testService(t)
	files, err := sourceBundle(nativeSource(t))
	if err != nil {
		t.Fatal(err)
	}
	data := bootstrapArchive(t, files)
	dir, v := t.TempDir(), LocalVersion(repoRoot)
	s.transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		if strings.HasSuffix(r.URL.Path, "/SHA256SUMS.txt") {
			return reply(200, digest(data)+"  agy-cmd-v"+v+"-"+platformID+".zip"), nil
		}
		put(t, dir, "hooks/unverified.mjs", []byte("other writer"))
		return reply(200, string(data)), nil
	})
	if _, err := s.Stage(context.Background(), Bootstrap{Version: v}, dir); Reason(err) != "pathConflict" {
		t.Fatal("mixed unverified files into an approved installation source", err)
	}
	absent(t, filepath.Join(dir, "plugin.json"))
	if string(read(t, dir, "hooks/unverified.mjs")) != "other writer" {
		t.Fatal("changed another writer's file")
	}
}

func TestStageOnlyPinnedOfficialVersion(t *testing.T) {
	s := testService(t)
	for _, v := range []string{"", "main", "v1.2", "01.2.3", "v1.2.3-rc", "1.2.3+meta", "v1.2.3/../main"} {
		stageReject(t, s, Bootstrap{Version: v}, "version")
	}
	v := LocalVersion(repoRoot)
	stageReject(t, s, Bootstrap{Version: v, Checksums: "unexpected"}, "integrity")
	files, err := sourceBundle(nativeSource(t))
	if err != nil {
		t.Fatal(err)
	}
	archive := bootstrapArchive(t, files)
	hash := digest(archive)
	name := "agy-cmd-v" + v + "-" + platformID + ".zip"
	prefix := downloadPrefix + "v" + v + "/"
	sumsURL, zipURL := prefix+"SHA256SUMS.txt", prefix+name
	sumsCDN, zipCDN := "https://objects.githubusercontent.com/checksums", "https://release-assets.githubusercontent.com/asset"
	var hits []string
	s.transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		hits = append(hits, r.URL.String())
		res := reply(302, "")
		switch r.URL.String() {
		case sumsURL:
			res.Header.Set("Location", sumsCDN)
		case zipURL:
			res.Header.Set("Location", zipCDN)
		case sumsCDN:
			return reply(200, hash+"  "+name+"\n"), nil
		case zipCDN:
			return reply(200, string(archive)), nil
		default:
			t.Errorf("unapproved fallback %s", r.URL)
		}
		return res, nil
	})
	if got, err := s.Stage(context.Background(), Bootstrap{Version: "v" + v, SHA256: hash}, t.TempDir()); got != hash || err != nil || !slices.Equal(hits, []string{sumsURL, sumsCDN, zipURL, zipCDN}) {
		t.Fatal(got, err, hits)
	}
	hits = nil
	stageReject(t, s, Bootstrap{Version: v, SHA256: strings.Repeat("0", 64)}, "integrity")
	if !slices.Equal(hits, []string{sumsURL, sumsCDN}) {
		t.Fatal("download attempted with mismatched pin", hits)
	}
	for _, endpoint := range []string{sumsURL, zipURL} {
		s.transport = roundTrip(func(r *http.Request) (*http.Response, error) {
			if r.URL.String() == endpoint {
				res := reply(302, "")
				res.Header.Set("Location", mirror1+endpoint)
				return res, nil
			}
			if r.URL.String() == sumsURL {
				return reply(200, hash+"  "+name), nil
			}
			t.Errorf("followed mirror %s", r.URL)
			return reply(404, ""), nil
		})
		stageReject(t, s, Bootstrap{Version: v}, "redirect")
	}
}
