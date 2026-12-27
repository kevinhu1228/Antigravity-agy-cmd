package verification

import (
	"fmt"
	"maps"
	"net/url"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/zou172866/Antigravity-agy-cmd/internal/audit"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

func TestRequestedGoSuiteAndAvoidanceAreNotPunctuationOrWaivers(t *testing.T) {
	root := t.TempDir()
	for _, cmd := range []string{"go test ./...", "go vet ./...", "go vet ./... && go test ./..."} {
		checkEqual(t, RequestedProjectCheck("run "+cmd, []string{root}), Object{"scope": root, "command": cmd})
	}
	for _, s := range []string{"避免测试未覆盖", "防止测试误跳过", "减免测试费用"} {
		if PlanPreferences(s)["skipCheck"] == true {
			t.Errorf("waiver invented for %q", s)
		}
	}
	if PlanPreferences("本次免测试")["skipCheck"] != true {
		t.Fatal("explicit waiver ignored")
	}
}

func TestPlanToolChecksAfterSourceChanges(t *testing.T) {
	root := t.TempDir()
	put(t, root, "package.json", nodePkg)
	plan := newGate()
	payload := Object{"workspace_paths": asJSON(t, []string{root})}
	edit := Object{"Path": "app.ts", "Target": "x = 1;\n// tail", "Replacement": "x = 2;\n// tail"}
	evidence := PlanToolEvidence(plan, "edit_file", edit, payload, "")
	if evidence["wroteSource"] != true {
		t.Fatal(evidence)
	}
	first := AdvancePlan(plan, []Object{{"kind": "edit", "applied": true, "stepIdx": 4, "planEvidence": evidence}})
	pending := PendingPlanChecks(first)
	checkEqual(t, pending, []Object{{"dir": root, "command": "pnpm test", "failed": false}})
	test := func(state Object, idx int, cmd string, more Object) Object {
		ev := Object{"kind": "cmd", "stepIdx": idx, "terminal": true, "planEvidence": PlanToolEvidence(plan, "run_command", Object{}, payload, cmd)}
		maps.Copy(ev, more)
		return AdvancePlan(state, []Object{ev})
	}
	for _, more := range []Object{{"terminal": false}, {"isFakeGreen": true}, {"pending": true}, {"backgroundRunning": true}} {
		checkEqual(t, PendingPlanChecks(test(first, 6, "npm test", more)), pending)
	}
	red := test(first, 5, "pnpm test", Object{"failed": true})
	if p.At(red, "scopes", audit.PathKey(root), "checks", "npm test", "passed") != false {
		t.Fatal(red)
	}
	checkEqual(t, PendingPlanChecks(red), []Object{{"dir": root, "command": "pnpm test", "failed": true}})
	checkEqual(t, test(red, 3, "npm test", nil), red)
	checkEqual(t, test(red, 5, "npm test", nil), red)
	if len(PendingPlanChecks(test(red, 7, "npm run lint && npm test", nil))) != 0 {
		t.Fatal("safe chain not credited")
	}
	if len(PendingPlanChecks(test(red, 7, "npm test && npm run lint", Object{"failed": true}))) != 1 {
		t.Fatal("short-circuit cleared failure")
	}
	for _, args := range []Object{
		{"Path": "app.py", "Target": "x = 1\n# hi", "Replacement": "x = 1\n# changed"},
		{"Path": "app.py", "Target": "x = 1 # old", "Replacement": "x = 1 # new"},
		{"Path": "app.py", "Target": "x = 1", "Replacement": "x = 1"},
	} {
		if hit := PlanToolEvidence(plan, "edit_file", args, payload, ""); hit != nil {
			t.Errorf("unexpected free-plan verification: %v", hit)
		}
	}
	if hit := DeliveryGateToolEvidence(plan, "edit_file", Object{"Path": "app.py", "Target": "x = 1 # old", "Replacement": "x = 2 # new"}, payload, "", ""); hit == nil {
		t.Fatal("trailing comment hid code")
	}
	if hit := DeliveryGateToolEvidence(plan, "edit_file", Object{"Path": "app.py", "Target": "# x = 1", "Replacement": "# x = 2"}, payload, "", ""); hit != nil {
		t.Fatal("pure comment attributed")
	}
}

func TestCustomReceiptsMatchRootSubdirAndSurviveTrimming(t *testing.T) {
	root := t.TempDir()
	web := filepath.Join(root, "web")
	put(t, root, "web/package.json", nodePkg)
	payload := Object{"cwd": root, "workspacePaths": []string{root}}
	command := "cd web && npm test && cd .. && npm run lint"
	gate := newGate()
	edit := DeliveryGateToolEvidence(gate, "write_file", Object{"Path": "web/a.ts", "Content": "const a=1"}, payload, "", command)
	cmdEvidence := func(name, cwd string) Object {
		return DeliveryGateToolEvidence(gate, "run_checks", Object{"commands": []Object{{"name": "spec", "command": name, "cwd": cwd}}}, payload, "", command)
	}
	if !MatchesCustomCheckCommand("npm run lint", command) || MatchesCustomCheckCommand("echo ok || npm test", command) {
		t.Fatal("custom match")
	}
	ev := []Object{
		{"kind": "edit", "deliveryEvidence": edit, "applied": true, "stepIdx": 1},
		{"kind": "cmd", "deliveryEvidence": cmdEvidence("npm test", web), "terminal": true, "stepIdx": 2},
		{"kind": "cmd", "deliveryEvidence": cmdEvidence("npm run lint", web), "terminal": true, "stepIdx": 3},
	}
	next := AdvanceDeliveryGate(gate, ev, command)
	missing := p.List(EvaluateDeliveryGateStatus(next, command)["pendingChecks"])
	if len(missing) != 1 || p.Obj(missing[0])["dir"] != root {
		t.Fatal(missing)
	}
	if EvaluateDeliveryGateStatus(next, "npm test || true")["invalidCustomCommand"] == nil {
		t.Fatal("invalid custom check fell back to automatic")
	}
	mixed := []Object{{"kind": "cmd", "terminal": true, "stepIdx": 4, "deliveryEvidence": cmdEvidence("npm run lint", root)}}
	for i := 5; i < 47; i++ {
		mixed = append(mixed, eventCheck(i, i, root, fmt.Sprintf("npm run unrelated%02d", i), true))
	}
	clean := AdvanceDeliveryGate(next, mixed, command)
	if len(p.Obj(clean["customReceipts"])) != 32 || EvaluateDeliveryGateStatus(clean, command)["allPassed"] != true {
		t.Fatal(clean)
	}
}

func TestCustomFailureSurvivesOlderSharedRootPass(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "sub")
	edit := eventEdit(1, 11, dir, "npm test", "node")
	pkg := p.Objects(p.At(edit, "deliveryEvidence", "edited"))[0]
	pkg["root"] = root
	events := []Object{edit, eventCheck(2, 12, root, "npm test", true), eventCheck(3, 13, dir, "npm test", false)}
	state := AdvanceDeliveryGate(newGate(), events, "npm test")
	carried := CarryDeliveryGateAcrossCompact(state, "npm test", 14)
	if EvaluateDeliveryGateStatus(carried, "npm test")["allPassed"] == true {
		t.Fatal("a stale root receipt hid a package failure")
	}
	for _, ev := range []Object{
		eventCheck(1, 15, filepath.Join(root, "other"), "npm test", true),
		eventCheck(1, 15, dir, "npm test -- --grep x", true),
	} {
		if EvaluateDeliveryGateStatus(AdvanceDeliveryGate(carried, []Object{ev}, "npm test"), "npm test")["allPassed"] == true {
			t.Fatal(ev)
		}
	}
	if EvaluateDeliveryGateStatus(AdvanceDeliveryGate(carried, []Object{eventCheck(1, 15, dir, "npm test", true)}, "npm test"), "npm test")["allPassed"] != true {
		t.Fatal("post-compact rerun could not recover")
	}
}

func TestLabelsUsePriorObligationEvidenceAndStayStable(t *testing.T) {
	events := []Object{eventEdit(1, 1, "pkg", "pytest", "python"), eventCheck(3, 3, "pkg", "pytest", true), eventEdit(4, 4, "pkg", "npm test", "node"), eventEdit(4, 4, "pkg", "pytest", "python")}
	state := AdvanceDeliveryGate(newGate(), events, "")
	for i := 0; i < 10; i++ {
		items := p.Objects(EvaluateDeliveryGateStatus(state, "")["pendingChecks"])
		if len(items) != 2 || items[0]["family"] != "python" {
			t.Fatal(items)
		}
	}
}

func TestLongDirectoryIdentitySurvivesFileURIAndReceipt(t *testing.T) {
	root := t.TempDir()
	nested := filepath.Join(strings.Repeat("first-", 14), strings.Repeat("second-", 14), strings.Repeat("third-", 12))
	a, b := filepath.Join(root, nested, "a"), filepath.Join(root, nested, "b")
	put(t, a, "package.json", nodePkg)
	put(t, b, "package.json", nodePkg)
	asURI := func(file string) string {
		path := filepath.ToSlash(file)
		if !strings.HasPrefix(path, "/") {
			path = "/" + path
		}
		return (&url.URL{Scheme: "file", Path: path}).String()
	}
	payload := Object{"workspacePaths": []string{asURI(root)}, "cwd": asURI(a)}
	edit := DeliveryGateToolEvidence(newGate(), "apply_edits", Object{"edits": []Object{{"path": "a.ts", "create": "const x = 1"}}, "verify": Object{"cwd": asURI(a), "command": "npm test"}}, payload, "", "")
	recorded := p.Objects(edit["editedFiles"])
	if len(recorded) != 1 || recorded[0]["key"] != audit.CanonicalTestFileKey(filepath.Join(a, "a.ts"), "") {
		t.Fatal(recorded)
	}
	receipt := ApplyEditReceipt(Object{"deliveryEvidence": edit}, Object{"isPartial": true, "writtenCount": 1, "appliedFiles": []string{"a.ts"}}, true, a, Object{"stepIdx": 4})
	receipt["kind"] = "edit"
	receipt["stepIdx"] = 4
	state := AdvanceDeliveryGate(newGate(), []Object{receipt, eventCheck(5, 400, b, "npm test", true)}, "")
	if EvaluateDeliveryGateStatus(state, "")["allPassed"] == true {
		t.Fatal("sibling with identical long prefix covered edit")
	}
	inline := Object{"kind": "cmd", "terminal": true, "stepIdx": 6, "deliveryEvidence": edit}
	clean := AdvanceDeliveryGate(state, []Object{inline}, "")
	if EvaluateDeliveryGateStatus(clean, "")["allPassed"] != true {
		t.Fatal(clean)
	}
	if ResolveCommandPackageDir("npm test", asURI(a), root, []string{root}) != a {
		t.Fatal("URI identity lost")
	}
	if location("file:///invalid%2fescape", "") != "" {
		t.Fatal("encoded separator accepted")
	}
}

func TestWholeSourceEdit(t *testing.T) {
	for _, tc := range []struct {
		create, overwrite, hunks any
		wrote, canRequire        bool
	}{
		{"const x=1", true, nil, true, false}, {nil, "const x=1", nil, true, false},
		{"const x=1", "false", nil, true, true}, {nil, "false", nil, false, false},
		{"const x=1", false, `[{"target":"a","replacement":"b"}]`, false, false},
		{"const x=1", false, "[]", true, true},
	} {
		edits := codePaths("apply_edits", Object{"edits": []Object{{"path": "a.js", "create": tc.create, "overwrite": tc.overwrite, "hunks": tc.hunks}}}, false)
		if (len(edits) > 0) != tc.wrote || len(edits) > 0 && edits[0].canRequire != tc.canRequire {
			t.Error(tc, edits)
		}
	}
}

func TestURLAndTrailingComments(t *testing.T) {
	root := t.TempDir()
	put(t, root, "package.json", nodePkg)
	payload := Object{"cwd": root, "workspacePaths": []string{root}}
	for _, c := range []struct {
		tool string
		args Object
		want bool
	}{
		{"edit_file", Object{"Path": "a.js", "Target": `"https://a"`, "Replacement": `"https://b"`}, true},
		{"edit_file", Object{"Path": "a.js", "Target": `const u="https://a/#x";`, "Replacement": `const u="https://b/#x";`}, true},
		{"edit_file", Object{"Path": "a.py", "Target": "x=1 # old", "Replacement": "x=2 # new"}, true},
		{"edit_file", Object{"Path": "a.js", "Target": "x=1\ny=2", "Replacement": "// header\nx=1\n// note\ny=2"}, false},
		{"edit_file", Object{"Path": "a.js", "Target": "x=1 // old", "Replacement": "x=1 // new"}, false},
		{"apply_edits", Object{"edits": []Object{{"path": "a.js", "create": `const u="https://a"; // tail`}}}, true},
		{"write_file", Object{"Path": "a.js", "Content": "// const x=0"}, false},
	} {
		plan := PlanToolEvidence(newGate(), c.tool, c.args, payload, "")
		gate := DeliveryGateToolEvidence(newGate(), c.tool, c.args, payload, "", "")
		if (plan["wroteSource"] == true) != c.want || (gate["wroteSource"] == true) != c.want {
			t.Error(c, plan, gate)
		}
	}
}

func TestPlanChainAndLegacyScope(t *testing.T) {
	dir, alias := "Dir", "Dir"
	if runtime.GOOS == "windows" {
		alias = "DIR"
	}
	cmd := "go vet ./... && go test ./..."
	plan := Object{"key": "p", "scopes": Object{dir: Object{"editStep": 2, "declared": cmd}}}
	record := func(command string, step int, failed bool) {
		plan = AdvancePlan(plan, []Object{{"terminal": true, "kind": "cmd", "stepIdx": step, "failed": failed, "planEvidence": Object{"key": "p", "checked": Object{"scope": alias, "command": command}}}})
	}
	record("go vet ./...", 3, false)
	checkEqual(t, PendingPlanChecks(plan), []Object{{"dir": dir, "command": "go test ./...", "failed": false}})
	record(cmd, 4, true)
	record("go test ./...", 5, false)
	checkEqual(t, PendingPlanChecks(plan), []Object{{"dir": dir, "command": "go vet ./...", "failed": true}})
	record("go vet ./...", 6, false)
	if len(PendingPlanChecks(plan)) != 0 || len(p.Obj(plan["scopes"])) != 1 {
		t.Fatal(plan)
	}
	if runtime.GOOS == "windows" {
		old := Object{"key": "p", "scopes": Object{"D": Object{"editStep": 0, "declared": "npm test", "checks": Object{"npm test": Object{"step": 0, "passed": false, "carriedAcrossCompact": true}}}, "d": Object{"checks": Object{"npm test": Object{"step": 0, "passed": true}}}}}
		if len(PendingPlanChecks(old)) != 0 {
			t.Fatal("carried failure beat fresh step zero")
		}
		delete(p.Obj(p.At(old, "scopes", "D", "checks", "npm test")), "carriedAcrossCompact")
		if got := PendingPlanChecks(old); len(got) != 1 || got[0]["failed"] != true {
			t.Fatal("lost same-step failure", got)
		}
	}
}
