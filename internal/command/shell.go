package command

import (
	"cmp"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

// The command vocabulary follows the existing public languages and runners.
// Only the static vocabulary is shared, parsing and failure propagation use
// one token stream for quoting, pipeline boundaries and nested blocks.
const (
	readHead     = `(?i)^\s*(?:git(?:\.exe)?\s+(?:-C\s+(?:"[^"]+"|'[^']+'|\S+)\s+)?(?:(?:status|diff|log|show|branch|rev-parse|ls-files|grep)\b|remote(?:\s+-v)?$|tag\s+(?:-l|--list|--points-at)\b|config\s+(?:--get|--list|-l)\b)|ls\b|dir\b|pwd\b|echo\b|rg\b|ripgrep\b|grep\b|egrep\b|fgrep\b|findstr\b|select-string\b|sls\b|which\b|where(?:\.exe)?\b|command\s+-v\b|Get-ChildItem\b|gci\b|Get-Location\b|gl\b|Test-Path\b|Get-Item\b|gi\b|Get-ItemProperty\b|gp\b|Get-Content\b|gc\b|Get-Date\b|Resolve-Path\b|Measure-Object\b|cat\b|head\b|tail\b|wc\b|stat\b|file\b|sort\b|uniq\b|pytest(?:\.exe|\.cmd)?\s+(?-i:-V|--version)(?:$|\s)|(?:node|python3?|py|npm|pnpm|yarn|bun|git|go|cargo|rustc|java|dotnet|gh|agy|uv|docker|vitest|jest|tsc|eslint|ruff|mypy)(?:\.exe|\.cmd)?\s+(?:-v|-V|--version)(?:$|\s))`
	readPipe     = `(?i)^\s*(?:Select-Object|select|Sort-Object|sort|Format-Table|ft|Format-List|fl|Format-Wide|Measure-Object|measure|Group-Object|group|Select-String|sls|Out-String|head|tail|wc|uniq|cut|tr|grep|egrep|fgrep|rg|ripgrep|findstr|cat|nl)(?:\.exe)?(?:$|\s)`
	readWhere    = `(?i)^\s*(?:Where-Object|where|\?)(?:\s|$)`
	readEach     = `(?i)^\s*(?:ForEach-Object|foreach|%)\s+(?:(?:-MemberName\s+)?[A-Za-z_][\w.]*|\{\s*\$_\.[A-Za-z_][\w.]*\s*\})\s*$`
	mutateHint   = `(?i)(?:\b(?:Remove-Item|Set-Content|Add-Content|Out-File|Copy-Item|Move-Item|New-Item|Rename-Item|Clear-Content|Clear-Item|Set-ItemProperty|Remove-ItemProperty|Invoke-Expression|iex|Invoke-WebRequest|Invoke-RestMethod|Start-Process|Stop-Process|rm|mv|cp|mkdir|rmdir|touch|chmod|chown|tee|curl|wget|patch)\b|\bsed\s+-i\b|\bperl\s+-[a-z]*p[a-z]*i\b|\bgit\s+(?:apply|checkout|restore|reset|cherry-pick|revert|commit|push|pull|merge|rebase|clean|add|stash|mv|rm)\b)`
	searchFilter = `(?i)^\s*(?:select-string|sls|rg|ripgrep|grep|egrep|fgrep|findstr)(?:\.exe)?(?:$|\s)`
	verifyScript = `(?i)(?:^|[;&|(\s])(?:(?:node|tsx|ts-node|deno|bun|python3?|py|bash|sh|pwsh|powershell)(?:\.exe|\.cmd)?\s+(?:[^\s;&|]+\s+){0,8}["']?(?:[^\s"'\x60;&|]*[/\\])?(?:run_?tests?|test_[A-Za-z0-9_.-]+|verify[-_][A-Za-z0-9_.-]+)\.(?:py|sh|ps1|mjs|cjs|js|ts)["']?|["']?(?:\.[\/]|[^\s"'\x60;&|]*[/\\])(?:run_?tests?|test_[A-Za-z0-9_.-]+|verify[-_][A-Za-z0-9_.-]+)\.(?:py|sh|ps1|mjs|cjs|js|ts)["']?)(?:$|[\s;&|)])`
	verifyToken  = `(?i)(?:^|[;&|(\s])(?:(?:npm|pnpm|yarn|bun)(?:\.cmd|\.exe)?(?:\s+(?:--prefix|--dir|--cwd|-C)(?:=|\s+)(?:"[^"]*"|'[^']*'|[^\s;&|]+)){0,4}(?:\s+(?:test|t|run\s+(?:(?:build|check|verify|lint|test|typecheck)(?:[:_-][A-Za-z0-9:_-]*)?)|(?:build|check|verify|lint|typecheck)(?:[:_-][A-Za-z0-9:_-]*)?))|(?:npx|pnpx|bunx)(?:\.cmd|\.exe)?\s+(?:--yes\s+|-y\s+)?(?:vitest|jest|playwright|cypress|mocha|ava|tsc|eslint|biome|typecheck|lint)|(?:vitest|jest|pytest|mocha|ava|playwright|cypress|rspec|phpunit|tsc|eslint|biome|ruff|flake8|mypy|ctest)(?:\.cmd|\.exe)?|(?:[^\s;&|]*[/\\])?(?:gradlew?(?:\.bat)?|mvnw?(?:\.cmd)?)|(?:cargo(?:\.exe)?\s+(?:test|check|build|clippy)|go(?:\.exe)?\s+(?:test|build|vet)|dotnet(?:\.exe)?\s+(?:test|build)|bazel(?:\.exe)?\s+(?:test|build)|make(?:\.exe)?\s+(?:test|check|build|lint|verify)|cmake(?:\.exe)?\s+--build|deno(?:\.exe)?\s+(?:test|check|lint)|swift(?:\.exe)?\s+(?:test|build)|mix\s+test|composer\s+test)|(?:node|tsx)(?:\.exe|\.cmd)?\s+(?:[^\s;&|]+\s+){0,8}--test|(?:python3?|py)(?:\.exe)?\s+(?:[^\s;&|]+\s+){0,8}-m\s+(?:unittest|pytest)|uv(?:\.exe)?\s+run\s+(?:pytest|ruff|mypy|python3?\s+-m\s+(?:pytest|unittest)))(?:$|[\s;&|)])`
	subshell     = `(?i)\b(?:cmd(?:\.exe)?\s+/[ck]|(?:powershell|pwsh)(?:\.exe)?\s+(?:-[A-Za-z]+\s+)*-(?:c|command)|(?:ba|z|da)?sh\s+-[a-z]*c)\s+("([^"]*)"|'([^']*)')`
	printHead    = `(?i)^(?:Write-Output|Write-Host|echo)\b`
)

func unquoteMask(s string) string {
	if !strings.ContainsAny(s, `"'`) {
		return s
	}
	b := []byte(s)
	var q byte
	for i := 0; i < len(b); i++ {
		c := b[i]
		if q == 0 {
			if c == '\'' || c == '"' {
				q = c
			}
			continue
		}
		if c == q {
			q = 0
			continue
		}
		b[i] = ' '
		if q == '"' && (c == '\\' || c == '\x60') && i+1 < len(b) {
			i++
			b[i] = ' '
		}
	}
	return string(b)
}
func UnwrapShell(s string) string {
	if !strings.ContainsAny(s, `"'`) {
		return s
	}
	return textutil.RE(subshell).ReplaceAllString(s, " $2$3 ")
}

type statement struct {
	raw, sep string
	start    int
}

func split(s string, pipe bool) ([]statement, bool) {
	masked := unquoteMask(s)
	var items []statement
	start := 0
	var nesting []byte
	for i := 0; i < len(s); i++ {
		ch := masked[i]
		switch ch {
		case '"', '\'':
			end := strings.IndexByte(masked[i+1:], ch)
			if end < 0 {
				return nil, false
			}
			i += end + 1
			continue
		case '(':
			nesting = append(nesting, ')')
			continue
		case '{':
			nesting = append(nesting, '}')
			continue
		case ')', '}':
			if len(nesting) == 0 || nesting[len(nesting)-1] != ch {
				return nil, false
			}
			nesting = nesting[:len(nesting)-1]
			continue
		}
		if len(nesting) > 0 {
			continue
		}
		sep := ""
		if pipe {
			if ch != '|' {
				continue
			}
			if i+1 < len(s) && s[i+1] == '|' {
				return nil, false
			}
			sep = "|"
		} else {
			switch ch {
			case ';':
				sep = ";"
			case '\r', '\n':
				sep = "\n"
			case '&':
				if i+1 < len(s) && s[i+1] == '&' {
					sep = "&&"
				}
			}
		}
		if sep == "" {
			continue
		}
		items = append(items, statement{strings.TrimSpace(s[start:i]), sep, start})
		if sep == "&&" || ch == '\r' && i+1 < len(s) && s[i+1] == '\n' {
			i++
		}
		start = i + 1
	}
	if len(nesting) != 0 {
		return nil, false
	}
	return append(items, statement{strings.TrimSpace(s[start:]), "", start}), true
}
func unsafeRedirect(u string) bool {
	if !strings.Contains(u, ">") {
		return false
	}
	masked := textutil.RE(`(?i)(?:^|[\s;])(?:2>&1|>&2|2>\s*(?:\$null|/dev/null|nul))(?:$|[\s;|&)])`).ReplaceAllString(u, " ")
	return strings.Contains(masked, ">")
}
func background(u string) bool {
	for i := 0; i < len(u); i++ {
		if u[i] != '&' {
			continue
		}
		if i+1 < len(u) && u[i+1] == '&' {
			i++
			continue
		}
		if i > 0 && u[i-1] == '>' || i+1 < len(u) && u[i+1] == '>' {
			continue
		}
		return true
	}
	return false
}
func safeWhere(s string) bool {
	if !textutil.Match(readWhere, s) {
		return false
	}
	u := unquoteMask(s)
	return !textutil.Match(mutateHint, u) && !unsafeRedirect(u) && !textutil.Match(`(?i)[;\x60|]|\$\(|(?:^|[^=!<>])=(?:[^=]|$)|\b(?:Invoke-|Start-|Stop-|Set-|Remove-|Add-|New-|Clear-|Write-)\w+`, u)
}
func trimErr(s string) string {
	return textutil.RE(`(?i)\s+(?:2>&1|2>\s*(?:\$null|/dev/null|nul))\s*$`).ReplaceAllString(s, "")
}

func ReadOnly(s string) bool {
	s = strings.TrimSpace(s)
	if s == "" {
		return false
	}
	// Most verification calls can reject read-only classification on their verb.
	if !textutil.Match(readHead, s) && !textutil.Match(cdHead, s) && !textutil.Match(`(?i)^(?:popd|pop-location)\b`, s) {
		return false
	}
	u := unquoteMask(s)
	if strings.Contains(u, "\x60") || strings.Contains(u, "$(") || strings.Contains(u, "||") || unsafeRedirect(u) || background(u) || textutil.Match(mutateHint, u) {
		return false
	}
	if strings.ContainsAny(u, "()") && verifiedToken(u) {
		return false
	}
	stmts, ok := split(s, false)
	if !ok {
		return false
	}
	found := false
	for _, it := range stmts {
		if it.raw == "" {
			if it.sep == "" || it.sep == "\n" {
				continue
			}
			return false
		}
		if textutil.Match(cdSegment, it.raw) || textutil.Match(popSegment, it.raw) {
			continue
		}
		stages, ok := split(it.raw, true)
		if !ok || !textutil.Match(readHead, trimErr(stages[0].raw)) {
			return false
		}
		for _, stage := range stages[1:] {
			p := trimErr(stage.raw)
			if !textutil.Match(readPipe, p) && !textutil.Match(readEach, p) && !safeWhere(p) {
				return false
			}
		}
		found = true
	}
	return found
}
func TrailingSearch(s string) bool {
	if !strings.Contains(s, "|") {
		return false
	}
	stmts, ok := split(s, false)
	if !ok {
		return false
	}
	for i := len(stmts) - 1; i >= 0; i-- {
		if stmts[i].raw == "" {
			continue
		}
		stages, ok := split(stmts[i].raw, true)
		return ok && len(stages) >= 2 && textutil.Match(searchFilter, trimErr(stages[len(stages)-1].raw))
	}
	return false
}
func verifiedToken(s string) bool {
	return textutil.Match(verifyScript, s) || textutil.Match(verifyToken, unquoteMask(s))
}

// Only the launcher is case-insensitive. pytest -v runs tests, -V prints a version.
const pytestRunner = `(?i:(?:(?:python3?|py)(?:\.exe)?\s+(?:-B\s+)?-m\s+pytest|uv\s+run\s+pytest|pytest(?:\.exe)?))`
const pytestFlags = `(?:\s+(?:-q|--quiet|-v|-vv|--verbose|--tb=(?:short|line|no)|-r[a-zA-Z]+))*`

func PytestSuite(s string) bool {
	return textutil.Match(`^`+pytestRunner+pytestFlags+`$`, s)
}

// RunnerBase strips the simple environment assignments and launchers understood
// by verification family matching. It does not expand shell expressions.
func RunnerBase(cmd string) string {
	cmd = textutil.RE(`^(?:(?:[A-Za-z_]\w*=\S+)\s+)+`).ReplaceAllString(cmd, "")
	return textutil.RE(`(?i)^(?:npx|pnpx|bunx|uv\s+run|pnpm\s+exec|yarn\s+exec)(?:\.cmd|\.exe)?\s+`).ReplaceAllString(cmd, "")
}

// RunnerWords keeps a quoted argument together for static test-runner checks.
func RunnerWords(cmd string) []string {
	var words []string
	for _, m := range textutil.RE(`"([^"]*)"|'([^']*)'|(\S+)`).FindAllStringSubmatch(cmd, -1) {
		// Empty quoted values occupy a position too, e.g. go test -list '' ./...
		words = append(words, strings.TrimSpace(cmp.Or(m[1], m[2], m[3])))
	}
	return words
}

// PytestMode distinguishes queries from test selection. Neither a selected
// run nor an unknown option extends the stricter PytestSuite allowlist.
type PytestMode struct {
	Info, Filtered bool
}

func ParsePytest(cmd string) (PytestMode, bool) {
	var mode PytestMode
	if !textutil.Match(`(?i)\bpytest\b`, cmd) {
		return mode, false
	}
	cmd = RunnerBase(trimErr(strings.TrimSpace(UnwrapShell(cmd))))
	// Consume the launcher's -m before interpreting pytest's marker selector.
	head := textutil.RE(`(?i)^(?:(?:python3?|py)(?:\.exe)?\s+(?:-[Bu]\s+)*-m\s+pytest|pytest(?:\.exe)?)(?:\s+|$)`).FindString(cmd)
	if head == "" || strings.ContainsAny(unquoteMask(cmd), "&|;\r\n") {
		return mode, false
	}
	args := RunnerWords(cmd[len(head):])
	for i := 0; i < len(args); i++ {
		arg := args[i]
		switch arg {
		case "-V", "-VV", "--version", "-h", "--help", "--collect-only", "--collectonly", "--co",
			"--markers", "--fixtures", "--funcargs", "--fixtures-per-test", "--setup-only", "--setuponly", "--setup-plan", "--setupplan":
			return PytestMode{Info: true}, true
		case "-r", "-p", "-c", "-o", "-n", "--config-file", "--rootdir", "--tb", "--color", "--durations",
			"--maxfail", "--capture", "--show-capture", "--junitxml", "--lfnf", "--last-failed-no-failures":
			i++ // A separate option value is not a positional test path.
			continue
		case ".", "./", `.\`:
			continue
		}
		name, _, _ := strings.Cut(arg, "=")
		switch name {
		case "--lf", "--last-failed", "--ignore", "--ignore-glob", "--deselect":
			mode.Filtered = true
		default:
			if !strings.HasPrefix(arg, "-") || strings.HasPrefix(arg, "-m") || strings.HasPrefix(arg, "-k") {
				mode.Filtered = true
			}
		}
	}
	return mode, true
}

func pytestInfoOnly(s string) bool {
	if !strings.Contains(s, "-") || !textutil.Match(`(?i)\bpytest\b`, s) {
		return false
	}
	// A query in one statement must not hide an actual test in another.
	stmts, ok := split(s, false)
	if !ok {
		return false
	}
	found := false
	for _, stmt := range stmts {
		if !verifiedToken(stmt.raw) {
			continue
		}
		if mode, ok := ParsePytest(stmt.raw); !ok || !mode.Info {
			return false
		}
		found = true
	}
	return found
}

func Verify(s string) bool {
	if s == "" || ReadOnly(s) {
		return false
	}
	s = UnwrapShell(s)
	return verifiedToken(s) && !pytestInfoOnly(s)
}

// TopLevel preserves top-level statements for callers that only need the
// lexical boundaries. It makes no claims about successful exit propagation.
func TopLevel(s string, pipe bool) ([]string, bool) {
	items, ok := split(s, pipe)
	if !ok {
		return nil, false
	}
	out := make([]string, 0, len(items))
	for _, item := range items {
		out = append(out, item.raw)
	}
	return out, true
}
