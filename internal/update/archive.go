package update

import (
	"archive/zip"
	"bytes"
	"encoding/binary"
	"hash/crc32"
	"io"
	"io/fs"
	"regexp"
	"strings"
	"sync"
	"unicode"
	"unicode/utf8"
)

const maxUnpacked = 48 << 20
const badArchive = problem("archive")

var reserved = sync.OnceValue(func() *regexp.Regexp {
	return regexp.MustCompile(`(?i)^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)`)
})

// Validate on every OS using the component rules of the least permissive target.
func safeRel(name string) bool {
	if name == "." || !fs.ValidPath(name) || strings.ContainsAny(name, `\:*?"<>|`) {
		return false
	}
	for _, r := range name {
		if r < 32 || r == 127 {
			return false
		}
	}
	for _, p := range strings.Split(name, "/") {
		if strings.HasSuffix(p, ".") || strings.HasSuffix(p, " ") || reserved().MatchString(p) {
			return false
		}
	}
	return true
}

// archive/zip handles decompression and data descriptors. Check the extra
// invariants of the release format before opening files: no split/ZIP64 archive,
// and identical central/local names, flags, methods and fixed sizes.
func checkLayout(b []byte) (int, error) {
	if len(b) < 22 || !bytes.HasPrefix(b, []byte("PK\x03\x04")) {
		return 0, badArchive
	}
	le := binary.LittleEndian
	end := len(b) - 22
	for ; end >= max(0, len(b)-22-65535); end-- {
		if le.Uint32(b[end:]) == 0x06054b50 && int(le.Uint16(b[end+20:])) == len(b)-end-22 {
			break
		}
	}
	if end < max(0, len(b)-22-65535) {
		return 0, badArchive
	}
	e := b[end:]
	count := int(le.Uint16(e[10:]))
	start := int64(le.Uint32(e[16:]))
	if count == 0 || count > 4096 || le.Uint32(e[4:]) != 0 || int(le.Uint16(e[8:])) != count ||
		start+int64(le.Uint32(e[12:])) != int64(end) {
		return 0, badArchive
	}
	cd := b[start:end]
	for i := 0; i < count; i++ {
		if len(cd) < 46 || le.Uint32(cd) != 0x02014b50 || le.Uint16(cd[34:]) != 0 {
			return 0, badArchive
		}
		name := int(le.Uint16(cd[28:]))
		next := 46 + name + int(le.Uint16(cd[30:])) + int(le.Uint16(cd[32:]))
		local := int64(le.Uint32(cd[42:]))
		size := le.Uint32(cd[20:])
		if next > len(cd) || local+30 > start || size == 0xffffffff || le.Uint32(cd[24:]) == 0xffffffff {
			return 0, badArchive
		}
		h := b[local:start]
		if le.Uint32(h) != 0x04034b50 || !bytes.Equal(h[6:10], cd[8:12]) ||
			int(le.Uint16(h[26:])) != name || int64(30+name+int(le.Uint16(h[28:])))+int64(size) > int64(len(h)) ||
			!bytes.Equal(h[30:30+name], cd[46:46+name]) {
			return 0, badArchive
		}
		if le.Uint16(h[6:])&8 == 0 && !bytes.Equal(h[14:26], cd[16:28]) {
			return 0, badArchive
		}
		cd = cd[next:]
	}
	if len(cd) != 0 {
		return 0, badArchive
	}
	return count, nil
}

func readArchive(raw []byte, budget int) (map[string][]byte, error) {
	if len(raw) > maxDownload {
		return nil, problem("size")
	}
	count, err := checkLayout(raw)
	if err != nil {
		return nil, err
	}
	zr, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
	if err != nil || len(zr.File) != count {
		return nil, badArchive
	}
	files := make(map[string][]byte, len(zr.File))
	seen := make(map[string]bool, len(zr.File))
	root := ""
	for _, f := range zr.File {
		if f.Flags&0x41 != 0 || (f.Method != zip.Store && f.Method != zip.Deflate) ||
			(f.Method == zip.Store && f.CompressedSize64 != f.UncompressedSize64) {
			return nil, badArchive
		}
		mode := f.Mode()
		if mode.Type()&^fs.ModeDir != 0 || mode.IsDir() && f.UncompressedSize64 != 0 {
			return nil, badArchive
		}
		name := strings.TrimSuffix(f.Name, "/")
		// Reject decomposed marks instead of allowing two encodings of the same
		// entry to collide on a normalizing filesystem. Production names are ASCII.
		if !utf8.ValidString(name) || !safeRel(name) || strings.IndexFunc(name, func(r rune) bool { return unicode.Is(unicode.M, r) }) >= 0 {
			return nil, badArchive
		}
		top, rel, _ := strings.Cut(name, "/")
		if root == "" {
			root = top
		}
		key := strings.ToLower(name)
		if _, duplicate := seen[key]; duplicate || top != root || rel == "" && !mode.IsDir() {
			return nil, badArchive
		}
		seen[key] = mode.IsDir()
		if mode.IsDir() {
			continue
		}
		if f.UncompressedSize64 > uint64(budget) {
			return nil, problem("size")
		}
		reader, err := f.Open()
		if err != nil {
			return nil, badArchive
		}
		data, err := io.ReadAll(io.LimitReader(reader, int64(f.UncompressedSize64)+1))
		closeErr := reader.Close()
		if err != nil || closeErr != nil || uint64(len(data)) != f.UncompressedSize64 || crc32.ChecksumIEEE(data) != f.CRC32 {
			return nil, badArchive
		}
		budget -= len(data)
		files[rel] = data
	}
	for key := range seen {
		for i, c := range key {
			if c == '/' {
				if dir, ok := seen[key[:i]]; ok && !dir {
					return nil, badArchive
				}
			}
		}
	}
	return files, nil
}
