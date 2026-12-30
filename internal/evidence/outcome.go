// Package evidence turns host results into compact, replayable receipts.
// "No reported error" and "verified success" are deliberately separate.
package evidence

import (
	"encoding/json"
	"slices"
	"strconv"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/command"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
	"github.com/zou172866/Antigravity-agy-cmd/internal/transcript"
	"github.com/zou172866/Antigravity-agy-cmd/internal/verification"
)

type Object = p.Object

const (
	benign          = `(?i)^\s*(?:rg|ripgrep|grep|egrep|fgrep|findstr|select-string|sls|git\s+diff\b[^\n]*--quiet|git\s+grep\b|diff\b|fc\b|test\b|\[)\b`
	chain           = `(?:&&|\|\||[;|\x60])`
	compile         = `(?im)(?:\berror\s+TS\d{3,5}\s*:|^error\[E\d{4}\]:|\b(?:SyntaxError|ParseError|CompilationError|CompileError|IndentationError)\s*:|\b(?:Build failed with \d+ error|Failed to compile|Cannot find name\b|tsc\s+failed)\b|^\S+\.go:\d+:\d+:\s+(?:undefined:|cannot use|syntax error|imported and not used))`
	runtimeFail     = `(?im)(?:\b(?:AssertionError|AssertionFailed|Assertion failed)\b|FAIL:\s*Verification failed|\bnot ok\s+\d+\b|^\s*✖\s+|^\s*FAILED\s+\S+::|^\s*---\s*FAIL:\s+Test|\btest result:\s+FAILED\.)`
	missingTarget   = `(?im)(?:^Could not find\s+['"][^'"\r\n]+['"]\s*$|npm\s+(?:ERR!|error)\s+code\s+ENOENT\b[\s\S]{0,240}package\.json|ENOENT:\s*no such file or directory,\s*open\s+['"][^'"]*package\.json['"]|No\s+package\.json\s+found\b|^ERROR:\s*file or directory not found:\s+\S+|error:\s*could not find\s+[\x60']Cargo\.toml[\x60']|go:\s*go\.mod\s+file\s+not\s+found\s+in\s+current\s+directory)`
	summaryFail     = `(?im)(?:^[ℹ#]\s*fail\s+[1-9]\d*\b|^\s*✖\s+failing\s+tests:|^\s*FAILED\s+\S+::|^\s*---\s*FAIL:\s+Test|\b[1-9]\d*\s+failed\b)`
	staticCheck     = `(?i)^(?:(?:npx|pnpx|bunx)(?:\.cmd|\.exe)?\s+)?(?:tsc(?:\.cmd|\.exe)?(?:\s|$)|(?:npm|pnpm|yarn|bun)(?:\.cmd|\.exe)?\s+(?:run\s+)?typecheck(?:\s|$)|cargo(?:\.exe)?\s+check(?:\s|$)|go(?:\.exe)?\s+vet(?:\s|$))`
	planBlock       = `(?i)(?:plan\s*mode|only\s+read[- ]?only\s+tools|read[- ]?only\s+mode|cannot\s+write\s+in\s+plan|writes?\s+(?:are|is)\s+(?:disabled|blocked|not\s+allowed|forbidden)|tool\s+not\s+allowed\s+in\s+plan|计划模式|只读模式)`
	artifactRefusal = `(?i)(?:read[- ]?only|not\s+allowed|refused|blocked|denied|forbidden|不可写|只读)`
	realError       = `(?i)(?:command not found|not recognized|No such file|SyntaxError|TypeError|fatal:|error:\s|Traceback \(most recent call last\))`
	background      = `(?i)^(?:Tool is running as a background task|Command is still running in background)`
	toolDenied      = `(?i)^(?:Encountered error in (?:tool|step) execution:\s*)?(?:tool call denied by pre-tool hook:|permission check failed for\b)`
	errorIndicator  = `(?i)Error|Exception|FAIL|exit(?:ed)?(?:\s+with)?\s*(?:status|code)|Traceback`
	commandExit     = `(?i)^Command exited with code[ \t]+(\d+)\.?[ \t]*(?:\r?\n|$)`
)

func raw(v any) string { s, _ := v.(string); return s }
func num(s string) int { n, _ := strconv.Atoi(s); return n }
func nonempty(d Object, key, s string) {
	if s != "" {
		d[key] = s
	}
}
func flag(d Object, key string, yes bool) {
	if yes {
		d[key] = true
	}
}
func hasError(d Object) bool { return d["isError"] == true || d["is_error"] == true }

type result struct {
	body, err                  string
	explicit, pending, running bool
}

func responseText(v any) string {
	if p.Str(v) != "" {
		return raw(v)
	}
	d := p.Obj(v)
	if p.Str(d["text"]) != "" {
		return raw(d["text"])
	}
	var lines []string
	for _, item := range p.Objects(d["content"]) {
		if s := raw(item["text"]); s != "" {
			lines = append(lines, s)
		}
	}
	return strings.Join(lines, "\n")
}

func readResult(payload, step Object, canResolve bool) result {
	err := p.Str(payload["error"])
	r := result{err: err, explicit: err != "" || hasError(payload)}
	call := p.Obj(payload["toolCall"])
	for i, c := range []any{payload["toolResponse"], payload["tool_response"], payload["response"], payload["result"], payload["output"], call["result"], call["output"]} {
		if c == nil {
			continue
		}
		if i != 4 && i != 6 {
			d := p.Obj(c)
			r.err = p.First(r.err, d["error"])
			r.explicit = r.explicit || hasError(d) || p.Str(d["error"]) != ""
		}
		if r.body == "" {
			r.body = responseText(c)
		}
	}
	if step != nil {
		body := transcript.Headers(raw(step["content"]))
		r.running = step["status"] == "RUNNING" || textutil.Match(background, body)
		if !r.running && r.body == "" {
			r.body = body
			r.err = p.First(r.err, step["error"])
			r.explicit = r.explicit || step["status"] == "ERROR" || r.err != ""
			return r
		}
	}
	r.pending = canResolve && r.body == ""
	r.body = transcript.Headers(r.body)
	return r
}

func (r result) signature() string {
	text := p.First(r.err, r.body)
	first := ""
	for line := range strings.SplitSeq(text, "\n") {
		line = strings.TrimSpace(line)
		if first == "" {
			first = line
		}
		if textutil.Match(errorIndicator, line) {
			first = line
			break
		}
	}
	return textutil.Snippet(first, 64)
}
func (r result) phase(cmd string) string {
	all := r.err + "\n" + r.body
	switch {
	case textutil.Match(compile, all):
		return "compile"
	case textutil.Match(runtimeFail, all):
		return "runtime"
	case textutil.Match(staticCheck, command.Clean(cmd)):
		return "compile"
	default:
		return ""
	}
}
func benignSearch(cmd string) bool {
	s := command.Clean(cmd)
	return s != "" && (!textutil.Match(chain, s) && textutil.Match(benign, s) || command.TrailingSearch(cmd))
}
func (r result) searchMiss() bool {
	text := r.err + "\n" + r.body
	return !textutil.Match(realError, text) && !textutil.Match(`(?i)\berror\s+TS\d{3,5}\s*:`, text) && textutil.Match(`(?i)exit(?:ed)?(?:\s+with)?\s*(?:status|code)\s*:?\s*1\b`, text)
}

func uncolored(output string) string {
	if !strings.ContainsRune(output, '\x1b') {
		return output
	}
	return textutil.RE(`\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))`).ReplaceAllString(output, "")
}

func summaryText(s string) string {
	s = strings.TrimSpace(strings.ReplaceAll(s, "\r\n", "\n"))
	for _, footer := range []string{`(?i)^[ \t]*</SYSTEM_MESSAGE>$`, `(?i)^[ \t]*Log:[ \t]+file:///.+$`} {
		if i := strings.LastIndexByte(s, '\n'); i >= 0 && textutil.Match(footer, s[i+1:]) {
			s = strings.TrimSpace(s[:i])
		}
	}
	return s
}

// Match option names, keeping ordinary -count and -cover runs on the fast path.
const goModeFlag = `-(?:c|(?:test\.)?list)\b`

// Go accepts both -flag and --flag, and the last value takes effect.
// After -args only flags for the test binary are meaningful.
func goCompileOrList(part string) bool {
	if strings.HasSuffix(part, "…") || !textutil.Match(goModeFlag, part) {
		return false
	}
	args := command.RunnerWords(command.RunnerBase(command.Clean(part)))
	compileOnly, list, binary := false, false, false
	for i := 2; i < len(args) && args[i] != "--"; i++ {
		name, value, set := strings.Cut(args[i], "=")
		if strings.HasPrefix(name, "--") {
			name = name[1:]
		}
		switch {
		case name == "-args":
			binary = true
		case !binary && name == "-c":
			compileOnly, _ = strconv.ParseBool(value)
			compileOnly = !set || compileOnly
		case name == "-test.list" || !binary && name == "-list":
			if !set && i+1 < len(args) {
				i++
				value = args[i]
			}
			list = strings.Trim(value, "'\"") != ""
		}
	}
	return compileOnly || list
}

func noTestsRun(cmd, family, s string) bool {
	switch family {
	case "go:test":
		return goCompileOrList(cmd) || emptyGoTest(s)
	case "node:test":
		// A successful run also reports "skipped 0". Avoid scanning its full log with the summary pattern.
		return strings.Contains(s, " pass 0") && textutil.Match(`(?:^|\n)[ℹ#] tests \d+\n[ℹ#] suites \d+\n[ℹ#] pass 0\n[ℹ#] fail 0\n[ℹ#] cancelled 0\n[ℹ#] skipped \d+\n[ℹ#] todo \d+\n[ℹ#] duration_ms [\d.]+$`, s)
	case "python:unittest":
		m := textutil.RE(`(?:^|\n)Ran (\d+) tests? in [\d.]+s\n\s*OK(?: \(skipped=(\d+)\))?$`).FindStringSubmatch(s)
		return m != nil && num(m[1]) == num(m[2])
	case "python:pytest":
		return emptyPytest(s)
	}
	return false
}

// Go reports one result per package. A package without tests must not
// disqualify a sibling that ran successfully, including a cached result.
func emptyGoTest(s string) bool {
	empty, warning := false, false
	for line := range strings.SplitSeq(s, "\n") {
		if strings.HasPrefix(line, "{") {
			var event struct{ Action, Output, Test string }
			if json.Unmarshal([]byte(line), &event) != nil {
				continue
			}
			if event.Test != "" && event.Action == "pass" {
				return false
			}
			if event.Action != "output" || event.Test != "" {
				continue
			}
			line = strings.TrimRight(event.Output, "\r\n")
		}
		switch {
		case strings.HasPrefix(line, "--- PASS: "):
			return false
		case line == "testing: warning: no tests to run":
			// Local directory mode omits the suffix on the following ok line.
			warning = true
		case strings.HasPrefix(line, "ok  \t"):
			if !warning && !strings.HasSuffix(line, " [no tests to run]") {
				return false
			}
			empty, warning = true, false
		case strings.HasPrefix(line, "?   \t") && strings.HasSuffix(line, "\t[no test files]"):
			empty = true
		}
	}
	return empty
}

// Collection or setup can be enabled through project settings, leaving no
// visible flag in the command. Only the final pytest report is conclusive.
func emptyPytest(s string) bool {
	const stats = `(?:no tests ran|(?:\d+/)?\d+ tests? collected(?: \(\d+ deselected\))?|\d+ (?:skipped|deselected|warnings?)(?:, \d+ (?:deselected|warnings?))*)`
	if textutil.Match(`(?:^|\n)[= ]*`+stats+` in [\d.]+s[= ]*$`, s) {
		return true
	}
	// With two quiet flags pytest omits the summary. Require an entire
	// inventory or fixture trace without a single test outcome marker.
	if !strings.Contains(s, ".py:") {
		return false
	}
	if list, tail, ok := strings.Cut(s, "\n==="); ok && strings.HasPrefix(strings.TrimLeft(tail, "= "), "warnings summary ") {
		if _, docs, ok := strings.Cut(tail, "\n-- Docs: "); ok && !strings.Contains(docs, "\n") {
			s = strings.TrimSpace(list)
		}
	}
	if strings.HasPrefix(s, "SETUP ") && strings.Contains(s, "(fixtures used: ") {
		return textutil.Match(`^(?: *(?:(?:SETUP|TEARDOWN) [^\n]+|[^\n]+\.py::\S+(?: \(fixtures used: [^)]+\))?)(?:\n|$))+$`, s)
	}
	return textutil.Match(`^(?:[^\n]+\.py: [1-9]\d*(?:\n|$))+$`, s)
}

// Legacy Windows PowerShell may promote native stderr progress to exit 1.
// Require the platform marker and a complete, internally consistent summary.
func nativeProgress(output, err string) bool {
	if !strings.Contains(strings.ToLower(output), "nativecommanderror") {
		return false
	}
	s := uncolored(output)
	if !textutil.Match(`(?im)^[ \t]*\+[ \t]+FullyQualifiedErrorId[ \t]*:[ \t]*NativeCommandError[ \t]*\r?$`, s) {
		return false
	}
	if err != "" && !textutil.Match(`(?i)^(?:(?:command|process)\s+)?exit(?:ed)?(?:\s+with)?(?:\s+(?:code|status))?\s*:?\s*1\.?$`, strings.TrimSpace(err)) {
		return false
	}
	const failures = `(?im)^[ \t]*(?:FAILED\b|(?:ERROR|FAIL):[ \t]+|(?:[ℹ#][ \t]+)?(?:fail|cancelled)[ \t]+[1-9]\d*\b|✖[ \t]+|not ok[ \t]+\d+\b|Bail out!|Segmentation fault\b|Fatal Python error:|npm (?:ERR!|error)\s|(?:(?:Command|Process) )?exit(?:ed)?(?: with)? (?:code|status)[ \t]*:?[ \t]*[1-9]\d*\b)`
	if textutil.Match(realError, s) || textutil.Match(failures, s) {
		return false
	}
	s = summaryText(s)
	if textutil.Match(`(?:^|\n)Ran [1-9]\d* tests? in \d+(?:\.\d+)?s\n(?:[ \t]*\n)*OK(?: \((?:skipped|expected failures)=\d+(?:, (?:skipped|expected failures)=\d+)*\))?$`, s) {
		return true
	}
	lines := strings.Split(s, "\n")
	for i := len(lines) - 2; i >= 0; i-- {
		m := textutil.RE(`^([ℹ#]?[ \t]*)pass [1-9]\d*$`).FindStringSubmatch(lines[i])
		if m == nil {
			continue
		}
		if lines[i+1] != m[1]+"fail 0" {
			return false
		}
		for _, tail := range lines[i+2:] {
			if !strings.HasPrefix(tail, m[1]) || !textutil.Match(`^(?:cancelled 0|(?:skipped|todo) \d+|duration_ms \d+(?:\.\d+)?)$`, tail[len(m[1]):]) {
				return false
			}
		}
		return true
	}
	return false
}

type commandResult struct {
	qualified, empty                                     bool
	running, denied, terminal, failed, isVerify, missing bool
	passed, failures                                     []string
	emptyFamilies                                        Object
	emptyChecks                                          int // One bit per requested row (run_checks accepts up to 12).
	phase, signature                                     string
}

// A successful static check can share an exit code with an empty suite.
// Exclude only the affected test family, scoped to this batch row.
func (v *commandResult) excludeFamily(family string, rows int) {
	if v.emptyFamilies == nil {
		v.emptyFamilies = Object{}
	}
	v.emptyFamilies[family] = p.Int(v.emptyFamilies[family]) | rows
}

// Successful processes may only compile or enumerate tests. Trust a
// host that omits stdout unless the command itself precludes execution.
func (v *commandResult) emptyRun(cmd, output string, index int) bool {
	if !textutil.Match(goModeFlag, cmd) &&
		!strings.Contains(output, "skipped") && !strings.Contains(output, "Ran 0 tests") &&
		!strings.Contains(output, " collected") && !strings.Contains(output, "no test") && !strings.Contains(output, ".py:") {
		return false
	}
	s := summaryText(uncolored(output))
	parts := []string{cmd}
	if strings.Contains(cmd, "&&") && !strings.HasSuffix(cmd, "…") {
		parts = command.Segments(cmd)
	}
	ran := map[string]bool{}
	anyRun := false
	for _, part := range parts {
		if len(parts) > 1 && !command.Verify(part) {
			continue
		}
		family := verification.ResolveVerifyFamily(part, "")
		pass := !noTestsRun(part, family, s)
		ran[family] = ran[family] || pass
		anyRun = anyRun || pass
	}
	if !anyRun {
		return len(ran) > 0
	}
	for family, pass := range ran {
		if !pass {
			v.excludeFamily(family, 1<<index)
		}
	}
	return false
}

func (r result) command(tool, cmd string, search, verify bool, meta []Object) commandResult {
	v := commandResult{isVerify: verify}
	switch {
	case !r.explicit && textutil.Match(background, r.body):
		v.running = true
		return v
	case textutil.Match(toolDenied, r.err):
		v.denied = true
		return v
	case tool == "run_checks":
		r.checks(&v, meta)
		v.excludeEmpty(meta)
	default:
		exit := textutil.RE(commandExit).FindStringSubmatch(r.body)
		switch {
		case exit != nil:
			code := num(exit[1])
			v.terminal = !r.explicit || code != 0
			v.failed = code != 0 || r.explicit
			if code <= 1 && search && r.searchMiss() {
				v.failed = false
			}
			if code == 1 && verify && nativeProgress(r.body[len(exit[0]):], r.err) {
				v.failed = false
			}
			if verify && !v.failed && v.emptyRun(cmd, r.body[len(exit[0]):], 0) {
				v.empty, v.terminal = true, false
			}
		case r.explicit:
			v.failed = !search || !r.searchMiss()
		case textutil.Match(`(?i)Command exited with code 0\b`, r.body):
			// A quoted line in a log is not a terminal receipt.
		case textutil.Match(`(?i)(?:Command exited with code|exit(?:ed)?(?:\s+with)?\s*(?:status|code))\s*:?\s*[1-9]\d*`, r.body):
			v.failed = !search || !r.searchMiss()
		default:
			v.failed = textutil.Match(`(?i)## \[(?:FAIL|ERROR|TIMEOUT)|Verify \[(?:FAIL|TIMEOUT)`, r.body)
		}
	}
	if v.failed {
		v.phase = r.phase(cmd)
		v.signature = r.signature()
		if !search && v.phase == "" {
			text := r.err + "\n" + r.body
			v.missing = !textutil.Match(summaryFail, text) && textutil.Match(missingTarget, text)
		}
	}
	return v
}

func (v *commandResult) emptyRow(item Object, i int, output string) bool {
	if p.Int(item["v"]) != 1 || item["noTestMode"] != true && !v.emptyRun(p.Str(item["c"]), output, i) {
		return false
	}
	v.emptyChecks |= 1 << i
	return true
}

// The host preserves request order. Its compact format mixes bullet passes
// with heading failures, and a short output budget can omit a heading's name.
func (v *commandResult) checkLabels(body string, meta []Object, passed, failed int) bool {
	const status = `(?im)^(?:##[ \t]+|-[ \t]*)\[(PASS|FAIL|ERROR|TIMEOUT|SKIPPED)[^\]\r\n]*\](?:[ \t]+([^\r\n]+))?\r?$`
	rows := textutil.RE(status).FindAllStringSubmatchIndex(body, -1)
	if len(rows) == 0 {
		// Summary-only hosts still supply the original commands.
		if v.terminal && !v.failed {
			for i, item := range meta {
				v.emptyRow(item, i, "")
			}
		}
		return true
	}
	if len(rows) > len(meta) {
		// agy-dart separates command blocks with a blank line. Older
		// transcripts can put the result lines directly after each other.
		if blocks := textutil.RE(`(?:\r?\n){2}`+status).FindAllStringSubmatchIndex(body, -1); len(blocks) >= len(meta) {
			rows = blocks
		}
	}
	// Validate headings before splitting stdout. Tests can print lines
	// that resemble a host heading, followed by their real final result.
	type check struct {
		label          string
		header, output int
		pass           bool
	}
	checks := make([]check, 0, min(len(rows), len(meta)))
	seen := map[string]bool{}
	for _, row := range rows {
		i, start := len(checks), row[1]
		var rawName string
		if row[4] >= 0 {
			label, inline, _ := strings.Cut(body[row[4]:row[5]], " (\x60")
			rawName = label
			// Compact mode puts the first output line after the command.
			if _, first, ok := strings.Cut(inline, "\x60): "); ok {
				start = row[5] - len(first)
			}
		}
		name := verification.NormalizeRunChecksLabel(rawName)
		var want string
		if i < len(meta) {
			want = verification.NormalizeRunChecksLabel(p.Str(meta[i]["l"]))
		}
		// A default check-N belongs only to its own row. An explicitly
		// named sibling can have the same label.
		isDefault := i < len(meta) && name == "check-"+strconv.Itoa(i+1) && p.Str(meta[i]["l"]) == textutil.Snippet(p.Str(meta[i]["c"]), 64)
		if i == len(meta) || name != "" && name != want && !isDefault {
			// Extra stdout cannot replace or contradict an accepted row.
			if len(rows) > len(meta) && name != "" && !seen[name] {
				continue
			}
			return false
		}
		seen[name], seen[want] = true, true
		checks = append(checks, check{want, row[0], start, strings.EqualFold(body[row[2]:row[3]], "PASS")})
	}
	for i, c := range checks {
		if !c.pass {
			v.failures = append(v.failures, c.label)
			continue
		}
		end := len(body)
		if i+1 < len(checks) {
			end = checks[i+1].header
		}
		output := strings.TrimSpace(body[c.output:end])
		if strings.HasPrefix(output, "$ ") { // full mode echoes the command
			_, output, _ = strings.Cut(output, "\n")
		}
		if !v.emptyRow(meta[i], i, output) {
			v.passed = append(v.passed, c.label)
		}
	}
	// The host also counts an empty run as a successful process.
	return len(checks) == len(meta) && (passed < 0 || failed == len(v.failures) && passed == len(checks)-failed)
}

func (r result) checks(v *commandResult, meta []Object) {
	m := textutil.RE(`(?m)^Checks:\s*(\d+)/(\d+)\s+passed(?:,\s*(\d+)\s+failed)?`).FindStringSubmatch(r.body)
	passed, failed, total := -1, -1, -1
	if m == nil {
		v.failed = r.explicit || textutil.Match(`(?i)## \[(?:FAIL|ERROR|TIMEOUT)`, r.body)
	} else {
		total = num(m[2])
		passed = num(m[1])
		failed = max(0, total-passed)
		if m[3] != "" {
			failed = num(m[3])
		}
		v.failed = failed > 0 || total == 0
		v.terminal = strings.HasPrefix(r.body, "Checks:") && total > 0 && (failed > 0 || passed == total && !r.explicit)
	}
	if r.explicit || len(meta) == 0 {
		return
	}
	// A partial or contradictory receipt cannot prove any requested pass.
	matched := v.checkLabels(r.body, meta, passed, failed) && (total < 0 || total == len(meta))
	if !matched {
		v.terminal = v.terminal && v.failed
		v.passed = nil
		if !v.failed || failed != len(v.failures) {
			v.failures = nil
		}
	}
	if !v.failed || len(v.failures) == 0 {
		return
	}
	allReadOnly, verify := true, false
	for _, item := range meta {
		if slices.Contains(v.failures, verification.NormalizeRunChecksLabel(p.Str(item["l"]))) {
			allReadOnly = allReadOnly && p.Int(item["ro"]) == 1
			verify = verify || p.Int(item["v"]) == 1
		}
	}
	if allReadOnly {
		// Only a complete batch can prove every failed row was read-only.
		v.failed = !matched
	} else {
		v.isVerify, v.qualified = verify, true
	}
}

// A successful process with no tests does not cover a failed suite.
// Keep unrelated checks in the same batch usable.
func (v *commandResult) excludeEmpty(meta []Object) {
	if v.emptyChecks == 0 || v.failed {
		return
	}
	for i, item := range meta {
		if p.Int(item["v"]) == 1 && v.emptyChecks&(1<<i) == 0 {
			return
		}
	}
	v.empty, v.terminal = true, false
}

func (v commandResult) write(d Object) {
	d["terminal"], d["failed"], d["isVerify"], d["errSig"] = v.terminal, v.failed, v.isVerify, v.signature
	nonempty(d, "failurePhase", v.phase)
	flag(d, "noTestsRun", v.empty)
	if len(v.emptyFamilies) != 0 {
		d["emptyFamilies"] = v.emptyFamilies
	}
	if v.emptyChecks != 0 {
		d["emptyChecks"] = v.emptyChecks
	}
	flag(d, "missingTargetError", v.missing)
	if len(v.passed) > 0 {
		d["passedLabels"] = v.passed
	}
	if len(v.failures) > 0 {
		d["failedLabels"] = v.failures
	}
}
