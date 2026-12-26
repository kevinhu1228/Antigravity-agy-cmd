package update

import (
	"context"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
)

const maxChecksums = 64 << 10

// Bootstrap is the explicit checksum-based installer protocol. The panel's
// signed automatic update channel never uses it.
type Bootstrap struct {
	Version, Archive, Checksums, SHA256 string
}

func stableVersion(raw string) string {
	v := parseVersion(raw)
	if v.text != strings.Join(v.core[:], ".") {
		return ""
	}
	return v.text
}

// Match the old installer: plain or binary shasum records, both directory
// separators, and repeated identical digests but no conflicting entries.
func checksumFor(data []byte, name string) (string, error) {
	found := ""
	for line := range strings.SplitSeq(strings.TrimPrefix(string(data), "\ufeff"), "\n") {
		line = strings.TrimSpace(line)
		if len(line) < 66 || (line[64] != ' ' && line[64] != '\t') || !validDigest(line[:64]) {
			continue
		}
		entry := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(line[64:]), "*"))
		if path.Base(strings.ReplaceAll(entry, `\`, "/")) != name {
			continue
		}
		hash := strings.ToLower(line[:64])
		if found != "" && found != hash {
			return "", problem("integrity")
		}
		found = hash
	}
	if found == "" {
		return "", problem("integrity")
	}
	return found, nil
}

func readInput(name string, limit int64) ([]byte, error) {
	info, err := os.Stat(name)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, badArchive
	}
	if info.Size() > limit {
		return nil, problem("size")
	}
	f, err := os.Open(name)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, limit+1))
	if int64(len(data)) > limit {
		return nil, problem("size")
	}
	return data, err
}

func (s *Service) bootstrapData(ctx context.Context, input Bootstrap, version string) ([]byte, string, error) {
	hash := strings.ToLower(strings.TrimSpace(input.SHA256))
	if input.SHA256 != "" && !validDigest(hash) {
		return nil, "", problem("integrity")
	}
	if input.Archive != "" {
		if hash == "" {
			if input.Checksums == "" {
				return nil, "", problem("integrity")
			}
			data, err := readInput(input.Checksums, maxChecksums)
			if err != nil {
				return nil, "", err
			}
			hash, err = checksumFor(data, filepath.Base(input.Archive))
			if err != nil {
				return nil, "", err
			}
		}
		data, err := readInput(input.Archive, maxDownload)
		if err != nil {
			return nil, "", err
		}
		return data, hash, verifyDigest(data, hash)
	}
	if input.Checksums != "" {
		return nil, "", problem("integrity")
	}
	base := downloadPrefix + "v" + version + "/"
	name := "agy-cmd-v" + version + "-" + platformID + ".zip"
	sums, err := s.get(ctx, base+"SHA256SUMS.txt", checksumRequest)
	if err != nil {
		return nil, "", err
	}
	if !sums.ok() {
		return nil, "", problem("download")
	}
	expected, err := checksumFor(sums.data, name)
	if err != nil || hash != "" && hash != expected {
		return nil, "", problem("integrity")
	}
	data, err := s.verifiedArchive(ctx, base+name, expected, installerRequest)
	return data, expected, err
}

func emptyStage(dir string) bool {
	if !filepath.IsAbs(dir) || checkDirectory(dir) != nil {
		return false
	}
	entries, err := os.ReadDir(dir)
	return err == nil && len(entries) == 0
}

// Stage verifies one release before writing any files. dir is a new, empty
// private directory owned and cleaned up by the caller. No code is executed.
func (s *Service) Stage(ctx context.Context, input Bootstrap, dir string) (string, error) {
	if ctx.Err() != nil {
		return "", problem("timeout")
	}
	if !emptyStage(dir) {
		return "", problem("pathConflict")
	}
	version := stableVersion(input.Version)
	if version == "" && (input.Version != "" || input.Archive == "") {
		return "", problem("version")
	}
	data, hash, err := s.bootstrapData(ctx, input, version)
	if err != nil {
		return "", err
	}
	files, err := readArchive(data, maxUnpacked)
	if err != nil {
		return "", err
	}
	if version == "" {
		var id identity
		if decode(files["plugin.json"], &id) != nil {
			return "", incomplete
		}
		version = stableVersion(id.Version)
	}
	// Only an explicitly supplied, valid portable archive can be handed
	// back to the older installer. A remote release must always be native.
	_, exe := files["hooks/agy-cmd.exe"]
	_, bin := files["hooks/agy-cmd"]
	native := input.Archive == "" || exe || bin
	// Sync later reads this directory as a local source. Do not mix in files
	// another writer added while the request was in progress.
	if !emptyStage(dir) {
		return "", problem("pathConflict")
	}
	selected, err := selectBundle(files, version, "", native, "")
	if err != nil {
		return "", err
	}
	if _, ok := renderHooks(selected["hooks.json"], "", native); !ok {
		return "", incomplete
	}
	if !native {
		return "", problem("portableArchive")
	}
	for rel := range selected {
		if ctx.Err() != nil {
			return "", problem("timeout")
		}
		// Keep the verified archive bytes. Sync pins both manifests to
		// the final destination, never to this short-lived directory.
		if err := writeStaged(dir, rel, files[rel]); err != nil {
			return "", failed(err, "stage", rel, false)
		}
	}
	return hash, nil
}

func writeStaged(dir, rel string, data []byte) error {
	if err := checkParents(dir, rel); err != nil {
		return err
	}
	name := filepath.Join(dir, rel)
	if err := os.MkdirAll(filepath.Dir(name), 0700); err != nil {
		return err
	}
	mode := os.FileMode(0600)
	if rel == nativeRel() || strings.HasSuffix(rel, ".sh") {
		mode = 0700
	}
	f, err := os.OpenFile(name, os.O_CREATE|os.O_WRONLY|os.O_EXCL, mode)
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	return err
}
