package store

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

func TestDiagnostics(t *testing.T) {
	d := t.TempDir()
	p := Object{"hostVersion": "1.0.2 / ⚠", "surface": "app", "lastUserInput": "PRIVATE TEXT"}
	for i := 0; i < 2; i++ {
		if !Diagnostic(d, p, "worker_identity_unknown") {
			t.Fatal("record")
		}
	}
	if Diagnostic(d, p, "other") {
		t.Fatal("unexpected bucket")
	}
	got := Diagnostics(d)
	if protocol.Int(protocol.At(got, "totals", "worker_identity_unknown")) != 2 {
		t.Fatal(got)
	}
	b, _ := os.ReadFile(filepath.Join(d, "diagnostics.json"))
	if strings.Contains(string(b), "PRIVATE TEXT") {
		t.Fatal("user data stored")
	}
	if !ResetDiagnostics(d) || protocol.At(Diagnostics(d), "totals", "worker_identity_unknown") != nil {
		t.Fatal("reset")
	}
}
func TestWorkerGenerations(t *testing.T) {
	d := t.TempDir()
	gen := Generation{PathHash: "a", HeadDigest: "h", FileSize: 2123}
	n := time.Now().UnixMilli()
	if !ConfirmWorker(d, "work", gen, "worker", n) || !KnownWorker(d, "work", gen, n+1) {
		t.Fatal("lost identity")
	}
	if KnownWorker(d, "other", gen, n) {
		t.Fatal("cross-session leakage")
	}
	gen.FileSize--
	if KnownWorker(d, "work", gen, n+2) {
		t.Fatal("truncation")
	}
	gen.FileSize++
	if KnownWorker(d, "work", gen, n+3) {
		t.Fatal("stale entry retained")
	}
}
