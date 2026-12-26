package admin

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	assets "github.com/zou172866/Antigravity-agy-cmd"
	"github.com/zou172866/Antigravity-agy-cmd/internal/fsx"
	"github.com/zou172866/Antigravity-agy-cmd/internal/update"
)

const frontmatter = `---
trigger: always_on
description: "Auto-route Antigravity native tools and tier-safe lifecycle guards."
---

`

func symlink(path string) bool {
	info, err := os.Lstat(path)
	return err == nil && info.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0
}

func safeRel(rel string) bool {
	return rel != "." && fs.ValidPath(rel) && filepath.IsLocal(filepath.FromSlash(rel)) && !strings.ContainsAny(rel, "\\:\x00")
}

// Receipt keys are data, not authorities to traverse links or escape the
// standalone skill. Both overwrites and removal of retired files use this guard.
func destination(root, rel string) (string, error) {
	if !safeRel(rel) || symlink(root) {
		return "", fmt.Errorf("独立 Skill 路径无效：%s", rel)
	}
	path := root
	for _, part := range strings.Split(rel, "/") {
		path = filepath.Join(path, part)
		if symlink(path) {
			return "", fmt.Errorf("独立 Skill 文件是符号链接，拒绝覆盖：%s", path)
		}
	}
	return path, nil
}

func walkFiles(src fs.FS, fn func(rel string) error) error {
	return fs.WalkDir(src, ".", func(rel string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if d.Name() == ".git" || d.Name() == "__pycache__" {
				return fs.SkipDir
			}
			return nil
		}
		if !d.Type().IsRegular() || strings.HasSuffix(rel, ".pyc") || strings.HasSuffix(rel, ".pyo") {
			return nil
		}
		if !safeRel(rel) {
			return fmt.Errorf("无效文件路径：%s", rel)
		}
		return fn(rel)
	})
}

func (c *cli) skillSource() (fs.FS, string) {
	if c.root != "" {
		source := filepath.Join(c.root, "skills", pluginName)
		if isFile(filepath.Join(source, "SKILL.md")) {
			return os.DirFS(source), source
		}
	}
	embedded, _ := fs.Sub(assets.Files, "skills/agy-cmd")
	return embedded, ""
}

func (c *cli) withSkillLock(fn func() error) error {
	parent := filepath.Dir(c.skill)
	if symlink(parent) {
		return fmt.Errorf("独立 Skill 目录是符号链接，拒绝覆盖：%s", parent)
	}
	lock := filepath.Join(parent, "."+pluginName+"-update.lock")
	wait := 10 * time.Second
	if ms, err := strconv.ParseInt(os.Getenv("AGY_CMD_UPDATE_LOCK_WAIT_MS"), 10, 32); err == nil && ms >= 0 {
		wait = time.Duration(ms) * time.Millisecond
	}
	return fsx.WithLock(lock, wait, 2*time.Second, fn)
}

func digest(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func (c *cli) receipt() map[string]string {
	receipt := map[string]string{}
	raw, _ := readObject(filepath.Join(c.cfg, receiptName))
	for rel, value := range raw {
		hash, ok := value.(string)
		if !ok || !safeRel(rel) {
			continue
		}
		hash = strings.ToLower(strings.TrimSpace(hash))
		if len(hash) == 64 {
			receipt[rel] = hash
		}
	}
	return receipt
}

func matchesReceipt(path, digestHex string) bool {
	if digestHex == "" {
		return false
	}
	st, err := os.Lstat(path)
	if err != nil || !st.Mode().IsRegular() {
		return false
	}
	data, err := os.ReadFile(path)
	return err == nil && digest(data) == digestHex
}

func skillData(src fs.FS, rel string, native bool) ([]byte, error) {
	data, err := fs.ReadFile(src, rel)
	if err != nil {
		return nil, err
	}
	if native && (rel == "SKILL.md" || rel == "references/cli-config.md") {
		data = assets.NativeGuide(data, fsx.NativeRel())
	}
	return data, nil
}

// A standalone install must survive deletion of the extracted package.
// Copy the same binary once and include its hash in the normal receipt. Never
// replace an in-use image with an identical one (including a self reinstall).
func (c *cli) copyProgram(exe string, next map[string]string) error {
	rel := fsx.NativeRel()
	path, err := destination(c.skill, rel)
	if err != nil {
		return err
	}
	data, err := os.ReadFile(exe)
	if err != nil {
		return err
	}
	hash := digest(data)
	if !matchesReceipt(path, hash) {
		if err := fsx.WriteExecutable(path, data); err != nil {
			return err
		}
	} else if runtime.GOOS != "windows" {
		if err := os.Chmod(path, 0700); err != nil {
			return err
		}
	}
	next[rel] = hash
	return nil
}

func (c *cli) syncSkill(src fs.FS) error {
	prior := c.receipt()
	next := map[string]string{}
	exe := fsx.NativeProgram(c.root)
	if exe == "" {
		for _, rel := range []string{"hooks/agy-cmd", "hooks/agy-cmd.exe"} {
			if prior[rel] != "" || exists(filepath.Join(c.skill, filepath.FromSlash(rel))) {
				return fmt.Errorf("目标为原生独立 Skill，请使用匹配系统的完整平台包")
			}
		}
	} else {
		if err := c.copyProgram(exe, next); err != nil {
			return err
		}
	}
	err := walkFiles(src, func(rel string) error {
		path, err := destination(c.skill, rel)
		if err != nil {
			return err
		}
		data, err := skillData(src, rel, exe != "")
		if err != nil {
			return err
		}
		if !bytes.Contains(data, []byte{0}) {
			data = []byte(normalizeLF(string(data)))
		}
		if err := fsx.WriteAtomic(path, data); err != nil {
			return err
		}
		next[rel] = digest(data)
		return nil
	})
	if err != nil {
		return err
	}
	for rel, hash := range prior {
		if _, ok := next[rel]; ok || rel == ".gitignore" {
			continue
		}
		path, err := destination(c.skill, rel)
		if err != nil || !matchesReceipt(path, hash) {
			continue
		}
		renamed := false
		for current := range next {
			if strings.EqualFold(rel, current) && same(path, filepath.Join(c.skill, filepath.FromSlash(current))) {
				renamed = true
				break
			}
		}
		if !renamed {
			if err := os.Remove(path); err != nil {
				return err
			}
		}
	}
	return saveJSON(filepath.Join(c.cfg, receiptName), next)
}

func (c *cli) installStandalone() int {
	src, source := c.skillSource()
	var synced any
	if !same(source, c.skill) {
		if exists(filepath.Join(c.skill, ".git")) {
			return c.transactionError("gitCheckout", fmt.Errorf("独立 Skill 目录位于 Git 仓库中，拒绝覆盖：%s", c.skill))
		}
		if err := c.withSkillLock(func() error { return c.syncSkill(src) }); err != nil {
			return c.transactionError("pathConflict", err)
		}
		synced = c.skill
	}
	if err := fsx.WriteAtomic(c.standaloneRule, []byte(frontmatter+assets.Rules)); err != nil {
		return c.fail(err)
	}
	c.line("已启用全局常驻自动路由规则（独立模式）：%s", c.standaloneRule)
	if synced != nil {
		c.line("已同步桌面端 Skill 目录：%s", c.skill)
	}
	c.hint(true)
	return c.result(0, object{"ok": true, "mode": "standalone", "enabled": true, "rulePath": c.standaloneRule, "syncedSkillDir": synced})
}

func (c *cli) inspectSkill() []string {
	var issues []string
	if st, err := os.Stat(c.skill); err != nil || !st.IsDir() {
		return []string{"缺少独立 Skill 目录：" + c.skill}
	}
	src, source := c.skillSource()
	exe := fsx.NativeProgram(c.root)
	if exe != "" {
		target, err := destination(c.skill, fsx.NativeRel())
		if err != nil || !safeRegular(target) {
			issues = append(issues, "缺少独立 Skill 的原生程序："+fsx.NativeRel())
		} else if !same(exe, target) {
			data, readErr := os.ReadFile(exe)
			if readErr != nil || !matchesReceipt(target, digest(data)) {
				issues = append(issues, "独立 Skill 的原生程序与当前版本存在漂移："+target)
			}
		}
	}
	if same(source, c.skill) {
		for _, rel := range update.Bundle(c.root).StandaloneSkillFiles {
			path, err := destination(c.skill, rel)
			if err != nil || !safeRegular(path) {
				issues = append(issues, "缺少或为空的独立 Skill 文件："+filepath.Join(c.skill, rel))
			}
		}
		return issues
	}
	err := walkFiles(src, func(rel string) error {
		path, err := destination(c.skill, rel)
		if err != nil || !safeRegular(path) {
			issues = append(issues, "缺少独立 Skill 文件："+filepath.Join(c.skill, rel))
			return nil
		}
		want, err := skillData(src, rel, exe != "")
		if err != nil {
			return err
		}
		if got, err := os.ReadFile(path); err != nil || !sameBytes(want, got) {
			issues = append(issues, "独立 Skill 文件与当前版本存在漂移："+path)
		}
		return nil
	})
	if err != nil {
		issues = append(issues, err.Error())
	}
	return issues
}

type migration struct {
	backup string
	files  []string
}

// Move the *whole* verified standalone directory first. A crash while
// pruning identical, receipted files leaves the user's work in backups.
// Never recurse through links, and never delete an unreceipted file.
func (c *cli) migrateSkill() (*migration, error) {
	target := filepath.Join(c.plugin, "skills", pluginName)
	md := filepath.Join(c.skill, "SKILL.md")
	if !isFile(md) || !isFile(filepath.Join(target, "SKILL.md")) || same(target, c.skill) {
		return nil, nil
	}
	var result *migration
	err := c.withSkillLock(func() error {
		if !isFile(md) {
			return nil
		}
		result = &migration{}
		receipt := filepath.Join(c.cfg, receiptName)
		if symlink(c.skill) {
			if err := os.Remove(c.skill); err != nil {
				return err
			}
		} else {
			if exists(filepath.Join(c.skill, ".git")) {
				return fmt.Errorf("独立 Skill 目录位于 Git 仓库中，拒绝清理：%s", c.skill)
			}
			backups := filepath.Join(c.cfg, "backups")
			if symlink(backups) {
				return fmt.Errorf("备份目录是符号链接：%s", backups)
			}
			if err := os.MkdirAll(backups, 0700); err != nil {
				return err
			}
			backup := filepath.Join(backups, "agy-cmd-legacy-skill-"+time.Now().UTC().Format("20060102-150405"))
			for i, base := 1, backup; exists(backup); i++ {
				backup = fmt.Sprintf("%s-%d", base, i)
			}
			prior := c.receipt()
			if err := os.Rename(c.skill, backup); err != nil {
				return err
			}
			result.backup = backup
			if err := result.prune(prior); err != nil {
				return fmt.Errorf("保留独立 Skill 备份 %s：%w", backup, err)
			}
		}
		if err := os.Remove(receipt); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		return nil
	})
	return result, err
}

func (m *migration) prune(prior map[string]string) error {
	var dirs []string
	err := filepath.WalkDir(m.backup, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			dirs = append(dirs, path)
			return nil
		}
		rel, err := filepath.Rel(m.backup, path)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		if d.Type().IsRegular() && matchesReceipt(path, prior[rel]) {
			// A Windows parent installer can still be executing this image
			// after the directory moved. Keep it in the reported backup.
			if err := os.Remove(path); rel != fsx.NativeRel() || !fsx.WindowsSharingError(err) {
				return err
			}
		}
		m.files = append(m.files, rel)
		return nil
	})
	if err != nil {
		return err
	}
	slices.Reverse(dirs)
	for _, dir := range dirs {
		_ = os.Remove(dir)
	} // only empty directories
	if !exists(m.backup) {
		m.backup = ""
	}
	sort.Strings(m.files)
	return nil
}
