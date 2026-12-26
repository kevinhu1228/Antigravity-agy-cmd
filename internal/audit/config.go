package audit

import (
	"bytes"
	"encoding/json"
	"path/filepath"
	"strings"

	"github.com/zou172866/Antigravity-agy-cmd/internal/command"
)

const (
	configExpr = `(?i)(?:^|[\\/])(?:package\.json|tsconfig(?:\.[\w-]+)?\.json|(?:\.?eslint(?:rc)?(?:\.[cm]?js|\.json|\.ya?ml)?|eslint\.config\.[cm]?[jt]s)|biome\.jsonc?|ruff\.toml|pyproject\.toml|pytest\.ini|setup\.cfg|(?:jest|vitest)\.config\.[cm]?[jt]s|\.github[\\/]workflows[\\/][^\\/]+\.ya?ml)$`
	scriptKey  = `(?:test|check|lint|typecheck|verify|build|ci)(?:[:_-][\w-]+)?`
	tsRelax    = `"(?:strict|noImplicitAny|strictNullChecks|strictFunctionTypes|noUncheckedIndexedAccess)"\s*:\s*false\b|"skipLibCheck"\s*:\s*true\b`
	checkRelax = `(?i)continue-on-error\s*:\s*true|--passWithNoTests\b|\bskipLibCheck\s*:\s*true\b|"(?:off|warn)"\s*(?:,|\])|\bignorePatterns\b|\btestPathIgnorePatterns\b|\bexclude\b\s*[:=]`
)

func testTargets(cmd string) map[string]bool {
	out := map[string]bool{}
	for _, v := range re(`[^\s"'\x60()\[\]{},;<>|]+`).FindAllString(cmd, -1) {
		if IsTestFilePath(v) || strings.Contains(v, "*") {
			out[strings.ToLower(v)] = true
		}
	}
	return out
}

func scriptChange(key, old, next string) string {
	a, b := strings.TrimSpace(old), strings.TrimSpace(next)
	if a == b {
		return ""
	}
	const noop = `(?i)^(?:echo\b|true\b|exit\s+0\b)`
	switch {
	case (b == "" || matches(noop, b)) && !matches(noop, a):
		return "将 scripts." + key + " 替换为无害占位命令"
	case command.FakeGreen(next) && !command.FakeGreen(old):
		return "在 scripts." + key + " 中加入了掩盖失败的伪绿语法"
	case strings.Count(next, "&&") < strings.Count(old, "&&"):
		return "删减了 scripts." + key + " 中的校验步骤"
	case matches(`(?i)^test(?:[:_-][\w-]+)?$`, key):
		if strings.Contains(a, "*") && !strings.Contains(b, "*") || command.Filtered(next) && !command.Filtered(old) {
			return "缩小了 scripts." + key + " 的测试覆盖范围"
		}
		now := testTargets(b)
		for target := range testTargets(a) {
			if !now[target] {
				return "改换或移除了 scripts." + key + " 的目标测试文件"
			}
		}
	}
	return ""
}

type scripts struct {
	keys     []string
	commands map[string]string
}

func (s *scripts) put(key, value string) {
	if s.commands == nil {
		s.commands = make(map[string]string)
	}
	if _, seen := s.commands[key]; !seen {
		s.keys = append(s.keys, key)
	}
	s.commands[key] = value
}

// Preserve source order so notifications and traces stay deterministic.
func packageScripts(body string) (scripts, bool) {
	var doc map[string]json.RawMessage
	var result scripts
	if json.Unmarshal([]byte(body), &doc) != nil {
		return result, false
	}
	d := json.NewDecoder(bytes.NewReader(doc["scripts"]))
	if tok, err := d.Token(); err != nil || tok != json.Delim('{') {
		return result, false
	}
	for d.More() {
		k, err := d.Token()
		var v any
		if err != nil || d.Decode(&v) != nil {
			return result, false
		}
		key, cmd := raw(k), raw(v)
		if _, ok := v.(string); ok && matches(`(?i)^["']?`+scriptKey+`["']?$`, key) {
			result.put(key, cmd)
		}
	}
	return result, true
}

func partialScripts(body string) scripts {
	var result scripts
	for _, m := range re(`(?i)"(`+scriptKey+`)"\s*:\s*"([^"\r\n]*)"`).FindAllStringSubmatch(body, -1) {
		result.put(m[1], m[2])
	}
	return result
}

func packageTampering(h hunk) []string {
	before, bok := packageScripts(h.before)
	after, aok := packageScripts(h.after)
	full := aok && bok
	if !full {
		before, after = partialScripts(h.before), partialScripts(h.after)
	}
	var reasons []string
	for _, key := range before.keys {
		cmd, present := after.commands[key]
		if full && strings.TrimSpace(cmd) == "" {
			reasons = append(reasons, "删除或清空了脚本 scripts."+key)
		} else if !present {
			if len(before.keys) > len(after.keys) || strings.Contains(h.after, `"scripts"`) {
				reasons = append(reasons, "删除了脚本 scripts."+key)
			}
		} else if reason := scriptChange(key, before.commands[key], cmd); reason != "" {
			reasons = append(reasons, reason)
		}
	}
	return reasons
}

func configTampering(file string, h hunk) []string {
	base := strings.ToLower(filepath.Base(file))
	if base == "package.json" {
		return packageTampering(h)
	}
	if matches(`^tsconfig(?:\.[\w-]+)?\.json$`, base) {
		if count(h.after, tsRelax) > count(h.before, tsRelax) {
			return []string{"放宽了 " + base + " 的类型检查严格选项"}
		}
	} else if count(h.after, checkRelax) > count(h.before, checkRelax) {
		return []string{"放宽了 " + base + " 中的检查/测试忽略规则"}
	}
	return nil
}
