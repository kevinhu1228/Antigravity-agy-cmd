package assets

import "strings"

// NativeGuide is shared by packaged skill cards and the embedded MCP guide.
// The platform bundle and the independent skill both keep the same relative
// entrypoint so these commands survive a move, migration or self update.
func NativeGuide(data []byte, exe string) []byte {
	text := string(data)
	if start := strings.Index(text, "纯 Node CLI [scripts/setup-auto-router.mjs]"); start >= 0 {
		if _, after, ok := strings.Cut(text[start:], "）"); ok {
			text = text[:start] + "原生 CLI（在插件根目录或独立 Skill 根目录运行，其他目录传绝对路径）" + after
		}
	}
	text = strings.ReplaceAll(text, "纯 Node CLI", "原生 CLI")
	return []byte(strings.ReplaceAll(text, "node scripts/setup-auto-router.mjs ", "./"+exe+" "))
}
