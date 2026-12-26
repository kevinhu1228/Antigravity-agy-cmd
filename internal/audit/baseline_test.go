package audit

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

func TestExtractPurelyAddedTestBlocks(t *testing.T) {
	before := "unchanged\nreplace me\nanchor\nend"
	after := "unchanged\nreplacement\nanchor\nnew line\nanother\nend"
	got := ExtractPurelyAddedTestBlocks(before, after)
	if len(got) != 1 || !reflect.DeepEqual(got[0], []string{p.Digest("new line", 16), p.Digest("another", 16)}) {
		t.Fatal(got)
	}
	if len(ExtractPurelyAddedTestBlocks("old", "new")) > 0 {
		t.Fatal("replacement was recorded as pure addition")
	}
	if len(ExtractPurelyAddedTestBlocks(strings.Repeat("a\n", 500), strings.Repeat("b\n", 500))) > 0 {
		t.Fatal("LCS cell cap")
	}
}

func TestUnbaselinedBlocksImmutableAndScoped(t *testing.T) {
	root := t.TempDir()
	fixture(t, root, "a/go.mod", "module a")
	fixture(t, root, "b/package.json", "{}")
	file := fixture(t, root, "a/new.test.js", "")
	key := CanonicalTestFileKey(file, root)
	line := "assert.strictEqual(actualValue, expectedValue);"
	next := "assert.strictEqual(actualValue, correctedValue);"
	old := "existing();"
	edit := func(before, after string) Object {
		return AnalyzeEditIntegrity("edit_file", Object{"Path": file, "Target": before, "Replacement": after}, analysisOptions(root))
	}
	options := Object{"stepIdx": 3, "nowMs": 123, "workspaceRoots": []string{root}}
	record := RecordUnbaselinedTestEdits(nil, edit(old, old+"\n"+line), options)
	if record["changed"] != true {
		t.Fatal(record)
	}
	state := p.Obj(record["map"])
	saved, _ := json.Marshal(state)
	if strings.Contains(string(saved), "actualValue") {
		t.Fatal("persisted raw test code")
	}
	f := p.Obj(p.List(edit(line, next)["existingTestFiles"])[0])
	covered := IsTestEditCoveredByUnbaselined(f, p.Obj(state[key]))
	if covered["covered"] != true {
		t.Fatal(covered)
	}
	options["updatedBlocksByKey"] = Object{key: covered["updatedBlocks"]}
	updated := RecordUnbaselinedTestEdits(state, edit(line, next), options)
	if updated["changed"] != true || IsTestEditCoveredByUnbaselined(f, p.Obj(p.At(updated, "map", key)))["covered"] == true {
		t.Fatal("stale hashes remain", updated)
	}
	again, _ := json.Marshal(state)
	if !reflect.DeepEqual(saved, again) {
		t.Fatal("copy-on-write failed")
	}
	stale := p.Obj(p.List(edit(old+"\n"+line, old+"\n"+next)["existingTestFiles"])[0])
	if IsTestEditCoveredByUnbaselined(stale, p.Obj(state[key]))["covered"] == true {
		t.Fatal("single-line context cannot borrow unrelated block")
	}
	verify := Object{"kind": "cmd", "cmd": "npm test", "isVerify": true, "stepIdx": 5, "terminal": true, "ts": 125, "runDir": root + "/b"}
	prune := func(ev Object) int { return len(PruneGraduatedUnbaselinedTests(state, []Object{ev}, []string{root})) }
	if prune(verify) == 0 {
		t.Fatal("sibling scope passed")
	}
	verify["runDir"] = root + "/a"
	for _, flag := range []string{"failed", "pending", "evidenceUnknown", "isFakeGreen", "isReadOnlyCmd", "backgroundRunning"} {
		verify[flag] = true
		if prune(verify) == 0 {
			t.Fatal("untrusted verification", flag)
		}
		delete(verify, flag)
	}
	verify["stepIdx"] = 2
	if prune(verify) == 0 {
		t.Fatal("stale verify graduated edit")
	}
	verify["stepIdx"] = 4
	verify["isFilteredSubset"] = true
	verify["cmd"] = "node --test other.test.js"
	if prune(verify) == 0 {
		t.Fatal("subset bypass")
	}
	verify["cmd"] = "node --test new.test.js"
	if prune(verify) != 0 {
		t.Fatal("targeted verification did not graduate")
	}
	if prune(Object{"kind": "edit", "stepIdx": 3, "abortedNoWrite": true}) != 0 {
		t.Fatal("aborted edit left stale entry")
	}
}

func TestBaselineBounds(t *testing.T) {
	var state Object
	for i := range 30 {
		name := string(rune('a'+i)) + ".test.js"
		item := Object{"key": name, "writeMode": "append", "_pureAddedBlocks": []any{strings.Split(strings.Repeat("abcdef ", 650), " ")}}
		state = p.Obj(RecordUnbaselinedTestEdits(state, Object{"existingTestFiles": []Object{item}}, Object{"nowMs": i})["map"])
	}
	if len(state) != 4 {
		t.Fatal(len(state))
	}
	for _, entry := range state {
		for _, block := range p.List(p.Obj(entry)["blocks"]) {
			if len(p.List(p.Obj(block)["hashes"])) != 600 {
				t.Fatal("incorrect hash limit")
			}
		}
	}
}
