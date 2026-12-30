package command

import (
	"reflect"
	"strings"
	"testing"
)

func TestCommandKinds(t *testing.T) {
	for _, s := range []string{"git status", "rg 'npm test' src", "Get-Content a | Where-Object { $_.Name -match 'a' } | Select-Object Name", `Push-Location "a b"; git status; Pop-Location`, "git remote -v", "npm --version", "pytest -V", "pytest --version"} {
		if !ReadOnly(s) || Verify(s) {
			t.Error(s)
		}
	}
	for _, s := range []string{"node --test", "npm.cmd t", "go test ./...", "cmd /c \"npm test\"", "npm run typecheck", "powershell -Command 'go vet ./...'", "python3 -B -m pytest -q", "python test_this.py", "./run_tests.sh", "echo (npm test)",
		"pytest -v", "pytest -V && pytest -v", "pytest -v --collect-only . && pytest -q", "pytest -q && pytest --collect-only .",
		"pytest -v && git --version", `pytest -v -k "test_value or --collect-only or ignored"`,
		"pytest -v -Vq", "pytest -vq", "pytest -v --setup-show", "python -u -m pytest -v"} {
		if !Verify(s) || ReadOnly(s) {
			t.Error(s)
		}
	}
	for _, s := range []string{"python -m pytest -V", "pytest -q --version", "pytest -h", "pytest --help", "pytest --collect-only",
		"pytest -v --collect-only .", "pytest test_value.py --collect-only", "pytest -v --collect-only 2>&1",
		"pytest -v --collect-only && git status", `cmd /c "python -m pytest -V"`, "uv run python -m pytest --version",
		"pytest --co .", `pytest -v "--collect-only" .`, "PYTEST_ADDOPTS=-q pytest --version",
		"pytest -v --collectonly", "pytest -v --markers", "pytest --fixtures", "pytest -v --setup-plan",
		"pytest -v --funcargs", "pytest -v --fixtures-per-test", "pytest --setup-only", "pytest --setuponly",
		"pytest --setupplan", "pytest -VV", "python -u -m pytest -V"} {
		if Verify(s) {
			t.Errorf("information-only command counted as tests: %s", s)
		}
	}
	for _, s := range []string{"echo hi > a", "git add x", "rg foo | Where-Object { Remove-Item x }", "Get-Content x | ForEach-Object { npm test }", "Pop-Location"} {
		if ReadOnly(s) {
			t.Error("not readonly", s)
		}
	}
}

func TestUnguardedPrintExplainsTheActualProblem(t *testing.T) {
	for _, s := range []string{"echo hi && cd pkg-b && npm test", "Write-Host hi && go test ./..."} {
		out := Strict(s, true, true)
		if out.OK || out.Code != "unsupported_syntax" || out.Error != "命令后存在无守卫的打印语句，可能掩盖失败退出码" {
			t.Errorf("%s: %+v", s, out)
		}
	}
}
func TestAggregationPreservesWorkingDir(t *testing.T) {
	c := Chain("Push-Location src; npm test; $a=$LASTEXITCODE; go test ./...; $b=$LASTEXITCODE; Pop-Location; if ($a -ne 0 -or $b -ne 0) { exit 1 }", true)
	if !reflect.DeepEqual(c.Parts, []string{"Push-Location src", "npm test", "go test ./...", "Pop-Location"}) {
		t.Error(c)
	}
	for _, tc := range []struct{ s, detail string }{
		{"npm test; Write-Output 'done'", "分号"},
		{"npm test; Write-Host 'done'", badSequence},
		{"npm test; $code=$LASTEXITCODE; Pop-Location; exit $other", "捕获的退出码"},
		{"npm test; if ($LASTEXITCODE -eq 0) { npm run build }; ls", "尾随语句"},
		{"npm test; $c=$LASTEXITCODE; npm run build; $c=$LASTEXITCODE; exit $c", "重复覆盖"},
		{"npm test | head", "管道"},
	} {
		if c := Chain(tc.s, true); c.OK || !strings.Contains(c.Error, tc.detail) {
			t.Error(tc, c)
		}
	}
}

func TestPowerShellChecks(t *testing.T) {
	for _, s := range []string{
		"npm test && npm run lint",
		"cd a; npm test; if ($LASTEXITCODE -eq 0) { npm run build }",
		"npm test; if (-not $?) { exit 1 }; npm run build",
		"Push-Location a; npm test; $c=$LASTEXITCODE; Pop-Location; exit $c",
		"Push-Location a; try { npm test; exit $LASTEXITCODE } finally { Pop-Location }",
		"npm test; $rc1=$LASTEXITCODE; npm run build; $rc2=$LASTEXITCODE; Write-Output 'rc'; if ($rc1 -ne 0 -or $rc2 -ne 0) { exit 1 }",
		"Get-ChildItem Env: | Where-Object { $_.Name -match 'NODE' } | Remove-Item; npm test",
	} {
		c := Chain(s, true)
		if !c.OK || FakeGreen(s) {
			t.Error(s, c, Mask(s))
		}
	}
	expected := []string{"cd a", "npm test", "npm run build"}
	if c := Chain("cd a; npm test; if ($LASTEXITCODE -eq 0) { npm run build }", true); !reflect.DeepEqual(c.Parts, expected) {
		t.Error(c)
	}
	for _, s := range []string{
		"npm test; npm run build", "npm test; $ec=$LASTEXITCODE; exit $other", "npm test; $rc1=$LASTEXITCODE; npm test; $rc2=$LASTEXITCODE; if ($rc1 -ne 0) { exit 1 }",
		"npm test | Select-Object Foo", "npm test; try { npm test } finally { Pop-Location }", "exit 0; npm test", "npm test; if ($LASTEXITCODE -eq 0) { npm run build; ls }",
	} {
		if !FakeGreen(s) || Chain(s, true).OK {
			t.Error(s, Mask(s))
		}
	}
	for _, s := range []string{"npm test || true", "echo (npm test)", "npm test; Write-Output 'done'", "npm test --passWithNoTests", "try { npm test } catch { }", "npm test; if ($LASTEXITCODE -ne 0) { exit 0 }"} {
		if !Mask(s).Hard {
			t.Error(s, Mask(s))
		}
	}
}
func TestSubset(t *testing.T) {
	for _, s := range []string{"pytest -k login", "go test ./pkg", "npm test -- auth", "node --test auth.test.mjs", "cargo test foo", "python -m unittest test.abc",
		"pytest -v -m smoke", "python -m pytest -m=smoke", "pytest -v -msmoke", "pytest -v -ksmoke",
		"pytest -v tests/unit", "pytest -v tests", "pytest -v tests/unit/test_smoke.py", "pytest -v --lf", "pytest --last-failed",
		"pytest --ignore=test_value.py", "pytest --ignore-glob=*value.py", "pytest --deselect=test_value.py::test_value"} {
		if !Filtered(s) {
			t.Error(s)
		}
	}
	for _, s := range []string{"pytest", "go test ./...", "cargo test --workspace", "python -m unittest discover", "npm test", "npm test && pytest -k one",
		"pytest -v .", "pytest -v ./", "python -m pytest -v", "python -u -m pytest -v", "pytest -v --setup-show", "pytest --ff",
		"pytest -v --tb=short", "pytest --tb short --color no -r A", "pytest --durations 1 --maxfail 1 --capture no", "pytest -p no:cacheprovider",
		"pytest --lfnf none", "pytest --show-capture no --junitxml report.xml"} {
		if Filtered(s) {
			t.Error(s)
		}
	}
}

func TestShortCircuitPrint(t *testing.T) {
	for _, s := range []string{"npm test && echo ok && npm run build", "npm test && echo ok"} {
		if m := Mask(s); m.Reason != "" || !Chain(s, true).OK {
			t.Error(s, m)
		}
	}
	for _, s := range []string{"npm test; echo ok", "npm test && echo ok; npm run build", "npm test; foo && echo ok", "npm test && echo ok || true"} {
		if !Mask(s).Hard {
			t.Error(s)
		}
	}
}
