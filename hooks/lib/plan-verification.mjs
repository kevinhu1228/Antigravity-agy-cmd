import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { redactBasicSecrets, sanitizeSnippet } from "./common.mjs";
import {
  classifyPlanReply,
  collapseUnquotedWhitespace,
  confirmsPlanReply,
  hasVerifyCommand,
  inspectCustomCheckCommand,
  isPlanRevisionFeedback,
  LEADING_CD_CMD_RE,
  MAX_AUTO_CHAIN_SEGMENTS,
  normalizeCustomSegment,
  parseCdTarget,
  parseCustomCheckSpec,
  peelLeadingCdSegments,
  POP_DIR_SEGMENT_RE,
  splitChainedCommands,
  splitStrictAndChain,
  splitTopLevelByDelims,
  stripLeadingCdAndRedirect,
  stripTrailingStderrRedirect
} from "./command-intent.mjs";
import {
  detectFakeGreenTestCommand,
  detectHardFakeGreenCommand,
  isFilteredTestSubsetCommand
} from "./integrity-guard.mjs";
import {
  allowsTestWeakening,
  canonicalTestFileKey,
  decoded,
  detectTestAssertionWeakening,
  detectTestAssertionWeakeningDetails,
  EXAMPLE,
  extractWholeFileEdit,
  filterTestWeakeningByAppliedFiles,
  inside,
  isTestFilePath,
  matchAppliedFileEntries,
  normalizeRelativeAuditPath,
  normalizeSkipNegations,
  pathKey,
  SOURCE,
  sourceText
} from "./test-audit.mjs";

export {
  allowsTestWeakening,
  classifyPlanReply,
  collapseUnquotedWhitespace,
  confirmsPlanReply,
  detectTestAssertionWeakening,
  detectTestAssertionWeakeningDetails,
  filterTestWeakeningByAppliedFiles,
  inspectCustomCheckCommand,
  isPlanRevisionFeedback,
  isTestFilePath,
  matchAppliedFileEntries,
  normalizeCustomSegment,
  parseCustomCheckSpec,
  pathKey,
  SOURCE,
  splitChainedCommands
};

// Only project-wide commands with unambiguous scope are recognized. Shell chains,
// file filters, workspaces and free-form command output are not evidence.
// Single-package directory flags (`npm --prefix`, `pnpm --dir/-C`, `yarn/bun --cwd`)
// resolve into that package's `runDir` inside `resolveExecutedSegments`.
const NODE_TEST = /^(?:npm(?:\.cmd|\.exe)? (?:t|test|run test)|(?:pnpm|yarn|bun)(?:\.cmd|\.exe)? (?:run )?test)$/i;
const PROJECT_CHECK = /^(?:go test \.\/\.\.\.|cargo test|(?:python3?|py) -m (?:pytest|unittest discover)|pytest|node --test)$/i;
const STATIC_PROJECT_CHECK = /^(?:(?:npx(?:\.cmd|\.exe)?\s+)?tsc(?:\.cmd|\.exe)?\s+--noEmit|go(?:\.exe)?\s+vet\s+\.\/\.\.\.|cargo(?:\.exe)?\s+(?:check|clippy)|(?:npm|pnpm|yarn|bun)(?:\.cmd|\.exe)?\s+run\s+(?:(?:typecheck|lint|build|check|verify)(?:[:_-][A-Za-z0-9_-]+)?|test[:_-][A-Za-z0-9_-]+)|(?:pnpm|yarn|bun)(?:\.cmd|\.exe)?\s+(?:(?:typecheck|lint|build|check|verify)(?:[:_-][A-Za-z0-9_-]+)?|test[:_-][A-Za-z0-9_-]+))$/i;
const PYTHON_PYTEST_TEST = /^(?:(?:(?:python3?|py)(?:\.exe)?\s+(?:-B\s+)?-m\s+pytest)|(?:uv\s+run\s+pytest)|pytest(?:\.exe)?)(?:\s+(?:-q|--quiet|-v|-vv|--verbose|--tb=(?:short|line|no)|-r[a-zA-Z]+))*$/i;
const PYTHON_UNITTEST_TEST = /^(?:python3?|py)(?:\.exe)?\s+(?:-B\s+)?-m\s+unittest(?:\s+discover)?(?:\s+(?:-q|--quiet|-v|-vv|--verbose|-b|--buffer|-c|--catch|-f|--failfast))*$/i;
const GO_FULL_TEST = /^go(?:\.exe)?\s+test(?:\s+(?:-v|-race|-count=1|-short))*\s+\.\/\.\.\.(?:\s+(?:-v|-race|-count=1|-short))*$/i;
const RUST_FULL_TEST = /^cargo(?:\.exe)?\s+test(?:\s+(?:--workspace|--all-targets|--all-features|--quiet|-q|--verbose|-v))*$/i;
export const RUNTIME_CONFIG = /(?:^|[\\/])(?:package\.json|tsconfig(?:\.[\w-]+)?\.json|pyproject\.toml|Cargo\.toml|go\.mod)$/i;
const SKIP_CHECK = /(?:跳过|不用|不要|别|不必|无需|免)(?:再|运行|跑|执行|做|进行|补跑|补)?(?:任何|相关|这些|自动)?(?:测试|验证|检查)|(?:skip|without|do not run|don.t run|no)\s+(?:(?:the|any|running|automated)\s+)*(?:tests?|verification|checks?)\b/i;
const SKIP_REVIEW = /(?:跳过|不用|不要|别|不必|无需)(?:再|调用|安排|启动|做|进行)?(?:独立|额外|子智能体|只读)?(?:复核|审查|审阅|盲审|子智能体)|(?:skip|without|no)\s+(?:(?:the|independent|extra|blind)\s+)*(?:review|subagents?)\b/i;
const SKIP_PRE_PLAN_REVIEW =
  /(?:(?:跳过|不用|不要|别|不必|无需|(?<![回避防减])免)(?:再|调用|安排|启动|做|进行)?(?:(?:这[次轮]?|本[次轮]?)(?:的)?)?(?:(?:写(?:码)?前|事前)(?:的)?)?(?:独立|额外|只读|子智能体)?(?:的)?(?:(?:计划|方案)(?:的)?(?:冷审|盲审|预审|审查|审阅|复核)|冷审|预审))|(?:别|不用|不要|无需|不必)审(?:计划|方案)|\b(?:skip|without|omit)\s+(?:(?:the|this|any|independent|extra|pre[- ]?code|pre[- ]?plan|cold)\s+)*(?:(?:pre[- ]?)?plan|cold)\s*(?:review|audit|check)\b|\bno\s+(?:(?:independent|extra|pre[- ]?code|pre[- ]?plan|cold)\s+)*(?:(?:pre[- ]?)?plan\s+(?:review|audit)|cold\s+(?:review|audit|check))\b|\b(?:do\s+not|don['’]t)\s+(?:cold[- ]?)?review\s+(?:the\s+)?plan\b/i;
const PURE_COMMENT_LINE_RE = /^\s*(?:$|\/\/|\/\*|\*\/|\*(?:\s|$)|<!--|-->|'''|"""|#(?!\[|(?:include|define|ifdef|ifndef|endif|pragma|else|elif|undef)\b|[A-Za-z_$][\w$]*\s*(?:[=;(])))/;
const CODE_STATEMENT_RE =
  /(?:[=;{}()[\]]|^\s*"[^"]+"\s*:|^\s*(?:break|continue|pass|return|raise|yield|debugger|fallthrough)\b\s*(?:(?:\/\/|#).*)?$|^\s*(?:(?:async\s+)?(?:for|with)|if|elif|else|while|try|except|finally|match|case|default)\b[^#\r\n]*:\s*(?:(?:\/\/|#).*)?$|^\s*(?:raise|yield|del|assert|global|nonlocal|await|throw|delete|goto|defer)\s+\S|\b(?:return|import|export|def|function|class|const|let|var|package|func)\s+\S)/;
const MAX_CUSTOM_RECEIPTS = 32;

export function deliveryEventOrder(ev) {
  return {
    stepIdx: Number.isSafeInteger(ev?.stepIdx) && ev.stepIdx >= 0 ? ev.stepIdx : null,
    ts: Number.isFinite(ev?.ts) && ev.ts > 0 ? ev.ts : null,
    sub: ev?.tool === "apply_edits:verify" ? 1 : 0,
    ...(ev?.inlineBatch ? { inlineBatch: ev.inlineBatch } : {})
  };
}

function asDeliveryOrder(order) {
  if (order && typeof order === "object") return order;
  if (!Number.isSafeInteger(order) || order < 0) return null;
  // Older versions stored either a host index or epoch milliseconds * 1000 + log offset.
  // A large legacy time can supply milliseconds only; its log offset is not a causal tie breaker.
  return order >= 1e14
    ? { stepIdx: null, ts: Math.floor(order / 1000), sub: 0 }
    : { stepIdx: order, ts: null, sub: 0 };
}

export function compareDeliveryOrder(left, right) {
  const a = asDeliveryOrder(left);
  const b = asDeliveryOrder(right);
  if (!a || !b) return null;
  if (a.stepIdx != null && b.stepIdx != null) {
    if (a.stepIdx !== b.stepIdx) return Math.sign(a.stepIdx - b.stepIdx);
    if (a.sub !== b.sub) return Math.sign(a.sub - b.sub);
    return a.ts != null && b.ts != null ? Math.sign(a.ts - b.ts) : 0;
  }
  if (a.ts == null || b.ts == null) return null;
  if (a.ts !== b.ts) return Math.sign(a.ts - b.ts);
  if (a.inlineBatch && a.inlineBatch === b.inlineBatch && a.sub !== b.sub) {
    return Math.sign(a.sub - b.sub);
  }
  return null;
}

export function deliveryEditOrders(scope) {
  if (scope?.editOrders?.length) return scope.editOrders;
  const order = asDeliveryOrder(scope?.editOrder ?? scope?.editStep);
  return order ? [order] : [];
}

function sameOrder(a, b) {
  return a.stepIdx === b.stepIdx && a.ts === b.ts && a.sub === b.sub && a.inlineBatch === b.inlineBatch;
}

function dominatesBoundary(kept, dropped) {
  // An indexed future receipt compares host steps; an unindexed one compares clocks.
  // Neither comparison alone can discard an edit needed by the other kind of receipt.
  if ((kept.stepIdx == null) !== (dropped.stepIdx == null)) return false;
  const cmp = compareDeliveryOrder(kept, dropped);
  if (cmp !== 0 && cmp !== 1) return false;
  return kept.stepIdx == null || kept.ts == null || (dropped.ts != null && kept.ts >= dropped.ts);
}

function addEditBoundary(existing, order) {
  if (existing.some(old => sameOrder(order, old) || dominatesBoundary(old, order))) return existing;
  return [...existing.filter(old => !dominatesBoundary(order, old)), order];
}

function receiptCoversEdits(receipt, edits) {
  return receipt && edits.every(edit => {
    const cmp = compareDeliveryOrder(receipt.order ?? receipt.step, edit);
    return cmp === 0 || cmp === 1;
  });
}

// When the relative order of a pass and a failure is unknown, retain the failure.
function receiptFrontier(receipt) {
  if (!receipt) return [];
  const order = asDeliveryOrder(receipt.order ?? receipt.step);
  return order ? [{ order, passed: receipt.passed }, ...(receipt.otherReceipts || [])] : [];
}

function mergeReceipt(current, candidate) {
  const frontier = receiptFrontier(current);
  for (const record of receiptFrontier(candidate)) {
    if (frontier.some(old => {
      const cmp = compareDeliveryOrder(record.order, old.order);
      return cmp === -1 || ((cmp === 0 || sameOrder(record.order, old.order)) && (!old.passed || record.passed));
    })) continue;
    for (let i = frontier.length - 1; i >= 0; i--) {
      const cmp = compareDeliveryOrder(record.order, frontier[i].order);
      if (cmp === 1 || cmp === 0 || sameOrder(record.order, frontier[i].order)) frontier.splice(i, 1);
    }
    frontier.push(record);
  }
  const [first, ...others] = frontier;
  if (!first) return current;
  const merged = { ...candidate, ...first };
  delete merged.step;
  delete merged.otherReceipts;
  if (others.length) merged.otherReceipts = others;
  return merged;
}

function receiptStatus(receipt, edits) {
  const records = receiptFrontier(receipt);
  let passed = false;
  let pendingFailure = false;
  for (const record of records) {
    if (receiptCoversEdits(record, edits)) {
      if (!record.passed) return "failed";
      passed = true;
    } else if (!record.passed && !edits.some(edit => compareDeliveryOrder(edit, record.order) === 1)) {
      pendingFailure = true;
    }
  }
  return passed && !pendingFailure ? "passed" : "pending";
}

export function planPreferences(text) {
  const normalized = normalizeSkipNegations(text);
  return { skipCheck: SKIP_CHECK.test(normalized), skipReview: SKIP_REVIEW.test(normalized) };
}

export function skipsPrePlanReview(text) {
  const stripped = String(text || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\r\n]+`/g, " ");
  const normalized = normalizeSkipNegations(stripped);
  return SKIP_PRE_PLAN_REVIEW.test(normalized) || SKIP_REVIEW.test(normalized);
}

function location(raw, cwd) {
  raw = decoded(raw);
  if (typeof raw !== "string" || !raw.trim() || /[\x00-\x1f]/.test(raw)) return "";
  let value = raw.trim().replace(/^(['"])([\s\S]+)\1$/, "$2");
  if (/^file:\/\//i.test(value)) {
    try {
      value = fileURLToPath(value);
    } catch {
      return "";
    }
  }
  if (path.isAbsolute(value)) return path.resolve(value);
  return cwd && path.isAbsolute(cwd) ? path.resolve(cwd, value) : "";
}

// Compare only the changed lines. This avoids treating unchanged context around
// a comment replacement as executable code, while still recognizing substantive
// code lines that contain URLs, private fields, attributes, or trailing comments.
function changesCodeForDelivery(before, after) {
  if (typeof before !== "string" || typeof after !== "string") return false;
  const oldLines = before.split(/\r?\n/);
  const newLines = after.split(/\r?\n/);
  let first = 0, lastOld = oldLines.length, lastNew = newLines.length;
  while (first < lastOld && first < lastNew && oldLines[first] === newLines[first]) first++;
  while (lastOld > first && lastNew > first && oldLines[lastOld - 1] === newLines[lastNew - 1]) {
    lastOld--; lastNew--;
  }
  const changed = [...oldLines.slice(first, lastOld), ...newLines.slice(first, lastNew)];
  const codeLines = changed.filter(line => !PURE_COMMENT_LINE_RE.test(line));
  return codeLines.some(line => CODE_STATEMENT_RE.test(line));
}

function codePaths(tool, args, allowConfig) {
  const target = args.Path ?? args.path ?? args.TargetFile ?? args.targetFile ?? args.filePath ?? args.AbsolutePath;
  const edits = tool === "apply_edits" ? decoded(args.edits) :
    decoded(args.Edits ?? args.edits ?? args.ReplacementChunks ?? args.replacementChunks ?? [args]);
  if (!Array.isArray(edits)) return [];
  const result = [];
  for (const edit of edits) {
    if (!edit || typeof edit !== "object") continue;
    const file = decoded(tool === "apply_edits" ? edit.path : target);
    if (typeof file !== "string" || !(SOURCE.test(file) || (allowConfig && RUNTIME_CONFIG.test(file))) || EXAMPLE.test(file)) continue;
    const hunks = decoded(edit.hunks) ?? [edit];
    const changed = Array.isArray(hunks) && hunks.some(h => h && changesCodeForDelivery(
      sourceText(h.target ?? h.Target ?? h.TargetContent ?? h.old_text ?? h.oldText ?? h.find),
      sourceText(h.replacement ?? h.Replacement ?? h.ReplacementContent ?? h.new_text ?? h.newText ?? h.replace)
    ));
    const nativeWrite = tool === "write_file" || tool === "write_to_file";
    const whole = tool === "apply_edits" ? extractWholeFileEdit(edit) : null;
    const rawOverwrite = nativeWrite ? decoded(args.Overwrite ?? args.overwrite) : null;
    const wholeContent = nativeWrite
      ? sourceText(args.CodeContent ?? args.Content ?? args.content)
      : whole?.content;
    const wroteCode = typeof wholeContent === "string" && wholeContent.split(/\r?\n/).some(line => changesCodeForDelivery("", line));
    if (changed || wroteCode) {
      // The desktop can say "Created file." even for a whole-file overwrite.
      // This proves a source write for opt-in review, but without a before-image
      // only an explicit create or a substantive hunk can force verification.
      const canRequireCheck =
        changed || (nativeWrite ? rawOverwrite === false : Boolean(whole && !whole.isOverwriteFlag));
      result.push({ file, canRequireCheck });
    }
  }
  return result;
}

export function createFsProbeCache() {
  return {
    dirs: new Map(),
    pkgJson: new Map(),
    deliveryProj: new Map(),
    planProj: new Map()
  };
}

function getDirEntrySet(dir, fsCache = null) {
  const key = pathKey(dir);
  if (fsCache && fsCache.dirs.has(key)) return fsCache.dirs.get(key);
  let set = null;
  try {
    const names = fs.readdirSync(dir);
    set = new Set(process.platform === "win32" ? names.map((n) => n.toLowerCase()) : names);
    if (fsCache) fsCache.dirs.set(key, set);
  } catch {
    // Do not cache transient/permission readdirSync errors as empty directories;
    // callers fall back to direct existsSync probing when dirSet is null.
    set = null;
  }
  return set;
}

function hasDirEntry(dirSet, name, dir = "") {
  if (dirSet) {
    return dirSet.has(process.platform === "win32" ? name.toLowerCase() : name);
  }
  return dir ? fs.existsSync(path.join(dir, name)) : false;
}

function readPackageJsonCached(dir, fsCache = null) {
  const key = pathKey(dir);
  if (fsCache && fsCache.pkgJson.has(key)) return fsCache.pkgJson.get(key);
  let parsed = null;
  const text = readSmallText(path.join(dir, "package.json"), 256 * 1024);
  if (text) {
    try {
      const obj = JSON.parse(text);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) parsed = obj;
    } catch {}
  }
  if (fsCache) fsCache.pkgJson.set(key, parsed);
  return parsed;
}

// Walk ancestors of this edit only, stopping at its workspace or nearest package
// boundary. The Hook never executes project code and does no repository scan.
function projectFor(dir, root, cache, fsCache = null) {
  const cacheKey = `${pathKey(dir)}\0${pathKey(root)}`;
  if (cache.has(cacheKey)) return cache.get(cacheKey);
  let found = null;
  for (let current = dir; inside(root, current); current = path.dirname(current)) {
    const dirSet = getDirEntrySet(current, fsCache);
    if (hasDirEntry(dirSet, "package.json", current)) {
      found = { scope: current, command: "" };
      const json = readPackageJsonCached(current, fsCache);
      const script = json?.scripts?.test;
      if (typeof script === "string" && script.trim() && !/^(?:echo\b|exit\b|true\b)/i.test(script.trim())) {
        const pm = /^(pnpm|yarn|bun)@/.exec(json.packageManager)?.[1] ?? "npm";
        found.command = pm + " test";
      }
      break;
    }
    if (
      hasDirEntry(dirSet, "go.mod", current) ||
      hasDirEntry(dirSet, "Cargo.toml", current) ||
      hasDirEntry(dirSet, "pyproject.toml", current) ||
      hasDirEntry(dirSet, "setup.cfg", current)
    ) {
      found = { scope: current, command: "" };
      break;
    }
    if (pathKey(current) === pathKey(root) || path.dirname(current) === current) break;
  }
  cache.set(cacheKey, found);
  return found;
}

function normalizeSingleCheckCommand(cmd) {
  const normalized = String(cmd || "").trim().replace(/[ \t]+/g, " ");
  if (!normalized) return "";
  if (NODE_TEST.test(normalized)) return "npm test";
  if (PROJECT_CHECK.test(normalized)) return normalized;
  if (!STATIC_PROJECT_CHECK.test(normalized)) return "";
  if (/^(?:npx(?:\.cmd|\.exe)?\s+)?tsc(?:\.cmd|\.exe)?\s+--noEmit$/i.test(normalized)) return "tsc --noEmit";
  if (/^go(?:\.exe)?\s+vet\s+\.\/\.\.\.$/i.test(normalized)) return "go vet ./...";
  const cargoMatch = /^cargo(?:\.exe)?\s+(check|clippy)$/i.exec(normalized);
  if (cargoMatch) return `cargo ${cargoMatch[1].toLowerCase()}`;
  const scriptMatch = /^(?:npm|pnpm|yarn|bun)(?:\.cmd|\.exe)?\s+(?:run\s+)?((?:typecheck|lint|build|check|verify)(?:[:_-][A-Za-z0-9_-]+)?|test[:_-][A-Za-z0-9_-]+)$/i.exec(normalized);
  if (scriptMatch) return `npm run ${scriptMatch[1].toLowerCase()}`;
  return "";
}

function checkCommand(cmd) {
  cmd = decoded(cmd);
  if (typeof cmd !== "string") return "";
  const normalized = cmd.trim().replace(/[ \t]+/g, " ");
  const single = normalizeSingleCheckCommand(normalized);
  if (single) return single;
  const parts = splitStrictAndChain(normalized);
  if (!parts || parts.length < 2 || parts.length > 4) return "";
  const normParts = [];
  for (const part of parts) {
    if (parseCdTarget(part) !== null) return "";
    const norm = normalizeSingleCheckCommand(stripTrailingStderrRedirect(part));
    if (!norm) return "";
    normParts.push(norm);
  }
  return normParts.join(" && ");
}

// An explicitly named project-wide check in the user's request or the host's
// approved plan can apply to the one known workspace root. Never execute or
// re-inject arbitrary text from the plan.
export function requestedProjectCheck(text, roots) {
  if (!Array.isArray(roots) || roots.length !== 1 || !location(roots[0])) return null;
  const matches = String(text || "").matchAll(/(?:`([^\r\n`]{1,64})`|(?:验证|测试命令|验收命令|运行|run|verify with|validation)\s*[:：]?\s*([^\n。，；;`]{1,64})|\b((?:npm|pnpm|yarn|bun)\s+run\s+(?:(?:typecheck|lint|build|check|verify)(?:[:_-][A-Za-z0-9_-]+)?|test[:_-][A-Za-z0-9_-]+))\b)/gi);
  const cmds = [...new Set([...matches].map(m => (m[1] ?? m[2] ?? m[3]).trim().replace(/[.!]$/, "").replace(/[ \t]+/g, " ")).filter(checkCommand))];
  return cmds.length === 1 ? { scope: location(roots[0]), command: cmds[0] } : null;
}

function recordEditedFile(files, file, rawFile, scope, pkg) {
  const key = canonicalTestFileKey(file);
  if (files.some(item => item.key === key)) return;
  if (files.length < 33) files.push({ key, path: normalizeRelativeAuditPath(rawFile), scope, pkg });
}

function fileEvidence(tool, files, ignored = []) {
  if (tool !== "apply_edits") return {};
  return {
    editedFiles: files.slice(0, 32),
    ...(files.length > 32 ? { filesTruncated: true } : {}),
    ...(ignored.length ? { ignoredFiles: ignored.slice(0, 32) } : {})
  };
}

function collectIgnoredSourceFiles(args, cwd, findRoot, recorded) {
  const edits = decoded(args.edits);
  if (!Array.isArray(edits)) return [];
  const seen = new Set(recorded.map(item => item.key));
  const ignored = [];
  for (const edit of edits) {
    if (!edit || typeof edit !== "object") continue;
    const rawFile = decoded(edit.path);
    if (typeof rawFile !== "string" || !(SOURCE.test(rawFile) || RUNTIME_CONFIG.test(rawFile))) continue;
    const file = location(rawFile, cwd);
    const root = file && findRoot(file);
    if (!root || EXAMPLE.test(path.relative(root, file))) continue;
    const key = canonicalTestFileKey(file);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (ignored.length < 32) ignored.push({ key, path: normalizeRelativeAuditPath(rawFile) });
  }
  return ignored;
}

export function resolveToolWorkspaceContext(args, payload, { fallbackToHostCwd = false } = {}) {
  const hostCwd = location(payload.cwd);
  const rawRoots = payload.workspacePaths ?? payload.workspace_paths;
  const roots =
    rawRoots !== undefined
      ? decoded(rawRoots)
      : fallbackToHostCwd && hostCwd
        ? [hostCwd]
        : [];
  if (!Array.isArray(roots)) return null;
  const workspace = roots.map(r => location(r)).filter(Boolean);
  if (!workspace.length) return null;
  const fallbackCwd = hostCwd || workspace[0] || "";
  const explicitCwd = location(args.Cwd ?? args.cwd ?? "", "");
  const cwdAmbiguous = !hostCwd && !explicitCwd && workspace.length > 1;
  const cwd = location(args.Cwd ?? args.cwd ?? fallbackCwd, fallbackCwd);
  const findRoot = f => workspace.filter(r => inside(r, f)).sort((a, b) => b.length - a.length)[0];
  return { workspace, cwd, findRoot, cwdAmbiguous };
}

export function normalizeRunChecksLabel(raw) {
  return String(raw || "")
    .replace(/\s+\(\d+(?:\.\d+)?m?s\)\s*$/i, "")
    .replace(/\s+(?:\(|\[)?exit(?:\s+code)?\s*=?\s*\d+(?:\)|\])?\s*$/i, "")
    .replace(/\s*[—–-]\s*(?:exit\s+\d+|ok|passed|failed)\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 64)
    .toLowerCase();
}

function extractToolCommandEntries(tool, args, command, cwd) {
  const rawEntries = [];
  if (tool === "run_command" && command) {
    rawEntries.push({ raw: command, runDir: cwd });
  }
  const items = decoded(args.commands);
  if (tool === "run_checks" && Array.isArray(items)) {
    for (const item of items) {
      const itemCmd = typeof item === "string" ? item : item?.command;
      if (!itemCmd) continue;
      const itemDir = item?.cwd || item?.Cwd ? location(item.cwd ?? item.Cwd, cwd) : cwd;
      const rawName = typeof item === "object" && item && typeof item.name === "string" ? item.name.trim() : "";
      const checkLabel = normalizeRunChecksLabel(rawName || itemCmd);
      rawEntries.push({ raw: itemCmd, runDir: itemDir, checkLabel, fromRunChecks: true });
    }
  }
  if (tool === "apply_edits" && args.verify) {
    const verifyCmd = typeof args.verify === "string" ? args.verify : args.verify.command;
    if (verifyCmd) {
      const verifyDir = args.verify.cwd ? location(args.verify.cwd, cwd) : cwd;
      rawEntries.push({ raw: verifyCmd, runDir: verifyDir });
    }
  }
  return rawEntries;
}

function extractCommandDirFlag(rawCmd) {
  const s = String(rawCmd || "").trim();
  if (!s) return "";
  const pkgFlag = s.match(
    /^(?:npm|pnpm|yarn|bun)(?:\.cmd|\.exe)?\s+(?:[^&|;]*?\s)?(?:--prefix|--dir|--cwd|-C)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s&|;]+))/i
  );
  if (pkgFlag) {
    return pkgFlag[1] || pkgFlag[2] || pkgFlag[3] || "";
  }
  const cargoManifest = s.match(
    /^cargo(?:\.exe)?\s+(?:[^&|;]*?\s)?--manifest-path(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s&|;]+))/i
  );
  if (cargoManifest) {
    const mp = cargoManifest[1] || cargoManifest[2] || cargoManifest[3] || "";
    return mp ? path.dirname(mp) : "";
  }
  return "";
}

const DIRECT_TEST_RUNNER_RE =
  /^(?:(?:node|tsx)(?:\.exe|\.cmd)?\s+(?:[^\s;&|]+\s+)*--test\b|(?:npx|pnpx|bunx)(?:\.cmd|\.exe)?\s+(?:--yes\s+|-y\s+)?(?:vitest|jest|mocha|ava|playwright|cypress)(?:\.cmd|\.exe)?\b|(?:python3?|py)(?:\.exe)?\s+(?:-B\s+)?-m\s+pytest\b|uv(?:\.exe)?\s+run\s+(?:pytest|python3?\s+-m\s+pytest)\b|(?:bun|deno)(?:\.exe)?\s+test\b|(?:vitest|jest|pytest|mocha|ava|playwright|cypress|rspec|phpunit)(?:\.cmd|\.exe)?\b)/i;

const RUNNER_VALUE_FLAGS = new Set([
  "-k",
  "-t",
  "-g",
  "-m",
  "-c",
  "-n",
  "-o",
  "-r",
  "-p",
  "--config",
  "--test-name-pattern",
  "--test-reporter",
  "--test-reporter-destination",
  "--test-concurrency",
  "--test-shard",
  "--grep",
  "--filter",
  "--project",
  "--reporter",
  "--max-workers",
  "--tb",
  "--rootdir",
  "--import",
  "--require",
  "--loader",
  "--conditions",
  "--env-file",
  "--tsconfig"
]);

function tokenizeShellArgsSimple(cmd) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(cmd)) !== null) {
    const tok = m[1] ?? m[2] ?? m[3] ?? "";
    if (tok) out.push(tok);
  }
  return out;
}

/**
 * When a direct test runner (`node --test`, `pytest`, `vitest`, `jest`, etc.) is invoked
 * from a multi-repo workspace root with explicit test file/directory arguments that ALL
 * resolve inside the exact same subrepo/package directory, infer that package directory
 * as the verification scope so a subsequent full-suite pass (`npm --prefix <pkg> test`)
 * cleanly clears the earlier failure (and red-phase locks stay scoped to that subrepo).
 */
function inferTargetPackageDirFromCommandArgs(rawCmd, baseDir, roots = [], fsCache = null) {
  const cleaned = stripTrailingStderrRedirect(stripLeadingCdAndRedirect(String(rawCmd || ""))).trim();
  if (!cleaned || !baseDir || !DIRECT_TEST_RUNNER_RE.test(cleaned)) return "";
  const tokens = tokenizeShellArgsSimple(cleaned);
  if (tokens.length < 2) return "";

  // Skip leading runner + subcommand words (`node --test`, `npx vitest run`, `python -m pytest`, `uv run pytest`, `bun test`, etc.)
  let startIdx = 1;
  const head = tokens[0].replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();
  if (head === "node" || head === "tsx") {
    const testFlagIdx = tokens.findIndex((t, idx) => idx > 0 && t === "--test");
    if (testFlagIdx < 0) return "";
    startIdx = testFlagIdx + 1;
  } else if (head === "npx" || head === "pnpx" || head === "bunx") {
    while (startIdx < tokens.length && (tokens[startIdx] === "--yes" || tokens[startIdx] === "-y")) startIdx += 1;
    startIdx += 1; // runner name
    if (startIdx < tokens.length && /^(?:run|test)$/i.test(tokens[startIdx])) startIdx += 1;
  } else if (head === "python" || head === "python3" || head === "py") {
    const mIdx = tokens.findIndex((t, idx) => idx > 0 && t === "-m");
    if (mIdx < 0 || mIdx + 1 >= tokens.length) return "";
    startIdx = mIdx + 2;
  } else if (head === "uv") {
    const pIdx = tokens.findIndex((t, idx) => idx > 0 && /^pytest$/i.test(t));
    if (pIdx < 0) return "";
    startIdx = pIdx + 1;
  } else if (head === "bun" || head === "deno") {
    startIdx = 2; // skip `test`
  } else if (startIdx < tokens.length && /^(?:run|test)$/i.test(tokens[startIdx])) {
    startIdx += 1;
  }

  const findRoot = (f) =>
    roots.filter((r) => inside(r, f)).sort((a, b) => b.length - a.length)[0] ||
    (inside(baseDir, f) ? baseDir : "");

  const scopeByKey = new Map();
  let pathArgCount = 0;

  for (let i = startIdx; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) continue;
    if (tok === "--") continue;
    if (tok.startsWith("-")) {
      const lower = tok.toLowerCase();
      if (!lower.includes("=") && RUNNER_VALUE_FLAGS.has(lower)) {
        i += 1;
      }
      continue;
    }
    // Strip pytest nodeid (`file.py::TestCls::test_fn`) or line suffix (`file.spec.ts:42`)
    let cand = tok;
    const nodeIdIdx = cand.indexOf("::");
    if (nodeIdIdx >= 0) cand = cand.slice(0, nodeIdIdx);
    cand = cand.replace(/:\d+(?::\d+)?$/, "");
    if (!cand || /[*?$%`<>|;]/.test(cand)) return "";
    if (!/[\\/]/.test(cand) && !/\.(?:[cm]?[jt]sx?|py|rb|php|go|rs)$/i.test(cand)) {
      continue;
    }
    const absTarget = location(cand, baseDir);
    if (!absTarget) return "";
    const root = findRoot(absTarget);
    if (!root) return "";
    let probeDir = path.dirname(absTarget);
    try {
      if (fs.existsSync(absTarget) && fs.statSync(absTarget).isDirectory()) {
        probeDir = absTarget;
      }
    } catch {}
    const pkg = detectDeliveryProject(probeDir, root, fsCache?.deliveryProj, "", fsCache);
    if (!pkg?.scope) return "";
    pathArgCount += 1;
    scopeByKey.set(pathKey(pkg.scope), pkg.scope);
    if (scopeByKey.size > 1) return "";
  }

  return pathArgCount > 0 && scopeByKey.size === 1 ? [...scopeByKey.values()][0] : "";
}

export function resolveCommandPackageDir(rawCmd, rawDir = "", fallbackCwd = "", workspaceRoots = [], fsCache = null) {
  const roots = Array.isArray(workspaceRoots)
    ? workspaceRoots.map((r) => location(r)).filter(Boolean)
    : [];
  const baseCwd = location(fallbackCwd) || roots[0] || "";
  let absDir = location(rawDir, baseCwd) || baseCwd;
  let effectiveSegRaw = rawCmd;
  if (rawCmd && absDir) {
    const segs = resolveExecutedSegments(rawCmd, absDir);
    if (segs.length === 1 && segs[0]?.runDir) {
      absDir = segs[0].runDir;
      effectiveSegRaw = segs[0].raw;
    } else if (segs.length > 1) {
      const resolvedSegDirs = segs
        .map((s) => {
          const base = s.runDir || absDir;
          if (!base) return "";
          if (s.raw && !extractCommandDirFlag(s.raw)) {
            const inferred = inferTargetPackageDirFromCommandArgs(s.raw, base, roots, fsCache);
            if (inferred) return inferred;
          }
          return base;
        })
        .filter(Boolean);
      const dirs = new Set(resolvedSegDirs.map((d) => pathKey(d)));
      if (dirs.size === 1 && resolvedSegDirs[0]) {
        absDir = resolvedSegDirs[0];
      }
    } else {
      const peeled = peelLeadingCdSegments(rawCmd, absDir);
      if (!peeled.unsafe && peeled.peeled > 0 && peeled.dir) {
        absDir = peeled.dir;
        effectiveSegRaw = peeled.rest || rawCmd;
      }
    }
  }
  let hasExplicitDirFlag = false;
  if (effectiveSegRaw && absDir) {
    const flagDir = extractCommandDirFlag(effectiveSegRaw);
    if (flagDir) {
      const resolvedFlagDir = location(flagDir, absDir);
      if (resolvedFlagDir) {
        absDir = resolvedFlagDir;
        hasExplicitDirFlag = true;
      }
    }
  }
  if (effectiveSegRaw && absDir && !hasExplicitDirFlag) {
    const inferredFromArgs = inferTargetPackageDirFromCommandArgs(effectiveSegRaw, absDir, roots, fsCache);
    if (inferredFromArgs) {
      return inferredFromArgs;
    }
  }
  if (absDir) {
    const findRoot = (f) => roots.filter((r) => inside(r, f)).sort((a, b) => b.length - a.length)[0];
    const root = findRoot(absDir) || (baseCwd && inside(baseCwd, absDir) ? baseCwd : "");
    if (root) {
      const pkg = detectDeliveryProject(absDir, root, fsCache?.deliveryProj, "", fsCache);
      if (pkg?.scope) return pkg.scope;
    }
  }
  return absDir || rawDir || "";
}

// Bind scope at dispatch time (background checks may finish after later edits).
// Keep no source snippets or arbitrarily user-supplied shell strings on disk.
export function planToolEvidence(plan, tool, args, payload, command, fsCache = null) {
  if (!plan?.key) return null;
  const ctx = resolveToolWorkspaceContext(args, payload, { fallbackToHostCwd: false });
  if (!ctx) return null;
  const { cwd, findRoot, cwdAmbiguous } = ctx;
  const effectiveCwd = cwdAmbiguous ? "" : cwd;
  const localCache = fsCache || createFsProbeCache();
  const packages = localCache.planProj;
  let wroteSource = false;
  const edited = new Map();
  const files = [];
  for (const edit of codePaths(tool, args, Boolean(plan.requested))) {
    const file = location(edit.file, effectiveCwd);
    const root = file && findRoot(file);
    if (!root || EXAMPLE.test(path.relative(root, file))) continue;
    const detected = projectFor(path.dirname(file), root, packages, localCache);
    const requested = plan.requested && pathKey(plan.requested.scope) === pathKey(detected?.scope ?? root) ? plan.requested : null;
    if (RUNTIME_CONFIG.test(file) && !requested) continue;
    wroteSource = true;
    const pkg = requested ?? detected;
    if (pkg && edit.canRequireCheck) edited.set(pathKey(pkg.scope), pkg);
    if (tool === "apply_edits") recordEditedFile(files, file, edit.file, pkg?.scope || root, edit.canRequireCheck ? pkg : null);
  }

  const rawEntries = extractToolCommandEntries(tool, args, command, effectiveCwd);

  let checked = null;
  const checkedSegments = [];
  const multiEntry = rawEntries.length > 1;
  if (rawEntries.length === 1) {
    const singleEntry = rawEntries[0];
    const check = !detectFakeGreenTestCommand(singleEntry.raw) ? checkCommand(singleEntry.raw) : "";
    const checkRoot = check && singleEntry.runDir && findRoot(singleEntry.runDir);
    const pkg = checkRoot && (projectFor(singleEntry.runDir, checkRoot, packages, localCache) ??
      (pathKey(singleEntry.runDir) === pathKey(plan.requested?.scope) ? plan.requested : null));
    if (pkg && pathKey(pkg.scope) === pathKey(singleEntry.runDir)) {
      checked = { scope: pkg.scope, command: check };
    }
  }

  const seenPlanSegs = new Set();
  for (const entry of rawEntries) {
    const resolvedSegs = resolveExecutedSegments(entry.raw, entry.runDir);
    if (!resolvedSegs.length) continue;
    const isChain = multiEntry || resolvedSegs.length > 1;
    for (const seg of resolvedSegs) {
      if (detectFakeGreenTestCommand(seg.raw)) continue;
      const norm = normalizeSingleCheckCommand(seg.raw);
      if (!norm || !seg.runDir) continue;
      const checkRoot = findRoot(seg.runDir);
      if (!checkRoot) continue;
      const pkg = projectFor(seg.runDir, checkRoot, packages, localCache) ??
        (pathKey(seg.runDir) === pathKey(plan.requested?.scope) ? plan.requested : null);
      if (!pkg || pathKey(pkg.scope) !== pathKey(seg.runDir)) continue;
      const dedupKey = `${pathKey(pkg.scope)}\0${norm}\0${isChain ? 1 : 0}`;
      if (seenPlanSegs.has(dedupKey)) continue;
      seenPlanSegs.add(dedupKey);
      checkedSegments.push({ scope: pkg.scope, command: norm, ...(isChain ? { isChain: true } : {}) });
    }
  }
  if (!checked && checkedSegments.length === 1 && !checkedSegments[0].isChain) {
    checked = { scope: checkedSegments[0].scope, command: checkedSegments[0].command };
  }

  const ignored = tool === "apply_edits" && wroteSource ? collectIgnoredSourceFiles(args, effectiveCwd, findRoot, files) : [];
  return wroteSource || checked || checkedSegments.length > 0
    ? {
        key: plan.key,
        wroteSource,
        edited: [...edited.values()],
        ...fileEvidence(tool, files, ignored),
        checked,
        ...(checkedSegments.length > 0 ? { checkedSegments } : {})
      }
    : null;
}

function normalizePlanScopes(rawScopes) {
  const out = {};
  for (const [rawDir, rawScope] of Object.entries(rawScopes ?? {})) {
    if (!rawScope || typeof rawScope !== "object") continue;
    const sKey = pathKey(rawDir);
    const prev = out[sKey];
    if (!prev) {
      out[sKey] = { ...rawScope, dir: rawScope.dir || rawDir, ...(rawScope.checks ? { checks: { ...rawScope.checks } } : {}) };
      continue;
    }
    const merged = { ...prev, dir: prev.dir || rawScope.dir || rawDir };
    if (rawScope.editStep !== undefined && (merged.editStep === undefined || rawScope.editStep >= merged.editStep)) {
      merged.editStep = rawScope.editStep;
      if (rawScope.declared) merged.declared = rawScope.declared;
    }
    if (!merged.declared && rawScope.declared) merged.declared = rawScope.declared;
    if (rawScope.checks) {
      merged.checks = { ...(merged.checks || {}) };
      for (const [cmd, r] of Object.entries(rawScope.checks)) {
        const cur = merged.checks[cmd];
        const curIsCarried = Boolean(cur && cur.passed === false && cur.carriedAcrossCompact === true);
        const rIsCarried = Boolean(r && r.passed === false && r.carriedAcrossCompact === true);
        if (!cur || r.step > cur.step || (r.step === cur.step && curIsCarried && !rIsCarried)) {
          merged.checks[cmd] = { ...r, known: Boolean(r.known || cur?.known) };
        } else if (r.step === cur.step && !(rIsCarried && !curIsCarried)) {
          // Same-step fail-wins (matches Go internal/verification/plan.go:30): never let event order hide a failure.
          merged.checks[cmd] = {
            ...cur,
            step: r.step,
            passed: Boolean(cur.passed && r.passed),
            known: Boolean(cur.known || r.known)
          };
        }
      }
    }
    out[sKey] = merged;
  }
  return out;
}

// Store one edit watermark and the most recent terminal result per package.
// Replay is idempotent, including after the JSONL tail has been compacted.
export function advancePlan(plan, events) {
  if (!plan) return plan;
  const next = { ...plan, scopes: normalizePlanScopes(plan.scopes) };
  const recordPlanCheck = (dir, command, step, failed) => {
    const sKey = pathKey(dir);
    const scope = { ...next.scopes[sKey], dir: next.scopes[sKey]?.dir || dir };
    // Project-wide npm test from multiple managers has one semantic key.
    const receipt = scope.checks?.[command];
    // Matches Go internal/verification/plan.go:30: a failure carried across /compact at watermark 0
    // is superseded by a fresh post-compaction result at step 0, while same-step failures still win.
    const carriedFailure = Boolean(receipt && receipt.passed === false && receipt.carriedAcrossCompact === true);
    if (!receipt || step > receipt.step || (step === receipt.step && carriedFailure)) {
      scope.checks = { ...scope.checks, [command]: { step, passed: !failed, known: !failed || receipt?.known === true } };
      next.scopes[sKey] = scope;
    } else if (step === receipt.step) {
      scope.checks = {
        ...scope.checks,
        [command]: {
          step,
          passed: Boolean(receipt.passed && !failed),
          known: Boolean(receipt.known || !failed)
        }
      };
      next.scopes[sKey] = scope;
    }
  };
  for (const ev of events) {
    const data = ev.planEvidence;
    if (data?.key !== plan.key || ev.pending || ev.backgroundRunning) continue;
    if (ev.kind === "edit") updateUnattributedWrites(next, data, ev);
    const step = Number.isSafeInteger(ev.stepIdx) && ev.stepIdx >= 0 ? ev.stepIdx : null;
    if (step === null) continue;
    if (ev.kind === "edit" && ev.applied && !ev.failed && !ev.hasArtifactMeta && !ev.looksLikePlanPath && data.wroteSource) {
      next.wroteSource = true;
      for (const ed of data.edited) {
        const sKey = pathKey(ed.scope);
        const scope = { ...next.scopes[sKey], dir: next.scopes[sKey]?.dir || ed.scope };
        if (scope.editStep === undefined || step >= scope.editStep) {
          scope.editStep = step;
          scope.declared = ed.command;
          next.scopes[sKey] = scope;
        }
      }
    }
    if (ev.kind === "cmd" && ev.terminal && !ev.isFakeGreen) {
      if (data.checked) {
        const { scope: dir, command } = data.checked;
        recordPlanCheck(dir, command, step, ev.failed);
      }
      if (Array.isArray(data.checkedSegments)) {
        for (const seg of data.checkedSegments) {
          if (!seg?.scope || !seg?.command) continue;
          // Failure short-circuit in a multi-segment chain cannot prove which segment passed.
          if (seg.isChain && ev.failed) continue;
          recordPlanCheck(seg.scope, seg.command, step, ev.failed);
        }
      }
    }
  }
  return JSON.stringify(next) === JSON.stringify(plan) ? plan : next;
}

export function pendingPlanChecks(plan) {
  const pending = [];
  const normalizedScopes = normalizePlanScopes(plan?.scopes);
  for (const [sKey, scope] of Object.entries(normalizedScopes)) {
    if (scope.editStep === undefined) continue;
    const dir = scope.dir || sKey;
    const receipts = scope.checks ?? {};
    const command = scope.declared || Object.keys(receipts).find(cmd => receipts[cmd].known);
    if (!command) continue;
    const fullKey = checkCommand(command);
    const fullReceipt = receipts[fullKey];
    if (fullReceipt && fullReceipt.step >= scope.editStep && fullReceipt.passed) {
      continue;
    }
    const chainParts = fullKey && fullKey.includes(" && ") ? fullKey.split(" && ") : null;
    if (chainParts && chainParts.length > 1) {
      const minStep =
        fullReceipt && !fullReceipt.passed && fullReceipt.step >= scope.editStep
          ? fullReceipt.step
          : scope.editStep;
      const missing = [];
      let anyFailed = false;
      for (const part of chainParts) {
        const r = receipts[part];
        if (r && r.step >= minStep) {
          if (!r.passed) {
            anyFailed = true;
            missing.push(part);
          }
        } else {
          missing.push(part);
        }
      }
      if (missing.length === 0) continue;
      pending.push({
        dir,
        command: missing.length === chainParts.length ? command : missing.join(" && "),
        failed: anyFailed || Boolean(fullReceipt && fullReceipt.step >= scope.editStep && !fullReceipt.passed)
      });
      continue;
    }
    if (fullReceipt && fullReceipt.step >= scope.editStep) {
      if (!fullReceipt.passed) pending.push({ dir, command, failed: true });
      continue;
    }
    pending.push({ dir, command, failed: false });
  }
  return pending;
}

// ============================================================================
// Delivery Test Gate (opt-in, all tiers, all substantive source-edit turns)
// ============================================================================

function readSmallText(filePath, maxBytes = 256 * 1024) {
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.size > maxBytes) return "";
    return fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  } catch {
    return "";
  }
}

function hasTestsDir(dir, dirSet = null) {
  for (const name of ["tests", "test"]) {
    if (dirSet && !hasDirEntry(dirSet, name)) continue;
    try {
      if (fs.statSync(path.join(dir, name)).isDirectory()) return true;
    } catch {}
  }
  return false;
}

function hasGoTestFiles(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).some(e => e.isFile() && /_test\.go$/i.test(e.name));
  } catch {
    return false;
  }
}

function unwrapSegmentPackageDirFlag(cleanSeg, curDir) {
  const m = cleanSeg.match(
    /^((?:npm|pnpm|yarn|bun)(?:\.cmd|\.exe)?)\s+(?:--prefix|--dir|--cwd|-C)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s&|;]+))\s+(.+)$/i
  );
  if (!m) return { raw: cleanSeg, runDir: curDir };
  const bin = m[1];
  const flagDir = m[2] || m[3] || m[4] || "";
  const rest = m[5].trim();
  if (!flagDir || !rest || /(?:^|\s)(?:--workspaces?|-ws?|--filter)(?:=|\s|$)/i.test(rest)) {
    return { raw: cleanSeg, runDir: curDir };
  }
  const targetDir = location(flagDir, curDir);
  if (!targetDir) return { raw: cleanSeg, runDir: curDir };
  return { raw: `${bin} ${rest}`, runDir: targetDir };
}

/**
 * Walk `&&` (and cd `;`) segments sequentially, resolving `cd`/`pushd`/`Set-Location`
 * and single-package directory flags (`--prefix`/`--dir`/`--cwd`/`-C`) into each
 * executable segment's true `runDir` so neither leading nor mid-chain targeting
 * can misattribute a check to the wrong package.
 */
export function resolveExecutedSegments(rawCmd, initialDir) {
  const parts = splitStrictAndChain(rawCmd, {
    allowPowerShellFailFast: true,
    allowSafePreVerifySetup: true
  });
  if (!parts || !parts.length) return [];
  let curDir = initialDir;
  const dirStack = [];
  const resolved = [];
  for (const part of parts) {
    if (POP_DIR_SEGMENT_RE.test(part.trim())) {
      if (dirStack.length === 0) return [];
      curDir = dirStack.pop();
      continue;
    }
    const cdTarget = parseCdTarget(part);
    if (cdTarget === undefined) return [];
    if (cdTarget !== null) {
      const nextDir = location(cdTarget, curDir);
      if (!nextDir) return [];
      if (/^(?:pushd|Push-Location)\b/i.test(part.trim())) {
        dirStack.push(curDir);
      }
      curDir = nextDir;
      continue;
    }
    const cleanSeg = stripTrailingStderrRedirect(part);
    if (!cleanSeg) continue;
    resolved.push(unwrapSegmentPackageDirFlag(cleanSeg, curDir));
    if (resolved.length > MAX_AUTO_CHAIN_SEGMENTS) return [];
  }
  return resolved;
}

export function normalizeCanonicalToFamily(key) {
  if (!key) return "";
  if (key === "node:--test") return "node:test";
  if (key === "static:tsc --noEmit") return "static:tsc";
  if (key === "static:go vet ./...") return "static:go vet";
  const staticNpm = key.match(/^static:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([A-Za-z0-9:_-]+)$/i);
  if (staticNpm) {
    const sc = staticNpm[1].toLowerCase();
    return sc === "t" || sc === "test" ? "node:test" : `script:${sc}`;
  }
  return key;
}

export function resolveVerifyFamily(rawCmd, canonicalHint = "") {
  if (canonicalHint) return normalizeCanonicalToFamily(canonicalHint);
  const cmd = String(rawCmd || "").trim();
  if (!cmd) return "";
  const canonical = autoCheckCanonicalKey(cmd);
  if (canonical) return normalizeCanonicalToFamily(canonical);
  const stripped = cmd
    .replace(LEADING_CD_CMD_RE, "")
    .replace(/^(?:(?:[A-Za-z_]\w*=\S+)\s+)+/, "")
    .replace(/^(?:npx|pnpx|bunx|uv\s+run|pnpm\s+exec|yarn\s+exec)(?:\.cmd|\.exe)?\s+/i, "")
    .trim();
  const npmScript = stripped.match(
    /^(?:npm|pnpm|yarn|bun)(?:\.cmd|\.exe)?(?:\s+(?:--prefix|--cwd|--dir|-C)(?:=|\s+)(?:"[^"]+"|'[^']+'|[^\s"']+))*\s+(?:run\s+)?([A-Za-z0-9:_-]+)(?:\s|$)/i
  );
  if (npmScript) {
    const scriptName = npmScript[1].toLowerCase();
    if (scriptName === "t" || scriptName === "test") return "node:test";
    if (!["exec", "dlx", "x", "install", "i", "add", "remove", "ci"].includes(scriptName)) {
      return `script:${scriptName}`;
    }
  }
  if (/^node(?:\.exe)?\s+(?:.*\s)?--test(?:\s|$)/i.test(stripped)) return "node:test";
  if (/^(?:vitest|jest|mocha|ava|tap|tsx\s+--test)(?:\.cmd|\.exe)?(?:\s|$)/i.test(stripped)) return "node:test";
  if (/^(?:(?:python3?|py)(?:\.exe)?\s+(?:-B\s+)?-m\s+pytest|pytest(?:\.exe)?)(?:\s|$)/i.test(stripped)) {
    return "python:pytest";
  }
  if (/^(?:python3?|py)(?:\.exe)?\s+(?:-B\s+)?-m\s+unittest(?:\s|$)/i.test(stripped)) {
    return "python:unittest";
  }
  if (/^go(?:\.exe)?\s+test(?:\s|$)/i.test(stripped)) return "go:test";
  if (/^go(?:\.exe)?\s+vet(?:\s|$)/i.test(stripped)) return "static:go vet";
  if (/^cargo(?:\.exe)?\s+test(?:\s|$)/i.test(stripped)) return "rust:test";
  if (/^cargo(?:\.exe)?\s+(check|clippy)(?:\s|$)/i.test(stripped)) {
    return `static:cargo ${stripped.match(/^cargo(?:\.exe)?\s+(check|clippy)/i)[1].toLowerCase()}`;
  }
  if (/^tsc(?:\.cmd|\.exe)?(?:\s|$)/i.test(stripped)) return "static:tsc";
  return "";
}

const NON_SCRIPT_PM_VERBS = new Set([
  "exec", "dlx", "x", "install", "i", "add", "remove", "rm", "uninstall", "ci",
  "init", "publish", "pack", "version", "audit", "outdated", "ls", "list",
  "config", "cache", "login", "logout", "whoami", "ping", "update", "up", "run"
]);

function extractExactPackageScriptName(rawCmd) {
  const cleaned = collapseUnquotedWhitespace(stripLeadingCdAndRedirect(rawCmd));
  if (!cleaned) return "";
  const m = cleaned.match(/^(?:npm|pnpm|yarn|bun)(?:\.cmd|\.exe)?\s+(?:run\s+)?([A-Za-z0-9:_-]+)$/i);
  if (!m) return "";
  let name = m[1];
  if (name === "t") name = "test";
  if (NON_SCRIPT_PM_VERBS.has(name.toLowerCase())) return "";
  return name;
}

/**
 * Statically expand a composite `package.json` script (e.g. `npm run verify` defined as
 * `npm run typecheck && npm run build && npm run verify:headless`) into its constituent
 * canonical autoKeys, verify families, and normalized segments.
 * Read-only (<=256 KB), cycle-safe, depth <=3, strict `&&` non-fake-green non-subset only.
 * Callers MUST apply expanded keys on PASS side only (never to fabricate failures).
 */
export function expandCompositePackageScriptKeys(dir, rawCmd, fsCache = null) {
  const empty = { autoKeys: [], families: [], segments: [] };
  if (!dir || typeof rawCmd !== "string" || !rawCmd.trim()) return empty;
  if (detectFakeGreenTestCommand(rawCmd) || isFilteredTestSubsetCommand(rawCmd)) return empty;
  const rootScript = extractExactPackageScriptName(rawCmd);
  if (!rootScript) return empty;

  const parsed = readPackageJsonCached(dir, fsCache);
  const scripts = parsed && typeof parsed.scripts === "object" && parsed.scripts ? parsed.scripts : null;
  if (!scripts) return empty;

  const autoKeys = [];
  const families = [];
  const segments = [];
  const seenAuto = new Set();
  const seenFam = new Set();
  const seenSeg = new Set();
  const rootFamily = resolveVerifyFamily(rawCmd);
  const visited = new Set();

  const walk = (scriptName, depth) => {
    if (depth > 3 || visited.has(scriptName) || families.length >= 16) return;
    const body = scripts[scriptName];
    if (typeof body !== "string" || !body.trim()) return;
    visited.add(scriptName);
    if (detectFakeGreenTestCommand(body)) return;
    const parts = splitStrictAndChain(body);
    if (!parts || parts.length === 0) return;
    // Never misattribute scripts that change directories internally
    if (parts.some((p) => parseCdTarget(p) !== null)) return;

    for (const part of parts) {
      const seg = stripTrailingStderrRedirect(part);
      if (!seg || detectFakeGreenTestCommand(seg) || isFilteredTestSubsetCommand(seg)) continue;
      const ak = autoCheckCanonicalKey(seg);
      if (ak && !seenAuto.has(ak) && autoKeys.length < 16) {
        seenAuto.add(ak);
        autoKeys.push(ak);
      }
      const fam = resolveVerifyFamily(seg, ak);
      if (fam && fam !== rootFamily && !seenFam.has(fam) && families.length < 16) {
        seenFam.add(fam);
        families.push(fam);
      }
      const normSeg = normalizeCustomSegment(seg);
      if (normSeg && !seenSeg.has(normSeg) && segments.length < 16) {
        seenSeg.add(normSeg);
        segments.push(normSeg);
      }
      const subScript = extractExactPackageScriptName(seg);
      if (subScript && depth < 3) {
        walk(subScript, depth + 1);
      }
    }
  };

  walk(rootScript, 1);
  return { autoKeys, families, segments };
}

export function extractVerifyScopes(
  rawCmd,
  rawDir = "",
  fallbackCwd = "",
  workspaceRoots = [],
  deliveryTestCommand = "",
  fsCache = null
) {
  if (typeof rawCmd !== "string" || !rawCmd.trim()) {
    return { scopes: [], isVerifyChain: false };
  }
  const localCache = fsCache || createFsProbeCache();
  const roots = Array.isArray(workspaceRoots)
    ? workspaceRoots.map((r) => location(r)).filter(Boolean)
    : [];
  const baseCwd = location(fallbackCwd) || roots[0] || "";
  const initialDir = location(rawDir, baseCwd) || baseCwd;
  const segs = resolveExecutedSegments(rawCmd, initialDir);
  if (segs.length > 0) {
    const isVerifyChain = segs.length > 1;
    const scopes = [];
    for (const seg of segs) {
      const matchesCustom = Boolean(
        deliveryTestCommand && matchesCustomCheckCommand(seg.raw, deliveryTestCommand)
      );
      if (!hasVerifyCommand(seg.raw) && !matchesCustom) continue;
      const pkgDir = seg.runDir
        ? resolveCommandPackageDir(seg.raw, seg.runDir, baseCwd, roots, localCache) || seg.runDir
        : "";
      const fg = Boolean(detectFakeGreenTestCommand(seg.raw));
      const sub = Boolean(isFilteredTestSubsetCommand(seg.raw));
      const cov =
        !fg && !sub && pkgDir
          ? expandCompositePackageScriptKeys(pkgDir, seg.raw, localCache).families.slice(0, 12)
          : [];
      scopes.push({
        ...(pkgDir ? { d: pkgDir } : {}),
        c: sanitizeSnippet(seg.raw, 240),
        ...(sub ? { sub: 1 } : {}),
        ...(fg ? { fg: 1 } : {}),
        ...(cov.length > 0 ? { cov } : {})
      });
      if (scopes.length >= 8) break;
    }
    return { scopes, isVerifyChain };
  }

  const peeled = peelLeadingCdSegments(rawCmd, initialDir);
  const rest = !peeled.unsafe && peeled.rest ? peeled.rest : rawCmd.trim();
  const baseDirForFallback = !peeled.unsafe && peeled.dir ? peeled.dir : initialDir;
  const matchesCustom = Boolean(
    deliveryTestCommand && matchesCustomCheckCommand(rawCmd, deliveryTestCommand)
  );
  if (!hasVerifyCommand(rest) && !matchesCustom) {
    return { scopes: [], isVerifyChain: false };
  }
  const split = splitTopLevelByDelims(rest, { splitNewline: true });
  if (split.ok && split.items && split.items.length > 0) {
    const candidates = [];
    let curDir = baseDirForFallback;
    let dirUnsafe = Boolean(peeled.unsafe);
    for (const item of split.items) {
      const stmt = item.text.trim();
      if (!stmt) continue;
      if (POP_DIR_SEGMENT_RE.test(stmt)) {
        dirUnsafe = true;
        continue;
      }
      const cdTarget = parseCdTarget(stmt);
      if (cdTarget === undefined) {
        dirUnsafe = true;
        continue;
      }
      if (cdTarget !== null) {
        const nextDir = !dirUnsafe ? location(cdTarget, curDir) : "";
        if (nextDir) curDir = nextDir;
        else dirUnsafe = true;
        continue;
      }
      const pipeSplit = splitTopLevelByDelims(stmt, { splitPipe: true });
      if (
        pipeSplit.ok &&
        pipeSplit.items &&
        pipeSplit.items.length > 1 &&
        pipeSplit.items.slice(1).some((p) => hasVerifyCommand(p.text.trim()))
      ) {
        candidates.length = 0;
        break;
      }
      const headRaw =
        pipeSplit.ok && pipeSplit.items && pipeSplit.items.length > 0
          ? pipeSplit.items[0].text.trim()
          : stmt;
      const candidate = stripTrailingStderrRedirect(headRaw);
      if (!candidate) continue;
      if (
        hasVerifyCommand(candidate) ||
        Boolean(deliveryTestCommand && matchesCustomCheckCommand(candidate, deliveryTestCommand))
      ) {
        candidates.push({ cmd: candidate, dir: dirUnsafe ? "" : curDir });
      }
    }
    if (candidates.length === 1) {
      const single = candidates[0];
      const singlePkgDir = single.dir
        ? resolveCommandPackageDir(single.cmd, single.dir, baseCwd, roots, localCache) || single.dir
        : "";
      const singleSub = Boolean(isFilteredTestSubsetCommand(single.cmd));
      const singleFg = Boolean(dirUnsafe || detectFakeGreenTestCommand(rawCmd));
      const singleCov =
        !singleFg && !singleSub && singlePkgDir
          ? expandCompositePackageScriptKeys(singlePkgDir, single.cmd, localCache).families.slice(0, 12)
          : [];
      return {
        scopes: [
          {
            ...(singlePkgDir ? { d: singlePkgDir } : {}),
            c: sanitizeSnippet(single.cmd, 240),
            ...(singleSub ? { sub: 1 } : {}),
            ...(singleFg ? { fg: 1 } : {}),
            ...(singleCov.length > 0 ? { cov: singleCov } : {})
          }
        ],
        isVerifyChain: false
      };
    }
  }
  const pkgDir = resolveCommandPackageDir(rawCmd, rawDir, fallbackCwd, roots, localCache) || initialDir;
  const fg = Boolean(detectFakeGreenTestCommand(rawCmd));
  const sub = Boolean(isFilteredTestSubsetCommand(rawCmd));
  const cov =
    !fg && !sub && pkgDir
      ? expandCompositePackageScriptKeys(pkgDir, rest, localCache).families.slice(0, 12)
      : [];
  return {
    scopes: [
      {
        ...(pkgDir ? { d: pkgDir } : {}),
        c: sanitizeSnippet(rest, 240),
        ...(sub ? { sub: 1 } : {}),
        ...(fg ? { fg: 1 } : {}),
        ...(cov.length > 0 ? { cov } : {})
      }
    ],
    isVerifyChain: false
  };
}

export function autoCheckCanonicalKey(cmd) {
  const cleaned = stripTrailingStderrRedirect(decoded(cmd)).replace(/[ \t]+/g, " ").trim();
  if (!cleaned) return "";
  if (NODE_TEST.test(cleaned)) return "node:test";
  if (PYTHON_PYTEST_TEST.test(cleaned)) return "python:pytest";
  if (PYTHON_UNITTEST_TEST.test(cleaned)) return "python:unittest";
  if (GO_FULL_TEST.test(cleaned)) return "go:test";
  if (RUST_FULL_TEST.test(cleaned)) return "rust:test";
  if (/^node(?:\.exe)? --test$/i.test(cleaned)) return "node:--test";
  const staticNorm = STATIC_PROJECT_CHECK.test(cleaned) ? normalizeSingleCheckCommand(cleaned) : "";
  if (staticNorm) return `static:${staticNorm}`;
  return "";
}

function detectNodePackageManager(dir, json, dirSet = null) {
  const fromField = /^(pnpm|yarn|bun)@/.exec(json?.packageManager)?.[1];
  if (fromField) return fromField;
  if (dirSet) {
    if (hasDirEntry(dirSet, "pnpm-lock.yaml")) return "pnpm";
    if (hasDirEntry(dirSet, "yarn.lock")) return "yarn";
    if (hasDirEntry(dirSet, "bun.lockb") || hasDirEntry(dirSet, "bun.lock")) return "bun";
    return "npm";
  }
  if (fs.existsSync(path.join(dir, "pnpm-lock.yaml"))) return "pnpm";
  if (fs.existsSync(path.join(dir, "yarn.lock"))) return "yarn";
  if (fs.existsSync(path.join(dir, "bun.lockb")) || fs.existsSync(path.join(dir, "bun.lock"))) return "bun";
  return "npm";
}

function familyForEditedFile(filePath) {
  if (typeof filePath !== "string" || !filePath) return "";
  const base = path.basename(filePath).toLowerCase();
  if (base === "package.json" || /^tsconfig(?:\.[\w-]+)?\.json$/i.test(base)) return "node";
  if (base === "pyproject.toml" || base === "setup.cfg" || base === "pytest.ini") return "python";
  if (base === "go.mod") return "go";
  if (base === "cargo.toml") return "rust";
  if (/\.py$/i.test(filePath)) return "python";
  if (/\.go$/i.test(filePath)) return "go";
  if (/\.rs$/i.test(filePath)) return "rust";
  if (/\.(?:[cm]?[jt]sx?|vue|svelte)$/i.test(filePath)) return "node";
  return "";
}

function deliveryObligationKey(ed) {
  const cmdKey = ed?.command ? autoCheckCanonicalKey(ed.command) : "";
  return cmdKey || ed?.family || "default";
}

function normalizeScopeObligations(rawObs) {
  if (!rawObs || typeof rawObs !== "object") return {};
  const normalized = {};
  for (const [rawKey, ob] of Object.entries(rawObs)) {
    if (!ob || typeof ob !== "object") continue;
    const targetKey = ob.declared
      ? autoCheckCanonicalKey(ob.declared) || ob.family || rawKey
      : rawKey === "python:test"
        ? ob.family || "python"
        : rawKey;
    const prev = normalized[targetKey];
    if (!prev) {
      normalized[targetKey] = { ...ob };
      continue;
    }
    let boundaries = deliveryEditOrders(prev);
    for (const ord of deliveryEditOrders(ob)) {
      boundaries = addEditBoundary(boundaries, ord);
    }
    const merged = {
      ...prev,
      family: prev.family || ob.family || "",
      declared: prev.declared || ob.declared || ""
    };
    delete merged.editStep;
    if (boundaries.length > 0) {
      merged.editOrder = boundaries[boundaries.length - 1];
      if (boundaries.length > 1) merged.editOrders = boundaries;
      else delete merged.editOrders;
    }
    normalized[targetKey] = merged;
  }
  return normalized;
}

function inspectManifestsInDir(current, fileDir, root, fsCache = null) {
  const candidates = [];
  const dirSet = getDirEntrySet(current, fsCache);
  if (dirSet && dirSet.size === 0) return candidates;

  if (hasDirEntry(dirSet, "package.json", current)) {
    let command = "";
    let directNodeTest = false;
    const json = readPackageJsonCached(current, fsCache);
    const script = json?.scripts?.test;
    if (typeof script === "string" && script.trim() && !/^(?:echo\b|exit\b|true\b)/i.test(script.trim())) {
      command = `${detectNodePackageManager(current, json, dirSet)} test`;
      if (/^node(?:\.exe)?\s+--test$/i.test(script.trim())) {
        directNodeTest = true;
      }
    }
    candidates.push({ scope: current, root, command, family: "node", ...(directNodeTest ? { directNodeTest: true } : {}) });
  }

  if (hasDirEntry(dirSet, "pytest.ini", current)) {
    candidates.push({ scope: current, root, command: "pytest", family: "python" });
  } else if (hasDirEntry(dirSet, "pyproject.toml", current)) {
    const text = readSmallText(path.join(current, "pyproject.toml"));
    const hasPytest = /\[tool\.pytest(?:\.|\])/i.test(text) || hasTestsDir(current, dirSet);
    candidates.push({ scope: current, root, command: hasPytest ? "pytest" : "", family: "python" });
  } else if (hasDirEntry(dirSet, "setup.cfg", current)) {
    const text = readSmallText(path.join(current, "setup.cfg"));
    const hasPytest = /\[tool:pytest\]/i.test(text) || hasTestsDir(current, dirSet);
    candidates.push({ scope: current, root, command: hasPytest ? "pytest" : "", family: "python" });
  }

  if (hasDirEntry(dirSet, "go.mod", current)) {
    const hasGoTests = hasGoTestFiles(fileDir) || hasGoTestFiles(current) || hasTestsDir(current, dirSet);
    candidates.push({ scope: current, root, command: hasGoTests ? "go test ./..." : "", family: "go" });
  }

  if (hasDirEntry(dirSet, "Cargo.toml", current)) {
    const text = readSmallText(path.join(current, "Cargo.toml"));
    const hasCargoSuite =
      /\[(?:package|workspace)\]/i.test(text) &&
      (hasTestsDir(current, dirSet) || /\[dev-dependencies\]/i.test(text) || hasDirEntry(dirSet, "src", current));
    candidates.push({ scope: current, root, command: hasCargoSuite ? "cargo test" : "", family: "rust" });
  }

  return candidates;
}

export function detectDeliveryProject(fileDir, root, cache = null, editedFile = "", fsCache = null) {
  const pref = familyForEditedFile(editedFile);
  const effectiveCache = cache || fsCache?.deliveryProj || new Map();
  const cacheKey = `${pathKey(fileDir)}\0${pathKey(root)}\0${pref}`;
  if (effectiveCache.has(cacheKey)) return effectiveCache.get(cacheKey);

  let found = null;
  for (let current = fileDir; inside(root, current); current = path.dirname(current)) {
    const candidates = inspectManifestsInDir(current, fileDir, root, fsCache);
    if (candidates.length > 0) {
      found =
        (pref && candidates.find(c => c.family === pref && c.command)) ||
        candidates.find(c => c.command) ||
        (pref && candidates.find(c => c.family === pref)) ||
        candidates[0];
      break;
    }
    if (pathKey(current) === pathKey(root) || path.dirname(current) === current) break;
  }

  const result = found || { scope: root, root, command: "", family: "" };
  effectiveCache.set(cacheKey, result);
  return result;
}

export function matchesCustomCheckCommand(rawCmd, customCommand) {
  const spec = parseCustomCheckSpec(customCommand);
  if (!spec || typeof rawCmd !== "string" || !rawCmd.trim()) return false;
  const segs = splitChainedCommands(rawCmd, {
    allowPowerShellFailFast: true,
    allowSafePreVerifySetup: true
  }).map(normalizeCustomSegment).filter(Boolean);
  if (!segs.length) return false;
  const specKeys = new Set(spec.segments.map(s => s.key));
  return segs.some(k => specKeys.has(k));
}

export function deliveryGateToolEvidence(gate, tool, args, payload, command, customCommand = "", fsCache = null) {
  if (!gate?.key) return null;
  const ctx = resolveToolWorkspaceContext(args, payload, { fallbackToHostCwd: true });
  if (!ctx) return null;
  const { cwd, findRoot, cwdAmbiguous } = ctx;
  const effectiveCwd = cwdAmbiguous ? "" : cwd;
  const localCache = fsCache || createFsProbeCache();
  const packages = localCache.deliveryProj;
  const customCheck = inspectCustomCheckCommand(customCommand);
  const hasValidCustom = customCheck.ok && !customCheck.empty;
  const hasInvalidCustom = !customCheck.ok && !customCheck.empty;
  const hasChainedRequest = Boolean(!hasValidCustom && !hasInvalidCustom && gate.requested?.command?.includes("&&"));
  const trackCustomSegments = hasValidCustom || hasChainedRequest;

  let wroteSource = false;
  const edited = new Map();
  const files = [];
  for (const edit of codePaths(tool, args, true)) {
    const file = location(edit.file, effectiveCwd);
    const root = file && findRoot(file);
    if (!root || EXAMPLE.test(path.relative(root, file))) continue;
    const pkg = detectDeliveryProject(path.dirname(file), root, packages, file, localCache);
    const hasConfiguredCheck = hasValidCustom || hasInvalidCustom || Boolean(pkg.command) ||
      Boolean(gate.requested && pathKey(gate.requested.scope) === pathKey(pkg.scope));
    if (RUNTIME_CONFIG.test(file) && !hasConfiguredCheck) continue;
    wroteSource = true;
    edited.set(`${pathKey(pkg.scope)}\0${deliveryObligationKey(pkg)}`, pkg);
    if (tool === "apply_edits") recordEditedFile(files, file, edit.file, pkg.scope, pkg);
  }

  const rawEntries = extractToolCommandEntries(tool, args, command, effectiveCwd);

  const checked = [];
  const multiEntry = rawEntries.length > 1;
  for (const entry of rawEntries) {
    const resolvedSegs = resolveExecutedSegments(entry.raw, entry.runDir);
    if (!resolvedSegs.length) continue;
    const isChain = entry.fromRunChecks ? resolvedSegs.length > 1 : multiEntry || resolvedSegs.length > 1;
    // Group segments by resolved runDir (handles `cd pkg-a && npm test` and mid-chain `cd`)
    const byDir = new Map();
    for (const seg of resolvedSegs) {
      const checkRoot = seg.runDir && findRoot(seg.runDir);
      if (!checkRoot) continue;
      const dKey = pathKey(seg.runDir);
      if (!byDir.has(dKey)) {
        byDir.set(dKey, { runDir: seg.runDir, root: checkRoot, rawSegs: [] });
      }
      byDir.get(dKey).rawSegs.push(seg.raw);
    }
    for (const group of byDir.values()) {
      const pkg = detectDeliveryProject(group.runDir, group.root, packages, "", localCache);
      const rawSegsFiltered = group.rawSegs.filter((segRaw) => !detectFakeGreenTestCommand(segRaw));
      if (!rawSegsFiltered.length) continue;
      let autoKeys = [];
      let coveredAutoKeys = [];
      let coveredFamilies = [];
      let coveredSegments = [];
      if (pathKey(pkg.scope) === pathKey(group.runDir)) {
        autoKeys = [...new Set(rawSegsFiltered.map(autoCheckCanonicalKey).filter(Boolean))];
        if (pkg.directNodeTest && autoKeys.includes("node:--test") && !autoKeys.includes("node:test")) {
          autoKeys.push("node:test");
        }
        const covAutoSet = new Set();
        const covFamSet = new Set();
        const covSegSet = new Set();
        for (const segRaw of rawSegsFiltered) {
          if (isFilteredTestSubsetCommand(segRaw)) continue;
          const expanded = expandCompositePackageScriptKeys(group.runDir, segRaw, localCache);
          for (const ak of expanded.autoKeys) {
            if (!autoKeys.includes(ak)) covAutoSet.add(ak);
            if (pkg.directNodeTest && ak === "node:--test" && !autoKeys.includes("node:test")) {
              covAutoSet.add("node:test");
            }
          }
          for (const fam of expanded.families) covFamSet.add(fam);
          if (trackCustomSegments) {
            for (const cSeg of expanded.segments) covSegSet.add(cSeg);
          }
        }
        coveredAutoKeys = [...covAutoSet].slice(0, 12);
        coveredFamilies = [...covFamSet].slice(0, 12);
        coveredSegments = [...covSegSet].slice(0, 12);
      }
      const autoKey = autoKeys.length === 1 ? autoKeys[0] : "";
      const segments = trackCustomSegments
        ? rawSegsFiltered.map(normalizeCustomSegment).filter(Boolean)
        : [];
      if (!autoKeys.length && !coveredAutoKeys.length && !segments.length && !coveredSegments.length) continue;
      checked.push({
        runDir: group.runDir,
        root: group.root,
        autoKey,
        ...(autoKeys.length > 0 ? { autoKeys } : {}),
        ...(coveredAutoKeys.length > 0 ? { coveredAutoKeys } : {}),
        ...(coveredFamilies.length > 0 ? { coveredFamilies } : {}),
        ...(coveredSegments.length > 0 ? { coveredSegments } : {}),
        ...(isChain ? { isChain: true } : {}),
        ...(entry.checkLabel ? { checkLabel: entry.checkLabel } : {}),
        segments
      });
    }
  }

  if (!wroteSource && checked.length === 0) return null;
  const ignored = tool === "apply_edits" && wroteSource ? collectIgnoredSourceFiles(args, effectiveCwd, findRoot, files) : [];
  return {
    key: gate.key,
    wroteSource,
    edited: [...edited.values()],
    ...fileEvidence(tool, files, ignored),
    checked
  };
}

export function advanceDeliveryGate(gate, events, customCommand = "") {
  if (!gate) return gate;
  const customCheck = inspectCustomCheckCommand(customCommand);
  const hasValidCustom = customCheck.ok && !customCheck.empty;
  const hasInvalidCustom = !customCheck.ok && !customCheck.empty;
  const effectiveCustomCmd = hasValidCustom
    ? customCheck.normalized
    : !hasInvalidCustom && gate.requested?.command?.includes("&&")
      ? gate.requested.command
      : "";
  const customSpec = effectiveCustomCmd ? parseCustomCheckSpec(effectiveCustomCmd) : null;
  const customKeySet = customSpec ? new Set(customSpec.segments.map(s => s.key)) : null;

  const next = {
    ...gate,
    scopes: { ...(gate.scopes || {}) },
    customReceipts: { ...(gate.customReceipts || {}) }
  };

  const previousProgress = next.progressOrders || [asDeliveryOrder(next.lastProgressStep)].filter(Boolean);
  let progress = previousProgress;

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    const data = ev?.deliveryEvidence;
    if (!data || data.key !== gate.key || ev.pending || ev.backgroundRunning) continue;
    const order = deliveryEventOrder(ev);
    if (ev.kind === "edit") updateUnattributedWrites(next, data, ev);

    if (
      ev.kind === "edit" &&
      ev.applied &&
      !ev.failed &&
      !ev.hasArtifactMeta &&
      !ev.looksLikePlanPath &&
      data.wroteSource
    ) {
      next.wroteSource = true;
      progress = addEditBoundary(progress, order);
      for (const ed of data.edited || []) {
        const sKey = pathKey(ed.scope);
        const prev = next.scopes[sKey] || {};
        const existing = deliveryEditOrders(prev);
        const boundaries = addEditBoundary(existing, order);
        const obKey = deliveryObligationKey(ed);
        const rawObs = prev.obligations && typeof prev.obligations === "object" ? prev.obligations : {};
        const prevObs = normalizeScopeObligations(rawObs);
        const obsNormalized = JSON.stringify(prevObs) !== JSON.stringify(rawObs);
        const prevOb = prevObs[obKey] || {};
        const existingOb = deliveryEditOrders(prevOb);
        const obBoundaries = addEditBoundary(existingOb, order);
        const obChanged = obsNormalized || obBoundaries !== existingOb || !prevObs[obKey] ||
          (prevOb.declared || "") !== (ed.command || "") || (prevOb.family || "") !== (ed.family || "");

        if (boundaries !== existing || obChanged) {
          const scope = { ...prev, obligations: { ...prevObs } };
          scope.dir = ed.scope;
          scope.root = ed.root;
          if (boundaries !== existing) {
            delete scope.editStep;
            scope.editOrder = order;
            if (boundaries.length > 1) scope.editOrders = boundaries;
            else delete scope.editOrders;
            scope.declared = ed.command || "";
            scope.family = ed.family || "";
          }
          if (obChanged) {
            const nextOb = {
              ...prevOb,
              family: ed.family || "",
              declared: ed.command || "",
              editOrder: obBoundaries !== existingOb ? order : prevOb.editOrder || order
            };
            delete nextOb.editStep;
            if (obBoundaries.length > 1) nextOb.editOrders = obBoundaries;
            else delete nextOb.editOrders;
            scope.obligations[obKey] = nextOb;
          }
          next.scopes[sKey] = scope;
        }
      }
    }

    if (ev.kind === "cmd" && ev.terminal && !ev.isFakeGreen && Array.isArray(data.checked)) {
      const passedLabelSet =
        ev.tool === "run_checks" && Array.isArray(ev.passedLabels) && ev.passedLabels.length > 0
          ? new Set(ev.passedLabels.map((s) => normalizeRunChecksLabel(s)))
          : null;
      const failedLabelSet =
        ev.tool === "run_checks" && Array.isArray(ev.failedLabels) && ev.failedLabels.length > 0
          ? new Set(ev.failedLabels.map((s) => normalizeRunChecksLabel(s)))
          : null;
      for (const entry of data.checked) {
        if (!entry?.runDir) continue;
        const dKey = pathKey(entry.runDir);
        const autoKeys =
          Array.isArray(entry.autoKeys) && entry.autoKeys.length > 0
            ? entry.autoKeys
            : entry.autoKey
              ? [entry.autoKey]
              : [];
        let entryPassed = !ev.failed;
        let entryDecidable = !entry.isChain || !ev.failed;
        if (ev.tool === "run_checks" && ev.failed && entry.checkLabel) {
          const lbl = normalizeRunChecksLabel(entry.checkLabel);
          const inPassed = Boolean(passedLabelSet?.has(lbl));
          const inFailed = Boolean(failedLabelSet?.has(lbl));
          if (inPassed && !inFailed) {
            entryPassed = true;
            entryDecidable = true;
          } else if (inFailed && !inPassed) {
            entryPassed = false;
            entryDecidable = !entry.isChain;
          } else if (passedLabelSet || failedLabelSet) {
            entryDecidable = false;
          }
        }
        const coveredAutoKeys =
          entryPassed && Array.isArray(entry.coveredAutoKeys) ? entry.coveredAutoKeys : [];
        if (autoKeys.length > 0 || coveredAutoKeys.length > 0) {
          progress = addEditBoundary(progress, order);
          // Multi-segment chains only credit individual segments on trusted terminal success;
          // composite package.json script expansion applies strictly on PASS side only.
          if (entryDecidable) {
            const prevScope = next.scopes[dKey] || {};
            const autoChecks = { ...(prevScope.autoChecks || {}) };
            for (const ak of autoKeys) {
              if (!ak) continue;
              autoChecks[ak] = mergeReceipt(autoChecks[ak], { order, passed: entryPassed });
            }
            if (entryPassed) {
              for (const ak of coveredAutoKeys) {
                if (!ak) continue;
                autoChecks[ak] = mergeReceipt(autoChecks[ak], { order, passed: true });
              }
            }
            next.scopes[dKey] = { ...prevScope, dir: prevScope.dir || entry.runDir, autoChecks };
          }
        }
        const coveredSegments =
          entryPassed && Array.isArray(entry.coveredSegments) ? entry.coveredSegments : [];
        const allSegments =
          Array.isArray(entry.segments) && entry.segments.length > 0
            ? coveredSegments.length > 0
              ? [...new Set([...entry.segments, ...coveredSegments])]
              : entry.segments
            : coveredSegments;
        if (customSpec && allSegments.length > 0) {
          for (const segKey of allSegments) {
            if (!segKey) continue;
            if (customKeySet?.has(segKey)) progress = addEditBoundary(progress, order);
            if (!entryDecidable) continue;
            const rKey = `${dKey}\0${segKey}`;
            next.customReceipts[rKey] = mergeReceipt(next.customReceipts[rKey], {
              runDir: entry.runDir,
              root: entry.root || "",
              segKey,
              order,
              passed: entryPassed
            });
          }
        }
      }
    }
  }

  // Bound stored custom receipts while preserving receipts matching the active custom command
  const receiptEntries = Object.entries(next.customReceipts);
  if (receiptEntries.length > MAX_CUSTOM_RECEIPTS) {
    receiptEntries.sort((a, b) => {
      const aMatch = customKeySet && customKeySet.has(a[1]?.segKey) ? 1 : 0;
      const bMatch = customKeySet && customKeySet.has(b[1]?.segKey) ? 1 : 0;
      if (aMatch !== bMatch) return bMatch - aMatch;
      return compareDeliveryOrder(b[1].order ?? b[1].step, a[1].order ?? a[1].step) ?? 0;
    });
    next.customReceipts = Object.fromEntries(receiptEntries.slice(0, MAX_CUSTOM_RECEIPTS));
  }

  if (JSON.stringify(progress) !== JSON.stringify(previousProgress)) {
    next.progressOrders = progress;
    delete next.lastProgressStep;
    next.consecutiveNoTestNudges = 0;
  }

  return JSON.stringify(next) === JSON.stringify(gate) ? gate : next;
}

export function evaluateDeliveryGateStatus(gate, customCommand = "") {
  const pendingChecks = [];
  const failedChecks = [];
  const untestedScopes = [];
  const unattributedWrites = gate?.unattributedWrites || [];
  const customCheck = inspectCustomCheckCommand(customCommand);
  const invalidCustomCommand =
    !customCheck.ok && !customCheck.empty
      ? {
          raw: customCheck.normalized || String(customCommand || "").trim(),
          errorCode: customCheck.errorCode,
          error: customCheck.error
        }
      : null;

  if (!gate || !gate.wroteSource) {
    return {
      pendingChecks,
      failedChecks,
      untestedScopes,
      unattributedWrites,
      invalidCustomCommand,
      allPassed: !unattributedWrites.length && !invalidCustomCommand
    };
  }

  // Never silently fall back to auto-detect when a non-empty custom command is invalid.
  if (invalidCustomCommand) {
    return {
      pendingChecks,
      failedChecks,
      untestedScopes,
      unattributedWrites,
      invalidCustomCommand,
      allPassed: false
    };
  }

  const customSpec = customCheck.ok && !customCheck.empty ? customCheck.spec : null;
  const receipts = Object.values(gate.customReceipts || {});
  const seenFailedChecks = new Set();
  const seenPendingChecks = new Set();

  for (const [sKey, scope] of Object.entries(gate.scopes || {})) {
    const edits = deliveryEditOrders(scope);
    if (!edits.length) continue;
    const dir = scope.dir || sKey;
    const scopeDirKey = pathKey(dir);
    const scopeRootKey = pathKey(scope.root || "");

    if (customSpec) {
      const missingSegs = [];
      const failedSegs = [];
      let missingHasSubDir = false;
      let failedHasSubDir = false;
      for (const seg of customSpec.segments) {
        const expectedSubDirKey = seg.subDir ? pathKey(location(seg.subDir, scope.root || dir)) : "";
        let best = null;
        for (const r of receipts) {
          if (!r || r.segKey !== seg.key) continue;
          const rDirKey = pathKey(r.runDir);
          const scopeMatches = expectedSubDirKey
            ? rDirKey === expectedSubDirKey
            : rDirKey === scopeDirKey || (rDirKey === scopeRootKey && inside(r.runDir, dir));
          if (!scopeMatches) continue;
          best = mergeReceipt(best, r);
        }
        const status = receiptStatus(best, edits);
        if (status === "failed") {
          failedSegs.push(seg.raw);
          if (seg.subDir) failedHasSubDir = true;
        }
        if (status === "pending") {
          missingSegs.push(seg.raw);
          if (seg.subDir) missingHasSubDir = true;
        }
      }
      const anyCustomSubDir = customSpec.segments.some((seg) => Boolean(seg.subDir));
      if (failedSegs.length > 0) {
        const fullFailed = failedSegs.length === customSpec.segments.length;
        const label = fullFailed ? customSpec.raw : failedSegs.join(" && ");
        const targetDir = (fullFailed ? anyCustomSubDir : failedHasSubDir) ? scope.root || dir : dir;
        const dedupKey = `${pathKey(targetDir)}\0${label}`;
        if (!seenFailedChecks.has(dedupKey)) {
          seenFailedChecks.add(dedupKey);
          failedChecks.push({ dir: targetDir, command: label, failed: true, isCustom: true });
        }
      }
      if (missingSegs.length > 0) {
        const fullMissing = missingSegs.length === customSpec.segments.length;
        const label = fullMissing ? customSpec.raw : missingSegs.join(" && ");
        const targetDir = (fullMissing ? anyCustomSubDir : missingHasSubDir) ? scope.root || dir : dir;
        const dedupKey = `${pathKey(targetDir)}\0${label}`;
        if (!seenPendingChecks.has(dedupKey)) {
          seenPendingChecks.add(dedupKey);
          pendingChecks.push({ dir: targetDir, command: label, failed: false, isCustom: true });
        }
      }
      continue;
    }

    const requestedForDir =
      gate.requested && pathKey(gate.requested.scope) === scopeDirKey ? gate.requested.command : "";

    if (requestedForDir && requestedForDir.includes("&&")) {
      const reqSpec = parseCustomCheckSpec(requestedForDir);
      if (reqSpec) {
        const missingSegs = [];
        const failedSegs = [];
        for (const seg of reqSpec.segments) {
          let best = null;
          for (const r of receipts) {
            if (!r || r.segKey !== seg.key) continue;
            const rDirKey = pathKey(r.runDir);
            if (rDirKey !== scopeDirKey && !(rDirKey === scopeRootKey && inside(r.runDir, dir))) continue;
            best = mergeReceipt(best, r);
          }
          const status = receiptStatus(best, edits);
          if (status === "failed") failedSegs.push(seg.raw);
          if (status === "pending") missingSegs.push(seg.raw);
        }
        if (failedSegs.length > 0) {
          failedChecks.push({
            dir,
            command: failedSegs.length === reqSpec.segments.length ? reqSpec.raw : failedSegs.join(" && "),
            failed: true,
            isCustom: false
          });
        }
        if (missingSegs.length > 0) {
          pendingChecks.push({
            dir,
            command: missingSegs.length === reqSpec.segments.length ? reqSpec.raw : missingSegs.join(" && "),
            failed: false,
            isCustom: false
          });
        }
        continue;
      }
    }

    if (requestedForDir) {
      const expectedKey = autoCheckCanonicalKey(requestedForDir);
      const receipt = expectedKey ? scope.autoChecks?.[expectedKey] : null;
      const status = receiptStatus(receipt, edits);
      if (status === "failed") {
        failedChecks.push({ dir, command: requestedForDir, failed: true, isCustom: false });
      } else if (status === "pending") {
        pendingChecks.push({ dir, command: requestedForDir, failed: false, isCustom: false });
      }
      continue;
    }

    const normalizedObs = normalizeScopeObligations(scope.obligations);
    const obligations = Object.values(normalizedObs);
    if (obligations.length > 0) {
      let hasDeclaredInDir = false;
      const dirUntested = [];
      for (const ob of obligations) {
        const obEdits = deliveryEditOrders(ob);
        if (!obEdits.length) continue;
        const expectedCmd = ob.declared || "";
        if (!expectedCmd) {
          dirUntested.push({ dir, family: ob.family || "" });
          continue;
        }
        hasDeclaredInDir = true;
        const expectedKey = autoCheckCanonicalKey(expectedCmd);
        const receipt = expectedKey ? scope.autoChecks?.[expectedKey] : null;
        const status = receiptStatus(receipt, obEdits);
        if (status === "failed") {
          failedChecks.push({ dir, command: expectedCmd, family: ob.family || "", failed: true, isCustom: false });
        } else if (status === "pending") {
          pendingChecks.push({ dir, command: expectedCmd, family: ob.family || "", failed: false, isCustom: false });
        }
      }
      if (!hasDeclaredInDir && dirUntested.length > 0) {
        untestedScopes.push(...dirUntested);
      }
      continue;
    }

    const expectedCmd = scope.declared || "";
    if (!expectedCmd) {
      untestedScopes.push({ dir, family: scope.family || "" });
      continue;
    }
    const expectedKey = autoCheckCanonicalKey(expectedCmd);
    const receipt = expectedKey ? scope.autoChecks?.[expectedKey] : null;
    const status = receiptStatus(receipt, edits);
    if (status === "failed") {
      failedChecks.push({ dir, command: expectedCmd, failed: true, isCustom: false });
    } else if (status === "pending") {
      pendingChecks.push({ dir, command: expectedCmd, failed: false, isCustom: false });
    }
  }

  return {
    pendingChecks,
    failedChecks,
    untestedScopes,
    unattributedWrites,
    invalidCustomCommand,
    allPassed: pendingChecks.length === 0 && failedChecks.length === 0 && unattributedWrites.length === 0
  };
}

/**
 * Carry an unfinished delivery test gate across `/compact` while retaining valid
 * post-edit passing receipts per verification command (both `autoChecks` and
 * `customReceipts`). All carried orders strip pre-compact `stepIdx` and clamp
 * timestamps strictly below `nowMs` so any subsequent edit invalidates them.
 */
export function carryDeliveryGateAcrossCompact(advancedBeforeCompact, customCommand = "", nowMs = Date.now()) {
  if (!advancedBeforeCompact?.wroteSource) return null;
  const statusBeforeCompact = evaluateDeliveryGateStatus(advancedBeforeCompact, customCommand);
  if (statusBeforeCompact.allPassed) return null;

  const safeNow = Number.isFinite(nowMs) && nowMs >= 3 ? Math.floor(nowMs) : 3;
  const editCapTs = safeNow - 2;
  const passCapTs = safeNow - 1;

  const stripCarriedEditOrder = (order) => {
    if (!order || typeof order !== "object") return order;
    const safeTs = Number.isFinite(order.ts) && order.ts > 0 ? Math.min(order.ts, editCapTs) : editCapTs;
    return { ...order, stepIdx: null, ts: safeTs };
  };

  const maxTsOf = (orders) => {
    let best = 0;
    for (const o of orders) {
      if (Number.isFinite(o?.ts) && o.ts > best) best = o.ts;
    }
    return best || editCapTs;
  };

  const bestPassingTs = (receipt, edits) => {
    let best = 0;
    for (const rec of receiptFrontier(receipt)) {
      if (rec.passed && receiptCoversEdits(rec, edits)) {
        const t = rec.order?.ts;
        if (Number.isFinite(t) && t > best) best = t;
      }
    }
    return best;
  };

  const dirtyDirs = new Set([
    ...statusBeforeCompact.pendingChecks.map((item) => item?.dir).filter(Boolean),
    ...statusBeforeCompact.failedChecks.map((item) => item?.dir).filter(Boolean),
    ...statusBeforeCompact.untestedScopes.map((item) => item?.dir).filter(Boolean)
  ]);
  const customCheck = inspectCustomCheckCommand(customCommand);
  const hasCustomCommand = !customCheck.empty;
  const customSpec = customCheck.ok && !customCheck.empty ? customCheck.spec : null;
  const carriedScopes = {};

  for (const [scopeKey, scopeVal] of Object.entries(advancedBeforeCompact.scopes || {})) {
    if (!scopeVal || typeof scopeVal !== "object") continue;
    const scopeDir = scopeVal.dir || scopeKey;
    if (!hasCustomCommand && dirtyDirs.size > 0 && !dirtyDirs.has(scopeDir) && !dirtyDirs.has(scopeKey)) {
      continue;
    }
    const nextScope = {
      ...scopeVal,
      autoChecks: {}
    };
    delete nextScope.editStep;
    if (scopeVal.editOrder && typeof scopeVal.editOrder === "object") {
      nextScope.editOrder = stripCarriedEditOrder(scopeVal.editOrder);
    } else if (Number.isSafeInteger(scopeVal.editStep) && scopeVal.editStep >= 0) {
      nextScope.editOrder = { stepIdx: null, ts: editCapTs, sub: 0 };
    }
    if (Array.isArray(scopeVal.editOrders) && scopeVal.editOrders.length > 0) {
      nextScope.editOrders = scopeVal.editOrders.map(stripCarriedEditOrder);
    }

    const normalizedObs = normalizeScopeObligations(scopeVal.obligations);
    const carriedObs = {};
    if (Object.keys(normalizedObs).length > 0) {
      for (const [obKey, obVal] of Object.entries(normalizedObs)) {
        const nextOb = { ...obVal };
        delete nextOb.editStep;
        if (obVal.editOrder && typeof obVal.editOrder === "object") {
          nextOb.editOrder = stripCarriedEditOrder(obVal.editOrder);
        } else if (Number.isSafeInteger(obVal.editStep) && obVal.editStep >= 0) {
          nextOb.editOrder = { stepIdx: null, ts: editCapTs, sub: 0 };
        }
        if (Array.isArray(obVal.editOrders) && obVal.editOrders.length > 0) {
          nextOb.editOrders = obVal.editOrders.map(stripCarriedEditOrder);
        }
        carriedObs[obKey] = nextOb;
      }
      nextScope.obligations = carriedObs;
    }

    const scopeDirKey = pathKey(scopeDir);
    const requestedForDir =
      advancedBeforeCompact.requested && pathKey(advancedBeforeCompact.requested.scope) === scopeDirKey
        ? advancedBeforeCompact.requested.command
        : "";
    const rawAutoChecks = scopeVal.autoChecks && typeof scopeVal.autoChecks === "object" ? scopeVal.autoChecks : {};
    const nextAutoChecks = {};
    for (const [cmdKey, receipt] of Object.entries(rawAutoChecks)) {
      if (!cmdKey || !receipt || cmdKey === "python:test") continue;
      let matchingOrigEdits = null;
      let matchingCarriedEdits = null;
      if (requestedForDir && !requestedForDir.includes("&&")) {
        if (autoCheckCanonicalKey(requestedForDir) === cmdKey) {
          matchingOrigEdits = deliveryEditOrders(scopeVal);
          matchingCarriedEdits = deliveryEditOrders(nextScope);
        }
      } else if (Object.keys(normalizedObs).length > 0) {
        const matchedObs = Object.entries(normalizedObs).filter(
          ([, ob]) => ob.declared && autoCheckCanonicalKey(ob.declared) === cmdKey
        );
        if (matchedObs.length > 0) {
          const allPassed = matchedObs.every(([, ob]) => receiptStatus(receipt, deliveryEditOrders(ob)) === "passed");
          if (allPassed) {
            matchingOrigEdits = matchedObs.flatMap(([, ob]) => deliveryEditOrders(ob));
            matchingCarriedEdits = matchedObs.flatMap(([k]) => deliveryEditOrders(carriedObs[k]));
          }
        }
      } else if (scopeVal.declared && autoCheckCanonicalKey(scopeVal.declared) === cmdKey) {
        matchingOrigEdits = deliveryEditOrders(scopeVal);
        matchingCarriedEdits = deliveryEditOrders(nextScope);
      }
      const statusForCarry =
        matchingOrigEdits && matchingOrigEdits.length > 0
          ? receiptStatus(receipt, matchingOrigEdits)
          : "";
      if (statusForCarry === "passed" || statusForCarry === "failed") {
        const minPassTs = maxTsOf(matchingCarriedEdits) + 1;
        const origTs = statusForCarry === "passed" ? bestPassingTs(receipt, matchingOrigEdits) : passCapTs;
        const carriedTs = Math.min(passCapTs, Math.max(minPassTs, origTs || passCapTs));
        nextAutoChecks[cmdKey] = {
          order: { stepIdx: null, ts: carriedTs, sub: 0 },
          passed: statusForCarry === "passed"
        };
      }
    }
    nextScope.autoChecks = nextAutoChecks;
    carriedScopes[scopeKey] = nextScope;
  }

  const activeChainSpec =
    customSpec ||
    (!hasCustomCommand && advancedBeforeCompact.requested?.command?.includes("&&")
      ? parseCustomCheckSpec(advancedBeforeCompact.requested.command)
      : null);
  const carriedCustomReceipts = {};
  if (
    activeChainSpec &&
    advancedBeforeCompact.customReceipts &&
    typeof advancedBeforeCompact.customReceipts === "object"
  ) {
    const segsByKey = new Map();
    for (const seg of activeChainSpec.segments) {
      if (!segsByKey.has(seg.key)) segsByKey.set(seg.key, []);
      segsByKey.get(seg.key).push(seg);
    }
    for (const [rKey, receipt] of Object.entries(advancedBeforeCompact.customReceipts)) {
      if (!receipt || !receipt.segKey || !receipt.runDir) continue;
      const candidateSegs = segsByKey.get(receipt.segKey);
      if (!candidateSegs || candidateSegs.length === 0) continue;
      const rDirKey = pathKey(receipt.runDir);
      let matchedAnyScope = false;
      let allScopesPassed = true;
      let maxCarriedEditTs = 0;
      let bestOrigTs = 0;
      for (const seg of candidateSegs) {
        for (const [scopeKey, carriedScope] of Object.entries(carriedScopes)) {
          const origScope = advancedBeforeCompact.scopes?.[scopeKey];
          if (!origScope) continue;
          const origEdits = deliveryEditOrders(origScope);
          if (!origEdits.length) continue;
          const dir = origScope.dir || scopeKey;
          const scopeDirKey = pathKey(dir);
          const scopeRootKey = pathKey(origScope.root || "");
          const expectedSubDirKey = seg.subDir ? pathKey(location(seg.subDir, origScope.root || dir)) : "";
          const scopeMatches = expectedSubDirKey
            ? rDirKey === expectedSubDirKey
            : rDirKey === scopeDirKey || (rDirKey === scopeRootKey && inside(receipt.runDir, dir));
          if (!scopeMatches) continue;
          matchedAnyScope = true;
          if (receiptStatus(receipt, origEdits) !== "passed") {
            allScopesPassed = false;
            break;
          }
          maxCarriedEditTs = Math.max(maxCarriedEditTs, maxTsOf(deliveryEditOrders(carriedScope)));
          bestOrigTs = Math.max(bestOrigTs, bestPassingTs(receipt, origEdits));
        }
        if (!allScopesPassed) break;
      }
      if (matchedAnyScope && allScopesPassed) {
        const minPassTs = (maxCarriedEditTs || editCapTs) + 1;
        const passTs = Math.min(passCapTs, Math.max(minPassTs, bestOrigTs || passCapTs));
        carriedCustomReceipts[rKey] = {
          runDir: receipt.runDir,
          root: receipt.root || "",
          segKey: receipt.segKey,
          order: { stepIdx: null, ts: passTs, sub: 0 },
          passed: true
        };
      }
    }
  }

  const carriedUnattributed = Array.isArray(advancedBeforeCompact.unattributedWrites)
    ? advancedBeforeCompact.unattributedWrites.map((item) =>
        item && typeof item === "object" && item.order && typeof item.order === "object"
          ? { ...item, order: stripCarriedEditOrder(item.order) }
          : item
      )
    : undefined;

  return {
    ...advancedBeforeCompact,
    carriedAcrossCompact: true,
    noCmdNoticed: false,
    lastProgressStep: -1,
    progressOrders: [],
    customReceipts: carriedCustomReceipts,
    consecutiveNoTestNudges: 0,
    scopes: carriedScopes,
    ...(carriedUnattributed ? { unattributedWrites: carriedUnattributed } : {})
  };
}

function partialEvidence(data, partial, cwd, order) {
  const entries = data.editedFiles || [];
  const paths = partial.appliedFiles || [];
  const { matched, unmatched } = matchAppliedFileEntries(entries, paths, cwd, data.filesTruncated);
  const remainingUnmatched = unmatched.length && data.ignoredFiles?.length
    ? matchAppliedFileEntries(data.ignoredFiles, unmatched, cwd, data.filesTruncated).unmatched
    : unmatched;
  const confirmed = [...matched].map(index => entries[index]);
  const edited = new Map(
    confirmed
      .filter(item => item.pkg)
      .map(item => [`${pathKey(item.pkg.scope)}\0${deliveryObligationKey(item.pkg)}`, item.pkg])
  );
  const scopes = new Set([...entries.map(item => item.scope), ...(data.edited || []).map(item => item.scope)]);
  const unresolved = partial.writtenCount !== 0 && (data.wroteSource || entries.length > 0) && (
    (partial.writtenCount == null ? paths.length === 0 : partial.writtenCount > paths.length) ||
    remainingUnmatched.some(file => !EXAMPLE.test(file) && (SOURCE.test(file) || RUNTIME_CONFIG.test(file)))
  );
  const updated = {
    ...data, attempted: { wroteSource: data.wroteSource, edited: data.edited || [] },
    wroteSource: confirmed.length > 0, edited: [...edited.values()]
  };
  if (unresolved) {
    updated.unattributedWrites = [{ order, writtenCount: partial.writtenCount, candidateScopes: [...scopes].sort() }];
  }
  return updated;
}

// Both a freshly delivered receipt and its transcript/cache replay use the same file attribution.
export function applyEditReceipt(fields, partial, applied, cwd, event) {
  if (!fields.planEvidence && !fields.deliveryEvidence) return {};
  const result = { applied: Boolean(applied) };
  let unknown;
  for (const key of ["planEvidence", "deliveryEvidence"]) {
    if (!fields[key]) continue;
    let data = fields[key];
    if (data.attempted) {
      const { attempted, unattributedWrites, ...original } = data;
      data = { ...original, ...attempted };
    }
    if (partial?.isPartial) data = partialEvidence(data, partial, cwd, deliveryEventOrder(event));
    result[key] = data;
    if (data.unattributedWrites) unknown = data.unattributedWrites;
  }
  if (partial?.isPartial) {
    result.applied = Boolean(result.planEvidence?.wroteSource || result.deliveryEvidence?.wroteSource);
    result.partialReceipt = partial;
  } else if (event.partialReceipt) {
    result.partialReceipt = null;
  }
  if (unknown) result.unattributedWrites = unknown;
  else if (event.unattributedWrites) result.unattributedWrites = [];
  return result;
}

function updateUnattributedWrites(ledger, evidence, event) {
  const order = deliveryEventOrder(event);
  const existing = ledger.unattributedWrites || [];
  // A later richer receipt for this operation can resolve an earlier counts-only report.
  const others = existing.filter(item => !(order.stepIdx != null && item.order?.stepIdx === order.stepIdx));
  const records = event.failed ? [] : evidence.unattributedWrites || [];
  for (const record of records) {
    if (!others.some(item => sameOrder(record.order, item.order) && item.writtenCount === record.writtenCount &&
        item.candidateScopes.join("\0") === record.candidateScopes.join("\0"))) others.push(record);
  }
  if (others.length || existing.length) ledger.unattributedWrites = others;
}
