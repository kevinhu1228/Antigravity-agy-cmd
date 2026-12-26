// Package command distinguishes the shell program a tool actually ran from
// user-supplied display text. It never executes the command being inspected.
package command

import (
	"path/filepath"
	"runtime"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

type Segment struct {
	Raw    string `json:"raw"`
	Key    string `json:"key"`
	SubDir string `json:"subDir"`
}
type Check struct {
	OK, Empty                    bool
	Normalized, ErrorCode, Error string
	Segments                     []Segment
}

func InspectCustomDetails(raw string) map[string]any {
	c := Inspect(raw)
	return map[string]any{"ok": c.OK, "empty": c.Empty, "maxLength": 240, "normalized": c.Normalized, "segmentCount": len(c.Segments), "segments": c.Segments, "errorCode": c.ErrorCode, "error": c.Error}
}

func PathKey(s string) string {
	if runtime.GOOS == "windows" {
		return strings.ToLower(s)
	}
	return s
}

func escaped(s string, i int) bool {
	n := 0
	for i > 0 && s[i-1] == '\\' {
		i--
		n++
	}
	return n%2 != 0
}

func CollapseWhitespace(s string) string {
	var b strings.Builder
	var quote byte
	space := false
	for i := 0; i < len(s); i++ {
		c := s[i]
		if quote != 0 {
			if quote == c && (c == '\'' || !escaped(s, i)) {
				quote = 0
			}
		} else {
			if c == ' ' || c == '\t' {
				space = b.Len() > 0
				continue
			}
			if space {
				b.WriteByte(' ')
				space = false
			}
			if c == '"' || c == '\'' {
				quote = c
			}
		}
		b.WriteByte(c)
	}
	return b.String()
}

const cdHead = `(?i)^(?:cd(?:\s+/d)?|pushd|(?:Set-Location|Push-Location)(?:\s+-(?:Literal)?Path)?)\s+`
const cdSegment = cdHead + `(.+)$`
const popSegment = `(?i)^(?:popd|Pop-Location)$`

func cdTarget(s string) (target string, cd, ok bool) {
	m := textutil.RE(cdSegment).FindStringSubmatch(strings.TrimSpace(s))
	if m == nil {
		return "", false, true
	}
	d := strings.TrimSpace(m[1])
	if d == "" || d == "-" || strings.ContainsAny(d, "$%\x60*?<>|;") {
		return "", true, false
	}
	if len(d) > 2 && (d[0] == '"' || d[0] == '\'') && d[len(d)-1] == d[0] {
		d = d[1 : len(d)-1]
	}
	return d, true, true
}
func JoinDir(prior, target string) string {
	if filepath.IsAbs(target) {
		return filepath.Clean(target)
	}
	if prior == "" {
		return target
	}
	return filepath.Join(prior, target)
}

func Peel(s, initial string) (dir, rest string, count int, unsafe bool) {
	rest = strings.TrimSpace(s)
	dir = initial
	if rest == "" {
		return
	}
	leading := textutil.RE(cdHead + `("[^"]+"|'[^']+'|[^\s;&|]+)\s*(?:&&|;)\s*`)
	for count < 8 {
		match := leading.FindStringSubmatch(rest)
		if match == nil {
			break
		}
		target, _, ok := cdTarget("cd " + match[1])
		if !ok {
			return initial, strings.TrimSpace(s), 0, true
		}
		dir = JoinDir(dir, target)
		rest = strings.TrimSpace(rest[len(match[0]):])
		count++
	}
	return
}

func TrimRedirect(s string) string {
	return strings.TrimSpace(textutil.RE(`\s+2>&1$`).ReplaceAllString(strings.TrimSpace(s), ""))
}
func Clean(s string) string {
	_, rest, _, _ := Peel(s, "")
	return TrimRedirect(rest)
}
func Normalize(s string) string {
	s = CollapseWhitespace(Clean(s))
	head, tail, hasTail := strings.Cut(s, " ")
	exe := strings.ToLower(head)
	switch strings.TrimSuffix(exe, ".exe") {
	case "python3", "python", "py":
		head = "python"
	default:
		if textutil.Match(`^(npm|pnpm|yarn|bun|npx|pytest|go|cargo|node)(?:\.cmd|\.exe)?$`, exe) {
			head, _, _ = strings.Cut(exe, ".")
		}
	}
	switch {
	case head == "npm" && (strings.EqualFold(tail, "run test") || strings.EqualFold(tail, "t")):
		tail = "test"
	case (head == "pnpm" || head == "yarn" || head == "bun") && strings.EqualFold(tail, "run test"):
		tail = "test"
	}
	if hasTail {
		head += " " + tail
	}
	return textutil.Cut(textutil.Redact(head), 240)
}

type syntaxError struct{ code, msg string }

func customChain(s string) ([]string, *syntaxError) {
	var quote byte
	var parts []string
	start := 0
	last := ""
	tooMany := &syntaxError{"too_many_segments", "自定义验证命令分段过多（最多支持 8 个执行段）"}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if quote != 0 {
			if c == quote && (c == '\'' || !escaped(s, i)) {
				quote = 0
			}
			continue
		}
		switch c {
		case '\'', '"':
			quote = c
			continue
		case '$':
			if i+1 == len(s) || s[i+1] != '(' {
				continue
			}
			fallthrough
		case '\x60':
			return nil, &syntaxError{"unsupported_syntax", "自定义验证命令不支持命令替换语法（反引号或 $()）"}
		case '|':
			return nil, &syntaxError{"unsupported_syntax", "自定义验证命令不支持管道（|）或逻辑或（||）"}
		case '&':
			if i+1 == len(s) || s[i+1] != '&' {
				if i > 0 && s[i-1] == '>' || i+1 < len(s) && s[i+1] == '>' {
					continue
				}
				return nil, &syntaxError{"unsupported_syntax", "自定义验证命令不支持后台操作符（&）"}
			}
			last = "&&"
		case ';':
			last = ";"
		default:
			continue
		}
		part := strings.TrimSpace(s[start:i])
		if part == "" {
			if c == ';' {
				return nil, &syntaxError{"empty_segment", "自定义验证命令包含空的分号命令段"}
			}
			return nil, &syntaxError{"empty_segment", "自定义验证命令包含空的 && 命令段"}
		}
		if c == ';' && !textutil.Match(cdSegment, part) {
			return nil, &syntaxError{"unsupported_syntax", "自定义验证命令仅允许在 cd/pushd/Set-Location 后使用分号（;），其余多段请使用 && 连接"}
		}
		parts = append(parts, part)
		if len(parts) > 32 {
			return nil, tooMany
		}
		i += len(last) - 1
		start = i + 1
	}
	if quote != 0 {
		return nil, &syntaxError{"unclosed_quote", "自定义验证命令存在未闭合的引号"}
	}
	tail := strings.TrimSpace(s[start:])
	if tail == "" && last != "" {
		return nil, &syntaxError{"empty_segment", "自定义验证命令末尾存在悬空的 " + last}
	}
	if tail != "" {
		parts = append(parts, tail)
	}
	if len(parts) > 32 {
		return nil, tooMany
	}
	return parts, nil
}

func displayDir(s string) string {
	if !textutil.Match(`[\s'"]`, s) {
		return s
	}
	return `"` + strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(s) + `"`
}

func Inspect(raw string) Check {
	c := Check{Segments: []Segment{}}
	fail := func(code, msg string) Check {
		c.ErrorCode, c.Error = code, msg
		return c
	}
	if textutil.Match(`[\x00-\x08\x0a-\x1f\x7f]`, raw) {
		return fail("control_chars", "deliveryTestCommand must be a single-line command without control characters")
	}
	c.Normalized = CollapseWhitespace(raw)
	if c.Normalized == "" {
		c.OK = true
		c.Empty = true
		return c
	}
	if textutil.Len(c.Normalized) > 240 {
		return fail("too_long", "deliveryTestCommand must be at most 240 characters")
	}
	parts, err := customChain(c.Normalized)
	if err != nil {
		return fail(err.code, err.msg)
	}
	seen := map[string]bool{}
	dir, n := "", 0
	var segments []Segment
	for _, p := range parts {
		target, cd, ok := cdTarget(p)
		if !ok {
			return fail("unsupported_cd", "自定义验证命令包含不支持的目录切换目标（不支持 -、环境变量或通配符）")
		}
		if cd {
			dir = JoinDir(dir, target)
			continue
		}
		raw := TrimRedirect(p)
		key := Normalize(raw)
		if key == "" {
			return fail("empty_segment", "自定义验证命令包含空执行段")
		}
		n++
		if n > 8 {
			return fail("too_many_segments", "自定义验证命令最多支持 8 个执行段（当前超出上限）")
		}
		id := PathKey(dir) + "\x00" + key
		if seen[id] {
			continue
		}
		seen[id] = true
		if dir != "" && dir != "." {
			raw = "cd " + displayDir(dir) + " && " + raw
		}
		segments = append(segments, Segment{raw, key, dir})
	}
	if len(segments) == 0 {
		return fail("no_command_segment", "自定义验证命令未包含可执行验证段")
	}
	c.Segments = segments
	c.OK = true
	return c
}
