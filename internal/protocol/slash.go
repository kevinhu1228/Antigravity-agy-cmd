package protocol

import (
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/zou172866/Antigravity-agy-cmd/internal/textutil"
)

func UserText(s string) string {
	if !strings.Contains(s, "<") {
		return strings.TrimSpace(s)
	}
	if open := textutil.RE(`(?i)<USER_REQUEST>`).FindStringIndex(s); open != nil {
		body := s[open[1]:]
		if close := textutil.RE(`(?i)</USER_REQUEST>`).FindStringIndex(body); close != nil {
			return strings.TrimSpace(body[:close[0]])
		}
	}
	return strings.TrimSpace(s)
}
func Slash(s string) map[string]bool {
	found := map[string]bool{}
	for _, name := range SlashOrdered(s) {
		found[name] = true
	}
	return found
}
func SlashOrdered(s string) []string {
	found := []string{}
	if !strings.Contains(s, "/") {
		return found
	}
	for _, m := range textutil.RE(`(?i)(?:^|[\s，。！？、,;!?(\[（\x60'"「『])/(boost|goal|plan|teamwork|swarm|run-workflow|grill-me|compact|btw|browser|generative_ui)`).FindAllStringSubmatchIndex(s, -1) {
		c, _ := utf8.DecodeRuneInString(s[m[1]:])
		if m[1] == len(s) || strings.ContainsRune(" \t\n\r，。！？、,;!?) ]）\x60'\"」』:：", c) {
			name := strings.ToLower(s[m[2]:m[3]])
			if !slices.Contains(found, name) {
				found = append(found, name)
			}
		}
	}
	return found
}

type CompactIntent struct {
	Requested bool   `json:"isCompact"`
	Bare      bool   `json:"isBare"`
	Tail      string `json:"tail"`
	Continue  bool   `json:"hasContinuationAction"`
}

func Compact(s string) CompactIntent {
	var intent CompactIntent
	s = UserText(s)
	if !textutil.Match(`(?i)^/compact(?:$|\s)`, s) {
		return intent
	}
	tail := strings.TrimSpace(s[len("/compact"):])
	intent.Tail = tail
	if textutil.Match(`(?i)^(?:(?:命令|指令)\s*)?(?:有什么(?:用|作用|区别|效果|影响)|是什么(?:意思|作用|功能)?|什么意思|怎么用|如何用|干什么(?:的|用)?|用来干(?:嘛|什么)|介绍|解释|说明|用法|文档|(?:和|与|vs\.?)\s*/?\w+|\b(?:what\s+(?:is|does)|how\s+(?:does|to)|explain|meaning|usage|help)\b)`, tail) ||
		textutil.Match(`[?？]$`, tail) && textutil.Match(`(?i)吗|呢|什么|怎么|如何|为何|为什么|是否|能否|可不可以|\b(?:what|why|how|does|can|is|are|should)\b`, tail) {
		return intent
	}
	intent.Requested = true
	intent.Bare = tail == ""
	if tail == "" {
		return intent
	}
	// The companion plugin quotes instructions before its fixed resume suffix.
	if m := textutil.RE(`(?i)压缩后调用\s*ctx_resume\(\{\}\)\s*继续当前任务|call\s+ctx_resume\(\{\}\)\s+after\s+compacting\s+and\s+continue`).FindStringIndex(tail); m != nil {
		tail = strings.TrimLeft(tail[m[1]:], "，,。.!！;； \r\n\t")
	}
	intent.Continue = textutil.Match(`(?i)(?:接下来|然后|接着)\s*(?:请|帮我|直接|去|把|修|改|加|实现|跑|运行|写|补|继续)|(?:^|[;；。.!\n])\s*(?:now|then)\s+(?:add|fix|implement|run|update|write|edit|refactor|continue)\b`, tail)
	return intent
}
