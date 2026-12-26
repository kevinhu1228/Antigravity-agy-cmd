package transcript

import (
	"io"
	"os"
	"path/filepath"
	"slices"

	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

const uuid = `[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}`

func pendingIDs(path string) []string {
	dir, e := os.Open(path)
	if e != nil {
		return nil
	}
	defer dir.Close()
	entries, e := dir.ReadDir(33)
	if e != nil && e != io.EOF || len(entries) > 32 {
		return nil
	}
	ids := []string{}
	for _, entry := range entries {
		if !entry.Type().IsRegular() || !textutil.Match(`(?i)^`+uuid+`$`, entry.Name()) {
			return nil
		}
		st, e := entry.Info()
		if e != nil || st.Size() != 0 {
			return nil
		}
		ids = append(ids, entry.Name())
	}
	slices.Sort(ids)
	return ids
}

// An empty, valid queue differs from an uncertain snapshot. Recheck the queue
// after reading messages so delivery during inspection invalidates the proof.
func pendingIdle(path, id string, planner int64) []string {
	logs := filepath.Dir(path)
	gen := filepath.Dir(logs)
	if !filepath.IsAbs(path) || !protocol.OneOf(filepath.Base(path), "transcript.jsonl", "transcript_full.jsonl") ||
		filepath.Base(logs) != "logs" || filepath.Base(gen) != ".system_generated" {
		return []string{}
	}
	if filepath.Base(filepath.Dir(gen)) != id {
		return nil
	}
	messages := filepath.Join(gen, "messages")
	pending := filepath.Join(messages, "undelivered")
	for _, p := range []string{messages, pending} {
		st, e := os.Lstat(p)
		if os.IsNotExist(e) {
			return []string{}
		}
		if e != nil || !st.IsDir() {
			return nil
		}
	}
	ids := pendingIDs(pending)
	if len(ids) == 0 {
		return ids
	}
	if planner <= 0 {
		return nil
	}
	for _, key := range ids {
		name := filepath.Join(messages, key+".json")
		st, e := os.Lstat(name)
		if e != nil || !st.Mode().IsRegular() || st.Size() > 16384 || st.Size() == 0 {
			return nil
		}
		raw, e := os.ReadFile(name)
		if e != nil {
			return nil
		}
		msg := protocol.Parse(raw)
		if msg["id"] != key || msg["recipient"] != id || msg["sender"] != "system" || stamp(msg["timestamp"]) <= planner || !textutil.Match(idleText, protocol.Str(msg["content"])) {
			return nil
		}
	}
	if !slices.Equal(ids, pendingIDs(pending)) {
		return nil
	}
	return ids
}
