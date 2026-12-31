import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MANIFEST_SIGNING_PUBLIC_KEYS, verifyManifestSignature } from "./manifest-signature.mjs";

export const REPO = "zou172866/Antigravity-agy-cmd";
export const RELEASES_URL = `https://github.com/${REPO}/releases`;
export const LATEST_RELEASE_API = `https://api.github.com/repos/${REPO}/releases/latest`;
// The root latest.json stays available for already installed v5.0.0–v5.0.3 panels.
const CHANNEL_MAJOR = "5";
export const UPDATE_MANIFEST_PATH = `updates/v${CHANNEL_MAJOR}/latest.json`;
export const LATEST_MANIFEST_RAW_URL = `https://raw.githubusercontent.com/${REPO}/main/${UPDATE_MANIFEST_PATH}`;
export const LATEST_MANIFEST_JSDELIVR_URL = `https://cdn.jsdelivr.net/gh/${REPO}@main/${UPDATE_MANIFEST_PATH}`;
export const CN_MIRROR_PREFIXES = Object.freeze([
  "https://ghfast.top/",
  "https://gh-proxy.com/"
]);
export const VALID_UPDATE_SOURCES = new Set(["auto", "official", "cn"]);
export const VERSION_ROUTE = "/api/version";
export const RELEASE_DOWNLOAD_PREFIX = `https://github.com/${REPO}/releases/download/`;

const MANIFEST_ALLOWED_HOSTS = new Set([
  "cdn.jsdelivr.net",
  "raw.githubusercontent.com",
  "ghfast.top",
  "gh-proxy.com",
  "github.com",
  "objects.githubusercontent.com"
]);
const MANIFEST_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_MANIFEST_REDIRECTS = 4;
const MAX_UNSPECIFIED_RATE_LIMITS = 4;
const MANUAL_DEDUPE_MS = 5000;
const DEFAULT_PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const digits = /^\d+$/;
const order = (a, b) => (a === b ? 0 : a > b ? 1 : -1);
const numericOrder = (a, b) => order(a.length, b.length) || order(a, b);

/**
 * Single canonical v5 Node release package filename (`agy-cmd-node-v<VER>.zip`).
 */
export function releaseAssetNameForVersion(version) {
  const clean = String(version || "").trim().replace(/^v/i, "");
  return clean ? `agy-cmd-node-v${clean}.zip` : "";
}

export function isAllowedReleaseAssetName(assetName, version) {
  const expected = releaseAssetNameForVersion(version);
  return Boolean(expected && typeof assetName === "string" && assetName.trim() === expected);
}

export function releaseAssetUrlForTag(releaseTag, assetName) {
  return `${RELEASE_DOWNLOAD_PREFIX}${releaseTag}/${assetName}`;
}

export function normalizeUpdateSource(source) {
  return typeof source === "string" && VALID_UPDATE_SOURCES.has(source.trim())
    ? source.trim()
    : "auto";
}

export function resolveEffectiveUpdateSource(source = "auto", lang = "zh") {
  const normalized = normalizeUpdateSource(source);
  if (normalized === "cn" || normalized === "official") return normalized;
  return typeof lang === "string" && lang.trim().toLowerCase().startsWith("en")
    ? "official"
    : "cn";
}

export function buildVersionCheckCandidates({ source = "auto", lang = "zh", useStaticManifest = true } = {}) {
  if (!useStaticManifest) {
    return [{ kind: "githubApi", url: LATEST_RELEASE_API }];
  }
  const effective = resolveEffectiveUpdateSource(source, lang);
  if (effective === "cn") {
    return [
      { kind: "manifest", url: LATEST_MANIFEST_JSDELIVR_URL },
      ...CN_MIRROR_PREFIXES.map((prefix) => ({ kind: "manifest", url: `${prefix}${LATEST_MANIFEST_RAW_URL}` })),
      { kind: "manifest", url: LATEST_MANIFEST_RAW_URL },
      { kind: "githubApi", url: LATEST_RELEASE_API }
    ];
  }
  return [
    { kind: "manifest", url: LATEST_MANIFEST_RAW_URL },
    { kind: "manifest", url: LATEST_MANIFEST_JSDELIVR_URL },
    { kind: "githubApi", url: LATEST_RELEASE_API }
  ];
}

export function parseStaticReleaseManifest(data, { publicKeys = MANIFEST_SIGNING_PUBLIC_KEYS } = {}) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const rawTag = typeof data.tag === "string" ? data.tag.trim() : "";
  const rawVer = typeof data.version === "string" ? data.version.trim() : rawTag;
  const parsed = parseVersion(rawVer);
  if (!parsed || parsed.core[0] !== CHANNEL_MAJOR || parsed.pre.length > 0) return null;
  const releaseTag = rawTag || `v${parsed.version}`;
  const parsedTag = parseVersion(releaseTag);
  if (!parsedTag || parsedTag.version !== parsed.version) return null;
  const releaseUrl = `${RELEASES_URL}/tag/${encodeURIComponent(releaseTag)}`;
  const assetName = typeof data.assetName === "string" ? data.assetName.trim() : "";
  const assetUrl = typeof data.assetUrl === "string" ? data.assetUrl.trim() : "";
  const assetSha256 = typeof data.assetSha256 === "string" ? data.assetSha256.trim().toLowerCase() : "";
  const assetFormat = typeof data.assetFormat === "string" ? data.assetFormat.trim().toLowerCase() : "";
  const expectedAssetUrl = releaseAssetUrlForTag(releaseTag, assetName);
  const hasValidAsset =
    isAllowedReleaseAssetName(assetName, parsed.version) &&
    assetFormat === "zip" &&
    assetUrl === expectedAssetUrl &&
    /^[0-9a-f]{64}$/.test(assetSha256);
  if (!hasValidAsset) return null;
  const sigCheck = verifyManifestSignature(data, { publicKeys });
  if (!sigCheck.ok) return null;
  return {
    latestVersion: parsed.version,
    releaseTag,
    releaseUrl,
    publishedAt: typeof data.publishedAt === "string" ? data.publishedAt : "",
    assetName,
    assetUrl,
    assetSha256,
    assetFormat: "zip",
    signatureKeyId: sigCheck.keyId,
    signature: {
      alg: data.signature.alg.trim().toLowerCase(),
      keyId: sigCheck.keyId,
      value: data.signature.value.trim()
    },
    manifestVerified: true
  };
}

/**
 * Parse a SemVer 2.0 version string (with optional leading `v`).
 * Rejects leading-zero numeric pre-release identifiers.
 */
export function parseVersion(value) {
  if (typeof value !== "string") return null;
  const match =
    /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(
      value.trim()
    );
  if (!match) return null;
  const pre = match[4] ? match[4].split(".") : [];
  if (pre.some((id) => /^0\d+$/.test(id))) return null;
  return {
    core: match.slice(1, 4),
    pre,
    version: match[0].replace(/^v/, "")
  };
}

/**
 * Compare two SemVer strings: returns -1, 0, 1, or null if either is invalid.
 */
export function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return null;
  for (let i = 0; i < 3; i++) {
    const cmp = numericOrder(left.core[i], right.core[i]);
    if (cmp) return cmp;
  }
  if (!left.pre.length || !right.pre.length) {
    return order(!left.pre.length, !right.pre.length);
  }
  for (let i = 0; i < Math.min(left.pre.length, right.pre.length); i++) {
    const x = left.pre[i];
    const y = right.pre[i];
    const xn = digits.test(x);
    const yn = digits.test(y);
    const cmp = xn && yn ? numericOrder(x, y) : xn !== yn ? order(yn, xn) : order(x, y);
    if (cmp) return cmp;
  }
  return order(left.pre.length, right.pre.length);
}

/**
 * Read normalized version from plugin.json or package.json under pluginRoot.
 */
export function readLocalVersion(pluginRoot = DEFAULT_PLUGIN_ROOT) {
  for (const filename of ["plugin.json", "package.json"]) {
    try {
      const raw = readFileSync(path.join(pluginRoot, filename), "utf8").replace(/^\uFEFF/, "");
      const parsed = JSON.parse(raw);
      const normalized = parseVersion(parsed?.version)?.version;
      if (normalized) return normalized;
    } catch {}
  }
  return "";
}

function getHeader(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") return headers.get(name);
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v == null ? null : String(v);
  }
  return null;
}

function getRetryAt(headers, currentNow) {
  const readDeadline = (name, offset = 0) => {
    const seconds = getHeader(headers, name);
    if (!seconds || !/^\d+$/.test(seconds.trim())) return 0;
    const deadline = offset + Number(seconds.trim()) * 1000;
    return deadline > currentNow && Number.isFinite(new Date(deadline).getTime()) ? deadline : 0;
  };
  const retryAt = readDeadline("retry-after", currentNow);
  const resetAt = getHeader(headers, "x-ratelimit-remaining") === "0" ? readDeadline("x-ratelimit-reset") : 0;
  return Math.max(retryAt, resetAt) || null;
}

function approvedManifestUrl(value, base) {
  if (typeof value !== "string" || !value.trim()) return null;
  let url = null;
  try {
    url = base ? new URL(value, base) : new URL(value);
  } catch {
    return null;
  }
  if (
    !url ||
    url.protocol !== "https:" ||
    !MANIFEST_ALLOWED_HOSTS.has(url.hostname) ||
    url.port ||
    url.username ||
    url.password
  ) {
    return null;
  }
  return url.href;
}

async function readBoundedJson(res, signal, maxBytes = MAX_MANIFEST_BYTES) {
  const declaredLength = Number(getHeader(res.headers, "content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    void res.body?.cancel?.().catch(() => {});
    return { ok: false, reason: "invalidRelease" };
  }
  if (res.body && typeof res.body.getReader === "function") {
    const chunks = [];
    let size = 0;
    const reader = res.body.getReader();
    try {
      while (true) {
        signal.throwIfAborted();
        const { value, done } = await reader.read();
        if (done) {
          const text = Buffer.concat(chunks, size).toString("utf8").replace(/^\uFEFF/, "");
          return { ok: true, data: JSON.parse(text) };
        }
        size += value.byteLength;
        if (size > maxBytes) {
          void reader.cancel?.().catch(() => {});
          return { ok: false, reason: "invalidRelease" };
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
  }
  if (typeof res.arrayBuffer === "function") {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) return { ok: false, reason: "invalidRelease" };
    return { ok: true, data: JSON.parse(buf.toString("utf8").replace(/^\uFEFF/, "")) };
  }
  if (typeof res.text === "function") {
    const text = String(await res.text());
    if (Buffer.byteLength(text, "utf8") > maxBytes) return { ok: false, reason: "invalidRelease" };
    return { ok: true, data: JSON.parse(text.replace(/^\uFEFF/, "")) };
  }
  if (typeof res.json === "function") {
    return { ok: true, data: await res.json() };
  }
  return { ok: false, reason: "invalidRelease" };
}

async function fetchManifestJson(startUrl, { fetchImpl, signal, maxBytes = MAX_MANIFEST_BYTES }) {
  let url = approvedManifestUrl(startUrl);
  if (!url) return { ok: false, reason: "redirect" };

  for (let hop = 0; hop <= MAX_MANIFEST_REDIRECTS; hop++) {
    const res = await fetchImpl(url, {
      headers: { Accept: "application/json", "User-Agent": "agy-cmd" },
      redirect: "manual",
      signal
    });
    if (res.url && !approvedManifestUrl(res.url)) {
      void res.body?.cancel?.().catch(() => {});
      return { ok: false, reason: "redirect" };
    }
    if (MANIFEST_REDIRECT_STATUSES.has(res.status)) {
      void res.body?.cancel?.().catch(() => {});
      const nextUrl = approvedManifestUrl(getHeader(res.headers, "location"), url);
      if (!nextUrl) return { ok: false, reason: "redirect" };
      url = nextUrl;
      continue;
    }
    if (!res.ok) {
      void res.body?.cancel?.().catch(() => {});
      return { ok: false, reason: res.status === 404 ? "noRelease" : "http", httpStatus: res.status };
    }
    return readBoundedJson(res, signal, maxBytes);
  }
  return { ok: false, reason: "redirect" };
}

/**
 * Select the published `agy-cmd-node-v<version>.zip` asset from GitHub Releases API (display-only;
 * unsigned GitHub API responses are never eligible for installation).
 */
export function selectReleasePackageAsset(assets, version, releaseTag = "") {
  if (!Array.isArray(assets) || !version) return null;
  const expectedTags = releaseTag ? [releaseTag] : [`v${version}`, version];
  const expectedName = releaseAssetNameForVersion(version);
  const allowedUrls = new Set(expectedTags.map((t) => releaseAssetUrlForTag(t, expectedName)));
  for (const asset of assets) {
    if (!asset || asset.name !== expectedName) continue;
    const url = typeof asset.browser_download_url === "string" ? asset.browser_download_url.trim() : "";
    if (!allowedUrls.has(url)) continue;
    const digest = typeof asset.digest === "string" ? asset.digest.trim() : "";
    const match = /^sha256:([0-9a-f]{64})$/i.exec(digest);
    if (!match) continue;
    return {
      assetName: expectedName,
      assetUrl: url,
      assetSha256: match[1].toLowerCase(),
      assetFormat: "zip"
    };
  }
  return null;
}

/**
 * Create a rate-limit-aware, single-flight release version checker with mirror fallback.
 */
export function createVersionChecker({
  getCurrentVersion = () => readLocalVersion(),
  getUpdateSource = () => "auto",
  getLang = () => "zh",
  useStaticManifest = false,
  manifestPublicKeys = MANIFEST_SIGNING_PUBLIC_KEYS,
  fetchImpl = (...args) => fetch(...args),
  now = Date.now,
  successTtlMs = 6 * 60 * 60_000,
  failureTtlMs = 30 * 60_000,
  timeoutMs = 5000
} = {}) {
  const sourceStates = new Map();
  const getSourceState = (sourceKey) => {
    let slot = sourceStates.get(sourceKey);
    if (!slot) {
      slot = {
        cached: null,
        nextAutoAt: 0,
        manualReuseUntil: 0,
        inFlight: null,
        inFlightVersion: "",
        requestGen: 0,
        unspecifiedRateLimits: 0
      };
      sourceStates.set(sourceKey, slot);
    }
    return slot;
  };

  async function load(currentVersion, { source, lang } = {}) {
    const makeResult = (status, fields = {}) => ({
      ok: status !== "error",
      status,
      currentVersion,
      ...fields
    });
    const makeError = (reason, fields = {}) => makeResult("error", { reason, ...fields });
    const candidates = buildVersionCheckCandidates({
      source: source ?? getUpdateSource?.() ?? "auto",
      lang: lang ?? getLang?.() ?? "zh",
      useStaticManifest
    });

    let lastError = null;
    for (const candidate of candidates) {
      const signal = AbortSignal.timeout(timeoutMs);
      try {
        if (candidate.kind === "manifest") {
          const fetched = await fetchManifestJson(candidate.url, { fetchImpl, signal });
          if (!fetched.ok) {
            lastError = makeError(
              fetched.reason,
              fetched.httpStatus !== undefined ? { httpStatus: fetched.httpStatus } : {}
            );
            continue;
          }
          const parsed = parseStaticReleaseManifest(fetched.data, { publicKeys: manifestPublicKeys });
          if (!parsed) {
            lastError = makeError("invalidRelease");
            continue;
          }
          const isNewer = compareVersions(parsed.latestVersion, currentVersion) > 0;
          if (isNewer) {
            return makeResult("update", parsed);
          }
          return makeResult("current", {
            latestVersion: parsed.latestVersion,
            releaseTag: parsed.releaseTag,
            releaseUrl: parsed.releaseUrl
          });
        }

        // GitHub Releases API fallback: display-only (`manifestVerified: false`), never auto- or manually installed.
        const res = await fetchImpl(candidate.url, {
          headers: { Accept: "application/vnd.github+json", "User-Agent": "agy-cmd" },
          redirect: "error",
          signal
        });
        if (!res.ok) {
          if (
            res.status === 429 ||
            (res.status === 403 &&
              (getHeader(res.headers, "retry-after") ||
                getHeader(res.headers, "x-ratelimit-remaining") === "0" ||
                /\bsecondary rate limit\b/i.test((await res.json().catch(() => null))?.message || "")))
          ) {
            return makeError("rateLimit", { retryAt: getRetryAt(res.headers, now()) });
          }
          if (res.status === 404) return makeError("noRelease");
          return makeError("http", { httpStatus: res.status });
        }

        const data = await res.json();
        const latest = parseVersion(data?.tag_name);
        if (!latest || latest.core[0] !== CHANNEL_MAJOR || latest.pre.length > 0 || data?.draft || data?.prerelease) {
          return makeError("invalidRelease");
        }
        const releaseTag = data.tag_name.trim();
        const releaseUrl = `${RELEASES_URL}/tag/${encodeURIComponent(releaseTag)}`;
        const isNewer = compareVersions(latest.version, currentVersion) > 0;
        const pkgAsset = selectReleasePackageAsset(data?.assets, latest.version, releaseTag);
        if (isNewer) {
          return makeResult("update", {
            latestVersion: latest.version,
            releaseTag,
            releaseUrl,
            publishedAt: typeof data?.published_at === "string" ? data.published_at : "",
            ...(pkgAsset ? pkgAsset : {}),
            manifestVerified: false
          });
        }
        return makeResult("current", {
          latestVersion: latest.version,
          releaseTag,
          releaseUrl
        });
      } catch (err) {
        const reason =
          signal.aborted || err?.name === "TimeoutError" || err?.name === "AbortError"
            ? "timeout"
            : err instanceof SyntaxError
              ? "invalidRelease"
              : "network";
        lastError = makeError(reason);
        if (candidate.kind === "githubApi") {
          return lastError;
        }
      }
    }
    return lastError || makeError("network");
  }

  return async function check(mode = "manual", { fresh = false, source, lang } = {}) {
    const currentVersion = String(getCurrentVersion?.() || "").trim();
    if (mode !== "manual" && mode !== "auto") {
      return { ok: false, status: "error", currentVersion, reason: "invalidMode" };
    }
    const automatic = mode === "auto";
    if (!parseVersion(currentVersion)) {
      return automatic
        ? { ok: true, status: "idle", currentVersion }
        : { ok: false, status: "error", currentVersion, reason: "localVersion" };
    }

    const effectiveSource = resolveEffectiveUpdateSource(
      source ?? getUpdateSource?.() ?? "auto",
      lang ?? getLang?.() ?? "zh"
    );
    const slot = getSourceState(effectiveSource);

    if (
      slot.cached?.reason === "rateLimit" &&
      (now() < slot.cached.retryAt || (automatic && slot.unspecifiedRateLimits >= MAX_UNSPECIFIED_RATE_LIMITS))
    ) {
      return automatic ? { ok: true, status: "idle", currentVersion } : slot.cached;
    }

    const dedupeManual = !automatic && !fresh;
    const activeFlight = slot.inFlight && slot.inFlightVersion === currentVersion ? slot.inFlight : null;
    if (
      dedupeManual &&
      !activeFlight &&
      slot.cached &&
      slot.cached.status !== "error" &&
      slot.cached.currentVersion === currentVersion &&
      now() < slot.manualReuseUntil
    ) {
      return slot.cached;
    }

    const shouldFetch =
      !activeFlight &&
      (!automatic || !slot.cached || slot.cached.currentVersion !== currentVersion || now() >= slot.nextAutoAt);

    let pending = activeFlight;
    if (shouldFetch) {
      const gen = ++slot.requestGen;
      const reqPromise = load(currentVersion, { source: effectiveSource, lang })
        .then((value) => {
          let normalized = value;
          if (gen === slot.requestGen) {
            slot.unspecifiedRateLimits =
              value.reason === "rateLimit" && value.retryAt === null
                ? Math.min(slot.unspecifiedRateLimits + 1, MAX_UNSPECIFIED_RATE_LIMITS)
                : 0;
            if (value.reason === "rateLimit") {
              const retryAt = value.retryAt ?? now() + 60_000 * 2 ** (slot.unspecifiedRateLimits - 1);
              normalized = { ...value, retryAt };
            }
            slot.cached = normalized;
            slot.nextAutoAt =
              normalized.retryAt ?? now() + (normalized.status === "error" ? failureTtlMs : successTtlMs);
          } else if (value.reason === "rateLimit" && value.retryAt == null) {
            normalized = { ...value, retryAt: now() + 60_000 };
          }
          return normalized;
        })
        .finally(() => {
          if (slot.inFlight === reqPromise) {
            slot.inFlight = null;
            slot.inFlightVersion = "";
          }
        });
      slot.inFlight = reqPromise;
      slot.inFlightVersion = currentVersion;
      pending = reqPromise;
    }

    const value = await (pending || slot.cached);
    if (dedupeManual && value.status !== "error" && slot.cached === value) {
      slot.manualReuseUntil = now() + MANUAL_DEDUPE_MS;
    }
    if (automatic && value.status === "error") {
      return { ok: true, status: "idle", currentVersion };
    }
    return value;
  };
}
