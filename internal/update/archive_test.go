package update

import (
	"archive/zip"
	"bytes"
	"encoding/binary"
	"io/fs"
	"strings"
	"testing"
)

func zipFiles(t testing.TB, files map[string][]byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	for name, b := range files {
		h := zip.FileHeader{Name: name, Method: zip.Deflate}
		if strings.HasSuffix(name, ".json") {
			h.Method = zip.Store
		}
		f, err := w.CreateHeader(&h)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = f.Write(b); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestStrictZipReader(t *testing.T) {
	files := map[string][]byte{"root/": nil, "root/plugin.json": []byte("{}"), "root/hooks/stop.mjs": bytes.Repeat([]byte("line"), 1024)}
	good := zipFiles(t, files)
	got, err := readArchive(good, maxUnpacked)
	if err != nil || len(got) != 2 || !bytes.Equal(got["hooks/stop.mjs"], files["root/hooks/stop.mjs"]) {
		t.Fatal(err)
	}
	if _, err := readArchive(good, 512); Reason(err) != "size" {
		t.Error("aggregate size limit", err)
	}
	for _, name := range []string{"../outside", "nested/./a", "bad//path", "name. ", "foo:bar", "aux.txt", "lpt²", "NUL", `folder\name`, "/absolute", "a\x00b", "folder/..", "n\x7f", "?", "bad\xff"} {
		raw := zipFiles(t, map[string][]byte{"root/" + name: []byte("contents")})
		if _, err := readArchive(raw, maxUnpacked); Reason(err) != "archive" {
			t.Errorf("accepted %q", name)
		}
	}
	for _, pair := range [][2]string{{"one/a", "two/b"}, {"one/a", "one/A"}, {"one/É", "one/E\u0301"}, {"one/file", "one/file/child"}} {
		raw := zipFiles(t, map[string][]byte{pair[0]: []byte("a"), pair[1]: []byte("b")})
		if _, err := readArchive(raw, maxUnpacked); Reason(err) != "archive" {
			t.Errorf("accepted conflicting paths %q", pair)
		}
	}
	raw := zipFiles(t, map[string][]byte{"root/file.json": []byte("123")})
	off := bytes.Index(raw, []byte("PK\x01\x02"))
	for name, mutate := range map[string]func([]byte){
		"bad CRC":              func(d []byte) { d[44] ^= 1 },
		"spoofed local name":   func(d []byte) { d[31] ^= 1 },
		"encrypted":            func(d []byte) { d[6] |= 1; d[off+8] |= 1 },
		"inconsistent flags":   func(d []byte) { d[6] |= 1 },
		"invalid local offset": func(d []byte) { binary.LittleEndian.PutUint32(d[off+42:], 0xffffffff) },
		"split record":         func(d []byte) { d[len(d)-18] = 1 },
		"unsupported method":   func(d []byte) { d[8] = 4; d[off+10] = 4 },
		"ZIP64 sentinel":       func(d []byte) { binary.LittleEndian.PutUint32(d[off+24:], 0xffffffff) },
		"Unix link":            func(d []byte) { setZipLink(d[off:], 3) },
		"macOS link":           func(d []byte) { setZipLink(d[off:], 19) },
		"zero crc":             func(d []byte) { binary.LittleEndian.PutUint32(d[off+16:], 0) },
	} {
		x := bytes.Clone(raw)
		mutate(x)
		if _, err := readArchive(x, maxUnpacked); Reason(err) != "archive" {
			t.Errorf("%s: %v", name, err)
		}
	}
	for _, payload := range [][]byte{nil, []byte("not zip"), append(bytes.Clone(raw), 'x'), raw[:len(raw)-2]} {
		if _, err := readArchive(payload, maxUnpacked); Reason(err) != "archive" {
			t.Error("non ZIP", err)
		}
	}
	directory := zipFiles(t, map[string][]byte{"root/link/": nil})
	setZipLink(directory[bytes.Index(directory, []byte("PK\x01\x02")):], 19)
	if _, err := readArchive(directory, maxUnpacked); Reason(err) != "archive" {
		t.Error("a symlink may not masquerade as an empty directory")
	}
}

func setZipLink(cd []byte, host byte) {
	cd[5] = host
	binary.LittleEndian.PutUint32(cd[38:], 0120777<<16)
}

func FuzzReadArchive(f *testing.F) {
	f.Add(zipFiles(f, map[string][]byte{"root/plugin.json": []byte("{}")}))
	f.Add([]byte("PK\x03\x04"))
	f.Fuzz(func(t *testing.T, raw []byte) {
		files, err := readArchive(raw, 1<<16)
		if err != nil {
			return
		}
		n := 0
		for name, data := range files {
			if !fs.ValidPath(name) || strings.Contains(name, `\`) {
				t.Errorf("unsafe path %q", name)
			}
			n += len(data)
		}
		if n > 1<<16 {
			t.Errorf("exceeded output budget: %d", n)
		}
	})
}
