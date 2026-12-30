package evidence

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zou172866/Antigravity-agy-cmd/internal/audit"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/verification"
)

func TestCommandReceipts(t *testing.T) {
	for _, tc := range []struct {
		cmd, text                string
		verify, failed, terminal bool
		phase                    string
	}{
		{"rg x", "Command exited with code 1.", false, false, true, ""},
		{"rg x", "Command exited with code 1.\nfatal: file corruption", false, true, true, ""},
		{"go test", "Command exited with code 1.\na.go:1:2: undefined: F", true, true, true, "compile"},
		{"npm test", "Command exited with code 1.\nAssertionError: a", true, true, true, "runtime"},
		{"npm test", "log: Command exited with code 0", true, false, false, ""},
		{"pytest", "Command exited with code 1.\n  + FullyQualifiedErrorId : NativeCommandError\nRan 42 tests in 1.2s\n\nOK", true, false, true, ""},
		{"node --test", "Command exited with code 1.\n + FullyQualifiedErrorId : NativeCommandError\nℹ pass 4\nℹ fail 0\nℹ cancelled 1", true, true, true, ""},
	} {
		c := result{body: tc.text}
		v := c.command("run_command", tc.cmd, benignSearch(tc.cmd), tc.verify, nil)
		if v.failed != tc.failed || v.terminal != tc.terminal || v.phase != tc.phase {
			t.Error(tc, v)
		}
	}
}

const emptyNode = "Command exited with code 0.\n" + emptyNodeSummary
const emptyNodeSummary = "ℹ tests 0\nℹ suites 0\nℹ pass 0\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 8.08\n"

func TestEmptyTestRun(t *testing.T) {
	const ok = "Command exited with code 0.\n"
	const jsonEmpty = `{"Action":"output","Package":"app","Output":"?   \tapp\t[no test files]\n"}`
	const jsonPass = `{"Action":"pass","Package":"lib","Test":"TestValue"}`
	for _, tc := range []struct {
		cmd, text string
		pass      bool
	}{
		{"go test ./...", ok + "?   \texample.org/app\t[no test files]", false},
		{"go test ./...", ok + "ok  \texample.org/app\t0.013s [no tests to run]", false},
		{"go test -v ./...", ok + "testing: warning: no tests to run\nPASS\nok  \texample.org/app\t(cached) [no tests to run]\n?   \texample.org/lib\t[no test files]", false},
		{"go test", ok + "testing: warning: no tests to run\nPASS\nok  \texample.org/app\t0.013s", false},
		{"go test ./...", ok + "?   \texample.org/app\t[no test files]\nok  \texample.org/lib\t0.012s", true},
		{"go test ./...", ok + "ok  \texample.org/app\t(cached)\n?   \texample.org/lib\t[no test files]", true},
		{"go test -v ./...", ok + "--- PASS: TestValue (0.01s)\n?   \texample.org/lib\t[no test files]", true},
		{"go test ./...", ok + "a log says [no test files]", true},
		{"go test -json ./...", ok + jsonEmpty, false},
		{"go test -json ./...", ok + jsonEmpty + "\n" + jsonPass, true},
		{"node --test", emptyNode, false},
		{"node --test", strings.Replace(emptyNode, "pass 0", "pass \x1b[33m0\x1b[0m", 1) + "Log: file:///C:/test.log\r\n</SYSTEM_MESSAGE>", false},
		{"node --test", ok + "# tests 1\n# suites 0\n# pass 0\n# fail 0\n# cancelled 0\n# skipped 1\n# todo 0\n# duration_ms 9.6", false},
		{"python -m unittest discover", ok + "Ran 0 tests in 0.000s\r\n\r\nOK", false},
		{"python -m unittest discover", ok + "Ran 1 test in 0.01s\n\nOK (skipped=1)", false},
		{"pytest -q", ok + "1 skipped in 0.02s", false},
		{"python -m pytest -q -k smoke", ok + "1 skipped, 1 deselected in 0.00s", false},
		{"pytest -q", ok + "1 skipped, 1 warning in 0.01s", false},
		{"python -m pytest -v", ok + "=========== 3 skipped in 0.04s ===========", false},
		{"pytest -q", ok + "1 passed, 1 skipped in 0.02s", true},
		{"python -m pytest -v", ok + "collected 1 item\n=== 1 test collected in 0.02s ===", false},
		{"pytest -q -k api", ok + "2/3 tests collected (1 deselected) in 0.00s", false},
		{"pytest -q", ok + "tests/a.py::test_a\nno tests ran in 0.01s", false},
		{"pytest -qq", ok + "test_a.py: 1\ntests/test_b.py: 3\n", false},
		{"pytest -qq", ok + "SETUP    F x\na.py::test_x (fixtures used: x)\nTEARDOWN F x", false},
		{"pytest -qq", ok + "SETUP    F x\na.py::test_x (fixtures used: x) .\nTEARDOWN F x", true},
		{"pytest -v", ok + "collecting ... collected 1 item\n=== 1 passed in 0.01s ===", true},
		{"pytest -s", ok + "1 test collected in 0.02s\n.\n1 passed in 0.04s", true},
		{"pytest -qq", ok + "test_a.py: 1\n.", true},
		{"python -m unittest discover", ok + "Ran 2 tests in 0.01s\n\nOK (skipped=1)", true},
		{"node --test", emptyNode + "ℹ tests 1\nℹ suites 0\nℹ pass 1\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 9.2", true},
		{"node --test", ok, true},
	} {
		d := payload("run_command", Object{"CommandLine": tc.cmd}, tc.text)
		d["stepIdx"] = 2
		ev := Classify(d, 20, nil)[0]
		if ev["failed"] != false || ev["terminal"] != tc.pass || ev["isVerify"] != true {
			t.Errorf("%q: wrong receipt for %q: %v", tc.cmd, tc.text, ev)
			continue
		}
		if !tc.pass {
			fail := line(1, tc.cmd, "", true)
			checkOutstanding(t, 1, fail, ev)
			checkOutstanding(t, 0, fail, ev, line(3, tc.cmd, "", false))
		}
	}
}

func TestGoTestModes(t *testing.T) {
	for _, cmd := range []string{"go test -c", "go test -list Test ./...", "go test ./... -test.list=Test", "go test ./... -args -test.list Test"} {
		args := Object{"commands": []Object{{"name": "unit", "command": cmd}}}
		for _, d := range []Object{
			payload("run_command", Object{"CommandLine": cmd}, "Command exited with code 0.\n"),
			payload("run_checks", args, "Checks: 1/1 passed"),
			payload("run_checks", args, "Checks: 1/1 passed\n## [PASS] unit\n$ "+cmd),
			payload("apply_edits", Object{"edits": []Object{{"path": "a.go", "create": "x"}}, "verify": cmd},
				"Applied edits to 1 file(s):\n- a.go\n\nVerify [PASS] \x60"+cmd+"\x60"),
		} {
			d["stepIdx"] = 2
			events := Classify(d, 20, nil)
			ev := events[len(events)-1]
			if ev["terminal"] != false || ev["failed"] != false || ev["noTestsRun"] != true {
				t.Errorf("credited %s: %v", cmd, ev)
			}
			checkOutstanding(t, 1, line(1, "go test ./...", "", true), ev)
		}
	}
	for _, cmd := range []string{"go test -c=false ./...", "go test -list '' ./...", "go test -list Test -list= ./...", "go test ./... -args -- -test.list Test"} {
		ev := Classify(payload("run_command", Object{"CommandLine": cmd}, "Command exited with code 0."), 10, nil)[0]
		if ev["terminal"] != true || ev["failed"] != false {
			t.Errorf("lost real run: %s", cmd)
		}
	}
}

func TestGoTestModeSurvivesShortDisplay(t *testing.T) {
	for _, tc := range []struct {
		cmd  string
		pass bool
	}{
		{"go test -count=1 -timeout=5m -parallel=2 -p=1 -v -short ./... -list Test", false},
		{"go test -list Test ./... && cd ./internal/very-long-project-path && go test ./...", true},
	} {
		for _, inline := range []bool{false, true} {
			d := payload("run_command", Object{"CommandLine": tc.cmd}, "")
			text := "Command exited with code 0."
			if inline {
				d = payload("apply_edits", Object{"edits": []Object{{"path": "a.go", "create": "x"}}, "verify": tc.cmd}, "")
				text = "Applied edits to 1 file(s):\n- a.go\n\nVerify [PASS] \x60" + tc.cmd + "\x60"
			}
			delete(d, "toolResponse")
			d["stepIdx"] = 3
			events := Classify(d, 30, Object{"hasTranscriptPath": true})
			tail := Object{"stepsByIndex": Object{"3": Object{"status": "DONE", "content": text}}}
			resolved := Reconcile(events, tail, nil)
			for _, run := range []Resolved{resolved, Reconcile(events, nil, resolved.Cache)} {
				ev := run.Events[len(run.Events)-1]
				if ev["terminal"] != tc.pass || ev["failed"] != false || !strings.HasSuffix(p.Str(ev["cmd"]), "…") {
					t.Errorf("inline=%v: %s: %v", inline, tc.cmd, ev)
				}
			}
		}
	}
	// The clipped batch title starts with a listing, but the last row runs tests.
	cmds := []string{"go test -list Test ./...", "go vet ./...", "go test -count=1 -v -short -timeout=2m ./..."}
	d := payload("run_checks", Object{"commands": cmds}, "")
	d["stepIdx"] = 3
	delete(d, "toolResponse")
	rows := Classify(d, 30, Object{"hasTranscriptPath": true})
	tail := Object{"stepsByIndex": Object{"3": Object{"status": "DONE", "content": "Checks: 3/3 passed"}}}
	resolved := Reconcile(rows, tail, nil)
	for _, run := range []Resolved{resolved, Reconcile(rows, nil, resolved.Cache)} {
		if ev := run.Events[0]; ev["terminal"] != true || ev["failed"] != false || p.Int(ev["emptyChecks"]) != 1 {
			t.Errorf("lost real checks: %v", ev)
		}
	}
}

func TestEmptySuiteDoesNotHideStaticCheck(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "go.mod"), []byte("module example.org/app\n\ngo 1.22\n"), 0600); err != nil {
		t.Fatal(err)
	}
	const empty = "?   \texample.org/app\t[no test files]"
	key := audit.PathKey(root)
	opts := Object{"key": "turn:1"}
	for _, tc := range []struct {
		cmd, output string
		test, vet   bool
	}{
		{"go test ./... && go vet ./...", empty, false, true},
		{"go vet ./... && go test ./...", empty, false, true},
		{"go test -list Test ./... && go test ./...", "ok  \texample.org/app\t0.011s", true, false},
		{"go test ./... && go test -c ./...", "ok  \texample.org/app\t0.011s", true, false},
	} {
		cmd := tc.cmd
		for _, d := range []Object{
			payload("run_command", Object{"CommandLine": cmd}, "Command exited with code 0.\n"+tc.output),
			payload("run_checks", Object{"commands": []Object{{"name": "both", "command": cmd}}},
				"Checks: 1/1 passed\n## [PASS] both\n$ "+cmd+"\n"+tc.output),
			payload("apply_edits", Object{"edits": []Object{{"path": "a.go", "create": "x"}}, "verify": cmd},
				"Applied edits to 1 file(s):\n- a.go\n\nVerify [PASS] \x60"+cmd+"\x60:\n"+tc.output),
		} {
			d["stepIdx"], d["cwd"], d["workspacePaths"] = 2, root, []string{root}
			events := Classify(d, 20, Object{"plan": opts, "deliveryGate": opts})
			ev := events[len(events)-1]
			plan := verification.AdvancePlan(opts, events)
			gate := verification.AdvanceDeliveryGate(opts, events, "")
			for _, check := range []struct {
				name, auto string
				pass       bool
			}{{"go test ./...", "go:test", tc.test}, {"go vet ./...", "static:go vet ./...", tc.vet}} {
				remaining := 1
				if check.pass {
					remaining = 0
				}
				checkOutstanding(t, remaining, line(1, check.name, root, true), ev)
				if (p.At(plan, "scopes", key, "checks", check.name, "passed") == true) != check.pass ||
					(p.At(gate, "scopes", key, "autoChecks", check.auto, "passed") == true) != check.pass {
					t.Errorf("%s: %s after %s, want pass=%v", ev["tool"], check.name, cmd, check.pass)
				}
			}
		}
	}
}

func TestBatchChainUsesOriginalDirectory(t *testing.T) {
	root := t.TempDir()
	a, b := filepath.Join(root, "a"), filepath.Join(root, "b")
	for _, dir := range []string{a, b} {
		if err := os.Mkdir(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	const cmd = "cd a && go test -list Test ./... && cd ../b && go vet ./..."
	d := payload("run_checks", Object{"commands": []Object{{"name": "both", "command": cmd}}}, "Checks: 1/1 passed")
	d["stepIdx"], d["cwd"], d["workspacePaths"] = 2, root, []string{root}
	ev := Classify(d, 20, nil)[0]
	checkOutstanding(t, 1, line(1, "go test ./...", a, true), ev)
	checkOutstanding(t, 1, line(1, "go vet ./...", root, true), ev)
	checkOutstanding(t, 0, line(1, "go vet ./...", b, true), ev)
	if err := os.WriteFile(filepath.Join(b, "go.mod"), []byte("module example.org/b\n\ngo 1.22\n"), 0600); err != nil {
		t.Fatal(err)
	}
	d = payload("run_checks", Object{"commands": []Object{{"cwd": "b", "command": "go test -list Test ./... && go vet ./..."}}}, "Checks: 1/1 passed")
	d["stepIdx"], d["cwd"], d["workspacePaths"] = 3, root, []string{root}
	checkOutstanding(t, 0, line(1, "go vet ./...", b, true), Classify(d, 30, nil)[0])
}

func TestEmptyRunSurvivesReconciliation(t *testing.T) {
	const ok = "Command exited with code 0."
	events := []Object{backgroundEvent()}
	cached := Reconcile(events, taskTail(ok), nil).Cache
	empty := Reconcile(events, taskTail(emptyNode), cached)
	again := Reconcile(events, taskTail(ok), empty.Cache)
	both := taskTail(ok)
	both["stepsByIndex"] = Object{"7": Object{"status": "DONE", "content": emptyNode}}
	for _, run := range []Resolved{empty, again, Reconcile(events, nil, again.Cache), Reconcile(events, both, nil)} {
		if run.Unknown != 0 || len(run.Events) != 1 || run.Events[0]["terminal"] != false || run.Events[0]["failed"] != false {
			t.Errorf("empty suite became success, failure or a missing task: %v", run)
		}
	}
}

func TestBatchEmptyRun(t *testing.T) {
	const unit = "node --test"
	const second = "python -m unittest discover"
	args := Object{"commands": []Object{{"name": "unit", "command": unit}, {"name": "api", "command": second}}}
	for _, empty := range []string{"- [PASS 6ms] unit (\x60node --test\x60): " + emptyNodeSummary, "## [PASS] unit (6ms)\n$ node --test\n" + emptyNodeSummary} {
		body := "Checks: 2/2 passed\n\n" + empty + "\n## [PASS] api (4ms)\n$ " + second + "\n"
		classify := func(text string) Object {
			d := payload("run_checks", args, text)
			d["stepIdx"] = 3
			return Classify(d, 30, nil)[0]
		}
		mixed := classify(body + "Ran 1 test in 0.01s\n\nOK")
		for _, ev := range []Object{mixed, Reconcile([]Object{mixed}, Object{"stepsByIndex": Object{"3": Object{"content": "Checks: 2/2 passed"}}}, nil).Events[0]} {
			checkOutstanding(t, 1, line(1, unit, "", true), ev)
			checkOutstanding(t, 0, line(1, second, "", true), ev)
		}
		if ev := classify(body + "Ran 0 tests in 0.01s\n\nOK"); ev["terminal"] != false || ev["failed"] != false {
			t.Errorf("all-empty batch counted as a result: %v", ev)
		}
		failed := classify(strings.NewReplacer("2/2 passed", "1/2 passed, 1 failed", "[PASS] api", "[FAIL] api").Replace(body))
		if failed["failed"] != true || len(p.List(failed["passedLabels"])) != 0 {
			t.Errorf("empty check credited alongside failed check: %v", failed)
		}
	}
}

func TestQuietCollectionThroughPlugin(t *testing.T) {
	const cmd = "python -m pytest -qq"
	const output = "test_a.py: 2\n\n=== warnings summary ===\nexample\n-- Docs: https://docs.pytest.org/en/stable/how-to/capture-warnings.html"
	args := Object{"commands": []Object{{"name": "unit", "command": cmd}}}
	for _, header := range []string{"## [PASS] unit (3ms)\n$ " + cmd + "\n", "- [PASS 3ms] unit (\x60" + cmd + "\x60): "} {
		d := payload("run_checks", args, "Checks: 1/1 passed\n\n"+header+output)
		if ev := Classify(d, 10, nil)[0]; ev["terminal"] != false || ev["noTestsRun"] != true || ev["failed"] != false {
			t.Errorf("credited inventory: %v", ev)
		}
	}
	r := result{body: "Applied edits to 1 file(s):\n- a.py\n\nVerify [PASS in 3ms] \x60" + cmd + "\x60:\n" + output}
	if ev := r.edit("apply_edits", false, cmd); !ev.applied || ev.verify == nil || !ev.verify.empty || ev.verify.failed {
		t.Errorf("lost edit or credited inventory: %v", ev)
	}
}

func TestEmptyBatchSeparateProjects(t *testing.T) {
	root := t.TempDir()
	a, b := filepath.Join(root, "a"), filepath.Join(root, "b")
	for _, dir := range []string{a, b} {
		if err := os.Mkdir(dir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "package.json"), []byte(`{"scripts":{"test":"node --test","lint":"eslint ."}}`), 0600); err != nil {
			t.Fatal(err)
		}
	}
	const cmd = "node --test"
	opts := Object{"key": "turn:1"}
	for _, fail := range []bool{false, true} {
		commands := []Object{{"command": cmd, "cwd": a}, {"command": cmd, "cwd": b}}
		body := "Checks: 2/2 passed\n\n## [PASS] check-1 (5ms)\n$ node --test\n" + emptyNodeSummary + "\n## [PASS] check-2 (9ms)\n$ node --test\nok"
		if fail {
			// A read-only row has no ledger entry, so the source row and
			// the compacted evidence index no longer align.
			commands = append([]Object{{"name": "info", "command": "node --version", "cwd": a}}, commands...)
			commands = append(commands, Object{"command": "npm run lint", "name": "lint", "cwd": b})
			body = strings.NewReplacer("2/2 passed", "3/4 passed, 1 failed\n\n## [PASS] info\n$ node --version\nv24", "check-1", "check-2", "check-2", "check-3").Replace(body) + "\n\n## [FAIL] lint\n$ npm run lint"
		}
		d := payload("run_checks", Object{"commands": commands}, body)
		d["stepIdx"], d["cwd"], d["workspacePaths"] = 3, root, []string{root}
		events := Classify(d, 30, Object{"plan": opts, "deliveryGate": opts})
		plan := verification.AdvancePlan(opts, events)
		gate := verification.AdvanceDeliveryGate(opts, events, "")
		for _, dir := range []string{a, b} {
			key := audit.PathKey(dir)
			want := dir == b
			if got := p.At(plan, "scopes", key, "checks", cmd, "passed"); (got == true) != want {
				t.Errorf("fail=%v plan for %s = %v", fail, dir, got)
			}
			if got := p.At(gate, "scopes", key, "autoChecks", "node:--test", "passed"); (got == true) != want {
				t.Errorf("fail=%v delivery for %s = %v", fail, dir, got)
			}
		}
		if !fail {
			checkOutstanding(t, 1, line(1, cmd, a, true), events[0])
			checkOutstanding(t, 0, line(1, cmd, b, true), events[0])
		}
	}
}

func TestInlineEmptyRun(t *testing.T) {
	args := Object{"edits": []Object{{"path": "a.js", "create": "x"}}, "verify": "node --test"}
	const prefix = "Applied edits to 1 file(s):\n- a.js\n\nVerify [PASS in 8ms] `node --test`:\n"
	body := prefix + emptyNodeSummary
	d := payload("apply_edits", args, body)
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "package.json"), []byte(`{"scripts":{"test":"node --test"}}`), 0600); err != nil {
		t.Fatal(err)
	}
	d["stepIdx"], d["cwd"], d["workspacePaths"] = 2, root, []string{root}
	opts := Object{"deliveryGate": Object{"key": "turn:1"}}
	direct := Classify(d, 20, opts)
	delete(d, "toolResponse")
	opts["hasTranscriptPath"] = true
	events := Classify(d, 20, opts)
	tail := func(text string) Object {
		return Object{"stepsByIndex": Object{"2": Object{"status": "DONE", "content": text}}}
	}
	late := Reconcile(events, tail(body), nil)
	for _, run := range [][]Object{direct, late.Events, Reconcile(events, nil, late.Cache).Events} {
		if len(run) != 2 || run[0]["applied"] != true || run[1]["terminal"] != false || run[1]["failed"] != false {
			t.Errorf("lost edit or credited empty verification: %v", run)
		}
	}

	// Repeated observations of an edit still give one inline verification.
	d["toolResponse"] = prefix
	short := Classify(d, 20, opts)
	fail := strings.Replace(prefix, "[PASS", "[FAIL", 1) + "FAIL fixture"
	for _, tc := range []struct {
		text          string
		failed, empty bool
	}{{body, false, true}, {fail, true, false}, {prefix, false, false}} {
		cached := Reconcile(events, tail(tc.text), nil).Cache
		for _, r := range []Resolved{
			Reconcile(short, tail(tc.text), nil),
			Reconcile(events, tail(prefix), cached),
			Reconcile(events, tail("Applied edits to 1 file(s):\n- a.js"), cached),
		} {
			if len(r.Events) != 2 || r.Events[0]["applied"] != true {
				t.Fatal(r)
			}
			check := r.Events[1]
			if check["terminal"] != !tc.empty || check["failed"] != tc.failed || tc.failed && check["errSig"] == "" {
				t.Errorf("lost inline verification: %v", check)
			}
		}
	}
}

func TestPartialEditProof(t *testing.T) {
	e := result{explicit: true, body: "Partial edit applied (1/2 file(s) written)\nApplied:\n- a.go: updated\n\nRejected:\n- b.go\nVerify [FAIL]"}
	out := e.edit("apply_edits", false, "node --test")
	if out.failed || p.Int(out.partial["writtenCount"]) != 1 || len(p.List(out.partial["appliedFiles"])) != 1 || out.verify == nil || !out.verify.failed {
		t.Fatal(out)
	}
	e.body = "Validation failed (0 files modified)\nVerify [PASS]"
	if out = e.edit("apply_edits", false, "node --test"); !out.failed || out.verify != nil {
		t.Fatal(out)
	}
}
func TestChecksMixedResults(t *testing.T) {
	results := result{body: "Checks: 1/2 passed, 1 failed\n## [PASS] a (1s)\n## [FAIL] b"}
	checks := []Object{{"l": "a", "v": 1}, {"l": "b", "ro": 1}}
	out := results.command("run_checks", "", false, true, checks)
	if out.failed || !out.terminal || len(out.passed) != 1 || len(out.failures) != 1 {
		t.Fatal(out)
	}
	results.body = "Checks: 1/2 passed, 1 failed\n## [PASS] other\n## [FAIL] b"
	if got := results.command("run_checks", "", false, true, checks); !got.failed && got.terminal {
		t.Fatal("unrelated pass credited because a read-only command failed")
	}
	// In full mode the host appends a duration even when a label has one.
	results.body = "Checks: 1/2 passed, 1 failed\n## [PASS] a (1s) (6ms)\n## [FAIL] b"
	checks[1] = Object{"l": "b", "v": 1}
	if got := results.command("run_checks", "", false, true, checks); !got.failed || !got.isVerify || len(got.passed) != 1 {
		t.Fatal(got)
	}
	results.body = "Checks: 1/2 passed, 1 failed\n- [PASS 33ms] a (`node --check value.js`): OK\n## [FAIL (exit 1) 82ms] b"
	if got := results.command("run_checks", "", false, true, checks); !got.failed || len(got.passed) != 1 || got.passed[0] != "a" {
		t.Fatalf("compact mode lost the passing check: %+v", got)
	}
	// The second check's explicit name collides with the first default.
	checks = []Object{{"l": "node --version", "c": "node --version", "ro": 1}, {"l": "check-1", "c": "node --test", "v": 1}}
	results.body = "Checks: 1/2 passed, 1 failed\n- [PASS 3ms] check-1 (`node --version`): OK\n## [FAIL (exit 1) 4ms] check-1"
	if got := results.command("run_checks", "", false, true, checks); !got.failed || !got.isVerify {
		t.Fatalf("test failure attributed to read-only query: %+v", got)
	}
}

func TestChecksPrintedReportDoesNotReplaceResults(t *testing.T) {
	args := Object{"commands": []Object{
		{"name": "report", "command": "node previous.js"},
		{"name": "unit", "command": "node --test"},
		{"name": "status", "command": "node --version"},
	}}
	body := "Checks: 2/3 passed, 1 failed\n\n## [PASS] report (38ms)\n$ node previous.js\n" +
		"## [PASS] unit (3ms)\n$ node --test\n\n## [FAIL] status (15ms)\n$ node --version\n\n" +
		"## [FAIL (exit 1)] unit (87ms)\n$ node --test\nnot ok\n\n## [PASS] status (31ms)\n$ node --version"
	d := payload("run_checks", args, body)
	d["stepIdx"] = 2
	ev := Classify(d, 20, nil)[0]
	if ev["failed"] != true || ev["isVerify"] != true {
		t.Errorf("old report displaced failed test: %v", ev)
	}
	checkOutstanding(t, 1, line(1, "node --test", "", true), ev)
	// The same old stdout must not invalidate the actual all-pass report.
	d["toolResponse"] = strings.NewReplacer("2/3 passed, 1 failed", "3/3 passed", "FAIL (exit 1)", "PASS", "not ok", "ok").Replace(body)
	ev = Classify(d, 30, nil)[0]
	checkOutstanding(t, 0, line(1, "node --test", "", true), ev)
}

func TestPrintedHeadingsCannotSplitTestOutput(t *testing.T) {
	const cmd = "python -m pytest -q -s"
	args := Object{"commands": []Object{{"name": "unit", "command": cmd}}}
	for _, header := range []string{"## [PASS] unit\n$ " + cmd + "\n", "- [PASS 2ms] unit (\x60" + cmd + "\x60): "} {
		for _, tc := range []struct {
			output      string
			outstanding int
		}{
			{"1 skipped in 0.01s\n\n## [PASS] stdout\n.\n1 passed in 0.04s", 0},
			{"test output\n\n## [PASS] stdout\ns\n1 skipped in 0.04s", 1},
		} {
			msg := payload("run_checks", args, "Checks: 1/1 passed\n\n"+header+tc.output)
			ev := Classify(msg, 30, nil)[0]
			if ev["failed"] != false || (ev["terminal"] == true) != (tc.outstanding == 0) {
				t.Errorf("wrong final result for %q", tc.output)
			}
			checkOutstanding(t, tc.outstanding, line(1, cmd, "", true), ev)
		}
	}
}

func TestChecksRequireMatchingBatch(t *testing.T) {
	// A partial transcript still identifies a failed test, even when
	// it cannot prove which other commands passed.
	ev := Object{"tool": "run_checks", "isVerify": true, "checkMeta": []Object{{"l": "unit", "v": 1}}}
	receipt := commandReceipt(ev, nil, result{body: "Checks: 1/2 passed, 1 failed\n- [FAIL] unit"}, false)
	if receipt["isVerify"] != true || receipt["failed"] != true || receipt["passedLabels"] != nil {
		t.Errorf("lost failed test during reconciliation: %v", receipt)
	}
	name := "unit-" + strings.Repeat("x", 70)
	long := Object{"commands": []Object{{"name": name, "command": "npm test"}}}
	got := Classify(payload("run_checks", long, "Checks: 1/1 passed\n## [PASS] "+name+" (32ms)"), 10, nil)[0]
	if labels := p.TrimmedStrings(got["passedLabels"]); got["terminal"] != true || len(labels) != 1 || labels[0] != verification.NormalizeRunChecksLabel(name) {
		t.Errorf("long label no longer matches the delivery ledger: %v", got)
	}
	args := Object{"commands": []Object{{"name": "typecheck", "command": "npm run typecheck"}, {"name": "unit", "command": "npm test"}}}
	prior := line(1, "npm test", "", true)
	for _, tc := range []struct {
		body string
		pass bool
	}{
		{"Checks: 1/1 passed\n## [PASS] typecheck", false},
		{"Checks: 3/3 passed", false},
		{"Checks: 2/2 passed\n## [PASS] a\n## [PASS] b", false},
		{"Checks: 2/2 passed\n## [PASS] typecheck\n## [FAIL] unit", false},
		{"Checks: 2/2 passed\n## [FAIL] unit", false},
		{"Checks: 2/2 passed\n## [PASS] typecheck", false},
		{"Checks: 2/2 passed", true},
		{"Checks: 2/2 passed\n- [PASS 3ms] typecheck (`npm run typecheck`): OK\n## [PASS] unit\n$ npm test", true},
		{"Checks: 2/2 passed\n## [PASS]\n$ npm run typecheck\n## [PASS] unit\n$ npm test", true},
		{"Checks: 2/2 passed\n## [PASS] typecheck\n## [PASS] unit\n## [FAIL] stdout", true},
	} {
		d := payload("run_checks", args, tc.body)
		d["stepIdx"] = 2
		ev := Classify(d, 20, nil)[0]
		if ev["terminal"] != tc.pass || ev["failed"] != false {
			t.Errorf("%q: terminal=%v failed=%v", tc.body, ev["terminal"], ev["failed"])
			continue
		}
		if tc.pass {
			checkOutstanding(t, 0, prior, ev)
		} else {
			checkOutstanding(t, 1, prior, ev)
		}
	}
}
