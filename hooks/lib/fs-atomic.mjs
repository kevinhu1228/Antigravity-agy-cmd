import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

const WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));
const activeReentrantLocks = new Set();
const activeOwnedTokens = new Set();

export const UPDATE_MARKER_NAME = ".update-in-progress";
export const DEFAULT_MAX_LOCK_AGE_MS = 10 * 60_000;
const RECLAIM_GUARD_STALE_MS = 5000;

export function isActiveLockToken(token) {
  return typeof token === "string" && token.length > 0 && activeOwnedTokens.has(token);
}

function probeUpdateOwner(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err?.code === "ESRCH") return false;
    return err?.code === "EPERM" ? true : null;
  }
}

// This module has no plugin dependencies. The hooks.json launcher can inspect a
// transaction before importing any hook and its potentially half-updated graph.
export function getUpdateMarkerStatus(markerPath, {
  now = Date.now, staleMs = 10 * 60_000, isPidAlive: pidAlive = probeUpdateOwner, requireConfirmedExit = false
} = {}) {
  let st;
  try {
    st = fs.lstatSync(markerPath);
  } catch (err) {
    return err?.code === "ENOENT" || !requireConfirmedExit ? "clean" : "recovery";
  }
  if (!st.isFile() || st.isSymbolicLink()) return "recovery";
  try {
    const raw = fs.readFileSync(markerPath, "utf8");
    let marker;
    try { marker = JSON.parse(raw.replace(/^\uFEFF/, "")); } catch {}
    if (marker?.phase === "recovery") return "recovery";
    if (marker?.phase === "committed") return "committed_stale";
    if (Number.isInteger(marker?.pid) && (!requireConfirmedExit || marker.pid > 0)) {
      const alive = marker.pid === process.pid || pidAlive(marker.pid);
      const expired = Number.isFinite(marker.startedAt) && now() - marker.startedAt > staleMs;
      if (alive && (!expired || requireConfirmedExit)) return "active";
      if (requireConfirmedExit && alive !== false) return "recovery";
      if (marker.phase === "replacing") return "interrupted";
      if (marker.phase === "staging") return "stale";
      return requireConfirmedExit ? "recovery" : "stale";
    }
    if (requireConfirmedExit) return "recovery";
    return Number.isFinite(st.mtimeMs) && now() - st.mtimeMs > staleMs ? "stale" : "active";
  } catch {
    return "recovery";
  }
}

export function hasActiveUpdateMarker(markerPath, options = {}) {
  const state = getUpdateMarkerStatus(markerPath, { ...options, requireConfirmedExit: true });
  return state === "active" || state === "recovery" || state === "interrupted";
}

export async function loadHookAfterUpdate(root, loadHook) {
  const markerPath = path.join(root, UPDATE_MARKER_NAME);
  if (hasActiveUpdateMarker(markerPath)) return false;
  const lockPath = path.join(path.dirname(root), `.${path.basename(root)}-update.lock`);
  try {
    // The updater must hold this same lock to begin a new transaction. Recheck
    // its marker after acquiring the lock and keep it until ESM linking finishes.
    return await withFileLock(lockPath, async () => {
      if (hasActiveUpdateMarker(markerPath)) return false;
      await loadHook();
      return true;
    }, { maxWaitMs: 200, deadPidGraceMs: 200 });
  } catch (err) {
    if (err?.code === "FILE_LOCK_TIMEOUT") return false;
    throw err;
  }
}

export function sleepSyncMs(ms) {
  if (ms <= 0) return;
  try {
    Atomics.wait(WAIT_BUF, 0, 0, ms);
  } catch {}
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // Only ESRCH proves the process does not exist; EPERM or unexpected errors
    // are treated conservatively as alive/unknown so live owners are never stolen.
    return err?.code !== "ESRCH";
  }
}

function readLockInfoResult(lockPath) {
  let raw;
  try {
    raw = fs.readFileSync(lockPath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return { status: "missing", info: null };
    return { status: "unreadable", info: null };
  }
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { status: "ok", info: parsed };
    }
  } catch {}
  return { status: "corrupt", info: null };
}

export function readLockInfo(lockPath) {
  const res = readLockInfoResult(lockPath);
  return res.status === "ok" ? res.info : null;
}

export function resolveLockWaitMs({ optionWaitMs, envVarName = "", defaultWaitMs = 1000 } = {}) {
  const opt = Number(optionWaitMs);
  if (Number.isFinite(opt) && opt >= 0) return Math.floor(opt);
  if (envVarName) {
    const envVal = Number(process.env[envVarName]);
    if (Number.isFinite(envVal) && envVal >= 0) return Math.floor(envVal);
  }
  return defaultWaitMs;
}

function isLockInfoLiveOwner(info, pidAliveFn) {
  if (!info || !Number.isInteger(info.pid) || info.pid <= 0) return false;
  if (info.pid === process.pid) {
    return true;
  }
  return Boolean(pidAliveFn(info.pid));
}

function isLockStale(lockPath, staleMs, deadPidGraceMs, pidAliveFn, nowFn) {
  let st;
  try {
    st = fs.statSync(lockPath);
  } catch {
    return { stale: false, token: null };
  }
  const ageMs = nowFn() - st.mtimeMs;
  const readRes = readLockInfoResult(lockPath);
  if (readRes.status === "missing" || readRes.status === "unreadable") {
    // Unknown/unreadable lock state MUST NOT authorize reclamation.
    return { stale: false, token: null };
  }
  const info = readRes.info;
  if (info && Number.isInteger(info.pid) && info.pid > 0) {
    const token = typeof info.token === "string" ? info.token : null;
    if (isLockInfoLiveOwner(info, pidAliveFn)) {
      return { stale: false, token };
    }
    return { stale: ageMs >= deadPidGraceMs, token };
  }
  if (ageMs > staleMs) {
    return { stale: true, token: null };
  }
  return { stale: false, token: null };
}

function tryAcquireReclaimGuardSync(guardPath, pidAliveFn, nowFn) {
  const guardToken = crypto.randomBytes(8).toString("hex");
  try {
    const fd = fs.openSync(guardPath, "wx");
    try {
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token: guardToken, ts: nowFn() }) + "\n", "utf8");
    } finally {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    return guardToken;
  } catch (err) {
    if (err?.code === "EEXIST") {
      try {
        const st = fs.statSync(guardPath);
        const ageMs = nowFn() - st.mtimeMs;
        const readRes = readLockInfoResult(guardPath);
        if (readRes.status === "ok" || readRes.status === "corrupt") {
          const info = readRes.info;
          const hasValidPid = Boolean(info && Number.isInteger(info.pid) && info.pid > 0);
          const dead = hasValidPid && info.pid !== process.pid && !pidAliveFn(info.pid);
          if (dead || (!hasValidPid && ageMs > RECLAIM_GUARD_STALE_MS)) {
            fs.unlinkSync(guardPath);
          }
        }
      } catch {}
    }
    return null;
  }
}

function releaseReclaimGuardSync(guardPath, guardToken) {
  if (!guardToken) return;
  try {
    const readRes = readLockInfoResult(guardPath);
    if (readRes.status === "ok" && readRes.info?.token === guardToken) {
      fs.unlinkSync(guardPath);
    }
  } catch {}
}

function restoreLiveLockSync(reclaimPath, lockPath) {
  try {
    fs.linkSync(reclaimPath, lockPath);
    try {
      fs.unlinkSync(reclaimPath);
    } catch {}
    return true;
  } catch (err) {
    if (err?.code === "EEXIST") {
      // Never delete a moved live lock when a third writer raced to occupy lockPath.
      return false;
    }
    if (!fs.existsSync(lockPath)) {
      try {
        fs.renameSync(reclaimPath, lockPath);
        return true;
      } catch {}
    }
  }
  return false;
}

export function tryReclaimStaleLock(lockPath, expectedToken, staleMs, deadPidGraceMs, pidAliveFn = isPidAlive, nowFn = Date.now) {
  const guardPath = `${lockPath}.reclaim.lock`;
  const guardToken = tryAcquireReclaimGuardSync(guardPath, pidAliveFn, nowFn);
  if (!guardToken) return false;
  try {
    const check = isLockStale(lockPath, staleMs, deadPidGraceMs, pidAliveFn, nowFn);
    if (!check.stale) return false;
    if (expectedToken !== null && check.token !== expectedToken) return false;
    const reclaimPath = `${lockPath}.reclaim.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    try {
      fs.renameSync(lockPath, reclaimPath);
    } catch {
      return false;
    }
    // Verify reclaimed payload after rename: if unreadable or held by a live owner,
    // restore instead of deleting.
    const movedRes = readLockInfoResult(reclaimPath);
    if (movedRes.status === "unreadable") {
      restoreLiveLockSync(reclaimPath, lockPath);
      return false;
    }
    const movedInfo = movedRes.info;
    const movedIsLiveOwner =
      movedInfo &&
      (expectedToken === null || movedInfo.token !== expectedToken) &&
      isLockInfoLiveOwner(movedInfo, pidAliveFn);
    if (movedIsLiveOwner) {
      restoreLiveLockSync(reclaimPath, lockPath);
      return false;
    }
    try {
      fs.unlinkSync(reclaimPath);
    } catch {}
    return true;
  } finally {
    releaseReclaimGuardSync(guardPath, guardToken);
  }
}

/**
 * Exclusive cross-process file lock using O_EXCL (`wx`) with serialized dead-PID /
 * max-age reclamation, post-rename owner verification, owner-token release, and
 * optional same-process re-entrancy.
 */
export function withFileLock(
  lockPath,
  fn,
  {
    maxWaitMs = 1000,
    staleMs = 2000,
    deadPidGraceMs = 100,
    maxLockAgeMs = DEFAULT_MAX_LOCK_AGE_MS,
    stepMs = 8,
    isPidAliveFn = isPidAlive,
    now = Date.now,
    reentrant = false,
    createTimeoutError = () => {
      const err = new Error("File is busy (lock timeout); please retry.");
      err.code = "FILE_LOCK_TIMEOUT";
      err.statusCode = 503;
      err.retryable = true;
      return err;
    }
  } = {}
) {
  if (!lockPath) return fn();

  const lockKey = reentrant
    ? process.platform === "win32"
      ? path.resolve(lockPath).toLowerCase()
      : path.resolve(lockPath)
    : "";
  if (reentrant && activeReentrantLocks.has(lockKey)) {
    return fn();
  }

  const pidAliveFn = typeof isPidAliveFn === "function" ? isPidAliveFn : isPidAlive;
  const nowFn = typeof now === "function" ? now : Date.now;
  const token = crypto.randomBytes(8).toString("hex");
  let acquired = false;
  let dirEnsured = false;

  const deadlineNs =
    process.hrtime.bigint() + BigInt(Math.max(0, Math.floor(Number(maxWaitMs) || 0))) * 1_000_000n;
  while (true) {
    let lockFd = null;
    try {
      lockFd = fs.openSync(lockPath, "wx");
      try {
        const record = JSON.stringify({ pid: process.pid, token, ts: nowFn() }) + "\n";
        fs.writeFileSync(lockFd, record, "utf8");
      } catch (writeErr) {
        try {
          fs.closeSync(lockFd);
        } catch {}
        lockFd = null;
        try {
          fs.unlinkSync(lockPath);
        } catch {}
        throw writeErr;
      } finally {
        if (lockFd !== null) {
          try {
            fs.closeSync(lockFd);
          } catch {}
        }
      }
      acquired = true;
      activeOwnedTokens.add(token);
      break;
    } catch (err) {
      if (err?.code === "ENOENT" && !dirEnsured) {
        dirEnsured = true;
        fs.mkdirSync(path.dirname(lockPath), { recursive: true });
        continue;
      }
      const isTransientWinOpen =
        process.platform === "win32" &&
        (err?.code === "EPERM" || err?.code === "EACCES" || err?.code === "EBUSY");
      if (err?.code !== "EEXIST" && !isTransientWinOpen) {
        throw err;
      }
      if (err?.code === "EEXIST") {
        const { stale, token: staleToken } = isLockStale(
          lockPath,
          staleMs,
          deadPidGraceMs,
          pidAliveFn,
          nowFn
        );
        if (
          stale &&
          tryReclaimStaleLock(lockPath, staleToken, staleMs, deadPidGraceMs, pidAliveFn, nowFn)
        ) {
          continue;
        }
      }
      if (process.hrtime.bigint() >= deadlineNs) {
        throw createTimeoutError();
      }
      sleepSyncMs(stepMs);
    }
  }

  if (reentrant) activeReentrantLocks.add(lockKey);
  function releaseLock() {
    if (reentrant) activeReentrantLocks.delete(lockKey);
    activeOwnedTokens.delete(token);
    if (acquired) {
      try {
        const current = readLockInfo(lockPath);
        if (current && current.token === token) {
          fs.unlinkSync(lockPath);
        }
      } catch {}
    }
  }
  try {
    const result = fn();
    if (result && typeof result.then === "function") return Promise.resolve(result).finally(releaseLock);
    releaseLock();
    return result;
  } catch (err) {
    releaseLock();
    throw err;
  }
}

async function readLockInfoResultAsync(lockPath) {
  let raw;
  try {
    raw = await fsp.readFile(lockPath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return { status: "missing", info: null };
    return { status: "unreadable", info: null };
  }
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { status: "ok", info: parsed };
    }
  } catch {}
  return { status: "corrupt", info: null };
}

async function readLockInfoAsync(lockPath) {
  const res = await readLockInfoResultAsync(lockPath);
  return res.status === "ok" ? res.info : null;
}

async function isLockStaleAsync(lockPath, staleMs, deadPidGraceMs, pidAliveFn, nowFn) {
  let st;
  try {
    st = await fsp.lstat(lockPath);
  } catch {
    return { stale: false, token: null };
  }
  const ageMs = nowFn() - st.mtimeMs;
  const readRes = await readLockInfoResultAsync(lockPath);
  if (readRes.status === "missing" || readRes.status === "unreadable") {
    return { stale: false, token: null };
  }
  const info = readRes.info;
  if (info && Number.isInteger(info.pid) && info.pid > 0) {
    const token = typeof info.token === "string" ? info.token : null;
    if (isLockInfoLiveOwner(info, pidAliveFn)) {
      return { stale: false, token };
    }
    return { stale: ageMs >= deadPidGraceMs, token };
  }
  return { stale: ageMs > staleMs, token: null };
}

async function tryAcquireReclaimGuardAsync(guardPath, pidAliveFn, nowFn) {
  const guardToken = crypto.randomBytes(8).toString("hex");
  try {
    await fsp.writeFile(guardPath, JSON.stringify({ pid: process.pid, token: guardToken, ts: nowFn() }) + "\n", {
      flag: "wx",
      encoding: "utf8"
    });
    return guardToken;
  } catch (err) {
    if (err?.code === "EEXIST") {
      try {
        const st = await fsp.lstat(guardPath);
        const ageMs = nowFn() - st.mtimeMs;
        const readRes = await readLockInfoResultAsync(guardPath);
        if (readRes.status === "ok" || readRes.status === "corrupt") {
          const info = readRes.info;
          const hasValidPid = Boolean(info && Number.isInteger(info.pid) && info.pid > 0);
          const dead = hasValidPid && info.pid !== process.pid && !pidAliveFn(info.pid);
          if (dead || (!hasValidPid && ageMs > RECLAIM_GUARD_STALE_MS)) {
            await fsp.unlink(guardPath).catch(() => {});
          }
        }
      } catch {}
    }
    return null;
  }
}

async function releaseReclaimGuardAsync(guardPath, guardToken) {
  if (!guardToken) return;
  try {
    const readRes = await readLockInfoResultAsync(guardPath);
    if (readRes.status === "ok" && readRes.info?.token === guardToken) {
      await fsp.unlink(guardPath).catch(() => {});
    }
  } catch {}
}

async function restoreLiveLockAsync(reclaimPath, lockPath) {
  try {
    await fsp.link(reclaimPath, lockPath);
    await fsp.unlink(reclaimPath).catch(() => {});
    return true;
  } catch (err) {
    if (err?.code === "EEXIST") {
      // Never delete a moved live lock when a third writer raced to occupy lockPath.
      return false;
    }
    const exists = await fsp.lstat(lockPath).then(() => true, () => false);
    if (!exists) {
      try {
        await fsp.rename(reclaimPath, lockPath);
        return true;
      } catch {}
    }
  }
  return false;
}

async function tryReclaimStaleLockAsync(lockPath, expectedToken, staleMs, deadPidGraceMs, pidAliveFn, nowFn) {
  const guardPath = `${lockPath}.reclaim.lock`;
  const guardToken = await tryAcquireReclaimGuardAsync(guardPath, pidAliveFn, nowFn);
  if (!guardToken) return false;
  try {
    const check = await isLockStaleAsync(lockPath, staleMs, deadPidGraceMs, pidAliveFn, nowFn);
    if (!check.stale) return false;
    if (expectedToken !== null && check.token !== expectedToken) return false;
    const reclaimPath = `${lockPath}.reclaim.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    try {
      await fsp.rename(lockPath, reclaimPath);
    } catch {
      return false;
    }
    const movedRes = await readLockInfoResultAsync(reclaimPath);
    if (movedRes.status === "unreadable") {
      await restoreLiveLockAsync(reclaimPath, lockPath);
      return false;
    }
    const movedInfo = movedRes.info;
    const movedIsLiveOwner =
      movedInfo &&
      (expectedToken === null || movedInfo.token !== expectedToken) &&
      isLockInfoLiveOwner(movedInfo, pidAliveFn);
    if (movedIsLiveOwner) {
      await restoreLiveLockAsync(reclaimPath, lockPath);
      return false;
    }
    await fsp.unlink(reclaimPath).catch(() => {});
    return true;
  } finally {
    await releaseReclaimGuardAsync(guardPath, guardToken);
  }
}

export async function withFileLockAsync(
  lockPath,
  fn,
  {
    op = "lock",
    maxWaitMs = 10_000,
    staleMs = 2000,
    deadPidGraceMs = 200,
    maxLockAgeMs = DEFAULT_MAX_LOCK_AGE_MS,
    stepMs = 15,
    isPidAliveFn = isPidAlive,
    now = Date.now,
    createTimeoutError = () => {
      const err = new Error("File is busy (lock timeout); please retry.");
      err.code = "FILE_LOCK_TIMEOUT";
      err.statusCode = 503;
      err.retryable = true;
      return err;
    }
  } = {}
) {
  if (!lockPath) return await fn();
  const pidAliveFn = typeof isPidAliveFn === "function" ? isPidAliveFn : isPidAlive;
  const nowFn = typeof now === "function" ? now : Date.now;
  await fsp.mkdir(path.dirname(lockPath), { recursive: true });
  const token = crypto.randomBytes(8).toString("hex");
  const deadlineNs =
    process.hrtime.bigint() + BigInt(Math.max(0, Math.floor(Number(maxWaitMs) || 0))) * 1_000_000n;
  let acquired = false;

  while (true) {
    try {
      const payload = JSON.stringify({ pid: process.pid, token, ts: nowFn(), op }) + "\n";
      await fsp.writeFile(lockPath, payload, { flag: "wx", encoding: "utf8" });
      acquired = true;
      activeOwnedTokens.add(token);
      break;
    } catch (err) {
      const isTransientWinOpen =
        process.platform === "win32" &&
        (err?.code === "EPERM" || err?.code === "EACCES" || err?.code === "EBUSY");
      if (err?.code !== "EEXIST" && !isTransientWinOpen) throw err;
      if (err?.code === "EEXIST") {
        const { stale, token: staleToken } = await isLockStaleAsync(
          lockPath,
          staleMs,
          deadPidGraceMs,
          pidAliveFn,
          nowFn
        );
        if (
          stale &&
          (await tryReclaimStaleLockAsync(
            lockPath,
            staleToken,
            staleMs,
            deadPidGraceMs,
            pidAliveFn,
            nowFn
          ))
        ) {
          continue;
        }
      }
      if (process.hrtime.bigint() >= deadlineNs) {
        throw createTimeoutError();
      }
      if (stepMs > 0) {
        await new Promise((resolveTimer) => setTimeout(resolveTimer, stepMs));
      }
    }
  }

  try {
    return await fn();
  } finally {
    activeOwnedTokens.delete(token);
    if (acquired) {
      const current = await readLockInfoAsync(lockPath);
      if (current && current.token === token) {
        await fsp.unlink(lockPath).catch(() => {});
      }
    }
  }
}

/**
 * Atomically replace a UTF-8 file via sibling temp file + rename, with Windows
 * EPERM/EBUSY/EACCES retry backoff and guaranteed temp cleanup on error.
 */
export function writeFileAtomic(
  filePath,
  content,
  { maxAttempts = 8, retryBaseMs = 10, busyCode = "FILE_WRITE_BUSY", label = "file" } = {}
) {
  const tmpName = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    try {
      fs.writeFileSync(tmpName, content, "utf8");
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(tmpName, content, "utf8");
    }
    let lastErr = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        fs.renameSync(tmpName, filePath);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        const retryable =
          process.platform === "win32" &&
          (err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EACCES");
        if (!retryable) {
          throw err;
        }
        if (attempt + 1 < maxAttempts) {
          sleepSyncMs(retryBaseMs * (attempt + 1));
        }
      }
    }
    if (lastErr) {
      const wrapped = new Error(`Failed to atomically replace ${label}: ${lastErr.message}`);
      wrapped.code = lastErr.code || busyCode;
      wrapped.statusCode = 503;
      wrapped.retryable = true;
      wrapped.cause = lastErr;
      throw wrapped;
    }
  } catch (err) {
    try {
      fs.unlinkSync(tmpName);
    } catch {}
    throw err;
  }
}
