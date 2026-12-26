package audit

import "strings"

func stripFences(text string) string {
	return re("(?s)\x60\x60\x60.*?\x60\x60\x60").ReplaceAllString(text, " ")
}

// Keep independent instructions on either side of a ban or a reported count.
// Splitting at every period would drop a negation before e.g. "src/a.js".
func clauses(text string, fn func(string) string) string {
	start := 0
	var b strings.Builder
	for i, r := range text {
		if !strings.ContainsRune("。.!！?？;；\n,，", r) {
			continue
		}
		if r == '.' && i+1 < len(text) && (identifier(text[i+1]) && text[i+1] != '$' || digit(text[i+1])) {
			continue
		}
		b.WriteString(fn(text[start:i]))
		b.WriteRune(r)
		start = i + len(string(r))
	}
	b.WriteString(fn(text[start:]))
	return b.String()
}

func normalizeMentions(text string) string {
	text = re(`(?i)(别|不要|勿|不应该?|不可|不能|不许|不得|禁止|严禁|不准|不允许|避免|\bnot|n['’]t|\bnever|\bavoid)\s+(跳过|省略|skip\b|omit\b)`).ReplaceAllString(text, "$1 $2")
	text = re(`(?:已经?|被)跳过`).ReplaceAllString(text, "未执行")
	if !strings.Contains(text, "跳过") {
		return text
	}
	parts := strings.Split(text, "跳过")
	var b strings.Builder
	b.WriteString(parts[0])
	for _, part := range parts[1:] {
		count := re(`^(?:的(?:测试|单测|用例)|[ \t]*(?:[:：][ \t]*\d|0(?:$|\D)|了?多少|(?:(?:测试|单测)(?:用例)?|用例)?的?(?:数量|数目|数(?:$|[^据字值])|次数|率|比例|情况)))`)
		if count.MatchString(part) {
			b.WriteString("未执行")
		} else {
			b.WriteString("跳过")
		}
		b.WriteString(part)
	}
	return b.String()
}

func maskBans(clause string, zh, skipOnly bool) string {
	startExpr := `(?i)\b(?:do\s+not|don['’]t|never|must\s+not|mustn['’]t|should\s+not|shouldn['’]t|cannot|can['’]t|avoid|refuse\s+to|forbid(?:den)?(?:\s+to)?|not\s+allowed\s+to|no\s+(?:skipping|removing|deleting|dropping|disabling|weakening))\b`
	endExpr, replacement := `(?i)\b(?:but|however)\b`, "keep"
	if zh {
		startExpr = `别|不要|请勿|切勿|勿|不应该?|不可|不能|不许|不得|禁止|严禁|不准|不允许|避免|不(?:跳过|省略)`
		endExpr, replacement = `但|不过|而是|\s(?:这|本)[次轮]跳过`, "保留"
	}
	var out strings.Builder
	for {
		loc := re(startExpr).FindStringIndex(clause)
		if loc == nil {
			break
		}
		before, ban, rest := clause[:loc[0]], clause[loc[0]:loc[1]], clause[loc[1]:]
		out.WriteString(before)
		if ban == "不可" && matches(`^(?:用|行|能)`, rest) || ban == "不能" && matches(`^(?:用|跑|通过)`, rest) {
			out.WriteString(ban)
			clause = rest
			continue
		}
		end := len(clause)
		if stop := re(endExpr).FindStringIndex(rest); stop != nil && !(zh && strings.TrimSpace(rest[:stop[0]]) == "" && strings.TrimSpace(rest[stop[0]:stop[1]]) != rest[stop[0]:stop[1]]) {
			end = loc[1] + stop[0]
		}
		if skipOnly {
			out.WriteString(re(`(?i)跳过|省略|\b(?:skip|omit)\b`).ReplaceAllString(clause[loc[0]:end], "保留"))
		} else {
			out.WriteString(replacement)
		}
		clause = clause[end:]
	}
	out.WriteString(clause)
	return out.String()
}

func NormalizeSkipNegations(text string) string {
	return clauses(normalizeMentions(text), func(s string) string { return maskBans(maskBans(s, true, true), false, true) })
}

func AllowsTestWeakening(text string) bool {
	// An instruction to remove test outputs or fixtures is not consent to
	// remove tests. Mask just the noun so other clauses still apply.
	const artifacts = `(?i)(?:测试|单测)(?:的|里的?)?(?:缓存|日志|目录|文件夹|临时(?:文件)?|产物|报告|数据(?:库)?|环境|配置|容器|进程|端口|锁(?:文件)?|快照|覆盖率|夹具|输出)|tests?\s+(?:caches?|logs?|dirs?|directory|directories|folders?|artifacts?|data|db|database|env|environment|reports?|coverage|tmp|temp|fixtures?|mocks?|snapshots?|outputs?|build|dist|containers?|process(?:es)?|ports?|lock|config)\b`
	const zh = `(?i)(?:删掉?|删除|移除|去掉|清理|先?跳过|暂时跳过|禁用|注释掉?|加\s*\.?skip|标记\s*skip|忽略)[^。\n，,;；]{0,16}(?:这[个些条批]?|该|旧|过时|冗余|重复|flaky|不稳定|失败的?)?(?:测试|单测|用例|断言|assert|expect|test|spec)|(?:测试|单测|用例|断言)[^。\n，,;；]{0,12}(?:删掉?|删除|移除|去掉|先?跳过|禁用|注释掉?|加\s*\.?skip)`
	const en = `(?i)\b(?:remove|delete|drop|skip|disable|ignore|comment\s+out|mark\s+as\s+skip(?:ped)?)\s+(?:(?:the|this|these|that|old|legacy|obsolete|flaky|failing|redundant|unit|existing)\s+){0,3}(?:tests?|test\s+cases?|specs?|assertions?)\b`
	allowed := false
	clauses(normalizeMentions(stripFences(text)), func(s string) string {
		if !allowed && s != "" {
			s = maskBans(maskBans(s, true, false), false, false)
			s = re(artifacts).ReplaceAllString(s, " ")
			allowed = matches(zh, s) || matches(en, s)
		}
		return ""
	})
	return allowed
}

func AllowsStubPlaceholder(text string) bool {
	return matches(`(?i)(?:先写|先建|先搭|先出|只需|只要|帮我搭|搭个|建个|写个|保留|允许).{0,16}(?:骨架|框架|占位|空壳|接口定义|桩|stub|scaffold|skeleton|prototype|mock|todo)|\b(?:scaffold|skeleton|placeholder|stub|prototype|mock\s+implementation|leave\s+todo|with\s+todos?)\b`, stripFences(text))
}

func HasMultiItemRequirements(text string) bool {
	s := strings.TrimSpace(stripFences(text))
	if s == "" {
		return false
	}
	return len(re(`(?:^|\n)\s*(?:\d+[.)、]|[（(]\d+[）)]|[①②③④⑤⑥⑦⑧⑨⑩]|[一二三四五六七八九十]+[、.])\s*\S+`).FindAllStringIndex(s, 2)) == 2 ||
		len(re(`(?:^|\n)\s*[-*•]\s+\S+`).FindAllStringIndex(s, 2)) == 2 ||
		matches(`(?s)(?:第一|①|1\.).{4,200}(?:第二|②|2\.)|(?:另外|同时|并且|此外|顺便|还要).{4,120}(?:以及|并且|同时|还要|另外)`, s)
}

func DetectZeroEditFalseCompletion(text string) bool {
	const noEdit = `(?i)无需(?:修改|改动|改代码)|不需要(?:修改|改动|改代码)|已经?(?:存在|实现|满足|修复|配置好)|本来就是|当前已是|只读(?:模式|权限|限制)|无法(?:写入|修改)|未修改任何文件|\b(?:no\s+(?:code\s+)?changes?\s+(?:are\s+)?(?:needed|required)|already\s+(?:implemented|fixed|present|exists|handled)|read[- ]?only|nothing\s+to\s+change)\b`
	const completed = `(?i)已经?(?:为你|帮你)?(?:全部)?(?:完成|修复|修好|修改|更新|实现|补齐|补全|解决|加上|改好)|(?:全部)?(?:改好|修好|做完|落地)了|\b(?:all\s+done|i(?:'ve|\s+have)\s+(?:completed|fixed|implemented|updated|applied|made\s+the\s+changes)|changes\s+(?:have\s+been\s+)?applied|fixed\s+the\s+(?:issue|bug))\b`
	s := strings.TrimSpace(stripFences(text))
	return s != "" && !matches(noEdit, s) && matches(completed, s)
}
