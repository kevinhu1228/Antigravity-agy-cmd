package verification

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zou172866/Antigravity-agy-cmd/internal/audit"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

func put(t *testing.T, root, rel, content string) {
	t.Helper()
	f := filepath.Join(root, rel)
	if err := os.MkdirAll(filepath.Dir(f), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(f, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
}

const nodePkg = `{"packageManager":"pnpm@9","scripts":{"test":"node --test","verify":"npm run lint && npm test","lint":"eslint .","recursive":"npm run verify && npm run recursive","fake":"npm test || true","escaped":"cd ../other && npm test"}}`

func TestCommandFamiliesAndIntent(t *testing.T) {
	for _, tc := range []struct{ cmd, key, family string }{
		{"npm run test", "node:test", "node:test"}, {"npm.cmd t 2>&1", "node:test", "node:test"}, {"yarn test", "node:test", "node:test"},
		{"npx tsc --noEmit", "static:tsc --noEmit", "static:tsc"}, {"go.exe vet ./...", "static:go vet ./...", "static:go vet"},
		{"go test -count=1 -race ./...", "go:test", "go:test"}, {"go test ./internal/pkg", "", "go:test"},
		{"py -B -m unittest discover -q", "python:unittest", "python:unittest"}, {"uv run pytest -vv", "python:pytest", "python:pytest"},
		{"pytest -v", "python:pytest", "python:pytest"}, {"pytest -V", "", ""}, {"python -m pytest -q -V", "", ""},
		{"python -m pytest --version", "", ""}, {"pytest --collect-only", "", ""},
		{"pytest -v --collect-only .", "", ""}, {"pytest test_value.py --collect-only", "", ""}, {"pytest --co .", "", ""},
		{`pytest -v "--collect-only" .`, "", ""}, {`pytest -v -k "test_value or --collect-only or ignored"`, "", "python:pytest"},
		{"uv run python -m pytest --version", "", ""}, {"PYTEST_ADDOPTS=-q pytest --version", "", ""},
		{"pytest -VV", "", ""}, {"pytest -v --collectonly", "", ""}, {"pytest -v --setup-plan", "", ""},
		{"pytest -v --markers", "", ""}, {"pytest -v --fixtures", "", ""}, {"python -u -m pytest -V", "", ""},
		{"python -u -m pytest -v", "", "python:pytest"}, {"python -m pytest -m=smoke", "", "python:pytest"},
		{"pytest -v tests/unit", "", "python:pytest"}, {"pytest -v --lf", "", "python:pytest"},
		{"pytest -v -Vq", "", "python:pytest"}, {"pytest --setup-show", "", "python:pytest"},
		{"cargo test --workspace --all-targets", "rust:test", "rust:test"}, {"cargo clippy", "static:cargo clippy", "static:cargo clippy"},
		{"node --test", "node:--test", "node:test"}, {"jest -t one", "", "node:test"}, {"npx vitest run", "", "node:test"},
		{"pnpm check", "static:npm run check", "script:check"}, {"yarn run test:unit", "static:npm run test:unit", "script:test:unit"},
		{"npm test -- --grep x", "", "node:test"}, {"pytest -k foo", "", "python:pytest"}, {"python -m unittest tests.suite", "", "python:unittest"},
		{"npm test || true", "", "node:test"}, {"not-a-test", "", ""},
	} {
		if k := AutoCheckCanonicalKey(tc.cmd); k != tc.key {
			t.Errorf("key(%q) = %q want %q", tc.cmd, k, tc.key)
		}
		if k := ResolveVerifyFamily(tc.cmd, ""); k != tc.family {
			t.Errorf("family(%q) = %q want %q", tc.cmd, k, tc.family)
		}
	}
	root := t.TempDir()
	if RequestedProjectCheck("run \x60npm test\x60", []string{root, "other"}) != nil || RequestedProjectCheck("\x60npm test\x60 or \x60pytest\x60", []string{root}) != nil || RequestedProjectCheck("\x60npm test || true\x60", []string{root}) != nil {
		t.Fatal("ambiguous user plan accepted")
	}
	checkEqual(t, RequestedProjectCheck("run \x60npm test && npm run lint\x60", []string{root}), Object{"scope": root, "command": "npm test && npm run lint"})
	if SkipsPrePlanReview("\x60跳过计划冷审\x60；禁止跳过审查") || !SkipsPrePlanReview("不要做这次写前的计划冷审") || !SkipsPrePlanReview("omit pre-plan review") {
		t.Fatal("review intent")
	}
	if PlanPreferences("不要跳过测试")["skipCheck"] == true || PlanPreferences("skip any tests")["skipCheck"] != true {
		t.Fatal("skip negation")
	}
}

func TestPackageScopeAndStrictChain(t *testing.T) {
	root := t.TempDir()
	for _, d := range []string{"a", "b"} {
		put(t, root, d+"/package.json", nodePkg)
	}
	a, b := filepath.Join(root, "a"), filepath.Join(root, "b")
	roots := []string{root}
	for _, tc := range []struct{ cmd, want string }{
		{"npm --prefix a test", a}, {"pnpm -C b test", b}, {"cd a && npm test", a},
		{"pytest a/tests/test_x.py::case", a}, {"node --test --test-reporter spec b/test/x.test.js:10", b},
		{"node --test a/test/x.test.js b/test/y.test.js", root}, {"node --test a/*.test.js", root},
		{"cargo test --manifest-path a/Cargo.toml", a},
	} {
		if got := ResolveCommandPackageDir(tc.cmd, root, "", roots); got != tc.want {
			t.Errorf("%q = %q want %q", tc.cmd, got, tc.want)
		}
	}
	segs := ResolveExecutedSegments("pushd a && npm test && popd && yarn --cwd b test", root)
	checkEqual(t, segs, []Object{{"raw": "npm test", "runDir": a}, {"raw": "yarn test", "runDir": b}})
	for _, cmd := range []string{"npm test || true", "cd $unsafe && npm test", "npm test ; echo passed", "npm test | cat", "popd && npm test"} {
		if entries := ResolveExecutedSegments(cmd, root); len(entries) != 0 {
			t.Fatalf("unsafe %q credited: %v", cmd, entries)
		}
	}
	for _, name := range []string{"fake", "escaped"} {
		ex := ExpandCompositePackageScriptKeys(a, "npm run "+name)
		if len(p.List(ex["autoKeys"])) > 0 {
			t.Errorf("misattributed %s: %v", name, ex)
		}
	}
	ex := ExpandCompositePackageScriptKeys(a, "npm run recursive")
	checkEqual(t, ex["autoKeys"], []string{"static:npm run verify", "static:npm run lint", "node:test", "node:--test"})
	for _, cmd := range []string{"export NODE_ENV=test; npm run verify", "cd a && npm run verify"} {
		scopes := ExtractVerifyScopes(cmd, a, root, roots, "")
		sc := p.Obj(p.List(scopes["scopes"])[0])
		if sc["fg"] != nil || sc["d"] != a || sc["c"] != "npm run verify" {
			t.Fatal(sc)
		}
		checkEqual(t, sc["cov"], []string{"script:lint", "node:test"})
	}
	if c := ExtractVerifyScopes("cd $unsafe; npm test", a, root, roots, ""); p.Obj(p.List(c["scopes"])[0])["fg"] != 1 {
		t.Fatal(c)
	}
}

func TestPolyglotDeliveryDetection(t *testing.T) {
	root := t.TempDir()
	put(t, root, "package.json", "\uFEFF"+nodePkg)
	put(t, root, "go.mod", "module demo\n")
	put(t, root, "lib/main_test.go", "package demo")
	put(t, root, "pyproject.toml", "[tool.pytest.ini_options]")
	put(t, root, "Cargo.toml", "[package]\n[dev-dependencies]")
	cache := map[string]Object{}
	for _, tc := range []struct{ path, cmd string }{
		{"lib/app.ts", "pnpm test"}, {"lib/app.py", "pytest"}, {"lib/main.go", "go test ./..."}, {"lib/app.rs", "cargo test"},
	} {
		path := filepath.Join(root, tc.path)
		project := DetectDeliveryProject(filepath.Dir(path), root, cache, path)
		if project["scope"] != root || project["command"] != tc.cmd {
			t.Errorf("%s: %v", tc.path, project)
		}
	}
	put(t, root, "vendor2/package.json", strings.Repeat(" ", 256<<10)+nodePkg)
	if d := DetectDeliveryProject(filepath.Join(root, "vendor2"), root, nil, ""); d["command"] != "" {
		t.Fatal("oversize package.json trusted")
	}
	for _, cmd := range []string{"npm test -- --grep user", "cd $pkg && npm test", "npm test || true", "node --test app.js"} {
		if d := DeliveryGateToolEvidence(newGate(), "run_command", Object{}, Object{"cwd": root}, cmd, ""); d != nil {
			t.Errorf("accepted unsafe/filtered command %q: %v", cmd, d)
		}
	}
	if d := DeliveryGateToolEvidence(newGate(), "run_command", Object{}, Object{"cwd": root}, "node --test", ""); len(p.List(d["checked"])) == 0 {
		t.Fatal(d)
	}
	if d := DeliveryGateToolEvidence(newGate(), "run_command", Object{}, Object{"workspacePaths": []string{root, filepath.Join(root, "lib")}}, "npm test", ""); d != nil {
		t.Fatal("ambiguous cwd accepted")
	}
}

func TestPartialReceiptReconciliationAcrossLedgers(t *testing.T) {
	root := t.TempDir()
	for _, d := range []string{"a", "b"} {
		put(t, root, d+"/package.json", nodePkg)
	}
	args := Object{"edits": []Object{
		{"path": "a/src/app.ts", "create": "export const x = 1"},
		{"path": "b/src/app.ts", "create": "export const y = 2"},
		{"path": "b/src/comment.ts", "create": "// TODO = 1"},
	}}
	payload := Object{"cwd": root, "workspacePaths": []string{root}}
	plan, gate := newGate(), newGate()
	fields := Object{"planEvidence": PlanToolEvidence(plan, "apply_edits", args, payload, ""), "deliveryEvidence": DeliveryGateToolEvidence(gate, "apply_edits", args, payload, "", "")}
	ev := Object{"kind": "edit", "stepIdx": 4, "ts": 500}
	receipt := func(prev Object, files []string) Object {
		out := ApplyEditReceipt(prev, Object{"isPartial": true, "writtenCount": 1, "appliedFiles": files}, true, root, ev)
		for k, v := range ev {
			out[k] = v
		}
		return out
	}
	unknown := receipt(fields, []string{"src/app.ts"})
	if unknown["applied"] != false || len(p.List(unknown["unattributedWrites"])) != 1 {
		t.Fatal(unknown)
	}
	nextGate := AdvanceDeliveryGate(gate, []Object{unknown}, "")
	nextPlan := AdvancePlan(plan, []Object{unknown})
	if EvaluateDeliveryGateStatus(nextGate, "")["allPassed"] == true {
		t.Fatal("unresolved writes ignored")
	}
	checkEqual(t, AdvanceDeliveryGate(nextGate, []Object{unknown}, ""), nextGate)
	known := receipt(unknown, []string{"a/src/app.ts"})
	// At this point no file has a reliable package identity. A compact must
	// retain the gap without claiming a confirmed edit or reusing a host step.
	carried := CarryDeliveryGateAcrossCompact(nextGate, "", 505)
	if carried == nil || carried["wroteSource"] == true || len(p.Objects(carried["unattributedWrites"])) != 1 {
		t.Fatalf("lost unattributed write on compact: %v", carried)
	}
	want := clone(p.Objects(nextGate["unattributedWrites"])[0])
	want["order"] = Object{"stepIdx": nil, "ts": 500, "sub": 0}
	checkEqual(t, carried["unattributedWrites"], []Object{want})
	reused := AdvanceDeliveryGate(carried, []Object{known, eventCheck(5, 506, filepath.Join(root, "a"), "npm test", true)}, "")
	if status := EvaluateDeliveryGateStatus(reused, ""); status["allPassed"] == true || len(p.Objects(status["unattributedWrites"])) != 1 {
		t.Fatalf("a reused step erased the previous gap: %v", status)
	}
	nextGate = AdvanceDeliveryGate(nextGate, []Object{known}, "")
	nextPlan = AdvancePlan(nextPlan, []Object{known})
	for _, ledger := range []Object{nextPlan, nextGate} {
		if len(p.List(ledger["unattributedWrites"])) != 0 || len(p.Obj(ledger["scopes"])) != 1 {
			t.Fatal(ledger)
		}
	}
	if p.At(nextGate, "scopes", audit.PathKey(filepath.Join(root, "a")), "declared") != "pnpm test" {
		t.Fatal(nextGate)
	}
	if pending := PendingPlanChecks(nextPlan); len(pending) != 1 || pending[0]["dir"] != filepath.Join(root, "a") {
		t.Fatal(pending)
	}
	ignored := receipt(fields, []string{"b/src/comment.ts"})
	if ignored["unattributedWrites"] != nil || ignored["applied"] != false {
		t.Fatal(ignored)
	}
}
