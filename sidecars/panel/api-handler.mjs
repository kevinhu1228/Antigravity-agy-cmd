import path from "node:path";
import { fileURLToPath } from "node:url";
import { getUpdateMarkerStatus, UPDATE_MARKER_NAME } from "../../hooks/lib/fs-atomic.mjs";
import {
  ANTI_BLOAT_GUARD_RULE,
  CONFIRM_REQUIREMENTS_RULE,
  DEV_WORKTREE_RULE,
  PLAIN_EXPLAIN_RULE,
  REPRO_BEFORE_FIX_RULE,
  buildExternalReviewRule,
  buildLightExecutorRule
} from "../../hooks/lib/rules.mjs";
import { readSettings, updateSettings } from "../../hooks/lib/settings.mjs";
import { compareVersions, createVersionChecker, parseVersion, readLocalVersion } from "./version-check.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PLUGIN_ROOT = path.resolve(__dirname, "../..");

export const NO_STORE_HEADERS = Object.freeze({
  "Cache-Control": "no-store, no-cache, must-revalidate",
  "X-Content-Type-Options": "nosniff"
});

const VERSION_CHECK_ALLOWED_KEYS = new Set(["mode", "fresh", "lang"]);
const PLUGIN_UPDATE_ALLOWED_KEYS = new Set(["version", "assetName", "assetUrl", "assetSha256", "lang"]);
const NON_CIRCUIT_AUTO_FAIL_REASONS = new Set([
  "gitCheckout",
  "notInstalled",
  "managedByHost",
  "busy",
  "releaseChanged",
  "unverifiedSignature"
]);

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

let _defaultVersionChecker = null;
let _defaultPluginUpdater = null;
let _updateInFlight = false;
let _updateRestartScheduled = false;
let _autoCycleInFlight = null;

// Process-local in-memory auto-update runtime state (never persisted to disk or settings.v5.json).
let _autoUpdateFailedVersion = "";
let _lastAutoUpdateResult = null;
let _lastAutoCheckRelease = null;

export function isPluginUpdateInFlight() {
  return _updateInFlight;
}

export function isPluginUpdateBusy() {
  return _updateInFlight || _updateRestartScheduled;
}

export function getAutoUpdateRuntimeState() {
  return {
    failedVersion: _autoUpdateFailedVersion,
    lastAutoUpdateResult: _lastAutoUpdateResult ? { ..._lastAutoUpdateResult } : null,
    lastAutoCheckRelease: _lastAutoCheckRelease ? { ..._lastAutoCheckRelease } : null
  };
}

export function resetUpdateRuntimeFlags() {
  _updateInFlight = false;
  _updateRestartScheduled = false;
  _autoCycleInFlight = null;
  _autoUpdateFailedVersion = "";
  _lastAutoUpdateResult = null;
  _lastAutoCheckRelease = null;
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
    const resolved = settings && typeof settings === "object" ? settings : readSettings(stateDir);
    return resolved.autoUpdateCheck !== false && resolved.autoUpdateInstall === true;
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
  if (envInstall === false) return "env_disabled";
  if (!isAutoUpdateCheckEnabled(stateDir, env, { settings })) return "check_disabled";
  if (envInstall === true) return "env_enabled";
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

export function buildPanelStatePayload(
  stateDir,
  {
    pluginRoot = DEFAULT_PLUGIN_ROOT,
    runningVersion = "",
    serverInstanceId = "",
    env = process.env
  } = {}
) {
  const settings = readSettings(stateDir, { strict: true });
  const localVersion = readLocalVersion(pluginRoot || DEFAULT_PLUGIN_ROOT);
  const resolvedRunningVersion =
    typeof runningVersion === "string" && runningVersion.trim() ? runningVersion.trim() : localVersion;

  const markerPath = pluginRoot ? path.join(pluginRoot, UPDATE_MARKER_NAME) : "";
  const markerStatus = markerPath ? getUpdateMarkerStatus(markerPath) : "clean";
  const updateRecoveryNeeded = markerStatus === "recovery" || markerStatus === "interrupted";

  const autoCheckRelease =
    _lastAutoCheckRelease?.status === "update" &&
    (!localVersion || compareVersions(_lastAutoCheckRelease.latestVersion, localVersion) === 1)
      ? { ..._lastAutoCheckRelease }
      : null;

  const lastAutoUpdateResult = _lastAutoUpdateResult ? { ..._lastAutoUpdateResult } : null;

  return {
    ok: true,
    version: localVersion,
    runningVersion: resolvedRunningVersion,
    ...(typeof serverInstanceId === "string" && serverInstanceId ? { serverInstanceId } : {}),
    autoUpdateCheckEffective: isAutoUpdateCheckEnabled(stateDir, env, { settings }),
    autoUpdateCheckOverrideReason: getAutoUpdateCheckOverrideReason(env),
    autoUpdateInstallEffective: isAutoUpdateInstallEnabled(stateDir, env, { settings }),
    autoUpdateInstallOverrideReason: getAutoUpdateInstallOverrideReason(stateDir, env, { settings }),
    autoCheckRelease,
    lastAutoUpdateResult,
    updateRecoveryNeeded,
    // Preview the same prompts as SessionStart, including switches that are currently off.
    rulePreviews: {
      reproBeforeFixEnabled: REPRO_BEFORE_FIX_RULE,
      antiBloatGuardEnabled: ANTI_BLOAT_GUARD_RULE,
      confirmRequirementsEnabled: CONFIRM_REQUIREMENTS_RULE,
      devWorktreeEnabled: DEV_WORKTREE_RULE,
      externalReviewEnabled: buildExternalReviewRule(settings),
      lightExecutorEnabled: buildLightExecutorRule(settings),
      plainExplainReminderEnabled: PLAIN_EXPLAIN_RULE
    },
    settings
  };
}

export async function handleVersionCheck(
  rawData,
  { stateDir = "", checker = null, autoCheckEnabled = null, env = process.env } = {}
) {
  const data = rawData === undefined || rawData === null ? {} : rawData;
  if (!isPlainJsonObject(data)) {
    return { status: 400, body: { ok: false, error: "Request body must be a JSON object" } };
  }
  for (const key of Object.keys(data)) {
    if (!VERSION_CHECK_ALLOWED_KEYS.has(key)) {
      return { status: 400, body: { ok: false, error: `Unexpected field '${key}' in request body` } };
    }
  }
  const mode = data.mode === undefined ? "manual" : data.mode;
  if (mode !== "manual" && mode !== "auto") {
    return { status: 400, body: { ok: false, error: "Invalid 'mode' value: expected 'manual' or 'auto'" } };
  }
  if (data.fresh !== undefined && typeof data.fresh !== "boolean") {
    return { status: 400, body: { ok: false, error: "Field 'fresh' must be a boolean" } };
  }
  let strictSettings = null;
  if (stateDir) {
    try {
      strictSettings = readSettings(stateDir, { strict: true });
    } catch (err) {
      return {
        status: err?.statusCode || 500,
        body: {
          ok: false,
          error: err?.message || "Failed to read settings",
          ...(err?.code ? { code: err.code } : {})
        }
      };
    }
  }
  const allowAuto =
    typeof autoCheckEnabled === "boolean"
      ? autoCheckEnabled
      : isAutoUpdateCheckEnabled(stateDir, env, { settings: strictSettings });
  if (mode === "auto" && !allowAuto) {
    return {
      status: 200,
      body: { ok: true, status: "idle", currentVersion: readLocalVersion(), disabled: true }
    };
  }
  const resolvedChecker = checker || getDefaultVersionChecker();
  const checkOpts = { fresh: Boolean(data.fresh) };
  const savedSource = strictSettings?.updateSource || "";
  if (savedSource && savedSource !== "auto") checkOpts.source = savedSource;
  if (typeof data.lang === "string" && data.lang.trim()) checkOpts.lang = data.lang.trim();
  const result = await resolvedChecker(mode, checkOpts);
  if (result?.status === "update") {
    _lastAutoCheckRelease = { ...result };
  } else if (result?.status === "current") {
    _lastAutoCheckRelease = null;
  }
  return { status: 200, body: result };
}

export async function handlePluginUpdate(
  rawData,
  { stateDir = "", configDir = "", updater = null, onUpdated = null, automatic = false, nowIso = null, env = process.env } = {}
) {
  if (!isPlainJsonObject(rawData)) {
    return { status: 400, body: { ok: false, error: "Request body must be a JSON object" } };
  }
  for (const key of Object.keys(rawData)) {
    if (!PLUGIN_UPDATE_ALLOWED_KEYS.has(key)) {
      return { status: 400, body: { ok: false, error: `Unexpected field '${key}' in request body` } };
    }
  }
  const parsed = typeof rawData.version === "string" ? parseVersion(rawData.version) : null;
  if (!parsed) {
    return { status: 400, body: { ok: false, error: "Invalid or missing 'version' SemVer string" } };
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
    return { status: 200, body: { ok: false, status: "error", reason: "busy", step: "start" } };
  }

  let savedUpdateSource = "";
  if (stateDir) {
    try {
      savedUpdateSource = readSettings(stateDir, { strict: true })?.updateSource || "";
    } catch (err) {
      return {
        status: err?.statusCode || 500,
        body: {
          ok: false,
          error: err?.message || "Failed to read settings",
          ...(err?.code ? { code: err.code } : {})
        }
      };
    }
  }

  const resolvedUpdater = updater || getDefaultPluginUpdater();
  const updateOpts = { expectedAsset, env };
  if (stateDir) updateOpts.stateDir = stateDir;
  if (configDir) updateOpts.configDir = configDir;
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
    const ts = typeof nowIso === "string" && nowIso.trim() ? nowIso.trim() : new Date().toISOString();
    _autoUpdateFailedVersion = "";
    _lastAutoCheckRelease = null;
    _lastAutoUpdateResult = automatic
      ? {
          status: "updated",
          version: result.version || parsed.version,
          previousVersion: result.previousVersion || "",
          updatedAt: ts,
          releaseUrl: result.releaseUrl || "",
          assetName: result.verifiedAssetName || expectedAsset?.assetName || "",
          verifiedSha256: result.verifiedSha256 || expectedAsset?.assetSha256 || ""
        }
      : null;

    if (typeof onUpdated === "function") {
      let scheduled = true;
      _updateRestartScheduled = true;
      try {
        if (onUpdated(result) === false) scheduled = false;
      } catch {
        scheduled = false;
      }
      if (!scheduled) _updateRestartScheduled = false;
    }
  }
  return { status: 200, body: result };
}

/**
 * Background check & optional same-major silent auto-install cycle.
 * Keeps `failedVersion` breaker and last outcome strictly in process memory (never writes disk).
 */
export async function runAutoUpdateCycle({
  stateDir = "",
  configDir = "",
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
    const resolvedChecker = checker || getDefaultVersionChecker();
    const cycleSource = stateDir ? readSettings(stateDir)?.updateSource || "auto" : "auto";
    const release = await resolvedChecker("auto", { source: cycleSource });
    if (release?.status === "update") {
      _lastAutoCheckRelease = { ...release };
    } else if (release?.status === "current") {
      _lastAutoCheckRelease = null;
    }

    if (!isAutoUpdateInstallEnabled(stateDir, env)) {
      return { ok: true, action: "checked", release, autoInstallSkipped: "installDisabled" };
    }
    if (isPluginUpdateBusy()) {
      return { ok: true, action: "skipped", reason: "busy", release };
    }

    const curVer =
      typeof currentVersion === "string" && currentVersion.trim()
        ? currentVersion.trim()
        : release?.currentVersion || readLocalVersion();
    const { evaluateAutoInstallEligibility } = await loadVersionUpdateModule();
    const eligibility = evaluateAutoInstallEligibility({
      release,
      currentVersion: curVer,
      failedVersion: _autoUpdateFailedVersion,
      ...(manifestPublicKeys ? { publicKeys: manifestPublicKeys } : {})
    });
    if (!eligibility.eligible) {
      return { ok: true, action: "checked", release, autoInstallSkipped: eligibility.skipReason };
    }

    const updOut = await handlePluginUpdate(
      { version: eligibility.targetVersion, ...eligibility.expectedAsset },
      { stateDir, configDir, updater, onUpdated, automatic: true, nowIso, env }
    );
    const updBody = updOut?.body;
    if (updBody?.status === "updated") {
      return { ok: true, action: "updated", result: updBody };
    }

    const failReason = updBody?.reason || "install";
    const ts = typeof nowIso === "string" && nowIso.trim() ? nowIso.trim() : new Date().toISOString();
    _lastAutoUpdateResult = {
      status: "failed",
      version: eligibility.targetVersion,
      reason: failReason,
      at: ts
    };
    if (!NON_CIRCUIT_AUTO_FAIL_REASONS.has(failReason)) {
      _autoUpdateFailedVersion = eligibility.targetVersion;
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
  { stateDir, pluginRoot, runningVersion = "", serverInstanceId = "", env = process.env } = {}
) {
  const payloadOpts = {
    ...(pluginRoot !== undefined ? { pluginRoot } : {}),
    ...(runningVersion ? { runningVersion } : {}),
    ...(serverInstanceId ? { serverInstanceId } : {}),
    env
  };

  const data =
    rawData === undefined || rawData === null
      ? {}
      : isPlainJsonObject(rawData)
        ? rawData
        : null;

  if (!data) {
    return { status: 400, body: { ok: false, error: "Request body must be a JSON object" } };
  }

  if (pathname === "/api/state") {
    try {
      return { status: 200, body: buildPanelStatePayload(stateDir, payloadOpts) };
    } catch (err) {
      return {
        status: err?.statusCode || 500,
        body: {
          ok: false,
          error: err?.message || "Failed to read settings",
          ...(err?.code ? { code: err.code } : {}),
          ...(err?.retryable ? { retryable: true } : {})
        }
      };
    }
  }

  if (pathname === "/api/settings") {
    try {
      updateSettings(stateDir, data);
      return { status: 200, body: buildPanelStatePayload(stateDir, payloadOpts) };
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

  return { status: 404, body: { ok: false, error: "Not found" } };
}
