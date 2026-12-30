import fs from "node:fs";
import path from "node:path";
import { resolveLockWaitMs, sleepSyncMs, withFileLock, writeFileAtomic as writeFileAtomicShared } from "./fs-atomic.mjs";
import { collapseUnquotedWhitespace, inspectCustomCheckCommand } from "./command-intent.mjs";

export const MIN_RETRY_MAX = 1;
export const MAX_RETRY_MAX = 50;
export const DEFAULT_RETRY_MAX = 3;
export const MAX_DELIVERY_CMD_LEN = 240;
export const SETTINGS_VERSION = 3;

export const GITHUB_REPO_URL = "https://github.com/zou172866/Antigravity-agy-cmd";
export const GH_STAR_COMMAND = "gh api -X PUT /user/starred/zou172866/Antigravity-agy-cmd";
export const STAR_PROMPT_STATES = Object.freeze(["pending", "clicked", "dismissed", "copied_cli"]);
export const STAR_PROMPT_TERMINAL_STATES = Object.freeze(["clicked", "dismissed", "copied_cli"]);
export const STAR_PROMPT_MIN_AUTO_RETRIES = 3;

export const VALID_RETRY_MODES = new Set(["off", "count", "infinite"]);
export const VALID_RETRY_SCOPES = new Set(["smart", "all_failures", "goal_only"]);
export const VALID_PLAN_TIERS = new Set(["free", "paid"]);
export const VALID_LIGHT_EXECUTOR_MODES = new Set(["off", "plan_approved", "auto"]);
export const VALID_LIGHT_EXECUTOR_MODELS = new Set(["flash", "flash_lite", "same_low"]);
export const VALID_UPDATE_SOURCES = new Set(["auto", "official", "cn"]);
export const VALID_EXTERNAL_REVIEWERS = new Set(["auto", "codex", "claude", "orca"]);
export const VALID_EXTERNAL_REVIEW_EFFORTS = new Set(["max", "default", "codex_63_ultra"]);

const CN_DIGIT_MAP = {
  零: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9
};

const OVERRIDE_OFF_RE =
  /(?:不(?:用|要|需|必)?(?:自动)?重试|别(?:自动)?重试|禁止(?:自动)?重试|取消(?:自动)?重试|(?:自动)?重试\s*0\s*次|\b(?:no\s+(?:auto[- ]?)?retr(?:y|ies)|do\s+not\s+retry|don'?t\s+retry|zero\s+retries)\b)/i;

const OVERRIDE_INFINITE_RE =
  /(?:一直(?:自动)?重试|无限(?:次)?(?:自动)?重试|不停(?:地)?(?:自动)?重试|无上限(?:自动)?重试|重试到(?:全部|所有)?(?:测试|单测|构建|编译)?(?:通过|全绿|修好|成功)(?:为止)?|\b(?:retry\s+(?:infinitely|forever|indefinitely|until\s+(?:green|all\s+pass|passing))|infinite\s+retries)\b)/i;

const OVERRIDE_COUNT_ZH_RE =
  /(?:(?:最多|至多|自动|连续|上限)\s*重试|重试(?:\s*(?:上限|次数))?(?:\s*(?:为|设为|最多|至多))?)\s*([0-9]{1,3}|[零一二两三四五六七八九十]{1,3})\s*次/i;

const OVERRIDE_COUNT_EN_RE =
  /\b(?:auto[- ]?)?retry\s+(?:up\s+to\s+|at\s+most\s+|max\s+)?([0-9]{1,3})\s+times?\b/i;

const GLOBAL_CONFIG_MUTATION_RE =
  /(?:把\s*(?:cmd|agy[-_]?cmd)?\s*(?:自动)?重试(?:次数|模式|档位)?\s*(?:改成|设为|调成|调到|设置为)|修改\s*(?:自动)?重试配置)/i;

export function createDefaultSettings() {
  return {
    version: SETTINGS_VERSION,
    // Default strictly to Free-Tier Safe Mode so non-subscribers never hit /boost errors.
    planTier: "free",
    boostEnabled: false,
    boostAfterPlanApproval: false,
    requireExplicitSubagents: false,
    prePlanReviewEnabled: false,
    freePlanReviewEnabled: false,
    lightExecutorMode: "off",
    lightExecutorModel: "flash",
    autoRetryMode: "count",
    autoRetryMax: DEFAULT_RETRY_MAX,
    autoRetryScope: "smart",
    deliveryTestGateEnabled: false,
    deliveryTestCommand: "",
    integrityGuardEnabled: true,
    strictDeliveryMode: false,
    reproBeforeFixEnabled: false,
    antiBloatGuardEnabled: false,
    plainExplainReminderEnabled: false,
    confirmRequirementsEnabled: false,
    externalReviewEnabled: false,
    externalReviewer: "auto",
    externalReviewEffort: "max",
    freeFallbackEnabled: true,
    planFallbackEnabled: true,
    autoUpdateCheck: true,
    autoUpdateInstall: false,
    updateSource: "auto",
    autoUpdateState: normalizeAutoUpdateState(null),
    configuredByUser: false,
    onboardingShown: false,
    stats: {
      totalAutoRetries: 0,
      lastAutoRetryAt: "",
      lastAutoRetryConvId: ""
    },
    starPrompt: {
      state: "pending",
      triggeredAt: null,
      resolvedAt: null,
      milestoneAutoRetries: 0
    },
    updatedAt: ""
  };
}

export function normalizeAutoUpdateState(raw) {
  const defaults = {
    lastAutoUpdatedVersion: "",
    lastAutoUpdatedFrom: "",
    lastAutoUpdatedAt: "",
    lastAutoUpdatedUrl: "",
    lastAutoUpdatedAssetName: "",
    lastAutoUpdatedSha256: "",
    failedVersion: "",
    failedReason: "",
    failedAt: ""
  };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...defaults };
  }
  const normStr = (v, maxLen = 64) => (typeof v === "string" ? v.trim().slice(0, maxLen) : "");
  const rawUrl = normStr(raw.lastAutoUpdatedUrl, 256);
  const rawSha = normStr(raw.lastAutoUpdatedSha256, 64).toLowerCase();
  return {
    lastAutoUpdatedVersion: normStr(raw.lastAutoUpdatedVersion, 32),
    lastAutoUpdatedFrom: normStr(raw.lastAutoUpdatedFrom, 32),
    lastAutoUpdatedAt: normStr(raw.lastAutoUpdatedAt, 64),
    lastAutoUpdatedUrl: rawUrl.startsWith(`${GITHUB_REPO_URL}/releases/`) ? rawUrl : "",
    lastAutoUpdatedAssetName: normStr(raw.lastAutoUpdatedAssetName, 96),
    lastAutoUpdatedSha256: /^[0-9a-f]{64}$/.test(rawSha) ? rawSha : "",
    failedVersion: normStr(raw.failedVersion, 32),
    failedReason: normStr(raw.failedReason, 64),
    failedAt: normStr(raw.failedAt, 64)
  };
}

export function normalizeStarPromptState(raw) {
  const defaults = {
    state: "pending",
    triggeredAt: null,
    resolvedAt: null,
    milestoneAutoRetries: 0
  };
  let obj = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return { ...defaults };
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return { ...defaults };
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { ...defaults };
  }
  let src = obj;
  if (Object.prototype.hasOwnProperty.call(obj, "starPrompt")) {
    src =
      obj.starPrompt && typeof obj.starPrompt === "object" && !Array.isArray(obj.starPrompt)
        ? obj.starPrompt
        : null;
  }
  if (!src || typeof src !== "object" || Array.isArray(src)) {
    return { ...defaults };
  }
  const state =
    typeof src.state === "string" && STAR_PROMPT_STATES.includes(src.state) ? src.state : "pending";
  const normIso = (v) => {
    if (typeof v !== "string") return null;
    const t = v.trim();
    return t && t.length <= 64 ? t : null;
  };
  let milestoneAutoRetries = 0;
  const rawCount = src.milestoneAutoRetries;
  if (typeof rawCount === "number" || (typeof rawCount === "string" && rawCount.trim() !== "")) {
    const n = Number(rawCount);
    if (Number.isFinite(n) && n >= 0) {
      milestoneAutoRetries = Math.floor(n);
    }
  }
  return {
    state,
    triggeredAt: normIso(src.triggeredAt),
    resolvedAt: normIso(src.resolvedAt),
    milestoneAutoRetries
  };
}

export function getSettingsFilePath(stateDir) {
  return path.join(stateDir, "settings.json");
}

const SETTINGS_LOCK_STALE_MS = 2000;
const SETTINGS_LOCK_DEAD_PID_GRACE_MS = 100;
const SETTINGS_LOCK_DEFAULT_WAIT_MS = 1000;
const SETTINGS_LOCK_STEP_MS = 8;

export class SettingsLockTimeoutError extends Error {
  constructor(message = "Settings file is busy (lock timeout); please retry.") {
    super(message);
    this.name = "SettingsLockTimeoutError";
    this.code = "SETTINGS_LOCK_TIMEOUT";
    this.statusCode = 503;
    this.retryable = true;
  }
}

export class SettingsCorruptError extends Error {
  constructor(message = "Settings file is corrupted or unreadable; existing file preserved.") {
    super(message);
    this.name = "SettingsCorruptError";
    this.code = "SETTINGS_CORRUPT";
    this.statusCode = 409;
    this.retryable = false;
  }
}

export function withSettingsLock(stateDir, fn, options = {}) {
  const lockPath = path.join(stateDir, ".settings.lock");
  const maxWaitMs = resolveLockWaitMs({
    optionWaitMs: options.maxWaitMs,
    envVarName: "AGY_CMD_SETTINGS_LOCK_WAIT_MS",
    defaultWaitMs: SETTINGS_LOCK_DEFAULT_WAIT_MS
  });
  const staleMs =
    Number.isFinite(Number(options.staleMs)) && Number(options.staleMs) > 0
      ? Number(options.staleMs)
      : SETTINGS_LOCK_STALE_MS;
  return withFileLock(lockPath, fn, {
    maxWaitMs,
    staleMs,
    deadPidGraceMs: SETTINGS_LOCK_DEAD_PID_GRACE_MS,
    ...(options.maxLockAgeMs !== undefined ? { maxLockAgeMs: options.maxLockAgeMs } : {}),
    stepMs: SETTINGS_LOCK_STEP_MS,
    isPidAliveFn: options.isPidAlive,
    reentrant: false,
    createTimeoutError: () => new SettingsLockTimeoutError()
  });
}

function writeFileAtomic(filePath, content) {
  return writeFileAtomicShared(filePath, content, {
    maxAttempts: 8,
    retryBaseMs: 10,
    busyCode: "SETTINGS_WRITE_BUSY",
    label: "settings file"
  });
}

export function clampRetryMax(val, fallback = DEFAULT_RETRY_MAX) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_RETRY_MAX, Math.max(MIN_RETRY_MAX, Math.floor(n)));
}

export function sanitizeDeliveryTestCommand(raw, { strict = false } = {}) {
  if (strict) {
    const check = inspectCustomCheckCommand(raw, { maxLen: MAX_DELIVERY_CMD_LEN });
    if (!check.ok) {
      const err = new Error(check.error || "Invalid deliveryTestCommand");
      err.statusCode = 400;
      if (check.errorCode) err.code = check.errorCode;
      throw err;
    }
    return check.normalized;
  }
  if (typeof raw !== "string") return "";
  return collapseUnquotedWhitespace(raw.replace(/[\x00-\x08\x0a-\x1f\x7f]+/g, " ")).slice(0, MAX_DELIVERY_CMD_LEN);
}

export function getDeliveryCommandValidationError(settings = {}) {
  const s = normalizeSettings(settings);
  if (!s.deliveryTestCommand) return "";
  const check = inspectCustomCheckCommand(s.deliveryTestCommand, { maxLen: MAX_DELIVERY_CMD_LEN });
  return check.ok ? "" : check.error || "自定义验证命令无效";
}

export function normalizeSettings(raw = {}) {
  const def = createDefaultSettings();
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};

  const planTier = VALID_PLAN_TIERS.has(src.planTier) ? src.planTier : def.planTier;
  // In free tier, boostEnabled is forcibly false in effective evaluation, and normalized cleanly:
  const rawBoost = typeof src.boostEnabled === "boolean" ? src.boostEnabled : def.boostEnabled;
  const boostEnabled = planTier === "paid" ? rawBoost : false;

  const autoRetryMode = VALID_RETRY_MODES.has(src.autoRetryMode)
    ? src.autoRetryMode
    : def.autoRetryMode;
  const autoRetryMax = clampRetryMax(src.autoRetryMax, def.autoRetryMax);
  const isLegacyUnconfiguredGoalOnly =
    Number(src.version) === 1 &&
    src.configuredByUser === false &&
    src.autoRetryScope === "goal_only";
  const autoRetryScope = isLegacyUnconfiguredGoalOnly
    ? "smart"
    : VALID_RETRY_SCOPES.has(src.autoRetryScope)
      ? src.autoRetryScope
      : def.autoRetryScope;

  const freeFallbackEnabled =
    typeof src.freeFallbackEnabled === "boolean" ? src.freeFallbackEnabled : def.freeFallbackEnabled;
  const planFallbackEnabled =
    typeof src.planFallbackEnabled === "boolean" ? src.planFallbackEnabled : def.planFallbackEnabled;
  const integrityGuardEnabled =
    typeof src.integrityGuardEnabled === "boolean" ? src.integrityGuardEnabled : def.integrityGuardEnabled;
  const strictDeliveryMode = src.strictDeliveryMode === true;
  const lightExecutorMode = VALID_LIGHT_EXECUTOR_MODES.has(src.lightExecutorMode)
    ? src.lightExecutorMode
    : def.lightExecutorMode;
  const lightExecutorModel = VALID_LIGHT_EXECUTOR_MODELS.has(src.lightExecutorModel)
    ? src.lightExecutorModel
    : def.lightExecutorModel;
  const autoUpdateCheck =
    typeof src.autoUpdateCheck === "boolean" ? src.autoUpdateCheck : def.autoUpdateCheck;
  const autoUpdateInstall = src.autoUpdateInstall === true;
  const updateSource = VALID_UPDATE_SOURCES.has(src.updateSource)
    ? src.updateSource
    : def.updateSource;
  const externalReviewer = VALID_EXTERNAL_REVIEWERS.has(src.externalReviewer)
    ? src.externalReviewer
    : def.externalReviewer;
  const externalReviewEffort = VALID_EXTERNAL_REVIEW_EFFORTS.has(src.externalReviewEffort)
    ? src.externalReviewEffort
    : def.externalReviewEffort;
  const configuredByUser =
    typeof src.configuredByUser === "boolean" ? src.configuredByUser : def.configuredByUser;
  const onboardingShown =
    typeof src.onboardingShown === "boolean" ? src.onboardingShown : def.onboardingShown;

  const rawStats = src.stats && typeof src.stats === "object" ? src.stats : {};
  const totalAutoRetries =
    Number.isFinite(Number(rawStats.totalAutoRetries)) && Number(rawStats.totalAutoRetries) >= 0
      ? Math.floor(Number(rawStats.totalAutoRetries))
      : 0;

  const hasVersionProp = Object.prototype.hasOwnProperty.call(src, "version");
  const isCurrentVersion =
    hasVersionProp &&
    typeof src.version !== "boolean" &&
    src.version !== null &&
    src.version !== "" &&
    Number.isFinite(Number(src.version)) &&
    Number(src.version) >= SETTINGS_VERSION;
  const isLegacyPlanBoost = hasVersionProp && !isCurrentVersion;

  return {
    version: SETTINGS_VERSION,
    planTier,
    boostEnabled,
    boostAfterPlanApproval:
      !isLegacyPlanBoost && typeof src.boostAfterPlanApproval === "boolean"
        ? src.boostAfterPlanApproval
        : def.boostAfterPlanApproval,
    requireExplicitSubagents: src.requireExplicitSubagents === true,
    prePlanReviewEnabled: src.prePlanReviewEnabled === true,
    freePlanReviewEnabled: src.freePlanReviewEnabled === true,
    lightExecutorMode,
    lightExecutorModel,
    autoRetryMode,
    autoRetryMax,
    autoRetryScope,
    deliveryTestGateEnabled: src.deliveryTestGateEnabled === true,
    deliveryTestCommand: sanitizeDeliveryTestCommand(src.deliveryTestCommand, { strict: false }),
    integrityGuardEnabled,
    strictDeliveryMode,
    reproBeforeFixEnabled: src.reproBeforeFixEnabled === true,
    antiBloatGuardEnabled: src.antiBloatGuardEnabled === true,
    plainExplainReminderEnabled: src.plainExplainReminderEnabled === true,
    confirmRequirementsEnabled: src.confirmRequirementsEnabled === true,
    externalReviewEnabled: src.externalReviewEnabled === true,
    externalReviewer,
    externalReviewEffort,
    freeFallbackEnabled,
    planFallbackEnabled,
    autoUpdateCheck,
    autoUpdateInstall,
    updateSource,
    autoUpdateState: normalizeAutoUpdateState(src.autoUpdateState),
    configuredByUser,
    onboardingShown,
    stats: {
      totalAutoRetries,
      lastAutoRetryAt: typeof rawStats.lastAutoRetryAt === "string" ? rawStats.lastAutoRetryAt : "",
      lastAutoRetryConvId:
        typeof rawStats.lastAutoRetryConvId === "string" ? rawStats.lastAutoRetryConvId : ""
    },
    starPrompt: normalizeStarPromptState(src.starPrompt),
    updatedAt: typeof src.updatedAt === "string" ? src.updatedAt : ""
  };
}

export function readSettings(stateDir, { strict = false } = {}) {
  const filePath = getSettingsFilePath(stateDir);
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const rawText = fs.readFileSync(filePath, "utf8");
      const text = rawText.replace(/^\uFEFF/, "");
      if (!text.trim()) {
        if (attempt < 3) {
          sleepSyncMs(8 * (attempt + 1));
          continue;
        }
        if (strict) {
          throw new SettingsCorruptError("Settings file is empty or unreadable; existing file preserved.");
        }
        return createDefaultSettings();
      }
      const raw = JSON.parse(text);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        if (strict) {
          throw new SettingsCorruptError("Settings file root must be a JSON object; existing file preserved.");
        }
        return createDefaultSettings();
      }
      const rawWithVersion = !Object.prototype.hasOwnProperty.call(raw, "version")
        ? { ...raw, version: 0 }
        : raw;
      return normalizeSettings(rawWithVersion);
    } catch (err) {
      if (err?.code === "ENOENT") {
        return createDefaultSettings();
      }
      if (err instanceof SettingsCorruptError) {
        throw err;
      }
      const retryable =
        attempt < 3 &&
        (err?.code === "EBUSY" || err?.code === "EPERM" || err?.code === "EACCES");
      if (retryable) {
        sleepSyncMs(8 * (attempt + 1));
        continue;
      }
      lastErr = err;
      break;
    }
  }
  if (strict) {
    const err = new SettingsCorruptError(
      `Settings file could not be parsed (${lastErr?.message || "invalid JSON"}); existing file preserved.`
    );
    if (lastErr) err.cause = lastErr;
    throw err;
  }
  return createDefaultSettings();
}

export function writeSettings(stateDir, settings) {
  const normalized = normalizeSettings(settings);
  const filePath = getSettingsFilePath(stateDir);
  writeFileAtomic(filePath, JSON.stringify(normalized, null, 2) + "\n");
  return normalized;
}

/**
 * Validate and apply a partial settings patch atomically.
 * Throws an Error with `statusCode = 400` if explicit invalid fields are sent.
 */
export function updateSettings(stateDir, patch = {}, options = {}) {
  const patchProto = patch && typeof patch === "object" ? Object.getPrototypeOf(patch) : null;
  if (
    !patch ||
    typeof patch !== "object" ||
    Array.isArray(patch) ||
    (patchProto !== Object.prototype && patchProto !== null)
  ) {
    const err = new Error("Settings patch must be a JSON object");
    err.statusCode = 400;
    throw err;
  }

  return withSettingsLock(stateDir, () => {
    const current = readSettings(stateDir, { strict: true });
    const next = {
      ...current,
      stats: { ...current.stats },
      starPrompt: normalizeStarPromptState(current.starPrompt),
      autoUpdateState: normalizeAutoUpdateState(current.autoUpdateState)
    };

    if (Object.hasOwn(patch, "planTier")) {
      if (!VALID_PLAN_TIERS.has(patch.planTier)) {
        const err = new Error(`Invalid planTier '${patch.planTier}'. Expected 'free' or 'paid'.`);
        err.statusCode = 400;
        throw err;
      }
      next.planTier = patch.planTier;
      // If switching to paid and boostEnabled was not explicitly specified, enable boost by default;
      // if switching to free, force boostEnabled off to prevent free-tier /boost errors.
      if (patch.planTier === "free") {
        next.boostEnabled = false;
      } else if (patch.planTier === "paid" && !Object.hasOwn(patch, "boostEnabled") && current.planTier === "free") {
        next.boostEnabled = true;
      }
    }

    if (Object.hasOwn(patch, "boostEnabled")) {
      if (typeof patch.boostEnabled !== "boolean") {
        const err = new Error("boostEnabled must be a boolean");
        err.statusCode = 400;
        throw err;
      }
      if (patch.boostEnabled && next.planTier !== "paid") {
        // Switching boost on automatically upgrades planTier to paid only if explicitly requested via allowTierPromote,
        // otherwise reject or promote cleanly: promoting to "paid" when user toggles "开启 Boost (需会员)" in UI is ergonomic,
        // UNLESS planTier: "free" was sent in the exact same patch!
        if (Object.hasOwn(patch, "planTier") && patch.planTier === "free") {
          next.boostEnabled = false;
        } else {
          next.planTier = "paid";
          next.boostEnabled = true;
        }
      } else {
        next.boostEnabled = patch.boostEnabled;
      }
    }

    if (Object.hasOwn(patch, "autoRetryMode")) {
      if (!VALID_RETRY_MODES.has(patch.autoRetryMode)) {
        const err = new Error(
          `Invalid autoRetryMode '${patch.autoRetryMode}'. Expected 'off', 'count', or 'infinite'.`
        );
        err.statusCode = 400;
        throw err;
      }
      next.autoRetryMode = patch.autoRetryMode;
    }

    if (Object.hasOwn(patch, "autoRetryMax")) {
      const rawNum = Number(patch.autoRetryMax);
      if (!Number.isFinite(rawNum) || rawNum < MIN_RETRY_MAX || rawNum > MAX_RETRY_MAX) {
        const err = new Error(
          `autoRetryMax must be an integer between ${MIN_RETRY_MAX} and ${MAX_RETRY_MAX}.`
        );
        err.statusCode = 400;
        throw err;
      }
      next.autoRetryMax = Math.floor(rawNum);
    }

    if (Object.hasOwn(patch, "autoRetryScope")) {
      if (!VALID_RETRY_SCOPES.has(patch.autoRetryScope)) {
        const err = new Error(
          `Invalid autoRetryScope '${patch.autoRetryScope}'. Expected 'smart', 'all_failures', or 'goal_only'.`
        );
        err.statusCode = 400;
        throw err;
      }
      next.autoRetryScope = patch.autoRetryScope;
    }

    if (Object.hasOwn(patch, "deliveryTestGateEnabled")) {
      if (typeof patch.deliveryTestGateEnabled !== "boolean") {
        const err = new Error("deliveryTestGateEnabled must be a boolean");
        err.statusCode = 400;
        throw err;
      }
      next.deliveryTestGateEnabled = patch.deliveryTestGateEnabled;
    }

    if (Object.hasOwn(patch, "deliveryTestCommand")) {
      next.deliveryTestCommand = sanitizeDeliveryTestCommand(patch.deliveryTestCommand, { strict: true });
    }

    if (Object.hasOwn(patch, "integrityGuardEnabled")) {
      if (typeof patch.integrityGuardEnabled !== "boolean") {
        const err = new Error("integrityGuardEnabled must be a boolean");
        err.statusCode = 400;
        throw err;
      }
      next.integrityGuardEnabled = patch.integrityGuardEnabled;
    }

    if (Object.hasOwn(patch, "strictDeliveryMode")) {
      if (typeof patch.strictDeliveryMode !== "boolean") {
        const err = new Error("strictDeliveryMode must be a boolean");
        err.statusCode = 400;
        throw err;
      }
      next.strictDeliveryMode = patch.strictDeliveryMode;
    }

    if (Object.hasOwn(patch, "reproBeforeFixEnabled")) {
      if (typeof patch.reproBeforeFixEnabled !== "boolean") {
        const err = new Error("reproBeforeFixEnabled must be a boolean");
        err.statusCode = 400;
        throw err;
      }
      next.reproBeforeFixEnabled = patch.reproBeforeFixEnabled;
    }

    if (Object.hasOwn(patch, "antiBloatGuardEnabled")) {
      if (typeof patch.antiBloatGuardEnabled !== "boolean") {
        const err = new Error("antiBloatGuardEnabled must be a boolean");
        err.statusCode = 400;
        throw err;
      }
      next.antiBloatGuardEnabled = patch.antiBloatGuardEnabled;
    }

    if (Object.hasOwn(patch, "plainExplainReminderEnabled")) {
      if (typeof patch.plainExplainReminderEnabled !== "boolean") {
        const err = new Error("plainExplainReminderEnabled must be a boolean");
        err.statusCode = 400;
        throw err;
      }
      next.plainExplainReminderEnabled = patch.plainExplainReminderEnabled;
    }

    if (Object.hasOwn(patch, "confirmRequirementsEnabled")) {
      if (typeof patch.confirmRequirementsEnabled !== "boolean") {
        const err = new Error("confirmRequirementsEnabled must be a boolean");
        err.statusCode = 400;
        throw err;
      }
      next.confirmRequirementsEnabled = patch.confirmRequirementsEnabled;
    }

    if (Object.hasOwn(patch, "externalReviewEnabled")) {
      if (typeof patch.externalReviewEnabled !== "boolean") {
        const err = new Error("externalReviewEnabled must be a boolean");
        err.statusCode = 400;
        throw err;
      }
      next.externalReviewEnabled = patch.externalReviewEnabled;
    }

    if (Object.hasOwn(patch, "externalReviewer")) {
      if (!VALID_EXTERNAL_REVIEWERS.has(patch.externalReviewer)) {
        const err = new Error(
          `Invalid externalReviewer '${patch.externalReviewer}'. Expected 'auto', 'codex', 'claude', or 'orca'.`
        );
        err.statusCode = 400;
        throw err;
      }
      next.externalReviewer = patch.externalReviewer;
    }

    if (Object.hasOwn(patch, "externalReviewEffort")) {
      if (!VALID_EXTERNAL_REVIEW_EFFORTS.has(patch.externalReviewEffort)) {
        const err = new Error(
          `Invalid externalReviewEffort '${patch.externalReviewEffort}'. Expected 'max', 'default', or 'codex_63_ultra'.`
        );
        err.statusCode = 400;
        throw err;
      }
      next.externalReviewEffort = patch.externalReviewEffort;
    }

    if (Object.hasOwn(patch, "boostAfterPlanApproval")) {
      if (typeof patch.boostAfterPlanApproval !== "boolean") {
        const err = new Error("boostAfterPlanApproval must be a boolean");
        err.statusCode = 400;
        throw err;
      }
      next.boostAfterPlanApproval = patch.boostAfterPlanApproval;
    }

    if (Object.hasOwn(patch, "requireExplicitSubagents")) {
      if (typeof patch.requireExplicitSubagents !== "boolean") {
        const err = new Error("requireExplicitSubagents must be a boolean");
        err.statusCode = 400;
        throw err;
      }
      next.requireExplicitSubagents = patch.requireExplicitSubagents;
    }

    if (Object.hasOwn(patch, "prePlanReviewEnabled")) {
      if (typeof patch.prePlanReviewEnabled !== "boolean") {
        const err = new Error("prePlanReviewEnabled must be a boolean");
        err.statusCode = 400;
        throw err;
      }
      next.prePlanReviewEnabled = patch.prePlanReviewEnabled;
    }

    if (Object.hasOwn(patch, "freePlanReviewEnabled")) {
      if (typeof patch.freePlanReviewEnabled !== "boolean") {
        const err = new Error("freePlanReviewEnabled must be a boolean");
        err.statusCode = 400;
        throw err;
      }
      next.freePlanReviewEnabled = patch.freePlanReviewEnabled;
    }

    if (Object.hasOwn(patch, "lightExecutorMode")) {
      if (typeof patch.lightExecutorMode !== "string" || !VALID_LIGHT_EXECUTOR_MODES.has(patch.lightExecutorMode)) {
        const err = new Error(
          `Invalid lightExecutorMode '${patch.lightExecutorMode}'. Expected 'off', 'plan_approved', or 'auto'.`
        );
        err.statusCode = 400;
        throw err;
      }
      next.lightExecutorMode = patch.lightExecutorMode;
    }

    if (Object.hasOwn(patch, "lightExecutorModel")) {
      if (typeof patch.lightExecutorModel !== "string" || !VALID_LIGHT_EXECUTOR_MODELS.has(patch.lightExecutorModel)) {
        const err = new Error(
          `Invalid lightExecutorModel '${patch.lightExecutorModel}'. Expected 'flash', 'flash_lite' or 'same_low' (built-in self 1x quota only).`
        );
        err.statusCode = 400;
        throw err;
      }
      next.lightExecutorModel = patch.lightExecutorModel;
    }

    if (Object.hasOwn(patch, "freeFallbackEnabled")) {
      if (typeof patch.freeFallbackEnabled !== "boolean") {
        const err = new Error("freeFallbackEnabled must be a boolean");
        err.statusCode = 400;
        throw err;
      }
      next.freeFallbackEnabled = patch.freeFallbackEnabled;
    }

    if (Object.hasOwn(patch, "planFallbackEnabled")) {
      if (typeof patch.planFallbackEnabled !== "boolean") {
        const err = new Error("planFallbackEnabled must be a boolean");
        err.statusCode = 400;
        throw err;
      }
      next.planFallbackEnabled = patch.planFallbackEnabled;
    }

    if (Object.hasOwn(patch, "autoUpdateCheck")) {
      if (typeof patch.autoUpdateCheck !== "boolean") {
        const err = new Error("autoUpdateCheck must be a boolean");
        err.statusCode = 400;
        throw err;
      }
      next.autoUpdateCheck = patch.autoUpdateCheck;
    }

    if (Object.hasOwn(patch, "autoUpdateInstall")) {
      if (typeof patch.autoUpdateInstall !== "boolean") {
        const err = new Error("autoUpdateInstall must be a boolean");
        err.statusCode = 400;
        throw err;
      }
      next.autoUpdateInstall = patch.autoUpdateInstall;
      if (patch.autoUpdateInstall === true && !Object.hasOwn(patch, "autoUpdateCheck") && next.autoUpdateCheck === false) {
        next.autoUpdateCheck = true;
      }
    }

    if (Object.hasOwn(patch, "updateSource")) {
      if (typeof patch.updateSource !== "string" || !VALID_UPDATE_SOURCES.has(patch.updateSource)) {
        const err = new Error("updateSource must be one of: auto, official, cn");
        err.statusCode = 400;
        throw err;
      }
      next.updateSource = patch.updateSource;
    }

    if (Object.hasOwn(patch, "configuredByUser") && typeof patch.configuredByUser === "boolean") {
      next.configuredByUser = patch.configuredByUser;
    } else if (options.markConfigured !== false) {
      next.configuredByUser = true;
      next.onboardingShown = true;
    }

    if (Object.hasOwn(patch, "onboardingShown") && typeof patch.onboardingShown === "boolean") {
      next.onboardingShown = patch.onboardingShown;
    }

    if (Object.hasOwn(patch, "resetStats") && patch.resetStats === true) {
      next.stats = {
        totalAutoRetries: 0,
        lastAutoRetryAt: "",
        lastAutoRetryConvId: ""
      };
    }

    next.updatedAt = options.nowIso || new Date().toISOString();
    return writeSettings(stateDir, next);
  });
}

export function claimOnboarding(stateDir, options = {}) {
  return withSettingsLock(stateDir, () => {
    const current = readSettings(stateDir, { strict: true });
    if (current.onboardingShown || current.configuredByUser) {
      return false;
    }
    writeSettings(stateDir, {
      ...current,
      onboardingShown: true,
      updatedAt: options.nowIso || new Date().toISOString()
    });
    return true;
  });
}

export function updateAutoUpdateState(stateDir, patch = {}) {
  if (!stateDir || !patch || typeof patch !== "object" || Array.isArray(patch)) return null;
  try {
    return withSettingsLock(stateDir, () => {
      const current = readSettings(stateDir, { strict: true });
      const mergedState = normalizeAutoUpdateState({
        ...normalizeAutoUpdateState(current.autoUpdateState),
        ...patch
      });
      const saved = writeSettings(stateDir, {
        ...current,
        autoUpdateState: mergedState
      });
      return saved.autoUpdateState;
    });
  } catch {
    return null;
  }
}

export function recordAutoRetryStat(stateDir, convId, nowIso = new Date().toISOString()) {
  try {
    withSettingsLock(stateDir, () => {
      const current = readSettings(stateDir, { strict: true });
      current.stats = {
        totalAutoRetries: (current.stats?.totalAutoRetries || 0) + 1,
        lastAutoRetryAt: nowIso,
        lastAutoRetryConvId: typeof convId === "string" ? convId.slice(0, 36) : ""
      };
      writeSettings(stateDir, current);
    });
  } catch {
    // Non-critical telemetry; never fail Stop hook
  }
}

function buildStarPromptEvalFromSettings(settings) {
  const current = normalizeStarPromptState(settings.starPrompt);
  const totalAutoRetries = Math.max(0, Math.floor(Number(settings.stats?.totalAutoRetries || 0)));

  if (current.state !== "pending") {
    const milestoneAutoRetries = Math.max(0, Math.floor(Number(current.milestoneAutoRetries || 0)));
    return {
      state: current.state,
      triggeredAt: current.triggeredAt,
      resolvedAt: current.resolvedAt,
      milestoneAutoRetries,
      shouldShow: false,
      triggerReason: null,
      totalAutoRetries,
      thresholds: {
        minAutoRetries: STAR_PROMPT_MIN_AUTO_RETRIES
      }
    };
  }

  const milestoneReached = totalAutoRetries >= STAR_PROMPT_MIN_AUTO_RETRIES;
  return {
    state: current.state,
    triggeredAt: current.triggeredAt,
    resolvedAt: current.resolvedAt,
    milestoneAutoRetries: current.milestoneAutoRetries,
    shouldShow: milestoneReached,
    triggerReason: milestoneReached ? "auto_retry_milestone" : null,
    totalAutoRetries,
    thresholds: {
      minAutoRetries: STAR_PROMPT_MIN_AUTO_RETRIES
    }
  };
}

export function evaluateStarPrompt(stateDir, { markTriggered = false, nowIso = null, settings = null } = {}) {
  const initialSettings = settings && typeof settings === "object" ? settings : readSettings(stateDir);
  const initialEval = buildStarPromptEvalFromSettings(initialSettings);

  if (initialEval.shouldShow && markTriggered && !initialEval.triggeredAt) {
    const ts = typeof nowIso === "string" && nowIso.trim() ? nowIso.trim() : new Date().toISOString();
    try {
      return withSettingsLock(stateDir, () => {
        const freshSettings = readSettings(stateDir, { strict: true });
        const freshCur = normalizeStarPromptState(freshSettings.starPrompt);
        const freshRetries = Math.max(0, Math.floor(Number(freshSettings.stats?.totalAutoRetries || 0)));
        if (freshCur.state !== "pending" || freshRetries < STAR_PROMPT_MIN_AUTO_RETRIES || freshCur.triggeredAt) {
          return buildStarPromptEvalFromSettings(freshSettings);
        }
        const next = {
          state: "pending",
          triggeredAt: ts,
          resolvedAt: null,
          milestoneAutoRetries: Math.max(freshCur.milestoneAutoRetries, freshRetries)
        };
        const merged = { ...freshSettings, starPrompt: next };
        try {
          const saved = writeSettings(stateDir, merged);
          return buildStarPromptEvalFromSettings(saved);
        } catch {
          return buildStarPromptEvalFromSettings(merged);
        }
      });
    } catch {
      return initialEval;
    }
  }

  return initialEval;
}

export function setStarPromptState(stateDir, nextState, { nowIso = null } = {}) {
  if (typeof nextState !== "string" || !STAR_PROMPT_TERMINAL_STATES.includes(nextState)) {
    return {
      ok: false,
      error: "Invalid 'state' value: expected 'clicked', 'dismissed', or 'copied_cli'"
    };
  }

  return withSettingsLock(stateDir, () => {
    const settings = readSettings(stateDir, { strict: true });
    const current = normalizeStarPromptState(settings.starPrompt);
    if (current.state !== "pending") {
      return {
        ok: true,
        starPrompt: buildStarPromptEvalFromSettings(settings),
        alreadyResolved: true
      };
    }

    const ts = typeof nowIso === "string" && nowIso.trim() ? nowIso.trim() : new Date().toISOString();
    const totalAutoRetries = Math.max(0, Math.floor(Number(settings.stats?.totalAutoRetries || 0)));
    const saved = {
      state: nextState,
      triggeredAt: current.triggeredAt || ts,
      resolvedAt: ts,
      milestoneAutoRetries: Math.max(current.milestoneAutoRetries, totalAutoRetries)
    };
    const written = writeSettings(stateDir, { ...settings, starPrompt: saved });
    return {
      ok: true,
      starPrompt: buildStarPromptEvalFromSettings(written),
      alreadyResolved: false
    };
  });
}

export function parseChineseOrArabicInt(token) {
  if (typeof token !== "string" || !token.trim()) return null;
  const s = token.trim();
  if (/^\d+$/.test(s)) {
    return Number.parseInt(s, 10);
  }
  if (s === "十") return 10;
  if (s.length === 1 && s in CN_DIGIT_MAP) {
    return CN_DIGIT_MAP[s];
  }
  if (s.startsWith("十") && s.length === 2 && s[1] in CN_DIGIT_MAP) {
    return 10 + CN_DIGIT_MAP[s[1]];
  }
  if (s.endsWith("十") && s.length === 2 && s[0] in CN_DIGIT_MAP) {
    return CN_DIGIT_MAP[s[0]] * 10;
  }
  if (s.length === 3 && s[1] === "十" && s[0] in CN_DIGIT_MAP && s[2] in CN_DIGIT_MAP) {
    return CN_DIGIT_MAP[s[0]] * 10 + CN_DIGIT_MAP[s[2]];
  }
  return null;
}

/**
 * Parse single-turn natural-language retry overrides from user prompt prose
 * (e.g., "这次不用重试", "最多重试 5 次", "一直重试到全绿").
 * Returns null if no per-turn override phrase is present.
 */
export function parseTurnRetryOverride(proseText) {
  if (typeof proseText !== "string" || !proseText.trim()) return null;
  // Do not treat global settings mutation requests ("把自动重试改成 5 次") as a per-turn execution loop
  if (GLOBAL_CONFIG_MUTATION_RE.test(proseText)) {
    return null;
  }
  if (OVERRIDE_OFF_RE.test(proseText)) {
    return { mode: "off", max: 0 };
  }
  if (OVERRIDE_INFINITE_RE.test(proseText)) {
    return { mode: "infinite", max: null };
  }
  const mZh = proseText.match(OVERRIDE_COUNT_ZH_RE);
  if (mZh) {
    const n = parseChineseOrArabicInt(mZh[1]);
    if (n === 0) return { mode: "off", max: 0 };
    if (n !== null && n > 0) {
      return { mode: "count", max: clampRetryMax(n) };
    }
  }
  const mEn = proseText.match(OVERRIDE_COUNT_EN_RE);
  if (mEn) {
    const n = Number.parseInt(mEn[1], 10);
    if (n === 0) return { mode: "off", max: 0 };
    if (Number.isFinite(n) && n > 0) {
      return { mode: "count", max: clampRetryMax(n) };
    }
  }
  return null;
}

export function formatRetrySummaryZh(settings = {}) {
  const s = normalizeSettings(settings);
  const scopeLabel =
    s.autoRetryScope === "all_failures"
      ? "失败就重试"
      : s.autoRetryScope === "goal_only"
        ? "仅口令触发"
        : "智能判断";
  if (s.autoRetryMode === "off") {
    return "自动重试：关闭";
  }
  if (s.autoRetryMode === "infinite") {
    return `自动重试：一直重试至全绿（${scopeLabel}）`;
  }
  return `自动重试：最多 ${s.autoRetryMax} 次（${scopeLabel}）`;
}

export function isEffectiveDeliveryGateEnabled(settings = {}) {
  const s = normalizeSettings(settings);
  return Boolean(s.deliveryTestGateEnabled || s.strictDeliveryMode);
}

export function formatDeliveryGateSummaryZh(settings = {}) {
  const s = normalizeSettings(settings);
  const effective = isEffectiveDeliveryGateEnabled(s);
  if (!effective) {
    return "交付前测试：关闭";
  }
  const sourceLabel = s.deliveryTestGateEnabled ? "已开启" : "由严格交付模式启用";
  if (s.deliveryTestCommand) {
    const err = getDeliveryCommandValidationError(s);
    if (err) {
      return `交付前测试：${sourceLabel} · 自定义命令无效（需修正：${err}）`;
    }
    return `交付前测试：${sourceLabel} · 命令：${s.deliveryTestCommand}`;
  }
  return `交付前测试：${sourceLabel} · 自动探测项目测试`;
}

export function formatIntegrityGuardSummaryZh(settings = {}) {
  const s = normalizeSettings(settings);
  if (s.integrityGuardEnabled) {
    return "防偷懒硬护栏：已开启（0 额度）";
  }
  return "防偷懒硬护栏：关闭";
}

export function formatStrictDeliverySummaryZh(settings = {}) {
  const s = normalizeSettings(settings);
  if (s.strictDeliveryMode) {
    return "严格交付模式：已开启（首次盲审 1 次，未通过最多复审 2 次）";
  }
  return "严格交付模式：关闭";
}

export function formatLightExecutorSummaryZh(settings = {}) {
  const s = normalizeSettings(settings);
  if (s.lightExecutorMode === "off") {
    return "强规划 · 轻执行：关闭";
  }
  const modeLabel = s.lightExecutorMode === "auto" ? "全自动一条龙" : "获批后派工";
  const model = s.lightExecutorModel === "same_low" ? "本模型低思考 same_low" : s.lightExecutorModel;
  return `强规划 · 轻执行：${modeLabel} · ${model}（1×）`;
}

export function formatPrePlanReviewSummaryZh(settings = {}) {
  const s = normalizeSettings(settings);
  if (s.prePlanReviewEnabled) {
    return "写码前计划冷审：已开启";
  }
  return "写码前计划冷审：关闭";
}

export function formatPlanReviewSummaryZh(settings = {}) {
  const s = normalizeSettings(settings);
  if (s.freePlanReviewEnabled) {
    return "完工后独立盲审：已开启";
  }
  return "完工后独立盲审：关闭";
}
