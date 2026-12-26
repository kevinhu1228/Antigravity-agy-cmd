// Package evidence turns host results into compact, replayable receipts.
// "No reported error" and "verified success" are deliberately separate.
package evidence

import (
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

// Legacy Windows PowerShell may promote native stderr progress to exit 1.
// Require the platform marker and a complete, internally consistent summary.
func nativeProgress(output, err string) bool {
	if !strings.Contains(strings.ToLower(output), "nativecommanderror") {
		return false
	}
	s := textutil.RE(`\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))`).ReplaceAllString(output, "")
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
	s = strings.TrimSpace(strings.ReplaceAll(s, "\r\n", "\n"))
	s = textutil.RE(`(?i)\n[ \t]*</SYSTEM_MESSAGE>$`).ReplaceAllString(s, "")
	s = strings.TrimSpace(textutil.RE(`(?i)\n[ \t]*Log:[ \t]+file:///[^\n]+$`).ReplaceAllString(strings.TrimSpace(s), ""))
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
	qualified                                            bool
	running, denied, terminal, failed, isVerify, missing bool
	passed, failures                                     []string
	phase, signature                                     string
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
func label(s string) string { return verification.NormalizeRunChecksLabel(textutil.Snippet(s, 80)) }
func (r result) checks(v *commandResult, meta []Object) {
	m := textutil.RE(`(?m)^Checks:\s*(\d+)/(\d+)\s+passed(?:,\s*(\d+)\s+failed)?`).FindStringSubmatch(r.body)
	passed, failed := -1, -1
	if m == nil {
		v.failed = r.explicit || textutil.Match(`(?i)## \[(?:FAIL|ERROR|TIMEOUT)`, r.body)
	} else {
		total := num(m[2])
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
	const status = `\[(PASS|FAIL|ERROR|TIMEOUT)[^\]]*\]\s+(.+?)\s*$`
	matches := textutil.RE(`(?im)^## `+status).FindAllStringSubmatch(r.body, -1)
	if len(matches) == 0 {
		matches = textutil.RE(`(?im)^-\s*`+status).FindAllStringSubmatch(r.body, -1)
	}
	for _, m := range matches {
		name := label(m[2])
		if name == "" {
			continue
		}
		if strings.EqualFold(m[1], "PASS") {
			v.passed = append(v.passed, name)
		} else {
			v.failures = append(v.failures, name)
		}
	}
	if passed >= 0 && passed != len(v.passed) {
		v.passed = nil
	}
	if !v.failed || failed >= 0 && failed != len(v.failures) {
		v.failures = nil
		return
	}
	if len(v.failures) == 0 {
		return
	}
	allReadOnly, verify := true, false
	for _, name := range v.failures {
		found := false
		for _, item := range meta {
			if label(p.Str(item["l"])) != name {
				continue
			}
			found = true
			allReadOnly = allReadOnly && p.Int(item["ro"]) == 1
			verify = verify || p.Int(item["v"]) == 1
		}
		if !found {
			return
		}
	}
	if allReadOnly {
		v.failed = false
	} else {
		v.isVerify, v.qualified = verify, true
	}
}

func (v commandResult) write(d Object) {
	d["terminal"], d["failed"], d["isVerify"], d["errSig"] = v.terminal, v.failed, v.isVerify, v.signature
	nonempty(d, "failurePhase", v.phase)
	flag(d, "missingTargetError", v.missing)
	if len(v.passed) > 0 {
		d["passedLabels"] = v.passed
	}
	if len(v.failures) > 0 {
		d["failedLabels"] = v.failures
	}
}
