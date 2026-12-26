// Package transcript reads one bounded, consistent view per hook. File offsets
// are UTF-8 byte positions, not character indexes.
package transcript

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/store"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

type Object = protocol.Object

const (
	headBytes    = 64 << 10
	tailBytes    = 256 << 10
	workerMarker = `(?i)<swarm_worker\b|</swarm_worker>|You are the swarm's stall monitor|\[Swarm Worker\]`
	workerCue    = `(?i)swarm_worker|stall monitor|\[Swarm Worker\]|\\u00`
)

type Entry struct {
	Step   Object `json:"step"`
	Offset int64  `json:"byteOffset"`
}
type Window struct {
	Entries   []Entry `json:"entries"`
	Truncated bool    `json:"truncated"`
	FileSize  int64   `json:"fileSize"`
	Malformed int     `json:"malformedLines"`
	Status    string  `json:"readStatus"`
}
type Identity struct {
	Status string `json:"status"`
	Worker bool   `json:"isSubagent"`
	Source string `json:"source"`
	Rolled bool   `json:"rolledPastWindow"`
}
type Source struct {
	Path string
	Identity
	Tail Window
}

func Path(p Object) string {
	return protocol.Str(protocol.Pick(p, "transcriptPath", "transcript_path"))
}

func index(v any) int {
	if n, ok := protocol.Number(v); ok && n >= 0 {
		return int(n)
	}
	if s := protocol.Str(v); s != "" {
		if n, e := strconv.ParseFloat(s, 64); e == nil && n >= 0 && n < 1<<53 {
			return int(n)
		}
	}
	return -1
}
func refIndex(n int) any {
	if n < 0 {
		return nil
	}
	return n
}
func (e Entry) Key() string {
	if i := index(e.Step["step_index"]); i >= 0 {
		return "step:" + strconv.Itoa(i)
	}
	return "byte:" + strconv.FormatInt(e.Offset, 10)
}
func stamp(v any) int64 {
	if n, ok := protocol.Number(v); ok {
		return max(n, 0)
	}
	s := protocol.Str(v)
	if n, e := strconv.ParseInt(s, 10, 64); e == nil {
		return max(n, 0)
	}
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02T15:04:05", "2006-01-02"} {
		if t, e := time.Parse(layout, s); e == nil {
			return max(t.UnixMilli(), 0)
		}
	}
	return 0
}
func window(data []byte, offset, size int64, limit int) Window {
	w := Window{Entries: []Entry{}, Truncated: offset != 0, FileSize: size, Status: "ok"}
	if offset > 0 {
		n := bytes.IndexByte(data, '\n')
		if n < 0 {
			w.Status = "truncated_empty"
			return w
		}
		data = data[n+1:]
		offset += int64(n + 1)
	}
	for line := range bytes.SplitSeq(data, []byte{'\n'}) {
		here := offset
		offset += int64(len(line)) + 1
		line = bytes.TrimSpace(line)
		if len(line) == 0 {
			continue
		}
		d := protocol.Parse(line)
		if d == nil {
			w.Malformed++
			continue
		}
		w.Entries = append(w.Entries, Entry{d, here})
		if limit > 0 && len(w.Entries) >= limit {
			break
		}
	}
	if len(w.Entries) == 0 {
		switch {
		case w.Malformed > 0:
			w.Status = "malformed"
		case w.Truncated:
			w.Status = "truncated_empty"
		default:
			w.Status = "empty"
		}
	}
	return w
}
func readBlock(f *os.File, offset, size, limit int64) ([]byte, error) {
	if offset < 0 || offset >= size {
		return nil, io.EOF
	}
	data := make([]byte, min(size-offset, limit))
	_, e := f.ReadAt(data, offset)
	return data, e
}
func hasWorker(w Window) bool {
	for _, entry := range w.Entries {
		if entry.Step["type"] == "SYSTEM_MESSAGE" && textutil.Match(workerMarker, protocol.Str(entry.Step["content"])) {
			return true
		}
	}
	return false
}
func identify(w Window, partial string) Identity {
	if w.Status == "malformed" && partial == "" {
		return Identity{"unknown", false, "malformed", false}
	}
	if hasWorker(w) {
		return Identity{"confirmed", true, "swarm_worker_head", false}
	}
	system := textutil.Match(`"type"\s*:\s*"SYSTEM_MESSAGE"`, partial)
	if system && textutil.Match(workerMarker, partial) {
		return Identity{"confirmed", true, "swarm_worker_head_truncated", false}
	}
	user, subagent, count := false, false, 0
	for _, e := range w.Entries[:min(12, len(w.Entries))] {
		if e.Step["type"] == "USER_INPUT" {
			user = true
			break
		}
		if e.Step["type"] != "SYSTEM_MESSAGE" || idleNotice(e.Step) {
			continue
		}
		sender := Sender(protocol.Str(e.Step["content"]))
		if sender == "system" {
			continue
		}
		count++
		if sender != "" {
			subagent = true
		}
	}
	if !user && len(w.Entries) < 12 {
		if textutil.Match(`"type"\s*:\s*"USER_INPUT"`, partial) {
			user = true
		} else if system {
			sender := Sender(partial)
			if sender != "system" {
				count++
				subagent = subagent || sender != ""
			}
		}
	}
	switch {
	case user && w.FileSize > headBytes+tailBytes:
		return Identity{"unknown", false, "fork_window_gap", true}
	case user:
		return Identity{"not_applicable", false, "main_user_input", false}
	case subagent:
		return Identity{"confirmed", true, "subagent_message", false}
	case count >= 2 && len(w.Entries) > 0 && w.Entries[0].Step["type"] == "SYSTEM_MESSAGE":
		return Identity{"confirmed", true, "system_head", false}
	case len(w.Entries) == 0 && partial != "":
		// Some writers put "type" after a multi-megabyte content string.
		// A partial line cannot establish that this is the main session.
		return Identity{"unknown", false, "truncated_head", w.FileSize > headBytes+tailBytes}
	default:
		return Identity{"not_applicable", false, "unmatched", false}
	}
}

func generation(path string, head []byte, size int64) store.Generation {
	abs, _ := filepath.Abs(path)
	if runtime.GOOS == "windows" {
		abs = strings.ToLower(abs)
	}
	hash := sha256.Sum256(head[:min(4096, len(head))])
	return store.Generation{PathHash: protocol.Digest(abs, 20), HeadDigest: hex.EncodeToString(hash[:10]), FileSize: size}
}

func Read(path, dir, id string, now int64, needTail bool) Source {
	src := Source{Identity: Identity{"not_applicable", false, "none", false}, Tail: Window{Status: "missing", Entries: []Entry{}}}
	if path == "" {
		return src
	}
	f, e := os.Open(path)
	if e != nil {
		src.Identity = Identity{"unknown", false, "unreadable", false}
		src.Tail.Status = "unreadable"
		return src
	}
	defer f.Close()
	st, e := f.Stat()
	if e != nil || !st.Mode().IsRegular() {
		return src
	}
	src.Path = path
	size := st.Size()
	if size == 0 {
		src.Source = "empty"
		src.Tail.Status = "empty"
		return src
	}
	head, e := readBlock(f, 0, size, headBytes)
	if e != nil {
		src.Identity = Identity{"unknown", false, "unreadable", false}
		src.Tail.Status = "unreadable"
		return src
	}
	data, partial, limit := head, "", 0
	if size > headBytes {
		n := bytes.LastIndexByte(head, '\n') + 1
		data = head[:n]
		partial = string(head[n:min(n+1024, len(head))])
		if !textutil.RE(workerCue).Match(data) {
			limit = 12
		}
	}
	w := window(data, 0, size, limit)
	src.Identity = identify(w, partial)
	if size <= headBytes {
		src.Tail = w
	} else if !src.Worker && (needTail || src.Source == "main_user_input" || src.Rolled) {
		offset := max(0, size-tailBytes)
		tail, err := readBlock(f, offset, size, tailBytes)
		if err != nil {
			src.Tail.Status = "unreadable"
		} else if needTail || textutil.RE(workerCue).Match(tail) {
			src.Tail = window(tail, offset, size, 0)
			if hasWorker(src.Tail) {
				src.Identity = Identity{"confirmed", true, "swarm_worker_tail", src.Rolled}
			}
		}
	}
	if dir != "" && id != "" {
		if src.Worker && src.Source != "system_head" {
			store.ConfirmWorker(dir, id, generation(path, head, size), src.Source, now)
		} else if src.Status == "unknown" {
			if evidence := store.WorkerSource(dir, id, generation(path, head, size), now); evidence != "" {
				src.Identity = Identity{"confirmed", true, "persisted:" + evidence, src.Rolled}
			}
		}
	}
	return src
}

func (w Window) Find(idx int) Object {
	if idx >= 0 {
		for i := len(w.Entries) - 1; i >= 0; i-- {
			e := w.Entries[i].Step
			if e["type"] == "GENERIC" && index(e["step_index"]) == idx {
				return e
			}
		}
	}
	return nil
}

// RecoverUser re-reads a recorded request only at its exact offset or from
// the bounded head. A mismatched hash must never supply a review prompt.
func RecoverUser(path string, ref Object, hash string) string {
	if path == "" {
		return ""
	}
	f, e := os.Open(path)
	if e != nil {
		return ""
	}
	defer f.Close()
	st, e := f.Stat()
	if e != nil || !st.Mode().IsRegular() {
		return ""
	}
	want := index(ref["stepIdx"])
	check := func(step Object) string {
		if step["type"] != "USER_INPUT" {
			return ""
		}
		raw := protocol.Str(step["content"])
		s := protocol.UserText(raw)
		if hash == "" || protocol.Digest(s, 24) == hash || protocol.Digest(raw, 24) == hash {
			return s
		}
		return ""
	}
	if offset, ok := protocol.Number(ref["byteOffset"]); ok {
		if data, e := readBlock(f, offset, st.Size(), headBytes); e == nil {
			line, _, _ := bytes.Cut(data, []byte{'\n'})
			step := protocol.Parse(line)
			idx := index(step["step_index"])
			if want < 0 || idx < 0 || want == idx {
				if s := check(step); s != "" {
					return s
				}
			}
		}
	}
	data, e := readBlock(f, 0, st.Size(), headBytes)
	if e != nil {
		return ""
	}
	for _, row := range window(data, 0, st.Size(), 0).Entries {
		if hash != "" || want >= 0 && index(row.Step["step_index"]) == want || row.Key() == protocol.Str(ref["stepKey"]) {
			if s := check(row.Step); s != "" {
				return s
			}
		}
	}
	return ""
}
