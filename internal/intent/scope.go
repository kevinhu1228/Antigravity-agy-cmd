package intent

import (
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
	"github.com/zou172866/Antigravity-agy-cmd/internal/transcript"
)

const (
	// Longer extensions precede shorter prefixes. Go's regexp picks the
	// first alternative; the trailing delimiter check runs after the match.
	fileToken    = `(?i)(?:^|[\s"'\x60(\[（，,、:：;；])((?:[A-Za-z]:[\\/])?(?:[\w.-]+[\\/])*[\w.-]+\.(?:json|[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|css|cs|cpp|cc|c|html|hpp|h|swift|vue|svelte|scss|less|ya?ml|toml|sql|sh|ps1|md))`
	exclude      = `(?i)不要|不用|不必|禁止|不得|无需|请勿|别(?:改|动|修|重构|补)|不(?:修改|改动|重构|补)|\b(?:do not|don['’]t|without|never|skip)\b`
	editVeto     = `(?i)(?:先)?(?:别|不要|不用|不必|勿|禁止)(?:修改|改动|改代码|动代码|写代码|改|动|写|修)|只(?:看|查|分析|解释|排查|定位|跑|运行|看看)|仅(?:分析|排查|查看|解释|定位)|\b(?:do\s+not|don'?t)\s+(?:edit|modify|change|fix)|\bonly\s+(?:analyze|explain|check|inspect|diagnose|run)\b`
	scopedTarget = `(?i)^(?:(?:插件|客户端|模型|系统|项目|数据库)?(?:配置(?:文件)?|设置)|插件|环境变量|数据库结构|(?:外部|公共|公开)?接口|测试(?:文件|用例)?|(?:the\s+)?(?:plugin|(?:plugin\s+|client\s+|model\s+)?(?:settings|config(?:uration)?)|environment variables?|database schema|public api|tests?))$`
	scopedPath   = `(?i)^(?:(?:[\w.-]+[\\/])+[\w.-]*|[\w-]+\.[a-z0-9.]+|[\w./\\-]+\s*(?:目录)?(?:以外|之外)的文件)$`
	deferred     = `(?i)(?:(?:改动|修改|编辑|写)(?:代码|文件)?之?前(?:请)?(?:先|务必先)?[^\n。；！？.;!?]{0,24}(?:复述|确认|对齐|告知|说明|汇报|出方案|给方案|提方案|讨论|沟通|审批|批准)|` +
		`先[^\n。；！？.;!?]{0,24}(?:复述(?:计划|方案)|确认(?:范围|方案|计划)|对齐(?:范围|方案|需求)|出(?:方案|计划)|等(?:我|用户)(?:确认|批准|同意|点头))[^\n。；！？.;!?]{0,16}(?:再|后)(?:改|修|写|动|执行|实施)|` +
		`(?:确认|批准|同意|点头|对齐)(?:范围|方案|计划)?之?后(?:再|才)(?:改|修改|改动|写|动)(?:代码|文件)?|\b(?:before\s+(?:editing|modifying|changing|` +
		`writing)(?:\s+(?:any\s+)?(?:code|files?))?[^\n.!?;]{0,40}\b(?:confirm|restate|align|review|ask|approve|plan)\b|` +
		`(?:confirm|restate|align|review|approve)\b[^\n.!?;]{0,40}\bbefore\s+(?:editing|modifying|changing|writing)\b))`
	diagnostic = `(?i)(?:为什么|为何|怎么回事|什么原因|啥原因|什么问题|哪里(?:有|出了)?(?:问题|错|bug)|哪儿(?:有|出了)?(?:问题|错|bug)|问题出在哪|错在哪|怎么会|什么意思|(?:帮我|先|只)?(?:分析|解释|诊断|评估|定位|查一下|看看)(?:一下)?|` +
		`(?:跑|运行|执行|测)一下|\b(?:why\s+(?:is|does|did|are|do)|what(?:'s|\s+is)\s+(?:wrong|causing|the\s+(?:cause|error|issue|reason))|how\s+come|explain|analyze|diagnose|investigate)\b)`
	directMutation = `(?i)(?:^(?:修|改|修复|修改|解决|重构|实现|新增|加上?|补上?)|(?:修复|修好|修一下|修掉|改一下|改好|解决掉?|重构|实现|新增|加上|补上|跑通)|\b(?:fix|resolve|repair|refactor|implement)\b)`
	feasibility    = `(?i)(?:能不能|可不可以|能否|是否(?:可以|支持|能够)|有没有办法|行不行|支不支持|\b(?:can\s+(?:we|you|it)|could\s+(?:we|you)|is\s+it\s+possible|does\s+it\s+support)\b)`
	substantive    = `(?i)(?:(?:帮我|请|直接|立即|马上|开始|顺手|一起)?\s*(?:修复|修好|修掉|修一下|修改|改动|改一下|改好|实现|开发|编写|重写|重构|优化|迁移|升级|改造|替换|删除|移除|清理|新增|添加|增加|集成|接入|补齐|补全|补上|加上|做成|跑通|解决)|` +
		`\b(?:fix|resolve|repair|patch|implement|build|create|add|integrate|refactor|rewrite|migrate|upgrade|update|modify|edit|change|remove|delete|extract|wire\s+up|hook\s+up)\b)`
	settingsOnly = `(?i)(?:把\s*(?:cmd|agy[-_]?cmd)?\s*(?:自动)?(?:重试|轻执行|门禁)(?:次数|模式|档位)?\s*(?:改成|设为|调成|调到|设置为)|修改\s*(?:自动)?(?:重试|轻执行|门禁)配置)`
	inlineCode   = `\x60[^\x60\r\n]+\x60`
	webURL       = `(?i)https?://\S+`
)

// Keep dots in file names, versions and URLs. A sentence-final period is
// a boundary only before whitespace or the end of the message.
func clauses(text, separators string) []string {
	var out []string
	start := 0
	for i, r := range text {
		if r == '.' {
			if i+1 < len(text) {
				next, _ := utf8.DecodeRuneInString(text[i+1:])
				if !unicode.IsSpace(next) {
					continue
				}
			}
		} else if !strings.ContainsRune(separators, r) {
			continue
		}
		out = append(out, text[start:i])
		start = i + utf8.RuneLen(r)
	}
	return append(out, text[start:])
}
func editClauses(s string) []string { return clauses(s, "\n，。；！？,;!?") }
func fileTokens(s string, visit func(start, end int, file string)) {
	if !strings.Contains(s, ".") {
		return
	}
	for _, m := range textutil.RE(fileToken).FindAllStringSubmatchIndex(s, -1) {
		if m[1] < len(s) {
			next, _ := utf8.DecodeRuneInString(s[m[1]:])
			if !unicode.IsSpace(next) && !strings.ContainsRune("\"'\x60)]），,、。:：;；!?！？", next) {
				continue
			}
		}
		visit(m[0], m[1], s[m[2]:m[3]])
	}
}
func distinctFiles(text string) map[string]bool {
	files := map[string]bool{}
	if !strings.Contains(text, ".") {
		return files
	}
	clean := textutil.RE(webURL).ReplaceAllString(transcript.NoFences(text), " ")
	fileTokens(clean, func(_, _ int, file string) { files[strings.ToLower(strings.ReplaceAll(file, `\`, "/"))] = true })
	return files
}
func CountDistinctFileRefs(text string) int { return len(distinctFiles(text)) }
func withoutFiles(s string) string {
	var b strings.Builder
	start := 0
	fileTokens(s, func(a, z int, _ string) { b.WriteString(s[start:a]); b.WriteByte(' '); start = z })
	if start == 0 {
		return s
	}
	b.WriteString(s[start:])
	return b.String()
}
func stripInline(s string) string {
	if !strings.Contains(s, "\x60") {
		return s
	}
	return textutil.RE(inlineCode).ReplaceAllString(s, " ")
}

func HasCodeEditTaskSignal(text string) bool {
	if CountDistinctFileRefs(text) > 0 {
		return true
	}
	clean := transcript.NoFences(text)
	if strings.Contains(clean, "\x60") {
		for _, m := range textutil.RE(`\x60([^\x60\r\n]{1,120})\x60`).FindAllStringSubmatch(clean, -1) {
			inner := strings.TrimSpace(m[1])
			if inner != "" && !textutil.Match(`[^\x00-\x7f]`, inner) && (textutil.Match(`(?:[\\/._]|--|\(\))`, inner) || textutil.Match(`^[A-Za-z_][A-Za-z0-9_./:@-]*$`, inner)) {
				return true
			}
		}
		clean = stripInline(clean)
	}
	for _, part := range textutil.RE(`[，,。！？\n;；]`).Split(clean, -1) {
		if part != "" &&
			!textutil.Match(`(?:这段话|口播稿|文稿|文案|逐字稿|台词|正文|润色|语病|错别字)`, part) &&
			textutil.Match(`(?i)(?:修复|修好|修掉|修一下|修通|修改|改动|改一下|改好|改正|改掉|解决|重构|实现|编写|重写|优化|迁移|升级|改造|替换|删除|移除|清理|新增|添加|增加|集成|接入|补齐|补全|补上|加上|跑通|\b(?:fix|resolve|repair|patch|implement|build|create|add|integrate|refactor|rewrite|migrate|upgrade|update|modify|edit|change|remove|delete|extract|wire\s+up|hook\s+up)\b)`, part) &&
			textutil.Match(`(?i)(?:bug|报错|出错|异常|失败|测试|单测|用例|断言|编译|构建|源码|代码|脚本|函数|方法|接口|api|组件|模块|配置|路由|钩子|插件|文件|目录|仓库|依赖|样式|页面|数据库|schema|校验逻辑|逻辑|\b(?:function|method|class|file|test|build|bug|error|issue|endpoint|route|config|hook|plugin|script|component|module|logic)\b)`, part) {
			return true
		}
	}
	return false
}

// Only the cost estimate uses this projection. It cannot authorize an edit.
func requestedWork(s string) string {
	if !textutil.Match(exclude, s) {
		return s
	}
	parts := editClauses(s)
	for i, part := range parts {
		if loc := textutil.RE(exclude).FindStringIndex(part); loc != nil {
			parts[i] = part[:loc[0]]
		}
	}
	return strings.Join(parts, "，")
}
func vetoRange(s string) []int {
	for _, m := range textutil.RE(editVeto).FindAllStringIndex(s, -1) {
		matched, tail := s[m[0]:m[1]], s[m[1]:]
		if strings.HasPrefix(matched, "只") || strings.HasPrefix(matched, "仅") || strings.HasPrefix(strings.ToLower(matched), "only") {
			return m
		}
		if matched[0] < utf8.RuneSelf {
			if textutil.Match(`(?i)^\s+(?:other|unrelated|any\s+other)`, tail) {
				continue
			}
		} else if textutil.Match(`^\s*(?:别的|其他|其它|无关|其余)`, tail) {
			continue
		}
		return m
	}
	return nil
}
func NegatedEditIntent(s string) bool  { return vetoRange(s) != nil }
func DeferredEditIntent(s string) bool { return textutil.Match(deferred, s) }

// Only a completely recognized list of protected targets permits unrelated
// implementation to continue. Mixed or unrecognized targets keep the veto.
func HasExplicitNoEditIntent(prose string) bool {
	if prose == "" {
		return false
	}
	if DeferredEditIntent(strings.ReplaceAll(prose, "\n", " ")) || textutil.Match(`(?i)只读(?:审查|审阅|检查|分析|模式)|(?:只|仅)(?:审查|审阅|检查)|\b(?:read[- ]only|only)\s+(?:review|inspect|check)\b`, prose) {
		return true
	}
	if !NegatedEditIntent(prose) {
		return false
	}
	task := false
	for _, part := range editClauses(prose) {
		if veto := vetoRange(part); veto != nil {
			if textutil.Match(`(?i)^(?:只|仅|only)`, part[veto[0]:veto[1]]) {
				return true
			}
			for _, target := range textutil.RE(`(?i)、|和|或|以及|及|与|\s+(?:and|or)\s+`).Split(part[veto[1]:], -1) {
				target = strings.Trim(strings.TrimSpace(target), "\"'\x60")
				if !textutil.Match(scopedTarget, target) && !textutil.Match(scopedPath, target) {
					return true
				}
			}
			part = part[:veto[0]]
		}
		words := withoutFiles(part)
		if textutil.Match(`(?i)^[-*\s]*(?:请|帮我|请帮我)?(?:审查|审阅|检查|分析|解释|评估|不修改|不改动|(?:please\s+)?review\b)`, words) {
			continue
		}
		if textutil.Match(substantive, words) {
			task = true
		}
	}
	return !task
}
func imperativeFix(s string) bool {
	const directed = `(?i)(?:帮我|请|顺便|直接|一起|并|再|去|试着|继续)\s*(?:修(?:复|好|掉|一下|通)?|改(?:好|掉|一下|正)?|解决|修改)|把[^\n，。；！？,.;!?]{1,24}(?:修(?:复|好|掉|一下|通)|改(?:好|掉|一下|正)|跑通|解决)|\b(?:please\s+|help\s+(?:me\s+)?|and\s+|then\s+)?(?:fix|resolve|repair|patch)\s+(?:it|this|the|all|failing|broken|test|tests|build|bug|error|issue)`
	if textutil.Match(directed, s) {
		return true
	}
	for _, m := range textutil.RE(`(?:修(?:复|好|掉|一下|通)|改(?:好|掉|一下|正)|解决(?:一下|掉)|跑通)`).FindAllStringIndex(s, -1) {
		if !textutil.Match(`^\s*(?:之后|以后|后|前|之前|了没|了吗)`, s[m[1]:]) {
			return true
		}
	}
	return false
}
func directTask(s string) bool {
	return imperativeFix(s) || !textutil.Match(diagnostic, s) && textutil.Match(directMutation, s)
}
func HasDirectFixOrChangeIntent(s string) bool {
	return s != "" && !HasExplicitNoEditIntent(s) && directTask(s)
}
func HasSubstantiveExecutionIntent(s string) bool {
	if s == "" || HasExplicitNoEditIntent(s) || DebugDiscussion(s) || textutil.Match(settingsOnly, s) || textutil.Match(feasibility, s) {
		return false
	}
	return directTask(s) || !textutil.Match(diagnostic, s) && textutil.Match(substantive, s)
}
