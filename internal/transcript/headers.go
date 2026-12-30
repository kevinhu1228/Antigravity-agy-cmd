package transcript

import (
	"net/url"
	"path"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

const (
	preamble   = "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to."
	idleText   = `^\[Notice\]\s+The conversation has been idle for \d+m with background tasks or subagents still running\.(?: You can check their status or stop anything that is stuck or no longer needed\.)?$`
	PlanDenial = `(?i)plan\s*mode\s+is\s+on|only\s+read[- ]?only\s+tools|read[- ]?only\s+mode|cannot\s+write\s+in\s+plan|writes?\s+(?:are|is)\s+(?:disabled|blocked|not\s+allowed|forbidden)|tool\s+not\s+allowed\s+in\s+plan|plan\s*mode\s+is\s+read[- ]?only|计划模式|只读模式`
	UserDenial = `(?i)permission\s+check\s+failed\b[^\r\n]{0,240}\buser\s+denied\s+permission\b|\buser\s+denied\s+permission\s+for\b`
	HookDenial = `(?i)tool\s+call\s+denied\s+by\s+pre-tool\s+hook:|\[agy-cmd\s+(?:禁止子智能体拦截|强规划·轻执行拦截)\]`
	PlanPath   = `(?i)(?:^|[/\\])(?:implementation[_ -]plan(?:[_ -][^/\\]*)?|plan)\.md$`
)

func Headers(text string) string {
	if text == "" {
		return ""
	}
	const (
		metadata  = `(?i)^(?:(?:Created At|Completed At):[^\n]*\r?\n|A pre-tool hook changed[^\n]*\r?\n|\r?\n)+`
		truncated = `(?i)^The tool's output was truncated due to being too long\.[^\r\n]*\r?\n(?:[ \t]*\r?\n)*Here is a preview with [^\r\n]{1,80} truncated:\r?\n(?:\r?\n)*`
		duration  = `(?i)^Duration:[ \t]*(?:<\s*)?\d+(?:\.\d+)?\s*(?:ms|s|m(?:\s*\d+(?:\.\d+)?s)?|h(?:\s*\d+m(?:\s*\d+(?:\.\d+)?s)?)?)\r?\n(The tool's output was truncated due to being too long\.|Command exited with code \d+|Checks:\s*\d+/\d+\s+passed)`
	)
	// All three patterns are anchored. Slice off the matched headers
	// without rebuilding large tool outputs on each pass.
	prefix := textutil.RE(metadata).FindString(text)
	s := strings.TrimSpace(text[len(prefix):])
	for i := 0; i < 3; i++ {
		before := len(s)
		if len(s) >= 8 && strings.EqualFold(s[:8], "The tool") {
			preview := textutil.RE(truncated).FindString(s)
			s = s[len(preview):]
		}
		if len(s) > 9 && strings.EqualFold(s[:9], "Duration:") {
			if m := textutil.RE(duration).FindStringSubmatchIndex(s); m != nil {
				s = s[m[2]:] // Keep the result line following Duration.
			}
		}
		if len(s) == before {
			break
		}
		s = strings.TrimSpace(s)
	}
	return s
}

func RateLimited(step Object) bool {
	return step["source"] == "SYSTEM" && step["type"] == "ERROR_MESSAGE" && textutil.Match(`(?i)\bRESOURCE_EXHAUSTED\b|\(code 429\)|\bHTTP 429\b|No capacity available|would have ended on a model turn`, protocol.Str(step["error"]))
}
func Sender(s string) string {
	m := textutil.RE(`(?i)\[Message\]\s+timestamp=\S+([^\r\n]*)`).FindStringSubmatch(s)
	if m == nil {
		return ""
	}
	for _, f := range strings.Fields(m[1]) {
		k, v, ok := strings.Cut(f, "=")
		if !ok || strings.EqualFold(k, "content") {
			break
		}
		if strings.EqualFold(k, "sender") {
			return strings.ToLower(strings.TrimSuffix(v, "]"))
		}
	}
	return ""
}
func cleanMessage(text string) string {
	s := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(text), preamble))
	if strings.HasPrefix(s, "<SYSTEM_MESSAGE>") {
		s = strings.TrimPrefix(s, "<SYSTEM_MESSAGE>")
		if end := strings.LastIndex(s, "</SYSTEM_MESSAGE>"); end >= 0 {
			s = s[:end]
		}
	}
	return strings.TrimSpace(s)
}
func Message(text string) string {
	s := cleanMessage(text)
	if m := textutil.RE(`\bcontent=`).FindStringIndex(s); m != nil {
		return strings.TrimSpace(s[m[1]:])
	}
	return s
}
func idleNotice(step Object) bool {
	if step["type"] != "SYSTEM_MESSAGE" || !protocol.OneOf(protocol.Str(step["source"]), "", "SYSTEM") {
		return false
	}
	s := cleanMessage(protocol.Str(step["content"]))
	s = textutil.RE(`^\[Message\]\s+timestamp=\S+\s+sender=system\s+(?:priority=\S+\s+)?content=`).ReplaceAllString(s, "")
	return textutil.Match(idleText, s)
}
func SettingsModel(s string) string {
	if !strings.Contains(s, "USER_SETTINGS_CHANGE") {
		return ""
	}
	latest := ""
	for _, m := range textutil.RE(`(?is)<USER_SETTINGS_CHANGE>.*?setting\s+\x60?Model Selection\x60?\s+from\s+[^\r\n]+?\s+to\s+([^\r\n<]+?)(?:\.(?:\s|$)|</USER_SETTINGS_CHANGE>|\r?\n|$)`).FindAllStringSubmatch(s, -1) {
		if name := strings.TrimSpace(strings.TrimRight(strings.TrimSpace(m[1]), ".。")); name != "" {
			latest = name
		}
	}
	return latest
}
func artifact(s string, anyMarkdown bool) string {
	s = strings.Trim(strings.TrimSpace(s), `"'`)
	if strings.HasPrefix(strings.ToLower(s), "file://") {
		u, e := url.Parse(s)
		if e != nil {
			return ""
		}
		s = u.Path
	}
	s = textutil.RE(`[\x00-\x1f\x7f\x60]+`).ReplaceAllString(s, "")
	base := path.Base(strings.ReplaceAll(s, `\`, "/"))
	if textutil.Len(base) <= 96 && (textutil.Match(PlanPath, base) || anyMarkdown && textutil.Match(`(?i)^[a-z0-9._-]+\.md$`, base)) {
		return base
	}
	return ""
}

const approvedArtifact = `(?i)^Comments on artifact URI: (file://[^\r\n]+)\r?\n\s*The user has approved this document\.\s*<USER_REQUEST>`

func IsPlanApprovalNotice(raw string) bool {
	m := textutil.RE(approvedArtifact).FindStringSubmatch(raw)
	if m == nil {
		return false
	}
	u, e := url.Parse(m[1])
	return e == nil && textutil.Match(PlanPath, u.Path)
}
func ApprovedLabel(raw string) string {
	if !strings.Contains(raw, "<") {
		return ""
	}
	m := textutil.RE(approvedArtifact).FindStringSubmatch(raw)
	if m == nil {
		return ""
	}
	return artifact(m[1], false)
}
