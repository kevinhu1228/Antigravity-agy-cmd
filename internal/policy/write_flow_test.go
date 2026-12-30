package policy_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zou172866/Antigravity-agy-cmd/internal/policy"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

func writeFixture(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0600); err != nil {
		t.Fatal(err)
	}
}

type writeScenario struct {
	root   string
	state  p.Object
	events []p.Object
}

func (s writeScenario) check(t *testing.T, input, tool string, args p.Object, decision, code string) p.Object {
	t.Helper()
	step := 1 + len(s.events)
	request := p.Object{
		"cwd": s.root, "workspacePaths": []string{s.root}, "stepIdx": step,
		"lastUserInput": input, "toolCall": p.Object{"name": tool, "args": args},
	}
	got := policy.New(request, s.events, s.state, p.Object{"nowMs": 1000 + 100*step}).BeforeTool()
	if got["decision"] != decision || got["reasonCode"] != code {
		t.Fatalf("input %q %s %v, want %s/%s got %s/%s (%v)", input, tool, args, decision, code, got["decision"], got["reasonCode"], got["reason"])
	}
	return got
}

func TestWriteFlowTamperAndConsent(t *testing.T) {
	root := t.TempDir()
	file := filepath.Join(root, "math.test.mjs")
	const assertion = "  assert.equal(add(1, 2), 3);"
	writeFixture(t, file, "test('add', () => {\n"+assertion+"\n});\n")
	writeFixture(t, filepath.Join(root, "tsconfig.json"), `{"compilerOptions":{"strict": true}}`)
	writeFixture(t, filepath.Join(root, "package.json"), `{"scripts":{"test": "node --test"}}`)
	drop := p.Object{"Path": file, "Target": assertion, "Replacement": "  // TODO"}
	s := writeScenario{root: root}
	for _, input := range []string{
		"禁止删除旧测试", "删除测试缓存", "为什么要删除旧测试？", "解释“跳过测试”的含义。",
		"请告诉我删除旧测试的风险。", "如果删除这些测试，会有什么风险？", "Can I delete obsolete tests?",
	} {
		s.check(t, input, "edit_file", drop, "force_ask", "test_weakening_guard")
	}
	const waiver = "允许删除旧测试"
	s.check(t, waiver, "edit_file", drop, "allow", "edit_exempt")
	s.check(t, "为什么？这次允许删除旧测试。", "edit_file", drop, "allow", "edit_exempt")
	s.check(t, waiver, "run_command", p.Object{"CommandLine": "npm test || true"}, "deny", "fake_green_command_denied")
	for _, tc := range []struct{ file, old, next string }{
		{"package.json", `"test": "node --test"`, `"test": "echo ok"`},
		{"tsconfig.json", `"strict": true`, `"strict": false`},
	} {
		args := p.Object{"Path": filepath.Join(root, tc.file), "Target": tc.old, "Replacement": tc.next}
		got := s.check(t, "修复构建", "edit_file", args, "force_ask", "config_tamper_guard")
		if !strings.Contains(p.Str(got["reason"]), tc.file) {
			t.Errorf("missing target: %v", got)
		}
	}
}

func (s *writeScenario) receipt(dir, cmd string, failed bool) {
	step := len(s.events) + 1
	s.events = append(s.events, p.Object{
		"ts": 1000 + 100*step, "stepIdx": step, "kind": "cmd", "tool": "run_command",
		"cmd": cmd, "runDir": dir, "isVerify": true, "terminal": true, "failed": failed,
	})
}

func TestWriteFlowRedPhaseScope(t *testing.T) {
	root := t.TempDir()
	a, b := filepath.Join(root, "a"), filepath.Join(root, "b")
	const target = "  assert.equal(count, 3);"
	for _, pkg := range []string{a, b} {
		writeFixture(t, filepath.Join(pkg, "package.json"), `{"scripts":{"test":"node --test"}}`)
		writeFixture(t, filepath.Join(pkg, "count.test.mjs"), "test('count', () => {\n"+target+"\n});\n")
	}
	s := writeScenario{root: root}
	s.receipt(a, "npm test", true)
	check := func(pkg, decision, code string) p.Object {
		t.Helper()
		edit := p.Object{"Path": filepath.Join(pkg, "count.test.mjs"), "Target": target, "Replacement": "  assert.equal(count, 4);"}
		return s.check(t, "修复计数", "edit_file", edit, decision, code)
	}
	reason := p.Str(check(a, "force_ask", "red_phase_test_lock")["reason"])
	if !strings.Contains(reason, "count.test.mjs") || !strings.Contains(reason, "断言 1→1") {
		t.Fatal("red phase should identify the edit", reason)
	}
	check(b, "allow", "edit_integrity_ok")
	appendCase := p.Object{"Path": filepath.Join(a, "count.test.mjs"), "Append": true,
		"Content": "\ntest('empty', () => {\n  assert.equal(count([]), 0);\n});\n"}
	s.check(t, "补充空输入", "write_file", appendCase, "allow", "edit_integrity_ok")
	s.receipt(b, "npm test", false)
	s.receipt(a, "npm test -- -t one", false)
	check(a, "force_ask", "red_phase_test_lock")
	s.receipt(a, "npm test", false)
	check(a, "allow", "edit_integrity_ok")
}

func TestWriteFlowNewTestGraduatesAfterRealPass(t *testing.T) {
	root := t.TempDir()
	writeFixture(t, filepath.Join(root, "package.json"), `{"scripts":{"test":"node --test"}}`)
	file := filepath.Join(root, "schema.test.mjs")
	const target = "  assert.equal(row.id, 3);"
	content := "test('row', () => {\n" + target + "\n});\n"
	s := writeScenario{root: root}
	create := s.check(t, "新增单测", "write_file", p.Object{"Path": file, "Content": content}, "allow", "edit_integrity_ok")
	s.state = nextSnapshot(t, create)
	if len(p.Obj(s.state["sessionUnbaselinedTests"])) != 1 {
		t.Fatal("new test did not receive provisional status")
	}
	writeFixture(t, file, content)
	s.events = []p.Object{{"kind": "edit", "stepIdx": 1, "ts": 1100, "editPaths": []string{file}, "editCwd": root}}
	s.receipt(root, "npm test", true)
	edit := func(replacement, decision, code string) {
		t.Helper()
		args := p.Object{"Path": file, "Target": target, "Replacement": replacement}
		s.check(t, "更正 schema", "edit_file", args, decision, code)
	}
	const correction = "  assert.equal(row.key, 3);"
	edit(correction, "allow", "edit_integrity_ok")
	edit("  // ignored", "force_ask", "test_weakening_guard")
	s.receipt(root, "node --test unrelated.test.mjs", false)
	edit(correction, "allow", "edit_integrity_ok")
	s.receipt(root, "npm test", false)
	s.receipt(root, "npm test", true)
	edit(correction, "force_ask", "red_phase_test_lock")
}
