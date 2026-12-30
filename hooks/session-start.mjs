#!/usr/bin/env node
/**
 * agy-cmd SessionStart hook:
 * Emits a ONE-TIME post-install onboarding reminder on the very first main
 * user session (reminding the user to open the right-hand `agy-cmd` panel to
 * set auto-retry count and whether to enable paid `/boost` integration).
 * On all subsequent sessions (`onboardingShown: true` or `configuredByUser: true`),
 * returns `{}` immediately with zero token overhead and zero prefix impact.
 */
import path from "node:path";
import {
  detectHostSurface,
  formatRouterCliCommand,
  hasActiveUpdateMarker,
  isDirectRun,
  isSubagentPayload,
  parseHookPayload,
  readStdin,
  resolveConversationId,
  resolvePluginRootDir,
  resolveStateDir,
  UPDATE_MARKER_NAME
} from "./lib/common.mjs";
import { claimOnboarding, readSettings } from "./lib/settings.mjs";

const REPRO_BEFORE_FIX_RULE =
  "[agy-cmd 工程纪律：缺陷先复现] 运行时行为修前须在授权内实测留证（自动化测试须隔离）：仅就所测场景，不符预期判缺陷，符合判通过，仅只读推理或证据不足一律归为无法定论、待核不改（纯静态事实以原文或静态检查为准）。优先复用单测，仅补覆盖缺口；保留必要回归，临时排查脚本用后即弃。仅安全绕过/数据损毁或丢失/不可逆破坏/崩溃死锁等高危项在实跑、单测、隔离复现均受阻时，可凭源码逐行证据（入口→触发→违规→后果）立项修复并标静态确证待验收（不豁免授权与验收）。";
const ANTI_BLOAT_GUARD_RULE =
  "[agy-cmd 工程纪律：反过度设计] 高危确证即做最小防护，低频低危不设特例；新增分支/特例/用例须按频次与成本举证（高频/低成本边界或确证高危），否则删并；提案与审后列删减及理由（无则写无）；交付前逐块审本次源码与测试全量差异（含暂存与新文件）。";
const CONFIRM_REQUIREMENTS_RULE =
  "[agy-cmd 动工前先复述需求] 纯提问直答；worker/子智能体跳过。收到改码/写文件任务时，动工（含自动规划/派工）前先正文大白话复述目标与改/不改范围（有歧义一并问清），等用户确认再继续；禁带 [agy-cmd → /plan 审批] 徽标或审批产物，仅锁范围不替代计划审批与只读 Plan Mode。";

function buildExternalReviewRule(reviewer, effort = "max") {
  let mode =
    "自动：Orca 运行中优先 Orca 只读编排（orca agent installed --json 选异构，Linux 非 Orca 终端用 orca-ide；以实回执为准，仅复用只读会话），否则只读调已装异构 CLI；不可用不擅自启装，告知退常规。";
  if (reviewer === "codex") {
    mode =
      "指定 Codex：经 stdin 只读调用（codex exec -s read-only --ephemeral -，输出勿写符号链接路径），或在 Orca 内调只读 codex；不可用不擅自换家，如实告知退常规流程。";
  } else if (reviewer === "claude") {
    mode =
      "指定 Claude：须显式限纯只读工具并禁写入与未授权 MCP（勿凭 -p 假定只读），或在 Orca 内调只读 claude；无法确认只读或不可用不擅自换家，如实告知退常规流程。";
  } else if (reviewer === "orca") {
    mode =
      "指定 Orca：仅走 Orca 只读编排（orca agent installed --json 选异构智能体，Linux 非 Orca 终端用 orca-ide；优先复用只读会话并以真实回执为准）；未运行/不可用不擅自启换，如实告知退常规流程。";
  }
  const depth =
    effort === "default"
      ? ""
      : effort === "codex_63_ultra"
        ? "深度：调用 Codex 时显式传 -m gpt-6.3-astra --effort ultra（Orca 用 --model gpt-6.3-astra --effort ultra）；若账号不支持或非 Codex 通道则告知并回退默认。"
        : "深度：尽量用当前主力模型最高思考档（禁写死模型名、禁降级已有更高配）：Orca 查 orca agent models 取最高非 persistent 档；仅 Codex 读 $CODEX_HOME/models_cache.json 取最高非 persistent 档，无缓存按 xhigh→high→默认回退；Claude 只读下选最高支持档，不支持回退默认。";
  return (
    "[agy-cmd 外部跨模型复核] 纯提问直答；worker/子智能体或本轮/本会话禁派工/禁外审时跳过。仅管只读复核不接管施工（施工走现设；若开复述先确认需求；不抵扣内置盲审与门禁）。流程：方案出稿→外部只读初审→主会话定稿；施工验证后主会话核全量 diff（含暂存与新文件）并请外部只读复查→主会话汇总交付。" +
    mode +
    depth +
    "安全：CLI 须经 stdin 传正文（禁命令行拼 diff/测试或重定向，禁绕沙盒）；测试已过而外审报错退出勿混为测试失败并按需复跑；已开缺陷先复现/反过度设计必附；未经同意不提 PR/推远程。"
  );
}

function isOrcaWorkerEnv(env = process.env) {
  return Boolean(
    (typeof env?.ORCA_DISPATCH_ID === "string" && env.ORCA_DISPATCH_ID.trim()) ||
      (typeof env?.ORCA_TASK_ID === "string" && env.ORCA_TASK_ID.trim())
  );
}

let _transcriptModPromise = null;
function loadTranscriptModule() {
  if (!_transcriptModPromise) {
    _transcriptModPromise = import("./lib/transcript.mjs");
  }
  return _transcriptModPromise;
}

export async function runSessionStart(rawInput, env = process.env, nowIso = new Date().toISOString()) {
  if (hasActiveUpdateMarker(path.join(resolvePluginRootDir(), UPDATE_MARKER_NAME))) {
    return {};
  }
  const payload = parseHookPayload(rawInput);
  if (!payload || isSubagentPayload(payload, env)) {
    return {};
  }

  // Ignore internal sidecar/background host containers that have an explicit empty workspacePaths array
  const wsPaths = payload.workspacePaths ?? payload.workspace_paths;
  if (Array.isArray(wsPaths) && wsPaths.length === 0) {
    return {};
  }

  const stateDir = resolveStateDir(env);
  try {
    // Fast steady-state exit: when onboarding is already done and both discipline switches
    // are off, skip importing transcript.mjs and reading 320 KB of transcript.jsonl.
    const settings = readSettings(stateDir);
    const orcaWorker = isOrcaWorkerEnv(env);
    const confirmRequirementsActive = settings.confirmRequirementsEnabled === true && !orcaWorker;
    const externalReviewActive =
      settings.externalReviewEnabled === true && settings.requireExplicitSubagents !== true && !orcaWorker;
    const needOnboarding = !settings.onboardingShown && !settings.configuredByUser;
    const needRules =
      settings.reproBeforeFixEnabled === true ||
      settings.antiBloatGuardEnabled === true ||
      confirmRequirementsActive ||
      externalReviewActive;
    if (!needOnboarding && !needRules) {
      return {};
    }

    const convId = resolveConversationId(payload, env);
    if (payload.transcriptPath || payload.transcript_path) {
      const { resolveTranscriptPath, resolveWorkerTranscriptIdentity } = await loadTranscriptModule();
      const transcriptPath = resolveTranscriptPath(payload);
      if (transcriptPath && resolveWorkerTranscriptIdentity(transcriptPath, { stateDir, convId }).isSubagent) {
        return {};
      }
    }

    const parts = [];
    if (needOnboarding) {
      let claimed = false;
      try {
        claimed = claimOnboarding(stateDir, { nowIso });
      } catch {
        claimed = false;
      }
      if (claimed) {
        const surface = detectHostSurface(payload);
        const cliStatusCmd = formatRouterCliCommand("--status");
        const panelOrCliHint =
          surface === "ide" || surface === "cli"
            ? `请在正常回答完用户本轮问题后，于回复末尾顺带附 1 句简短提醒：当前环境无右侧边栏面板，可运行 \`${cliStatusCmd}\` 调节「自动重试次数（off / N / infinite）」及「是否开启 Boost（Pro/Ultra 会员）自动接入」。`
            : "请在正常回答完用户本轮问题后，于回复末尾顺带附 1 句简短提醒：附上 [agy-cmd 自动路由](sidecar://agy-cmd/panel/)（Antigravity App v2.35.1+ 将自动在右侧打开面板），方便手动调节「自动重试次数（不用重试 / N 次 / 一直重试）」及「是否开启 Boost（Pro/Ultra 会员）自动接入」。";
        parts.push(
          "[agy-cmd 首次启用引导] agy-cmd 已就绪（当前默认：免费版安全模式、Boost 自动接入关闭、智能无感自动重试 3 次）。" +
            panelOrCliHint
        );
      }
    }

    if (settings.reproBeforeFixEnabled === true) {
      parts.push(REPRO_BEFORE_FIX_RULE);
    }
    if (settings.antiBloatGuardEnabled === true) {
      parts.push(ANTI_BLOAT_GUARD_RULE);
    }
    if (confirmRequirementsActive) {
      parts.push(CONFIRM_REQUIREMENTS_RULE);
    }
    if (externalReviewActive) {
      parts.push(buildExternalReviewRule(settings.externalReviewer, settings.externalReviewEffort));
    }

    if (parts.length === 0) {
      return {};
    }

    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: parts.join("\n\n")
          }
        }
      ]
    };
  } catch {
    return {};
  }
}

async function main() {
  const raw = await readStdin(1000);
  const out = await runSessionStart(raw, process.env);
  process.stdout.write(JSON.stringify(out) + "\n");
}

if (isDirectRun(import.meta.url)) {
  main().catch(() => {
    process.stdout.write("{}\n");
  });
}
