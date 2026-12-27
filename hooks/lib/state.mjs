import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sanitizeConversationId } from "./common.mjs";
import { pruneExpiredWorkerIdentities } from "./diagnostics.mjs";
import { isPidAlive, readLockInfo, resolveLockWaitMs, sleepSyncMs, tryReclaimStaleLock, withFileLock, writeFileAtomic as writeFileAtomicShared } from "./fs-atomic.mjs";

const MAX_EVENT_LINES = 120;
const COMPACT_TRIGGER_LINES = 180;
const COMPACT_TRIGGER_BYTES = 64 * 1024;
const GC_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_STALE_TMP_MS = 60 * 60 * 1000;
const DEFAULT_MAX_SESSIONS = 200;
const BOOTSTRAP_LOG_MAX_BYTES = 64 * 1024;
const BOOTSTRAP_LOG_KEEP_BYTES = 32 * 1024;

const SESSION_LOCK_STALE_MS = 5000;
const SESSION_LOCK_DEAD_PID_GRACE_MS = 100;
const SESSION_LOCK_DEFAULT_WAIT_MS = 1000;
const SESSION_LOCK_STEP_MS = 8;

export class SessionLockTimeoutError extends Error {
  constructor(message = "Session state is busy (lock timeout); please retry.") {
    super(message);
    this.name = "SessionLockTimeoutError";
    this.code = "SESSION_LOCK_TIMEOUT";
    this.statusCode = 503;
    this.retryable = true;
  }
}

export function hashLegacyUserInput(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) return "";
  return crypto.createHash("sha256").update(rawText.trim()).digest("hex").slice(0, 24);
}

function sanitizeReviewLedgerForPersistence(ledger) {
  if (!ledger || typeof ledger !== "object" || Array.isArray(ledger)) return ledger;
  if (!Object.prototype.hasOwnProperty.call(ledger, "originalRequest")) return ledger;
  const copy = { ...ledger };
  if (!copy.requestHash && typeof copy.originalRequest === "string" && copy.originalRequest.trim()) {
    copy.requestHash = hashLegacyUserInput(copy.originalRequest);
  }
  delete copy.originalRequest;
  return copy;
}

export function createDefaultState() {
  return {
    version: 1,
    rev: 0,
    userTurnCount: 0,
    lastInitialNumSteps: null,
    lastTurnInitialSteps: null,
    lastUserInputHash: "",
    lastTurnSignals: null,
    debugTurnStreak: 0,
    boostDetected: false,
    lastBoostDetectedTurn: 0,
    lastBoostDetectedEventTs: 0,
    boostAlerted: false,
    lastPaidBoostTurn: null,
    lastBoostAlertTurn: 0,
    lastBoostAlertEventTs: 0,
    lastBoostPassTs: 0,
    lastGoalAlertTurn: 0,
    lastTeamworkAlertTurn: 0,
    lastCompactAlertTurn: 0,
    lastPlanBlockAlertKey: "",
    lastPlanBoostKey: "",
    lastPlanBoostNoticeHash: "",
    lastPlanBoostPromptKey: "",
    lastPrePlanReviewTurn: 0,
    lastPrePlanReviewedPromptKey: "",
    lastLightExecKey: "",
    lastLightExecTurn: 0,
    lightExecOffNoticed: false,
    lightExecWorkerIds: [],
    sessionForbidsSubagents: false,
    lastActiveModel: "",
    lastSettingsModel: "",
    lastSettingsOverrideTailKey: "",
    lastOrchestratorDetected: false,
    lastContextTokens: 0,
    freePlan: null,
    strictReview: null,
    deliveryGate: null,
    swarmActive: false,
    swarmLastActivityKey: "",
    swarmLastActivityStep: null,
    swarmClearedAfterKey: "",
    swarmClearedAtStep: null,
    goalActive: false,
    goalLastStartKey: "",
    goalLastStartStep: null,
    goalClearedAfterKey: "",
    goalClearedAtStep: null,
    manualResumePending: false,
    lastTurnUserInputKey: "",
    lastTurnStartTs: 0,
    turnUnattendedGoal: false,
    turnRetryOverride: null,
    turnAutoRetries: 0,
    lastDanglingAskRetryStepKey: "",
    lastDanglingAskRetryAskCount: -1,
    lastDanglingAskRetryUserKey: "",
    turnBaseExecutionNum: null,
    lastContinueEventSig: "",
    testAuditNoticedSig: "",
    todoAuditNoticedSig: "",
    turnAllowTestWeakening: false,
    turnAllowStubPlaceholder: false,
    turnStubBaselines: {},
    sessionUnbaselinedTests: {},
    stubNudgeCount: 0,
    zeroEditNudged: false,
    preToolInjectedCallIds: [],
    turnAuditFloorTs: 0,
    turnAuditFloorStep: -1,
    lastStopOutcome: null,
    postCompactCourtesyPending: false,
    resolvedSteps: {}
  };
}

function getSessionsDir(stateDir) {
  return path.join(stateDir, "sessions");
}

function getSessionLockPath(stateDir, convId) {
  const safeKey = sanitizeConversationId(convId);
  if (!safeKey) return "";
  return path.join(getSessionsDir(stateDir), `${safeKey}.lock`);
}

function getEventLogPath(stateDir, convId) {
  const safeKey = sanitizeConversationId(convId);
  if (!safeKey) return "";
  return path.join(getSessionsDir(stateDir), `${safeKey}.events.jsonl`);
}

function getStateFilePath(stateDir, convId) {
  const safeKey = sanitizeConversationId(convId);
  if (!safeKey) return "";
  return path.join(getSessionsDir(stateDir), `${safeKey}.state.json`);
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

export function withSessionLock(stateDir, convId, fn, options = {}) {
  const lockPath = getSessionLockPath(stateDir, convId);
  if (!lockPath) {
    return fn();
  }
  const maxWaitMs = resolveLockWaitMs({
    optionWaitMs: options.maxWaitMs,
    envVarName: "AGY_CMD_SESSION_LOCK_WAIT_MS",
    defaultWaitMs: SESSION_LOCK_DEFAULT_WAIT_MS
  });
  const staleMs =
    Number.isFinite(Number(options.staleMs)) && Number(options.staleMs) > 0
      ? Number(options.staleMs)
      : SESSION_LOCK_STALE_MS;
  return withFileLock(lockPath, fn, {
    maxWaitMs,
    staleMs,
    deadPidGraceMs: SESSION_LOCK_DEAD_PID_GRACE_MS,
    stepMs: SESSION_LOCK_STEP_MS,
    isPidAliveFn: options.isPidAlive,
    reentrant: true,
    createTimeoutError: () => new SessionLockTimeoutError()
  });
}

function writeFileAtomic(filePath, content) {
  return writeFileAtomicShared(filePath, content, {
    maxAttempts: 8,
    retryBaseMs: 10,
    busyCode: "SESSION_WRITE_BUSY",
    label: "session file"
  });
}

// Callers hold the session lock. Keep idle evidence separate from routing state and its revision.
export function setIdleWakeupReceipt(stateDir, convId, receipt) {
  const file = path.join(getSessionsDir(stateDir), sanitizeConversationId(convId) + ".idle-receipt");
  try {
    if (receipt) {
      writeFileAtomic(file, JSON.stringify(receipt));
    } else {
      try {
        fs.unlinkSync(file);
      } catch (err) {
        if (err?.code !== "ENOENT") throw err;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function getIdleWakeupReceipt(stateDir, convId, nowMs) {
  try {
    const file = path.join(getSessionsDir(stateDir), sanitizeConversationId(convId) + ".idle-receipt");
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 8192) return null;
    const receipt = JSON.parse(fs.readFileSync(file, "utf8"));
    const age = nowMs - receipt.observedAt;
    // The custom Stop from the same callback is immediate.
    return age >= 0 && age <= 30_000 ? receipt : null;
  } catch {
    return null;
  }
}

function readEventLogSnapshot(logPath) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const rawBuf = fs.readFileSync(logPath);
      if (rawBuf.length === 0) return { parsed: [], fileBytes: 0 };
      const raw = rawBuf.toString("utf8");
      const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
      const parsed = [];
      let pos = 0;
      const len = text.length;
      while (pos < len) {
        const nextNl = text.indexOf("\n", pos);
        const end = nextNl >= 0 ? nextNl : len;
        let s = pos;
        let e = end;
        pos = nextNl >= 0 ? nextNl + 1 : len;
        if (e > s && text.charCodeAt(e - 1) === 13) e -= 1;
        while (s < e && text.charCodeAt(s) <= 32) s += 1;
        while (e > s && text.charCodeAt(e - 1) <= 32) e -= 1;
        if (s >= e) continue;
        try {
          const obj = JSON.parse(text.slice(s, e));
          if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            parsed.push(obj);
          }
        } catch {
          // Ignore malformed/partial lines safely
        }
      }
      return { parsed, fileBytes: rawBuf.length };
    } catch (err) {
      if (err?.code === "ENOENT") return { parsed: [], fileBytes: 0 };
      const retryable =
        attempt < 3 && (err?.code === "EBUSY" || err?.code === "EPERM" || err?.code === "EACCES");
      if (retryable) {
        sleepSyncMs(8 * (attempt + 1));
        continue;
      }
      return { parsed: [], fileBytes: 0 };
    }
  }
  return { parsed: [], fileBytes: 0 };
}

export function appendEvents(stateDir, convId, events) {
  if (!Array.isArray(events) || events.length === 0) return;
  const logPath = getEventLogPath(stateDir, convId);
  if (!logPath) return;
  withSessionLock(stateDir, convId, () => {
    const payload = events.map((ev) => JSON.stringify(ev)).join("\n") + "\n";
    try {
      fs.appendFileSync(logPath, payload, "utf8");
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
      ensureDir(path.dirname(logPath));
      fs.appendFileSync(logPath, payload, "utf8");
    }
  });
}

export function readEvents(stateDir, convId, options = {}) {
  const maxLines = options.maxLines ?? MAX_EVENT_LINES;
  const compact = options.compact !== false;
  const logPath = getEventLogPath(stateDir, convId);
  if (!logPath) return [];

  const initial = readEventLogSnapshot(logPath);
  const needsCompact =
    compact && (initial.parsed.length > COMPACT_TRIGGER_LINES || initial.fileBytes > COMPACT_TRIGGER_BYTES);
  if (!needsCompact) {
    return initial.parsed.length > maxLines ? initial.parsed.slice(-maxLines) : initial.parsed;
  }

  try {
    return withSessionLock(stateDir, convId, () => {
      // Re-read inside the session lock so appends made while waiting are never lost.
      const fresh = readEventLogSnapshot(logPath);
      const trimmed = fresh.parsed.length > maxLines ? fresh.parsed.slice(-maxLines) : fresh.parsed;
      if (fresh.parsed.length > COMPACT_TRIGGER_LINES || fresh.fileBytes > COMPACT_TRIGGER_BYTES) {
        const compacted = trimmed.map((ev) => JSON.stringify(ev)).join("\n") + "\n";
        writeFileAtomic(logPath, compacted);
      }
      return trimmed;
    });
  } catch {
    return initial.parsed.length > maxLines ? initial.parsed.slice(-maxLines) : initial.parsed;
  }
}

export function clearEvents(stateDir, convId) {
  const logPath = getEventLogPath(stateDir, convId);
  if (!logPath) return;
  withSessionLock(stateDir, convId, () => {
    try {
      fs.unlinkSync(logPath);
    } catch {}
  });
}

/**
 * Read per-conversation hook state.
 * Privacy migration note: legacy `.state.json` files that persisted raw `lastUserInput` or
 * `strictReview.originalRequest` / `freePlan.originalRequest` are immediately scrubbed in
 * memory on read (backfilling 24-hex SHA-256 hashes) without mutating disk on read-only
 * paths; the on-disk plaintext is scrubbed automatically on the next `writeState()` call.
 */
export function readState(stateDir, convId) {
  const def = createDefaultState();
  const statePath = getStateFilePath(stateDir, convId);
  if (!statePath) return def;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const rawText = fs.readFileSync(statePath, "utf8");
      const raw = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
      if (!raw.trim() && attempt < 3) {
        sleepSyncMs(8 * (attempt + 1));
        continue;
      }
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return def;
      const merged = { ...def, ...parsed };
      if (!merged.lastUserInputHash && typeof parsed.lastUserInput === "string" && parsed.lastUserInput.trim()) {
        merged.lastUserInputHash = hashLegacyUserInput(parsed.lastUserInput);
      }
      delete merged.lastUserInput;
      if (merged.strictReview) {
        merged.strictReview = sanitizeReviewLedgerForPersistence(merged.strictReview);
      }
      if (merged.freePlan) {
        merged.freePlan = sanitizeReviewLedgerForPersistence(merged.freePlan);
      }
      merged.manualResumePending = merged.manualResumePending === true;
      const rawRev = Number(merged.rev);
      merged.rev = Number.isFinite(rawRev) && rawRev >= 0 ? Math.floor(rawRev) : 0;
      return merged;
    } catch (err) {
      if (err?.code === "ENOENT") return def;
      const retryable =
        attempt < 3 && (err?.code === "EBUSY" || err?.code === "EPERM" || err?.code === "EACCES");
      if (retryable) {
        sleepSyncMs(8 * (attempt + 1));
        continue;
      }
      return def;
    }
  }
  return def;
}

export function writeState(stateDir, convId, state) {
  const statePath = getStateFilePath(stateDir, convId);
  if (!statePath) return;
  withSessionLock(stateDir, convId, () => {
    const clean = { ...(state && typeof state === "object" ? state : createDefaultState()) };
    delete clean.lastUserInput;
    if (clean.strictReview) {
      clean.strictReview = sanitizeReviewLedgerForPersistence(clean.strictReview);
    }
    if (clean.freePlan) {
      clean.freePlan = sanitizeReviewLedgerForPersistence(clean.freePlan);
    }
    const prevRev = Number(clean.rev);
    clean.rev = (Number.isFinite(prevRev) && prevRev >= 0 ? Math.floor(prevRev) : 0) + 1;
    writeFileAtomic(statePath, JSON.stringify(clean) + "\n");
  });
}

function trimBootstrapLogIfNeeded(stateDir) {
  const logPath = path.join(stateDir, "hook-bootstrap.log");
  try {
    const st = fs.statSync(logPath);
    if (!st.isFile() || st.size <= BOOTSTRAP_LOG_MAX_BYTES) return false;
    const fd = fs.openSync(logPath, "r");
    let tailBuf;
    try {
      const offset = Math.max(0, st.size - BOOTSTRAP_LOG_KEEP_BYTES);
      const len = st.size - offset;
      tailBuf = Buffer.allocUnsafe(len);
      const bytesRead = fs.readSync(fd, tailBuf, 0, len, offset);
      tailBuf = tailBuf.subarray(0, bytesRead);
    } finally {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    const firstNl = tailBuf.indexOf(0x0a);
    const trimmed = firstNl >= 0 && firstNl + 1 < tailBuf.length ? tailBuf.subarray(firstNl + 1) : tailBuf;
    writeFileAtomic(logPath, trimmed.toString("utf8"));
    return true;
  } catch {
    return false;
  }
}

function extractSessionKeyFromFilename(name) {
  for (const suffix of [".events.jsonl", ".state.json", ".idle-receipt"]) {
    if (name.endsWith(suffix)) {
      return name.slice(0, -suffix.length);
    }
  }
  return "";
}

function cleanStaleTempAndLocksInDir(dirPath, nowMs, staleTmpMs, maxAgeMs) {
  let removed = 0;
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const isTmp = entry.name.endsWith(".tmp");
    const isLock = entry.name.endsWith(".lock") && !entry.name.endsWith(".reclaim.lock");
    if (!isTmp && !isLock) continue;
    const fullPath = path.join(dirPath, entry.name);
    try {
      const st = fs.statSync(fullPath);
      if (isTmp) {
        if (nowMs - st.mtimeMs > staleTmpMs) {
          fs.unlinkSync(fullPath);
          removed += 1;
        }
      } else {
        // Reclaim dead-PID or corrupt lockfiles strictly through the serialized
        // rename-and-verify reclaim protocol; live-PID locks are never stolen by age.
        const info = readLockInfo(fullPath);
        const expectedToken = typeof info?.token === "string" ? info.token : null;
        if (tryReclaimStaleLock(fullPath, expectedToken, maxAgeMs, staleTmpMs, isPidAlive, () => nowMs)) {
          removed += 1;
        }
      }
    } catch {}
  }
  return removed;
}

export function maybeGcStaleSessions(
  stateDir,
  nowMs = Date.now(),
  maxAgeMs = DEFAULT_TTL_MS,
  { activeConvId = "", maxSessions = DEFAULT_MAX_SESSIONS, staleTmpMs = DEFAULT_STALE_TMP_MS } = {}
) {
  const effectiveMaxAgeMs = Number.isFinite(Number(maxAgeMs)) && Number(maxAgeMs) >= 0 ? Number(maxAgeMs) : DEFAULT_TTL_MS;
  const effectiveStaleTmpMs = Math.min(
    effectiveMaxAgeMs,
    Number.isFinite(Number(staleTmpMs)) && Number(staleTmpMs) >= 0 ? Number(staleTmpMs) : DEFAULT_STALE_TMP_MS
  );
  const effectiveMaxSessions =
    Number.isFinite(Number(maxSessions)) && Number(maxSessions) > 0 ? Math.floor(Number(maxSessions)) : DEFAULT_MAX_SESSIONS;
  const activeKey = activeConvId ? sanitizeConversationId(activeConvId) : "";
  const sessionsDir = getSessionsDir(stateDir);
  const stampPath = path.join(sessionsDir, ".last-gc");
  try {
    try {
      const st = fs.statSync(stampPath);
      if (nowMs - st.mtimeMs < GC_INTERVAL_MS) return 0;
    } catch {}
    if (!fs.existsSync(sessionsDir)) {
      const rootRemoved = cleanStaleTempAndLocksInDir(stateDir, nowMs, effectiveStaleTmpMs, effectiveMaxAgeMs);
      trimBootstrapLogIfNeeded(stateDir);
      pruneExpiredWorkerIdentities(stateDir, nowMs);
      return rootRemoved;
    }

    let removed = 0;
    const survivingSessions = new Map();
    const entries = fs.readdirSync(sessionsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const isTmp = entry.name.endsWith(".tmp");
      const isLock = entry.name.endsWith(".lock") && !entry.name.endsWith(".reclaim.lock");
      const sessionKey = extractSessionKeyFromFilename(entry.name);
      if (!sessionKey && !isLock && !isTmp) {
        continue;
      }
      const fullPath = path.join(sessionsDir, entry.name);
      try {
        const st = fs.statSync(fullPath);
        if (isTmp) {
          if (nowMs - st.mtimeMs > effectiveStaleTmpMs) {
            fs.unlinkSync(fullPath);
            removed += 1;
          }
          continue;
        }
        if (isLock) {
          const info = readLockInfo(fullPath);
          const expectedToken = typeof info?.token === "string" ? info.token : null;
          if (tryReclaimStaleLock(fullPath, expectedToken, effectiveMaxAgeMs, effectiveStaleTmpMs, isPidAlive, () => nowMs)) {
            removed += 1;
          }
          continue;
        }
        if (nowMs - st.mtimeMs > effectiveMaxAgeMs && (!activeKey || sessionKey !== activeKey)) {
          fs.unlinkSync(fullPath);
          removed += 1;
          continue;
        }
        let bucket = survivingSessions.get(sessionKey);
        if (!bucket) {
          bucket = { latestMtimeMs: st.mtimeMs, files: [] };
          survivingSessions.set(sessionKey, bucket);
        }
        if (st.mtimeMs > bucket.latestMtimeMs) bucket.latestMtimeMs = st.mtimeMs;
        bucket.files.push(fullPath);
      } catch {}
    }

    if (survivingSessions.size > effectiveMaxSessions) {
      const evictable = [...survivingSessions.entries()]
        .filter(([key]) => !activeKey || key !== activeKey)
        .sort((a, b) => a[1].latestMtimeMs - b[1].latestMtimeMs);
      let excess = survivingSessions.size - effectiveMaxSessions;
      for (const [, bucket] of evictable) {
        if (excess <= 0) break;
        for (const fp of bucket.files) {
          try {
            fs.unlinkSync(fp);
            removed += 1;
          } catch {}
        }
        excess -= 1;
      }
    }

    removed += cleanStaleTempAndLocksInDir(stateDir, nowMs, effectiveStaleTmpMs, effectiveMaxAgeMs);
    trimBootstrapLogIfNeeded(stateDir);
    pruneExpiredWorkerIdentities(stateDir, nowMs);

    try {
      fs.writeFileSync(stampPath, String(nowMs), "utf8");
    } catch {}
    return removed;
  } catch {
    return 0;
  }
}
