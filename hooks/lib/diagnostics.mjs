import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { nonEmptyString, sanitizeConversationId } from "./common.mjs";
import { resolveLockWaitMs, sleepSyncMs, withFileLock, writeFileAtomic } from "./fs-atomic.mjs";

const DIAGNOSTICS_FILENAME = "diagnostics.json";
const WORKER_IDENTITIES_FILENAME = "worker-identities.json";
const DIAGNOSTICS_LOCK_FILENAME = ".diagnostics.lock";
const WORKER_IDENTITIES_LOCK_FILENAME = ".worker-identities.lock";
const DIAGNOSTICS_LOCK_STALE_MS = 2000;
const DIAGNOSTICS_LOCK_DEAD_PID_GRACE_MS = 100;
const DIAGNOSTICS_LOCK_DEFAULT_WAIT_MS = 400;
const DIAGNOSTICS_LOCK_STEP_MS = 8;
const WORKER_IDENTITY_REWRITE_SKIP_MS = 60_000;
const MAX_HOST_BUCKETS = 32;
const MAX_WORKER_ENTRIES = 200;
const WORKER_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const HEAD_FINGERPRINT_BYTES = 4096;

const ALLOWED_DIAGNOSTIC_REASONS = new Set([
  "unknown_transcript_receipt",
  "pending_receipt_out_of_window",
  "transcript_parse_unknown",
  "transcript_rolled_over_unknown",
  "optional_role_unavailable",
  "worker_identity_unknown"
]);

function withDiagnosticsFileLock(stateDir, lockName, fn) {
  const lockPath = path.join(stateDir, lockName);
  const maxWaitMs = resolveLockWaitMs({
    envVarName: "AGY_CMD_DIAGNOSTICS_LOCK_WAIT_MS",
    defaultWaitMs: DIAGNOSTICS_LOCK_DEFAULT_WAIT_MS
  });
  return withFileLock(lockPath, fn, {
    maxWaitMs,
    staleMs: DIAGNOSTICS_LOCK_STALE_MS,
    deadPidGraceMs: DIAGNOSTICS_LOCK_DEAD_PID_GRACE_MS,
    stepMs: DIAGNOSTICS_LOCK_STEP_MS,
    reentrant: true
  });
}

function writeJsonAtomicBestEffort(filePath, obj) {
  try {
    writeFileAtomic(filePath, JSON.stringify(obj, null, 2) + "\n", {
      maxAttempts: 8,
      retryBaseMs: 8,
      busyCode: "DIAGNOSTICS_WRITE_BUSY",
      label: "diagnostics file"
    });
    return true;
  } catch {
    // Non-critical local telemetry; never disrupt hooks
    return false;
  }
}

function readJsonWithStatus(filePath, fallback) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
      if (!raw.trim()) {
        if (attempt < 3) {
          sleepSyncMs(8 * (attempt + 1));
          continue;
        }
        return { ok: true, missing: false, ioError: false, data: fallback };
      }
      const parsed = JSON.parse(raw);
      return {
        ok: true,
        missing: false,
        ioError: false,
        data: parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : fallback
      };
    } catch (err) {
      if (err?.code === "ENOENT") {
        return { ok: true, missing: true, ioError: false, data: fallback };
      }
      const retryable =
        attempt < 3 && (err?.code === "EBUSY" || err?.code === "EPERM" || err?.code === "EACCES");
      if (retryable) {
        sleepSyncMs(8 * (attempt + 1));
        continue;
      }
      if (err instanceof SyntaxError) {
        return { ok: true, missing: false, ioError: false, data: fallback };
      }
      return { ok: false, missing: false, ioError: true, data: fallback };
    }
  }
  return { ok: false, missing: false, ioError: true, data: fallback };
}

function readJsonSafe(filePath, fallback) {
  return readJsonWithStatus(filePath, fallback).data;
}

function sanitizeHostToken(raw, fallback = "unknown") {
  const s = nonEmptyString(raw).replace(/[^A-Za-z0-9._-]/g, "").slice(0, 32);
  return s || fallback;
}

export function detectHostVersion(payload = {}, env = process.env) {
  const p = payload && typeof payload === "object" ? payload : {};
  const e = env && typeof env === "object" ? env : {};
  const raw =
    nonEmptyString(p.hostVersion) ||
    nonEmptyString(p.host_version) ||
    nonEmptyString(p.appVersion) ||
    nonEmptyString(p.app_version) ||
    nonEmptyString(p.metadata?.hostVersion) ||
    nonEmptyString(p.metadata?.host_version) ||
    nonEmptyString(e.ANTIGRAVITY_VERSION) ||
    nonEmptyString(e.ANTIGRAVITY_HOST_VERSION);
  return sanitizeHostToken(raw, "unknown");
}

/**
 * Record privacy-safe local diagnostic counters grouped by host surface and version.
 * Stores strictly aggregate integer counts (zero chat text, zero logs, zero paths).
 */
export function recordHostDiagnostic(
  stateDir,
  { surface = "unknown", hostVersion = "unknown", reason = "", count = 1, nowIso = null } = {}
) {
  if (!stateDir || !ALLOWED_DIAGNOSTIC_REASONS.has(reason)) return false;
  const inc = Number.isFinite(Number(count)) && Number(count) > 0 ? Math.floor(Number(count)) : 1;
  const filePath = path.join(stateDir, DIAGNOSTICS_FILENAME);
  const ts = typeof nowIso === "string" && nowIso.trim() ? nowIso.trim() : new Date().toISOString();
  try {
    return withDiagnosticsFileLock(stateDir, DIAGNOSTICS_LOCK_FILENAME, () => {
      const readRes = readJsonWithStatus(filePath, { version: 1, updatedAt: "", buckets: {} });
      if (readRes.ioError) return false;
      const store = readRes.data;
      const buckets =
        store.buckets && typeof store.buckets === "object" && !Array.isArray(store.buckets)
          ? { ...store.buckets }
          : {};
      const bucketKey = `${sanitizeHostToken(surface)}@${sanitizeHostToken(hostVersion)}`;

      const existing =
        buckets[bucketKey] && typeof buckets[bucketKey] === "object" && !Array.isArray(buckets[bucketKey])
          ? { ...buckets[bucketKey] }
          : { surface: sanitizeHostToken(surface), hostVersion: sanitizeHostToken(hostVersion), counts: {}, lastSeenAt: ts };
      const counts =
        existing.counts && typeof existing.counts === "object" && !Array.isArray(existing.counts)
          ? { ...existing.counts }
          : {};
      counts[reason] = (Number.isFinite(Number(counts[reason])) ? Math.floor(Number(counts[reason])) : 0) + inc;
      existing.counts = counts;
      existing.lastSeenAt = ts;
      buckets[bucketKey] = existing;

      const keys = Object.keys(buckets);
      if (keys.length > MAX_HOST_BUCKETS) {
        keys
          .sort((a, b) => String(buckets[a]?.lastSeenAt || "").localeCompare(String(buckets[b]?.lastSeenAt || "")))
          .slice(0, keys.length - MAX_HOST_BUCKETS)
          .forEach((k) => {
            delete buckets[k];
          });
      }

      return writeJsonAtomicBestEffort(filePath, { version: 1, updatedAt: ts, buckets });
    });
  } catch {
    return false;
  }
}

export function readHostDiagnostics(stateDir) {
  if (!stateDir) return { version: 1, updatedAt: "", totals: {}, buckets: {} };
  const filePath = path.join(stateDir, DIAGNOSTICS_FILENAME);
  const store = readJsonSafe(filePath, { version: 1, updatedAt: "", buckets: {} });
  const buckets = store.buckets && typeof store.buckets === "object" && !Array.isArray(store.buckets)
    ? store.buckets
    : {};
  const totals = {};
  for (const bucket of Object.values(buckets)) {
    if (!bucket || typeof bucket !== "object" || !bucket.counts || typeof bucket.counts !== "object") continue;
    for (const [reason, rawVal] of Object.entries(bucket.counts)) {
      if (!ALLOWED_DIAGNOSTIC_REASONS.has(reason)) continue;
      const n = Number(rawVal);
      if (Number.isFinite(n) && n > 0) {
        totals[reason] = (totals[reason] || 0) + Math.floor(n);
      }
    }
  }
  return {
    version: 1,
    updatedAt: typeof store.updatedAt === "string" ? store.updatedAt : "",
    totals,
    buckets
  };
}

export function resetHostDiagnostics(stateDir) {
  if (!stateDir) return false;
  const filePath = path.join(stateDir, DIAGNOSTICS_FILENAME);
  try {
    return withDiagnosticsFileLock(stateDir, DIAGNOSTICS_LOCK_FILENAME, () => {
      try {
        fs.unlinkSync(filePath);
        return true;
      } catch (err) {
        if (err?.code === "ENOENT") return true;
        return writeJsonAtomicBestEffort(filePath, { version: 1, updatedAt: new Date().toISOString(), buckets: {} });
      }
    });
  } catch {
    return false;
  }
}

export function hasPersistedWorkerIdentities(stateDir) {
  if (!stateDir) return false;
  try {
    return fs.existsSync(path.join(stateDir, WORKER_IDENTITIES_FILENAME));
  } catch {
    return false;
  }
}

/**
 * Compute a generation fingerprint for a transcript file so positive Worker identity
 * evidence stays bound to the exact conversation trajectory and invalidates on rewind/truncation.
 */
export function computeTranscriptGeneration(transcriptPath, preloaded = null) {
  if (!transcriptPath) return null;
  if (preloaded && Buffer.isBuffer(preloaded.headBuf) && preloaded.fileSize > 0) {
    const slice = preloaded.headBuf.length > HEAD_FINGERPRINT_BYTES
      ? preloaded.headBuf.subarray(0, HEAD_FINGERPRINT_BYTES)
      : preloaded.headBuf;
    const normPath = process.platform === "win32" ? path.resolve(transcriptPath).toLowerCase() : path.resolve(transcriptPath);
    return {
      pathHash: crypto.createHash("sha256").update(normPath).digest("hex").slice(0, 20),
      headDigest: crypto.createHash("sha256").update(slice).digest("hex").slice(0, 20),
      fileSize: preloaded.fileSize
    };
  }
  let fd = null;
  try {
    const st = fs.statSync(transcriptPath);
    if (!st.isFile() || st.size === 0) return null;
    const readLen = Math.min(st.size, HEAD_FINGERPRINT_BYTES);
    const buf = Buffer.allocUnsafe(readLen);
    fd = fs.openSync(transcriptPath, "r");
    const bytesRead = fs.readSync(fd, buf, 0, readLen, 0);
    const normPath = process.platform === "win32" ? path.resolve(transcriptPath).toLowerCase() : path.resolve(transcriptPath);
    return {
      pathHash: crypto.createHash("sha256").update(normPath).digest("hex").slice(0, 20),
      headDigest: crypto.createHash("sha256").update(buf.subarray(0, bytesRead)).digest("hex").slice(0, 20),
      fileSize: st.size
    };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

export function recordConfirmedWorkerIdentity(
  stateDir,
  convId,
  generation,
  source = "transcript",
  nowMs = Date.now()
) {
  const safeId = sanitizeConversationId(convId);
  if (!stateDir || !safeId || !generation?.pathHash || !generation?.headDigest) return false;
  const filePath = path.join(stateDir, WORKER_IDENTITIES_FILENAME);
  const safeSource = sanitizeHostToken(source, "transcript");

  // Fast-path skip to avoid lock/write churn on steady-state repeated hook invocations
  // once this exact worker generation is already persisted and recently refreshed.
  const quick = readJsonWithStatus(filePath, { version: 1, entries: {} });
  if (quick.ok && !quick.missing) {
    const qPrev = quick.data?.entries?.[safeId];
    if (
      qPrev &&
      typeof qPrev === "object" &&
      qPrev.pathHash === generation.pathHash &&
      qPrev.headDigest === generation.headDigest &&
      Number(qPrev.minSize || generation.fileSize) <= generation.fileSize &&
      qPrev.source === safeSource &&
      nowMs >= Number(qPrev.updatedAtMs || 0) &&
      nowMs - Number(qPrev.updatedAtMs || 0) < WORKER_IDENTITY_REWRITE_SKIP_MS
    ) {
      return true;
    }
  }

  try {
    return withDiagnosticsFileLock(stateDir, WORKER_IDENTITIES_LOCK_FILENAME, () => {
      const readRes = readJsonWithStatus(filePath, { version: 1, entries: {} });
      if (readRes.ioError) return false;
      const store = readRes.data;
      const entries =
        store.entries && typeof store.entries === "object" && !Array.isArray(store.entries)
          ? { ...store.entries }
          : {};

      // Prune expired entries opportunistically
      for (const [k, v] of Object.entries(entries)) {
        if (!v || typeof v !== "object" || nowMs - Number(v.updatedAtMs || 0) > WORKER_TTL_MS) {
          delete entries[k];
        }
      }

      const prev = entries[safeId];
      const sameGen = prev && prev.pathHash === generation.pathHash && prev.headDigest === generation.headDigest;
      entries[safeId] = {
        pathHash: generation.pathHash,
        headDigest: generation.headDigest,
        minSize: sameGen
          ? Math.min(Number(prev.minSize || generation.fileSize), generation.fileSize)
          : generation.fileSize,
        lastSize: generation.fileSize,
        source: safeSource,
        updatedAtMs: nowMs
      };

      const keys = Object.keys(entries);
      if (keys.length > MAX_WORKER_ENTRIES) {
        keys
          .sort((a, b) => Number(entries[a]?.updatedAtMs || 0) - Number(entries[b]?.updatedAtMs || 0))
          .slice(0, keys.length - MAX_WORKER_ENTRIES)
          .forEach((k) => {
            delete entries[k];
          });
      }

      return writeJsonAtomicBestEffort(filePath, { version: 1, entries });
    });
  } catch {
    return false;
  }
}

/**
 * Look up persisted positive Worker evidence for a session & transcript generation.
 * Automatically invalidates and clears stale evidence if the transcript was rewound or replaced.
 */
export function lookupConfirmedWorkerIdentity(stateDir, convId, generationOrGetter, nowMs = Date.now()) {
  const safeId = sanitizeConversationId(convId);
  if (!stateDir || !safeId || !generationOrGetter) return null;
  const filePath = path.join(stateDir, WORKER_IDENTITIES_FILENAME);
  const readRes = readJsonWithStatus(filePath, { version: 1, entries: {} });
  if (readRes.ioError || readRes.missing) return null;
  const store = readRes.data;
  const entries = store.entries && typeof store.entries === "object" && !Array.isArray(store.entries)
    ? store.entries
    : {};
  const entry = entries[safeId];
  if (!entry || typeof entry !== "object") return null;
  if (nowMs - Number(entry.updatedAtMs || 0) > WORKER_TTL_MS) return null;

  const generation = typeof generationOrGetter === "function" ? generationOrGetter() : generationOrGetter;
  if (!generation?.pathHash || !generation?.headDigest) return null;

  const samePath = entry.pathHash === generation.pathHash;
  const sameHead = entry.headDigest === generation.headDigest;
  const notRewound = generation.fileSize >= Number(entry.minSize || 0);

  if (samePath && sameHead && notRewound) {
    return {
      confirmed: true,
      source: entry.source || "persisted_evidence"
    };
  }

  // Transcript was replaced or rewound to an earlier generation: invalidate stale evidence under lock
  try {
    withDiagnosticsFileLock(stateDir, WORKER_IDENTITIES_LOCK_FILENAME, () => {
      const freshRes = readJsonWithStatus(filePath, { version: 1, entries: {} });
      if (freshRes.ioError || freshRes.missing) return;
      const freshEntries =
        freshRes.data.entries && typeof freshRes.data.entries === "object" && !Array.isArray(freshRes.data.entries)
          ? { ...freshRes.data.entries }
          : {};
      const freshEntry = freshEntries[safeId];
      if (!freshEntry || typeof freshEntry !== "object") return;
      const stillMatches =
        freshEntry.pathHash === generation.pathHash &&
        freshEntry.headDigest === generation.headDigest &&
        generation.fileSize >= Number(freshEntry.minSize || 0);
      if (stillMatches) return;
      delete freshEntries[safeId];
      writeJsonAtomicBestEffort(filePath, { version: 1, entries: freshEntries });
    });
  } catch {
    // Non-critical cleanup; never disrupt hooks
  }
  return null;
}

/**
 * Opportunistically prune expired worker identity records during periodic session GC.
 * Returns the number of pruned entries (0 when file is absent or nothing expired).
 */
export function pruneExpiredWorkerIdentities(stateDir, nowMs = Date.now()) {
  if (!stateDir) return 0;
  const filePath = path.join(stateDir, WORKER_IDENTITIES_FILENAME);
  if (!fs.existsSync(filePath)) return 0;
  try {
    const quick = readJsonWithStatus(filePath, { version: 1, entries: {} });
    if (!quick.ok || quick.missing) return 0;
    const rawEntries = quick.data?.entries;
    if (!rawEntries || typeof rawEntries !== "object" || Array.isArray(rawEntries)) return 0;
    const hasExpired = Object.values(rawEntries).some(
      (v) => !v || typeof v !== "object" || nowMs - Number(v.updatedAtMs || 0) > WORKER_TTL_MS
    );
    if (!hasExpired) return 0;
    return withDiagnosticsFileLock(stateDir, WORKER_IDENTITIES_LOCK_FILENAME, () => {
      const fresh = readJsonWithStatus(filePath, { version: 1, entries: {} });
      if (!fresh.ok || fresh.missing) return 0;
      const entries =
        fresh.data?.entries && typeof fresh.data.entries === "object" && !Array.isArray(fresh.data.entries)
          ? { ...fresh.data.entries }
          : {};
      let pruned = 0;
      for (const [k, v] of Object.entries(entries)) {
        if (!v || typeof v !== "object" || nowMs - Number(v.updatedAtMs || 0) > WORKER_TTL_MS) {
          delete entries[k];
          pruned += 1;
        }
      }
      if (pruned > 0) {
        writeJsonAtomicBestEffort(filePath, { version: 1, entries });
      }
      return pruned;
    });
  } catch {
    return 0;
  }
}
