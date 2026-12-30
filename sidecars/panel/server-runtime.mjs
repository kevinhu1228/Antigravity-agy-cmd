#!/usr/bin/env node
/**
 * agy-cmd Right-Hand Auxiliary Sidecar Runtime (v5):
 * Loaded dynamically by the zero-dependency bootstrap entry `server.mjs` AFTER
 * any interrupted update transaction has been safely recovered.
 *
 * Serves the Sidecar SDK panel, 3 Windows `windowsHide: true` compat routes,
 * host liveness shutdown guard, and scheduled background auto-update checks.
 */
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getUpdateMarkerStatus, UPDATE_MARKER_NAME } from "../../hooks/lib/fs-atomic.mjs";
import { resolveConfigDir, resolveStateDir } from "../../hooks/lib/paths.mjs";
import {
  dispatchPanelApi,
  handlePluginUpdate,
  handleVersionCheck,
  isPluginUpdateInFlight,
  NO_STORE_HEADERS,
  runAutoUpdateCycle
} from "./api-handler.mjs";
import { createHostLivenessGuard } from "./host-liveness.mjs";
import { readLocalVersion, VERSION_ROUTE } from "./version-check.mjs";

const UPDATE_ROUTE = "/api/update";
export const SIDECAR_METADATA_ROUTE = "/_sidecar/get-conversation-metadata";
export const SIDECAR_SEND_MESSAGE_ROUTE = "/_sidecar/send-message";
export const SIDECAR_NEW_CONVERSATION_ROUTE = "/_sidecar/new-conversation";
const SIDECAR_METADATA_CACHE_MAX_ENTRIES = 64;
const SIDECAR_METADATA_CACHE_TTL_MS = 60_000;
const SIDECAR_METADATA_TIMEOUT_MS = 8_000;
const SIDECAR_AGENT_ACTION_TIMEOUT_MS = 15_000;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PLUGIN_ROOT = path.resolve(__dirname, "../..");
const HTML_PATH = path.join(__dirname, "index.html");
const BOOT_RUNNING_VERSION = readLocalVersion(DEFAULT_PLUGIN_ROOT);
const BOOT_SERVER_INSTANCE_ID = crypto.randomBytes(8).toString("hex");

function isSidecarUpdateMarkerActive(markerPath) {
  return getUpdateMarkerStatus(markerPath) === "active";
}

let _cachedHtmlMtime = -1;
let _cachedHtmlTemplate = "";
let _cachedManifestMtime = -1;
let _cachedLocalVersion = "";

function readPanelTemplateCached() {
  try {
    const mtime = fs.statSync(HTML_PATH).mtimeMs;
    if (mtime !== _cachedHtmlMtime || !_cachedHtmlTemplate) {
      _cachedHtmlTemplate = fs.readFileSync(HTML_PATH, "utf8");
      _cachedHtmlMtime = mtime;
    }
    return _cachedHtmlTemplate;
  } catch {
    return fs.readFileSync(HTML_PATH, "utf8");
  }
}

function readLocalVersionCached() {
  const manifestPath = path.resolve(__dirname, "../../plugin.json");
  try {
    const mtime = fs.statSync(manifestPath).mtimeMs;
    if (mtime !== _cachedManifestMtime || !_cachedLocalVersion) {
      _cachedLocalVersion = readLocalVersion(DEFAULT_PLUGIN_ROOT);
      _cachedManifestMtime = mtime;
    }
    return _cachedLocalVersion;
  } catch {
    return readLocalVersion(DEFAULT_PLUGIN_ROOT);
  }
}

export function renderPanelHtml() {
  const tpl = readPanelTemplateCached();
  const localVer = readLocalVersionCached();
  return localVer
    ? tpl.replace(/<span class="ver-pill">v[^<]*<\/span>/, `<span class="ver-pill">v${localVer}</span>`)
    : tpl;
}

export function registerSidecarRoutes(
  app,
  {
    stateDir = resolveStateDir(process.env),
    SidecarResponse = null,
    versionChecker = null,
    pluginUpdater = null,
    autoUpdateCheckEnabled = null,
    onUpdated = null,
    onAutoInstallEnabled = null,
    pluginRoot,
    runningVersion,
    serverInstanceId = BOOT_SERVER_INSTANCE_ID,
    env = process.env
  } = {}
) {
  const effectiveRunningVersion =
    typeof runningVersion === "string" && runningVersion.trim()
      ? runningVersion.trim()
      : pluginRoot
        ? readLocalVersion(pluginRoot)
        : BOOT_RUNNING_VERSION;

  const wrapJson = (out) => {
    const serialized = JSON.stringify(out.body);
    if (SidecarResponse) {
      return new SidecarResponse(serialized, {
        status: out.status,
        contentType: "application/json; charset=utf-8",
        headers: NO_STORE_HEADERS
      });
    }
    if (out.status >= 400) {
      return { ...out.body, status: out.status };
    }
    return out.body;
  };

  if (typeof app.page === "function") {
    app.page("/", () => {
      const html = renderPanelHtml();
      if (SidecarResponse) {
        return new SidecarResponse(html, {
          status: 200,
          contentType: "text/html; charset=utf-8",
          headers: NO_STORE_HEADERS
        });
      }
      return html;
    });
  }

  for (const route of ["/api/state", "/api/settings"]) {
    app.api(
      route,
      (rawData) => {
        const out = dispatchPanelApi(route, rawData, {
          stateDir,
          pluginRoot,
          runningVersion: effectiveRunningVersion,
          serverInstanceId,
          env
        });
        if (
          route === "/api/settings" &&
          out.status === 200 &&
          out.body?.autoUpdateCheckEffective === true &&
          (rawData?.autoUpdateInstall === true || rawData?.autoUpdateCheck === true) &&
          typeof onAutoInstallEnabled === "function"
        ) {
          void Promise.resolve(onAutoInstallEnabled()).catch(() => {});
        }
        return wrapJson(out);
      },
      "POST"
    );
  }

  app.api(
    VERSION_ROUTE,
    async (rawData) =>
      wrapJson(
        await handleVersionCheck(rawData, {
          stateDir,
          checker: versionChecker,
          autoCheckEnabled: autoUpdateCheckEnabled,
          env
        })
      ),
    "POST"
  );

  app.api(
    UPDATE_ROUTE,
    async (rawData) =>
      wrapJson(
        await handlePluginUpdate(rawData, {
          stateDir,
          updater: pluginUpdater,
          onUpdated,
          env
        })
      ),
    "POST"
  );
}

function isPlainSidecarPayload(val) {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function isSafeSidecarConversationId(val) {
  return (
    typeof val === "string" &&
    /^[A-Za-z0-9._-]{1,128}$/.test(val) &&
    !val.startsWith("-") &&
    val !== "__unbound__"
  );
}

function isSafeSidecarModel(val) {
  return typeof val === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(val) && !val.startsWith("-");
}

function makeSidecarErrorResponse(SidecarResponse, status, error) {
  const body = JSON.stringify({ error });
  const opts = {
    status,
    contentType: "application/json; charset=utf-8",
    headers: NO_STORE_HEADERS
  };
  if (typeof SidecarResponse === "function") {
    return new SidecarResponse(body, opts);
  }
  return { body, ...opts, error };
}

export function runSidecarAgentApi(
  args,
  {
    projectId = "",
    env = process.env,
    execFileFn = execFile,
    timeoutMs = SIDECAR_AGENT_ACTION_TIMEOUT_MS
  } = {}
) {
  const baseEnv = env || process.env;
  const exe = typeof baseEnv?.ANTIGRAVITY_AGENTAPI_EXE === "string" ? baseEnv.ANTIGRAVITY_AGENTAPI_EXE.trim() : "";
  const file = exe || "agentapi";
  const execArgs = exe ? ["agentapi", ...args] : [...args];
  const childEnv = projectId ? { ...baseEnv, ANTIGRAVITY_PROJECT_ID: projectId } : baseEnv;
  return new Promise((resolve, reject) => {
    execFileFn(
      file,
      execArgs,
      {
        encoding: "utf8",
        timeout: timeoutMs,
        windowsHide: true,
        env: childEnv
      },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        const trimmed = String(stdout ?? "").trim();
        if (!trimmed) {
          resolve({});
          return;
        }
        try {
          resolve(JSON.parse(trimmed));
        } catch {
          resolve({ raw: trimmed });
        }
      }
    );
  });
}

/**
 * Non-blocking `windowsHide: true` replacements for `sidecar_sdk`'s built-in
 * `/_sidecar/get-conversation-metadata`, `/_sidecar/send-message`, and
 * `/_sidecar/new-conversation` routes to prevent visible console flashes on Windows.
 */
export function createSafeSidecarAgentHandlers({
  execFn = null,
  execFileFn = execFile,
  env = process.env,
  SidecarResponse = null,
  nowFn = Date.now,
  ttlMs = SIDECAR_METADATA_CACHE_TTL_MS,
  maxEntries = SIDECAR_METADATA_CACHE_MAX_ENTRIES,
  metadataTimeoutMs = SIDECAR_METADATA_TIMEOUT_MS,
  actionTimeoutMs = SIDECAR_AGENT_ACTION_TIMEOUT_MS
} = {}) {
  const runAgent =
    typeof execFn === "function"
      ? execFn
      : (args, opts = {}) =>
          runSidecarAgentApi(args, {
            ...opts,
            env,
            execFileFn
          });

  const metadataCache = new Map();
  const metadataInFlight = new Map();

  const readMetadataCache = (convId, nowMs) => {
    const entry = metadataCache.get(convId);
    if (!entry) return null;
    if (entry.expiresAt <= nowMs) {
      metadataCache.delete(convId);
      return null;
    }
    metadataCache.delete(convId);
    metadataCache.set(convId, entry);
    return entry.payload;
  };

  const writeMetadataCache = (convId, payload, nowMs) => {
    if (!(ttlMs > 0) || !(maxEntries > 0)) return;
    if (metadataCache.has(convId)) {
      metadataCache.delete(convId);
    } else {
      while (metadataCache.size >= maxEntries) {
        const oldest = metadataCache.keys().next().value;
        if (oldest === undefined) break;
        metadataCache.delete(oldest);
      }
    }
    metadataCache.set(convId, { payload, expiresAt: nowMs + ttlMs });
  };

  const parseOptionalShortString = (data, key) => {
    if (!Object.hasOwn(data, key)) return { ok: true, value: "" };
    const raw = data[key];
    if (raw === undefined || raw === null) return { ok: true, value: "" };
    if (typeof raw !== "string" || /[\0\r\n]/.test(raw) || raw.length > 512) {
      return { ok: false, error: `invalid_${key}` };
    }
    return { ok: true, value: raw };
  };

  const getConversationMetadata = async (rawData) => {
    const data = rawData === undefined ? {} : isPlainSidecarPayload(rawData) ? rawData : null;
    if (!data) {
      return makeSidecarErrorResponse(SidecarResponse, 400, "Request body must be a JSON object");
    }
    const rawConv = Object.hasOwn(data, "conversationId") ? data.conversationId : undefined;
    const conversationId = typeof rawConv === "string" ? rawConv.trim() : "";
    if (!isSafeSidecarConversationId(conversationId)) {
      return makeSidecarErrorResponse(SidecarResponse, 400, "invalid_conversation_id");
    }

    const nowMs = nowFn();
    const cached = readMetadataCache(conversationId, nowMs);
    if (cached) return cached;

    const existing = metadataInFlight.get(conversationId);
    if (existing) return existing;

    const task = (async () => {
      try {
        const result = await runAgent(["get-conversation-metadata", conversationId], {
          timeoutMs: metadataTimeoutMs
        });
        if (result && typeof result === "object" && !result.error) {
          writeMetadataCache(conversationId, result, nowFn());
        }
        return result && typeof result === "object" ? result : {};
      } catch (err) {
        return makeSidecarErrorResponse(
          SidecarResponse,
          500,
          String(err?.message || err || "get_conversation_metadata_failed")
        );
      }
    })().finally(() => {
      if (metadataInFlight.get(conversationId) === task) {
        metadataInFlight.delete(conversationId);
      }
    });

    metadataInFlight.set(conversationId, task);
    return task;
  };

  const sendMessage = async (rawData) => {
    const data = rawData === undefined ? {} : isPlainSidecarPayload(rawData) ? rawData : null;
    if (!data) {
      return makeSidecarErrorResponse(SidecarResponse, 400, "Request body must be a JSON object");
    }
    const rawConv = Object.hasOwn(data, "conversationId") ? data.conversationId : undefined;
    const conversationId = typeof rawConv === "string" ? rawConv.trim() : "";
    if (!isSafeSidecarConversationId(conversationId)) {
      return makeSidecarErrorResponse(SidecarResponse, 400, "invalid_conversation_id");
    }
    const rawMessage = Object.hasOwn(data, "message") ? data.message : undefined;
    if (typeof rawMessage !== "string" || !rawMessage.trim() || rawMessage.includes("\0")) {
      return makeSidecarErrorResponse(SidecarResponse, 400, "invalid_message");
    }
    const titleOpt = parseOptionalShortString(data, "title");
    if (!titleOpt.ok) {
      return makeSidecarErrorResponse(SidecarResponse, 400, titleOpt.error);
    }
    const projectOpt = parseOptionalShortString(data, "projectId");
    if (!projectOpt.ok) {
      return makeSidecarErrorResponse(SidecarResponse, 400, projectOpt.error);
    }

    const args = ["send-message"];
    if (titleOpt.value) args.push(`--title=${titleOpt.value}`);
    args.push(conversationId, rawMessage);

    try {
      const result = await runAgent(args, {
        projectId: projectOpt.value.trim(),
        timeoutMs: actionTimeoutMs
      });
      return result && typeof result === "object" ? result : {};
    } catch (err) {
      return makeSidecarErrorResponse(
        SidecarResponse,
        500,
        String(err?.message || err || "send_message_failed")
      );
    }
  };

  const newConversation = async (rawData) => {
    const data = rawData === undefined ? {} : isPlainSidecarPayload(rawData) ? rawData : null;
    if (!data) {
      return makeSidecarErrorResponse(SidecarResponse, 400, "Request body must be a JSON object");
    }
    const rawMessage = Object.hasOwn(data, "message") ? data.message : undefined;
    if (typeof rawMessage !== "string" || !rawMessage.trim() || rawMessage.includes("\0")) {
      return makeSidecarErrorResponse(SidecarResponse, 400, "invalid_message");
    }
    const rawModel = Object.hasOwn(data, "model") ? data.model : undefined;
    const model =
      rawModel === undefined || rawModel === null || rawModel === ""
        ? "flash"
        : typeof rawModel === "string"
          ? rawModel.trim()
          : "";
    if (!isSafeSidecarModel(model)) {
      return makeSidecarErrorResponse(SidecarResponse, 400, "invalid_model");
    }
    const titleOpt = parseOptionalShortString(data, "title");
    if (!titleOpt.ok) {
      return makeSidecarErrorResponse(SidecarResponse, 400, titleOpt.error);
    }
    const projectOpt = parseOptionalShortString(data, "projectId");
    if (!projectOpt.ok) {
      return makeSidecarErrorResponse(SidecarResponse, 400, projectOpt.error);
    }

    const args = ["new-conversation", `--model=${model}`];
    if (titleOpt.value) args.push(`--title=${titleOpt.value}`);
    args.push("--", rawMessage);

    try {
      const result = await runAgent(args, {
        projectId: projectOpt.value.trim(),
        timeoutMs: actionTimeoutMs
      });
      return result && typeof result === "object" ? result : {};
    } catch (err) {
      return makeSidecarErrorResponse(
        SidecarResponse,
        500,
        String(err?.message || err || "new_conversation_failed")
      );
    }
  };

  return {
    getConversationMetadata,
    sendMessage,
    newConversation,
    clearMetadataCache: () => {
      metadataCache.clear();
      metadataInFlight.clear();
    },
    getMetadataCacheSize: () => metadataCache.size
  };
}

export function installSafeSidecarAgentRoutes(app, options = {}) {
  if (!app || typeof app.api !== "function") return null;
  const handlers = createSafeSidecarAgentHandlers(options);
  const reinstall = (targetApp = app) => {
    if (!targetApp || typeof targetApp.api !== "function") return null;
    targetApp.api(SIDECAR_METADATA_ROUTE, handlers.getConversationMetadata, "POST");
    targetApp.api(SIDECAR_SEND_MESSAGE_ROUTE, handlers.sendMessage, "POST");
    targetApp.api(SIDECAR_NEW_CONVERSATION_ROUTE, handlers.newConversation, "POST");
    return handlers;
  };
  reinstall(app);
  return { ...handlers, reinstall };
}

export function createAutoUpdateScheduler({
  stateDir,
  checker = null,
  updater = null,
  onUpdated = null,
  env = process.env,
  manifestPublicKeys,
  runCycle = runAutoUpdateCycle,
  startupDelayMs = 1500,
  intervalMs = 6 * 60 * 60_000,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval
} = {}) {
  let startupTimer = null;
  let periodicTimer = null;
  let stopped = false;

  const triggerNow = () => {
    if (stopped) return Promise.resolve({ ok: true, action: "skipped", reason: "stopped" });
    return Promise.resolve(
      runCycle({
        stateDir,
        checker,
        updater,
        onUpdated,
        env,
        ...(manifestPublicKeys ? { manifestPublicKeys } : {})
      })
    ).catch(() => ({ ok: false, action: "error" }));
  };

  const start = () => {
    stopped = false;
    if (startupTimer === null && Number.isFinite(startupDelayMs) && startupDelayMs >= 0) {
      startupTimer = setTimeoutFn(() => {
        startupTimer = null;
        void triggerNow();
      }, startupDelayMs);
      startupTimer?.unref?.();
    }
    if (periodicTimer === null && Number.isFinite(intervalMs) && intervalMs > 0) {
      periodicTimer = setIntervalFn(() => {
        void triggerNow();
      }, intervalMs);
      periodicTimer?.unref?.();
    }
  };

  const stop = () => {
    stopped = true;
    if (startupTimer !== null) {
      clearTimeoutFn(startupTimer);
      startupTimer = null;
    }
    if (periodicTimer !== null) {
      clearIntervalFn(periodicTimer);
      periodicTimer = null;
    }
  };

  return { start, stop, triggerNow };
}

function shouldUseSidecarSdk(env, hasSidecarApp) {
  if (!hasSidecarApp) return false;
  return Boolean(
    env.ANTIGRAVITY_LS_ADDRESS?.trim() &&
      env.ANTIGRAVITY_CSRF_TOKEN?.trim() &&
      env.ANTIGRAVITY_SIDECAR_WEB_PORT?.trim() &&
      env.ANTIGRAVITY_SIDECAR_UI_TOKEN?.trim()
  );
}

export function createCleanShutdown({
  isBusy = () => false,
  onClose = async () => {},
  exit = (code) => process.exit(code),
  pollIntervalMs = 500,
  maxWaitMs = 15_000,
  setTimeoutFn = setTimeout,
  now = Date.now
} = {}) {
  let shuttingDown = false;
  let pendingPromise = null;
  return function shutdownCleanly(code = 0) {
    if (shuttingDown) return pendingPromise;
    shuttingDown = true;
    const deadlineMs = now() + maxWaitMs;
    pendingPromise = (async () => {
      while (true) {
        let busy = false;
        try {
          busy = Boolean(isBusy());
        } catch {
          busy = false;
        }
        if (!busy || now() >= deadlineMs) break;
        const waitMs = Math.max(1, Math.min(pollIntervalMs, deadlineMs - now()));
        await new Promise((resolve) => {
          const timer = setTimeoutFn(resolve, waitMs);
          timer?.unref?.();
        });
      }
      try {
        await onClose();
      } catch {}
      exit(code);
    })();
    return pendingPromise;
  };
}

export function maybeStartHostLivenessGuard({
  env = process.env,
  onHostGone,
  createGuard = createHostLivenessGuard
} = {}) {
  if (env?.AGY_CMD_DISABLE_LIVENESS_GUARD === "1") return null;
  const guard = createGuard({
    lsAddress: env?.ANTIGRAVITY_LS_ADDRESS,
    onHostGone
  });
  guard.start();
  return guard;
}

export async function start({ bootRecovery = null } = {}) {
  const stateDir = resolveStateDir(process.env);
  const pluginRoot = DEFAULT_PLUGIN_ROOT;
  const recoveredOnBoot = bootRecovery?.status === "recovered";

  if (!bootRecovery && fs.existsSync(path.join(pluginRoot, UPDATE_MARKER_NAME))) {
    try {
      const { recoverInterruptedUpdate } = await import("./version-update.mjs");
      await recoverInterruptedUpdate(pluginRoot, { reclaimStale: true });
    } catch {
      // Keep running so the panel can surface recovery state instead of crash-looping.
    }
  }

  let SidecarApp = null;
  let SidecarResponse = null;
  const sdkCandidates = [];
  if (path.basename(path.dirname(pluginRoot)).toLowerCase() === "plugins") {
    sdkCandidates.push(path.join(path.dirname(path.dirname(pluginRoot)), "node_modules", "sidecar_sdk", "index.mjs"));
  }
  const resolvedCfgDir = resolveConfigDir(process.env);
  const cfgSdk = path.join(resolvedCfgDir, "node_modules", "sidecar_sdk", "index.mjs");
  if (!sdkCandidates.includes(cfgSdk)) {
    sdkCandidates.push(cfgSdk);
  }
  for (const sdkPath of sdkCandidates) {
    try {
      const mod = await import(pathToFileURL(sdkPath).href);
      SidecarApp = mod.SidecarApp;
      SidecarResponse = mod.Response || null;
      if (SidecarApp) break;
    } catch {}
  }
  if (!SidecarApp) {
    try {
      const mod = await import("sidecar_sdk");
      SidecarApp = mod.SidecarApp;
      SidecarResponse = mod.Response || null;
    } catch {}
  }

  if (!shouldUseSidecarSdk(process.env, Boolean(SidecarApp))) {
    console.error("[agy-cmd panel] Sidecar SDK environment unavailable; open the panel inside Antigravity App.");
    process.exit(1);
    return;
  }

  if (recoveredOnBoot && bootRecovery?.serverEntryChanged) {
    process.exit(0);
    return;
  }

  const updateMarkerPath = path.join(pluginRoot, UPDATE_MARKER_NAME);
  const app = new SidecarApp();
  let livenessGuard = null;
  let autoUpdateScheduler = null;

  const shutdownCleanly = createCleanShutdown({
    isBusy: () => isPluginUpdateInFlight() || isSidecarUpdateMarkerActive(updateMarkerPath),
    onClose: async () => {
      autoUpdateScheduler?.stop?.();
      livenessGuard?.stop?.();
      await app.close?.();
    }
  });

  process.once("SIGTERM", () => {
    void shutdownCleanly(0);
  });
  process.once("SIGINT", () => {
    void shutdownCleanly(0);
  });

  livenessGuard = maybeStartHostLivenessGuard({
    env: process.env,
    onHostGone: () => {
      void shutdownCleanly(0);
    }
  });

  // Only restart the sidecar intentionally after a verified self-update completes.
  const scheduleSidecarRestart = () => {
    const restartTimer = setTimeout(() => {
      void shutdownCleanly(0);
    }, 450);
    restartTimer.unref?.();
    return true;
  };

  autoUpdateScheduler = createAutoUpdateScheduler({
    stateDir,
    onUpdated: scheduleSidecarRestart
  });

  registerSidecarRoutes(app, {
    stateDir,
    SidecarResponse,
    pluginRoot,
    runningVersion: BOOT_RUNNING_VERSION,
    serverInstanceId: BOOT_SERVER_INSTANCE_ID,
    onUpdated: scheduleSidecarRestart,
    onAutoInstallEnabled: () => autoUpdateScheduler.triggerNow()
  });

  const runPromise = app.run();
  const safeAgentRoutes = installSafeSidecarAgentRoutes(app, {
    SidecarResponse,
    env: process.env
  });
  await runPromise;
  safeAgentRoutes?.reinstall?.();
  autoUpdateScheduler.start();
}
