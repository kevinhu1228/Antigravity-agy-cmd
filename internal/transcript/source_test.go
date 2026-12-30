package transcript

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

func fixture(t *testing.T, path string, rows ...Object) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	enc := json.NewEncoder(f)
	for _, r := range rows {
		if err := enc.Encode(r); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestGenerationAndRollover(t *testing.T) {
	d := t.TempDir()
	p := filepath.Join(d, "transcript.jsonl")
	first := Object{"type": "USER_INPUT", "step_index": 0, "content": strings.Repeat("x", 65000)}
	marker := Object{"type": "SYSTEM_MESSAGE", "content": "<swarm_worker>fork"}
	fixture(t, p, first, marker)
	now := time.Now().UnixMilli()
	if src := Read(p, d, "worker", now, true); !src.Worker {
		t.Fatal(src.Identity)
	}
	fixture(t, p, first, marker, Object{"type": "PLANNER_RESPONSE", "content": strings.Repeat("y", 350000)})
	if src := Read(p, d, "worker", now+1, true); !src.Worker {
		t.Fatal(src.Identity)
	}
	first["content"] = strings.Repeat("z", 66000)
	fixture(t, p, first, Object{"type": "PLANNER_RESPONSE", "content": strings.Repeat("x", 350000)})
	if src := Read(p, d, "worker", now+2, true); src.Worker || src.Status != "unknown" {
		t.Fatal(src.Identity)
	}
}
func TestHeuristicNotPersisted(t *testing.T) {
	d := t.TempDir()
	path := filepath.Join(d, "transcript.jsonl")
	m := Object{"type": "SYSTEM_MESSAGE", "content": "notice"}
	fixture(t, path, m, m)
	if src := Read(path, d, "main", 0, true); !src.Worker || src.Source != "system_head" {
		t.Error(src.Identity)
	}
	if _, e := os.Stat(filepath.Join(d, "worker-identities.json")); !os.IsNotExist(e) {
		t.Error("heuristic persisted")
	}
	fixture(t, path, m, m, Object{"type": "USER_INPUT", "content": "🧪", "step_index": "4"})
	src := Read(path, d, "main", 1, true)
	if src.Worker || len(src.Tail.Entries) != 3 || src.Tail.Truncated {
		t.Fatal(src.Identity)
	}
	ref := Object{"byteOffset": src.Tail.Entries[2].Offset, "stepIdx": 4}
	if RecoverUser(path, ref, protocol.Digest("🧪", 24)) != "🧪" || RecoverUser(path, ref, "bad") != "" {
		t.Error("user ref")
	}
}

func TestHostHeaders(t *testing.T) {
	body := "Created At: now\nDuration: 2.3s\nCommand exited with code 1.\nfailed"
	if Headers(body) != "Command exited with code 1.\nfailed" {
		t.Error(Headers(body))
	}
	const preview = "The tool's output was truncated due to being too long.\r\nHere is a preview with 512 characters truncated:\r\n"
	if got := Headers("Duration: 1m 2s\r\n" + preview + "Checks: 1/1 passed\r\nok"); got != "Checks: 1/1 passed\r\nok" {
		t.Error(got)
	}
	if Headers("Duration: 1s\nfoo") != "Duration: 1s\nfoo" {
		t.Error("removed user content")
	}
	if !RateLimited(Object{"type": "ERROR_MESSAGE", "source": "SYSTEM", "error": "HTTP 429"}) || RateLimited(Object{"type": "USER_INPUT", "error": "HTTP 429"}) {
		t.Error("rate limit provenance")
	}
	if ApprovedLabel("Comments on artifact URI: file:///C:/dir/implementation_plan.md\nThe user has approved this document.\n<USER_REQUEST></USER_REQUEST>") != "implementation_plan.md" {
		t.Error("approval")
	}
}

func FuzzTranscriptWindow(f *testing.F) {
	f.Add([]byte("{bad\n"), uint16(0))
	f.Add([]byte(`{"type":"SYSTEM_MESSAGE","content":"[Swarm Worker]"}`), uint16(8))
	f.Add([]byte("中文\n"+`{"type":"GENERIC","step_index":"3","content":"hello"}`), uint16(2))
	f.Fuzz(func(t *testing.T, prefix []byte, start uint16) {
		if len(prefix) > 32768 {
			t.Skip()
		}
		const last = `{"type":"USER_INPUT","content":"禁止委派","step_index":37}`
		data := []byte(string(prefix) + "\n" + last)
		offset := int(start) % (len(prefix) + 1)
		w := window(data[offset:], int64(offset), int64(len(data)), 0)
		prev := int64(-1)
		for _, entry := range w.Entries {
			if entry.Offset <= prev || entry.Offset < int64(offset) || entry.Offset >= int64(len(data)) {
				t.Fatalf("invalid byte offset %d", entry.Offset)
			}
			prev = entry.Offset
		}
		view := Source{Tail: w}.Inspect("")
		if w.Status != "ok" || prev != int64(len(prefix)+1) || view["latestUserInputKey"] != "step:37" || view["latestUserInput"] != "禁止委派" {
			t.Fatalf("lost final user instruction, offset %d", offset)
		}
		if protocol.At(view, "adapter", "malformedLines") != w.Malformed || w.Malformed > 0 && protocol.At(view, "adapter", "states", "toolReceipts") != "unknown" {
			t.Fatalf("invalid adapter for %d malformed lines", w.Malformed)
		}
		if _, err := json.Marshal(view); err != nil {
			t.Fatal(err)
		}
	})
}
