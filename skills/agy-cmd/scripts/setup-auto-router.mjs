#!/usr/bin/env node
/**
 * agy-cmd pure-Node CLI: install, check, sync-verify, configure settings, or disable agy-cmd.
 * Zero top-level static local imports so damaged/interrupted installs recover before dynamic import().
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const PLUGIN_NAME = "agy-cmd";
export const RULE_FILENAME = "agy-auto-router.md";
export const UPDATE_MARKER_NAME = ".update-in-progress";
export const UPDATE_JOURNAL_NAME = "journal.json";
export const UPDATE_WORK_PREFIX = ".agy-cmd-update-";
export const STANDALONE_RECEIPT_NAME = ".agy-cmd-standalone-files.json";
export const GITHUB_REPO_URL = "https://github.com/zou172866/Antigravity-agy-cmd";
export const GH_STAR_COMMAND = "gh api -X PUT /user/starred/zou172866/Antigravity-agy-cmd";

const SETTINGS_VERSION = 3;
const MIN_RETRY_MAX = 1;
const MAX_RETRY_MAX = 50;
const DEFAULT_RETRY_MAX = 3;
const MAX_DELIVERY_CMD_LEN = 240;
const STALE_MARKER_MS = 10 * 60_000;
const LOCK_STALE_MS = 2000;
const UPDATE_LOCK_WAIT_MS = 10_000;
const GH_TIMEOUT_MS = 1500;
const BUNDLE_MANIFEST_REL = "sidecars/panel/bundle-manifest.json";

export const BUNDLE_ROOT_FILES = Object.freeze([
  "plugin.json", "hooks.json", "package.json", "README.md", "README.zh-CN.md",
  "install.ps1", "install.sh", "LICENSE", "SECURITY.md"
]);
export const BUNDLE_DIRS = Object.freeze(["assets", "rules", "hooks", "sidecars", "skills", "test"]);
export const REPLACE_TAIL_FILES = Object.freeze([
  "hooks/bootstrap.mjs",
  "skills/agy-cmd/scripts/setup-auto-router.mjs",
  "skills/agy-cmd/scripts/setup_auto_router.py",
  "sidecars/panel/server.mjs",
  "plugin.json"
]);
export const DEFAULT_STANDALONE_SKILL_FILES = Object.freeze([
  "SKILL.md",
  "references/cli-config.md",
  "references/desktop-commands-matrix.md",
  "references/multi-agent-playbooks.md",
  "references/swarm-playbook.md",
  "references/workflow-playbook.md",
  "references/goal-teamwork-playbook.md",
  "scripts/setup-auto-router.mjs",
  "scripts/setup_auto_router.py"
]);

export const RULE_FRONTMATTER = `---
trigger: always_on
description: "Auto-route Antigravity native tools and tier-safe lifecycle guards."
---

`;

export const RULE_BODY = `# Antigravity 自动路由 (agy-cmd)

仅桌面 App/IDE，工作区 \`AGENTS.md\` 优先。子智能体、Swarm 成员、Workflow Worker 跳过，按任务书/板面。

- 先清歧义，纯只读免写审批。首行至多 1 徽标，勿复推已用命令，禁推 CLI \`/undo\` \`/branch\` \`/effort\`。
- 边界未定 → \`[agy-cmd → /grill-me 追问]\`，\`ask_question\` 合问独立题。写前按文件计（含 \`apply_edits\`），低风险 1～2 文件直改，≥3 文件/公共接口/高风险 → \`[agy-cmd → /plan 审批]\`，\`RequestFeedback: true\`，同步重型准入、分道标获批执行轨，获批直启。只读 Plan Mode 拒写则正文交方案等批，禁 \`exit_plan_mode\` 绕过。
- 默认顺序。重型先读 \`agy-cmd\`，套餐未知跑 \`--tier --json\`（会话缓存）。主动重型须 \`planTier=paid\`、Antigravity App 开放对应工具。免费、未知、IDE 或未读技能禁主动、禁亮重型徽标、禁私调 \`swarm\`。点名运行按权限执行一次，查用法非授权。\`/boost\`、\`/teamwork\` 仅付费。
- 准入后 ≥5 同质项 → \`[agy-cmd → /run-workflow]\`。独立 Lane → \`[agy-cmd → /swarm]\`，强依赖或紧耦合禁止强行并行。网页 → \`[agy-cmd → /browser]\`，App 图 → \`[agy-cmd → /generative_ui]\`。
- 卡壳依钩子派工，无钩子留主会话。待审/只读仅查，免费派工只读，主会话验改动供 \`Stop\` 按门禁核验。点名 \`/goal\` 且授权免逐轮询问时，\`/grill-me\`、\`/plan\`、产品决策、破坏性迁移、改外部合同记待确认清单，跳过，续做独立项。主路受阻、无独立项或只读 Plan Mode 停。
- 调参/模板/查指令读 \`agy-cmd\`。仅引导/调参/开面板附 \`[agy-cmd 自动路由](sidecar://agy-cmd/panel/)\`，纯查勿附。
`;

export const RULE_CONTENT = RULE_FRONTMATTER + RULE_BODY;
export const POST_INSTALL_REMINDER = `⚠️ 安装后重要提醒（默认运行在「免费版安全模式」防报错）：
   请在右侧边栏打开【agy-cmd 自动路由】面板（或点击聊天胶囊 sidecar://agy-cmd/panel/）手动确认两项设置：
   1. 自动重试次数：手动切换「不用重试 (0) / 指定次数 (当前默认 3 次) / 一直重试 (∞)」；
   2. Boost 自动接入：当前默认为「免费版（关闭 /boost 提示以防非会员报错）」，如为 Pro/Ultra 会员请手动开启 Boost 自动接入。`;

const SELF_FILE = fileURLToPath(import.meta.url);
const SELF_SKILL_DIR = path.resolve(path.dirname(SELF_FILE), "..");
const SELF_SOURCE_ROOT = path.resolve(path.dirname(SELF_FILE), "../../..");
const WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));
const WIN = process.platform === "win32";

export class UpdateTransactionError extends Error {
  constructor(reason, message) { super(message); this.reason = reason; }
}
class CliError extends Error {
  constructor(message, exitCode) { super(message); this.exitCode = exitCode; }
}

export const normalizeLf = (t) => String(t || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
const sleepMs = (ms) => { if (ms > 0) try { Atomics.wait(WAIT_BUF, 0, 0, ms | 0); } catch {} };
const isPidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code !== "ESRCH"; }
};
const lstatOrNull = (p) => { try { return fs.lstatSync(p); } catch (e) { if (e?.code === "ENOENT") return null; throw e; } };
const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const isFileNoLink = (p) => { const s = lstatOrNull(p); return Boolean(s && s.isFile() && !s.isSymbolicLink()); };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const isDirNoLink = (p) => { const s = lstatOrNull(p); return Boolean(s && s.isDirectory() && !s.isSymbolicLink()); };
const existsAny = (p) => Boolean(lstatOrNull(p));
// Match the updater's canonical Windows paths, including 8.3 aliases.
const realResolve = (p) => { const r = path.resolve(p); try { return WIN ? fs.realpathSync.native(r) : fs.realpathSync(r); } catch { return r; } };
const realNorm = (p) => { const r = realResolve(p); return WIN ? r.toLowerCase() : r; };
const isSamePath = (a, b) => Boolean(a && b && realNorm(a) === realNorm(b));
const isAbsStrict = (v) => typeof v === "string" && v.trim() !== "" && (WIN ? path.win32.isAbsolute(v.trim()) && path.win32.parse(v.trim()).root.length > 1 : path.posix.isAbsolute(v.trim()));
const expandHome = (v) => { const s = String(v || "").trim(); return s === "~" ? os.homedir() : /^~[\\/]/.test(s) ? path.join(os.homedir(), s.slice(2)) : s; };
const readJsonOrNull = (p) => { try { return JSON.parse(fs.readFileSync(p, "utf8").replace(/^\uFEFF/, "")); } catch { return null; } };
const sha256File = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");

function retryWin(fn, maxAttempts = 6, baseMs = 10) {
  const limit = WIN ? maxAttempts : 1;
  for (let i = 0; i < limit; i++) {
    try { return fn(); } catch (e) {
      if (i + 1 >= limit || !["EPERM", "EBUSY", "EACCES"].includes(e?.code)) throw e;
      sleepMs(baseMs * (i + 1));
    }
  }
}

function writeAtomic(fp, data) {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  const tmp = `${fp}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, Buffer.isBuffer(data) ? data : normalizeLf(data), Buffer.isBuffer(data) ? undefined : "utf8");
    retryWin(() => fs.renameSync(tmp, fp), 8, 10);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}
const saveJsonAtomic = (fp, obj) => writeAtomic(fp, JSON.stringify(obj, null, 2) + "\n");
const unlinkRetry = (fp) => retryWin(() => { try { fs.unlinkSync(fp); } catch (e) { if (e?.code !== "ENOENT") throw e; } }, 6, 12);

function movePath(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  retryWin(() => {
    try { fs.renameSync(src, dst); } catch (e) {
      if (e?.code !== "EXDEV") throw e;
      const st = fs.lstatSync(src);
      if (st.isSymbolicLink()) { fs.symlinkSync(fs.readlinkSync(src), dst); } else {
        fs.copyFileSync(src, dst);
        try { fs.chmodSync(dst, st.mode); } catch {}
      }
      fs.unlinkSync(src);
    }
  }, 6, 10);
}

// ---------------------------------------------------------------------------
// Pre-import exclusive lock & schema v2 crash-recovery rollback (zero local deps)
// ---------------------------------------------------------------------------

export const getUpdateLockPath = (dir) => path.join(path.dirname(dir), `.${path.basename(dir)}-update.lock`);

const LOCK_MAX_AGE_MS = 10 * 60_000;
const RECLAIM_GUARD_STALE_MS = 5000;
const activeCliLockTokens = new Set();

function isCliLockLiveOwner(info, aliveFn) {
  if (!info || typeof info !== "object" || !Number.isInteger(info.pid) || info.pid <= 0) return false;
  if (info.pid === process.pid) return true;
  return Boolean(aliveFn(info.pid));
}

function readLockInfoResultSync(p) {
  let raw;
  try { raw = fs.readFileSync(p, "utf8"); } catch (e) {
    if (e?.code === "ENOENT") return { status: "missing", info: null };
    return { status: "unreadable", info: null };
  }
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return { status: "ok", info: parsed };
  } catch {}
  return { status: "corrupt", info: null };
}

function checkLockStale(lockPath, staleMs, graceMs, aliveFn) {
  let st; try { st = fs.statSync(lockPath); } catch { return { stale: false, token: null }; }
  const age = Date.now() - st.mtimeMs;
  const res = readLockInfoResultSync(lockPath);
  if (res.status === "missing" || res.status === "unreadable") return { stale: false, token: null };
  const info = res.info;
  if (info && typeof info === "object" && Number.isInteger(info.pid) && info.pid > 0) {
    const token = typeof info.token === "string" ? info.token : null;
    if (isCliLockLiveOwner(info, aliveFn)) return { stale: false, token };
    return { stale: age >= graceMs, token };
  }
  return { stale: age > staleMs, token: null };
}

function tryReclaimCliLock(lockPath, expectedToken, staleMs, graceMs, aliveFn) {
  const guardPath = `${lockPath}.reclaim.lock`;
  const guardToken = crypto.randomBytes(8).toString("hex");
  try {
    const gfd = fs.openSync(guardPath, "wx");
    try { fs.writeFileSync(gfd, JSON.stringify({ pid: process.pid, token: guardToken, ts: Date.now() }) + "\n", "utf8"); }
    finally { try { fs.closeSync(gfd); } catch {} }
  } catch (e) {
    if (e?.code === "EEXIST") {
      try {
        const gst = fs.statSync(guardPath);
        const gRes = readLockInfoResultSync(guardPath);
        if (gRes.status === "ok" || gRes.status === "corrupt") {
          const gInfo = gRes.info;
          const hasValidPid = Boolean(gInfo && Number.isInteger(gInfo.pid) && gInfo.pid > 0);
          const gDead = hasValidPid && gInfo.pid !== process.pid && !aliveFn(gInfo.pid);
          if (gDead || (!hasValidPid && Date.now() - gst.mtimeMs > RECLAIM_GUARD_STALE_MS)) fs.unlinkSync(guardPath);
        }
      } catch {}
    }
    return false;
  }
  try {
    const c2 = checkLockStale(lockPath, staleMs, graceMs, aliveFn);
    if (!c2.stale || (expectedToken !== null && c2.token !== expectedToken)) return false;
    const tmp = `${lockPath}.reclaim.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    try { fs.renameSync(lockPath, tmp); } catch { return false; }
    const movedRes = readLockInfoResultSync(tmp);
    const moved = movedRes.info;
    const shouldRestore =
      movedRes.status === "unreadable" ||
      Boolean(moved && (expectedToken === null || moved.token !== expectedToken) && isCliLockLiveOwner(moved, aliveFn));
    if (shouldRestore) {
      try {
        fs.linkSync(tmp, lockPath);
        try { fs.unlinkSync(tmp); } catch {}
      } catch (le) {
        if (le?.code !== "EEXIST" && !fs.existsSync(lockPath)) {
          try { fs.renameSync(tmp, lockPath); } catch {}
        }
      }
      return false;
    }
    try { fs.unlinkSync(tmp); } catch {}
    return true;
  } finally {
    const gCur = readLockInfoResultSync(guardPath);
    if (gCur.status === "ok" && gCur.info?.token === guardToken) try { fs.unlinkSync(guardPath); } catch {}
  }
}

function withExclusiveLock(lockPath, fn, { op = "lock", maxWaitMs = 1000, staleMs = LOCK_STALE_MS, graceMs = 100, stepMs = 8, aliveFn = isPidAlive, onTimeout } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const token = crypto.randomBytes(8).toString("hex");
  const deadline = process.hrtime.bigint() + BigInt(Math.max(0, maxWaitMs | 0)) * 1_000_000n;
  let acquired = false;
  while (true) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, ts: Date.now(), op }) + "\n", "utf8"); }
      catch (e) { try { fs.closeSync(fd); } catch {} try { fs.unlinkSync(lockPath); } catch {} throw e; }
      try { fs.closeSync(fd); } catch {}
      acquired = true;
      activeCliLockTokens.add(token);
      break;
    } catch (e) {
      if (e?.code !== "EEXIST" && !(WIN && ["EPERM", "EACCES", "EBUSY"].includes(e?.code))) throw e;
      if (e?.code === "EEXIST") {
        const c1 = checkLockStale(lockPath, staleMs, graceMs, aliveFn);
        if (c1.stale && tryReclaimCliLock(lockPath, c1.token, staleMs, graceMs, aliveFn)) {
          continue;
        }
      }
      if (process.hrtime.bigint() >= deadline) throw onTimeout ? onTimeout() : new UpdateTransactionError("busy", "检测到另一进程正在恢复或更新 agy-cmd 插件，请稍后再试。");
      sleepMs(stepMs);
    }
  }
  const release = () => {
    activeCliLockTokens.delete(token);
    if (!acquired) return;
    const cur = readJsonOrNull(lockPath);
    if (cur && cur.token === token) try { fs.unlinkSync(lockPath); } catch {}
  };
  try {
    const r = fn();
    if (r && typeof r.then === "function") return Promise.resolve(r).finally(release);
    release();
    return r;
  } catch (e) { release(); throw e; }
}

function withUpdateLock(dir, fn, { op = "recover", maxWaitMs = null, aliveFn = isPidAlive } = {}) {
  const envWait = Number(process.env.AGY_CMD_UPDATE_LOCK_WAIT_MS);
  const wait = maxWaitMs !== null ? maxWaitMs : (Number.isFinite(envWait) && envWait >= 0 ? envWait : UPDATE_LOCK_WAIT_MS);
  return withExclusiveLock(getUpdateLockPath(dir), fn, { op, maxWaitMs: wait, graceMs: 200, stepMs: 15, aliveFn });
}

const isSafeWorkDir = (n) => typeof n === "string" && n.startsWith(UPDATE_WORK_PREFIX) && n.length > UPDATE_WORK_PREFIX.length && n.length <= 96 && /^[A-Za-z0-9._-]+$/.test(n) && !n.includes("..");
const isSafeRel = (r) => typeof r === "string" && Boolean(r) && !r.startsWith("/") && !r.includes("\\") && !r.includes("\0") && r.split("/").every((p) => p && p !== "." && p !== "..");
const isPreservedLocal = (r) => r === UPDATE_MARKER_NAME || r === ".gitignore" || /^rules\/[^/]+\.local\.md$/i.test(r);

function assertNoMidSymlink(root, rel) {
  let cur = root;
  for (const part of rel.split("/").slice(0, -1)) {
    cur = path.join(cur, part);
    const st = lstatOrNull(cur);
    if (!st) break;
    if (st.isSymbolicLink() || !st.isDirectory()) throw new UpdateTransactionError("pathConflict", `目录路径存在符号链接或非目录冲突：${rel}`);
  }
}

function removeEmptyDirs(dir, root) {
  if (!isDirNoLink(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory() && !e.isSymbolicLink()) removeEmptyDirs(path.join(dir, e.name), root);
  }
  if (!isSamePath(dir, root)) try { if (!fs.readdirSync(dir).length) fs.rmdirSync(dir); } catch {}
}

export function evaluateUpdateMarkerState(raw, mtimeMs, { nowMs = Date.now(), staleMs = STALE_MARKER_MS, isPidAliveFn = isPidAlive } = {}) {
  let p = null;
  try { const x = JSON.parse(String(raw || "").replace(/^\uFEFF/, "")); if (x && typeof x === "object" && !Array.isArray(x)) p = x; } catch {}
  if (p) {
    if (p.phase === "recovery") return "recovery";
    if (p.phase === "committed") return "committed_stale";
    if (Number.isInteger(p.pid)) {
      const alive = p.pid === process.pid || isPidAliveFn(p.pid);
      const expired = Number.isFinite(p.startedAt) && nowMs - p.startedAt > staleMs;
      if (alive && !expired) return "active";
      return p.phase === "replacing" ? "interrupted" : "stale";
    }
  }
  return nowMs - mtimeMs > staleMs ? "stale" : "active";
}

const writeMarker = (mp, rec, excl = false) => {
  const s = JSON.stringify(rec) + "\n";
  if (!excl) return writeAtomic(mp, s);
  const fd = fs.openSync(mp, "wx");
  try { fs.writeFileSync(fd, s, "utf8"); } finally { try { fs.closeSync(fd); } catch {} }
};
const markerMatchesToken = (mp, tok) => {
  if (!isFileNoLink(mp)) return false;
  const cur = readJsonOrNull(mp);
  return !tok || (cur && cur.token === tok);
};
export const readPluginVersionSync = (root) => {
  const m = path.join(root, "plugin.json");
  if (!isFileNoLink(m)) return "";
  const o = readJsonOrNull(m);
  return typeof o?.version === "string" ? o.version.trim().replace(/^v/, "") : "";
};

function rollbackFromJournal(root, workDir, j, moveFn = movePath) {
  if (!Array.isArray(j?.orderedInstall) || !Array.isArray(j?.obsoleteFiles)) throw new UpdateTransactionError("recovery", "恢复清单格式无效。");
  if (!j.orderedInstall.every(isSafeRel) || !j.obsoleteFiles.every(isSafeRel)) throw new UpdateTransactionError("recovery", "恢复清单包含非法路径。");
  const stageDir = path.join(workDir, "next"), prevDir = path.join(workDir, "backup", "prev"), obsDir = path.join(workDir, "backup", "obsolete");
  const tailSet = new Set(REPLACE_TAIL_FILES);
  const preTail = new Set((Array.isArray(j.preexistingPaths) ? j.preexistingPaths : []).filter((r) => tailSet.has(r)));

  for (let i = j.obsoleteFiles.length - 1; i >= 0; i--) {
    const r = j.obsoleteFiles[i], s = path.join(obsDir, r), l = path.join(root, r);
    if (existsAny(s) && !existsAny(l)) { assertNoMidSymlink(root, r); moveFn(s, l); }
  }
  for (let i = j.orderedInstall.length - 1; i >= 0; i--) {
    const r = j.orderedInstall[i], stF = path.join(stageDir, r), prF = path.join(prevDir, r), liF = path.join(root, r);
    const hasSt = existsAny(stF), hasPr = existsAny(prF), hasLi = existsAny(liF);
    if (preTail.has(r) && !hasPr) {
      if (!hasLi) {
        if (!hasSt) throw new UpdateTransactionError("recovery", `恢复入口缺少原文件和备份：${r}`);
        assertNoMidSymlink(root, r); moveFn(stF, liF);
      }
      continue;
    }
    if (tailSet.has(r) && !hasSt && hasPr) {
      assertNoMidSymlink(root, r);
      fs.mkdirSync(path.dirname(liF), { recursive: true });
      const tmp = path.join(path.dirname(liF), `.${path.basename(liF)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.restore.tmp`);
      try { fs.copyFileSync(prF, tmp); moveFn(tmp, liF); } catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
      continue;
    }
    if (!hasSt && hasLi) moveFn(liF, stF);
    if (hasPr && !existsAny(liF)) { assertNoMidSymlink(root, r); moveFn(prF, liF); }
  }
  removeEmptyDirs(root, root);
  if (!j.freshInstall && typeof j.previousVersion === "string" && j.previousVersion) {
    if (readPluginVersionSync(root) !== j.previousVersion.replace(/^v/, "")) throw new UpdateTransactionError("recovery", "回滚后 plugin.json 版本核验失败。");
  }
}

function recoverUnlocked(dir, { reclaimStale = true, isPidAliveFn = isPidAlive, nowMs = Date.now(), moveFn = movePath } = {}) {
  const mp = path.join(dir, UPDATE_MARKER_NAME);
  const st = lstatOrNull(mp);
  if (!st) return { status: "clean" };
  if (st.isSymbolicLink() || !st.isFile()) throw new UpdateTransactionError("pathConflict", `更新标记不是普通文件：${mp}`);
  const raw = fs.readFileSync(mp, "utf8");
  const parsed = readJsonOrNull(mp);
  const state = evaluateUpdateMarkerState(raw, st.mtimeMs, { nowMs, isPidAliveFn });
  if (state === "active") throw new UpdateTransactionError("busy", "检测到另一进程正在更新/同步 agy-cmd 插件，请稍后再试。");

  const candWork = parsed && isSafeWorkDir(parsed.workDirName) ? path.join(path.dirname(dir), parsed.workDirName) : null;
  const workDir = candWork && isDirNoLink(candWork) ? candWork : null;
  if (state === "stale" || state === "committed_stale") {
    if (!reclaimStale) return { status: state };
    if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
    unlinkRetry(mp);
    return { status: state === "committed_stale" ? "cleaned_committed" : "cleaned_stale" };
  }
  const jPath = workDir ? path.join(workDir, UPDATE_JOURNAL_NAME) : null;
  const jObj = jPath && isFileNoLink(jPath) ? readJsonOrNull(jPath) : null;
  const journal = jObj && Array.isArray(jObj.orderedInstall) && Array.isArray(jObj.obsoleteFiles) && (!parsed?.token || jObj.token === parsed.token) ? jObj : null;
  const tok = String(parsed?.token || "");
  if (!workDir || !journal) {
    if (state === "interrupted" && markerMatchesToken(mp, tok)) {
      try { writeMarker(mp, { ...(parsed || {}), schemaVersion: 2, pid: process.pid, startedAt: Math.floor(nowMs), phase: "recovery" }); } catch {}
    }
    throw new UpdateTransactionError("recovery", `检测到中断的安装事务且缺少完整备份清单，已保持待恢复状态：${mp}`);
  }
  try {
    rollbackFromJournal(dir, workDir, journal, moveFn);
    unlinkRetry(mp);
    fs.rmSync(workDir, { recursive: true, force: true });
    return { status: "recovered", restoredVersion: journal.previousVersion || "" };
  } catch (e) {
    if (markerMatchesToken(mp, tok)) {
      try { writeMarker(mp, { ...(parsed || {}), schemaVersion: 2, pid: process.pid, startedAt: Math.floor(nowMs), phase: "recovery", workDirName: path.basename(workDir), journalFile: UPDATE_JOURNAL_NAME }); } catch {}
    }
    throw new UpdateTransactionError("recovery", `中断安装恢复失败，已保留备份目录：${e?.message || e}`);
  }
}

export function recoverInterruptedUpdate(dir, opts = {}) {
  return opts.lockHeld ? recoverUnlocked(dir, opts) : withUpdateLock(dir, () => recoverUnlocked(dir, opts), { op: "recover", aliveFn: opts.isPidAliveFn || isPidAlive });
}

export function checkUpdateMarkerIssues(dir, { isPidAliveFn = isPidAlive } = {}) {
  const mp = path.join(dir, UPDATE_MARKER_NAME);
  const st = lstatOrNull(mp);
  if (!st) return [];
  if (st.isSymbolicLink() || !st.isFile()) return [`更新标记文件异常：${mp}`];
  try {
    const s = evaluateUpdateMarkerState(fs.readFileSync(mp, "utf8"), st.mtimeMs, { isPidAliveFn });
    if (s === "active") return [`插件正在更新中，暂不建议修改或重载：${mp}`];
    if (s === "interrupted" || s === "recovery") return [`检测到未完成或待恢复的插件更新标记（可运行 --install 自动恢复）：${mp}`];
    return [];
  } catch (e) { return [`无法读取更新标记文件：${mp}（${e?.message || e}）`]; }
}

// ---------------------------------------------------------------------------
// Dynamic single-source JS module loader + compact standalone fallback
// ---------------------------------------------------------------------------

let _libsCache = null;
async function loadPluginLibs(roots) {
  if (_libsCache) return _libsCache;
  for (const r of roots) {
    if (!r) continue;
    const cFp = path.join(r, "hooks", "lib", "common.mjs");
    const sFp = path.join(r, "hooks", "lib", "settings.mjs");
    const iFp = path.join(r, "hooks", "lib", "command-intent.mjs");
    const uFp = path.join(r, "sidecars", "panel", "version-update.mjs");
    if (!isFile(cFp) || !isFile(sFp) || !isFile(iFp)) continue;
    try {
      const [commonMod, settingsMod, intentMod, updateMod] = await Promise.all([
        import(pathToFileURL(cFp).href),
        import(pathToFileURL(sFp).href),
        import(pathToFileURL(iFp).href),
        isFile(uFp) ? import(pathToFileURL(uFp).href).catch(() => null) : Promise.resolve(null)
      ]);
      _libsCache = { root: r, commonMod, settingsMod, intentMod, updateMod };
      return _libsCache;
    } catch {}
  }
  return null;
}

export function resolveConfigDir(customRoot = null, env = process.env, libs = null) {
  let out;
  if (customRoot) out = path.resolve(expandHome(customRoot));
  else if (libs?.commonMod?.resolveConfigDir) out = libs.commonMod.resolveConfigDir(env);
  else {
    const e = env || process.env;
    const pick = [e.ANTIGRAVITY_CONFIG_DIR, e.GEMINI_CONFIG_DIR].find(isAbsStrict);
    if (pick) out = path.resolve(pick.trim());
    else if (isAbsStrict(e.ANTIGRAVITY_GEMINI_DIR)) out = path.join(path.resolve(e.ANTIGRAVITY_GEMINI_DIR.trim()), "config");
    else if (isAbsStrict(e.GEMINI_HOME)) {
      const gh = path.resolve(e.GEMINI_HOME.trim());
      out = path.basename(gh).toLowerCase() === ".gemini" ? path.join(gh, "config") : (isDir(path.join(gh, "config")) && !fs.existsSync(path.join(gh, ".gemini", "config")) ? path.join(gh, "config") : path.join(gh, ".gemini", "config"));
    } else {
      const h = (WIN ? [e.USERPROFILE, e.HOME] : [e.HOME, e.USERPROFILE]).find(isAbsStrict) || os.homedir() || os.tmpdir();
      out = path.join(path.resolve(h.trim()), ".gemini", "config");
    }
  }
  if (fs.existsSync(out) && !isDir(out)) throw new CliError(`ERROR：目标根路径已存在且不是目录：${out}`, 1);
  return out;
}

export function resolveStateDir(customState = null, env = process.env, libs = null) {
  if (customState) return path.resolve(expandHome(customState));
  if (libs?.commonMod?.resolveStateDir) return libs.commonMod.resolveStateDir(env);
  const e = env || process.env;
  if (typeof e.AGY_CMD_STATE_DIR === "string" && e.AGY_CMD_STATE_DIR.trim()) return path.resolve(expandHome(e.AGY_CMD_STATE_DIR));
  if (typeof e.PLUGIN_DATA === "string" && e.PLUGIN_DATA.trim()) {
    const r = path.resolve(expandHome(e.PLUGIN_DATA));
    return path.basename(path.dirname(r)).toLowerCase() === "plugin_data" && path.basename(r).toLowerCase() !== PLUGIN_NAME ? path.join(path.dirname(r), PLUGIN_NAME) : r;
  }
  if (isAbsStrict(e.ANTIGRAVITY_GEMINI_DIR)) return path.join(path.resolve(e.ANTIGRAVITY_GEMINI_DIR.trim()), "antigravity", "plugin_data", PLUGIN_NAME);
  if (isAbsStrict(e.GEMINI_HOME)) {
    const gh = path.resolve(e.GEMINI_HOME.trim());
    return path.join(path.basename(gh).toLowerCase() === ".gemini" ? gh : path.join(gh, ".gemini"), "antigravity", "plugin_data", PLUGIN_NAME);
  }
  return path.join(os.homedir() || os.tmpdir(), ".gemini", "antigravity", "plugin_data", PLUGIN_NAME);
}

function fallbackDefaults() {
  return {
    version: SETTINGS_VERSION, planTier: "free", boostEnabled: false, boostAfterPlanApproval: false,
    requireExplicitSubagents: false,
    prePlanReviewEnabled: false, freePlanReviewEnabled: false, lightExecutorMode: "off", lightExecutorModel: "flash",
    autoRetryMode: "count", autoRetryMax: DEFAULT_RETRY_MAX, autoRetryScope: "smart",
    deliveryTestGateEnabled: false, deliveryTestCommand: "", integrityGuardEnabled: true, strictDeliveryMode: false,
    reproBeforeFixEnabled: false, antiBloatGuardEnabled: false, plainExplainReminderEnabled: false,
    confirmRequirementsEnabled: false, externalReviewEnabled: false, externalReviewer: "auto", externalReviewEffort: "max",
    freeFallbackEnabled: true, planFallbackEnabled: true,
    autoUpdateCheck: true, autoUpdateInstall: false, updateSource: "auto",
    autoUpdateState: { lastAutoUpdatedVersion: "", lastAutoUpdatedFrom: "", lastAutoUpdatedAt: "", lastAutoUpdatedUrl: "", lastAutoUpdatedAssetName: "", lastAutoUpdatedSha256: "", failedVersion: "", failedReason: "", failedAt: "" },
    configuredByUser: false, onboardingShown: false,
    stats: { totalAutoRetries: 0, lastAutoRetryAt: "", lastAutoRetryConvId: "" },
    starPrompt: { state: "pending", triggeredAt: null, resolvedAt: null, milestoneAutoRetries: 0 }, updatedAt: ""
  };
}

const VALID_RETRY_MODES = new Set(["off", "count", "infinite"]);
const VALID_RETRY_SCOPES = new Set(["smart", "all_failures", "goal_only"]);
const VALID_LIGHT_MODES = new Set(["off", "plan_approved", "auto"]);
const VALID_LIGHT_MODELS = new Set(["flash", "flash_lite", "same_low"]);
const VALID_UPDATE_SOURCES = new Set(["auto", "official", "cn"]);
const VALID_EXTERNAL_REVIEWERS = new Set(["auto", "codex", "claude", "orca"]);
const VALID_EXTERNAL_REVIEW_EFFORTS = new Set(["max", "default", "codex_63_ultra"]);
const VALID_STAR_STATES = new Set(["pending", "clicked", "dismissed", "copied_cli"]);
const CD_SEG_RE = /^(?:cd(?:\s+\/d)?|pushd|(?:Set-Location|Push-Location)(?:\s+-(?:Literal)?Path)?)\s+(.+)$/i;

function collapseUnquotedWs(raw) {
  if (typeof raw !== "string" || !raw) return "";
  let out = "", quote = "", pend = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      out += ch;
      if (ch === quote && (quote === "'" || !(i > 0 && raw[i - 1] === "\\" && ((raw.slice(0, i).match(/\\+$/)?.[0].length || 0) % 2 === 1)))) quote = "";
      continue;
    }
    if (ch === " " || ch === "\t") { if (out.length) pend = true; continue; }
    if (pend) { out += " "; pend = false; }
    if (ch === '"' || ch === "'") quote = ch;
    out += ch;
  }
  return out;
}

function fallbackInspectCustomCmd(raw) {
  if (typeof raw !== "string") return { ok: false, normalized: "", error: "deliveryTestCommand must be a string" };
  if (/[\x00-\x08\x0a-\x1f\x7f]/.test(raw)) return { ok: false, normalized: "", error: "deliveryTestCommand must be a single-line command without control characters" };
  const normalized = collapseUnquotedWs(raw);
  if (!normalized) return { ok: true, normalized: "" };
  if (normalized.length > MAX_DELIVERY_CMD_LEN) return { ok: false, normalized, error: `deliveryTestCommand must be at most ${MAX_DELIVERY_CMD_LEN} characters` };
  const parts = [];
  let cur = "", quote = "", lastSep = "";
  const isEsc = (s, idx) => { let n = 0; for (let j = idx - 1; j >= 0 && s[j] === "\\"; j--) n++; return (n & 1) === 1; };
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (quote) {
      cur += ch;
      if (quote === '"' && (ch === "`" || (ch === "$" && normalized[i + 1] === "(")) && !isEsc(normalized, i)) {
        return { ok: false, normalized, error: "自定义验证命令不支持命令替换语法（反引号或 $()）" };
      }
      if (ch === quote && (quote === "'" || !isEsc(normalized, i))) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === "`" || (ch === "$" && normalized[i + 1] === "(")) return { ok: false, normalized, error: "自定义验证命令不支持命令替换语法（反引号或 $()）" };
    if (ch === "|") return { ok: false, normalized, error: "自定义验证命令不支持管道（|）或逻辑或（||）" };
    if (ch === ";") {
      const seg = cur.trim();
      if (!seg) return { ok: false, normalized, error: "自定义验证命令包含空的分号命令段" };
      if (!CD_SEG_RE.test(seg)) return { ok: false, normalized, error: "自定义验证命令仅允许在 cd/pushd/Set-Location/Push-Location 后使用分号（;），其余多段请使用 && 连接" };
      parts.push(seg); cur = ""; lastSep = ";";
      if (parts.length > 32) return { ok: false, normalized, error: "自定义验证命令分段过多（最多支持 8 个执行段）" };
      continue;
    }
    if (ch === "&") {
      if (normalized[i + 1] === "&") {
        const seg = cur.trim();
        if (!seg) return { ok: false, normalized, error: "自定义验证命令包含空的 && 命令段" };
        parts.push(seg); cur = ""; lastSep = "&&"; i++;
        if (parts.length > 32) return { ok: false, normalized, error: "自定义验证命令分段过多（最多支持 8 个执行段）" };
        continue;
      }
      if (normalized[i - 1] === ">" || normalized[i + 1] === ">") { cur += ch; continue; }
      return { ok: false, normalized, error: "自定义验证命令不支持后台操作符（&）" };
    }
    cur += ch;
  }
  if (quote) return { ok: false, normalized, error: "自定义验证命令存在未闭合的引号" };
  const tail = cur.trim();
  if (!tail) { if (lastSep) return { ok: false, normalized, error: `自定义验证命令末尾存在悬空的 ${lastSep}` }; }
  else parts.push(tail);
  let execCount = 0;
  for (const part of parts) {
    const cd = CD_SEG_RE.exec(part.trim());
    if (cd) {
      const target = cd[1].trim();
      if (!target || target === "-" || /[$%`*?<>|;]/.test(target)) return { ok: false, normalized, error: "自定义验证命令包含不支持的目录切换目标（不支持 -、环境变量或通配符）" };
      continue;
    }
    const cleaned = part.replace(/\s*(?:2>&1|1>&2|>&2|2>\s*(?:\/dev\/null|NUL|\$null))\s*$/i, "").trim();
    if (!cleaned) return { ok: false, normalized, error: "自定义验证命令包含无效或空的执行段" };
    if (++execCount > 8) return { ok: false, normalized, error: "自定义验证命令分段过多（最多支持 8 个执行段）" };
  }
  if (!execCount) return { ok: false, normalized, error: "自定义验证命令必须包含至少一条可执行检查命令" };
  return { ok: true, normalized, error: "" };
}

function fallbackReadSettings(stateDir, { strict = false } = {}) {
  const fp = path.join(stateDir, "settings.json");
  if (!fs.existsSync(fp)) return fallbackDefaults();
  const raw = readJsonOrNull(fp);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    if (strict) { const e = new Error("设置文件损坏或无法读取"); e.code = "SETTINGS_CORRUPT"; throw e; }
    return fallbackDefaults();
  }
  const def = fallbackDefaults();
  const rawWithVer = Object.hasOwn(raw, "version") ? raw : { ...raw, version: 0 };
  const tier = rawWithVer.planTier === "paid" ? "paid" : "free";
  const hasVer = Object.hasOwn(rawWithVer, "version");
  const isCurVer = hasVer && typeof rawWithVer.version !== "boolean" && rawWithVer.version !== null && rawWithVer.version !== "" && Number.isFinite(Number(rawWithVer.version)) && Number(rawWithVer.version) >= SETTINGS_VERSION;
  const isLegacyPlanBoost = hasVer && !isCurVer;
  const rawStats = raw.stats && typeof raw.stats === "object" && !Array.isArray(raw.stats) ? raw.stats : {};
  const totalRetries = Number.isFinite(Number(rawStats.totalAutoRetries)) && Number(rawStats.totalAutoRetries) >= 0 ? Math.floor(Number(rawStats.totalAutoRetries)) : 0;
  const rawStar = raw.starPrompt && typeof raw.starPrompt === "object" && !Array.isArray(raw.starPrompt) ? raw.starPrompt : {};
  const normIso = (v) => (typeof v === "string" && v.trim() && v.trim().length <= 64 ? v.trim() : null);
  const rawMs = rawStar.milestoneAutoRetries;
  const starMs = (typeof rawMs === "number" || (typeof rawMs === "string" && rawMs.trim() !== "")) && Number.isFinite(Number(rawMs)) && Number(rawMs) >= 0 ? Math.floor(Number(rawMs)) : 0;
  const rawAus = raw.autoUpdateState && typeof raw.autoUpdateState === "object" && !Array.isArray(raw.autoUpdateState) ? raw.autoUpdateState : {};
  const aus = {};
  for (const k of Object.keys(def.autoUpdateState)) aus[k] = typeof rawAus[k] === "string" ? rawAus[k] : "";
  const retryMaxNum = Number(raw.autoRetryMax);
  const autoRetryMax = Number.isFinite(retryMaxNum) ? Math.min(MAX_RETRY_MAX, Math.max(MIN_RETRY_MAX, Math.floor(retryMaxNum))) : DEFAULT_RETRY_MAX;
  const isLegacyV1Goal = Number(raw.version) === 1 && raw.configuredByUser === false && raw.autoRetryScope === "goal_only";
  return {
    version: SETTINGS_VERSION,
    planTier: tier,
    boostEnabled: tier === "paid" && raw.boostEnabled === true,
    boostAfterPlanApproval: !isLegacyPlanBoost && typeof raw.boostAfterPlanApproval === "boolean" ? raw.boostAfterPlanApproval : false,
    requireExplicitSubagents: raw.requireExplicitSubagents === true,
    prePlanReviewEnabled: raw.prePlanReviewEnabled === true,
    freePlanReviewEnabled: raw.freePlanReviewEnabled === true,
    lightExecutorMode: VALID_LIGHT_MODES.has(raw.lightExecutorMode) ? raw.lightExecutorMode : def.lightExecutorMode,
    lightExecutorModel: VALID_LIGHT_MODELS.has(raw.lightExecutorModel) ? raw.lightExecutorModel : def.lightExecutorModel,
    autoRetryMode: VALID_RETRY_MODES.has(raw.autoRetryMode) ? raw.autoRetryMode : def.autoRetryMode,
    autoRetryMax,
    autoRetryScope: isLegacyV1Goal ? "smart" : (VALID_RETRY_SCOPES.has(raw.autoRetryScope) ? raw.autoRetryScope : def.autoRetryScope),
    deliveryTestGateEnabled: raw.deliveryTestGateEnabled === true,
    deliveryTestCommand: typeof raw.deliveryTestCommand === "string" ? collapseUnquotedWs(raw.deliveryTestCommand.replace(/[\x00-\x08\x0a-\x1f\x7f]+/g, " ")).slice(0, MAX_DELIVERY_CMD_LEN) : "",
    integrityGuardEnabled: typeof raw.integrityGuardEnabled === "boolean" ? raw.integrityGuardEnabled : def.integrityGuardEnabled,
    strictDeliveryMode: raw.strictDeliveryMode === true,
    reproBeforeFixEnabled: raw.reproBeforeFixEnabled === true,
    antiBloatGuardEnabled: raw.antiBloatGuardEnabled === true,
    plainExplainReminderEnabled: raw.plainExplainReminderEnabled === true,
    confirmRequirementsEnabled: raw.confirmRequirementsEnabled === true,
    externalReviewEnabled: raw.externalReviewEnabled === true,
    externalReviewer: VALID_EXTERNAL_REVIEWERS.has(raw.externalReviewer) ? raw.externalReviewer : def.externalReviewer,
    externalReviewEffort: VALID_EXTERNAL_REVIEW_EFFORTS.has(raw.externalReviewEffort) ? raw.externalReviewEffort : def.externalReviewEffort,
    freeFallbackEnabled: typeof raw.freeFallbackEnabled === "boolean" ? raw.freeFallbackEnabled : def.freeFallbackEnabled,
    planFallbackEnabled: typeof raw.planFallbackEnabled === "boolean" ? raw.planFallbackEnabled : def.planFallbackEnabled,
    autoUpdateCheck: typeof raw.autoUpdateCheck === "boolean" ? raw.autoUpdateCheck : def.autoUpdateCheck,
    autoUpdateInstall: raw.autoUpdateInstall === true,
    updateSource: VALID_UPDATE_SOURCES.has(raw.updateSource) ? raw.updateSource : def.updateSource,
    autoUpdateState: aus,
    configuredByUser: typeof raw.configuredByUser === "boolean" ? raw.configuredByUser : def.configuredByUser,
    onboardingShown: typeof raw.onboardingShown === "boolean" ? raw.onboardingShown : def.onboardingShown,
    stats: {
      totalAutoRetries: totalRetries,
      lastAutoRetryAt: typeof rawStats.lastAutoRetryAt === "string" ? rawStats.lastAutoRetryAt : "",
      lastAutoRetryConvId: typeof rawStats.lastAutoRetryConvId === "string" ? rawStats.lastAutoRetryConvId : ""
    },
    starPrompt: {
      state: VALID_STAR_STATES.has(rawStar.state) ? rawStar.state : "pending",
      triggeredAt: normIso(rawStar.triggeredAt),
      resolvedAt: normIso(rawStar.resolvedAt),
      milestoneAutoRetries: starMs
    },
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : ""
  };
}

function stableJson(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableJson(v[k])}`).join(",")}}`;
}
export const computeSettingsRevision = (s) => crypto.createHash("sha256").update(stableJson(s), "utf8").digest("hex").slice(0, 16);

export function formatSettingsSummary(s, libs = null) {
  const scope = s.autoRetryScope === "all_failures" ? "所有失败均触发" : s.autoRetryScope === "goal_only" ? "仅口令触发" : "智能无感触发";
  const retry = s.autoRetryMode === "off" ? "不用重试（已关闭）" : s.autoRetryMode === "infinite" ? `一直重试直至全绿（${scope}）` : `最多重试 ${s.autoRetryMax ?? DEFAULT_RETRY_MAX} 次（${scope}）`;
  const tier = s.planTier === "paid" ? (s.boostEnabled ? "Pro/Ultra 会员（已开启 /boost 自动接入）" : "Pro/Ultra 会员（已关闭 /boost 自动接入）") : "免费版默认";
  let gate = "关闭";
  const effectiveGate = s.deliveryTestGateEnabled === true || s.strictDeliveryMode === true;
  if (effectiveGate) {
    const srcTag = s.deliveryTestGateEnabled === true ? "开启" : "由严格交付模式启用";
    const cmd = libs?.settingsMod ? libs.settingsMod.sanitizeDeliveryTestCommand(s.deliveryTestCommand, { strict: false }) : String(s.deliveryTestCommand || "").trim();
    if (cmd) {
      const chk = libs?.intentMod ? libs.intentMod.inspectCustomCheckCommand(cmd, { maxLen: MAX_DELIVERY_CMD_LEN }) : fallbackInspectCustomCmd(cmd);
      gate = chk.ok ? `${srcTag}（自定义：${cmd}）` : `${srcTag}（自定义命令无效，需修正：${chk.error}）`;
    } else gate = `${srcTag}（自动探测）`;
  }
  const integrity = s.integrityGuardEnabled !== false ? "开启（0 额度）" : "关闭";
  const strict = s.strictDeliveryMode === true ? "开启（首次盲审 1 次，最多复审 2 次）" : "关闭";
  const lm = s.lightExecutorModel || "flash";
  const light = s.lightExecutorMode === "auto" ? `全自动一条龙·内置 self(${lm}, 1x)` : s.lightExecutorMode === "plan_approved" ? `获批后派工·内置 self(${lm}, 1x)` : "关闭";
  const src = s.updateSource === "official" ? "官方 GitHub" : s.updateSource === "cn" ? "国内镜像优先" : "自动（按语言）";
  const extRev = VALID_EXTERNAL_REVIEWERS.has(s.externalReviewer) ? s.externalReviewer : "auto";
  const extEffort =
    s.externalReviewEffort === "default"
      ? "跟随设置"
      : s.externalReviewEffort === "codex_63_ultra"
        ? "Codex 6.3 Ultra"
        : "最高思考";
  const extReviewSummary = !s.externalReviewEnabled
    ? "关闭"
    : s.requireExplicitSubagents
      ? `已暂停（受禁派工限制，${extRev}·${extEffort}）`
      : `开启（${extRev}·${extEffort}，新主会话）`;
  return `自动重试=${retry} | 交付门禁=${gate} | 防偷懒硬护栏=${integrity} | 严格交付模式=${strict} | 缺陷先复现=${s.reproBeforeFixEnabled ? "开启（新主会话）" : "关闭"} | 反过度设计=${s.antiBloatGuardEnabled ? "开启（新主会话）" : "关闭"} | 动工前复述=${s.confirmRequirementsEnabled ? "开启（新主会话）" : "关闭"} | 外部跨模型复核=${extReviewSummary} | 套餐档位=${tier} | 写前计划冷审=${s.prePlanReviewEnabled ? "开启（1x research）" : "关闭"} | 独立盲审=${s.freePlanReviewEnabled ? "开启（1x research）" : "关闭"} | 轻执行=${light} | 更新源=${src}`;
}

export function parseAutoRetryArg(raw) {
  const v = String(raw ?? "").trim().toLowerCase();
  if (["off", "0", "false", "none", "disable", "disabled", "关闭", "不重试", "不用重试"].includes(v)) return { mode: "off", count: null };
  if (["infinite", "inf", "forever", "unlimited", "-1", "无限", "一直", "一直重试"].includes(v)) return { mode: "infinite", count: null };
  if (!/^[+-]?\d+$/.test(v)) throw new CliError(`ERROR：无效的 --auto-retry 值 '${raw}'（可选：off / 0 / 1..${MAX_RETRY_MAX} / infinite）`, 1);
  const n = Number.parseInt(v, 10);
  if (n === 0) return { mode: "off", count: null };
  if (n < MIN_RETRY_MAX || n > MAX_RETRY_MAX) throw new CliError(`ERROR：重试次数需在 ${MIN_RETRY_MAX}..${MAX_RETRY_MAX} 之间（收到：${n}）`, 1);
  return { mode: "count", count: n };
}

const ON_OFF_TO_SETTING = [
  ["boost", "boostEnabled"], ["boostAfterPlanApproval", "boostAfterPlanApproval"],
  ["prePlanReview", "prePlanReviewEnabled"], ["freePlanReview", "freePlanReviewEnabled"],
  ["deliveryTestGate", "deliveryTestGateEnabled"], ["integrityGuard", "integrityGuardEnabled"],
  ["strictDelivery", "strictDeliveryMode"], ["reproBeforeFix", "reproBeforeFixEnabled"],
  ["antiBloatGuard", "antiBloatGuardEnabled"], ["confirmRequirements", "confirmRequirementsEnabled"],
  ["externalReview", "externalReviewEnabled"], ["freeFallback", "freeFallbackEnabled"],
  ["planFallback", "planFallbackEnabled"], ["autoUpdateCheck", "autoUpdateCheck"],
  ["autoUpdateInstall", "autoUpdateInstall"]
];

function applySettingsCli(stateDir, args, libs) {
  if (args.planTier === "free" && args.boost === "on") {
    throw new CliError("ERROR：免费版模式（--plan-tier free）下不能开启 --boost on，以防触发权限报错。", 1);
  }
  const patch = {};
  if (args.autoRetry !== null) {
    const r = parseAutoRetryArg(args.autoRetry);
    patch.autoRetryMode = r.mode;
    if (r.count !== null) patch.autoRetryMax = r.count;
  }
  if (args.retryScope !== null) patch.autoRetryScope = args.retryScope;
  if (args.planTier !== null) patch.planTier = args.planTier;
  for (const [argKey, field] of ON_OFF_TO_SETTING) if (args[argKey] !== null) patch[field] = args[argKey] === "on";
  if (args.lightExecutor !== null) patch.lightExecutorMode = args.lightExecutor;
  if (args.lightExecutorModel !== null) patch.lightExecutorModel = args.lightExecutorModel;
  if (args.externalReviewer !== null) patch.externalReviewer = args.externalReviewer;
  if (args.externalReviewEffort !== null) patch.externalReviewEffort = args.externalReviewEffort;
  if (args.updateSource !== null) patch.updateSource = args.updateSource;
  if (args.resetStats) patch.resetStats = true;
  if (args.deliveryTestCmd !== null) {
    if (libs?.settingsMod) {
      try { patch.deliveryTestCommand = libs.settingsMod.sanitizeDeliveryTestCommand(args.deliveryTestCmd, { strict: true }); }
      catch (e) { throw new CliError(`ERROR：${e?.message || e}`, 1); }
    } else {
      const chk = fallbackInspectCustomCmd(args.deliveryTestCmd);
      if (!chk.ok) throw new CliError(`ERROR：${chk.error || "无效的 --delivery-test-cmd"}`, 1);
      patch.deliveryTestCommand = chk.normalized;
    }
  }
  if (libs?.settingsMod) return libs.settingsMod.updateSettings(stateDir, patch);

  const envWait = Number(process.env.AGY_CMD_SETTINGS_LOCK_WAIT_MS);
  return withExclusiveLock(path.join(stateDir, ".settings.lock"), () => {
    const cur = fallbackReadSettings(stateDir, { strict: true });
    const next = { ...cur, ...patch, configuredByUser: true, onboardingShown: true, updatedAt: new Date().toISOString() };
    if (patch.planTier === "free") next.boostEnabled = false;
    else if (patch.planTier === "paid" && !("boostEnabled" in patch) && cur.planTier === "free") next.boostEnabled = true;
    if (patch.boostEnabled && next.planTier !== "paid") next.planTier = "paid";
    if (patch.autoUpdateInstall && !("autoUpdateCheck" in patch) && !next.autoUpdateCheck) next.autoUpdateCheck = true;
    if (patch.resetStats) next.stats = { totalAutoRetries: 0, lastAutoRetryAt: "", lastAutoRetryConvId: "" };
    delete next.resetStats;
    saveJsonAtomic(path.join(stateDir, "settings.json"), next);
    return next;
  }, {
    op: "settings",
    maxWaitMs: Number.isFinite(envWait) && envWait >= 0 ? envWait : 1000,
    onTimeout: () => { const e = new Error("Settings lock timeout"); e.code = "SETTINGS_LOCK_TIMEOUT"; return e; }
  });
}

function migrateLegacySettingsIfNeeded(stateDir, libs) {
  const fp = path.join(stateDir, "settings.json");
  if (!isFile(fp)) return false;
  try {
    const run = () => {
      if (!isFile(fp)) return false;
      const raw = readJsonOrNull(fp);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
      if (typeof raw.version === "number" && Number.isInteger(raw.version) && raw.version >= SETTINGS_VERSION) return false;
      const migrated = libs?.settingsMod ? libs.settingsMod.readSettings(stateDir, { strict: true }) : fallbackReadSettings(stateDir, { strict: true });
      if (libs?.settingsMod) libs.settingsMod.writeSettings(stateDir, migrated);
      else saveJsonAtomic(fp, migrated);
      return true;
    };
    return libs?.settingsMod ? libs.settingsMod.withSettingsLock(stateDir, run) : run();
  } catch { return false; }
}

// ---------------------------------------------------------------------------
// Star hint + config.json + plugin/standalone validators
// ---------------------------------------------------------------------------

export function isGhCliAuthenticated({ binName = "gh", args = ["auth", "status"], timeoutMs = GH_TIMEOUT_MS, env = process.env } = {}) {
  const effTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Math.min(GH_TIMEOUT_MS, Math.max(50, Math.floor(Number(timeoutMs)))) : GH_TIMEOUT_MS;
  const childEnv = { ...(env || process.env), GH_PROMPT_DISABLED: "1", NO_COLOR: "1" };
  let bin = binName;
  if (!binName.includes("/") && !binName.includes("\\")) {
    const pathKey = Object.keys(childEnv).find((k) => k.toUpperCase() === "PATH");
    const pathVal = pathKey ? String(childEnv[pathKey] || "") : "";
    const exts = WIN ? (childEnv.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];
    const hasExt = WIN && /\.[A-Za-z0-9]+$/.test(binName);
    bin = null;
    for (const dir of pathVal.split(path.delimiter).filter(Boolean)) {
      const hit = (hasExt ? [path.join(dir, binName)] : exts.map((x) => path.join(dir, binName + x))).find(isFile);
      if (hit) { bin = hit; break; }
    }
    if (!bin) return false;
  }
  try {
    const r = spawnSync(bin, args, { stdio: "ignore", timeout: effTimeout, env: childEnv, windowsHide: true });
    return !r.error && r.status === 0;
  } catch { return false; }
}

export function printStarFollowupHint({ mode = "install", ghAuthenticated = null, write = (l) => console.log(l) } = {}) {
  const authed = ghAuthenticated === null ? isGhCliAuthenticated() : Boolean(ghAuthenticated);
  if (mode === "check" || mode === "status" || mode === "doctor") {
    write(`[agy-cmd] 自检通过 · 追踪兼容性更新或点 Star：${GITHUB_REPO_URL}`);
    if (authed) write(`[agy-cmd] 检测到已登录 GitHub CLI（可手动点 Star）：${GH_STAR_COMMAND}`);
    return;
  }
  write("");
  write("[agy-cmd] Antigravity 更新频繁，去 GitHub 点 Star / Watch Releases 防升级失效：");
  write(`          ${GITHUB_REPO_URL}`);
  if (authed) { write("[agy-cmd] 检测到已登录 GitHub CLI，也可随时在终端手动执行点 Star："); write(`          ${GH_STAR_COMMAND}`); }
}

function setPluginEnabled(configDir, enabled) {
  const fp = path.join(configDir, "config.json");
  let data = {};
  if (isFile(fp)) {
    try { data = JSON.parse(fs.readFileSync(fp, "utf8").replace(/^\uFEFF/, "")); }
    catch (e) { throw new CliError(`ERROR：无法解析 ${fp}（为避免损坏配置已中止）：${e?.message || e}`, 1); }
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new CliError(`ERROR：${fp} 根节点不是 JSON 对象。`, 1);
  }
  if (!data.plugins || typeof data.plugins !== "object" || Array.isArray(data.plugins)) data.plugins = {};
  const entry = data.plugins[PLUGIN_NAME] && typeof data.plugins[PLUGIN_NAME] === "object" && !Array.isArray(data.plugins[PLUGIN_NAME]) ? data.plugins[PLUGIN_NAME] : {};
  entry.enabled = Boolean(enabled);
  data.plugins[PLUGIN_NAME] = entry;
  saveJsonAtomic(fp, data);
  return fp;
}

function getPluginEnabledState(configDir) {
  const fp = path.join(configDir, "config.json");
  if (!isFile(fp)) return { enabled: true, warning: null };
  try {
    const data = JSON.parse(fs.readFileSync(fp, "utf8").replace(/^\uFEFF/, ""));
    if (!data || typeof data !== "object" || Array.isArray(data)) return { enabled: true, warning: `config.json 根节点不是 JSON 对象（${fp}）` };
    const entry = data.plugins?.[PLUGIN_NAME];
    return { enabled: entry && typeof entry === "object" && "enabled" in entry ? Boolean(entry.enabled) : true, warning: null };
  } catch (e) { return { enabled: true, warning: `config.json 解析失败（${fp}）：${e?.message || e}` }; }
}

const HOOK_TRAIL_RE = /\s+(SessionStart|PreToolUse|PostToolUse|PreInvocation|Stop)\s+([A-Za-z0-9_.-]+\.mjs)\s*$/;
const PINNED_WIN_RE = /^node\s+"([^"]+)"\s+(SessionStart|PreToolUse|PostToolUse|PreInvocation|Stop)\s+([A-Za-z0-9_.-]+\.mjs)\s*$/;
const PINNED_POSIX_RE = /^node\s+'((?:[^']|'\\'')+)'\s+(SessionStart|PreToolUse|PostToolUse|PreInvocation|Stop)\s+([A-Za-z0-9_.-]+\.mjs)\s*$/;
const isInside = (parent, child) => {
  const r = path.relative(realNorm(parent), realNorm(child));
  return Boolean(r && !path.isAbsolute(r) && r.split(path.sep)[0] !== "..");
};
const addUniq = (arr, msg) => { if (!arr.includes(msg)) arr.push(msg); };

function checkHookCmd(pluginDir, cmd, hookName, issues) {
  const resolvedRoot = realResolve(pluginDir);
  const hooksDir = realResolve(path.join(resolvedRoot, "hooks"));
  const hooksInRoot = isInside(resolvedRoot, hooksDir);
  const pWin = PINNED_WIN_RE.exec(cmd), pPosix = pWin ? null : PINNED_POSIX_RE.exec(cmd);
  if (pWin || pPosix) {
    const boot = realResolve(pWin ? pWin[1] : pPosix[1].replace(/'\\''/g, "'"));
    const script = pWin ? pWin[3] : pPosix[3];
    if (!hooksInRoot || !isInside(hooksDir, boot) || !isSamePath(boot, path.join(hooksDir, "bootstrap.mjs")) || !isFile(boot)) {
      addUniq(issues, `钩子 ${hookName} 引用的引导脚本不存在或越界：${boot}`);
    }
    const target = realResolve(path.join(hooksDir, script));
    if (script.toLowerCase() === "bootstrap.mjs" || !hooksInRoot || !isInside(hooksDir, target) || !isFile(target)) {
      addUniq(issues, `钩子 ${hookName} 引用的脚本不存在：${target}`);
    }
    return;
  }
  let checked = false;
  for (const m of cmd.matchAll(/s0=\/([A-Za-z0-9_.-]+)\/\.source;s1=\/([A-Za-z0-9_.-]+\.(?:m?js|cjs))\/\.source/g)) {
    checked = true;
    const fp = realResolve(path.join(resolvedRoot, m[1], m[2]));
    if (!isInside(resolvedRoot, fp) || !isFile(fp)) addUniq(issues, `钩子 ${hookName} 引用的脚本不存在：${fp}`);
  }
  for (const m of cmd.matchAll(/\br\s*=\s*['"](\.?\/?hooks\/[A-Za-z0-9_./-]+\.(?:m?js|cjs))['"]/g)) {
    checked = true;
    const fp = realResolve(path.join(resolvedRoot, m[1]));
    if (!isInside(resolvedRoot, fp) || !isFile(fp)) addUniq(issues, `钩子 ${hookName} 引用的脚本不存在：${fp}`);
  }
  if (!checked && cmd.startsWith("node -e ")) {
    const m = HOOK_TRAIL_RE.exec(cmd);
    if (m) {
      checked = true;
      const boot = realResolve(path.join(hooksDir, "bootstrap.mjs"));
      const target = realResolve(path.join(hooksDir, m[2]));
      if (!hooksInRoot || !isInside(hooksDir, boot) || !isFile(boot)) addUniq(issues, `钩子 ${hookName} 引用的脚本不存在：${boot}`);
      if (m[2].toLowerCase() === "bootstrap.mjs" || !hooksInRoot || !isInside(hooksDir, target) || !isFile(target)) addUniq(issues, `钩子 ${hookName} 引用的脚本不存在：${target}`);
    }
  }
  if (!checked) {
    for (const tok of cmd.split(/\s+/)) {
      const c = tok.replace(/^["']|["']$/g, "");
      if (c.startsWith("./") || c.startsWith(".\\")) {
        const fp = realResolve(path.join(resolvedRoot, c));
        if (!isInside(resolvedRoot, fp) || !isFile(fp)) addUniq(issues, `钩子 ${hookName} 引用的脚本不存在：${fp}`);
      }
    }
  }
}

export function validateHooksJson(pluginDir, hooksPath) {
  if (!isFile(hooksPath)) return [`缺少钩子配置文件：${hooksPath}`];
  let data;
  try { data = JSON.parse(fs.readFileSync(hooksPath, "utf8").replace(/^\uFEFF/, "")); }
  catch (e) { return [`钩子配置文件 JSON 无效（${hooksPath}）：${e?.message || e}`]; }
  if (!data || typeof data !== "object" || Array.isArray(data) || !Object.keys(data).length) return [`钩子配置文件为空或格式无效：${hooksPath}`];
  const issues = [];
  let hasPost = false, hasPre = false, hasStop = false;
  for (const [name, spec] of Object.entries(data)) {
    if (!spec || typeof spec !== "object" || spec.enabled === false) continue;
    if (spec.PreToolUse !== undefined) {
      if (!Array.isArray(spec.PreToolUse) || !spec.PreToolUse.length) issues.push(`PreToolUse 配置格式无效（${name}）`);
      else for (const g of spec.PreToolUse) for (const h of g?.hooks || []) if (h?.command) checkHookCmd(pluginDir, h.command, name, issues);
    }
    for (const g of Array.isArray(spec.PostToolUse) ? spec.PostToolUse : []) {
      for (const h of g?.hooks || []) if (h?.command) { hasPost = true; checkHookCmd(pluginDir, h.command, name, issues); }
    }
    for (const ev of ["SessionStart", "PreInvocation", "Stop"]) {
      for (const h of Array.isArray(spec[ev]) ? spec[ev] : []) {
        if (h && typeof h === "object" && "matcher" in h) issues.push(`${ev} 应为平铺 handler 数组，不应包含 matcher（${name}）`);
        if (h?.command) {
          if (ev === "PreInvocation") hasPre = true;
          if (ev === "Stop") hasStop = true;
          checkHookCmd(pluginDir, h.command, name, issues);
        }
      }
    }
  }
  if (!hasPost) issues.push(`钩子配置缺少有效的 PostToolUse 处理器：${hooksPath}`);
  if (!hasPre) issues.push(`钩子配置缺少有效的 PreInvocation 处理器：${hooksPath}`);
  if (!hasStop) issues.push(`钩子配置缺少有效的 Stop 处理器：${hooksPath}`);
  return issues;
}

function loadBundleManifest(root = null) {
  for (const base of [root, SELF_SOURCE_ROOT].filter(Boolean)) {
    const fp = path.join(base, BUNDLE_MANIFEST_REL);
    if (isFileNoLink(fp)) {
      const d = readJsonOrNull(fp);
      if (d && typeof d === "object" && !Array.isArray(d)) return d;
    }
  }
  return null;
}

export function validateSidecar(pluginDir) {
  const issues = [], panel = path.join(pluginDir, "sidecars", "panel");
  for (const f of ["sidecar.json", "server.mjs", "index.html"]) if (!isFile(path.join(panel, f))) issues.push(`缺少右侧边栏面板文件：${path.join(panel, f)}`);
  const joined = ["server.mjs", "server-runtime.mjs", "api-handler.mjs", "version-check.mjs", "version-update.mjs"]
    .map((f) => (isFile(path.join(panel, f)) ? fs.readFileSync(path.join(panel, f), "utf8") : "")).join("\n");
  for (const dep of ["server-runtime.mjs", "bundle-manifest.json", "api-handler.mjs", "host-liveness.mjs", "manifest-signature.mjs", "version-check.mjs", "update-archive.mjs", "version-update.mjs"]) {
    if (joined.includes(dep) && !isFile(path.join(panel, dep))) issues.push(`缺少右侧边栏面板文件：${path.join(panel, dep)}`);
  }
  return issues;
}

export function validateRequiredFiles(pluginDir) {
  const mFp = path.join(pluginDir, "plugin.json");
  if (!isFile(mFp)) return [`缺少核心运行文件：${mFp}`];
  const mObj = readJsonOrNull(mFp);
  if (!mObj || typeof mObj !== "object" || Array.isArray(mObj)) return [`插件清单 JSON 无效：${mFp}`];
  if (!("version" in mObj)) return [];
  const bm = loadBundleManifest(pluginDir);
  const reqs = Array.isArray(bm?.requiredFiles)
    ? bm.requiredFiles.filter((r) => typeof r === "string" && isSafeRel(r))
    : ["plugin.json", "package.json", "hooks.json", "rules/AGENTS.md", "sidecars/panel/sidecar.json"];
  const issues = [];
  for (const rel of reqs) {
    const fp = path.join(pluginDir, rel);
    const st = lstatOrNull(fp);
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size <= 0) issues.push(`缺少或为空的核心运行文件：${fp}`);
  }
  return issues;
}

const VERIFIER_KEYS = new Set(["name", "description", "mainAgent", "subagent", "model", "inheritMcp", "inheritCustomizations", "tools", "commandExecutionPolicy"]);
const VERIFIER_MODELS = new Set(["inherit", "flash", "flash_lite", "pro"]);
const VERIFIER_TOOLS = new Set(["read_file", "view_file", "grep_search", "find_by_name", "list_dir", "send_message"]);

function fallbackIsValidVerifierRole(raw) {
  const t = normalizeLf(raw);
  if (!t.startsWith("---\n")) return false;
  const end = t.indexOf("\n---\n", 4);
  if (end < 0) return false;
  const f = {};
  for (const line of t.slice(4, end).split("\n")) {
    const idx = line.indexOf(": ");
    if (idx <= 0) return false;
    const k = line.slice(0, idx);
    if (!VERIFIER_KEYS.has(k) || Object.hasOwn(f, k)) return false;
    f[k] = line.slice(idx + 2).trim();
  }
  if (!f.description || f.name !== "cmd-verifier" || f.mainAgent !== "false" || f.subagent !== "true" || f.inheritMcp !== "false") return false;
  if ((f.inheritCustomizations !== "true" && f.inheritCustomizations !== "false") || !VERIFIER_MODELS.has(f.model)) return false;
  if (Object.hasOwn(f, "commandExecutionPolicy") && f.commandExecutionPolicy !== "off") return false;
  let tools; try { tools = JSON.parse(f.tools || ""); } catch { return false; }
  return Array.isArray(tools) && tools.length > 0 && tools.every((x) => typeof x === "string" && VERIFIER_TOOLS.has(x));
}

export function validateVerifier(pluginDir, libs = null) {
  const role = path.join(pluginDir, "agents", "cmd-verifier.md");
  if (!existsAny(role)) return [];
  try {
    const raw = fs.readFileSync(role, "utf8");
    const check = libs?.updateMod?.isValidVerifierRole || fallbackIsValidVerifierRole;
    return check(raw) ? [] : [`独立复核角色的只读工具或权限配置无效：${role}`];
  } catch { return [`无法读取独立复核角色：${role}`]; }
}

function walkClean(baseDir, prefix = "") {
  const abs = prefix ? path.join(baseDir, prefix) : baseDir;
  if (!isDir(abs)) return [];
  const out = [];
  for (const e of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (e.name === "__pycache__" || e.name.endsWith(".pyc") || e.name.endsWith(".pyo") || e.isSymbolicLink()) continue;
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...walkClean(baseDir, rel));
    else if (e.isFile()) out.push(rel);
  }
  return out;
}

function filesEqual(a, b) {
  const ba = fs.readFileSync(a), bb = fs.readFileSync(b);
  if (ba.equals(bb)) return true;
  if (ba.includes(0) || bb.includes(0)) return false;
  return normalizeLf(ba.toString("utf8").replace(/^\uFEFF/, "")) === normalizeLf(bb.toString("utf8").replace(/^\uFEFF/, ""));
}

export function validateBundleSync(pluginDir, libs = null) {
  if (!isFile(path.join(SELF_SOURCE_ROOT, "plugin.json")) || isSamePath(SELF_SOURCE_ROOT, pluginDir)) return [];
  const mFp = path.join(pluginDir, "plugin.json");
  if (!isFile(mFp)) return [];
  const mObj = readJsonOrNull(mFp);
  if (!mObj || typeof mObj !== "object" || Array.isArray(mObj)) return [`插件清单 JSON 无效：${mFp}`];
  if (!("version" in mObj)) return [];

  const issues = [];
  for (const rel of ["plugin.json", "hooks.json", "package.json"]) {
    const s = path.join(SELF_SOURCE_ROOT, rel), d = path.join(pluginDir, rel);
    if (!isFile(s)) continue;
    if (!isFile(d)) { issues.push(`缺少插件运行文件：${d}`); continue; }
    const st = normalizeLf(fs.readFileSync(s, "utf8")), dt = normalizeLf(fs.readFileSync(d, "utf8"));
    if (st !== dt) {
      if (rel === "hooks.json" && libs?.updateMod?.renderPinnedHooksManifest) {
        const dstObj = readJsonOrNull(d);
        const roots = [path.resolve(pluginDir)];
        try { const rp = fs.realpathSync(pluginDir); if (!roots.includes(rp)) roots.push(rp); } catch {}
        if (WIN) {
          const nativeRoot = realResolve(pluginDir);
          if (!roots.includes(nativeRoot)) roots.push(nativeRoot);
        }
        const matched = dstObj && roots.some((r) => {
          try {
            const ren = JSON.parse(libs.updateMod.renderPinnedHooksManifest(Buffer.from(st, "utf8"), r).toString("utf8"));
            return stableJson(ren) === stableJson(dstObj);
          } catch { return false; }
        });
        if (matched) continue;
      }
      issues.push(`插件运行文件与源码仓库存在漂移：${d}`);
    }
  }
  for (const dir of ["assets", "hooks", "sidecars", "skills"]) {
    for (const sub of walkClean(path.join(SELF_SOURCE_ROOT, dir))) {
      const rel = `${dir}/${sub}`, s = path.join(SELF_SOURCE_ROOT, rel), d = path.join(pluginDir, rel);
      if (!isFile(d)) { issues.push(`缺少插件运行文件：${d}`); continue; }
      if (!filesEqual(s, d)) {
        if (rel === "sidecars/panel/sidecar.json" && libs?.updateMod?.isPinnedNodeCommand) {
          const so = readJsonOrNull(s), doObj = readJsonOrNull(d);
          if (so && doObj && libs.updateMod.isPinnedNodeCommand(doObj.command)) {
            const { command: _1, ...sr } = so, { command: _2, ...dr } = doObj;
            if (stableJson(sr) === stableJson(dr)) continue;
          }
        }
        issues.push(`插件运行文件与源码仓库存在漂移：${d}`);
      }
    }
  }
  return issues;
}

// ---------------------------------------------------------------------------
// Atomic plugin install / overwrite / in-place recovery & legacy migration
// ---------------------------------------------------------------------------

function cleanPycache(dir) {
  if (!isDirNoLink(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory() || e.isSymbolicLink()) continue;
    const c = path.join(dir, e.name);
    if (e.name === "__pycache__") fs.rmSync(c, { recursive: true, force: true });
    else cleanPycache(c);
  }
}

function listLiveFiles(root, prefix = "") {
  const abs = prefix ? path.join(root, prefix) : root;
  if (!isDirNoLink(abs)) return [];
  const out = [];
  for (const e of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (isPreservedLocal(rel)) continue;
    if (e.isDirectory() && !e.isSymbolicLink()) out.push(...listLiveFiles(root, rel));
    else out.push(rel);
  }
  return out;
}

function assertNotGitCheckout(target) {
  const hasGit = (d) => existsAny(path.join(d, ".git"));
  if (hasGit(target)) throw new UpdateTransactionError("gitCheckout", `检测到目标目录为 Git 检出仓库（含 .git）：${target}，已中止覆盖安装。`);
  if (!fs.existsSync(target)) return;
  let res = path.resolve(target);
  try { res = fs.realpathSync(res); } catch {}
  if (hasGit(res)) throw new UpdateTransactionError("gitCheckout", `检测到目标目录为 Git 检出仓库（含 .git）：${res}，已中止覆盖安装。`);
  if (path.basename(res) === PLUGIN_NAME && path.basename(path.dirname(res)) === "plugins") return;
  let home = ""; try { home = fs.realpathSync(os.homedir()); } catch {}
  for (let cur = path.dirname(res); ; cur = path.dirname(cur)) {
    if ((home && isSamePath(cur, home)) || path.dirname(cur) === cur) break;
    if (hasGit(cur)) throw new UpdateTransactionError("gitCheckout", `检测到目标路径位于 Git 仓库内（${cur}），已中止覆盖安装。`);
  }
}

export function syncPluginBundleIfNeeded(targetDir, { libs = null, failAfterMoves = null, afterCommitHook = null, recoveryInfo = null, unlinkFn = unlinkRetry } = {}) {
  const sameDir = isSamePath(SELF_SOURCE_ROOT, targetDir);
  const mp = path.join(targetDir, UPDATE_MARKER_NAME);
  const hasMarker = existsAny(mp);

  if (sameDir) {
    if (hasMarker) {
      const rec = recoverInterruptedUpdate(targetDir, { reclaimStale: true });
      if (recoveryInfo) Object.assign(recoveryInfo, rec);
      if (existsAny(mp)) throw new UpdateTransactionError("recovery", `恢复后更新标记仍未清除：${mp}`);
    }
    if (!isFile(path.join(SELF_SOURCE_ROOT, "plugin.json"))) return false;
    let isGit = false;
    try { assertNotGitCheckout(targetDir); } catch { isGit = true; }
    const hFp = path.join(targetDir, "hooks.json"), bFp = path.join(targetDir, "hooks", "bootstrap.mjs");
    if (!isGit && isFileNoLink(hFp) && isFileNoLink(bFp) && libs?.updateMod?.renderPinnedHooksManifest) {
      withUpdateLock(targetDir, () => {
        if (!existsAny(mp)) {
          const cur = fs.readFileSync(hFp);
          const ren = libs.updateMod.renderPinnedHooksManifest(cur, path.resolve(targetDir));
          if (!ren.equals(cur)) writeAtomic(hFp, ren);
        }
      }, { op: "update" });
    }
    return true;
  }

  if (!isFile(path.join(SELF_SOURCE_ROOT, "plugin.json"))) {
    if (hasMarker) {
      const rec = recoverInterruptedUpdate(targetDir, { reclaimStale: true });
      if (recoveryInfo) Object.assign(recoveryInfo, rec);
      if (existsAny(mp)) throw new UpdateTransactionError("recovery", `恢复后更新标记仍未清除：${mp}`);
    }
    return false;
  }

  assertNotGitCheckout(targetDir);
  fs.mkdirSync(path.dirname(targetDir), { recursive: true });
  if (fs.existsSync(targetDir) && hasMarker) {
    const rec = recoverInterruptedUpdate(targetDir, { reclaimStale: true });
    if (recoveryInfo) Object.assign(recoveryInfo, rec);
  }

  const scFp = path.join(targetDir, "sidecars", "panel", "sidecar.json");
  const initialSc = isFileNoLink(scFp) ? readJsonOrNull(scFp) : null;
  const targetVersion = readPluginVersionSync(SELF_SOURCE_ROOT);
  let previousVersion = "";
  let freshInstall = false;

  const workDir = fs.mkdtempSync(path.join(path.dirname(targetDir), UPDATE_WORK_PREFIX));
  const stageDir = path.join(workDir, "next"), backupDir = path.join(workDir, "backup");
  fs.mkdirSync(stageDir, { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });
  let keepWork = false;

  const bm = loadBundleManifest(SELF_SOURCE_ROOT);
  const rootFiles = Array.isArray(bm?.bundleRootFiles) ? bm.bundleRootFiles : BUNDLE_ROOT_FILES;
  const bundleDirs = Array.isArray(bm?.bundleDirs) ? bm.bundleDirs : BUNDLE_DIRS;
  const tailFiles = Array.isArray(bm?.replaceTailFiles) ? bm.replaceTailFiles : REPLACE_TAIL_FILES;
  const selected = [];

  try {
    for (const f of rootFiles) {
      const s = path.join(SELF_SOURCE_ROOT, f);
      if (!isFile(s)) continue;
      const d = path.join(stageDir, f);
      fs.mkdirSync(path.dirname(d), { recursive: true });
      if (f === "hooks.json" && libs?.updateMod?.renderPinnedHooksManifest) {
        fs.writeFileSync(d, libs.updateMod.renderPinnedHooksManifest(fs.readFileSync(s), path.resolve(targetDir)));
      } else {
        fs.copyFileSync(s, d);
        try { fs.chmodSync(d, fs.statSync(s).mode); } catch {}
      }
      selected.push(f);
    }
    for (const dir of bundleDirs) {
      for (const sub of walkClean(path.join(SELF_SOURCE_ROOT, dir))) {
        const rel = `${dir}/${sub}`, s = path.join(SELF_SOURCE_ROOT, rel), d = path.join(stageDir, rel);
        fs.mkdirSync(path.dirname(d), { recursive: true });
        if (rel === "sidecars/panel/sidecar.json" && libs?.updateMod?.preservePinnedNodeCommand) {
          fs.writeFileSync(d, libs.updateMod.preservePinnedNodeCommand(fs.readFileSync(s), initialSc));
        } else if (rel === "rules/AGENTS.md") {
          fs.writeFileSync(d, normalizeLf(RULE_BODY), "utf8");
        } else {
          fs.copyFileSync(s, d);
          try { fs.chmodSync(d, fs.statSync(s).mode); } catch {}
        }
        selected.push(rel);
      }
    }

    fs.mkdirSync(targetDir, { recursive: true });
    const token = crypto.randomBytes(8).toString("hex");
    let baseMarker = null;
    withUpdateLock(targetDir, () => {
      if (existsAny(mp)) recoverInterruptedUpdate(targetDir, { reclaimStale: true, lockHeld: true });
      // Re-read installed version, freshInstall, and pinned sidecar command AFTER
      // acquiring the lock & recovering so concurrent Sidecar updates never drift rollback checks.
      previousVersion = readPluginVersionSync(targetDir);
      freshInstall = !isFile(path.join(targetDir, "plugin.json"));
      const lockedSc = isFileNoLink(scFp) ? readJsonOrNull(scFp) : null;
      const stageScPath = path.join(stageDir, "sidecars", "panel", "sidecar.json");
      const srcScPath = path.join(SELF_SOURCE_ROOT, "sidecars", "panel", "sidecar.json");
      if (lockedSc && libs?.updateMod?.preservePinnedNodeCommand && isFile(srcScPath) && isFile(stageScPath)) {
        fs.writeFileSync(stageScPath, libs.updateMod.preservePinnedNodeCommand(fs.readFileSync(srcScPath), lockedSc));
      }
      baseMarker = {
        schemaVersion: 2, pid: process.pid, token, source: "node-cli", startedAt: Date.now(),
        previousVersion, targetVersion, workDirName: path.basename(workDir), journalFile: UPDATE_JOURNAL_NAME
      };
      try { writeMarker(mp, { ...baseMarker, phase: "staging" }, true); }
      catch (e) { if (e?.code === "EEXIST") throw new UpdateTransactionError("busy", "检测到另一进程正在更新 agy-cmd 插件，请稍后再试。"); throw e; }
    }, { op: "update" });

    let replacing = false, committed = false, journal = null;
    try {
      const ci = WIN || process.platform === "darwin";
      const nk = (p) => (ci ? p.toLowerCase() : p);
      const selKeys = new Set(selected.map(nk));
      const obsolete = listLiveFiles(targetDir).filter((r) => !selKeys.has(nk(r)));
      for (const r of selected) assertNoMidSymlink(targetDir, r);

      const tailSet = new Set(tailFiles), selSet = new Set(selected);
      const ordered = [...selected.filter((r) => !tailSet.has(r)), ...tailFiles.filter((r) => selSet.has(r))];
      const preexisting = [];
      for (const r of ordered) {
        const st = lstatOrNull(path.join(targetDir, r));
        if (st) {
          if (st.isDirectory() && !st.isSymbolicLink()) throw new UpdateTransactionError("pathConflict", `目标文件位置已被目录占用：${r}`);
          preexisting.push(r);
        }
      }
      journal = { schemaVersion: 2, token, source: "node-cli", previousVersion, targetVersion, freshInstall, orderedInstall: ordered, preexistingPaths: preexisting, obsoleteFiles: obsolete };
      saveJsonAtomic(path.join(workDir, UPDATE_JOURNAL_NAME), journal);
      writeMarker(mp, { ...baseMarker, phase: "replacing" });
      replacing = true;

      let moves = 0;
      const tickMove = () => { if (failAfterMoves !== null && ++moves >= failAfterMoves) throw new Error("Injected move failure"); };
      for (const r of ordered) {
        const inc = path.join(stageDir, r), live = path.join(targetDir, r), st = lstatOrNull(live);
        if (st) {
          if (st.isDirectory() && !st.isSymbolicLink()) throw new UpdateTransactionError("pathConflict", `目标文件位置已被目录占用：${r}`);
          const saved = path.join(backupDir, "prev", r);
          if (tailSet.has(r)) { fs.mkdirSync(path.dirname(saved), { recursive: true }); fs.copyFileSync(live, saved); }
          else { movePath(live, saved); tickMove(); }
        }
        movePath(inc, live); tickMove();
      }
      for (const r of obsolete) {
        const live = path.join(targetDir, r), st = lstatOrNull(live);
        if (st && !(st.isDirectory() && !st.isSymbolicLink())) { movePath(live, path.join(backupDir, "obsolete", r)); tickMove(); }
      }
      removeEmptyDirs(targetDir, targetDir);
      cleanPycache(targetDir);
      writeMarker(mp, { ...baseMarker, phase: "committed" });
      committed = true;
      if (typeof afterCommitHook === "function") afterCommitHook();
      try {
        withUpdateLock(targetDir, () => { if (markerMatchesToken(mp, token)) unlinkFn(mp); }, { op: "cleanup" });
      } catch (cleanupErr) {
        if (cleanupErr instanceof UpdateTransactionError) throw cleanupErr;
        throw new UpdateTransactionError("locked", `更新已提交，但清理更新标记失败：${mp}（${cleanupErr?.message || cleanupErr}）`);
      }
      return true;
    } catch (e) {
      if (committed) throw e;
      try {
        if (replacing && journal) rollbackFromJournal(targetDir, workDir, journal);
        withUpdateLock(targetDir, () => { if (markerMatchesToken(mp, token)) unlinkRetry(mp); }, { op: "cleanup" });
      } catch (rb) {
        keepWork = true;
        try { withUpdateLock(targetDir, () => { if (markerMatchesToken(mp, token)) writeMarker(mp, { ...baseMarker, startedAt: Date.now(), phase: "recovery" }); }, { op: "cleanup" }); } catch {}
        throw new UpdateTransactionError("recovery", `安装失败且自动回滚失败，已保留备份目录 ${workDir}：${rb?.message || rb}`);
      }
      throw e;
    }
  } finally {
    if (!keepWork) fs.rmSync(workDir, { recursive: true, force: true });
  }
}

function loadReceipt(fp) {
  const o = readJsonOrNull(fp);
  if (!o || typeof o !== "object" || Array.isArray(o)) return {};
  const out = {};
  for (const [k, v] of Object.entries(o)) {
    if (isSafeRel(k) && !/^[A-Za-z]:/.test(k) && typeof v === "string" && /^[0-9a-f]{64}$/i.test(v.trim())) out[k] = v.trim().toLowerCase();
  }
  return out;
}

function migrateLegacyDuplicateSkill(configDir, pluginDir) {
  const legDir = path.join(configDir, "skills", PLUGIN_NAME);
  const legMd = path.join(legDir, "SKILL.md"), plgMd = path.join(pluginDir, "skills", PLUGIN_NAME, "SKILL.md");
  if (!isFile(legMd) || !isFile(plgMd) || isSamePath(legDir, path.dirname(plgMd))) return null;
  const rPath = path.join(configDir, STANDALONE_RECEIPT_NAME);
  if (lstatOrNull(legDir)?.isSymbolicLink()) { fs.unlinkSync(legDir); try { fs.unlinkSync(rPath); } catch {} return { removedDir: legDir, backupDir: null, preservedFiles: [] }; }

  return withUpdateLock(legDir, () => {
    if (!isFile(legMd)) return null;
    if (lstatOrNull(legDir)?.isSymbolicLink()) { fs.unlinkSync(legDir); try { fs.unlinkSync(rPath); } catch {} return { removedDir: legDir, backupDir: null, preservedFiles: [] }; }
    const receipt = loadReceipt(rPath), keep = [];
    const walk = (d, pre = "") => {
      for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
        const rel = pre ? `${pre}/${e.name}` : e.name, abs = path.join(d, e.name);
        if (e.isSymbolicLink()) { keep.push({ kind: "symlink", rel, abs }); continue; }
        if (e.isDirectory()) { if (e.name !== "__pycache__") walk(abs, rel); continue; }
        if (e.name.toLowerCase().endsWith(".pyc") || e.name.toLowerCase().endsWith(".pyo")) continue;
        if (receipt[rel] && sha256File(abs) === receipt[rel]) continue;
        keep.push({ kind: "file", rel, abs });
      }
    };
    walk(legDir);
    let backupDir = null;
    const preservedFiles = [];
    if (keep.length) {
      const bRoot = path.join(configDir, "backups"); fs.mkdirSync(bRoot, { recursive: true });
      const ts = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
      backupDir = path.join(bRoot, `${PLUGIN_NAME}-legacy-skill-${ts}`);
      for (let i = 1; existsAny(backupDir); i++) backupDir = path.join(bRoot, `${PLUGIN_NAME}-legacy-skill-${ts}-${i}`);
      fs.mkdirSync(backupDir);
      for (const it of keep) {
        const dst = path.join(backupDir, it.rel); fs.mkdirSync(path.dirname(dst), { recursive: true });
        if (it.kind === "symlink") {
          const t = fs.readlinkSync(it.abs);
          try { fs.symlinkSync(t, dst); } catch { fs.writeFileSync(`${dst}.symlink.txt`, t + "\n", "utf8"); }
        } else { fs.writeFileSync(dst, fs.readFileSync(it.abs)); }
        preservedFiles.push(it.rel);
      }
      preservedFiles.sort();
    }
    fs.rmSync(legDir, { recursive: true, force: true });
    try { fs.unlinkSync(rPath); } catch {}
    return { removedDir: legDir, backupDir, preservedFiles };
  }, { op: "migrate-legacy-skill" });
}

function syncStandaloneSkill(configDir) {
  const dstDir = path.join(configDir, "skills", PLUGIN_NAME);
  if (isSamePath(SELF_SKILL_DIR, dstDir) || !isFile(path.join(SELF_SKILL_DIR, "SKILL.md"))) return null;
  if (lstatOrNull(dstDir)?.isSymbolicLink()) throw new UpdateTransactionError("pathConflict", `独立 Skill 目录是符号链接，拒绝覆盖：${dstDir}`);
  if (existsAny(path.join(dstDir, ".git"))) throw new UpdateTransactionError("gitCheckout", `独立 Skill 目录位于 Git 仓库中，拒绝覆盖：${dstDir}`);
  const rPath = path.join(configDir, STANDALONE_RECEIPT_NAME);
  withUpdateLock(dstDir, () => {
    const prev = loadReceipt(rPath), inst = {};
    for (const rel of walkClean(SELF_SKILL_DIR)) {
      assertNoMidSymlink(dstDir, rel);
      const s = path.join(SELF_SKILL_DIR, rel), d = path.join(dstDir, rel);
      if (lstatOrNull(d)?.isSymbolicLink()) throw new UpdateTransactionError("pathConflict", `独立 Skill 文件是符号链接，拒绝覆盖：${d}`);
      const buf = fs.readFileSync(s);
      if (buf.includes(0)) { fs.mkdirSync(path.dirname(d), { recursive: true }); fs.copyFileSync(s, d); }
      else writeAtomic(d, normalizeLf(buf.toString("utf8")));
      inst[rel] = sha256File(d);
    }
    for (const [rel, dig] of Object.entries(prev)) {
      if (rel in inst || !isSafeRel(rel) || /^[A-Za-z]:/.test(rel) || rel === ".gitignore") continue;
      const obs = path.join(dstDir, rel);
      if (!isFileNoLink(obs)) continue;
      if (Object.keys(inst).some((c) => c.toLowerCase() === rel.toLowerCase() && isSamePath(obs, path.join(dstDir, c)))) continue;
      assertNoMidSymlink(dstDir, rel);
      if (sha256File(obs) === dig) fs.unlinkSync(obs);
    }
    saveJsonAtomic(rPath, inst);
  }, { op: "standalone" });
  return dstDir;
}

function validateStandaloneSkill(configDir) {
  const dstDir = path.join(configDir, "skills", PLUGIN_NAME), issues = [];
  if (!isDir(dstDir)) return [`缺少独立 Skill 目录：${dstDir}`];
  if (!isSamePath(SELF_SKILL_DIR, dstDir) && isFile(path.join(SELF_SKILL_DIR, "SKILL.md"))) {
    for (const rel of walkClean(SELF_SKILL_DIR)) {
      const s = path.join(SELF_SKILL_DIR, rel), d = path.join(dstDir, rel);
      if (!isFileNoLink(d)) issues.push(`缺少独立 Skill 文件：${d}`);
      else if (!filesEqual(s, d)) issues.push(`独立 Skill 文件与当前版本存在漂移：${d}`);
    }
    return issues;
  }
  const bm = loadBundleManifest();
  const req = [...DEFAULT_STANDALONE_SKILL_FILES];
  for (const r of Array.isArray(bm?.standaloneSkillFiles) ? bm.standaloneSkillFiles : []) if (isSafeRel(r) && !req.includes(r)) req.push(r);
  for (const r of req) {
    const fp = path.join(dstDir, r), st = lstatOrNull(fp);
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size <= 0) issues.push(`缺少或为空的独立 Skill 文件：${fp}`);
  }
  return issues;
}

// ---------------------------------------------------------------------------
// Strict CLI parser & main entrypoint
// ---------------------------------------------------------------------------

const USAGE = `usage: setup-auto-router.mjs [-h] [--install | --remove | --status | --tier | --sync-check]
  [--auto-retry VALUE] [--retry-scope {smart,all_failures,goal_only}] [--plan-tier {free,paid}]
  [--boost {on,off}] [--boost-after-plan-approval {on,off}] [--pre-plan-review {on,off}]
  [--free-plan-review {on,off}] [--light-executor {off,plan_approved,auto}]
  [--light-executor-model {flash,flash_lite,same_low}] [--delivery-test-gate {on,off}] [--delivery-test-cmd CMD]
  [--integrity-guard {on,off}] [--strict-delivery {on,off}]
  [--repro-before-fix {on,off}] [--anti-bloat-guard {on,off}]
  [--confirm-requirements {on,off}] [--external-review {on,off}] [--external-reviewer {auto,codex,claude,orca}]
  [--external-review-effort {max,default,codex_63_ultra}]
  [--free-fallback {on,off}] [--plan-fallback {on,off}] [--auto-update-check {on,off}]
  [--auto-update-install {on,off}] [--update-source {auto,official,cn}] [--reset-stats]
  [--standalone] [--config-dir DIR] [--state-dir DIR] [--json]`;

const BOOL_MAP = {
  "--install": "install", "--remove": "remove", "--status": "status", "--tier": "tier",
  "--sync-check": "syncCheck", "--reset-stats": "resetStats", "--standalone": "standalone", "--json": "json"
};
const ON_OFF = ["on", "off"];
const VAL_MAP = {
  "--auto-retry": ["autoRetry", null], "--retry-scope": ["retryScope", ["smart", "all_failures", "goal_only"]],
  "--plan-tier": ["planTier", ["free", "paid"]], "--boost": ["boost", ON_OFF],
  "--boost-after-plan-approval": ["boostAfterPlanApproval", ON_OFF], "--pre-plan-review": ["prePlanReview", ON_OFF],
  "--free-plan-review": ["freePlanReview", ON_OFF], "--light-executor": ["lightExecutor", ["off", "plan_approved", "auto"]],
  "--light-executor-model": ["lightExecutorModel", ["flash", "flash_lite", "same_low"]], "--delivery-test-gate": ["deliveryTestGate", ON_OFF],
  "--delivery-test-cmd": ["deliveryTestCmd", null], "--integrity-guard": ["integrityGuard", ON_OFF],
  "--strict-delivery": ["strictDelivery", ON_OFF], "--repro-before-fix": ["reproBeforeFix", ON_OFF],
  "--anti-bloat-guard": ["antiBloatGuard", ON_OFF], "--confirm-requirements": ["confirmRequirements", ON_OFF],
  "--external-review": ["externalReview", ON_OFF], "--external-reviewer": ["externalReviewer", ["auto", "codex", "claude", "orca"]],
  "--external-review-effort": ["externalReviewEffort", ["max", "default", "codex_63_ultra"]],
  "--free-fallback": ["freeFallback", ON_OFF],
  "--plan-fallback": ["planFallback", ON_OFF], "--auto-update-check": ["autoUpdateCheck", ON_OFF],
  "--auto-update-install": ["autoUpdateInstall", ON_OFF], "--update-source": ["updateSource", ["auto", "official", "cn"]],
  "--config-dir": ["configDir", null], "--state-dir": ["stateDir", null]
};

export function parseCliArgs(argv) {
  const args = { help: false };
  for (const k of Object.values(BOOL_MAP)) args[k] = false;
  for (const [k] of Object.values(VAL_MAP)) args[k] = null;
  const list = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < list.length; i++) {
    const raw = String(list[i]);
    if (raw === "-h" || raw === "--help") return { ...args, help: true };
    const eq = raw.startsWith("--") ? raw.indexOf("=") : -1;
    const flag = eq > 0 ? raw.slice(0, eq) : raw;
    const inline = eq > 0 ? raw.slice(eq + 1) : null;
    if (Object.hasOwn(BOOL_MAP, flag)) {
      if (inline !== null) throw new CliError(`${USAGE}\nerror: argument ${flag}: ignored explicit argument '${inline}'`, 2);
      args[BOOL_MAP[flag]] = true;
      continue;
    }
    if (Object.hasOwn(VAL_MAP, flag)) {
      const [key, choices] = VAL_MAP[flag];
      let val = inline;
      if (val === null) {
        if (i + 1 >= list.length) throw new CliError(`${USAGE}\nerror: argument ${flag}: expected one argument`, 2);
        const nextTok = String(list[i + 1]);
        const nextEq = nextTok.startsWith("--") ? nextTok.indexOf("=") : -1;
        const nextFlag = nextEq > 0 ? nextTok.slice(0, nextEq) : nextTok;
        if (
          nextTok === "-h" || nextTok === "--help" ||
          Object.hasOwn(BOOL_MAP, nextFlag) || Object.hasOwn(VAL_MAP, nextFlag) ||
          (nextTok.startsWith("--") && nextTok.length > 2)
        ) {
          throw new CliError(`${USAGE}\nerror: argument ${flag}: expected one argument`, 2);
        }
        val = String(list[++i]);
      }
      if (choices && !choices.includes(val)) throw new CliError(`${USAGE}\nerror: argument ${flag}: invalid choice: '${val}' (choose from ${choices.join(", ")})`, 2);
      args[key] = val;
      continue;
    }
    throw new CliError(`${USAGE}\nerror: unrecognized arguments: ${raw}`, 2);
  }
  const life = [["install", "--install"], ["remove", "--remove"], ["status", "--status"], ["tier", "--tier"], ["syncCheck", "--sync-check"]].filter(([k]) => args[k]);
  if (life.length > 1) throw new CliError(`${USAGE}\nerror: argument ${life[1][1]}: not allowed with argument ${life[0][1]}`, 2);
  const hasMut = args.resetStats || Object.entries(VAL_MAP).some(([f, [k]]) => f !== "--config-dir" && f !== "--state-dir" && args[k] !== null);
  if (!hasMut && !life.length) throw new CliError(`${USAGE}\nerror: 请至少指定一项操作（如 --tier / --status / --install / --auto-retry / --plan-tier / --boost / --reset-stats）`, 2);
  return { ...args, hasSettingsMutation: hasMut, hasLifecycleAction: life.length > 0 };
}

const emitTxErr = (err, asJson) => {
  if (asJson) console.log(JSON.stringify({ ok: false, reason: err.reason, error: err.message }));
  else console.error(`ERROR：${err.message}`);
  return err.reason === "busy" ? 3 : 2;
};

// Installed platform bundles keep the public script names for old callers.
// Never silently repair a native slot with the portable Node entrypoints.
const nativeFiles = ["hooks/agy-cmd", "hooks/agy-cmd.exe"];
function hasNative(root) {
  const declared = readJsonOrNull(path.join(root, BUNDLE_MANIFEST_REL))?.requiredFiles;
  return nativeFiles.some(rel => (Array.isArray(declared) && declared.includes(rel)) || existsAny(path.join(root, rel)));
}

function nativeCLI() {
  const rel = WIN ? nativeFiles[1] : nativeFiles[0];
  const manifest = path.join(SELF_SOURCE_ROOT, BUNDLE_MANIFEST_REL);
  const full = isFileNoLink(manifest);
  const root = full ? SELF_SOURCE_ROOT : SELF_SKILL_DIR;
  const binary = path.join(root, rel);
  const receipt = full ? null : loadReceipt(path.join(SELF_SOURCE_ROOT, STANDALONE_RECEIPT_NAME));
  if (!hasNative(root) && !nativeFiles.some(name => receipt?.[name])) return "";
  const declared = full ? readJsonOrNull(manifest)?.requiredFiles : null;
  if (!isFileNoLink(binary) || !isDirNoLink(path.dirname(binary)) ||
      !(full ? Array.isArray(declared) && declared.includes(rel) : receipt[rel] === sha256File(binary))) {
    throw new Error("原生程序与插件清单或安装记录不符，请从完整平台包重新安装：" + binary);
  }
  return binary;
}

export async function main(argv = process.argv.slice(2)) {
  let args;
  try { args = parseCliArgs(argv); } catch (e) { if (e instanceof CliError) { console.error(e.message); return e.exitCode; } throw e; }
  const binary = nativeCLI();
  if (binary) {
    const r = spawnSync(binary, argv, { stdio: "inherit", windowsHide: true });
    if (r.error) throw r.error;
    return r.status ?? 1;
  }
  if (args.help) { console.log(USAGE); return 0; }

  // Pre-import recovery BEFORE dynamic import() so damaged installed dirs boot & self-heal!
  let configDir, stateDir;
  try { configDir = resolveConfigDir(args.configDir); stateDir = resolveStateDir(args.stateDir); }
  catch (e) { if (e instanceof CliError) { console.error(e.message); return e.exitCode; } throw e; }

  const pluginDir = path.join(configDir, "plugins", PLUGIN_NAME);
  if (args.install && hasNative(args.standalone ? path.join(configDir, "skills", PLUGIN_NAME) : pluginDir)) {
    return emitTxErr(new UpdateTransactionError("noVerifiedAsset", "目标为原生安装，请使用匹配系统的平台包。"), args.json);
  }
  const preRec = {};
  if (args.install && !args.standalone && existsAny(path.join(pluginDir, UPDATE_MARKER_NAME)) &&
      (isSamePath(SELF_SOURCE_ROOT, pluginDir) || !isFile(path.join(SELF_SOURCE_ROOT, "plugin.json")))) {
    try { Object.assign(preRec, recoverInterruptedUpdate(pluginDir, { reclaimStale: true })); }
    catch (e) { if (e instanceof UpdateTransactionError) return emitTxErr(e, args.json); throw e; }
  }

  const libs = await loadPluginLibs([SELF_SOURCE_ROOT, pluginDir]);
  const readCfg = (dir, opts) => (libs?.settingsMod ? libs.settingsMod.readSettings(dir, opts) : fallbackReadSettings(dir, opts));
  const pluginRulePath = path.join(pluginDir, "rules", "AGENTS.md");
  const pluginHooksPath = path.join(pluginDir, "hooks.json");
  const standaloneRulePath = path.join(configDir, "rules", RULE_FILENAME);
  const legacySkillPath = path.join(configDir, "skills", PLUGIN_NAME, "SKILL.md");
  const hasPlugin = isFile(path.join(pluginDir, "plugin.json"));

  if (args.hasSettingsMutation) {
    let updated;
    try { updated = applySettingsCli(stateDir, args, libs); } catch (e) {
      if (e instanceof CliError) { console.error(e.message); return e.exitCode; }
      if (e?.code === "SETTINGS_LOCK_TIMEOUT" || e?.code === "SETTINGS_CORRUPT") {
        const retryable = e.code === "SETTINGS_LOCK_TIMEOUT";
        if (args.json) console.log(JSON.stringify({ ok: false, code: e.code, retryable, error: e.message }));
        else console.error(`ERROR：${e.message}`);
        return retryable ? 3 : 2;
      }
      throw e;
    }
    if (!args.json) {
      console.log(`已更新 agy-cmd 运行设置（${path.join(stateDir, "settings.json")}）：`);
      console.log(`  ${formatSettingsSummary(updated, libs)}`);
    }
    if (!args.hasLifecycleAction) {
      if (args.json) console.log(JSON.stringify({ ok: true, settings: updated }));
      return 0;
    }
  }

  if (args.tier) {
    const s = readCfg(stateDir);
    const mode = hasPlugin && !args.standalone ? "plugin" : isFile(standaloneRulePath) ? "standalone" : null;
    const payload = { ok: true, mode, planTier: s.planTier, boostEnabled: Boolean(s.planTier === "paid" && s.boostEnabled), configRev: computeSettingsRevision(s) };
    if (args.json) console.log(JSON.stringify(payload));
    else console.log(`套餐档位：${payload.planTier} | Boost 自动接入：${payload.boostEnabled ? "开启" : "关闭"} | 配置修订号：${payload.configRev}`);
    return 0;
  }

  if (args.status) {
    const s = readCfg(stateDir);
    if (hasPlugin && !args.standalone) {
      const { enabled, warning: cfgWarn } = getPluginEnabledState(configDir);
      const ruleOk = isFile(pluginRulePath) && normalizeLf(fs.readFileSync(pluginRulePath, "utf8").replace(/^\uFEFF/, "")) === normalizeLf(RULE_BODY);
      const hookIssues = validateHooksJson(pluginDir, pluginHooksPath), scIssues = validateSidecar(pluginDir);
      const drift = [...checkUpdateMarkerIssues(pluginDir), ...validateVerifier(pluginDir, libs), ...validateRequiredFiles(pluginDir), ...validateBundleSync(pluginDir, libs)];
      const warnings = [...(cfgWarn ? [cfgWarn] : []), ...hookIssues, ...scIssues, ...drift];
      if (isFile(standaloneRulePath)) warnings.push(`检测到旧版独立规则，可能造成重复注入：${standaloneRulePath}`);
      if (isFile(legacySkillPath)) warnings.push(`检测到旧版独立 Skill，可能造成重复加载：${path.dirname(legacySkillPath)}`);
      const healthy = Boolean(enabled && ruleOk && !warnings.length);
      if (args.json) { console.log(JSON.stringify({ ok: healthy, installed: true, mode: "plugin", enabled, ruleSynced: ruleOk, pluginDir, issues: warnings, settings: s })); return 0; }
      console.log(`模式：正式插件（${pluginDir}）\n插件状态：${enabled ? "已启用" : "已停用"}`);
      if (cfgWarn) console.log(`警告：${cfgWarn}`);
      console.log(`插件规则：${ruleOk ? "已同步" : isFile(pluginRulePath) ? "存在漂移" : "缺失"}（${pluginRulePath}）`);
      console.log(`生命周期钩子：${!hookIssues.length ? "已配置" : "异常/缺失"}（${pluginHooksPath}）`);
      console.log(`右侧边栏面板：${!scIssues.length ? "已就绪 (sidecar://agy-cmd/panel/)" : "缺失文件"}`);
      console.log(`当前策略：${formatSettingsSummary(s, libs)}`);
      if (!s.configuredByUser) console.log(POST_INSTALL_REMINDER);
      for (const w of warnings.filter((x) => x !== cfgWarn)) console.log(`警告：${w}`);
      if (healthy) printStarFollowupHint({ mode: "status" });
      return 0;
    }
    if (isFile(standaloneRulePath)) {
      const synced = normalizeLf(fs.readFileSync(standaloneRulePath, "utf8").replace(/^\uFEFF/, "")) === normalizeLf(RULE_CONTENT);
      const skillIssues = validateStandaloneSkill(configDir);
      const issues = [...(synced ? [] : [`独立规则存在漂移：${standaloneRulePath}`]), ...skillIssues];
      const ok = synced && !skillIssues.length;
      if (args.json) { console.log(JSON.stringify({ ok, installed: true, mode: "standalone", enabled: true, ruleSynced: synced, rulePath: standaloneRulePath, issues })); return 0; }
      console.log(`模式：独立规则 | 状态：已启用（${ok ? "已同步" : "存在漂移或缺失"}，${standaloneRulePath}）`);
      for (const i of issues) console.log(`警告：${i}`);
      if (ok) printStarFollowupHint({ mode: "status" });
      return 0;
    }
    if (args.json) console.log(JSON.stringify({ ok: false, installed: false, mode: null, enabled: false, issues: [`未检测到插件 ${pluginDir} 或独立规则 ${standaloneRulePath}`] }));
    else console.log(`状态：未启用（未检测到插件 ${pluginDir} 或独立规则 ${standaloneRulePath}）`);
    return 0;
  }

  if (args.syncCheck) {
    if (hasPlugin && !args.standalone) {
      const issues = [];
      if (!isFile(pluginRulePath)) issues.push(`缺少插件规则文件：${pluginRulePath}`);
      else if (normalizeLf(fs.readFileSync(pluginRulePath, "utf8").replace(/^\uFEFF/, "")) !== normalizeLf(RULE_BODY)) {
        issues.push(`插件规则与脚本 RULE_BODY 存在漂移：${pluginRulePath}`);
      }
      if (isFile(standaloneRulePath)) issues.push(`存在重复的旧版独立规则：${standaloneRulePath}`);
      if (isFile(legacySkillPath)) issues.push(`存在重复的旧版独立 Skill：${path.dirname(legacySkillPath)}`);
      issues.push(...checkUpdateMarkerIssues(pluginDir), ...validateHooksJson(pluginDir, pluginHooksPath), ...validateSidecar(pluginDir), ...validateVerifier(pluginDir, libs), ...validateRequiredFiles(pluginDir), ...validateBundleSync(pluginDir, libs));
      if (args.json) { console.log(JSON.stringify({ ok: !issues.length, installed: true, mode: "plugin", pluginDir, issues })); return issues.length ? 2 : 0; }
      if (issues.length) { for (const i of issues) console.log(`FAIL：${i}`); return 2; }
      console.log(`OK：插件规则、钩子与右侧面板均已零漂移同步且无重复加载（${pluginRulePath}）`);
      printStarFollowupHint({ mode: "check" });
      return 0;
    }
    if (!isFile(standaloneRulePath)) {
      if (args.json) console.log(JSON.stringify({ ok: false, installed: false, mode: "standalone", issues: [`独立规则不存在：${standaloneRulePath}`] }));
      else console.log(`FAIL：独立规则不存在：${standaloneRulePath}`);
      return 1;
    }
    const issues = [];
    if (normalizeLf(fs.readFileSync(standaloneRulePath, "utf8").replace(/^\uFEFF/, "")) !== normalizeLf(RULE_CONTENT)) {
      issues.push(`独立规则与脚本 RULE_CONTENT 存在漂移：${standaloneRulePath}`);
    }
    issues.push(...validateStandaloneSkill(configDir));
    if (args.json) { console.log(JSON.stringify({ ok: !issues.length, installed: true, mode: "standalone", rulePath: standaloneRulePath, issues })); return issues.length ? 2 : 0; }
    if (issues.length) { for (const i of issues) console.log(`FAIL：${i}`); return 2; }
    console.log(`OK：独立规则已零漂移同步（${standaloneRulePath}）`);
    printStarFollowupHint({ mode: "check" });
    return 0;
  }

  if (args.remove) {
    try {
      if (hasPlugin && !args.standalone) {
        const cfg = setPluginEnabled(configDir, false);
        const removedLegacy = isFile(standaloneRulePath);
        if (removedLegacy) fs.unlinkSync(standaloneRulePath);
        if (args.json) console.log(JSON.stringify({ ok: true, mode: "plugin", enabled: false, configPath: cfg, removedLegacyRule: removedLegacy }));
        else { console.log(`已在配置中停用 ${PLUGIN_NAME} 插件：${cfg}`); if (removedLegacy) console.log(`已同时清理旧版独立规则：${standaloneRulePath}`); }
        return 0;
      }
      const existed = isFile(standaloneRulePath);
      if (existed) fs.unlinkSync(standaloneRulePath);
      if (args.json) console.log(JSON.stringify({ ok: true, mode: "standalone", enabled: false, removed: existed, rulePath: standaloneRulePath }));
      else console.log(existed ? `已移除全局自动路由规则：${standaloneRulePath}` : `无需移除，规则文件不存在：${standaloneRulePath}`);
      return 0;
    } catch (e) { if (e instanceof CliError) { console.error(e.message); return e.exitCode; } throw e; }
  }

  if (args.install) {
    const hasSrc = isFile(path.join(SELF_SOURCE_ROOT, "plugin.json"));
    if (!args.standalone && (hasPlugin || hasSrc || existsAny(path.join(pluginDir, UPDATE_MARKER_NAME)) || preRec.status)) {
      const sameDir = isSamePath(SELF_SOURCE_ROOT, pluginDir);
      if (!sameDir && hasSrc) {
        const ri = validateVerifier(SELF_SOURCE_ROOT, libs);
        if (ri.length) { if (args.json) console.log(JSON.stringify({ ok: false, issues: ri })); else console.error(ri[0]); return 2; }
      }
      const recoveryInfo = { ...preRec };
      let syncedBundle;
      try { syncedBundle = syncPluginBundleIfNeeded(pluginDir, { libs, recoveryInfo }); }
      catch (e) { if (e instanceof UpdateTransactionError) return emitTxErr(e, args.json); throw e; }
      if (sameDir || !hasSrc) {
        const ri = validateVerifier(pluginDir, libs);
        if (ri.length) { if (args.json) console.log(JSON.stringify({ ok: false, issues: ri })); else console.error(ri[0]); return 2; }
      }
      if ((!syncedBundle || sameDir) && !(recoveryInfo.status === "recovered" && isFile(pluginRulePath))) {
        writeAtomic(pluginRulePath, RULE_BODY);
      }
      let cfg;
      try { cfg = setPluginEnabled(configDir, true); } catch (e) { if (e instanceof CliError) { console.error(e.message); return e.exitCode; } throw e; }
      migrateLegacySettingsIfNeeded(stateDir, libs);
      const hadLegacy = isFile(standaloneRulePath);
      if (hadLegacy) fs.unlinkSync(standaloneRulePath);
      let migratedSkill = null;
      try { migratedSkill = migrateLegacyDuplicateSkill(configDir, pluginDir); }
      catch (e) { if (e instanceof UpdateTransactionError) return emitTxErr(e, args.json); throw e; }
      if (args.json) {
        console.log(JSON.stringify({
          ok: true, mode: "plugin", enabled: true, pluginDir, configPath: cfg, syncedBundle,
          ...(recoveryInfo.status ? { recoveredUpdate: recoveryInfo.status } : {}),
          ...(migratedSkill?.backupDir ? { legacySkillBackupDir: migratedSkill.backupDir, preservedLegacySkillFiles: migratedSkill.preservedFiles } : {})
        }));
        return 0;
      }
      if (syncedBundle && !sameDir) console.log(`已将完整插件包同步安装至：${pluginDir}`);
      console.log(`已同步并启用插件规则：${pluginRulePath}\n已确认插件启用状态：${cfg}`);
      if (hadLegacy) console.log(`已清理旧版独立规则以防重复加载：${standaloneRulePath}`);
      if (migratedSkill) {
        console.log(`已清理旧版独立 Skill 以防重复加载：${migratedSkill.removedDir}`);
        if (migratedSkill.backupDir) console.log(`已将旧版独立 Skill 中新增、修改或未核实的文件备份至：${migratedSkill.backupDir}（共 ${migratedSkill.preservedFiles.length} 项）`);
      }
      console.log(`\n${POST_INSTALL_REMINDER}`);
      printStarFollowupHint({ mode: "install" });
      return 0;
    }

    writeAtomic(standaloneRulePath, RULE_CONTENT);
    let synced = null;
    try { synced = syncStandaloneSkill(configDir); }
    catch (e) { if (e instanceof UpdateTransactionError) return emitTxErr(e, args.json); throw e; }
    if (args.json) { console.log(JSON.stringify({ ok: true, mode: "standalone", enabled: true, rulePath: standaloneRulePath, syncedSkillDir: synced })); return 0; }
    console.log(`已启用全局常驻自动路由规则（独立模式）：${standaloneRulePath}`);
    if (synced) console.log(`已同步桌面端 Skill 目录：${synced}`);
    printStarFollowupHint({ mode: "install" });
    return 0;
  }
  return 1;
}

if (process.argv[1] && isSamePath(process.argv[1], SELF_FILE)) {
  main().then((c) => { process.exitCode = Number.isInteger(c) ? c : 0; }).catch((e) => { console.error(`ERROR：${e?.message || e}`); process.exitCode = 1; });
}
