package admin

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"sync"

	"github.com/zou172866/Antigravity-agy-cmd/internal/update"
)

func markerIssues(root string) []string {
	path := filepath.Join(root, update.MarkerName)
	status, _ := update.MarkerStatus(root)
	switch status {
	case "active":
		return []string{"插件正在更新中，暂不建议修改或重载：" + path}
	case "interrupted", "recovery":
		return []string{"检测到未完成或待恢复的插件更新标记（可运行 --install 自动恢复）：" + path}
	case "pathConflict":
		return []string{"更新标记文件异常：" + path}
	}
	return nil
}

func verifier(root string) []string {
	file := filepath.Join(root, "agents", "cmd-verifier.md")
	if !exists(file) {
		return nil
	}
	if symlink(file) {
		return []string{"无法读取独立复核角色：" + file}
	}
	data, err := os.ReadFile(file)
	if err != nil {
		return []string{"无法读取独立复核角色：" + file}
	}
	if !update.ValidVerifier(string(data)) {
		return []string{"独立复核角色的只读工具或权限配置无效：" + file}
	}
	return nil
}

func pluginManifest(root string) (object, error) {
	file := filepath.Join(root, "plugin.json")
	if !safeRegular(file) {
		return nil, fmt.Errorf("缺少核心运行文件：%s", file)
	}
	manifest, err := readObject(file)
	if err != nil || manifest["name"] != pluginName {
		return nil, fmt.Errorf("插件清单 JSON 无效：%s", file)
	}
	return manifest, nil
}

func checkRequired(root string) []string {
	manifest, err := pluginManifest(root)
	if err != nil {
		return []string{err.Error()}
	}
	if _, ok := manifest["version"]; !ok {
		return nil
	}
	var issues []string
	for _, rel := range update.Bundle(root).RequiredFiles {
		path := filepath.Join(root, filepath.FromSlash(rel))
		if !safeRegular(path) {
			issues = append(issues, "缺少或为空的核心运行文件："+path)
		}
	}
	return issues
}

func checkSidecar(root string) []string {
	dir := filepath.Join(root, "sidecars", "panel")
	var joined strings.Builder
	for _, name := range []string{"server.mjs", "server-runtime.mjs", "api-handler.mjs", "version-check.mjs", "version-update.mjs"} {
		if data, err := os.ReadFile(filepath.Join(dir, name)); err == nil {
			joined.Write(data)
			joined.WriteByte('\n')
		}
	}
	var issues []string
	for _, name := range []string{"sidecar.json", "server.mjs", "index.html", "server-runtime.mjs", "bundle-manifest.json", "api-handler.mjs", "host-liveness.mjs", "manifest-signature.mjs", "version-check.mjs", "update-archive.mjs", "version-update.mjs"} {
		path := filepath.Join(dir, name)
		if (name == "sidecar.json" || name == "server.mjs" || name == "index.html" || strings.Contains(joined.String(), name)) && !isFile(path) {
			issues = append(issues, "缺少右侧边栏面板文件："+path)
		}
	}
	if native := update.NativePath(root); exists(native) {
		path := filepath.Join(dir, "sidecar.json")
		spec, _ := readObject(path)
		cmd, _ := spec["command"].(string)
		if !update.ValidPanelUI(spec) {
			issues = append(issues, "右侧边栏面板配置缺失或无效："+path)
		}
		if !filepath.IsAbs(cmd) || !same(cmd, native) || !reflect.DeepEqual(spec["args"], []any{"panel"}) {
			issues = append(issues, "右侧边栏面板启动命令存在漂移："+path)
		}
	}
	return issues
}

func inside(base, path string) bool {
	root, err := canonical(base)
	if err != nil {
		return false
	}
	target, err := canonical(path)
	if err != nil {
		return false
	}
	rel, err := filepath.Rel(root, target)
	return err == nil && rel != "." && filepath.IsLocal(rel)
}

var legacyHookPaths = sync.OnceValue(func() []*regexp.Regexp {
	return []*regexp.Regexp{
		regexp.MustCompile(`s0=/([A-Za-z0-9_.-]+)/\.source;s1=/([A-Za-z0-9_.-]+\.(?:m?js|cjs))/\.source`),
		regexp.MustCompile(`\br\s*=\s*['"](\.?/?hooks/[A-Za-z0-9_./-]+\.(?:m?js|cjs))['"]`),
	}
})

func unquote(path string) string {
	if len(path) >= 2 && path[0] == '\'' && path[len(path)-1] == '\'' {
		return strings.ReplaceAll(path[1:len(path)-1], `'\''`, "'")
	}
	return strings.Trim(path, `"`)
}

func commandIssues(root, cmd, event, name string) []string {
	hooks := filepath.Join(root, "hooks")
	expectedBoot := filepath.Join(hooks, "bootstrap.mjs")
	var issues []string
	missing := func(path string) {
		issues = append(issues, fmt.Sprintf("钩子 %s 引用的脚本不存在：%s", name, real(path)))
	}
	if !inside(root, hooks) {
		return []string{fmt.Sprintf("钩子 %s 引用的引导脚本不存在或越界：%s", name, real(expectedBoot))}
	}
	if native := update.NativePath(root); exists(native) || strings.HasSuffix(cmd, " hook "+event) {
		path := unquote(strings.TrimSuffix(cmd, " hook "+event))
		if !strings.HasSuffix(cmd, " hook "+event) || !filepath.IsAbs(path) || !same(path, native) || !inside(hooks, path) || !safeRegular(native) {
			issues = append(issues, fmt.Sprintf("钩子 %s 引用的原生程序不存在或越界：%s", name, path))
		}
		return issues
	}
	if strings.HasPrefix(cmd, "node ") {
		prefix, script, ok := strings.Cut(cmd, " "+event+" ")
		if ok && strings.HasSuffix(script, ".mjs") {
			boot := expectedBoot
			if !strings.HasPrefix(cmd, "node -e ") {
				boot = unquote(strings.TrimSpace(strings.TrimPrefix(prefix, "node ")))
			}
			if !same(boot, expectedBoot) || !inside(hooks, boot) || !isFile(boot) {
				issues = append(issues, fmt.Sprintf("钩子 %s 引用的引导脚本不存在或越界：%s", name, real(boot)))
			}
			path := filepath.Join(hooks, script)
			if !inside(hooks, path) || !isFile(path) || same(path, expectedBoot) {
				missing(path)
			}
			return issues
		}
	}
	// Historical bundles may reference an inline path or a relative script.
	var paths []string
	for _, pattern := range legacyHookPaths() {
		for _, match := range pattern.FindAllStringSubmatch(cmd, -1) {
			paths = append(paths, filepath.Join(match[1:]...))
		}
	}
	if len(paths) == 0 {
		for _, raw := range strings.Fields(cmd) {
			path := unquote(raw)
			if strings.HasPrefix(path, "./") || strings.HasPrefix(path, `.\`) {
				paths = append(paths, path)
			}
		}
	}
	for _, rel := range paths {
		path := filepath.Join(root, rel)
		if !inside(root, path) || !isFile(path) {
			missing(path)
		}
	}
	return issues
}

func checkHooks(root string) []string {
	path := filepath.Join(root, "hooks.json")
	if !isFile(path) {
		return []string{"缺少钩子配置文件：" + path}
	}
	doc, err := readObject(path)
	if err != nil {
		return []string{fmt.Sprintf("钩子配置文件 JSON 无效（%s）：%v", path, err)}
	}
	if len(doc) == 0 {
		return []string{"钩子配置文件为空或格式无效：" + path}
	}
	var issues []string
	seen := map[string]bool{}
	for name, raw := range doc {
		spec, ok := raw.(object)
		if !ok || spec["enabled"] == false {
			continue
		}
		for _, event := range []string{"PreToolUse", "PostToolUse", "SessionStart", "PreInvocation", "Stop"} {
			entries, _ := spec[event].([]any)
			if _, ok := spec[event]; ok && event == "PreToolUse" && len(entries) == 0 {
				issues = append(issues, "PreToolUse 配置格式无效（"+name+"）")
			}
			for _, entry := range entries {
				group, _ := entry.(object)
				handlers := []any{group}
				if event == "PreToolUse" || event == "PostToolUse" {
					handlers, _ = group["hooks"].([]any)
				} else if _, ok := group["matcher"]; ok {
					issues = append(issues, event+" 应为平铺 handler 数组，不应包含 matcher（"+name+"）")
				}
				for _, raw := range handlers {
					handler, _ := raw.(object)
					cmd, _ := handler["command"].(string)
					if cmd == "" {
						continue
					}
					seen[event] = true
					for _, msg := range commandIssues(root, cmd, event, name) {
						if !slices.Contains(issues, msg) {
							issues = append(issues, msg)
						}
					}
				}
			}
		}
	}
	required := []string{"PostToolUse", "PreInvocation", "Stop"}
	if exists(update.NativePath(root)) {
		required = append(required, "SessionStart", "PreToolUse")
	}
	for _, event := range required {
		if !seen[event] {
			issues = append(issues, "钩子配置缺少有效的 "+event+" 处理器："+path)
		}
	}
	return issues
}

func sameJSON(a, b []byte) bool {
	var x, y object
	return json.Unmarshal(a, &x) == nil && json.Unmarshal(b, &y) == nil && x != nil && reflect.DeepEqual(x, y)
}

func (c *cli) bundleDrift() []string {
	if !c.hasSource() || same(c.root, c.plugin) {
		return nil
	}
	manifest, err := readObject(filepath.Join(c.plugin, "plugin.json"))
	if err != nil || manifest["version"] == nil {
		return nil
	}
	var issues []string
	compare := func(rel string) {
		src, installed := filepath.Join(c.root, rel), filepath.Join(c.plugin, rel)
		source, err := os.ReadFile(src)
		if err != nil {
			issues = append(issues, err.Error())
			return
		}
		if !inside(c.plugin, installed) || !isFile(installed) {
			issues = append(issues, "缺少插件运行文件："+installed)
			return
		}
		target, err := os.ReadFile(installed)
		if err != nil {
			issues = append(issues, err.Error())
			return
		}
		if sameBytes(source, target) {
			return
		}
		// A pinned handler may name the logical path or its canonical real path.
		for _, root := range []string{c.plugin, real(c.plugin)} {
			if rel == "hooks.json" && sameJSON(update.PinHooks(source, root), target) {
				return
			}
			if rel == "sidecars/panel/sidecar.json" && sameJSON(update.PinSidecar(source, root), target) {
				return
			}
		}
		issues = append(issues, "插件运行文件与源码仓库存在漂移："+installed)
	}
	for _, name := range []string{"plugin.json", "hooks.json", "package.json"} {
		if isFile(filepath.Join(c.root, name)) {
			compare(name)
		}
	}
	for _, name := range []string{"assets", "hooks", "sidecars", "skills"} {
		err := walkFiles(os.DirFS(filepath.Join(c.root, name)), func(rel string) error { compare(name + "/" + rel); return nil })
		if err != nil {
			issues = append(issues, err.Error())
		}
	}
	return issues
}
