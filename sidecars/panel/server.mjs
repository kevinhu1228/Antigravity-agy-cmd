#!/usr/bin/env node
/**
 * agy-cmd Sidecar Zero-Local-Dependency Bootstrap Entrypoint:
 *
 * Intentionally imports ONLY Node built-in modules so an interrupted update that
 * moved any local module (e.g. `version-check.mjs`, `api-handler.mjs`, `common.mjs`)
 * into a transaction backup can still boot, run deterministic cross-process-locked
 * rollback recovery, and then dynamically import `./server-runtime.mjs`.
 *
 * Keeps `sidecar.json` `"args": ["server.mjs"]` unchanged for single-release
 * compatibility with existing <= v2.13.4 online self-updaters.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { copyFile, link, lstat, mkdir, readFile, readdir, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const UPDATE_MARKER_NAME = ".update-in-progress";
const UPDATE_JOURNAL_NAME = "journal.json";
const UPDATE_WORK_PREFIX = ".agy-cmd-update-";
const STALE_MARKER_MS = 10 * 60_000;
const LOCK_STALE_MS = 2000;
const LOCK_DEAD_PID_GRACE_MS = 200;
const LOCK_MAX_AGE_MS = 10 * 60_000;
const RECLAIM_GUARD_STALE_MS = 5000;
const LOCK_DEFAULT_WAIT_MS = 10_000;
const LOCK_STEP_MS = 15;
const activeBootstrapLockTokens = new Set();
const TAIL_FILES = new Set([
  "hooks/bootstrap.mjs",
  "skills/agy-cmd/scripts/setup-auto-router.mjs",
  "skills/agy-cmd/scripts/setup_auto_router.py",
  "sidecars/panel/server.mjs",
  "plugin.json"
]);

function isSamePath(a, b) {
  const norm = (p) => {
    const resolved = path.resolve(p);
    let real = resolved;
    try {
      real = fs.realpathSync(resolved);
    } catch {}
    return process.platform === "win32" ? real.toLowerCase() : real;
  };
  return norm(a) === norm(b);
}

function isDirectRun(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  return isSamePath(argv1, fileURLToPath(metaUrl));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // Only ESRCH proves the process does not exist; treat EPERM / unknown errors conservatively as alive.
    return err?.code !== "ESRCH";
  }
}

async function readLockInfoResultAsync(filePath) {
  let raw;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return { status: "missing", info: null };
    return { status: "unreadable", info: null };
  }
  const info = parseJsonObject(raw);
  if (info) return { status: "ok", info };
  return { status: "corrupt", info: null };
}

async function safeLstat(targetPath) {
  try {
    return await lstat(targetPath);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

async function sleepAsync(ms) {
  if (ms <= 0) return;
  await new Promise((resolveTimer) => setTimeout(resolveTimer, ms));
}

async function renameWithWinRetry(from, to) {
  const maxAttempts = process.platform === "win32" ? 5 : 1;
  let lastErr = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      lastErr = err;
      const retryable =
        attempt + 1 < maxAttempts &&
        (err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EACCES");
      if (!retryable) throw err;
      await sleepAsync(12 * (attempt + 1));
    }
  }
  throw lastErr;
}

async function unlinkWithWinRetry(filePath) {
  const maxAttempts = process.platform === "win32" ? 5 : 1;
  let lastErr = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      await unlink(filePath);
      return;
    } catch (err) {
      if (err?.code === "ENOENT") return;
      lastErr = err;
      const retryable =
        attempt + 1 < maxAttempts &&
        (err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EACCES");
      if (!retryable) throw err;
      await sleepAsync(12 * (attempt + 1));
    }
  }
  throw lastErr;
}

async function writeTextAtomicAsync(filePath, serialized) {
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(tmpPath, serialized, "utf8");
    await renameWithWinRetry(tmpPath, filePath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

function parseJsonObject(raw) {
  try {
    const parsed = JSON.parse(String(raw || "").replace(/^\uFEFF/, ""));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {}
  return null;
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

function evaluateMarkerState(raw, mtimeMs, { now = Date.now, staleMs = STALE_MARKER_MS, pidAlive = isPidAlive } = {}) {
  const parsed = parseJsonObject(raw);
  if (parsed) {
    if (parsed.phase === "recovery") return "recovery";
    if (parsed.phase === "committed") return "committed_stale";
    if (Number.isInteger(parsed.pid)) {
      const alive = parsed.pid === process.pid || pidAlive(parsed.pid);
      const expired = Number.isFinite(parsed.startedAt) && now() - parsed.startedAt > staleMs;
      if (alive && !expired) return "active";
      if (parsed.phase === "staging") return "stale";
      if (parsed.phase === "replacing") return "interrupted";
      return "stale";
    }
  }
  return Number.isFinite(mtimeMs) && now() - mtimeMs > staleMs ? "stale" : "active";
}

async function assertNoIntermediateSymlink(root, relPosix) {
  const parts = relPosix.split("/").slice(0, -1);
  let cur = root;
  for (const part of parts) {
    cur = path.join(cur, part);
    const st = await safeLstat(cur);
    if (!st) break;
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error("pathConflict");
    }
  }
}

async function removeEmptyDirsRecursive(dirPath, rootDir) {
  const entries = await readdir(dirPath, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    await removeEmptyDirsRecursive(path.join(dirPath, entry.name), rootDir);
  }
  if (!isSamePath(dirPath, rootDir)) {
    const after = await readdir(dirPath).catch(() => ["non-empty"]);
    if (after.length === 0) {
      await rmdir(dirPath).catch(() => {});
    }
  }
}

async function withBootstrapUpdateLock(
  root,
  fn,
  { lockWaitMs = LOCK_DEFAULT_WAIT_MS, maxLockAgeMs = LOCK_MAX_AGE_MS, pidAlive = isPidAlive, now = Date.now } = {}
) {
  const lockPath = path.join(path.dirname(root), `.${path.basename(root)}-update.lock`);
  await mkdir(path.dirname(lockPath), { recursive: true });
  const token = randomBytes(8).toString("hex");
  const deadlineNs =
    process.hrtime.bigint() + BigInt(Math.max(0, Math.floor(Number(lockWaitMs) || 0))) * 1_000_000n;
  const effMaxAgeMs = Number.isFinite(Number(maxLockAgeMs)) && Number(maxLockAgeMs) > 0 ? Number(maxLockAgeMs) : LOCK_MAX_AGE_MS;
  let acquired = false;

  const isLiveOwner = (info) => {
    if (!info || !Number.isInteger(info.pid) || info.pid <= 0) return false;
    if (info.pid === process.pid) return true;
    return Boolean(pidAlive(info.pid));
  };

  const checkStale = async () => {
    const st = await safeLstat(lockPath);
    if (!st) return { stale: false, token: null };
    const ageMs = now() - st.mtimeMs;
    const readRes = await readLockInfoResultAsync(lockPath);
    if (readRes.status === "missing" || readRes.status === "unreadable") {
      // Unknown/unreadable lock state MUST NOT authorize reclamation.
      return { stale: false, token: null };
    }
    const info = readRes.info;
    if (info && Number.isInteger(info.pid) && info.pid > 0) {
      const tok = typeof info.token === "string" ? info.token : null;
      if (isLiveOwner(info)) return { stale: false, token: tok };
      return { stale: ageMs >= LOCK_DEAD_PID_GRACE_MS, token: tok };
    }
    return { stale: ageMs > LOCK_STALE_MS, token: null };
  };

  const tryReclaim = async (expectedToken) => {
    const guardPath = `${lockPath}.reclaim.lock`;
    const guardToken = randomBytes(8).toString("hex");
    try {
      await writeFile(guardPath, JSON.stringify({ pid: process.pid, token: guardToken, ts: now() }) + "\n", {
        flag: "wx",
        encoding: "utf8"
      });
    } catch (gErr) {
      if (gErr?.code === "EEXIST") {
        const gSt = await safeLstat(guardPath).catch(() => null);
        if (gSt) {
          const gRes = await readLockInfoResultAsync(guardPath);
          if (gRes.status === "ok" || gRes.status === "corrupt") {
            const gInfo = gRes.info;
            const hasValidPid = Boolean(gInfo && Number.isInteger(gInfo.pid) && gInfo.pid > 0);
            const gDead = hasValidPid && gInfo.pid !== process.pid && !pidAlive(gInfo.pid);
            if (gDead || (!hasValidPid && now() - gSt.mtimeMs > RECLAIM_GUARD_STALE_MS)) {
              await unlink(guardPath).catch(() => {});
            }
          }
        }
      }
      return false;
    }
    try {
      const recheck = await checkStale();
      if (!recheck.stale || (expectedToken !== null && recheck.token !== expectedToken)) {
        return false;
      }
      const reclaimPath = `${lockPath}.reclaim.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      try {
        await rename(lockPath, reclaimPath);
      } catch {
        return false;
      }
      const movedRes = await readLockInfoResultAsync(reclaimPath);
      const movedInfo = movedRes.info;
      const movedShouldRestore =
        movedRes.status === "unreadable" ||
        Boolean(
          movedInfo &&
            (expectedToken === null || movedInfo.token !== expectedToken) &&
            isLiveOwner(movedInfo)
        );
      if (movedShouldRestore) {
        try {
          await link(reclaimPath, lockPath);
          await unlink(reclaimPath).catch(() => {});
        } catch (lErr) {
          if (lErr?.code !== "EEXIST" && !(await safeLstat(lockPath))) {
            await rename(reclaimPath, lockPath).catch(() => {});
          }
        }
        return false;
      }
      await unlink(reclaimPath).catch(() => {});
      return true;
    } finally {
      const gCur = await readLockInfoResultAsync(guardPath);
      if (gCur.status === "ok" && gCur.info?.token === guardToken) {
        await unlink(guardPath).catch(() => {});
      }
    }
  };

  while (true) {
    try {
      await writeFile(lockPath, JSON.stringify({ pid: process.pid, token, ts: now(), op: "recover" }) + "\n", {
        flag: "wx",
        encoding: "utf8"
      });
      acquired = true;
      activeBootstrapLockTokens.add(token);
      break;
    } catch (err) {
      const isTransientWinOpen =
        process.platform === "win32" &&
        (err?.code === "EPERM" || err?.code === "EACCES" || err?.code === "EBUSY");
      if (err?.code !== "EEXIST" && !isTransientWinOpen) throw err;
      if (err?.code === "EEXIST") {
        const check = await checkStale();
        if (check.stale && (await tryReclaim(check.token))) {
          continue;
        }
      }
      if (process.hrtime.bigint() >= deadlineNs) {
        throw new Error("busy");
      }
      await sleepAsync(LOCK_STEP_MS);
    }
  }

  try {
    return await fn();
  } finally {
    activeBootstrapLockTokens.delete(token);
    if (acquired) {
      const current = parseJsonObject(await readFile(lockPath, "utf8").catch(() => ""));
      if (current && current.token === token) {
        await unlink(lockPath).catch(() => {});
      }
    }
  }
}

async function writeRecoveryMarkerIfOwned(markerPath, expectedToken, record) {
  const st = await safeLstat(markerPath);
  if (!st || !st.isFile() || st.isSymbolicLink()) return false;
  const current = parseJsonObject(await readFile(markerPath, "utf8").catch(() => ""));
  if (expectedToken && current?.token && current.token !== expectedToken) return false;
  await writeTextAtomicAsync(markerPath, JSON.stringify({ ...record, phase: "recovery" }) + "\n");
  return true;
}

export async function recoverInterruptedUpdateBootstrap(root, options = {}) {
  const markerPath = path.join(root, UPDATE_MARKER_NAME);
  if (!(await safeLstat(markerPath))) {
    return { status: "clean", serverEntryChanged: false };
  }
  const serverEntryPath = path.join(root, "sidecars", "panel", "server.mjs");
  const beforeServerBytes = await readFile(serverEntryPath).catch(() => null);

  return withBootstrapUpdateLock(
    root,
    async () => {
      const st = await safeLstat(markerPath);
      if (!st) return { status: "clean", serverEntryChanged: false };
      if (!st.isFile() || st.isSymbolicLink()) {
        return { status: "recovery", serverEntryChanged: false };
      }

      const raw = await readFile(markerPath, "utf8").catch(() => "");
      const parsed = parseJsonObject(raw);
      const state = evaluateMarkerState(raw, st.mtimeMs, options);
      if (state === "active") {
        return { status: "busy", serverEntryChanged: false };
      }

      const workDir =
        parsed?.workDirName && isSafeWorkDirName(parsed.workDirName)
          ? path.join(path.dirname(root), parsed.workDirName)
          : null;
      const workSt = workDir ? await safeLstat(workDir) : null;
      const validWorkDir = workSt?.isDirectory() && !workSt.isSymbolicLink() ? workDir : null;

      if (state === "stale" || state === "committed_stale") {
        if (validWorkDir) await rm(validWorkDir, { recursive: true, force: true }).catch(() => {});
        await unlinkWithWinRetry(markerPath).catch(() => {});
        return {
          status: state === "committed_stale" ? "cleaned_committed" : "cleaned_stale",
          serverEntryChanged: false
        };
      }

      let journal = null;
      if (validWorkDir) {
        const jPath = path.join(validWorkDir, UPDATE_JOURNAL_NAME);
        const jSt = await safeLstat(jPath);
        if (jSt?.isFile() && !jSt.isSymbolicLink()) {
          const jObj = parseJsonObject(await readFile(jPath, "utf8").catch(() => ""));
          if (
            jObj &&
            Array.isArray(jObj.orderedInstall) &&
            Array.isArray(jObj.obsoleteFiles) &&
            (!parsed?.token || jObj.token === parsed.token)
          ) {
            journal = jObj;
          }
        }
      }

      const now = options.now || Date.now;
      if (!validWorkDir || !journal) {
        if (state === "interrupted") {
          await writeRecoveryMarkerIfOwned(markerPath, parsed?.token || "", {
            ...(parsed || {}),
            schemaVersion: 2,
            pid: process.pid,
            startedAt: now()
          }).catch(() => {});
        }
        return { status: "recovery", serverEntryChanged: false };
      }

      try {
        if (!journal.orderedInstall.every(isSafeRelPosixPath) || !journal.obsoleteFiles.every(isSafeRelPosixPath)) {
          throw new Error("unsafeJournalPath");
        }
        const stageDir = path.join(validWorkDir, "next");
        const preexisting = new Set(Array.isArray(journal.preexistingPaths) ? journal.preexistingPaths : []);
        const prevDir = path.join(validWorkDir, "backup", "prev");
        const obsoleteDir = path.join(validWorkDir, "backup", "obsolete");

        for (const rel of [...journal.obsoleteFiles].reverse()) {
          const saved = path.join(obsoleteDir, rel);
          const live = path.join(root, rel);
          if ((await safeLstat(saved)) && !(await safeLstat(live))) {
            await assertNoIntermediateSymlink(root, rel);
            await mkdir(path.dirname(live), { recursive: true });
            await renameWithWinRetry(saved, live);
          }
        }

        for (const rel of [...journal.orderedInstall].reverse()) {
          const stageFile = path.join(stageDir, rel);
          const prevFile = path.join(prevDir, rel);
          const liveFile = path.join(root, rel);
          const hasStage = Boolean(await safeLstat(stageFile));
          const hasPrev = Boolean(await safeLstat(prevFile));
          const hasLive = Boolean(await safeLstat(liveFile));

          if (TAIL_FILES.has(rel) && preexisting.has(rel) && !hasPrev) {
            // Older rollback code could have left the restored entry in next on a second attempt.
            if (!hasLive) {
              if (!hasStage) throw new Error("missingRecoveryFile");
              await assertNoIntermediateSymlink(root, rel);
              await mkdir(path.dirname(liveFile), { recursive: true });
              await renameWithWinRetry(stageFile, liveFile);
            }
            continue;
          }

          if (TAIL_FILES.has(rel) && !hasStage && hasPrev) {
            await assertNoIntermediateSymlink(root, rel);
            await mkdir(path.dirname(liveFile), { recursive: true });
            const tmpRestore = `${liveFile}.${process.pid}.${randomBytes(4).toString("hex")}.restore.tmp`;
            try {
              await copyFile(prevFile, tmpRestore);
              await renameWithWinRetry(tmpRestore, liveFile);
            } catch (restoreErr) {
              await unlink(tmpRestore).catch(() => {});
              throw restoreErr;
            }
            continue;
          }

          if (!hasStage && hasLive) {
            await mkdir(path.dirname(stageFile), { recursive: true });
            await renameWithWinRetry(liveFile, stageFile);
          }
          if (hasPrev) {
            if (!(await safeLstat(liveFile))) {
              await assertNoIntermediateSymlink(root, rel);
              await mkdir(path.dirname(liveFile), { recursive: true });
              await renameWithWinRetry(prevFile, liveFile);
            }
          }
        }

        await removeEmptyDirsRecursive(root, root).catch(() => {});
        if (!journal.freshInstall && journal.previousVersion) {
          const restoredManifest = parseJsonObject(
            await readFile(path.join(root, "plugin.json"), "utf8").catch(() => "")
          );
          const restoredVer = String(restoredManifest?.version || "").trim().replace(/^v/i, "");
          const prevVer = String(journal.previousVersion || "").trim().replace(/^v/i, "");
          if (restoredVer !== prevVer) {
            throw new Error("versionMismatchAfterRestore");
          }
        }

        await unlinkWithWinRetry(markerPath);
        await rm(validWorkDir, { recursive: true, force: true }).catch(() => {});
        const afterServerBytes = await readFile(serverEntryPath).catch(() => null);
        const serverEntryChanged = Boolean(
          beforeServerBytes && afterServerBytes && !beforeServerBytes.equals(afterServerBytes)
        );
        return {
          status: "recovered",
          restoredVersion: journal.previousVersion || "",
          serverEntryChanged
        };
      } catch {
        await writeRecoveryMarkerIfOwned(markerPath, parsed?.token || "", {
          ...(parsed || {}),
          schemaVersion: 2,
          pid: process.pid,
          startedAt: now(),
          workDirName: parsed?.workDirName,
          journalFile: UPDATE_JOURNAL_NAME
        }).catch(() => {});
        return { status: "recovery", serverEntryChanged: false };
      }
    },
    options
  );
}

export let renderPanelHtml;
export let buildStandaloneCspHeader;
export let createStandaloneServer;
export let registerSidecarRoutes;
export let createCleanShutdown;
export let maybeStartHostLivenessGuard;
export let createAutoUpdateScheduler;
export let createStandaloneRuntime;

const directRun = isDirectRun(import.meta.url);
if (!directRun) {
  const runtime = await import("./server-runtime.mjs");
  ({
    renderPanelHtml,
    buildStandaloneCspHeader,
    createStandaloneServer,
    registerSidecarRoutes,
    createCleanShutdown,
    maybeStartHostLivenessGuard,
    createAutoUpdateScheduler,
    createStandaloneRuntime
  } = runtime);
} else {
  const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  let bootRecovery = { status: "clean", serverEntryChanged: false };
  try {
    bootRecovery = await recoverInterruptedUpdateBootstrap(pluginRoot);
  } catch (err) {
    console.error("[agy-cmd panel] boot recovery warning:", err?.message || err);
  }
  try {
    const runtime = await import("./server-runtime.mjs");
    ({
      renderPanelHtml,
      buildStandaloneCspHeader,
      createStandaloneServer,
      registerSidecarRoutes,
      createCleanShutdown,
      maybeStartHostLivenessGuard,
      createAutoUpdateScheduler,
      createStandaloneRuntime
    } = runtime);
    await runtime.start({ bootRecovery });
  } catch (err) {
    if (bootRecovery?.status === "recovered" && bootRecovery?.serverEntryChanged && err?.code === "ERR_MODULE_NOT_FOUND") {
      process.exit(0);
    }
    console.error(
      "[agy-cmd panel] fatal startup error (if an update was interrupted, run node skills/agy-cmd/scripts/setup-auto-router.mjs --install or reinstall):",
      err?.message || err
    );
    process.exit(1);
  }
}
