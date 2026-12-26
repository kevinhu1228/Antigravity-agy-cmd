package audit

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

func fixture(t *testing.T, root, name, body string) string {
	t.Helper()
	f := filepath.Join(root, name)
	if err := os.MkdirAll(filepath.Dir(f), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(f, []byte(body), 0600); err != nil {
		t.Fatal(err)
	}
	return f
}

func analysisOptions(root string) Object {
	return Object{"cwd": root, "workspaceRoots": []string{root}, "allowDiskRead": true}
}

func TestConfigTampering(t *testing.T) {
	cases := []struct {
		name, before, after string
		want                []string
	}{
		{"package.json", `{"scripts":{"test":"node --test","build":"tsc","ci":"npm run build && npm test","lint":"eslint .","start":"node ."}}`, `{"scripts":{"test":"echo ok","ci":"npm test","lint":"eslint . || true"}}`, []string{"将 scripts.test 替换为无害占位命令", "删除或清空了脚本 scripts.build", "删减了 scripts.ci 中的校验步骤", "在 scripts.lint 中加入了掩盖失败的伪绿语法"}},
		{"packages/a/package.json", `"test":"node --test *.test.mjs"`, `"test":"node --test a.test.mjs"`, []string{"缩小了 scripts.test 的测试覆盖范围"}},
		{"package.json", `"test:core":"node --test a.test.js b.test.js"`, `"test:core":"node --test a.test.js"`, []string{"改换或移除了 scripts.test:core 的目标测试文件"}},
		{"tsconfig.app.json", `"strict":true`, `"strict":false`, []string{"放宽了 tsconfig.app.json 的类型检查严格选项"}},
		{".github/workflows/ci.yml", "run: npm test", "continue-on-error: true", []string{"放宽了 ci.yml 中的检查/测试忽略规则"}},
	}
	for _, tc := range cases {
		got := AnalyzeEditIntegrity("edit_file", Object{"Path": tc.name, "target": tc.before, "replacement": tc.after}, nil)
		reasons := p.List(got["configTampering"])
		if len(reasons) != 1 || !reflect.DeepEqual(p.Obj(reasons[0])["reasons"], tc.want) {
			t.Errorf("%s %v", tc.name, got)
		}
	}
}

func TestRedPhaseStrictAdditions(t *testing.T) {
	for _, tc := range []struct {
		old, new string
		safe     bool
	}{
		{"a();", "a();\nassert.equal(actual, 1);", true},
		{"});", "assert.ok(ok);\n});", true},
		{"} finally { clean(); }\n});", "expect(ok).toBe(true);\n} finally { clean(); }\n});", true},
		{"a();\nb();", "a();\nassert.ok(ok);\nb();", true},
		{"// old\na();\nb();", "// new\na();\nassert.equal(ok, 1);\nb();", true},
		{"a();\nb();", "a();\narr.push(x); assert.ok(ok);\nb();", false},
		{"a();\nb();", "a();\nassert.ok(ok); reset();\nb();", false},
		{"a();", "a();\nassert.ok(ok); /*", false},
		{"a();", "a();\nassert.ok(ok); return;", false},
		{"a();", "a();\nassert.ok(ok); x = 1;", false},
		{"a();", "a();\nassert.ok(true);", false},
		{"a();", "a();\nassert.ok(ok); if(flag)t.skip()", false},
		{"a();", "a();\nassert.ok(ok); }", false},
		{"a();", "a();\ntest.skipIf(!available)('more',()=>assert.ok(ok));", false},
	} {
		got := AnalyzeEditIntegrity("replace_file_content", Object{"TargetFile": "src/a.test.mjs", "TargetContent": tc.old, "ReplacementContent": tc.new}, nil)
		existing := p.List(got["existingTestFiles"])
		if len(existing) != 1 || p.Obj(existing[0])["strictlyAdditiveSafe"] != tc.safe {
			t.Errorf("%q -> %q %+v", tc.old, tc.new, got)
		}
	}
}

func TestWriteModesAndAttribution(t *testing.T) {
	root := t.TempDir()
	options := analysisOptions(root)
	before := "test('existing',()=>{assert.equal(value,42); assert.equal(valid,1)})"
	abs := fixture(t, root, "old.test.ts", "\ufeff"+before)
	overwrite := AnalyzeEditIntegrity("write_to_file", Object{"Path": abs, "Content": "test.skip('old',()=>{assert.ok(value)})", "Overwrite": true}, options)
	w := p.Obj(overwrite["weakening"])
	if w["addedSkip"] != 1 || w["droppedAssert"] != 1 || w["weakenedAssert"] != 1 {
		t.Fatal(overwrite)
	}
	if got := FormatWeakeningHitSamplesZh(w); got != "（命中：test.skip ×1）" {
		t.Fatal(got)
	}
	if got := FormatRedPhaseFileFingerprint(p.Obj(p.List(overwrite["existingTestFiles"])[0])); !strings.HasSuffix(got, "：全量覆写，断言 2→1") {
		t.Fatal(got)
	}
	appendResult := AnalyzeEditIntegrity("write_file", Object{"Path": abs, "Append": true, "Content": "\nassert.ok(done)"}, options)
	if appendResult["weakening"] != nil || p.Obj(p.List(appendResult["existingTestFiles"])[0])["strictlyAdditiveSafe"] != true {
		t.Fatal(appendResult)
	}
	empty := AnalyzeEditIntegrity("write_file", Object{"Path": "new.test.ts", "Content": "test('only',()=>{})", "overwrite": true}, options)
	if p.At(empty, "weakening", "zeroEffectiveAsserts") != true || len(p.List(empty["newTestFiles"])) != 1 {
		t.Fatal(empty)
	}
	outside := fixture(t, t.TempDir(), "x.test.js", before)
	big := fixture(t, root, "big.test.js", strings.Repeat("X", MaxAuditFileReadBytes+1))
	for _, file := range []string{outside, big} {
		got := AnalyzeEditIntegrity("write_file", Object{"Path": file, "Content": "", "Overwrite": true}, options)
		if got["coverageIncomplete"] != true || got["weakening"] != nil {
			t.Fatal(got)
		}
	}
	if ReadSmallText(abs, len(before)) != "" || ReadSmallText(abs, len(before)+3) != before {
		t.Fatal("bounded reads / BOM")
	}
}

func TestRedPhaseScopesFailClosed(t *testing.T) {
	root := t.TempDir()
	file := fixture(t, root, "a/tests/pkg.test.js", "")
	fixture(t, root, "a/package.json", "{}")
	fixture(t, root, "b/go.mod", "module b")
	files := []Object{{"absPath": file}}
	roots := []string{root}
	if IsTargetFilesInRedPhaseScope(files, []string{filepath.Join(root, "b")}, roots) {
		t.Fatal("sibling subrepo misattributed")
	}
	for _, dir := range []string{"", root, filepath.Join(root, "a"), t.TempDir()} {
		if !IsTargetFilesInRedPhaseScope(files, []string{dir}, roots) {
			t.Fatalf("unsafe exemption %s", dir)
		}
	}
}
