package admin

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"time"

	"github.com/zou172866/Antigravity-agy-cmd/internal/settings"
)

const reminder = `⚠️ 安装后重要提醒（默认运行在「免费版安全模式」防报错）：
   请在右侧边栏打开【agy-cmd 自动路由】面板（或点击聊天胶囊 sidecar://agy-cmd/panel/）手动确认两项设置：
   1. 自动重试次数：手动切换「不用重试 (0) / 指定次数 (当前默认 3 次) / 一直重试 (∞)」；
   2. Boost 自动接入：当前默认为「免费版（关闭 /boost 提示以防非会员报错）」，如为 Pro/Ultra 会员请手动开启 Boost 自动接入。`

func summary(s settings.Settings) string {
	scope := "智能无感触发"
	switch s.AutoRetryScope {
	case "all_failures":
		scope = "所有失败均触发"
	case "goal_only":
		scope = "仅口令触发"
	}
	retry := fmt.Sprintf("最多重试 %d 次（%s）", s.AutoRetryMax, scope)
	if s.AutoRetryMode == "off" {
		retry = "不用重试（已关闭）"
	} else if s.AutoRetryMode == "infinite" {
		retry = "一直重试直至全绿（" + scope + "）"
	}
	tier := "免费版默认"
	if s.PlanTier == "paid" {
		tier = "Pro/Ultra 会员（已关闭 /boost 自动接入）"
		if s.BoostEnabled {
			tier = "Pro/Ultra 会员（已开启 /boost 自动接入）"
		}
	}
	gate := "关闭"
	if s.GateEnabled() {
		gate = "开启"
		if !s.DeliveryTestGateEnabled {
			gate = "由严格交付模式启用"
		}
		switch problem := s.DeliveryError(); {
		case s.DeliveryTestCommand == "":
			gate += "（自动探测）"
		case problem != "":
			gate += "（自定义命令无效，需修正：" + problem + "）"
		default:
			gate += "（自定义：" + s.DeliveryTestCommand + "）"
		}
	}
	whenOn := func(on bool, label string) string {
		if on {
			return label
		}
		return "关闭"
	}
	integrity := whenOn(s.IntegrityGuardEnabled, "开启（0 额度）")
	strict := whenOn(s.StrictDeliveryMode, "开启（首次盲审 1 次，最多复审 2 次）")
	light := "关闭"
	if s.LightExecutorMode != "off" {
		light = "获批后派工"
		if s.LightExecutorMode == "auto" {
			light = "全自动一条龙"
		}
		light += "·内置 self(" + s.LightExecutorModel + ", 1x)"
	}
	source := "自动（按语言）"
	switch s.UpdateSource {
	case "official":
		source = "官方 GitHub"
	case "cn":
		source = "国内镜像优先"
	}
	extRev := s.ExternalReviewer
	if extRev == "" {
		extRev = "auto"
	}
	extEffort := "最高思考"
	switch s.ExternalReviewEffort {
	case "default":
		extEffort = "跟随设置"
	case "codex_63_ultra":
		extEffort = "Codex 6.3 Ultra"
	}
	extReviewSummary := "关闭"
	if s.ExternalReviewEnabled {
		if s.RequireExplicitSubagents {
			extReviewSummary = fmt.Sprintf("已暂停（受禁派工限制，%s·%s）", extRev, extEffort)
		} else {
			extReviewSummary = fmt.Sprintf("开启（%s·%s，新主会话）", extRev, extEffort)
		}
	}
	return fmt.Sprintf("自动重试=%s | 交付门禁=%s | 防偷懒硬护栏=%s | 严格交付模式=%s | 缺陷先复现=%s | 反过度设计=%s | 动工前复述=%s | 外部跨模型复核=%s | 套餐档位=%s | 写前计划冷审=%s | 独立盲审=%s | 轻执行=%s | 更新源=%s",
		retry, gate, integrity, strict, whenOn(s.ReproBeforeFixEnabled, "开启（新主会话）"), whenOn(s.AntiBloatGuardEnabled, "开启（新主会话）"), whenOn(s.ConfirmRequirementsEnabled, "开启（新主会话）"), extReviewSummary, tier, whenOn(s.PrePlanReviewEnabled, "开启（1x research）"), whenOn(s.FreePlanReviewEnabled, "开启（1x research）"), light, source)
}

func githubAuthenticated() bool {
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	cmd := exec.CommandContext(ctx, "gh", "auth", "status")
	cmd.Env = append(os.Environ(), "GH_PROMPT_DISABLED=1", "NO_COLOR=1")
	return cmd.Run() == nil
}

func (c *cli) hint(install bool) {
	if c.asJSON {
		return
	}
	const star = "gh api -X PUT /user/starred/zou172866/Antigravity-agy-cmd"
	if install {
		c.line("\n[agy-cmd] Antigravity 更新频繁，去 GitHub 点 Star / Watch Releases 防升级失效：\n          %s", settings.RepositoryURL)
		if githubAuthenticated() {
			c.line("[agy-cmd] 检测到已登录 GitHub CLI，也可随时在终端手动执行点 Star：\n          %s", star)
		}
	} else {
		c.line("[agy-cmd] 自检通过 · 追踪兼容性更新或点 Star：%s", settings.RepositoryURL)
		if githubAuthenticated() {
			c.line("[agy-cmd] 检测到已登录 GitHub CLI（可手动点 Star）：%s", star)
		}
	}
}
