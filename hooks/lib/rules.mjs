import { CONTROL_CHAR_RE, normalizeSettings } from "./settings.mjs";

export const REPRO_BEFORE_FIX_RULE =
  "[agy-cmd 缺陷先复现] 发现的bug必须在隔离环境中测试实证，有证据再报告。";

export const ANTI_BLOAT_GUARD_RULE =
  "[agy-cmd 反过度设计] 优先复用现有测试，不给低频低危场景堆特例；新增分支和用例要有明确依据，否则删并；交付前逐块复核全量改动并说明删减点。";

export const CONFIRM_REQUIREMENTS_RULE =
  "[agy-cmd 动工前先复述需求] 收到任务可先用只读工具翻看代码，但在正式改文件或发起派工/外审前，先用大白话复述你理解的用户需求，目标，改/不改范围，等用户确认再继续。";

export const PLAIN_EXPLAIN_RULE =
  "[agy-cmd 大白话回复] 思考、排查、写码与验证保持完整专业深度，仅最终回复的时候考虑用户宝宝可能听不懂。";

const REVIEWER_LABELS = Object.freeze({
  auto: "自动探测",
  codex: "Codex",
  claude: "Claude",
  orca: "Orca"
});

const EFFORT_LABELS = Object.freeze({
  max: "尽量最高思考",
  default: "跟随默认",
  codex_63_ultra: "Codex 6.3 Ultra"
});

function formatExternalReviewRule(s) {
  let channel = "";
  if (s.externalReviewer === "custom") {
    const custom = typeof s.externalReviewerCustom === "string" ? s.externalReviewerCustom.trim() : "";
    if (!custom || CONTROL_CHAR_RE.test(custom)) return "";
    channel = `自定义偏好：${custom}`;
  } else {
    const toolLabel = REVIEWER_LABELS[s.externalReviewer] || REVIEWER_LABELS.auto;
    const effortLabel = EFFORT_LABELS[s.externalReviewEffort] || EFFORT_LABELS.max;
    channel = `${toolLabel} · ${effortLabel}`;
  }
  return `[agy-cmd 外部跨模型复核] 方案初稿与改后验证时，请外部模型复核（通道：${channel}）；支持只读初审，改后终审或缺陷复现须在隔离 worktree（可附临时分支）或独立副本内实证测试（禁碰主工作区与本机配置，测完清理）；已开启的「缺陷先复现」「反过度设计」须按原话一并传给外部模型作审核与提议标准，主会话复核验收；纯问答、禁派工/外审或子任务跳过，不可用如实说明。详见 skills/agy-cmd/references/external-review.md。`;
}

function formatLightExecutorRule(s) {
  if (s.lightExecutorModel === "same_low") {
    return '[agy-cmd 强规划·轻执行] 方案确认（开外审则外审过关）且允许派工、非只读时，直接用 invoke_subagent(TypeName="self", Workspace="inherit", Model=<当前模型同系列可用的 Low 档>) 派内置轻量模型写码跑测，主会话核对全量改动并验收；子任务禁再派工。找不到匹配 Low 档则主会话完成并说明，禁原样传 same_low。';
  }
  return `[agy-cmd 强规划·轻执行] 方案确认（开外审则外审过关）且允许派工、非只读时，直接用 invoke_subagent(TypeName="self", Workspace="inherit", Model="${s.lightExecutorModel}") 派内置轻量模型写码跑测，主会话核对全量改动并验收；子任务禁再派工。`;
}

export function buildExternalReviewRule(settings) {
  return formatExternalReviewRule(normalizeSettings(settings));
}

export function buildLightExecutorRule(settings) {
  return formatLightExecutorRule(normalizeSettings(settings));
}

export function buildSessionStartRules(settings) {
  const s = normalizeSettings(settings);
  const rules = [];
  if (s.reproBeforeFixEnabled) rules.push(REPRO_BEFORE_FIX_RULE);
  if (s.antiBloatGuardEnabled) rules.push(ANTI_BLOAT_GUARD_RULE);
  if (s.confirmRequirementsEnabled) rules.push(CONFIRM_REQUIREMENTS_RULE);
  if (s.externalReviewEnabled) {
    const extRule = formatExternalReviewRule(s);
    if (extRule) rules.push(extRule);
  }
  if (s.lightExecutorEnabled) rules.push(formatLightExecutorRule(s));
  if (s.plainExplainReminderEnabled) rules.push(PLAIN_EXPLAIN_RULE);
  return rules;
}
