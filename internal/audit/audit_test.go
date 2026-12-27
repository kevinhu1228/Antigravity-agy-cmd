package audit

import (
	"path/filepath"
	"strings"
	"testing"

	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

func TestPathAttribution(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{"app.test.mjs", "__tests__/helpers.ts", "test_config.py", "tests/rust/foo.rs", "pkg/ThingTests.kt", "part_spec.rb", "check_test.go"} {
		if !IsTestFilePath(name) {
			t.Errorf("missing test: %s", name)
		}
	}
	for _, name := range []string{"examples/a.test.js", "fixtures/old_test.go", "dist/test_x.py", "hello.ts", "__tests__/readme.md"} {
		if IsTestFilePath(name) {
			t.Errorf("non-test: %s", name)
		}
	}
	key := CanonicalTestFileKey(`"src/../tests/a.test.js"`, root)
	if key != CanonicalTestFileKey(filepath.Join(root, "tests", "a.test.js"), root) {
		t.Fatal(key)
	}
	entries := []Object{{"path": "packages/a/test/x.test.js", "key": "packages/a/test/x.test.js"}, {"path": "packages/b/test/x.test.js", "key": "packages/b/test/x.test.js"}}
	result := MatchAppliedFileEntries(entries, []string{"test/x.test.js", "a/test/x.test.js"}, "")
	ids := result["matched"].(map[int]bool)
	if len(ids) != 1 || !ids[0] || len(protocol.List(result["unmatched"])) != 1 {
		t.Fatal(result)
	}
	if r := MatchAppliedFileEntries(entries, []string{"a/test/x.test.js"}, "", true); len(r["matched"].(map[int]bool)) != 0 {
		t.Fatal("truncated receipt guessed file")
	}
}

func TestNonExecutableTextMasked(t *testing.T) {
	for _, tc := range []struct{ path, text string }{
		{"a.test.mjs", "// test.skip() 文字\nconst r=/[/'\"]/g; const t=\x60test.skip() \x24{assert.equal(x,1)}\x60;"},
		{"a_test.go", "v := \x60t.Skip()\x60 /* t.Skip() */\nt.Error(x)"},
		{"test_a.py", "'''pytest.skip()'''\n# self.skipTest()\nassert valid"},
		{"tests/a.rs", `let text = r###"#[ignore]"###; assert!(ok);`},
	} {
		masked := MaskCodeForAudit(tc.text, tc.path)
		if textutil.Len(masked) != textutil.Len(tc.text) || strings.Count(masked, "\n") != strings.Count(tc.text, "\n") {
			t.Errorf("lost offsets: %q", masked)
		}
		if AnalyzeSkipMarkers(masked, tc.path)["totalCount"] != 0 || CountEffectiveAssertions(masked) < 1 {
			t.Errorf("%s: %q", tc.path, masked)
		}
	}
}

func TestSkipClassificationAndScope(t *testing.T) {
	for _, tc := range []struct {
		file, body          string
		always, conditional int
	}{
		{"a.test.ts", "test.skipIf(false)(); it.skipIf(true)(); describe.concurrent.skip.each(values)", 2, 0},
		{"a.test.mjs", "if (process.env.CI) t.skip('dep');", 0, 1},
		{"a.test.js", "if (false) {} else {t.skip()}", 1, 0},
		{"test_a.py", "@pytest.mark.skipif(condition=False)\n@unittest.skipUnless(False,'reason')", 1, 0},
		{"test_a.py", "try:\n    import dep\nexcept (ImportError, FileNotFoundError):\n    pytest.skip()", 0, 1},
		{"test_a.py", "except Exception:\n    pytest.skip()", 1, 0},
		{"a_test.go", "if testing.Short() {t.Skip()}", 0, 1},
		{"a_test.go", "if true { t.SkipNow() }", 1, 0},
		{"a_test.go", "it.skip(); pytest.skip(); #[ignore]", 0, 0},
		{"tests/demo.rs", "#[ignore]", 1, 0},
		{"TreeTest.java", "@Ignore", 1, 0},
		{"TreeTest.cs", "[Fact(Skip=\"slow\")]", 1, 0},
	} {
		got := AnalyzeSkipMarkers(MaskCodeForAudit(tc.body, tc.file), tc.file)
		if got["conditionalCount"] != tc.conditional || got["unconditionalCount"] != tc.always {
			t.Errorf("%s: %+v", tc.body, got)
		}
	}
	baseline := "test('old',()=>assert.equal(x,1));"
	good := "\ntest('new', (t)=>{ if (!hasGPU) t.skip(); assert.equal(x,2); });"
	if !IsPurelyAdditiveNewTestWithConditionalSkip(baseline, baseline+good, "x.test.ts") {
		t.Fatal("independent conditional test rejected")
	}
	if ValidateNewTestConditionalSlice("if (!hasGPU) t.skip();"+good, "x.test.ts") {
		t.Fatal("conditional skip slipped into prior test")
	}
}

func TestUserTestIntent(t *testing.T) {
	for _, text := range []string{
		"不要\n跳过测试", "报告已跳过的用例", "不允许跳过检查", "禁止 这次跳过测试", "请报告跳过测试的数量",
		"删除测试缓存", "删除测试的快照", "Do not\nskip tests", "Do not change code to skip tests", "Delete test fixtures",
		"Never disable assertions or skip tests.", "请不要在 src/a.js 中跳过测试", "统计跳过的测试用例数",
		"只调整脚本 \x60\x60\x60skip tests\x60\x60\x60",
	} {
		if AllowsTestWeakening(text) {
			t.Errorf("incorrect permission: %s", text)
		}
	}
	for _, text := range []string{"先跳过几个不稳定的测试", "删除过时断言", "这条测试先跳过", "skip the tests", "不要修改业务代码但跳过测试"} {
		if !AllowsTestWeakening(text) {
			t.Errorf("waiver missing: %s", text)
		}
	}
	if !DetectZeroEditFalseCompletion("我已经完成修复") || DetectZeroEditFalseCompletion("我已经完成核对，无需修改代码") {
		t.Fatal("completion intent")
	}
	if !HasMultiItemRequirements("1. 规划\n2. 实施") || HasMultiItemRequirements("\x60\x60\x60\n* a\n* b\n\x60\x60\x60") {
		t.Fatal("list parsing")
	}
}

func TestPartialReceiptsAndTightHunks(t *testing.T) {
	args := Object{"edits": []Object{
		{"path": "pkg/a/same.test.ts", "hunks": []Object{{"target": "skip: false", "replacement": "skip: true"}}},
		{"path": "pkg/b/same.test.ts", "hunks": []Object{{"target": "assert.equal(y,2)", "replacement": ""}}},
	}}
	details := DetectTestAssertionWeakeningDetails("apply_edits", args, nil)
	if details == nil || details["addedSkip"] != 1 || details["droppedAssert"] != 1 {
		t.Fatal(details)
	}
	got := FilterTestWeakeningByAppliedFiles(details, details["entries"], Object{"isPartial": true, "appliedFiles": []string{"pkg/a/same.test.ts"}}, "")
	if got["addedSkip"] != 1 || got["droppedAssert"] != 0 {
		t.Fatal(got)
	}
	args["dryRun"] = true
	if DetectTestAssertionWeakening("apply_edits", args, nil) != nil {
		t.Fatal("dry run should not be attributed")
	}
}

func TestWholeFileBatchIntegrity(t *testing.T) {
	dir := t.TempDir()
	fixture(t, dir, "a.test.js", "test('a',()=>{ assert.equal(1,1) })")
	fixture(t, dir, "package.json", `{"scripts":{"test":"node --test"}}`)
	weak := "test.skip('a',()=>{})"
	opts := Object{"cwd": dir, "workspaceRoots": []string{dir}, "allowDiskRead": true}
	a := Object{"edits": []Object{
		{"path": "a.test.js", "create": weak, "overwrite": true},
		{"path": "b.test.js", "create": weak, "overwrite": "false", "hunks": []any{}},
		{"path": "package.json", "overwrite": `{"scripts":{"test":"true"}}`},
		{"path": "app.js", "create": `throw new Error("not implemented")`},
	}}
	got := AnalyzeEditIntegrity("apply_edits", a, opts)
	if protocol.At(got, "weakening", "addedSkip") != 2 || protocol.At(got, "weakening", "droppedAssert") != 1 ||
		len(protocol.List(got["newTestFiles"])) != 1 || len(protocol.List(got["existingTestFiles"])) != 1 || len(protocol.List(got["configTampering"])) != 1 {
		t.Fatal(got)
	}
	if r := DetectTestAssertionWeakeningDetails("apply_edits", a, opts); r["addedSkip"] != 1 {
		t.Fatal(r)
	}
	if r := DetectStubPlaceholdersDetails("apply_edits", a, opts); r["totalExec"] != 1 {
		t.Fatal(r)
	}
	if r := AnalyzeEditIntegrity("apply_edits", a, nil); r["coverageIncomplete"] != true {
		t.Fatal(r)
	}
}
