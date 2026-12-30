import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  formatRouterCliCommand,
  getUpdateMarkerStatus,
  sanitizeConversationId,
  UPDATE_MARKER_NAME
} from "../../hooks/lib/common.mjs";
import { readHostDiagnostics, resetHostDiagnostics } from "../../hooks/lib/diagnostics.mjs";
import {
  evaluateStarPrompt,
  formatDeliveryGateSummaryZh,
  formatIntegrityGuardSummaryZh,
  formatLightExecutorSummaryZh,
  formatPlanReviewSummaryZh,
  formatPrePlanReviewSummaryZh,
  formatRetrySummaryZh,
  formatStrictDeliverySummaryZh,
  getDeliveryCommandValidationError,
  readSettings,
  setStarPromptState,
  STAR_PROMPT_TERMINAL_STATES,
  updateAutoUpdateState,
  updateSettings
} from "../../hooks/lib/settings.mjs";
import { readState, withSessionLock, writeState } from "../../hooks/lib/state.mjs";
import { createVersionChecker, parseVersion, readLocalVersion } from "./version-check.mjs";

const UPDATE_WORK_PREFIX = ".agy-cmd-update-";
const UPDATE_JOURNAL_NAME = "journal.json";
const RACY_MTIME_GUARD_MS = 50;
const MAX_STAT_CACHE_ENTRIES = 16;

let _versionUpdateModulePromise = null;
function loadVersionUpdateModule() {
  if (!_versionUpdateModulePromise) {
    _versionUpdateModulePromise = import("./version-update.mjs").catch((err) => {
      _versionUpdateModulePromise = null;
      throw err;
    });
  }
  return _versionUpdateModulePromise;
}

function isSafeWorkDirName(name) {
  return (
    typeof name === "string" &&
    name.startsWith(UPDATE_WORK_PREFIX) &&
    name.length > UPDATE_WORK_PREFIX.length &&
    name.length <= 96 &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.includes("..") &&
    /^[A-Za-z0-9._-]+$/.test(name)
  );
}

function isSafeRelPosixPath(rel) {
  if (typeof rel !== "string" || !rel || rel.startsWith("/") || rel.includes("\\") || rel.includes("\0")) {
    return false;
  }
  return rel.split("/").every((part) => part && part !== "." && part !== "..");
}

function hasValidRecoveryJournal(root, marker) {
  if (!root || !isSafeWorkDirName(marker?.workDirName)) return false;
  const workDir = path.join(path.dirname(root), marker.workDirName);
  try {
    if (!fs.lstatSync(workDir).isDirectory()) return false;
    const journalPath = path.join(workDir, UPDATE_JOURNAL_NAME);
    if (!fs.lstatSync(journalPath).isFile()) return false;
    const journal = JSON.parse(fs.readFileSync(journalPath, "utf8").replace(/^\uFEFF/, ""));
    return (
      Array.isArray(journal?.orderedInstall) &&
      journal.orderedInstall.every(isSafeRelPosixPath) &&
      Array.isArray(journal.obsoleteFiles) &&
      journal.obsoleteFiles.every(isSafeRelPosixPath) &&
      (!marker.token || journal.token === marker.token)
    );
  } catch {
    return false;
  }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const NO_STORE_HEADERS = Object.freeze({
  "Cache-Control": "no-store, no-cache, must-revalidate",
  "X-Content-Type-Options": "nosniff"
});

const LOCAL_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;
const LOCAL_HTTP_ORIGIN_RE = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;
const VSCODE_WEBVIEW_RE = /^vscode-webview:\/\/[a-z0-9._-]+(?:\/.*)?$/i;
export const AUTO_UPDATE_ACK_ROUTE = "/api/auto-update-ack";
export const RESUME_NORMAL_SESSION_ROUTE = "/api/resume-normal-session";
export const RESET_DIAGNOSTICS_ROUTE = "/api/reset-diagnostics";

const STAR_PROMPT_ALLOWED_KEYS = new Set(["state"]);
const STAR_PROMPT_ALLOWED_STATES = new Set(STAR_PROMPT_TERMINAL_STATES);
const VERSION_CHECK_ALLOWED_KEYS = new Set(["mode", "fresh", "lang"]);
const PLUGIN_UPDATE_ALLOWED_KEYS = new Set(["version", "assetName", "assetUrl", "assetSha256", "lang"]);
const AUTO_UPDATE_ACK_ALLOWED_KEYS = new Set(["dismissNotice"]);
const RESUME_NORMAL_ALLOWED_KEYS = new Set(["conversationId"]);
const NON_CIRCUIT_AUTO_FAIL_REASONS = new Set([
  "gitCheckout",
  "notInstalled",
  "managedByHost",
  "busy",
  "releaseChanged",
  "unverifiedSignature"
]);

let _defaultVersionChecker = null;
let _defaultPluginUpdater = null;
let _updateInFlight = false;
let _updateRestartScheduled = false;
let _autoCycleInFlight = null;

export function isPluginUpdateInFlight() {
  return _updateInFlight;
}

export function isPluginUpdateBusy() {
  return _updateInFlight || _updateRestartScheduled;
}

export function resetUpdateRuntimeFlags() {
  _updateInFlight = false;
  _updateRestartScheduled = false;
  _autoCycleInFlight = null;
}

function parseOptionalEnvBool(raw) {
  if (raw === undefined || raw === null) return undefined;
  const s = String(raw).trim().toLowerCase();
  if (!s) return undefined;
  if (s === "1" || s === "true" || s === "yes" || s === "on") return true;
  if (s === "0" || s === "false" || s === "no" || s === "off") return false;
  return undefined;
}

export function isAutoUpdateCheckEnabled(stateDir, env = process.env, { settings = null } = {}) {
  if (parseOptionalEnvBool(env?.AGY_CMD_DISABLE_AUTO_UPDATE_CHECK) === true) {
    return false;
  }
  const envVal = parseOptionalEnvBool(env?.AGY_CMD_AUTO_UPDATE_CHECK);
  if (envVal !== undefined) return envVal;
  try {
    const resolved = settings && typeof settings === "object" ? settings : readSettings(stateDir);
    return resolved.autoUpdateCheck !== false;
  } catch {
    return true;
  }
}

export function isAutoUpdateInstallEnabled(stateDir, env = process.env, { settings = null } = {}) {
  if (!isAutoUpdateCheckEnabled(stateDir, env, { settings })) return false;
  if (parseOptionalEnvBool(env?.AGY_CMD_DISABLE_AUTO_UPDATE_INSTALL) === true) {
    return false;
  }
  const envVal = parseOptionalEnvBool(env?.AGY_CMD_AUTO_UPDATE_INSTALL);
  if (envVal !== undefined) return envVal;
  try {
    const s = settings && typeof settings === "object" ? settings : readSettings(stateDir);
    return s.autoUpdateCheck !== false && s.autoUpdateInstall === true;
  } catch {
    return false;
  }
}

export function getAutoUpdateCheckOverrideReason(env = process.env) {
  if (parseOptionalEnvBool(env?.AGY_CMD_DISABLE_AUTO_UPDATE_CHECK) === true) {
    return "env_disabled";
  }
  const envCheck = parseOptionalEnvBool(env?.AGY_CMD_AUTO_UPDATE_CHECK);
  if (envCheck === false) return "env_disabled";
  if (envCheck === true) return "env_enabled";
  return "";
}

export function getAutoUpdateInstallOverrideReason(stateDir, env = process.env, { settings = null } = {}) {
  if (getAutoUpdateCheckOverrideReason(env) === "env_disabled") {
    return "env_disabled";
  }
  if (parseOptionalEnvBool(env?.AGY_CMD_DISABLE_AUTO_UPDATE_INSTALL) === true) {
    return "env_disabled";
  }
  const envInstall = parseOptionalEnvBool(env?.AGY_CMD_AUTO_UPDATE_INSTALL);
  if (envInstall === false) {
    return "env_disabled";
  }
  if (!isAutoUpdateCheckEnabled(stateDir, env, { settings })) {
    return "check_disabled";
  }
  if (envInstall === true) {
    return "env_enabled";
  }
  return "";
}

export function getDefaultVersionChecker() {
  if (!_defaultVersionChecker) {
    _defaultVersionChecker = createVersionChecker({
      getCurrentVersion: () => readLocalVersion(),
      useStaticManifest: true
    });
  }
  return _defaultVersionChecker;
}

export function getDefaultPluginUpdater() {
  if (!_defaultPluginUpdater) {
    let resolvedUpdater = null;
    _defaultPluginUpdater = async (version, options) => {
      if (!resolvedUpdater) {
        const { createPluginUpdater } = await loadVersionUpdateModule();
        resolvedUpdater = createPluginUpdater({
          sidecarDirectory: __dirname,
          checkVersion: getDefaultVersionChecker()
        });
      }
      return resolvedUpdater(version, options);
    };
  }
  return _defaultPluginUpdater;
}

function isPlainJsonObject(val) {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function matchesSameLoopbackHostPort(headerUrlStr, hostHeader) {
  try {
    const parsed = new URL(headerUrlStr);
    if (parsed.protocol !== "http:" || !LOCAL_HTTP_ORIGIN_RE.test(parsed.origin)) {
      return false;
    }
    if (!hostHeader) {
      return false;
    }
    const hUrl = new URL(`http://${hostHeader}`);
    if (parsed.hostname.toLowerCase() !== hUrl.hostname.toLowerCase()) return false;
    const pPort = parsed.port || "80";
    const hPort = hUrl.port || "80";
    if (pPort !== hPort) return false;
    return true;
  } catch {
    return false;
  }
}

export function isAllowedLocalRequest(req) {
  if (!req?.headers) return true;
  const host = String(req.headers.host || "").trim();
  if (!host || !LOCAL_HOST_RE.test(host)) {
    return false;
  }

  const secFetchSite = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return false;
  }

  const origin = String(req.headers.origin || "").trim();
  if (origin) {
    if (!VSCODE_WEBVIEW_RE.test(origin) && !matchesSameLoopbackHostPort(origin, host)) {
      return false;
    }
  }

  const referer = String(req.headers.referer || "").trim();
  if (referer) {
    if (!VSCODE_WEBVIEW_RE.test(referer) && !matchesSameLoopbackHostPort(referer, host)) {
      return false;
    }
  }

  return true;
}

export function timingSafeEqualStr(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

const _sessionCountCache = new Map();
const _localVersionCache = new Map();

function setBoundedCache(map, key, value) {
  if (map.size >= MAX_STAT_CACHE_ENTRIES && !map.has(key)) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
  map.set(key, value);
}

export function clearPanelStatCaches() {
  _sessionCountCache.clear();
  _localVersionCache.clear();
}

function readLocalVersionCached(pluginRoot) {
  const rootKey = pluginRoot || path.resolve(__dirname, "../..");
  const manifestPath = path.join(rootKey, "plugin.json");
  try {
    const st = fs.statSync(manifestPath);
    const now = Date.now();
    const cached = _localVersionCache.get(rootKey);
    if (
      cached &&
      cached.mtimeMs === st.mtimeMs &&
      cached.size === st.size &&
      now - st.mtimeMs >= RACY_MTIME_GUARD_MS
    ) {
      return cached.version;
    }
    const version = readLocalVersion(rootKey);
    if (now - st.mtimeMs >= RACY_MTIME_GUARD_MS) {
      setBoundedCache(_localVersionCache, rootKey, { mtimeMs: st.mtimeMs, size: st.size, version });
    } else {
      _localVersionCache.delete(rootKey);
    }
    return version;
  } catch {
    _localVersionCache.delete(rootKey);
    return readLocalVersion(pluginRoot || undefined);
  }
}

export function countTrackedSessions(stateDir, { statFn = fs.statSync, readdirFn = fs.readdirSync, nowFn = Date.now } = {}) {
  try {
    const dir = path.join(stateDir, "sessions");
    const st = statFn(dir);
    if (!st || !st.isDirectory()) return 0;
    const now = nowFn();
    const useCache = statFn === fs.statSync && readdirFn === fs.readdirSync;
    if (useCache) {
      const cached = _sessionCountCache.get(dir);
      if (
        cached &&
        cached.mtimeMs === st.mtimeMs &&
        cached.ctimeMs === st.ctimeMs &&
        now - st.mtimeMs >= RACY_MTIME_GUARD_MS
      ) {
        return cached.count;
      }
    }
    const entries = readdirFn(dir);
    let count = 0;
    for (let i = 0; i < entries.length; i++) {
      if (entries[i].endsWith(".state.json")) count += 1;
    }
    if (useCache) {
      if (now - st.mtimeMs >= RACY_MTIME_GUARD_MS) {
        setBoundedCache(_sessionCountCache, dir, { mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, count });
      } else {
        _sessionCountCache.delete(dir);
      }
    }
    return count;
  } catch {
    return 0;
  }
}

const VERIFICATION_STATUS_ZH = Object.freeze({
  passed: "验证通过",
  not_run: "未运行验证",
  failed: "验证失败",
  user_exempt: "用户豁免",
  insufficient_evidence: "证据不足"
});

const EXIT_REASON_ZH = Object.freeze({
  all_green_or_no_failure: "全部通过或无失败",
  retry_inactive: "未触发自动重试",
  retry_limit_reached: "已达自动重试上限",
  no_progress_guard: "无新进展刹车放行",
  not_fully_idle: "存在运行中后台任务",
  host_rate_limit_or_runaway: "宿主限流或运行异常，已停止续跑",
  awaiting_user_input: "等待用户审批或回复",
  user_denied_tool_permission: "用户拒绝了工具权限请求",
  dangling_grill_me_missing_ask_question: "已提醒助手补发提问卡片",
  dangling_ask_already_retried: "已提醒补发提问卡片，本次不再重试",
  native_goal_active: "原生 /goal 接管",
  native_goal_ended: "原生 /goal 已结束",
  native_autonomy_active: "原生自治/Swarm 接管",
  delivery_gate_invalid_custom_command: "自定义验证命令无效",
  delivery_gate_missing_verification: "交付门禁提醒补测",
  approved_plan_missing_verification: "计划补验提醒",
  approved_plan_missing_review: "盲审真实调起补验提醒",
  strict_review_missing: "严格模式盲审补验提醒",
  review_stale_after_edit: "审后改码触发复核",
  review_verdict_rejected: "盲审未通过续跑修复",
  review_service_unavailable: "盲审服务不可用（未核实放行）",
  review_reply_unmatched: "盲审未收到匹配回执（未核实放行）",
  review_verdict_unknown: "盲审结论未识别（未核实放行）",
  review_version_unverified: "盲审版本无法核对（未核实放行）",
  review_request_unrecoverable: "原始需求无法恢复（未核实放行）",
  review_retry_exhausted: "盲审复审耗尽（未核实放行）",
  stub_placeholder_detected: "未实现空壳占位拦截",
  zero_edit_false_completion: "零改动宣称完成核验",
  auto_continue: "自动续跑修复",
  term_user_canceled: "用户手动取消"
});

function formatStopOutcomeForPanel(outcome) {
  if (!outcome || typeof outcome !== "object") return null;
  const vStatus = typeof outcome.verificationStatus === "string" ? outcome.verificationStatus : "not_run";
  const exitReason = typeof outcome.exitReason === "string" ? outcome.exitReason : String(outcome.reasonCode || "");
  return {
    decision: outcome.decision === "continue" ? "continue" : "allow",
    verificationStatus: vStatus,
    verificationStatusZh: VERIFICATION_STATUS_ZH[vStatus] || "未知",
    exitReason,
    exitReasonZh: EXIT_REASON_ZH[exitReason] || exitReason || "—",
    ts: Number(outcome.ts || 0)
  };
}

export function buildPanelStatePayload(
  stateDir,
  rawConvId = "",
  {
    markStarTriggered = true,
    pluginRoot = path.resolve(__dirname, "../.."),
    runningVersion = "",
    serverInstanceId = "",
    env = process.env
  } = {}
) {
  const settings = readSettings(stateDir);
  const starPrompt = evaluateStarPrompt(stateDir, { markTriggered: markStarTriggered, settings });
  const trackedSessions = countTrackedSessions(stateDir);
  let activeSession = null;

  if (typeof rawConvId === "string" && rawConvId.trim()) {
    const safeId = sanitizeConversationId(rawConvId.trim());
    const statePath = path.join(stateDir, "sessions", `${safeId}.state.json`);
    if (safeId && fs.existsSync(statePath)) {
      const st = readState(stateDir, safeId);
      activeSession = {
        conversationId: safeId.slice(0, 12),
        userTurnCount: st.userTurnCount || 0,
        turnAutoRetries: st.turnAutoRetries || 0,
        debugTurnStreak: st.debugTurnStreak || 0,
        swarmActive: Boolean(st.swarmActive),
        goalActive: Boolean(st.goalActive),
        lastStopOutcome: formatStopOutcomeForPanel(st.lastStopOutcome)
      };
    }
  }

  const localVersion = readLocalVersionCached(pluginRoot || undefined);
  const resolvedRunningVersion =
    typeof runningVersion === "string" && runningVersion.trim() ? runningVersion.trim() : localVersion;
  const autoState = settings.autoUpdateState || {};
  const autoUpdateNotice =
    autoState.lastAutoUpdatedVersion && (!localVersion || autoState.lastAutoUpdatedVersion === localVersion)
      ? {
          version: autoState.lastAutoUpdatedVersion,
          previousVersion: autoState.lastAutoUpdatedFrom || "",
          updatedAt: autoState.lastAutoUpdatedAt || "",
          releaseUrl: autoState.lastAutoUpdatedUrl || "",
          assetName: autoState.lastAutoUpdatedAssetName || "",
          verifiedSha256: autoState.lastAutoUpdatedSha256 || ""
        }
      : null;

  const markerPath = pluginRoot ? path.join(pluginRoot, UPDATE_MARKER_NAME) : "";
  const markerStatus = markerPath ? getUpdateMarkerStatus(markerPath) : "clean";
  const updateRecoveryNeeded = markerStatus === "recovery" || markerStatus === "interrupted";
  let updateRecoveryHasJournal = false;
  if (updateRecoveryNeeded && markerPath) {
    try {
      if (fs.lstatSync(markerPath).isFile()) {
        const parsed = JSON.parse(fs.readFileSync(markerPath, "utf8").replace(/^\uFEFF/, ""));
        updateRecoveryHasJournal = hasValidRecoveryJournal(pluginRoot, parsed);
      }
    } catch {}
  }
  const inferredConfigDir =
    pluginRoot && path.basename(path.dirname(pluginRoot)).toLowerCase() === "plugins"
      ? path.dirname(path.dirname(pluginRoot))
      : "";
  const autoUpdateCheckEffective = isAutoUpdateCheckEnabled(stateDir, env, { settings });
  const autoUpdateCheckOverrideReason = getAutoUpdateCheckOverrideReason(env);
  const autoUpdateInstallEffective = isAutoUpdateInstallEnabled(stateDir, env, { settings });
  const autoUpdateInstallOverrideReason = getAutoUpdateInstallOverrideReason(stateDir, env, { settings });

  return {
    ok: true,
    version: localVersion,
    runningVersion: resolvedRunningVersion,
    ...(typeof serverInstanceId === "string" && serverInstanceId ? { serverInstanceId } : {}),
    autoUpdateCheckEffective,
    autoUpdateCheckOverrideReason,
    autoUpdateInstallEffective,
    autoUpdateInstallOverrideReason,
    autoUpdateNotice,
    updateRecoveryNeeded,
    updateRecoveryHasJournal,
    ...(updateRecoveryNeeded && !updateRecoveryHasJournal
      ? { recoveryPluginDir: pluginRoot, recoveryConfigDir: inferredConfigDir }
      : {}),
    recoveryCliCommand: updateRecoveryHasJournal
      ? formatRouterCliCommand("--install", { pluginRoot, configDir: inferredConfigDir, env })
      : "",
    settings,
    starPrompt,
    summaryZh: formatRetrySummaryZh(settings),
    deliveryGateStatusZh: formatDeliveryGateSummaryZh(settings),
    integrityGuardStatusZh: formatIntegrityGuardSummaryZh(settings),
    strictDeliveryStatusZh: formatStrictDeliverySummaryZh(settings),
    lightExecutorStatusZh: formatLightExecutorSummaryZh(settings),
    prePlanReviewStatusZh: formatPrePlanReviewSummaryZh(settings),
    planReviewStatusZh: formatPlanReviewSummaryZh(settings),
    deliveryCommandError: getDeliveryCommandValidationError(settings),
    boostStatusZh:
      settings.planTier === "paid" && settings.boostEnabled
        ? "Pro/Ultra 会员 · /boost 自动接入：开启"
        : settings.planTier === "paid"
          ? "Pro/Ultra 会员 · /boost 自动接入：关闭"
          : "免费版安全模式 · 已跳过付费指令",
    trackedSessions,
    activeSession,
    hostDiagnostics: readHostDiagnostics(stateDir)
  };
}

export function handleStarPromptMutation(stateDir, rawData) {
  const proto = rawData && typeof rawData === "object" ? Object.getPrototypeOf(rawData) : null;
  if (
    !rawData ||
    typeof rawData !== "object" ||
    Array.isArray(rawData) ||
    (proto !== Object.prototype && proto !== null)
  ) {
    return {
      status: 400,
      body: { ok: false, error: "Request body must be a JSON object" }
    };
  }
  for (const key of Object.keys(rawData)) {
    if (!STAR_PROMPT_ALLOWED_KEYS.has(key)) {
      return {
        status: 400,
        body: { ok: false, error: `Unexpected field '${key}' in request body` }
      };
    }
  }
  const stateVal = Object.prototype.hasOwnProperty.call(rawData, "state") ? rawData.state : undefined;
  if (typeof stateVal !== "string" || !STAR_PROMPT_ALLOWED_STATES.has(stateVal)) {
    return {
      status: 400,
      body: {
        ok: false,
        error: "Invalid 'state' value: expected 'clicked', 'dismissed', or 'copied_cli'"
      }
    };
  }
  try {
    const res = setStarPromptState(stateDir, stateVal);
    if (!res.ok) {
      return {
        status: 400,
        body: { ok: false, error: res.error }
      };
    }
    return {
      status: 200,
      body: {
        ok: true,
        starPrompt: res.starPrompt,
        alreadyResolved: Boolean(res.alreadyResolved)
      }
    };
  } catch (err) {
    return {
      status: err?.statusCode || 500,
      body: {
        ok: false,
        error: err?.message || "Failed to update star prompt state",
        ...(err?.code ? { code: err.code } : {}),
        ...(err?.retryable ? { retryable: true } : {})
      }
    };
  }
}

export async function handleVersionCheck(
  rawData,
  { stateDir = "", checker = null, autoCheckEnabled = null, env = process.env } = {}
) {
  const data = rawData === undefined ? {} : rawData;
  if (!isPlainJsonObject(data)) {
    return {
      status: 400,
      body: { ok: false, error: "Request body must be a JSON object" }
    };
  }
  for (const key of Object.keys(data)) {
    if (!VERSION_CHECK_ALLOWED_KEYS.has(key)) {
      return {
        status: 400,
        body: { ok: false, error: `Unexpected field '${key}' in request body` }
      };
    }
  }
  const mode = data.mode === undefined ? "manual" : data.mode;
  if (mode !== "manual" && mode !== "auto") {
    return {
      status: 400,
      body: { ok: false, error: "Invalid 'mode' value: expected 'manual' or 'auto'" }
    };
  }
  if (data.fresh !== undefined && typeof data.fresh !== "boolean") {
    return {
      status: 400,
      body: { ok: false, error: "Field 'fresh' must be a boolean" }
    };
  }
  const allowAuto =
    typeof autoCheckEnabled === "boolean" ? autoCheckEnabled : isAutoUpdateCheckEnabled(stateDir, env);
  if (mode === "auto" && !allowAuto) {
    return {
      status: 200,
      body: {
        ok: true,
        status: "idle",
        currentVersion: readLocalVersion(),
        disabled: true
      }
    };
  }
  const resolvedChecker = checker || getDefaultVersionChecker();
  const checkOpts = { fresh: Boolean(data.fresh) };
  const savedSource = stateDir ? readSettings(stateDir)?.updateSource : "";
  if (savedSource && savedSource !== "auto") checkOpts.source = savedSource;
  if (typeof data.lang === "string" && data.lang.trim()) checkOpts.lang = data.lang.trim();
  const result = await resolvedChecker(mode, checkOpts);
  return {
    status: 200,
    body: result
  };
}

export async function handlePluginUpdate(
  rawData,
  { stateDir = "", updater = null, onUpdated = null, automatic = false, nowIso = null } = {}
) {
  if (!isPlainJsonObject(rawData)) {
    return {
      status: 400,
      body: { ok: false, error: "Request body must be a JSON object" }
    };
  }
  for (const key of Object.keys(rawData)) {
    if (!PLUGIN_UPDATE_ALLOWED_KEYS.has(key)) {
      return {
        status: 400,
        body: { ok: false, error: `Unexpected field '${key}' in request body` }
      };
    }
  }
  const parsed = typeof rawData.version === "string" ? parseVersion(rawData.version) : null;
  if (!parsed) {
    return {
      status: 400,
      body: { ok: false, error: "Invalid or missing 'version' SemVer string" }
    };
  }
  const hasAsset = Object.keys(rawData).some((key) => key !== "version" && key !== "lang");
  let expectedAsset;
  if (hasAsset) {
    const { verifiedAssetIdentity } = await loadVersionUpdateModule();
    expectedAsset = verifiedAssetIdentity(rawData, { strictNameMatch: true });
  }
  if (hasAsset && !expectedAsset) {
    return {
      status: 400,
      body: { ok: false, error: "Expected a release asset URL and SHA-256 digest, with an optional archive filename" }
    };
  }
  if (_updateInFlight) {
    return {
      status: 200,
      body: {
        ok: false,
        status: "error",
        reason: "busy",
        step: "start"
      }
    };
  }
  const resolvedUpdater = updater || getDefaultPluginUpdater();
  const updateOpts = { expectedAsset, ...(automatic ? { requireManifestSignature: true } : {}) };
  const savedUpdateSource = stateDir ? readSettings(stateDir)?.updateSource : "";
  if (savedUpdateSource) updateOpts.source = savedUpdateSource;
  if (typeof rawData.lang === "string" && rawData.lang.trim()) updateOpts.lang = rawData.lang.trim();
  let result;
  _updateInFlight = true;
  try {
    result = await resolvedUpdater(parsed.version, updateOpts);
  } finally {
    _updateInFlight = false;
  }
  if (result?.status === "updated") {
    if (stateDir) {
      const ts = typeof nowIso === "string" && nowIso.trim() ? nowIso.trim() : new Date().toISOString();
      if (automatic) {
        updateAutoUpdateState(stateDir, {
          lastAutoUpdatedVersion: result.version || parsed.version,
          lastAutoUpdatedFrom: result.previousVersion || "",
          lastAutoUpdatedAt: ts,
          lastAutoUpdatedUrl: result.releaseUrl || "",
          lastAutoUpdatedAssetName: result.verifiedAssetName || expectedAsset?.assetName || "",
          lastAutoUpdatedSha256: result.verifiedSha256 || expectedAsset?.assetSha256 || "",
          failedVersion: "",
          failedReason: "",
          failedAt: ""
        });
      } else {
        updateAutoUpdateState(stateDir, {
          lastAutoUpdatedVersion: "",
          lastAutoUpdatedFrom: "",
          lastAutoUpdatedAt: "",
          lastAutoUpdatedUrl: "",
          lastAutoUpdatedAssetName: "",
          lastAutoUpdatedSha256: "",
          failedVersion: "",
          failedReason: "",
          failedAt: ""
        });
      }
    }
    if (typeof onUpdated === "function") {
      let scheduled = true;
      _updateRestartScheduled = true;
      try {
        const ret = onUpdated(result);
        if (ret === false) {
          scheduled = false;
        }
      } catch {
        scheduled = false;
      }
      if (!scheduled) {
        _updateRestartScheduled = false;
      }
    }
  }
  return {
    status: 200,
    body: result
  };
}

export function handleAutoUpdateAck(stateDir, rawData) {
  const data = rawData === undefined ? {} : rawData;
  if (!isPlainJsonObject(data)) {
    return {
      status: 400,
      body: { ok: false, error: "Request body must be a JSON object" }
    };
  }
  for (const key of Object.keys(data)) {
    if (!AUTO_UPDATE_ACK_ALLOWED_KEYS.has(key)) {
      return {
        status: 400,
        body: { ok: false, error: `Unexpected field '${key}' in request body` }
      };
    }
  }
  if (data.dismissNotice !== undefined && data.dismissNotice !== true) {
    return {
      status: 400,
      body: { ok: false, error: "Field 'dismissNotice' must be true" }
    };
  }
  if (stateDir) {
    updateAutoUpdateState(stateDir, {
      lastAutoUpdatedVersion: "",
      lastAutoUpdatedFrom: "",
      lastAutoUpdatedAt: "",
      lastAutoUpdatedUrl: "",
      lastAutoUpdatedAssetName: "",
      lastAutoUpdatedSha256: ""
    });
  }
  return {
    status: 200,
    body: { ok: true, autoUpdateNotice: null }
  };
}

export async function runAutoUpdateCycle({
  stateDir = "",
  checker = null,
  updater = null,
  onUpdated = null,
  env = process.env,
  nowIso = null,
  currentVersion = null,
  manifestPublicKeys
} = {}) {
  if (_autoCycleInFlight) return _autoCycleInFlight;

  const task = (async () => {
    if (!isAutoUpdateCheckEnabled(stateDir, env)) {
      return { ok: true, action: "skipped", reason: "checkDisabled" };
    }
    if (!isAutoUpdateInstallEnabled(stateDir, env)) {
      return { ok: true, action: "skipped", reason: "installDisabled" };
    }
    const resolvedChecker = checker || getDefaultVersionChecker();
    const cycleSource = stateDir ? readSettings(stateDir)?.updateSource || "auto" : "auto";
    const release = await resolvedChecker("auto", { source: cycleSource });
    if (!isAutoUpdateInstallEnabled(stateDir, env)) {
      return { ok: true, action: "checked", release, autoInstallSkipped: "installDisabled" };
    }
    if (isPluginUpdateBusy()) {
      return { ok: true, action: "skipped", reason: "busy", release };
    }
    const settings = stateDir ? readSettings(stateDir) : null;
    const curVer =
      typeof currentVersion === "string" && currentVersion.trim()
        ? currentVersion.trim()
        : release?.currentVersion || readLocalVersion();
    const { evaluateAutoInstallEligibility } = await loadVersionUpdateModule();
    const eligibility = evaluateAutoInstallEligibility({
      release,
      currentVersion: curVer,
      failedVersion: settings?.autoUpdateState?.failedVersion || "",
      ...(manifestPublicKeys ? { publicKeys: manifestPublicKeys } : {})
    });
    if (!eligibility.eligible) {
      return { ok: true, action: "checked", release, autoInstallSkipped: eligibility.skipReason };
    }

    const updOut = await handlePluginUpdate(
      { version: eligibility.targetVersion, ...eligibility.expectedAsset },
      { stateDir, updater, onUpdated, automatic: true, nowIso }
    );
    const updBody = updOut?.body;
    if (updBody?.status === "updated") {
      return { ok: true, action: "updated", result: updBody };
    }
    const failReason = updBody?.reason || "install";
    if (stateDir && !NON_CIRCUIT_AUTO_FAIL_REASONS.has(failReason)) {
      const ts = typeof nowIso === "string" && nowIso.trim() ? nowIso.trim() : new Date().toISOString();
      updateAutoUpdateState(stateDir, {
        failedVersion: eligibility.targetVersion,
        failedReason: failReason,
        failedAt: ts
      });
    }
    return { ok: false, action: "failed", result: updBody };
  })().finally(() => {
    _autoCycleInFlight = null;
  });

  _autoCycleInFlight = task;
  return task;
}

export function dispatchPanelApi(
  pathname,
  rawData,
  { stateDir, defaultConvId = "", pluginRoot, runningVersion = "", serverInstanceId = "", env = process.env } = {}
) {
  const payloadOpts = (extra = {}) => ({
    ...(pluginRoot !== undefined ? { pluginRoot } : {}),
    ...(runningVersion ? { runningVersion } : {}),
    ...(serverInstanceId ? { serverInstanceId } : {}),
    env,
    ...extra
  });
  if (pathname === "/api/star-prompt") {
    return handleStarPromptMutation(stateDir, rawData);
  }

  const data =
    rawData === undefined || rawData === null
      ? {}
      : isPlainJsonObject(rawData)
        ? rawData
        : null;

  if (!data) {
    return {
      status: 400,
      body: { ok: false, error: "Request body must be a JSON object" }
    };
  }

  const rawConv = Object.hasOwn(data, "conversationId") ? data.conversationId : undefined;
  const convId =
    typeof rawConv === "string" && rawConv.trim()
      ? rawConv.trim()
      : defaultConvId;

  if (pathname === "/api/state") {
    return {
      status: 200,
      body: buildPanelStatePayload(stateDir, convId, payloadOpts())
    };
  }

  if (pathname === "/api/settings") {
    try {
      updateSettings(stateDir, data, { markConfigured: true });
      return {
        status: 200,
        body: buildPanelStatePayload(stateDir, convId, payloadOpts({ markStarTriggered: false }))
      };
    } catch (err) {
      return {
        status: err?.statusCode || 400,
        body: {
          ok: false,
          error: err?.message || "Invalid settings payload",
          ...(err?.code ? { code: err.code } : {}),
          ...(err?.retryable ? { retryable: true } : {})
        }
      };
    }
  }

  if (pathname === "/api/dismiss-onboarding") {
    try {
      updateSettings(
        stateDir,
        { configuredByUser: true, onboardingShown: true },
        { markConfigured: true }
      );
      return {
        status: 200,
        body: buildPanelStatePayload(stateDir, convId, payloadOpts({ markStarTriggered: false }))
      };
    } catch (err) {
      return {
        status: err?.statusCode || 500,
        body: {
          ok: false,
          error: err?.message || "Failed to dismiss onboarding",
          ...(err?.code ? { code: err.code } : {}),
          ...(err?.retryable ? { retryable: true } : {})
        }
      };
    }
  }

  if (pathname === RESET_DIAGNOSTICS_ROUTE) {
    for (const key of Object.keys(data)) {
      if (key !== "conversationId") {
        return {
          status: 400,
          body: { ok: false, error: `Unexpected field '${key}' in request body` }
        };
      }
    }
    if (!resetHostDiagnostics(stateDir)) {
      return {
        status: 503,
        body: { ok: false, error: "未能清零诊断计数，请稍后重试。", retryable: true }
      };
    }
    return {
      status: 200,
      body: buildPanelStatePayload(stateDir, convId, payloadOpts({ markStarTriggered: false }))
    };
  }

  if (pathname === RESUME_NORMAL_SESSION_ROUTE) {
    for (const key of Object.keys(data)) {
      if (!RESUME_NORMAL_ALLOWED_KEYS.has(key)) {
        return {
          status: 400,
          body: { ok: false, error: `Unexpected field '${key}' in request body` }
        };
      }
    }
    if (!convId) {
      return {
        status: 400,
        body: { ok: false, error: "Missing conversationId" }
      };
    }
    const safeId = sanitizeConversationId(convId);
    try {
      withSessionLock(stateDir, safeId, () => {
        const st = readState(stateDir, safeId);
        const swarmStepCandidates = [
          st.swarmLastActivityStep,
          st.lastInitialNumSteps,
          st.swarmClearedAtStep
        ].filter((n) => Number.isSafeInteger(n) && n >= 0);
        const swarmClearedAtStep =
          swarmStepCandidates.length > 0 ? Math.max(...swarmStepCandidates) : null;
        const prevSwarmClearedKey =
          st.swarmClearedAfterKey && st.swarmClearedAfterKey !== "__manual__"
            ? st.swarmClearedAfterKey
            : "";
        const swarmClearedAfterKey =
          st.swarmLastActivityKey ||
          prevSwarmClearedKey ||
          (swarmClearedAtStep !== null ? `step:${swarmClearedAtStep}` : "");

        const goalStepCandidates = [
          st.goalLastStartStep,
          st.lastInitialNumSteps,
          st.goalClearedAtStep
        ].filter((n) => Number.isSafeInteger(n) && n >= 0);
        const goalClearedAtStep =
          goalStepCandidates.length > 0 ? Math.max(...goalStepCandidates) : null;
        const goalClearedAfterKey =
          st.goalLastStartKey ||
          st.goalClearedAfterKey ||
          (goalClearedAtStep !== null ? `step:${goalClearedAtStep}` : "");

        const nextSignals =
          st.lastTurnSignals && typeof st.lastTurnSignals === "object"
            ? {
                ...st.lastTurnSignals,
                leadingSwarm: false,
                leadingGoal: false,
                leadingAutonomy: false,
                activeSlash: Array.isArray(st.lastTurnSignals.activeSlash)
                  ? st.lastTurnSignals.activeSlash.filter((c) => c !== "swarm" && c !== "goal")
                  : []
              }
            : st.lastTurnSignals;

        writeState(stateDir, safeId, {
          ...st,
          manualResumePending: true,
          swarmActive: false,
          swarmClearedAfterKey,
          swarmClearedAtStep,
          goalActive: false,
          goalClearedAfterKey,
          goalClearedAtStep,
          turnUnattendedGoal: false,
          lastTurnSignals: nextSignals,
          boostAlerted: false,
          boostDetected: false
        });
      });
    } catch (err) {
      return {
        status: err?.statusCode || 500,
        body: {
          ok: false,
          error: err?.message || "Failed to resume normal session",
          ...(err?.code ? { code: err.code } : {}),
          ...(err?.retryable ? { retryable: true } : {})
        }
      };
    }
    return {
      status: 200,
      body: buildPanelStatePayload(stateDir, convId, payloadOpts({ markStarTriggered: false }))
    };
  }

  return {
    status: 404,
    body: { ok: false, error: "Not found" }
  };
}
