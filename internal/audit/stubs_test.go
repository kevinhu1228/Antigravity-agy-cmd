package audit

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
)

func TestExecutableStubsVsDocumentation(t *testing.T) {
	for _, tc := range []struct {
		file, code, id string
		count          int
	}{
		{"a.ts", `const example = 'throw new Error("not implemented")'; // todo!()`, "", 0},
		{"a.js", "/* 考虑 😃 */ throw new Error('暂未实现'); throw new NotImplementedError();", "throw_not_implemented", 2},
		{"a.ts", `throw new Error("invalid input");`, "", 0},
		{"pkg.go", "panic(\x60not implemented\x60)", "go_panic_stub", 1},
		{"a.go", `panic("missing key")`, "", 0},
		{"a.rs", `let s = r###"todo!()"###; unimplemented!();`, "rust_todo_macro", 1},
		{"a.py", "def run():\n    raise NotImplementedError()", "raise_not_implemented", 1},
		{"a.pyi", "def run():\n    raise NotImplementedError()", "", 0},
		{"a.py", "@typing.overload\ndef run():\n    raise NotImplementedError()", "", 0},
		{"a.py", "class API(abc.ABC):\n    def run(self):\n        raise NotImplementedError", "", 0},
		// The v2.18.4 classifier treats an unindented closing line as the
		// enclosing boundary. Preserve this conservative result in the port.
		{"a.py", "class API(\n    abc.ABC,\n):\n    def run(self):\n        raise NotImplementedError", "raise_not_implemented", 1},
		{"a.py", "class API:\n    @abstractmethod\n    @decorator(\n        flag=True,\n    )\n    def run(\n        self,\n    ) -> None:\n        x = 1\n        if x:\n            raise NotImplementedError()", "", 0},
		{"a.py", "def run():\n    pass  # TODO", "empty_todo_body", 1},
		{"a.cs", "void run() { /* TODO */ }", "empty_todo_body", 1},
	} {
		hits := CountExecStubsInText(tc.code, tc.file)
		if tc.count == 0 && len(hits) > 0 || tc.count > 0 && (len(hits) != 1 || hits[0]["id"] != tc.id || hits[0]["count"] != tc.count) {
			t.Errorf("%s %q %v", tc.file, tc.code, hits)
		}
	}
	for _, file := range []string{"a.sh", "a.ps1"} {
		audit := DetectStubPlaceholdersDetails("write_file", Object{"Path": file, "Content": "echo '# TODO'\n# FIXME\n# TODO"}, nil)
		if audit["totalExec"] != 0 || audit["totalTodo"] != 2 {
			t.Fatal(audit)
		}
	}
}

func TestOverwriteStubAttributionAndStop(t *testing.T) {
	root := t.TempDir()
	src := `throw new Error("stub")`
	file := fixture(t, root, "src/code.ts", src)
	args := Object{"Path": "src/code.ts", "Content": src + "\n" + src, "Overwrite": true}
	missing := DetectStubPlaceholdersDetails("write_file", args, Object{"cwd": root})
	if missing["baselineMissing"] != true || missing["totalExec"] != 0 {
		t.Fatal(missing)
	}
	info := CaptureEditToolStubBaselines("write_file", args, nil, root, []string{root})
	baselines := p.Obj(info["baselines"])
	if info["changed"] != true || len(baselines) != 1 {
		t.Fatal(info)
	}
	if CaptureEditToolStubBaselines("write_file", args, baselines, root, nil)["changed"] != false {
		t.Fatal("recaptured current file")
	}
	options := Object{"cwd": root, "turnStubBaselines": baselines}
	detected := DetectStubPlaceholdersDetails("write_file", args, options)
	if detected["totalExec"] != 1 {
		t.Fatal(detected)
	}
	active := func() []Object {
		return VerifyActiveExecStubsOnDisk(detected["entries"], root, []string{root}, baselines)
	}
	if len(active()) != 0 {
		t.Fatal("old stub accused")
	}
	fixture(t, root, "src/code.ts", src+"\n"+src)
	if len(active()) != 1 {
		t.Fatal("new stub dismissed")
	}
	fixture(t, root, "src/code.ts", strings.Repeat(" ", MaxStubRecheckBytes+1))
	if len(active()) != 1 {
		t.Fatal("unverifiable oversized current file erased recorded failure")
	}
	if err := os.Remove(file); err != nil {
		t.Fatal(err)
	}
	if len(active()) != 0 {
		t.Fatal("removed file retained")
	}
	args["Content"] = "return 42;"
	audit := DetectStubPlaceholdersDetails("write_file", args, options)
	if audit["totalExec"] != 0 || len(p.List(p.Obj(p.List(audit["entries"])[0])["removedExecStubs"])) != 1 {
		t.Fatal(audit)
	}
}

func TestBatchStubDeltasAndPartialReceipts(t *testing.T) {
	root := t.TempDir()
	edit := func(name, old, next string) Object { return Object{"path": name, "target": old, "replacement": next} }
	args := Object{"edits": []Object{
		edit("a.ts", "", "throw new NotImplementedError()"),
		edit(filepath.Join(root, "a.ts"), "throw new NotImplementedError()", "return 42"),
		edit("b.go", "", `panic("todo")`),
		edit("c.mjs", "", "// TODO"),
		edit("fixture/a.ts", "", "throw new NotImplementedError()"),
		edit("a.test.js", "", "throw new NotImplementedError()"),
	}}
	audit := DetectStubPlaceholdersDetails("apply_edits", args, Object{"cwd": root})
	if audit["totalExec"] != 1 || audit["totalTodo"] != 1 || len(p.List(audit["entries"])) != 2 {
		t.Fatal(audit)
	}
	filtered := FilterStubsByAppliedFiles(audit, Object{"isPartial": true, "appliedFiles": []string{"c.mjs"}}, root)
	if filtered["totalExec"] != 0 || filtered["totalTodo"] != 1 {
		t.Fatal(filtered)
	}
	args["dryRun"] = true
	if CaptureEditToolStubBaselines("apply_edits", args, nil, root, nil)["changed"] != false {
		t.Fatal("dry run")
	}
}

func TestStubRecheckUsesOriginalPackageWithinWorkspace(t *testing.T) {
	root := t.TempDir()
	src := `throw new Error("stub")`
	file := fixture(t, root, "sub/src/app.js", src)
	fixture(t, root, "src/app.js", "return 42")
	args := Object{"edits": []Object{{"path": "src/app.js", "create": src}}}
	info := DetectStubPlaceholdersDetails("apply_edits", args, Object{"cwd": filepath.Join(root, "sub")})
	rows := p.Objects(info["entries"])
	if len(rows) != 1 || rows[0]["absPath"] != file {
		t.Fatal(info)
	}
	active := func() int { return len(VerifyActiveExecStubsOnDisk(rows, root, []string{root}, nil)) }
	if active() != 1 {
		t.Fatal("wrong package")
	}
	fixture(t, root, "sub/src/app.js", "return 42")
	if active() != 0 {
		t.Fatal("fixed stub retained")
	}
	rows[0]["absPath"] = fixture(t, t.TempDir(), "src/app.js", "return 42")
	if active() != 1 {
		t.Fatal("outside path cleared the finding")
	}
}
