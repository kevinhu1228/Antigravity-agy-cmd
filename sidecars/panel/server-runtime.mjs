#!/usr/bin/env node
/**
 * agy-cmd Right-Hand Auxiliary Sidecar Runtime:
 * Loaded dynamically by the zero-dependency bootstrap entry `server.mjs` AFTER
 * any interrupted update transaction has been safely recovered.
 */
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getUpdateMarkerStatus, resolveConfigDir, resolveStateDir, UPDATE_MARKER_NAME } from "../../hooks/lib/common.mjs";
import {
  AUTO_UPDATE_ACK_ROUTE,
  dispatchPanelApi,
  handleAutoUpdateAck,
  handlePluginUpdate,
  handleVersionCheck,
  isAllowedLocalRequest,
  isPluginUpdateBusy,
  isPluginUpdateInFlight,
  NO_STORE_HEADERS,
  RESET_DIAGNOSTICS_ROUTE,
  RESUME_NORMAL_SESSION_ROUTE,
  runAutoUpdateCycle,
  timingSafeEqualStr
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
const BACKEND_WATCH_DEBOUNCE_MS = 300;
const BACKEND_WATCH_FALLBACK_MS = 60_000;
const BACKEND_WATCH_DEGRADED_FALLBACK_MS = 10_000;

function hasActiveSidecarUpdateMarker(markerPath) {
  const state = getUpdateMarkerStatus(markerPath);
  return state === "active" || state === "recovery" || state === "interrupted";
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PLUGIN_ROOT = path.resolve(__dirname, "../..");
const HTML_PATH = path.join(__dirname, "index.html");
const MAX_BODY_BYTES = 32 * 1024;
const BOOT_RUNNING_VERSION = readLocalVersion(DEFAULT_PLUGIN_ROOT);
const BOOT_SERVER_INSTANCE_ID = crypto.randomBytes(8).toString("hex");
const WATCHED_BACKEND_FILES = [
  path.join(__dirname, "server.mjs"),
  fileURLToPath(import.meta.url),
  path.resolve(__dirname, "../../plugin.json"),
  path.join(__dirname, "bundle-manifest.json"),
  path.join(__dirname, "api-handler.mjs"),
  path.join(__dirname, "host-liveness.mjs"),
  path.join(__dirname, "manifest-signature.mjs"),
  path.join(__dirname, "version-check.mjs"),
  path.join(__dirname, "update-archive.mjs"),
  path.join(__dirname, "version-update.mjs"),
  path.resolve(__dirname, "../../hooks/lib/diagnostics.mjs"),
  path.resolve(__dirname, "../../hooks/lib/command-intent.mjs"),
  path.resolve(__dirname, "../../hooks/lib/plan-verification.mjs"),
  path.resolve(__dirname, "../../hooks/lib/test-audit.mjs"),
  path.resolve(__dirname, "../../hooks/lib/fs-atomic.mjs"),
  path.resolve(__dirname, "../../hooks/lib/settings.mjs"),
  path.resolve(__dirname, "../../hooks/lib/state.mjs"),
  path.resolve(__dirname, "../../hooks/lib/common.mjs")
];

function snapshotBackendMtimes(files = WATCHED_BACKEND_FILES, statFn = fs.statSync) {
  return files
    .map((fp) => {
      try {
        return statFn(fp).mtimeMs;
      } catch {
        return 0;
      }
    })
    .join("|");
}

export function createBackendReloadWatcher({
  files = WATCHED_BACKEND_FILES,
  isUpdateBusy = () => false,
  onChange = () => {},
  watchFn = fs.watch,
  statFn = fs.statSync,
  debounceMs = BACKEND_WATCH_DEBOUNCE_MS,
  fallbackIntervalMs = BACKEND_WATCH_FALLBACK_MS,
  degradedFallbackIntervalMs = BACKEND_WATCH_DEGRADED_FALLBACK_MS,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval
} = {}) {
  const bootSig = snapshotBackendMtimes(files, statFn);
  const watchDirs = [...new Set(files.map((fp) => path.dirname(fp)))];
  const watchers = [];
  let debounceTimer = null;
  let fallbackTimer = null;
  let stopped = false;
  let triggered = false;
  let watcherCount = 0;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (debounceTimer !== null) {
      clearTimeoutFn(debounceTimer);
      debounceTimer = null;
    }
    if (fallbackTimer !== null) {
      clearIntervalFn(fallbackTimer);
      fallbackTimer = null;
    }
    while (watchers.length > 0) {
      const w = watchers.pop();
      try {
        w.close?.();
      } catch {}
    }
  };

  const checkNow = () => {
    if (stopped || triggered) return false;
    if (isUpdateBusy()) return false;
    const nextSig = snapshotBackendMtimes(files, statFn);
    if (nextSig !== bootSig && !nextSig.split("|").includes("0")) {
      triggered = true;
      stop();
      onChange();
      return true;
    }
    return false;
  };

  const scheduleCheck = () => {
    if (stopped || triggered) return;
    if (debounceTimer !== null) {
      clearTimeoutFn(debounceTimer);
    }
    debounceTimer = setTimeoutFn(() => {
      debounceTimer = null;
      checkNow();
    }, debounceMs);
    debounceTimer?.unref?.();
  };

  const start = () => {
    if (stopped || triggered || watchers.length > 0 || fallbackTimer !== null) return;
    if (typeof watchFn === "function") {
      for (const dir of watchDirs) {
        try {
          const w = watchFn(dir, { persistent: false }, () => {
            scheduleCheck();
          });
          w?.on?.("error", () => {});
          if (w) {
            watchers.push(w);
            watcherCount += 1;
          }
        } catch {
          // Directory unavailable or platform lacks fs.watch; fallback timer still covers it
        }
      }
    }
    const effectiveFallbackMs =
      watcherCount === watchDirs.length ? fallbackIntervalMs : Math.min(fallbackIntervalMs, degradedFallbackIntervalMs);
    if (Number.isFinite(effectiveFallbackMs) && effectiveFallbackMs > 0) {
      fallbackTimer = setIntervalFn(() => {
        checkNow();
      }, effectiveFallbackMs);
      fallbackTimer?.unref?.();
    }
  };

  return {
    start,
    stop,
    checkNow,
    getWatcherCount: () => watcherCount,
    getWatchedDirCount: () => watchDirs.length
  };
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
      _cachedLocalVersion = readLocalVersion();
      _cachedManifestMtime = mtime;
    }
    return _cachedLocalVersion;
  } catch {
    return readLocalVersion();
  }
}

export function renderPanelHtml(csrfToken = "", { scriptNonce = "" } = {}) {
  const tpl = readPanelTemplateCached();
  const localVer = readLocalVersionCached();
  const withVersion = localVer
    ? tpl.replace(/<span class="ver-pill">v[^<]*<\/span>/, `<span class="ver-pill">v${localVer}</span>`)
    : tpl;
  const withToken = withVersion.replace(/__AGY_CMD_CSRF__/g, csrfToken);
  if (typeof scriptNonce === "string" && /^[A-Za-z0-9+/=_-]{12,64}$/.test(scriptNonce)) {
    return withToken.replace(
      /<script(\s+data-palette-init)?>(?=\s*\(\(\)\s*=>)/g,
      (_, attr = "") => `<script${attr} nonce="${scriptNonce}">`
    );
  }
  return withToken;
}

export function buildStandaloneCspHeader(scriptNonce) {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${scriptNonce}'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'"
  ].join("; ");
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    const declaredLenRaw = req.headers?.["content-length"];
    if (declaredLenRaw !== undefined) {
      const declaredLen = Number(declaredLenRaw);
      if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
        req.on("error", () => {});
        try {
          req.pause();
        } catch {}
        finish({ ok: false, status: 413, error: "Payload too large" });
        return;
      }
    }

    let raw = "";
    let bytes = 0;
    let overflow = false;
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      if (settled || overflow) return;
      bytes += Buffer.byteLength(chunk, "utf8");
      if (bytes > maxBytes) {
        overflow = true;
        raw = "";
        try {
          req.pause();
        } catch {}
        finish({ ok: false, status: 413, error: "Payload too large" });
        return;
      }
      raw += chunk;
    });
    req.on("end", () => {
      if (settled || overflow) return;
      if (!raw.trim()) {
        finish({ ok: true, data: {} });
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          finish({ ok: false, status: 400, error: "Request body must be a JSON object" });
          return;
        }
        finish({ ok: true, data: parsed });
      } catch {
        finish({ ok: false, status: 400, error: "Malformed JSON body" });
      }
    });
    req.on("error", () => {
      finish({ ok: false, status: 400, error: "Request stream error" });
    });
  });
}

function scheduleOversizedSocketClose(req, res) {
  res.once("finish", () => {
    const closeTimer = setTimeout(() => {
      try {
        req.destroy();
      } catch {}
    }, 150);
    closeTimer.unref?.();
  });
}

export function createStandaloneServer({
  stateDir = resolveStateDir(process.env),
  csrfToken = crypto.randomBytes(24).toString("hex"),
  versionChecker = null,
  pluginUpdater = null,
  autoUpdateCheckEnabled = null,
  onUpdated = null,
  onAutoInstallEnabled = null,
  pluginRoot,
  runningVersion,
  serverInstanceId = crypto.randomBytes(8).toString("hex"),
  env = process.env
} = {}) {
  const effectiveRunningVersion =
    typeof runningVersion === "string" && runningVersion.trim()
      ? runningVersion.trim()
      : readLocalVersion(pluginRoot || DEFAULT_PLUGIN_ROOT);
  const sendJson = (res, status, payload, extraHeaders = {}) => {
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      ...NO_STORE_HEADERS,
      ...extraHeaders
    });
    res.end(JSON.stringify(payload));
  };

  return http.createServer(async (req, res) => {
    try {
      if (!isAllowedLocalRequest(req)) {
        sendJson(res, 403, { ok: false, error: "Forbidden origin or host" });
        return;
      }

      const rawUrl = typeof req.url === "string" ? req.url : "/";
      let url;
      try {
        if (!rawUrl.startsWith("/")) {
          throw new Error("Origin-form request target required");
        }
        url = new URL(rawUrl, "http://127.0.0.1");
      } catch {
        sendJson(res, 400, { ok: false, error: "Malformed request URL" });
        return;
      }

      if (req.method === "GET" && url.pathname === "/") {
        const scriptNonce = crypto.randomBytes(16).toString("base64");
        const html = renderPanelHtml(csrfToken, { scriptNonce });
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": buildStandaloneCspHeader(scriptNonce),
          ...NO_STORE_HEADERS
        });
        res.end(html);
        return;
      }

      if (req.method === "GET" && url.pathname === "/preload.js") {
        res.writeHead(200, {
          "Content-Type": "application/javascript; charset=utf-8",
          ...NO_STORE_HEADERS
        });
        res.end("/* standalone noop preload */\n");
        return;
      }

      if (url.pathname.startsWith("/api/")) {
        if (req.method !== "POST") {
          sendJson(res, 405, { ok: false, error: "Method Not Allowed (use POST)" }, { Allow: "POST" });
          return;
        }
        const providedToken = String(req.headers["x-agy-cmd-csrf"] || "");
        if (!timingSafeEqualStr(providedToken, csrfToken)) {
          sendJson(res, 401, { ok: false, error: "Invalid or missing CSRF token" });
          return;
        }
        const contentType = String(req.headers["content-type"] || "").trim();
        if (!/^application\/json(?:\s*;.*)?$/i.test(contentType)) {
          sendJson(res, 415, { ok: false, error: "Unsupported Media Type (expected application/json)" });
          return;
        }
        const parsed = await readJsonBody(req);
        if (!parsed.ok) {
          if (parsed.status === 413) {
            scheduleOversizedSocketClose(req, res);
          }
          sendJson(
            res,
            parsed.status,
            { ok: false, error: parsed.error },
            parsed.status === 413 ? { Connection: "close" } : {}
          );
          return;
        }
        if (url.pathname === VERSION_ROUTE) {
          const out = await handleVersionCheck(parsed.data, {
            stateDir,
            checker: versionChecker,
            autoCheckEnabled: autoUpdateCheckEnabled,
            env
          });
          sendJson(res, out.status, out.body);
          return;
        }
        if (url.pathname === UPDATE_ROUTE) {
          const out = await handlePluginUpdate(parsed.data, {
            stateDir,
            updater: pluginUpdater,
            onUpdated
          });
          sendJson(res, out.status, out.body);
          return;
        }
        if (url.pathname === AUTO_UPDATE_ACK_ROUTE) {
          const out = handleAutoUpdateAck(stateDir, parsed.data);
          sendJson(res, out.status, out.body);
          return;
        }
        const out = dispatchPanelApi(url.pathname, parsed.data, {
          stateDir,
          pluginRoot,
          runningVersion: effectiveRunningVersion,
          serverInstanceId,
          env
        });
        if (
          url.pathname === "/api/settings" &&
          out.status === 200 &&
          out.body?.autoUpdateInstallEffective === true &&
          (parsed.data?.autoUpdateInstall === true || parsed.data?.autoUpdateCheck === true) &&
          typeof onAutoInstallEnabled === "function"
        ) {
          void Promise.resolve(onAutoInstallEnabled()).catch(() => {});
        }
        sendJson(res, out.status, out.body);
        return;
      }

      res.writeHead(404, NO_STORE_HEADERS);
      res.end("Not Found");
    } catch {
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: "Internal server error" });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });
}

export function registerSidecarRoutes(
  app,
  {
    stateDir = resolveStateDir(process.env),
    csrfToken = "",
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
      const html = renderPanelHtml(csrfToken);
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

  for (const route of [
    "/api/state",
    "/api/settings",
    "/api/dismiss-onboarding",
    "/api/star-prompt",
    RESUME_NORMAL_SESSION_ROUTE,
    RESET_DIAGNOSTICS_ROUTE
  ]) {
    app.api(
      route,
      (rawData) => {
        const out = dispatchPanelApi(route, rawData, {
          stateDir,
          defaultConvId: app.config?.conversationId || "",
          pluginRoot,
          runningVersion: effectiveRunningVersion,
          serverInstanceId,
          env
        });
        if (
          route === "/api/settings" &&
          out.status === 200 &&
          out.body?.autoUpdateInstallEffective === true &&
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
          onUpdated
        })
      ),
    "POST"
  );

  app.api(
    AUTO_UPDATE_ACK_ROUTE,
    (rawData) => wrapJson(handleAutoUpdateAck(stateDir, rawData)),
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
 * `/_sidecar/new-conversation` routes.
 *
 * Official `sidecar_sdk/index.mjs` invokes `execFileSync(ANTIGRAVITY_AGENTAPI_EXE, ...)`
 * without `windowsHide: true`, which spawns a visible `conhost.exe` console flash on
 * Windows whenever `preload.js` resolves conversation metadata on tab/conversation switch,
 * and blocks the single-threaded sidecar event loop.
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
    if (titleOpt.value) {
      args.push(`--title=${titleOpt.value}`);
    }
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
    if (titleOpt.value) {
      args.push(`--title=${titleOpt.value}`);
    }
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
  if (env.SIDECAR_FORCE_HTTP === "1") return false;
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

export function createStandaloneRuntime({
  stateDir = resolveStateDir(process.env),
  csrfToken = crypto.randomBytes(24).toString("hex"),
  pluginRoot = DEFAULT_PLUGIN_ROOT,
  versionChecker = null,
  pluginUpdater = null,
  autoUpdateCheckEnabled = null,
  manifestPublicKeys,
  env = process.env,
  startupDelayMs = 1500,
  intervalMs = 6 * 60 * 60_000,
  exitOnUpdate = env?.AGY_CMD_STANDALONE_EXIT_ON_UPDATE === "1",
  exit = (code) => process.exit(code),
  log = (msg) => console.log(msg)
} = {}) {
  const updateMarkerPath = path.join(pluginRoot, UPDATE_MARKER_NAME);
  let scheduler = null;
  let server = null;

  const shutdownCleanly = createCleanShutdown({
    isBusy: () => isPluginUpdateInFlight() || hasActiveSidecarUpdateMarker(updateMarkerPath),
    exit,
    onClose: async () => {
      scheduler?.stop?.();
      if (server && server.listening) {
        await new Promise((resolveClose) => {
          server.close(() => resolveClose());
        });
      }
    }
  });

  const onStandaloneUpdated = (result) => {
    const nextVer = result?.version ? `v${result.version}` : "latest";
    if (exitOnUpdate) {
      const restartTimer = setTimeout(() => {
        void shutdownCleanly(0);
      }, 450);
      restartTimer.unref?.();
      return true;
    }
    log(`[agy-cmd panel] updated to ${nextVer}; restart standalone server to apply updated backend modules.`);
    return false;
  };

  scheduler = createAutoUpdateScheduler({
    stateDir,
    checker: versionChecker,
    updater: pluginUpdater,
    onUpdated: onStandaloneUpdated,
    env,
    ...(manifestPublicKeys ? { manifestPublicKeys } : {}),
    startupDelayMs,
    intervalMs
  });

  server = createStandaloneServer({
    stateDir,
    csrfToken,
    pluginRoot,
    versionChecker,
    pluginUpdater,
    autoUpdateCheckEnabled,
    onUpdated: onStandaloneUpdated,
    onAutoInstallEnabled: () => scheduler.triggerNow(),
    env
  });

  return { server, scheduler, shutdownCleanly };
}

// WHATWG Fetch / Chromium unsafe ports >= 1024 that browsers (ERR_UNSAFE_PORT) and Node undici fetch()
// reject when Windows/OS dynamic TCP ranges include 1024..15000.
export const WHATWG_BAD_EPHEMERAL_PORTS = Object.freeze(
  new Set([
    1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061,
    6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080
  ])
);

export async function listenOnSafeLoopbackPort(server, port = 0, { host = "127.0.0.1", maxAttempts = 24 } = {}) {
  const attempts = port === 0 ? Math.max(1, maxAttempts) : 1;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await new Promise((resolve, reject) => {
      const onListenError = (err) => reject(err);
      server.once("error", onListenError);
      server.listen(port, host, () => {
        server.off("error", onListenError);
        resolve();
      });
    });
    const addr = server.address();
    const boundPort = typeof addr === "object" && addr ? addr.port : port;
    if (port !== 0 || !WHATWG_BAD_EPHEMERAL_PORTS.has(boundPort)) {
      return boundPort;
    }
    if (attempt + 1 < attempts) {
      await new Promise((resolve) => server.close(resolve));
    }
  }
  const addr = server.address();
  return typeof addr === "object" && addr ? addr.port : port;
}

export async function start({ bootRecovery = null } = {}) {
  const stateDir = resolveStateDir(process.env);
  const csrfToken = crypto.randomBytes(24).toString("hex");
  const pluginRoot = DEFAULT_PLUGIN_ROOT;
  let recoveredOnBoot = bootRecovery?.status === "recovered";
  if (!bootRecovery && fs.existsSync(path.join(pluginRoot, UPDATE_MARKER_NAME))) {
    try {
      const { recoverInterruptedUpdate } = await import("./version-update.mjs");
      const rec = await recoverInterruptedUpdate(pluginRoot, { reclaimStale: true });
      recoveredOnBoot = rec?.status === "recovered";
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
    } catch {
      // Standalone mode
    }
  }

  if (shouldUseSidecarSdk(process.env, Boolean(SidecarApp))) {
    if (recoveredOnBoot && bootRecovery?.serverEntryChanged) {
      // Respawn cleanly with the freshly restored bootstrap entry via restart_policy: always.
      process.exit(0);
    }
    const updateMarkerPath = path.join(pluginRoot, UPDATE_MARKER_NAME);
    const app = new SidecarApp();
    let livenessGuard = null;
    let reloadWatcher = null;
    let autoUpdateScheduler = null;
    const shutdownCleanly = createCleanShutdown({
      isBusy: () => isPluginUpdateInFlight() || hasActiveSidecarUpdateMarker(updateMarkerPath),
      onClose: async () => {
        reloadWatcher?.stop?.();
        reloadWatcher = null;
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

    reloadWatcher = createBackendReloadWatcher({
      isUpdateBusy: () => isPluginUpdateBusy() || hasActiveSidecarUpdateMarker(updateMarkerPath),
      onChange: () => {
        // sidecar.json configures `"restart_policy": "always"`, so exiting 0 lets
        // Antigravity respawn server.mjs with newly synced ESM modules automatically.
        void shutdownCleanly(0);
      }
    });
    reloadWatcher.start();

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
      csrfToken,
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
    return;
  }

  const rawPort = Number.parseInt(process.env.AGY_CMD_PANEL_PORT || "0", 10);
  const port = Number.isInteger(rawPort) && rawPort >= 0 && rawPort <= 65535 ? rawPort : 0;
  const { server, scheduler, shutdownCleanly } = createStandaloneRuntime({
    stateDir,
    csrfToken,
    pluginRoot
  });
  process.once("SIGTERM", () => {
    void shutdownCleanly(0);
  });
  process.once("SIGINT", () => {
    void shutdownCleanly(0);
  });
  let boundPort;
  try {
    boundPort = await listenOnSafeLoopbackPort(server, port, { host: "127.0.0.1" });
  } catch (err) {
    console.error(`[agy-cmd panel] failed to listen on 127.0.0.1:${port}: ${err?.message || err}`);
    throw err;
  }
  server.on("error", (err) => {
    console.error(`[agy-cmd panel] server error: ${err?.message || err}`);
  });
  scheduler.start();
  console.log(`[agy-cmd panel] listening at http://127.0.0.1:${boundPort}`);
}
