package settings

import (
	"fmt"

	"github.com/zou172866/Antigravity-agy-cmd/internal/command"
)

func (s Settings) GateEnabled() bool { return s.DeliveryTestGateEnabled || s.StrictDeliveryMode }

func (s Settings) DeliveryError() string {
	if s.DeliveryTestCommand == "" {
		return ""
	}
	return command.Inspect(s.DeliveryTestCommand).Error
}

func (s Settings) RetrySummary() string {
	scope := "智能判断"
	switch s.AutoRetryScope {
	case "all_failures":
		scope = "失败就重试"
	case "goal_only":
		scope = "仅口令触发"
	}
	switch s.AutoRetryMode {
	case "off":
		return "自动重试：关闭"
	case "infinite":
		return "自动重试：一直重试至全绿（" + scope + "）"
	}
	return fmt.Sprintf("自动重试：最多 %d 次（%s）", s.AutoRetryMax, scope)
}

func (s Settings) DeliverySummary() string {
	if !s.GateEnabled() {
		return "交付前测试：关闭"
	}
	label := "交付前测试：已开启 · "
	if !s.DeliveryTestGateEnabled {
		label = "交付前测试：由严格交付模式启用 · "
	}
	if s.DeliveryTestCommand == "" {
		return label + "自动探测项目测试"
	}
	if problem := s.DeliveryError(); problem != "" {
		return label + "自定义命令无效（需修正：" + problem + "）"
	}
	return label + "命令：" + s.DeliveryTestCommand
}

func (s Settings) IntegritySummary() string {
	if s.IntegrityGuardEnabled {
		return "防偷懒硬护栏：已开启（0 额度）"
	}
	return "防偷懒硬护栏：关闭"
}

func (s Settings) StrictSummary() string {
	if s.StrictDeliveryMode {
		return "严格交付模式：已开启（首次盲审 1 次，未通过最多复审 2 次）"
	}
	return "严格交付模式：关闭"
}

func (s Settings) LightSummary() string {
	if s.LightExecutorMode == "off" {
		return "强规划 · 轻执行：关闭"
	}
	mode := "获批后派工"
	if s.LightExecutorMode == "auto" {
		mode = "全自动一条龙"
	}
	model := s.LightExecutorModel
	if model == "same_low" {
		model = "本模型低思考 same_low"
	}
	return "强规划 · 轻执行：" + mode + " · " + model + "（1×）"
}

func (s Settings) PrePlanSummary() string {
	if s.PrePlanReviewEnabled {
		return "写码前计划冷审：已开启"
	}
	return "写码前计划冷审：关闭"
}

func (s Settings) ReviewSummary() string {
	if s.FreePlanReviewEnabled {
		return "完工后独立盲审：已开启"
	}
	return "完工后独立盲审：关闭"
}

func (s Settings) BoostSummary() string {
	if s.PlanTier != "paid" {
		return "免费版安全模式 · 已跳过付费指令"
	}
	if s.BoostEnabled {
		return "Pro/Ultra 会员 · /boost 自动接入：开启"
	}
	return "Pro/Ultra 会员 · /boost 自动接入：关闭"
}
