package store

import (
	"encoding/json"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

const (
	diagnostics = "diagnostics"
	workers     = "worker-identities"
)

func fetch(root, name string) (Object, error) {
	b, e := fsx.ReadFileRetry(filepath.Join(root, name+".json"))
	if os.IsNotExist(e) {
		return Object{"version": 1}, nil
	}
	if e != nil {
		return nil, e
	}
	d := protocol.Parse(b)
	if d == nil {
		return nil, errors.New("invalid " + name + " database")
	}
	return d, nil
}

func withTable(root, name string, fn func(Object) bool) bool {
	if root == "" {
		return false
	}
	path := filepath.Join(root, name+".json")
	e := fsx.WithLock(filepath.Join(root, "."+name+".lock"), waitTime("AGY_CMD_DIAGNOSTICS_LOCK_WAIT_MS", 400*time.Millisecond), 2*time.Second, func() error {
		d, e := fetch(root, name)
		if e != nil {
			return e
		}
		if !fn(d) {
			return nil
		}
		data, e := json.Marshal(d)
		if e != nil {
			return e
		}
		return fsx.WriteAtomic(path, append(data, '\n'))
	})
	return e == nil
}
func allowedDiagnostic(s string) bool {
	return protocol.OneOf(s, "unknown_transcript_receipt", "pending_receipt_out_of_window", "transcript_parse_unknown", "transcript_rolled_over_unknown", "optional_role_unavailable", "worker_identity_unknown")
}
func bucketKey(s string) string {
	cleaned := textutil.RE(`[^A-Za-z0-9._-]`).ReplaceAllString(s, "")
	return protocol.First(textutil.Cut(cleaned, 32), "unknown")
}
func ensure(d Object, key string) Object {
	if o := protocol.Obj(d[key]); o != nil {
		return o
	}
	o := Object{}
	d[key] = o
	return o
}
func limitRows(rows Object, limit int, cmp func(Object, Object) int) {
	if len(rows) <= limit {
		return
	}
	keys := slices.Collect(maps.Keys(rows))
	slices.SortFunc(keys, func(a, b string) int { return cmp(protocol.Obj(rows[a]), protocol.Obj(rows[b])) })
	for _, key := range keys[:len(keys)-limit] {
		delete(rows, key)
	}
}

// Diagnostic only writes whitelisted counters. No conversation text or path
// is included in the file or in the panel response.
func Diagnostic(root string, p Object, reason string) bool {
	if !allowedDiagnostic(reason) {
		return false
	}
	version := bucketKey(protocol.First(protocol.Field(p, "hostVersion", "host_version", "appVersion", "app_version"),
		protocol.Field(protocol.Obj(p["metadata"]), "hostVersion", "host_version"), os.Getenv("ANTIGRAVITY_VERSION"), os.Getenv("ANTIGRAVITY_HOST_VERSION")))
	surface := protocol.Surface(p)
	return withTable(root, diagnostics, func(d Object) bool {
		now := protocol.ISO(time.Now())
		rows := ensure(d, "buckets")
		bucket := ensure(rows, surface+"@"+version)
		counts := ensure(bucket, "counts")
		counts[reason] = protocol.Int(counts[reason]) + 1
		bucket["surface"], bucket["hostVersion"], bucket["lastSeenAt"] = surface, version, now
		limitRows(rows, 32, func(a, b Object) int {
			return strings.Compare(protocol.Str(a["lastSeenAt"]), protocol.Str(b["lastSeenAt"]))
		})
		d["updatedAt"] = now
		return true
	})
}
func Diagnostics(root string) Object {
	d, _ := fetch(root, diagnostics)
	if root == "" || d == nil {
		d = Object{}
	}
	totals := Object{}
	rows := ensure(d, "buckets")
	for _, row := range rows {
		for k, n := range protocol.Obj(protocol.Obj(row)["counts"]) {
			if allowedDiagnostic(k) && protocol.Int(n) > 0 {
				totals[k] = protocol.Int(totals[k]) + protocol.Int(n)
			}
		}
	}
	return Object{"version": 1, "updatedAt": protocol.Str(d["updatedAt"]), "totals": totals, "buckets": rows}
}
func ResetDiagnostics(root string) bool {
	if root == "" {
		return false
	}
	return fsx.WithLock(filepath.Join(root, ".diagnostics.lock"), waitTime("AGY_CMD_DIAGNOSTICS_LOCK_WAIT_MS", 400*time.Millisecond), 2*time.Second, func() error {
		path := filepath.Join(root, diagnostics+".json")
		if e := os.Remove(path); e != nil && !os.IsNotExist(e) {
			return fsx.WriteAtomic(path, []byte("{\"version\":1,\"buckets\":{}}\n"))
		}
		return nil
	}) == nil
}

type Generation struct {
	PathHash, HeadDigest string
	FileSize             int64
}

func (g Generation) valid() bool { return g.PathHash != "" && g.HeadDigest != "" && g.FileSize > 0 }
func (g Generation) matches(e Object) bool {
	n, _ := protocol.Number(e["minSize"])
	return g.valid() && e["pathHash"] == g.PathHash && e["headDigest"] == g.HeadDigest && g.FileSize >= n
}
func workerAge(entry Object, now int64) int64 {
	n, _ := protocol.Number(entry["updatedAtMs"])
	return now - n
}
func prune(entries Object, now int64) bool {
	n := len(entries)
	for k, v := range entries {
		if protocol.Obj(v) == nil || workerAge(protocol.Obj(v), now) > ttl.Milliseconds() {
			delete(entries, k)
		}
	}
	return n != len(entries)
}
func pruneWorkers(root string, now int64) {
	d, _ := fetch(root, workers)
	if !prune(protocol.Obj(d["entries"]), now) {
		return
	}
	withTable(root, workers, func(fresh Object) bool { return prune(protocol.Obj(fresh["entries"]), now) })
}
func ConfirmWorker(root, id string, g Generation, source string, now int64) bool {
	key := protocol.Key(id)
	if key == "" || root == "" || !g.valid() {
		return false
	}
	source = bucketKey(source)
	d, _ := fetch(root, workers)
	old := protocol.Obj(protocol.At(d, "entries", key))
	if age := workerAge(old, now); g.matches(old) && old["source"] == source && age >= 0 && age < 60000 {
		return true
	}
	return withTable(root, workers, func(d Object) bool {
		entries := ensure(d, "entries")
		prune(entries, now)
		prev := protocol.Obj(entries[key])
		size := g.FileSize
		if g.matches(prev) {
			if n, ok := protocol.Number(prev["minSize"]); ok && n > 0 {
				size = min(size, n)
			}
		}
		entries[key] = Object{"pathHash": g.PathHash, "headDigest": g.HeadDigest, "minSize": size, "lastSize": g.FileSize, "source": source, "updatedAtMs": now}
		limitRows(entries, 200, func(a, b Object) int { return protocol.Int(a["updatedAtMs"]) - protocol.Int(b["updatedAtMs"]) })
		return true
	})
}
func KnownWorker(root, id string, g Generation, now int64) bool {
	return WorkerSource(root, id, g, now) != ""
}
func WorkerSource(root, id string, g Generation, now int64) string {
	key := protocol.Key(id)
	if root == "" || key == "" || !g.valid() {
		return ""
	}
	d, _ := fetch(root, workers)
	entry := protocol.Obj(protocol.At(d, "entries", key))
	if entry == nil || workerAge(entry, now) > ttl.Milliseconds() {
		return ""
	}
	if g.matches(entry) {
		return protocol.First(entry["source"], "persisted_evidence")
	}
	withTable(root, workers, func(d Object) bool {
		entries := protocol.Obj(d["entries"])
		e := protocol.Obj(entries[key])
		if e == nil || g.matches(e) || e["updatedAtMs"] != entry["updatedAtMs"] {
			return false
		}
		delete(entries, key)
		return true
	})
	return ""
}
