package evidence

import (
	"path/filepath"
	"testing"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

func TestTurnFacts(t *testing.T) {
	cwd := t.TempDir()
	stub := Object{"id": "fn", "label": "x", "count": 1}
	entry := func(k string) Object {
		return Object{"entries": []Object{{"key": "f", "label": "x.go", k: []Object{stub}}}}
	}
	events := []Object{
		{"kind": "edit", "editPaths": []string{filepath.Join(cwd, "x.go")}, "stepIdx": 1, "ts": 3, "stubAudit": entry("execStubs")},
		{"kind": "edit", "editPaths": []string{"x.go"}, "ts": 4, "stubAudit": entry("removedExecStubs")},
		{"kind": "edit", "editPaths": []string{"x.go"}, "ts": 5, "partialReceipt": Object{"isPartial": true, "writtenCount": 1}},
		{"kind": "edit", "editPaths": []string{"z.go"}, "ts": 6, "pending": true},
	}
	out := Integrity(events, 0, -1, cwd)
	if paths := p.List(out["editedFiles"]); len(paths) != 1 || paths[0] != "x.go" || len(p.List(out["execStubEntries"])) != 0 || out["hasUnattributedPartialWrite"] != true || out["latestSourceEditStep"] != 1 || p.Int(out["latestSourceEditTs"]) != 5 {
		t.Fatal(out)
	}
}
func TestNoPassFromFakeGreen(t *testing.T) {
	edit := Object{"kind": "edit", "ts": 55, "testWeakening": Object{"files": []string{"x.test.mjs"}, "droppedAssert": 1}}
	fake := line(3, "npm test || true", "", false)
	fake["isFakeGreen"] = true
	events := []Object{line(2, "npm test", "", true), fake, edit}
	w := Weakening(events, 50, false, -1)
	if w["sig"] != "1:55:0:1:0:0:0:x.test.mjs" {
		t.Fatal(w)
	}
	if Weakening(events[2:], 50, false, -1) != nil {
		t.Error("unnecessary block")
	}
}
