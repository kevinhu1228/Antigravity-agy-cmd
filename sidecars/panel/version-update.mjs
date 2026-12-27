import { randomBytes } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  unlink,
  writeFile
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, posix, resolve, win32 } from "node:path";
import {
  DEFAULT_MAX_LOCK_AGE_MS,
  getUpdateMarkerStatus as getUpdateMarkerStatusShared,
  isPidAlive as defaultIsPidAlive,
  UPDATE_MARKER_NAME,
  withFileLockAsync
} from "../../hooks/lib/fs-atomic.mjs";
import { MANIFEST_SIGNING_PUBLIC_KEYS, verifyManifestSignature } from "./manifest-signature.mjs";
import { compareVersions, parseVersion, REPO } from "./version-check.mjs";
import { downloadArchive, downloadArchiveWithFallback, readReleaseArchive, UpdateError } from "./update-archive.mjs";

export const UPDATE_ROUTE = "/api/update";
export { UPDATE_MARKER_NAME };
export const UPDATE_JOURNAL_NAME = "journal.json";
const UPDATE_WORK_PREFIX = ".agy-cmd-update-";

const PLUGIN_NAME = "agy-cmd";
const SIDECAR_REL_DIR = "sidecars/panel";
const SIDECAR_MANIFEST = `${SIDECAR_REL_DIR}/sidecar.json`;
const BUNDLE_MANIFEST_REL = `${SIDECAR_REL_DIR}/bundle-manifest.json`;
const CORE_BOOTSTRAP_REQUIRED_FILES = Object.freeze([
  "plugin.json",
  "package.json",
  "hooks.json",
  SIDECAR_MANIFEST,
  BUNDLE_MANIFEST_REL
]);
const STALE_MARKER_MS = 10 * 60_000;
const UPDATE_LOCK_STALE_MS = 2000;
const UPDATE_LOCK_DEAD_PID_GRACE_MS = 200;
const UPDATE_LOCK_DEFAULT_WAIT_MS = 10_000;
const UPDATE_LOCK_STEP_MS = 15;

export const BUNDLE_MANIFEST = Object.freeze(
  JSON.parse(readFileSync(new URL("./bundle-manifest.json", import.meta.url), "utf8").replace(/^\uFEFF/, ""))
);
export const REQUIRED_FILES = Object.freeze([...BUNDLE_MANIFEST.requiredFiles]);
export const BUNDLE_ROOT_FILES = new Set(BUNDLE_MANIFEST.bundleRootFiles);
export const BUNDLE_DIRS = new Set(BUNDLE_MANIFEST.bundleDirs);
export const REPLACE_TAIL_FILES = Object.freeze([...BUNDLE_MANIFEST.replaceTailFiles]);
const REPLACE_TAIL_SET = new Set(REPLACE_TAIL_FILES);
const PRESERVED_HIDDEN_FILES = new Set(BUNDLE_MANIFEST.preservedHiddenFiles);
const FILE_ERROR_REASONS = { EACCES: "permission", EBUSY: "locked", EPERM: "locked", ETXTBSY: "locked" };

class InstallError extends UpdateError {
  constructor(error, relPath, { restored = false, recovery = false } = {}) {
    const code = typeof error?.code === "string" && /^E[A-Z0-9_]{1,31}$/.test(error.code) ? error.code : undefined;
    const reason = error instanceof UpdateError ? error.reason : FILE_ERROR_REASONS[code] || "install";
    super(recovery ? "recovery" : reason);
    this.cause = error;
    this.failedPath = relPath;
    // Only expose plugin-relative paths to avoid leaking host usernames or absolute paths.
    this.diagnostics = { ...(code && { code }), ...(relPath && { path: relPath }), ...(restored && { restored }) };
  }
}

async function safeLstat(targetPath) {
  try {
    return await lstat(targetPath);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

function isSamePath(a, b) {
  const normA = resolve(a);
  const normB = resolve(b);
  return process.platform === "win32" ? normA.toLowerCase() === normB.toLowerCase() : normA === normB;
}

function parseMarkerJson(raw) {
  try {
    const parsed = JSON.parse(String(raw || "").replace(/^\uFEFF/, ""));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // Legacy plain-text marker format
  }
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

export function isSafeRelPosixPath(rel) {
  if (typeof rel !== "string" || !rel || rel.startsWith("/") || rel.includes("\\") || rel.includes("\0")) {
    return false;
  }
  const parts = rel.split("/");
  return parts.every((part) => part && part !== "." && part !== "..");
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

async function sleepAsync(ms) {
  if (ms <= 0) return;
  await new Promise((resolveTimer) => setTimeout(resolveTimer, ms));
}

async function renameWithWinRetry(from, to, moveFn = rename) {
  const maxAttempts = process.platform === "win32" && moveFn === rename ? 5 : 1;
  let lastErr = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      await moveFn(from, to);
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

export function getUpdateLockPath(root) {
  return join(dirname(root), `.${basename(root)}-update.lock`);
}

async function withUpdateLock(
  root,
  fn,
  {
    op = "recover",
    lockWaitMs = UPDATE_LOCK_DEFAULT_WAIT_MS,
    staleMs = UPDATE_LOCK_STALE_MS,
    deadPidGraceMs = UPDATE_LOCK_DEAD_PID_GRACE_MS,
    maxLockAgeMs = DEFAULT_MAX_LOCK_AGE_MS,
    stepMs = UPDATE_LOCK_STEP_MS,
    isPidAlive = defaultIsPidAlive,
    now = Date.now
  } = {}
) {
  return withFileLockAsync(getUpdateLockPath(root), fn, {
    op,
    maxWaitMs: lockWaitMs,
    staleMs,
    deadPidGraceMs,
    maxLockAgeMs,
    stepMs,
    isPidAliveFn: isPidAlive,
    now,
    createTimeoutError: () => new UpdateError("busy")
  });
}

async function writeMarkerAtomic(markerPath, record, { exclusive = false } = {}) {
  const serialized = JSON.stringify(record) + "\n";
  if (exclusive) {
    await writeFile(markerPath, serialized, { flag: "wx" });
    return;
  }
  await writeTextAtomicAsync(markerPath, serialized);
}

async function writeRecoveryMarkerIfOwned(markerPath, expectedToken, record) {
  const st = await safeLstat(markerPath);
  if (!st || !st.isFile() || st.isSymbolicLink()) {
    return false;
  }
  const raw = await readFile(markerPath, "utf8").catch(() => "");
  const current = parseMarkerJson(raw);
  if (expectedToken && (!current || current.token !== expectedToken)) {
    return false;
  }
  await writeMarkerAtomic(markerPath, { ...record, phase: "recovery" });
  return true;
}

async function unlinkMarkerIfOwned(markerPath, expectedToken) {
  const st = await safeLstat(markerPath);
  if (!st || !st.isFile() || st.isSymbolicLink()) {
    return false;
  }
  const raw = await readFile(markerPath, "utf8").catch(() => "");
  const current = parseMarkerJson(raw);
  if (expectedToken && (!current || current.token !== expectedToken)) {
    return false;
  }
  await unlinkWithWinRetry(markerPath);
  return true;
}

function evaluateMarkerState(
  raw,
  mtimeMs,
  { now = Date.now, staleMs = STALE_MARKER_MS, isPidAlive = defaultIsPidAlive } = {}
) {
  const parsed = parseMarkerJson(raw);
  if (parsed) {
    if (parsed.phase === "recovery") return "recovery";
    if (parsed.phase === "committed") return "committed_stale";
    if (Number.isInteger(parsed.pid)) {
      const alive = parsed.pid === process.pid || isPidAlive(parsed.pid);
      const expired = Number.isFinite(parsed.startedAt) && now() - parsed.startedAt > staleMs;
      if (alive && !expired) return "active";
      if (parsed.phase === "staging") return "stale";
      if (parsed.phase === "replacing") return "interrupted";
      return "stale";
    }
  }
  return Number.isFinite(mtimeMs) && now() - mtimeMs > staleMs ? "stale" : "active";
}

/**
 * Inspect `.update-in-progress` synchronously and return its classified marker state:
 * `"clean"`, `"active"`, `"stale"`, `"committed_stale"`, `"interrupted"`, or `"recovery"`.
 */
export function getUpdateMarkerStatus(
  markerPath,
  { now = Date.now, staleMs = STALE_MARKER_MS, isPidAlive = defaultIsPidAlive } = {}
) {
  return getUpdateMarkerStatusShared(markerPath, { now, staleMs, isPidAlive, requireConfirmedExit: false });
}

/**
 * Synchronous check used by the sidecar auto-reload poller so an active, interrupted, or recovery
 * update marker suppresses reloads while dead-process staging locks do not permanently disable reload.
 */
export function hasActiveUpdateMarker(markerPath, options = {}) {
  const state = getUpdateMarkerStatus(markerPath, options);
  return state === "active" || state === "recovery" || state === "interrupted";
}

async function resolveSiblingWorkDir(root, workDirName) {
  if (!isSafeWorkDirName(workDirName)) return null;
  const candidate = join(dirname(root), workDirName);
  const st = await safeLstat(candidate);
  if (!st || !st.isDirectory() || st.isSymbolicLink()) return null;
  return candidate;
}

export function readRecoveryJournal(root, marker) {
  if (!isSafeWorkDirName(marker?.workDirName)) return null;
  const workDir = join(dirname(root), marker.workDirName);
  try {
    if (!lstatSync(workDir).isDirectory()) return null;
    const journalPath = join(workDir, UPDATE_JOURNAL_NAME);
    if (!lstatSync(journalPath).isFile()) return null;
    const journal = JSON.parse(readFileSync(journalPath, "utf8").replace(/^\uFEFF/, ""));
    if (
      !Array.isArray(journal?.orderedInstall) ||
      !journal.orderedInstall.every(isSafeRelPosixPath) ||
      !Array.isArray(journal.obsoleteFiles) ||
      !journal.obsoleteFiles.every(isSafeRelPosixPath) ||
      (marker.token && journal.token !== marker.token)
    ) {
      return null;
    }
    return { workDir, journal };
  } catch {
    return null;
  }
}

async function rollbackFromJournal(root, workDir, journal, move) {
  const orderedInstall = Array.isArray(journal?.orderedInstall) ? journal.orderedInstall : [];
  const preexisting = new Set(Array.isArray(journal?.preexistingPaths) ? journal.preexistingPaths : []);
  const obsoleteFiles = Array.isArray(journal?.obsoleteFiles) ? journal.obsoleteFiles : [];
  if (!orderedInstall.every(isSafeRelPosixPath) || !obsoleteFiles.every(isSafeRelPosixPath)) {
    throw new UpdateError("recovery");
  }
  const stageDir = join(workDir, "next");
  const prevDir = join(workDir, "backup", "prev");
  const obsoleteDir = join(workDir, "backup", "obsolete");
  let activePath = "plugin.json";

  try {
    for (const rel of [...obsoleteFiles].reverse()) {
      activePath = rel;
      const saved = join(obsoleteDir, rel);
      const live = join(root, rel);
      if ((await safeLstat(saved)) && !(await safeLstat(live))) {
        await assertNoIntermediateSymlink(root, rel);
        await mkdir(dirname(live), { recursive: true });
        await renameWithWinRetry(saved, live, move);
      }
    }

    for (const rel of [...orderedInstall].reverse()) {
      activePath = rel;
      const stageFile = join(stageDir, rel);
      const prevFile = join(prevDir, rel);
      const liveFile = join(root, rel);
      const hasStage = Boolean(await safeLstat(stageFile));
      const hasPrev = Boolean(await safeLstat(prevFile));
      const hasLive = Boolean(await safeLstat(liveFile));

      if (REPLACE_TAIL_SET.has(rel) && preexisting.has(rel) && !hasPrev) {
        // Older rollback code consumed the backup, then could move the restored entry into next on retry.
        if (!hasLive) {
          if (!hasStage) throw new UpdateError("recovery");
          await assertNoIntermediateSymlink(root, rel);
          await mkdir(dirname(liveFile), { recursive: true });
          await renameWithWinRetry(stageFile, liveFile, move);
        }
        continue;
      }

      if (REPLACE_TAIL_SET.has(rel) && !hasStage && hasPrev) {
        // Keep the backup until the entire transaction succeeds so this restore can be replayed.
        await assertNoIntermediateSymlink(root, rel);
        await mkdir(dirname(liveFile), { recursive: true });
        const tmpRestore = `${liveFile}.${process.pid}.${randomBytes(4).toString("hex")}.restore.tmp`;
        try {
          await copyFile(prevFile, tmpRestore);
          await renameWithWinRetry(tmpRestore, liveFile, move);
        } catch (restoreErr) {
          await unlink(tmpRestore).catch(() => {});
          throw restoreErr;
        }
        continue;
      }

      if (!hasStage && hasLive) {
        await mkdir(dirname(stageFile), { recursive: true });
        await renameWithWinRetry(liveFile, stageFile, move);
      }
      if (hasPrev) {
        const liveAfter = await safeLstat(liveFile);
        if (!liveAfter) {
          await assertNoIntermediateSymlink(root, rel);
          await mkdir(dirname(liveFile), { recursive: true });
          await renameWithWinRetry(prevFile, liveFile, move);
        }
      }
    }

    await removeEmptyDirsRecursive(root, root).catch(() => {});

    if (!journal.freshInstall && journal.previousVersion) {
      activePath = "plugin.json";
      const restoredManifest = await readDiskJson(root, "plugin.json");
      if (parseVersion(restoredManifest?.version)?.version !== journal.previousVersion) {
        throw new UpdateError("recovery");
      }
    }
  } catch (err) {
    throw new InstallError(err, activePath, { recovery: true });
  }
}

async function recoverInterruptedUpdateUnlocked(
  root,
  { markerOptions = {}, move = rename, reclaimStale = true } = {}
) {
  const markerPath = join(root, UPDATE_MARKER_NAME);
  const st = await safeLstat(markerPath);
  if (!st) return { status: "clean" };
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new UpdateError("pathConflict");
  }

  const raw = await readFile(markerPath, "utf8").catch(() => "");
  const parsed = parseMarkerJson(raw);
  const state = evaluateMarkerState(raw, st.mtimeMs, markerOptions);

  if (state === "active") {
    throw new UpdateError("busy");
  }

  if (state === "stale" || state === "committed_stale") {
    if (!reclaimStale) {
      return { status: state };
    }
    const workDir = parsed?.workDirName ? await resolveSiblingWorkDir(root, parsed.workDirName) : null;
    if (workDir) {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
    await unlinkWithWinRetry(markerPath).catch((err) => {
      if (err?.code !== "ENOENT") throw new InstallError(err, UPDATE_MARKER_NAME);
    });
    return { status: state === "committed_stale" ? "cleaned_committed" : "cleaned_stale" };
  }

  // `interrupted` (dead-PID replacing) or `recovery` with an intact sibling journal
  const markerNow = markerOptions.now || Date.now;
  const recovery = readRecoveryJournal(root, parsed);
  if (!recovery) {
    if (state === "interrupted") {
      await writeRecoveryMarkerIfOwned(markerPath, parsed?.token || "", {
        ...(parsed || {}),
        schemaVersion: 2,
        pid: process.pid,
        startedAt: markerNow()
      }).catch(() => {});
    }
    throw new UpdateError("recovery");
  }

  const { workDir, journal } = recovery;
  try {
    await rollbackFromJournal(root, workDir, journal, move);
    await unlinkWithWinRetry(markerPath);
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
    return {
      status: "recovered",
      restoredVersion: journal.previousVersion || ""
    };
  } catch (err) {
    await writeRecoveryMarkerIfOwned(markerPath, parsed?.token || "", {
      ...(parsed || {}),
      schemaVersion: 2,
      pid: process.pid,
      startedAt: markerNow(),
      workDirName: parsed.workDirName,
      journalFile: UPDATE_JOURNAL_NAME
    }).catch(() => {});
    throw err instanceof UpdateError ? err : new InstallError(err, UPDATE_MARKER_NAME, { recovery: true });
  }
}

/**
 * Inspect `.update-in-progress` under a cross-process lock and deterministically recover
 * an interrupted update using its sibling journal & backup directory, or transition to `recovery`.
 */
export async function recoverInterruptedUpdate(
  root,
  { markerOptions = {}, move = rename, reclaimStale = true, _lockHeld = false } = {}
) {
  if (_lockHeld) {
    return recoverInterruptedUpdateUnlocked(root, { markerOptions, move, reclaimStale });
  }
  return withUpdateLock(
    root,
    () => recoverInterruptedUpdateUnlocked(root, { markerOptions, move, reclaimStale }),
    {
      op: "recover",
      lockWaitMs: markerOptions.lockWaitMs ?? UPDATE_LOCK_DEFAULT_WAIT_MS,
      isPidAlive: markerOptions.isPidAlive || defaultIsPidAlive,
      now: markerOptions.now || Date.now
    }
  );
}

async function checkUpdateMarker(markerPath, markerOptions, reclaimStale = false, move = rename) {
  const root = dirname(markerPath);
  return recoverInterruptedUpdate(root, { markerOptions, move, reclaimStale });
}

async function readDiskJson(root, relPath) {
  const fullPath = join(root, relPath);
  const st = await safeLstat(fullPath);
  if (!st?.isFile() || st.isSymbolicLink()) throw new UpdateError("notInstalled");
  try {
    return JSON.parse((await readFile(fullPath, "utf8")).replace(/^\uFEFF/, ""));
  } catch (err) {
    if (err instanceof SyntaxError || err?.code === "ENOENT") throw new UpdateError("notInstalled");
    throw new InstallError(err, relPath);
  }
}

async function assertNoIntermediateSymlink(root, relPosix) {
  const parts = relPosix.split("/").slice(0, -1);
  let cur = root;
  for (const part of parts) {
    cur = join(cur, part);
    const st = await safeLstat(cur);
    if (!st) break;
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new UpdateError("pathConflict");
    }
  }
}

export async function resolveInstalledRoot(
  sidecarDirectory,
  { pluginsDirectory = "", allowCustomRoot = false } = {}
) {
  const root = resolve(sidecarDirectory, "../..");
  const expectedSidecarDir = join(root, "sidecars", "panel");
  if (!isSamePath(sidecarDirectory, expectedSidecarDir)) {
    throw new UpdateError("notInstalled");
  }

  for (const dirPath of [root, join(root, "sidecars"), expectedSidecarDir]) {
    const st = await safeLstat(dirPath);
    if (!st?.isDirectory() || st.isSymbolicLink()) throw new UpdateError("notInstalled");
  }

  const canonical = await realpath(root);
  const home = await realpath(homedir()).catch(() => resolve(homedir()));
  const fsRoot = resolve(canonical, "/");
  if (isSamePath(canonical, fsRoot) || isSamePath(canonical, home)) {
    throw new UpdateError("notInstalled");
  }

  // Never overwrite a Git source checkout directly at root.
  if (await safeLstat(join(canonical, ".git"))) {
    throw new UpdateError("gitCheckout");
  }

  let isStandardPluginSlot = false;
  if (pluginsDirectory) {
    const expectedTarget = await realpath(join(pluginsDirectory, PLUGIN_NAME)).catch(() =>
      resolve(pluginsDirectory, PLUGIN_NAME)
    );
    isStandardPluginSlot = isSamePath(canonical, expectedTarget);
  } else {
    const dirName = basename(canonical);
    const parentName = basename(dirname(canonical));
    isStandardPluginSlot = dirName === PLUGIN_NAME && parentName === "plugins";
  }

  if (!allowCustomRoot && !isStandardPluginSlot) {
    throw new UpdateError("notInstalled");
  }

  // Never overwrite a Marketplace / `agy plugin install` host-managed plugin directory.
  if (isStandardPluginSlot) {
    const configPath = join(dirname(dirname(canonical)), "config.json");
    const cfgSt = await safeLstat(configPath);
    if (cfgSt?.isFile() && !cfgSt.isSymbolicLink()) {
      try {
        const cfg = JSON.parse((await readFile(configPath, "utf8")).replace(/^\uFEFF/, ""));
        const entry = cfg?.plugins?.[PLUGIN_NAME];
        if (entry && typeof entry === "object" && entry.installedFrom) {
          throw new UpdateError("managedByHost");
        }
      } catch (err) {
        if (err instanceof UpdateError) throw err;
      }
    }
  }

  // For custom/non-standard roots, walk ancestors below $HOME/fsRoot to protect monorepo checkouts,
  // while avoiding false positives when a user keeps a $HOME/.git dotfiles repository.
  if (!isStandardPluginSlot) {
    for (let dir = dirname(canonical); ; dir = dirname(dir)) {
      if (isSamePath(dir, home) || isSamePath(dir, fsRoot)) break;
      if (await safeLstat(join(dir, ".git"))) {
        throw new UpdateError("gitCheckout");
      }
      const parent = dirname(dir);
      if (parent === dir) break;
    }
  }

  const manifest = await readDiskJson(canonical, "plugin.json");
  if (manifest?.name !== PLUGIN_NAME) throw new UpdateError("notInstalled");
  await readDiskJson(canonical, SIDECAR_MANIFEST);
  return canonical;
}

export function shouldPreserveExecutableMode(relPath, bytes) {
  if (typeof relPath === "string" && relPath.endsWith(".sh")) return true;
  if (bytes && bytes.length >= 2 && bytes[0] === 0x23 && bytes[1] === 0x21) return true;
  return false;
}

const HOOK_TRAILING_TARGET_RE =
  /\s+(SessionStart|PreToolUse|PostToolUse|PreInvocation|Stop)\s+([A-Za-z0-9_.-]+\.mjs)\s*$/;

function quoteBootstrapScriptArg(installedRoot, platform = process.platform) {
  if (typeof installedRoot !== "string" || !installedRoot) return null;
  if (platform === "win32") {
    if (
      !/^[A-Za-z]:[\\/]/.test(installedRoot) ||
      installedRoot.startsWith("\\\\") ||
      installedRoot.startsWith("//") ||
      /[\x00-\x1f\r\n"%!]/.test(installedRoot)
    ) {
      return null;
    }
    const bootstrapPath = win32.join(installedRoot, "hooks", "bootstrap.mjs");
    const isSafeWinPath =
      win32.isAbsolute(bootstrapPath) &&
      win32.parse(bootstrapPath).root.length > 1 &&
      !bootstrapPath.startsWith("\\\\") &&
      !/[\x00-\x1f\r\n"%!]/.test(bootstrapPath);
    return isSafeWinPath ? `"${bootstrapPath}"` : null;
  }
  if (
    !installedRoot.startsWith("/") ||
    installedRoot.startsWith("//") ||
    /[\x00-\x1f\r\n]/.test(installedRoot)
  ) {
    return null;
  }
  const bootstrapPath = posix.join(installedRoot, "hooks", "bootstrap.mjs");
  const isSafePosixPath =
    posix.isAbsolute(bootstrapPath) &&
    !bootstrapPath.startsWith("//") &&
    !/[\x00-\x1f\r\n]/.test(bootstrapPath);
  if (!isSafePosixPath) return null;
  return `'${bootstrapPath.replace(/'/g, "'\\''")}'`;
}

/**
 * Render install-time pinned Mode A commands in `hooks.json` so Windows/POSIX
 * hook launches invoke `<installedRoot>/hooks/bootstrap.mjs` directly without an
 * inline `node -e` script. Falls back to the archive `hooks.json` (Mode B) if
 * the install path contains shell-unsafe characters (e.g. `%` or `!` on Windows).
 */
export function renderPinnedHooksManifest(hooksBuf, installedRoot, { platform = process.platform } = {}) {
  const quotedBootstrap = quoteBootstrapScriptArg(installedRoot, platform);
  if (!quotedBootstrap || !hooksBuf?.length) {
    return hooksBuf;
  }
  try {
    const hooks = JSON.parse(hooksBuf.toString("utf8").replace(/^\uFEFF/, ""));
    const spec = hooks?.["agy-cmd-router"];
    if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
      return hooksBuf;
    }

    const rewriteHandler = (handler, expectedEvent) => {
      if (!handler || typeof handler !== "object" || typeof handler.command !== "string") {
        return false;
      }
      const match = handler.command.match(HOOK_TRAILING_TARGET_RE);
      if (!match) return false;
      const [, eventName, scriptFile] = match;
      if (eventName !== expectedEvent || scriptFile.toLowerCase() === "bootstrap.mjs" || scriptFile.includes("..")) {
        return false;
      }
      handler.command = `node ${quotedBootstrap} ${eventName} ${scriptFile}`;
      return true;
    };

    let rewritten = 0;
    for (const flatEvent of ["SessionStart", "PreInvocation", "Stop"]) {
      const handlers = spec[flatEvent];
      if (!Array.isArray(handlers) || handlers.length === 0) return hooksBuf;
      for (const handler of handlers) {
        if (!rewriteHandler(handler, flatEvent)) return hooksBuf;
        rewritten += 1;
      }
    }
    for (const groupedEvent of ["PreToolUse", "PostToolUse"]) {
      const groups = spec[groupedEvent];
      if (groups === undefined && groupedEvent === "PreToolUse") continue;
      if (!Array.isArray(groups) || groups.length === 0) return hooksBuf;
      for (const grp of groups) {
        if (!grp || typeof grp !== "object" || !Array.isArray(grp.hooks) || grp.hooks.length === 0) {
          return hooksBuf;
        }
        for (const handler of grp.hooks) {
          if (!rewriteHandler(handler, groupedEvent)) return hooksBuf;
          rewritten += 1;
        }
      }
    }
    if (rewritten === 0) return hooksBuf;
    return Buffer.from(JSON.stringify(hooks, null, 2) + "\n", "utf8");
  } catch {
    return hooksBuf;
  }
}

export function isPinnedNodeCommand(command) {
  if (typeof command !== "string" || !command || /[\x00-\x1f\r\n]/.test(command)) {
    return false;
  }
  const isWindowsNode =
    win32.isAbsolute(command) &&
    win32.basename(command).toLowerCase() === "node.exe" &&
    win32.parse(command).root.length > 1 &&
    !command.startsWith("\\\\");
  const isPosixNode =
    posix.isAbsolute(command) &&
    !command.startsWith("//") &&
    posix.basename(command) === "node";
  return isWindowsNode || isPosixNode;
}

export function preservePinnedNodeCommand(sidecarBuf, installedSidecar) {
  const { command } = installedSidecar || {};
  if (isPinnedNodeCommand(command)) {
    try {
      const sidecar = JSON.parse(sidecarBuf.toString("utf8").replace(/^\uFEFF/, ""));
      sidecar.command = command;
      return Buffer.from(JSON.stringify(sidecar, null, 2) + "\n", "utf8");
    } catch {
      // Keep archive sidecar.json as-is
    }
  }
  return sidecarBuf;
}

const ALLOWED_VERIFIER_KEYS = new Set([
  "name",
  "description",
  "mainAgent",
  "subagent",
  "model",
  "inheritMcp",
  "inheritCustomizations",
  "tools",
  "commandExecutionPolicy"
]);
const ALLOWED_VERIFIER_MODELS = new Set(["inherit", "flash", "flash_lite", "pro"]);
const ALLOWED_VERIFIER_READONLY_TOOLS = new Set([
  "read_file",
  "view_file",
  "grep_search",
  "find_by_name",
  "list_dir",
  "send_message"
]);

/**
 * Validate bundled `agents/cmd-verifier.md` read-only security invariants (mirrors setup_auto_router.py).
 * Allows safe read-only tool subsets and optional `commandExecutionPolicy: off` while blocking
 * write, shell, MCP, or unknown frontmatter fields.
 */
export function isValidVerifierRole(raw) {
  const text = String(raw || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!text.startsWith("---\n")) return false;
  const rest = text.slice(4);
  const dividerIdx = rest.indexOf("\n---\n");
  if (dividerIdx < 0) return false;
  const header = rest.slice(0, dividerIdx);
  const lines = header.split("\n");
  const fields = {};
  for (const line of lines) {
    const idx = line.indexOf(": ");
    if (idx <= 0) return false;
    const key = line.slice(0, idx);
    if (!ALLOWED_VERIFIER_KEYS.has(key) || Object.prototype.hasOwnProperty.call(fields, key)) {
      return false;
    }
    fields[key] = line.slice(idx + 2).trim();
  }
  if (!fields.description) return false;
  if (fields.name !== "cmd-verifier") return false;
  if (fields.mainAgent !== "false") return false;
  if (fields.subagent !== "true") return false;
  if (fields.inheritMcp !== "false") return false;
  if (fields.inheritCustomizations !== "true" && fields.inheritCustomizations !== "false") return false;
  if (!ALLOWED_VERIFIER_MODELS.has(fields.model)) return false;
  if (
    Object.prototype.hasOwnProperty.call(fields, "commandExecutionPolicy") &&
    fields.commandExecutionPolicy !== "off"
  ) {
    return false;
  }
  let tools;
  try {
    tools = JSON.parse(fields.tools || "");
  } catch {
    return false;
  }
  if (
    !Array.isArray(tools) ||
    tools.length === 0 ||
    !tools.every((t) => typeof t === "string" && ALLOWED_VERIFIER_READONLY_TOOLS.has(t))
  ) {
    return false;
  }
  return true;
}

function isValidHooksManifest(hooks) {
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) return false;
  const spec = hooks["agy-cmd-router"];
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) return false;
  for (const ev of ["SessionStart", "PostToolUse", "PreInvocation", "Stop"]) {
    if (!Array.isArray(spec[ev]) || spec[ev].length === 0) return false;
  }
  if (spec.PreToolUse !== undefined && (!Array.isArray(spec.PreToolUse) || spec.PreToolUse.length === 0)) {
    return false;
  }
  return true;
}

/**
 * Extract top-level static relative ESM import/export specifiers (single-line and multiline
 * named `{ ... } from './...'` statements) without executing archive code.
 */
export function extractStaticRelativeImports(source) {
  const targets = new Set();
  const singleLineRe =
    /^(?:import[ \t]+['"](\.{1,2}\/[^'"\r\n]+)['"]|(?:import|export)[ \t]+[^\r\n'"`;]*?\bfrom[ \t]*['"](\.{1,2}\/[^'"\r\n]+)['"])/gm;
  for (const m of source.matchAll(singleLineRe)) {
    const spec = m[1] || m[2];
    if (spec) targets.add(spec);
  }
  const multiLineNamedRe =
    /^(?:import|export)[ \t]+(?:[A-Za-z_$][\w$]*[ \t]*,[ \t]*)?\{[^{};()`]*?\}[ \t]*from[ \t]*['"](\.{1,2}\/[^'"\r\n]+)['"]/gm;
  for (const m of source.matchAll(multiLineNamedRe)) {
    if (m[1]) targets.add(m[1]);
  }
  return Array.from(targets);
}

function isSafeTopLevelManifestEntry(name) {
  return (
    typeof name === "string" &&
    isSafeRelPosixPath(name) &&
    !name.includes("/") &&
    !name.startsWith(".") &&
    !isPreservedLocalFile(name)
  );
}

function selectBundleFiles(archiveFiles, { bundleRootFiles = BUNDLE_ROOT_FILES, bundleDirs = BUNDLE_DIRS } = {}) {
  const selected = new Map();
  for (const [relPath, bytes] of archiveFiles) {
    if (!bytes?.length) continue;
    if (isPreservedLocalFile(relPath)) continue;
    const parts = relPath.split("/");
    if (parts.includes("__pycache__") || /\.(?:pyc|pyo)$/i.test(relPath)) continue;
    if (bundleRootFiles.has(relPath) || (parts.length >= 2 && bundleDirs.has(parts[0]))) {
      selected.set(relPath, bytes);
    }
  }
  return selected;
}

export function prepareReleaseFiles(archiveFiles, expectedVersion, context = {}) {
  let requiredSet = new Set(REQUIRED_FILES);
  let effectiveRootFiles = BUNDLE_ROOT_FILES;
  let effectiveBundleDirs = BUNDLE_DIRS;
  const incomingManifestBytes = archiveFiles.get(BUNDLE_MANIFEST_REL);
  if (incomingManifestBytes?.length) {
    try {
      const incomingManifest = JSON.parse(incomingManifestBytes.toString("utf8").replace(/^\uFEFF/, ""));
      if (
        !incomingManifest ||
        typeof incomingManifest !== "object" ||
        Array.isArray(incomingManifest) ||
        incomingManifest.schemaVersion !== 1 ||
        !Array.isArray(incomingManifest.requiredFiles) ||
        incomingManifest.requiredFiles.length === 0
      ) {
        throw new UpdateError("incomplete");
      }
      // Govern required files by the incoming signed bundle-manifest.json so future
      // compatible JS releases can safely retire optional legacy files, while strictly
      // bounding bundleRootFiles/bundleDirs inside the installed client's independent
      // layout allowlist and core JS bootstrap invariants.
      requiredSet = new Set(CORE_BOOTSTRAP_REQUIRED_FILES);
      for (const rel of incomingManifest.requiredFiles) {
        if (typeof rel !== "string" || !isSafeRelPosixPath(rel) || isPreservedLocalFile(rel)) {
          throw new UpdateError("incomplete");
        }
        requiredSet.add(rel);
      }
      if (incomingManifest.bundleRootFiles !== undefined) {
        if (!Array.isArray(incomingManifest.bundleRootFiles) || incomingManifest.bundleRootFiles.length === 0) {
          throw new UpdateError("incomplete");
        }
        const nextRootFiles = new Set();
        for (const rel of incomingManifest.bundleRootFiles) {
          if (!isSafeTopLevelManifestEntry(rel) || !BUNDLE_ROOT_FILES.has(rel)) {
            throw new UpdateError("incomplete");
          }
          nextRootFiles.add(rel);
        }
        for (const coreRoot of ["plugin.json", "package.json", "hooks.json"]) {
          if (!nextRootFiles.has(coreRoot)) throw new UpdateError("incomplete");
        }
        effectiveRootFiles = nextRootFiles;
      }
      if (incomingManifest.bundleDirs !== undefined) {
        if (!Array.isArray(incomingManifest.bundleDirs)) {
          throw new UpdateError("incomplete");
        }
        const nextBundleDirs = new Set();
        for (const dir of incomingManifest.bundleDirs) {
          if (!isSafeTopLevelManifestEntry(dir) || !BUNDLE_DIRS.has(dir)) {
            throw new UpdateError("incomplete");
          }
          nextBundleDirs.add(dir);
        }
        for (const coreDir of ["hooks", "sidecars"]) {
          if (!nextBundleDirs.has(coreDir)) throw new UpdateError("incomplete");
        }
        effectiveBundleDirs = nextBundleDirs;
      }
    } catch (err) {
      if (err instanceof UpdateError) throw err;
      throw new UpdateError("incomplete");
    }
  }
  const effectiveRequired = Array.from(requiredSet);
  if (effectiveRequired.some((rel) => !archiveFiles.get(rel)?.length)) {
    throw new UpdateError("incomplete");
  }

  let manifest;
  let pkg;
  let sidecar;
  let hooks;
  try {
    manifest = JSON.parse(archiveFiles.get("plugin.json").toString("utf8").replace(/^\uFEFF/, ""));
    pkg = JSON.parse(archiveFiles.get("package.json").toString("utf8").replace(/^\uFEFF/, ""));
    sidecar = JSON.parse(archiveFiles.get(SIDECAR_MANIFEST).toString("utf8").replace(/^\uFEFF/, ""));
    hooks = JSON.parse(archiveFiles.get("hooks.json").toString("utf8").replace(/^\uFEFF/, ""));
  } catch {
    throw new UpdateError("incomplete");
  }

  if (
    manifest?.name !== PLUGIN_NAME ||
    pkg?.name !== PLUGIN_NAME ||
    parseVersion(manifest?.version)?.version !== expectedVersion ||
    parseVersion(pkg?.version)?.version !== expectedVersion
  ) {
    throw new UpdateError("version");
  }

  if (
    sidecar?.command !== "node" ||
    !Array.isArray(sidecar?.args) ||
    sidecar.args[0] !== "server.mjs" ||
    !sidecar.args.every((arg) => typeof arg === "string") ||
    sidecar.restart_policy !== "always"
  ) {
    throw new UpdateError("incomplete");
  }

  if (!isValidHooksManifest(hooks)) {
    throw new UpdateError("incomplete");
  }

  const verifierBytes = archiveFiles.get("agents/cmd-verifier.md");
  if (verifierBytes !== undefined) {
    if (!verifierBytes?.length || !isValidVerifierRole(verifierBytes.toString("utf8"))) {
      throw new UpdateError("incomplete");
    }
  }

  const selectedFiles = selectBundleFiles(archiveFiles, {
    bundleRootFiles: effectiveRootFiles,
    bundleDirs: effectiveBundleDirs
  });

  // Require every declared required file (and core bootstrap files) to be strictly covered
  // by the allowlisted bundle layout rather than widening selectedFiles out-of-band.
  for (const rel of effectiveRequired) {
    if (!selectedFiles.get(rel)?.length) {
      throw new UpdateError("incomplete");
    }
  }

  // Enforce irreducible runtime JS boot closure:
  // 1) sidecar entrypoint + dynamically imported server-runtime.mjs (server.mjs:522,542)
  // 2) every event in hooks.json must have non-empty valid handlers targeting real scripts
  //    in selectedFiles (reject empty {} handlers or missing command strings).
  const sidecarEntryRel = posix.normalize(posix.join(SIDECAR_REL_DIR, sidecar.args[0]));
  const irreducibleJsBootFiles = [
    sidecarEntryRel,
    `${SIDECAR_REL_DIR}/server-runtime.mjs`,
    "hooks/bootstrap.mjs"
  ];
  for (const rel of irreducibleJsBootFiles) {
    if (!isSafeRelPosixPath(rel) || !selectedFiles.get(rel)?.length) {
      throw new UpdateError("incomplete");
    }
  }
  const hookSpec = hooks["agy-cmd-router"];
  const requiredEvents = ["SessionStart", "PostToolUse", "PreInvocation", "Stop"];
  const allHookEvents = hookSpec.PreToolUse !== undefined ? [...requiredEvents, "PreToolUse"] : requiredEvents;
  for (const ev of allHookEvents) {
    const entries = hookSpec?.[ev];
    if (!Array.isArray(entries) || entries.length === 0) {
      throw new UpdateError("incomplete");
    }
    let eventTargets = 0;
    for (const entry of entries) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new UpdateError("incomplete");
      }
      const hooksList = Array.isArray(entry.hooks) ? entry.hooks : [entry];
      if (hooksList.length === 0) {
        throw new UpdateError("incomplete");
      }
      for (const h of hooksList) {
        if (!h || typeof h !== "object" || typeof h.command !== "string" || !h.command.trim()) {
          throw new UpdateError("incomplete");
        }
        const cmd = h.command;
        const m = HOOK_TRAILING_TARGET_RE.exec(cmd);
        if (!m || m[1] !== ev || !m[2]) {
          throw new UpdateError("incomplete");
        }
        const targetScript = m[2];
        // Mirror hooks/bootstrap.mjs:148-155 runtime rejection rules so an update
        // bundle cannot pass preflight with a hook entrypoint bootstrap.mjs rejects.
        if (
          !/^[A-Za-z0-9_.-]+\.mjs$/.test(targetScript) ||
          targetScript.toLowerCase() === "bootstrap.mjs" ||
          targetScript.includes("..")
        ) {
          throw new UpdateError("incomplete");
        }
        const targetRel = `hooks/${targetScript}`;
        if (!isSafeRelPosixPath(targetRel) || !selectedFiles.get(targetRel)?.length) {
          throw new UpdateError("incomplete");
        }
        eventTargets += 1;
      }
    }
    if (eventTargets === 0) {
      throw new UpdateError("incomplete");
    }
  }

  // Verify static relative imports across runtime JS modules without executing archive code.
  for (const [rel, bytes] of selectedFiles) {
    if (rel.startsWith("test/") || !/\.[cm]?js$/i.test(rel)) continue;
    const src = bytes.toString("utf8");
    for (const target of extractStaticRelativeImports(src)) {
      const resolved = posix.normalize(posix.join(posix.dirname(rel), target));
      if (!selectedFiles.get(resolved)?.length) {
        throw new UpdateError("incomplete");
      }
    }
  }

  selectedFiles.set(
    SIDECAR_MANIFEST,
    preservePinnedNodeCommand(selectedFiles.get(SIDECAR_MANIFEST), context.installedSidecar)
  );
  if (context.installedRoot && selectedFiles.has("hooks.json")) {
    selectedFiles.set(
      "hooks.json",
      renderPinnedHooksManifest(selectedFiles.get("hooks.json"), context.installedRoot, {
        platform: context.platform || process.platform
      })
    );
  }
  return selectedFiles;
}

export function isPreservedLocalFile(relPosix) {
  if (PRESERVED_HIDDEN_FILES.has(relPosix)) return true;
  if (/^rules\/[^/]+\.local\.md$/i.test(relPosix)) return true;
  return false;
}

async function listLiveFiles(rootDir, currentRel = "") {
  const absDir = currentRel ? join(rootDir, currentRel) : rootDir;
  const entries = await readdir(absDir, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    const relPosix = currentRel ? `${currentRel}/${entry.name}` : entry.name;
    if (isPreservedLocalFile(relPosix)) continue;
    if (entry.isDirectory()) {
      results.push(...(await listLiveFiles(rootDir, relPosix)));
    } else {
      results.push(relPosix);
    }
  }
  return results;
}

async function removeEmptyDirsRecursive(dirPath, rootDir) {
  const entries = await readdir(dirPath, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const child = join(dirPath, entry.name);
    await removeEmptyDirsRecursive(child, rootDir);
  }
  if (!isSamePath(dirPath, rootDir)) {
    const after = await readdir(dirPath).catch(() => ["non-empty"]);
    if (after.length === 0) {
      await rmdir(dirPath).catch(() => {});
    }
  }
}

async function replaceInstalledFiles(
  root,
  stageDir,
  backupDir,
  expectedCurrentVersion,
  selectedRelPaths,
  move,
  {
    caseInsensitiveFs = process.platform === "win32" || process.platform === "darwin",
    markerOptions = {},
    targetVersion = "",
    workDirName = ""
  } = {}
) {
  await mkdir(backupDir, { recursive: true });
  const markerPath = join(root, UPDATE_MARKER_NAME);
  const markerNow = markerOptions.now || Date.now;
  const token = randomBytes(8).toString("hex");
  const resolvedWorkDirName = workDirName || basename(dirname(stageDir));
  const workDir = dirname(stageDir);
  const journalPath = join(workDir, UPDATE_JOURNAL_NAME);

  const baseMarker = {
    schemaVersion: 2,
    pid: process.pid,
    token,
    source: "sidecar",
    startedAt: markerNow(),
    previousVersion: expectedCurrentVersion || "",
    targetVersion: targetVersion || "",
    workDirName: resolvedWorkDirName,
    journalFile: UPDATE_JOURNAL_NAME
  };

  await withUpdateLock(
    root,
    async () => {
      await recoverInterruptedUpdate(root, { markerOptions, move, reclaimStale: true, _lockHeld: true });
      try {
        await writeMarkerAtomic(markerPath, { ...baseMarker, phase: "staging" }, { exclusive: true });
      } catch (err) {
        if (err?.code === "EEXIST") throw new UpdateError("busy");
        throw new InstallError(err, UPDATE_MARKER_NAME);
      }
    },
    {
      op: "update",
      lockWaitMs: markerOptions.lockWaitMs ?? UPDATE_LOCK_DEFAULT_WAIT_MS,
      isPidAlive: markerOptions.isPidAlive || defaultIsPidAlive,
      now: markerNow
    }
  );

  let activePath = "plugin.json";
  let replacingStarted = false;
  let mutatedLive = false;
  let journalRecord = null;
  let committed = false;

  try {
    const localManifest = await readDiskJson(root, "plugin.json");
    if (parseVersion(localManifest?.version)?.version !== expectedCurrentVersion) {
      throw new UpdateError("releaseChanged");
    }

    const normKey = (rel) => (caseInsensitiveFs ? rel.toLowerCase() : rel);
    const selectedKeySet = new Set(selectedRelPaths.map(normKey));
    const liveFiles = await listLiveFiles(root);
    const obsoleteFiles = liveFiles.filter((rel) => !selectedKeySet.has(normKey(rel)));

    // Guard against symlinked intermediate directories before modifying live files.
    for (const rel of selectedRelPaths) {
      activePath = rel;
      await assertNoIntermediateSymlink(root, rel);
    }

    // Order replacements so bootstrap entrypoints (`server.mjs`, `plugin.json`) land last.
    const selectedSet = new Set(selectedRelPaths);
    const tailOrdered = REPLACE_TAIL_FILES.filter((rel) => selectedSet.has(rel));
    const orderedInstall = [
      ...selectedRelPaths.filter((rel) => !REPLACE_TAIL_SET.has(rel)),
      ...tailOrdered
    ];

    const preexistingPaths = [];
    for (const rel of orderedInstall) {
      const existing = await safeLstat(join(root, rel));
      if (existing) {
        if (existing.isDirectory()) throw new UpdateError("pathConflict");
        preexistingPaths.push(rel);
      }
    }

    // Persist crash-recovery journal atomically BEFORE transitioning marker to `replacing` and mutating live files.
    journalRecord = {
      schemaVersion: 2,
      token,
      source: "sidecar",
      previousVersion: expectedCurrentVersion || "",
      targetVersion: targetVersion || "",
      freshInstall: false,
      orderedInstall,
      preexistingPaths,
      obsoleteFiles
    };
    await writeTextAtomicAsync(journalPath, JSON.stringify(journalRecord, null, 2) + "\n");
    await writeMarkerAtomic(markerPath, { ...baseMarker, phase: "replacing" });
    replacingStarted = true;

    for (const rel of orderedInstall) {
      activePath = rel;
      const incoming = join(stageDir, rel);
      const live = join(root, rel);
      const existing = await safeLstat(live);
      if (existing) {
        if (existing.isDirectory()) throw new UpdateError("pathConflict");
        const saved = join(backupDir, "prev", rel);
        await mkdir(dirname(saved), { recursive: true });
        if (REPLACE_TAIL_SET.has(rel)) {
          // Copy bootstrap/manifest files to backup before atomic rename so they never disappear from disk.
          await copyFile(live, saved);
        } else {
          await renameWithWinRetry(live, saved, move);
          mutatedLive = true;
        }
      }
      await mkdir(dirname(live), { recursive: true });
      await renameWithWinRetry(incoming, live, move);
      mutatedLive = true;
    }

    for (const rel of obsoleteFiles) {
      activePath = rel;
      const live = join(root, rel);
      const existing = await safeLstat(live);
      if (existing && !existing.isDirectory()) {
        const saved = join(backupDir, "obsolete", rel);
        await mkdir(dirname(saved), { recursive: true });
        await renameWithWinRetry(live, saved, move);
        mutatedLive = true;
      }
    }

    await removeEmptyDirsRecursive(root, root).catch(() => {});
    await writeMarkerAtomic(markerPath, { ...baseMarker, phase: "committed" });
    committed = true;
    activePath = UPDATE_MARKER_NAME;
    if (typeof markerOptions.beforeCommitCleanup === "function") {
      await markerOptions.beforeCommitCleanup({ root, markerPath, token });
    }
    await withUpdateLock(
      root,
      () => unlinkMarkerIfOwned(markerPath, token),
      {
        op: "cleanup",
        lockWaitMs: markerOptions.lockWaitMs ?? UPDATE_LOCK_DEFAULT_WAIT_MS,
        isPidAlive: markerOptions.isPidAlive || defaultIsPidAlive,
        now: markerNow
      }
    );
  } catch (err) {
    if (committed) {
      throw new InstallError(err, activePath);
    }
    const failedPath = activePath;
    const restored = mutatedLive;
    const cleanupLockOpts = {
      op: "cleanup",
      lockWaitMs: markerOptions.lockWaitMs ?? UPDATE_LOCK_DEFAULT_WAIT_MS,
      isPidAlive: markerOptions.isPidAlive || defaultIsPidAlive,
      now: markerNow
    };
    try {
      if (replacingStarted && mutatedLive && journalRecord) {
        await rollbackFromJournal(root, workDir, journalRecord, move);
      }
      activePath = UPDATE_MARKER_NAME;
      await withUpdateLock(root, () => unlinkMarkerIfOwned(markerPath, token), cleanupLockOpts);
    } catch (rollbackErr) {
      await withUpdateLock(
        root,
        () =>
          writeRecoveryMarkerIfOwned(markerPath, token, {
            ...baseMarker,
            startedAt: markerNow()
          }),
        cleanupLockOpts
      ).catch(() => {});
      if (rollbackErr instanceof InstallError) {
        throw new InstallError(rollbackErr.cause || rollbackErr, rollbackErr.failedPath || activePath, {
          recovery: true
        });
      }
      throw new InstallError(rollbackErr, activePath, { recovery: true });
    }
    throw new InstallError(err, failedPath, { restored });
  }
}

const RELEASE_ASSET_PREFIX = `https://github.com/${REPO}/releases/download/`;
const ASSET_FILENAME = /^[a-z0-9][a-z0-9._+-]*\.zip$/i;

export function verifiedAssetIdentity({ assetName, assetUrl, assetSha256 }, { strictNameMatch = false } = {}) {
  if (typeof assetUrl !== "string" || !assetUrl.startsWith(RELEASE_ASSET_PREFIX)) return null;
  if (typeof assetSha256 !== "string" || !/^[0-9a-f]{64}$/i.test(assetSha256)) return null;
  if (assetName !== undefined && (typeof assetName !== "string" || !ASSET_FILENAME.test(assetName))) return null;

  // GitHub may encode the plus sign of SemVer build metadata in the download URL.
  const parts = assetUrl.slice(RELEASE_ASSET_PREFIX.length).replace(/%2b/gi, "+").split("/");
  if (parts.length !== 2 || !/^[a-z0-9][a-z0-9.+-]*$/i.test(parts[0]) || !ASSET_FILENAME.test(parts[1])) {
    return null;
  }
  if (strictNameMatch && assetName !== undefined && assetName !== parts[1]) {
    return null;
  }
  return { ...(assetName !== undefined && { assetName }), assetUrl, assetSha256: assetSha256.toLowerCase() };
}

export function verifySignedReleaseManifest(release, { publicKeys = MANIFEST_SIGNING_PUBLIC_KEYS } = {}) {
  if (!release || typeof release !== "object" || Array.isArray(release)) {
    return { ok: false, reason: "missingSignature" };
  }
  const latest = parseVersion(release.latestVersion);
  const tagParsed = parseVersion(release.releaseTag);
  if (
    !latest ||
    !tagParsed ||
    latest.pre.length > 0 ||
    tagParsed.pre.length > 0 ||
    latest.version !== tagParsed.version
  ) {
    return { ok: false, reason: "invalidVersion" };
  }
  const asset = verifiedAssetIdentity(release, { strictNameMatch: true });
  if (!asset || !asset.assetName) {
    return { ok: false, reason: "noVerifiedAsset" };
  }
  const releaseTag = release.releaseTag.trim();
  const allowedNames = new Set([`agy-cmd-v${latest.version}.zip`, `agy-cmd-${latest.version}.zip`]);
  const expectedUrl = `${RELEASE_ASSET_PREFIX}${releaseTag}/${asset.assetName}`;
  if (!allowedNames.has(asset.assetName) || asset.assetUrl !== expectedUrl) {
    return { ok: false, reason: "noVerifiedAsset" };
  }
  const assetFormat =
    typeof release.assetFormat === "string" && release.assetFormat.trim()
      ? release.assetFormat.trim().toLowerCase()
      : "zip";
  if (assetFormat !== "zip") {
    return { ok: false, reason: "noVerifiedAsset" };
  }
  const sigCheck = verifyManifestSignature(
    {
      version: latest.version,
      tag: releaseTag,
      publishedAt: typeof release.publishedAt === "string" ? release.publishedAt : "",
      assetName: asset.assetName,
      assetUrl: asset.assetUrl,
      assetSha256: asset.assetSha256,
      assetFormat,
      signature: release.signature
    },
    { publicKeys }
  );
  if (!sigCheck.ok) {
    return sigCheck;
  }
  if (
    typeof release.signatureKeyId === "string" &&
    release.signatureKeyId.trim() &&
    release.signatureKeyId.trim() !== sigCheck.keyId
  ) {
    return { ok: false, reason: "signatureMismatch" };
  }
  return { ok: true, keyId: sigCheck.keyId, asset };
}

/**
 * Evaluate whether a discovered release qualifies for opt-in silent auto-install:
 * requires same major version, a verified SHA-256 release asset, a valid Ed25519
 * manifest signature bound to version/tag/asset/digest, and no open failure
 * circuit breaker for the same target version.
 */
export function evaluateAutoInstallEligibility({
  release,
  currentVersion,
  failedVersion = "",
  publicKeys = MANIFEST_SIGNING_PUBLIC_KEYS
} = {}) {
  const cur = parseVersion(currentVersion);
  if (!cur) return { eligible: false, skipReason: "invalidVersion" };
  if (!release || release.status !== "update") {
    return { eligible: false, skipReason: "notUpdate" };
  }
  const latest = parseVersion(release.latestVersion);
  const tagParsed = parseVersion(release.releaseTag);
  if (
    !latest ||
    !tagParsed ||
    latest.pre.length > 0 ||
    tagParsed.pre.length > 0 ||
    latest.version !== tagParsed.version
  ) {
    return { eligible: false, skipReason: "invalidVersion" };
  }
  if (compareVersions(latest.version, cur.version) !== 1) {
    return { eligible: false, skipReason: "notUpdate" };
  }
  if (cur.core[0] !== latest.core[0]) {
    return { eligible: false, skipReason: "majorUpgrade", targetVersion: latest.version };
  }
  const expectedAsset = verifiedAssetIdentity(release);
  if (!expectedAsset) {
    return { eligible: false, skipReason: "noVerifiedAsset", targetVersion: latest.version };
  }
  const sigCheck = verifySignedReleaseManifest(release, { publicKeys });
  if (!sigCheck.ok) {
    return { eligible: false, skipReason: "unverifiedSignature", targetVersion: latest.version };
  }
  const failedParsed = parseVersion(failedVersion);
  if (failedParsed && failedParsed.version === latest.version) {
    return { eligible: false, skipReason: "failedCircuitOpen", targetVersion: latest.version };
  }
  return { eligible: true, skipReason: null, targetVersion: latest.version, expectedAsset: sigCheck.asset };
}

/**
 * Create an atomic, rollback-safe self-updater for an installed agy-cmd plugin directory.
 */
export function createPluginUpdater({
  sidecarDirectory,
  checkVersion,
  pluginsDirectory = process.env.AGY_CMD_PLUGINS_DIR || "",
  allowCustomRoot = false,
  downloadOptions,
  move = rename,
  caseInsensitiveFs = process.platform === "win32" || process.platform === "darwin",
  markerOptions = {},
  manifestPublicKeys = MANIFEST_SIGNING_PUBLIC_KEYS
} = {}) {
  let busy = false;
  const failure = (reason, step, details = {}) => ({
    ok: false,
    status: "error",
    reason,
    diagnostics: { step, ...details }
  });

  return async function update(expectedVersion, { expectedAsset, source, lang, requireManifestSignature = false } = {}) {
    if (busy) return failure("busy", "start");
    busy = true;
    let workDir;
    let stagedFile;
    let keepBackup = false;
    let step = "start";

    try {
      const parsedExpected = parseVersion(expectedVersion);
      if (!parsedExpected) throw new UpdateError("releaseChanged");
      const targetVersion = parsedExpected.version;
      const pinned = expectedAsset && verifiedAssetIdentity(expectedAsset);
      if (expectedAsset !== undefined && !pinned) throw new UpdateError("releaseChanged");

      step = "inspect";
      const root = await resolveInstalledRoot(sidecarDirectory, { pluginsDirectory, allowCustomRoot });
      await checkUpdateMarker(join(root, UPDATE_MARKER_NAME), markerOptions, false, move);
      const localManifest = await readDiskJson(root, "plugin.json");
      const currentVersion = parseVersion(localManifest?.version)?.version;
      if (!currentVersion || localManifest?.name !== PLUGIN_NAME) {
        throw new UpdateError("notInstalled");
      }
      const installedSidecar = await readDiskJson(root, SIDECAR_MANIFEST);

      step = "verify-release";
      const checkOpts = {
        fresh: true,
        ...(source !== undefined ? { source } : {}),
        ...(lang !== undefined ? { lang } : {})
      };
      const release = await checkVersion("manual", checkOpts);
      if (release?.reason === "rateLimit") {
        return { ...failure("rateLimit", step), retryAt: release.retryAt };
      }
      if (release?.status === "error") {
        throw new UpdateError(release.reason === "timeout" ? "timeout" : "releaseCheck");
      }
      const releaseParsed = parseVersion(release?.releaseTag);
      const buildLatestReleasePayload = () => {
        if (
          release?.status !== "update" ||
          !releaseParsed ||
          releaseParsed.pre.length > 0 ||
          releaseParsed.version !== release?.latestVersion ||
          compareVersions(releaseParsed.version, currentVersion) !== 1
        ) {
          return null;
        }
        if (
          requireManifestSignature &&
          !verifySignedReleaseManifest(release, { publicKeys: manifestPublicKeys }).ok
        ) {
          return null;
        }
        const strictAsset = verifiedAssetIdentity(release, { strictNameMatch: true });
        return {
          currentVersion,
          latestVersion: release.latestVersion,
          releaseTag: release.releaseTag,
          releaseUrl: typeof release.releaseUrl === "string" ? release.releaseUrl : "",
          ...(typeof release.publishedAt === "string" && release.publishedAt
            ? { publishedAt: release.publishedAt }
            : {}),
          ...(strictAsset ? strictAsset : {})
        };
      };
      if (
        !releaseParsed ||
        releaseParsed.pre.length > 0 ||
        releaseParsed.version !== release?.latestVersion ||
        releaseParsed.version !== targetVersion ||
        compareVersions(releaseParsed.version, currentVersion) !== 1 ||
        release?.status !== "update"
      ) {
        const extra = {};
        const latestRelease = buildLatestReleasePayload();
        if (latestRelease) {
          extra.latestRelease = latestRelease;
        } else if (
          release?.status === "current" ||
          (releaseParsed &&
            releaseParsed.pre.length === 0 &&
            releaseParsed.version === release?.latestVersion &&
            compareVersions(releaseParsed.version, currentVersion) <= 0)
        ) {
          extra.alreadyCurrent = true;
          extra.currentVersion = currentVersion;
        }
        return { ...failure("releaseChanged", step), ...extra };
      }

      const asset = verifiedAssetIdentity(release);
      if (!asset) throw new UpdateError("noVerifiedAsset");
      if (requireManifestSignature) {
        const sigCheck = verifySignedReleaseManifest(release, { publicKeys: manifestPublicKeys });
        if (!sigCheck.ok) throw new UpdateError("unverifiedSignature");
      }
      if (pinned && (
        pinned.assetUrl !== asset.assetUrl ||
        pinned.assetSha256 !== asset.assetSha256 ||
        (pinned.assetName !== undefined && pinned.assetName !== asset.assetName)
      )) {
        const latestRelease = buildLatestReleasePayload();
        const extra =
          latestRelease && latestRelease.assetUrl && latestRelease.assetSha256
            ? { latestRelease }
            : {};
        return { ...failure("releaseChanged", step), ...extra };
      }

      step = "download";
      const archiveBuffer =
        source !== undefined || lang !== undefined
          ? await downloadArchiveWithFallback(asset.assetUrl, {
              ...downloadOptions,
              source: source ?? "auto",
              lang: lang ?? "zh",
              expectedSha256: asset.assetSha256
            })
          : await downloadArchive(asset.assetUrl, {
              ...downloadOptions,
              expectedSha256: asset.assetSha256
            });

      step = "validate-archive";
      const archiveFiles = await readReleaseArchive(archiveBuffer);
      const selectedFiles = prepareReleaseFiles(archiveFiles, releaseParsed.version, {
        installedSidecar,
        installedRoot: root
      });

      step = "stage";
      workDir = await mkdtemp(join(dirname(root), UPDATE_WORK_PREFIX));
      const stageDir = join(workDir, "next");
      for (const [relPath, bytes] of selectedFiles) {
        stagedFile = relPath;
        const destination = join(stageDir, relPath);
        await mkdir(dirname(destination), { recursive: true });
        const writeOpts =
          process.platform !== "win32" && shouldPreserveExecutableMode(relPath, bytes)
            ? { flag: "wx", mode: 0o755 }
            : { flag: "wx" };
        await writeFile(destination, bytes, writeOpts);
      }

      step = "replace";
      await replaceInstalledFiles(
        root,
        stageDir,
        join(workDir, "backup"),
        currentVersion,
        Array.from(selectedFiles.keys()),
        move,
        {
          caseInsensitiveFs,
          markerOptions,
          targetVersion: releaseParsed.version,
          workDirName: basename(workDir)
        }
      );

      return {
        ok: true,
        status: "updated",
        previousVersion: currentVersion,
        version: releaseParsed.version,
        releaseTag: release.releaseTag,
        releaseUrl: release.releaseUrl,
        verifiedAssetName: asset.assetName || "",
        verifiedSha256: asset.assetSha256
      };
    } catch (error) {
      const failureError =
        error instanceof UpdateError ? error : new InstallError(error, step === "stage" ? stagedFile : undefined);
      keepBackup = failureError.reason === "recovery";
      return failure(failureError.reason, keepBackup ? "rollback" : step, failureError.diagnostics);
    } finally {
      if (workDir && !keepBackup) {
        await rm(workDir, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
      }
      busy = false;
    }
  };
}
