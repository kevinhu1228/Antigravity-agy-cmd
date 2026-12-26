package main

import (
	"bytes"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestInstallationOperands(t *testing.T) {
	t.Setenv("AGY_CMD_VERSION", "")
	for _, args := range [][]string{
		{"--checksums", "sums", "--config-dir", "dir", "--archive", "release.zip", "--json"},
		{"-Checksums", "sums", "--config-dir", "dir", "-Archive", "release.zip", "--json"},
	} {
		spec, rest, err := installArgs(args)
		if err != nil || spec.Checksums != "sums" || spec.Archive != "release.zip" || !slices.Equal(rest, []string{"--install", "--config-dir", "dir", "--json"}) {
			t.Fatal(spec, rest, err)
		}
	}
	for _, bad := range [][]string{{"--archive"}, {"--archive", ""}, {"--version", "--json"}, {"--sha256", "digest"}, {"--checksums", "sums"}} {
		if _, _, err := installArgs(bad); err == nil {
			t.Fatalf("accepted %v", bad)
		}
	}
	t.Setenv("AGY_CMD_VERSION", "v2.18.4")
	if spec, _, err := installArgs(nil); err != nil || spec.Version != "v2.18.4" {
		t.Fatal(spec, err)
	}
}

func TestRejectedArchiveNeverAppliesSettings(t *testing.T) {
	dir := t.TempDir()
	for _, key := range []string{"TMP", "TEMP", "TMPDIR", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"} {
		t.Setenv(key, dir)
	}
	t.Setenv("AGY_CMD_VERSION", "")
	archive := filepath.Join(dir, "bad.zip")
	if err := os.WriteFile(archive, []byte("bad"), 0600); err != nil {
		t.Fatal(err)
	}
	var out, errOut bytes.Buffer
	status := installer(dir, []string{"--archive", archive, "--sha256", strings.Repeat("0", 64), "--state-dir", filepath.Join(dir, "state"), "--plan-tier", "paid"}, &out, &errOut)
	if status != 1 || out.Len() > 0 || !strings.Contains(errOut.String(), "integrity") {
		t.Fatal(status, out.String(), errOut.String())
	}
	list, e := os.ReadDir(dir)
	if e != nil || len(list) != 1 || list[0].Name() != "bad.zip" {
		t.Fatal("failed package left files", e, list)
	}
}

func TestDevelopmentRootNeverUsesCWD(t *testing.T) {
	dir := t.TempDir()
	t.Chdir(dir)
	for _, key := range []string{"AGY_CMD_DEV_ROOT", "PLUGIN_ROOT", "AGY_PLUGIN_ROOT"} {
		t.Setenv(key, "relative")
	}
	if bundleRoot() == dir {
		t.Fatal("implicitly trusted cwd")
	}
	t.Setenv("AGY_PLUGIN_ROOT", dir)
	if bundleRoot() != dir {
		t.Fatal("ignored explicit path")
	}
	t.Setenv("PLUGIN_ROOT", filepath.Join(dir, "other"))
	if bundleRoot() != filepath.Join(dir, "other") {
		t.Fatal("precedence")
	}
	t.Setenv("AGY_CMD_DEV_ROOT", filepath.Join(dir, "dev"))
	if bundleRoot() != filepath.Join(dir, "dev") {
		t.Fatal("dev root not exclusive")
	}
	if code := run([]string{"hook", "Unknown"}); code != 2 {
		t.Fatal(code)
	}
}
