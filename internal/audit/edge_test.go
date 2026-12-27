package audit

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

func TestMultilineGuardAndScope(t *testing.T) {
	cases := []struct {
		body        string
		conditional bool
	}{
		{"def test_case():\n    if (\n        env.ready\n    ):\n        pytest.skip()", true},
		{"if (\n        can_test):\n    pytest.skip()", true},
		{"if dep:\n    f()\nelse:\n    self.skipTest()", true},
		{"if True:\n    f()\nelse:\n    self.skipTest()", false},
		{"try:\n    pass\nelse:\n    pytest.skip()", false},
		{"if dep:\n    def nested():\n        pytest.skip()", false},
		{"except (ImportError,RuntimeError): pytest.skip()", false},
		{"except FileNotFoundError as e: pytest.skip()", true},
		{"@unittest.skipUnless(not(False), 'x')", false},
		{"@pytest.mark.skipif(reason='missing', condition=not(enabled))", true},
	}
	for _, c := range cases {
		info := AnalyzeSkipMarkers(MaskCodeForAudit(c.body, "test_a.py"), "test_a.py")
		if (info["conditionalCount"] == 1) != c.conditional {
			t.Errorf("%s -> %v", c.body, info)
		}
	}
	casesJS := []string{
		"describe('示例',()=>{test.skipIf(false)('x',()=>{})})",
		"const text=\x60e\x24{()=>({text:\x60nested\x24{1+1}\x60})}\x60;",
		"const text=\x60x\\\ny\x60; const re=/[a-z]+\\//ig;",
	}
	for _, s := range casesJS {
		masked := MaskCodeForAudit(s, "x.ts")
		if textutil.Len(s) != textutil.Len(masked) {
			t.Fatal(masked)
		}
	}
	rust := "let note=r\"text\n todo!()\";"
	if hits := CountExecStubsInText(rust, "x.rs"); len(hits) > 0 {
		t.Fatal(hits)
	}
}

func TestScopeLinksAndResolution(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	fixture(t, outside, "a.test.js", "assert.ok(x)")
	info := ResolveFilePathForAudit("src/../a.ts", root, []string{root})
	if info["absPath"] != filepath.Join(root, "a.ts") || info["inWorkspace"] != true {
		t.Fatal(info)
	}
	if runtime.GOOS == "windows" {
		current, _ := os.Getwd()
		want := filepath.VolumeName(current) + `\src\a.ts`
		result := ResolveFilePathForAudit("/src/a.ts", root, nil)
		if result["absPath"] != want || result["inWorkspace"] != false {
			t.Fatal(result)
		}
	}
	link := filepath.Join(root, "via-link")
	if err := os.Symlink(outside, link); err != nil {
		if runtime.GOOS != "windows" || !errors.Is(err, syscall.Errno(1314)) {
			t.Fatal(err)
		}
		t.Log("testing directory escape with a Windows junction (no symlink privilege)")
		if err := exec.Command("node", "-e", `require("node:fs").symlinkSync(process.argv[1],process.argv[2],"junction")`, outside, link).Run(); err != nil {
			t.Fatal(err)
		}
	}
	got := AnalyzeEditIntegrity("write_file", Object{"Path": "via-link/a.test.js", "Content": "x", "Overwrite": true}, analysisOptions(root))
	if got["coverageIncomplete"] != true || got["weakening"] != nil {
		t.Fatalf("out-of-scope evidence read via link: %v", got)
	}
}

func TestEvidenceRenderingAndLabels(t *testing.T) {
	if AllowsStubPlaceholder("别复制 \x60\x60\x60stub\x60\x60\x60") || !AllowsStubPlaceholder("请先写个骨架") {
		t.Fatal("explicit stub intent")
	}
	if s := NormalizeSkipNegations("请不要修改代码、跳过测试，但先跳过测试"); s != "请不要修改代码、保留测试，但先跳过测试" {
		t.Fatal(s)
	}
	if s := FormatEnhancedWeakeningZh(Object{"addedSkip": 1, "droppedAssert": 1, "weakenedAssert": 1, "droppedTestCases": 1, "zeroEffectiveAsserts": true}); s != "新增 1 处跳过标记、净删减 1 处断言、净删减 1 个用例、疑似降级/弱化 1 处断言、全文件 0 处有效断言" {
		t.Fatal(s)
	}
	if deltas := ComputeSkipTokenDeltas([]string{"it.skip"}, []string{"it.skip", "it.skip", "t.skip", "t.skip"}, 2); len(deltas) != 2 || deltas[1]["count"] != 1 {
		t.Fatal(deltas)
	}
	root := t.TempDir()
	data := []Object{}
	for _, name := range []string{"a", "b"} {
		data = append(data, Object{"path": filepath.Join(root, "packages", name, "test", "same.test.ts"), "target": "assert.equal(value,1)", "replacement": ""})
	}
	audit := DetectTestAssertionWeakening("apply_edits", Object{"edits": data}, nil)
	if labels := p.List(audit["files"]); len(labels) != 2 || labels[0] != "packages/a/test/same.test.ts" || labels[1] != "packages/b/test/same.test.ts" {
		t.Fatal(audit)
	}
}

func FuzzMaskAndClassify(f *testing.F) {
	for _, s := range []string{"a", "🎯中文 // TODO\n", "const re=/[\\\\/]/g;", "fn<'a>(v: &'a str){}", "`$" + "{x ? `` : 1}`", "'''\\\r\n", "/*", "r#\"x\n\"#;", "if dep:\n    pytest.skip()"} {
		f.Add(s, uint8(len(s)%5))
	}
	f.Fuzz(func(t *testing.T, s string, lang uint8) {
		if len(s) > 16384 {
			return
		}
		file := [...]string{"x.ts", "x.go", "x.py", "x.rs", "x.ps1"}[lang%5]
		masked := MaskCodeForAudit(s, file)
		if textutil.Len(masked) != textutil.Len(s) || strings.Count(masked, "\n") != strings.Count(s, "\n") {
			t.Fatalf("mask length %q -> %q", s, masked)
		}
		info := skips(masked, file)
		if len(info.conditional) != len(info.hits) {
			t.Fatalf("conditional count mismatch: %v", info)
		}
		_ = countStubs(s, file)
	})
}
