package intent

import (
	"math"
	"strconv"
	"strings"
	"unicode"

	"github.com/zou172866/Antigravity-agy-cmd/internal/audit"
	p "github.com/zou172866/Antigravity-agy-cmd/internal/protocol"
	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
	"github.com/zou172866/Antigravity-agy-cmd/internal/transcript"
	"github.com/zou172866/Antigravity-agy-cmd/internal/verification"
)

type Object = p.Object

func raw(v any) string { s, _ := v.(string); return s }
func ParseNonNegInt(v any) (int, bool) {
	if n, ok := p.Number(v); ok && n >= 0 && n <= math.MaxInt {
		return int(n), true
	}
	var n float64
	switch x := v.(type) {
	case float64:
		n = x
	case string:
		f, err := strconv.ParseFloat(strings.TrimSpace(x), 64)
		if err != nil {
			return 0, false
		}
		n = f
	default:
		return 0, false
	}
	if n < 0 || n >= float64(math.MaxInt) || math.IsNaN(n) {
		return 0, false
	}
	return int(n), true
}
func HashText(s string) string { return p.Digest(s, 16) }
func HashUserInput(s string) string {
	if s = strings.TrimSpace(s); s == "" {
		return ""
	}
	return p.Digest(s, 24)
}

// Preserve newlines separating bullet restrictions from the work itself.
func ExtractProseForIntent(text string, full ...bool) string {
	src := strings.TrimSpace(transcript.NoFences(text))
	var b strings.Builder
	b.Grow(len(src))
	gap := rune(0)
	paragraph := false
	for _, r := range src {
		if unicode.IsSpace(r) || r == '\ufeff' {
			if r == '\n' {
				paragraph = gap == '\n'
				gap = '\n'
			} else if gap == 0 {
				gap = ' '
			}
			continue
		}
		if gap != 0 && b.Len() > 0 {
			b.WriteRune(gap)
			// A separately quoted instruction starts a new paragraph.
			if paragraph && strings.ContainsRune(quoteMarks, r) {
				b.WriteByte('\n')
			}
			paragraph = false
		}
		gap = 0
		b.WriteRune(r)
	}
	s := b.String()
	if len(full) > 0 && full[0] {
		return s
	}
	return SampleProse(s)
}

func SampleProse(s string) string {
	if textutil.Len(s) <= 600 {
		return s
	}
	return textutil.Cut(s, 400) + " " + textutil.Tail(s, 200)
}

func SanitizeProseForDebugIntent(s string) string {
	if !strings.Contains(s, "《") {
		return s
	}
	return textutil.RE(`《[^》]{1,40}》`).ReplaceAllString(s, " ")
}

func ExplicitErrorContinuation(s string) bool {
	return textutil.Match(`(?i)(?:还是(?:报错|出错|异常|崩溃|挂了|跑不通|测不过|通不过|有\s*bug|报同一个错)|依然(?:报错|出错|失败|异常|崩溃)|仍然(?:报错|出错|失败|异常)|又(?:报错|挂了|崩了)|同样的(?:错|报错|异常|失败)|`+
		`\b(?:still\s+(?:failing|crashing|throwing|getting\s+(?:an?\s+)?error|seeing\s+(?:the\s+same\s+)?error)|same\s+(?:error|exception|bug|crash|failure)|error\s+still\s+(?:happens?|occurs?|persists?))\b)`, s)
}
func SoftContinuation(s string) bool {
	return textutil.Match(`(?i)(?:还是不行|依然不行|仍然不行|没修好|还没解决|还是没解决|还是没好|\b(?:didn'?t\s+fix|still\s+broken|still\s+doesn'?t\s+work|not\s+fixed(?:\s+yet)?)\b)`, s)
}
func HardDebugTask(s string) bool {
	return textutil.Match(`(?i)死锁|竞态|并发竞争|内存泄漏|(?:偶发|间歇性).{0,16}(?:失败|崩溃|超时)|(?:算法|性能).{0,8}瓶颈|\b(?:deadlocks?|(?:data|thread) races?|race conditions?|memory leaks?|(?:intermittent|flaky) (?:ci|tests?|crashes|failures?|timeouts?)|(?:algorithmic|performance) bottlenecks?)\b`, s)
}
func DebugAction(s string) bool {
	return textutil.Match(`(?i)(?:^|[，。,:：.!！]\s*)(?:请帮我|帮我|请|先|只|仅|please\s+)?\s*(?:修复|修好|修一下|解决|排查|定位|诊断|优化|(?:fix|resolve|debug|investigate|diagnose|optimize)\b)`, s)
}
func DebugDiscussion(s string) bool {
	return textutil.Match(`(?i)^(?:请问|(?:请|帮我)?(?:解释|介绍|举例|比较|翻译|总结)|什么是|如何|怎么(?:修复|排查)|(?:please\s+)?(?:what is|what are|explain|describe|translate|summarize|how (?:do|can|to))\b)|(?:是什么意思|最佳实践是什么)`, s)
}
func DebugInitial(s string) bool {
	// Technical nouns such as "异常处理" or "调试面板" aren't symptoms.
	const noise = `调试(?:面板|器|工具|栏|窗口|信息|日志|选项|按钮|模式)|异常(?:处理|兜底|边界|路径|分支|场景|情况|恢复|安全|校验|测试|用例|单测|重试|防|拦截|告警|监控|检测|日志|记录|捕获|回退|降级|隔离|自动)`
	if strings.Contains(s, "异常") || strings.Contains(s, "调试") {
		s = textutil.RE(noise).ReplaceAllString(s, " ")
	}
	return textutil.Match(`(?i)(?:报错|出错|失败|排查|调试|修一下.*(?:错|bug|问题)|异常|崩溃|死锁|竞态|卡死|跑不通|测不过|通不过|\b(?:error|exception|traceback|stack\s*trace|failing|failed|bug|crash|deadlock|race\s+condition|broken|debug|fix\s+(?:this|the)\s+(?:bug|error|issue|crash|failure))\b)`, s)
}

func DeriveTurnSignals(text string, roots any) Object {
	signals, _, _, _ := AnalyzeTurn(text, roots)
	return signals
}

// AnalyzeTurn returns all views of the same message for one callback.
// Permission checks always use the full, unsampled user instructions.
func AnalyzeTurn(text string, roots any) (signals Object, full, prose, permissions string) {
	text = strings.TrimSpace(text)
	if text == "" {
		return nil, "", "", ""
	}
	full = ExtractProseForIntent(text, true)
	prose = SampleProse(full)
	permissions = DirectiveText(full)
	delta, locked := DelegationRestrictions(permissions)
	forbidden := delta == "forbid"
	name, tail := leadingSlash(text)
	autonomy := autonomySlash(name)
	authorized := ""
	if autonomy && !forbidden && !slashQuestion(tail) {
		authorized = name
	}
	declines := forbidden || delta != "allow" && (textutil.Match(agentVeto, permissions) || textutil.Match(executorVeto, permissions))
	preferences := verification.PlanPreferences(permissions)
	// A clipped question can look like a repair order.
	context := readOnlyContext(full)
	noEdit := explicitNoEdit(full, context)
	direct := !noEdit && executionTask(full, false)
	suppressed := ClassifyPrePlanColdReviewSuppression(Object{"rawText": text, "intentProse": prose})
	signals = Object{
		"activeSlash":  p.SlashOrdered(text),
		"leadingSwarm": name == "swarm", "leadingGoal": name == "goal", "leadingAutonomy": autonomy,
		"leadingAuthorizedSlash": authorized,
		"declinesDelegation":     declines, "declinesModelSwitch": locked,
		"forbidsSubagents": forbidden, "subagentPolicyDelta": nil,
		"requestsLightSelf": !forbidden && !locked && textutil.Match(lightRequested, permissions),
		"debugDiscussion":   DebugDiscussion(prose), "allowFix": direct && !textutil.Match(`(?i)只读|\bread[- ]only\b`, context),
		"directFixIntent": direct, "hasCodeEditTaskSignal": HasCodeEditTaskSignal(text), "explicitNoEdit": noEdit,
		"matchesHardTask": DebugAction(prose) && HardDebugTask(SanitizeProseForDebugIntent(prose)),
		"skipCheck":       preferences["skipCheck"], "skipReview": preferences["skipReview"], "skipPrePlanReview": verification.SkipsPrePlanReview(permissions),
		"suppressPrePlanColdReview": suppressed["suppress"] == true, "allowTestWeakening": audit.AllowsTestWeakening(permissions), "requestedCheck": nil,
	}
	if delta != "" {
		signals["subagentPolicyDelta"] = delta
	}
	if req := verification.RequestedProjectCheck(text, roots); req != nil {
		signals["requestedCheck"] = req
	}
	return signals, full, prose, permissions
}
