import fs from "node:fs";
import path from "node:path";
import {
  resolveLockWaitMs,
  sleepSyncMs,
  withFileLock,
  writeFileAtomic as writeFileAtomicShared
} from "./fs-atomic.mjs";

export const SETTINGS_VERSION = 5;
export const SETTINGS_FILENAME = "settings.v5.json";
export const LEGACY_SETTINGS_FILENAME = "settings.json";
export const MAX_EXTERNAL_REVIEWER_CUSTOM_LEN = 160;
export const CONTROL_CHAR_RE = /[\r\n\x00-\x1f\x7f-\x9f\u2028\u2029]/;

export const VALID_EXTERNAL_REVIEWERS = new Set(["auto", "codex", "claude", "orca", "custom"]);
export const VALID_EXTERNAL_REVIEW_EFFORTS = new Set(["max", "default", "codex_63_ultra"]);
export const VALID_LIGHT_EXECUTOR_MODELS = new Set(["flash", "flash_lite", "same_low"]);
export const VALID_UPDATE_SOURCES = new Set(["auto", "official", "cn"]);

const BOOLEAN_KEYS = Object.freeze([
  "reproBeforeFixEnabled",
  "antiBloatGuardEnabled",
  "confirmRequirementsEnabled",
  "devWorktreeEnabled",
  "externalReviewEnabled",
  "lightExecutorEnabled",
  "plainExplainReminderEnabled",
  "autoUpdateCheck",
  "autoUpdateInstall"
]);

const WRITABLE_KEYS = new Set([
  ...BOOLEAN_KEYS,
  "externalReviewer",
  "externalReviewEffort",
  "externalReviewerCustom",
  "lightExecutorModel",
  "updateSource"
]);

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
  constructor(message = "Settings file (settings.v5.json) is corrupted or unreadable; existing file preserved.") {
    super(message);
    this.name = "SettingsCorruptError";
    this.code = "SETTINGS_CORRUPT";
    this.statusCode = 409;
    this.retryable = false;
  }
}

export function createDefaultSettings() {
  return {
    version: SETTINGS_VERSION,
    reproBeforeFixEnabled: false,
    antiBloatGuardEnabled: false,
    confirmRequirementsEnabled: false,
    devWorktreeEnabled: false,
    externalReviewEnabled: false,
    externalReviewer: "auto",
    externalReviewEffort: "max",
    externalReviewerCustom: "",
    lightExecutorEnabled: false,
    lightExecutorModel: "flash",
    plainExplainReminderEnabled: false,
    autoUpdateCheck: true,
    autoUpdateInstall: false,
    updateSource: "auto",
    updatedAt: ""
  };
}

export function getSettingsFilePath(stateDir) {
  return path.join(stateDir, SETTINGS_FILENAME);
}

export function getLegacySettingsFilePath(stateDir) {
  return path.join(stateDir, LEGACY_SETTINGS_FILENAME);
}

export function withSettingsLock(stateDir, fn, options = {}) {
  const lockPath = path.join(stateDir, ".settings.v5.lock");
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

export function sanitizeExternalReviewerCustom(raw, { strict = false } = {}) {
  if (typeof raw !== "string") {
    if (strict) {
      const err = new Error("externalReviewerCustom must be a string");
      err.statusCode = 400;
      throw err;
    }
    return "";
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    if (strict) {
      const err = new Error("自定义外审偏好不能包含换行或控制字符。");
      err.statusCode = 400;
      throw err;
    }
    return "";
  }
  const trimmed = raw.trim();
  if (trimmed.length > MAX_EXTERNAL_REVIEWER_CUSTOM_LEN) {
    if (strict) {
      const err = new Error(`自定义外审偏好不能超过 ${MAX_EXTERNAL_REVIEWER_CUSTOM_LEN} 个字符。`);
      err.statusCode = 400;
      throw err;
    }
    return trimmed.slice(0, MAX_EXTERNAL_REVIEWER_CUSTOM_LEN).trim();
  }
  return trimmed;
}

export function normalizeSettings(raw = {}) {
  const def = createDefaultSettings();
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};

  return {
    version: SETTINGS_VERSION,
    reproBeforeFixEnabled: src.reproBeforeFixEnabled === true,
    antiBloatGuardEnabled: src.antiBloatGuardEnabled === true,
    confirmRequirementsEnabled: src.confirmRequirementsEnabled === true,
    devWorktreeEnabled: src.devWorktreeEnabled === true,
    externalReviewEnabled: src.externalReviewEnabled === true,
    externalReviewer: VALID_EXTERNAL_REVIEWERS.has(src.externalReviewer)
      ? src.externalReviewer
      : def.externalReviewer,
    externalReviewEffort: VALID_EXTERNAL_REVIEW_EFFORTS.has(src.externalReviewEffort)
      ? src.externalReviewEffort
      : def.externalReviewEffort,
    externalReviewerCustom: sanitizeExternalReviewerCustom(src.externalReviewerCustom, { strict: false }),
    lightExecutorEnabled: src.lightExecutorEnabled === true,
    lightExecutorModel: VALID_LIGHT_EXECUTOR_MODELS.has(src.lightExecutorModel)
      ? src.lightExecutorModel
      : def.lightExecutorModel,
    plainExplainReminderEnabled: src.plainExplainReminderEnabled === true,
    autoUpdateCheck: typeof src.autoUpdateCheck === "boolean" ? src.autoUpdateCheck : def.autoUpdateCheck,
    autoUpdateInstall: src.autoUpdateInstall === true,
    updateSource: VALID_UPDATE_SOURCES.has(src.updateSource) ? src.updateSource : def.updateSource,
    updatedAt: typeof src.updatedAt === "string" ? src.updatedAt : ""
  };
}

/**
 * Read-only whitelist inheritance from legacy v4 `settings.json` (schema v3).
 * Never mutates or deletes `settings.json`.
 */
export function inheritLegacyV4Settings(rawLegacy) {
  if (!rawLegacy || typeof rawLegacy !== "object" || Array.isArray(rawLegacy)) {
    return createDefaultSettings();
  }
  const suppressAutoSubagents = rawLegacy.requireExplicitSubagents === true;
  const legacyLightOn =
    rawLegacy.lightExecutorMode === "plan_approved" || rawLegacy.lightExecutorMode === "auto";
  const legacyReviewer =
    typeof rawLegacy.externalReviewer === "string" &&
    VALID_EXTERNAL_REVIEWERS.has(rawLegacy.externalReviewer) &&
    rawLegacy.externalReviewer !== "custom"
      ? rawLegacy.externalReviewer
      : "auto";

  return normalizeSettings({
    reproBeforeFixEnabled: rawLegacy.reproBeforeFixEnabled === true,
    antiBloatGuardEnabled: rawLegacy.antiBloatGuardEnabled === true,
    confirmRequirementsEnabled: rawLegacy.confirmRequirementsEnabled === true,
    externalReviewEnabled: suppressAutoSubagents ? false : rawLegacy.externalReviewEnabled === true,
    externalReviewer: legacyReviewer,
    externalReviewEffort: rawLegacy.externalReviewEffort,
    externalReviewerCustom: "",
    lightExecutorEnabled: suppressAutoSubagents ? false : legacyLightOn,
    lightExecutorModel: rawLegacy.lightExecutorModel,
    plainExplainReminderEnabled: rawLegacy.plainExplainReminderEnabled === true,
    autoUpdateCheck: rawLegacy.autoUpdateCheck,
    autoUpdateInstall: rawLegacy.autoUpdateInstall === true,
    updateSource: rawLegacy.updateSource,
    updatedAt: ""
  });
}

function tryReadJsonObjectSync(filePath) {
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
        return { status: "corrupt", error: new Error("empty file") };
      }
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { status: "corrupt", error: new Error("root must be a JSON object") };
      }
      return { status: "ok", data: parsed };
    } catch (err) {
      if (err?.code === "ENOENT") {
        return { status: "missing" };
      }
      const retryable =
        attempt < 3 && (err?.code === "EBUSY" || err?.code === "EPERM" || err?.code === "EACCES");
      if (retryable) {
        sleepSyncMs(8 * (attempt + 1));
        continue;
      }
      lastErr = err;
      break;
    }
  }
  return { status: "corrupt", error: lastErr || new Error("unreadable JSON") };
}

export function readSettings(stateDir, { strict = false } = {}) {
  const v5Path = getSettingsFilePath(stateDir);
  const v5Res = tryReadJsonObjectSync(v5Path);
  if (v5Res.status === "ok") {
    return normalizeSettings(v5Res.data);
  }
  if (v5Res.status === "corrupt") {
    if (strict) {
      const err = new SettingsCorruptError(
        `settings.v5.json 解析失败（${v5Res.error?.message || "invalid JSON"}），已保留原文件，请先修复或备份移走。`
      );
      if (v5Res.error) err.cause = v5Res.error;
      throw err;
    }
    return createDefaultSettings();
  }

  // Only when settings.v5.json does not exist: read-only whitelist inherit from legacy settings.json.
  const legacyRes = tryReadJsonObjectSync(getLegacySettingsFilePath(stateDir));
  if (legacyRes.status === "ok") {
    return inheritLegacyV4Settings(legacyRes.data);
  }
  return createDefaultSettings();
}

export function writeSettings(stateDir, settings) {
  const normalized = normalizeSettings(settings);
  const filePath = getSettingsFilePath(stateDir);
  writeFileAtomic(filePath, JSON.stringify(normalized, null, 2) + "\n");
  return normalized;
}

export function validateAndApplySettingsPatch(current, patch = {}) {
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

  for (const key of Object.keys(patch)) {
    if (!WRITABLE_KEYS.has(key)) {
      const err = new Error(`Unknown setting field '${key}'`);
      err.statusCode = 400;
      throw err;
    }
  }

  const next = { ...normalizeSettings(current) };

  for (const key of BOOLEAN_KEYS) {
    if (Object.hasOwn(patch, key)) {
      if (typeof patch[key] !== "boolean") {
        const err = new Error(`${key} must be a boolean`);
        err.statusCode = 400;
        throw err;
      }
      next[key] = patch[key];
    }
  }

  if (
    patch.autoUpdateInstall === true &&
    !Object.hasOwn(patch, "autoUpdateCheck") &&
    next.autoUpdateCheck === false
  ) {
    next.autoUpdateCheck = true;
  }

  if (Object.hasOwn(patch, "externalReviewer")) {
    if (typeof patch.externalReviewer !== "string" || !VALID_EXTERNAL_REVIEWERS.has(patch.externalReviewer)) {
      const err = new Error(
        `Invalid externalReviewer '${patch.externalReviewer}'. Expected 'auto', 'codex', 'claude', 'orca', or 'custom'.`
      );
      err.statusCode = 400;
      throw err;
    }
    next.externalReviewer = patch.externalReviewer;
  }

  if (Object.hasOwn(patch, "externalReviewEffort")) {
    if (
      typeof patch.externalReviewEffort !== "string" ||
      !VALID_EXTERNAL_REVIEW_EFFORTS.has(patch.externalReviewEffort)
    ) {
      const err = new Error(
        `Invalid externalReviewEffort '${patch.externalReviewEffort}'. Expected 'max', 'default', or 'codex_63_ultra'.`
      );
      err.statusCode = 400;
      throw err;
    }
    next.externalReviewEffort = patch.externalReviewEffort;
  }

  if (Object.hasOwn(patch, "externalReviewerCustom")) {
    next.externalReviewerCustom = sanitizeExternalReviewerCustom(patch.externalReviewerCustom, { strict: true });
  }

  if (next.externalReviewer === "custom" && !next.externalReviewerCustom) {
    const err = new Error("选择自定义外审渠道时，自定义偏好不能为空。");
    err.statusCode = 400;
    throw err;
  }

  if (Object.hasOwn(patch, "lightExecutorModel")) {
    if (
      typeof patch.lightExecutorModel !== "string" ||
      !VALID_LIGHT_EXECUTOR_MODELS.has(patch.lightExecutorModel)
    ) {
      const err = new Error(
        `Invalid lightExecutorModel '${patch.lightExecutorModel}'. Expected 'flash', 'flash_lite', or 'same_low'.`
      );
      err.statusCode = 400;
      throw err;
    }
    next.lightExecutorModel = patch.lightExecutorModel;
  }

  if (Object.hasOwn(patch, "updateSource")) {
    if (typeof patch.updateSource !== "string" || !VALID_UPDATE_SOURCES.has(patch.updateSource)) {
      const err = new Error("updateSource must be one of: auto, official, cn");
      err.statusCode = 400;
      throw err;
    }
    next.updateSource = patch.updateSource;
  }

  return next;
}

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
  for (const key of Object.keys(patch)) {
    if (!WRITABLE_KEYS.has(key)) {
      const err = new Error(`Unknown setting field '${key}'`);
      err.statusCode = 400;
      throw err;
    }
  }

  return withSettingsLock(stateDir, () => {
    const current = readSettings(stateDir, { strict: true });
    const next = validateAndApplySettingsPatch(current, patch);
    next.updatedAt = options.nowIso || new Date().toISOString();
    return writeSettings(stateDir, next);
  });
}
