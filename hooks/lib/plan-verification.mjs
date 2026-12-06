import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { redactBasicSecrets, unwrapUserRequestText } from "./common.mjs";
import {
  allowsTestWeakening,
  canonicalTestFileKey,
  decoded,
  detectTestAssertionWeakening,
  detectTestAssertionWeakeningDetails,
  EXAMPLE,
  filterTestWeakeningByAppliedFiles,
  inside,
  isTestFilePath,
  matchAppliedFileEntries,
  normalizeRelativeAuditPath,
  pathKey,
  SOURCE,
  sourceText
} from "./test-audit.mjs";

export {
  allowsTestWeakening,
  detectTestAssertionWeakening,
  detectTestAssertionWeakeningDetails,
  filterTestWeakeningByAppliedFiles,
  isTestFilePath,
  matchAppliedFileEntries,
  pathKey
};

// Only project-wide commands with unambiguous scope are recognized. Shell chains,
// file filters, --prefix, workspaces and free-form command output are not evidence.
const NODE_TEST = /^(?:npm(?:\.cmd|\.exe)? (?:t|test|run test)|(?:pnpm|yarn|bun)(?:\.cmd|\.exe)? (?:run )?test)$/i;
const PROJECT_CHECK = /^(?:go test \.\/\.\.\.|cargo test|(?:python3?|py) -m (?:pytest|unittest discover)|pytest|node --test)$/i;
const STATIC_PROJECT_CHECK = /^(?:(?:npx(?:\.cmd|\.exe)?\s+)?tsc(?:\.cmd|\.exe)?\s+--noEmit|go(?:\.exe)?\s+vet\s+\.\/\.\.\.|cargo(?:\.exe)?\s+(?:check|clippy)|(?:npm|pnpm|yarn|bun)(?:\.cmd|\.exe)?\s+run\s+(?:typecheck|lint|build|check|verify)|(?:pnpm|yarn|bun)(?:\.cmd|\.exe)?\s+(?:typecheck|lint|build|check|verify))$/i;
const PYTHON_PYTEST_TEST = /^(?:(?:(?:python3?|py)(?:\.exe)?\s+(?:-B\s+)?-m\s+pytest)|(?:uv\s+run\s+pytest)|pytest(?:\.exe)?)(?:\s+(?:-q|--quiet|-v|-vv|--verbose|--tb=(?:short|line|no)|-r[a-zA-Z]+))*$/i;
const PYTHON_UNITTEST_TEST = /^(?:python3?|py)(?:\.exe)?\s+(?:-B\s+)?-m\s+unittest(?:\s+discover)?(?:\s+(?:-q|--quiet|-v|-vv|--verbose|-b|--buffer|-c|--catch|-f|--failfast))*$/i;
const GO_FULL_TEST = /^go(?:\.exe)?\s+test(?:\s+(?:-v|-race|-count=1|-short))*\s+\.\/\.\.\.(?:\s+(?:-v|-race|-count=1|-short))*$/i;
const RUST_FULL_TEST = /^cargo(?:\.exe)?\s+test(?:\s+(?:--workspace|--all-targets|--all-features|--quiet|-q|--verbose|-v))*$/i;
const RUNTIME_CONFIG = /(?:^|[\\/])(?:package\.json|tsconfig(?:\.[\w-]+)?\.json|pyproject\.toml|Cargo\.toml|go\.mod)$/i;
const SKIP_CHECK = /(?:跳过|不用|不要|别|不必|无需|免)(?:再|运行|跑|执行|做|进行|补跑|补)?(?:任何|相关|这些|自动)?(?:测试|验证|检查)|(?:skip|without|do not run|don.t run|no)\s+(?:(?:the|any|running|automated)\s+)*(?:tests?|verification|checks?)\b/i;
const SKIP_REVIEW = /(?:跳过|不用|不要|别|不必|无需)(?:再|调用|安排|启动|做|进行)?(?:独立|额外|子智能体|只读)?(?:复核|审查|审阅|盲审|子智能体)|(?:skip|without|no)\s+(?:(?:the|independent|extra|blind)\s+)*(?:review|subagents?)\b/i;
const SKIP_PRE_PLAN_REVIEW =
  /(?:(?:跳过|不用|不要|别|不必|无需|(?<![回避防减])免)(?:再|调用|安排|启动|做|进行)?(?:(?:这[次轮]?|本[次轮]?)(?:的)?)?(?:(?:写(?:码)?前|事前)(?:的)?)?(?:独立|额外|只读|子智能体)?(?:的)?(?:(?:计划|方案)(?:的)?(?:冷审|盲审|预审|审查|审阅|复核)|冷审|预审))|(?:别|不用|不要|无需|不必)审(?:计划|方案)|\b(?:skip|without|omit)\s+(?:(?:the|this|any|independent|extra|pre[- ]?code|pre[- ]?plan|cold)\s+)*(?:(?:pre[- ]?)?plan|cold)\s*(?:review|audit|check)\b|\bno\s+(?:(?:independent|extra|pre[- ]?code|pre[- ]?plan|cold)\s+)*(?:(?:pre[- ]?)?plan\s+(?:review|audit)|cold\s+(?:review|audit|check))\b|\b(?:do\s+not|don['’]t)\s+(?:cold[- ]?)?review\s+(?:the\s+)?plan\b/i;
const IMPLEMENTATION_PLAN_URI_PREFIX_RE = /^Comments on artifact URI: (file:\/\/[^\r\n]+)/i;
const IMPLEMENTATION_PLAN_URI_CLEAN_APPROVAL_RE =
  /^Comments on artifact URI: (file:\/\/[^\r\n]+)\r?\n\s*The user has approved this document\.(?:\s*<USER_REQUEST>|\s*$)/i;
const PLAN_URI_BASENAME_RE = /(?:^|[\\/])(?:implementation[_ -]plan(?:[_ -][^\\/]*)?|plan)\.md$/i;
const PLANNOTATOR_HARD_DENIAL_RE =
  /\b(?:your\s+plan\s+was\s+not\s+approved|plan\s+(?:was\s+)?(?:not\s+approved|rejected|denied)|changes\s+requested\s+(?:on|for)\s+(?:the\s+|this\s+)?plan)\b/i;
const STRUCTURED_PLAN_FEEDBACK_HEADING_RE =
  /(?:^|\n)\s*#{1,4}\s*(?:plan\s+feedback|plan\s+review(?:\s+comments?)?|review\s+annotations?|计划批注|方案批注|计划修订(?:意见|反馈)?|方案修订(?:意见|反馈)?|计划评审批注|方案评审批注)\s*(?:\r?\n|$)/i;
const STRUCTURED_PLAN_FEEDBACK_TAG_RE = /<\/?(?:plan_feedback|plannotator(?:_feedback)?)\b|\[plannotator\]/i;
const STRONG_PLAN_ANNOTATION_ITEM_RE =
  /(?:^|\n)\s*(?:#{1,4}\s+(?:\d+[.)]\s*)?|\d+[.)]\s+|[-*]\s+)(?:\*\*)?(?:remove\s+this(?=\s*(?:[:：]|$|\r?\n))|delete\s+this(?=\s*(?:[:：]|$|\r?\n))|replace\s+(?:this\s+)?with(?=\s*(?:[:：]|$|\r?\n))|feedback\s+on\s*:|comment\s+on\s*:|suggestion\s+on\s*:|(?:global\s+comment|general\s+feedback|inline\s+comment|deletion|replacement)(?:\s*[:：]|(?=\s*(?:$|\r?\n)))|删除此(?:处|段|行)(?=\s*(?:[:：]|$|\r?\n))|替换为\s*[:：]|(?:批注(?:内容)?|划选批注|修改意见|修订意见|打回原因|全局批注)\s*[:：])/gim;
const CONTEXTUAL_PLAN_ANNOTATION_ITEM_RE =
  /(?:^|\n)\s*(?:#{1,4}\s+(?:\d+[.)]\s*)?|\d+[.)]\s+|[-*]\s+)(?:\*\*)?针对\s*[「“"『]/gm;
const BLOCKQUOTE_LINE_RE = /(?:^|\n)\s*>\s*\S/;
const PLAN_REVIEW_CONTEXT_CUE_RE =
  /(?:(?:计划|方案|implementation[_ -]?plan|plan\.md).{0,24}(?:批注|划选|打回|退回|驳回|修订|修改意见|红线|评审)|(?:批注|划选|打回|退回|驳回|修订意见).{0,24}(?:计划|方案|implementation[_ -]?plan|plan\.md)|\b(?:plannotator|plan\s+feedback|plan\s+annotations?|revise\s+(?:your\s+|the\s+)?(?:plan|approach)|address\s+the\s+following\s+annotations?)\b)/i;
const EXPLICIT_ZH_PLAN_REJECT_ANNOTATION_RE =
  /(?:打回(?:修订|重做|修改)|划选批注|按(?:以下|下列)?批注(?:修改|修订)(?:计划|方案))/;
const CONTEXTUAL_PLAN_REVISION_ZH_RE =
  /(?:打回|退回|驳回|不通过|不同意|不批准|暂不(?:通过|批准|执行|实施)|先别(?:执行|改代码|写代码|写|动|实施)|别急着(?:执行|改|写|实施)|(?:先|请)?(?:修改|修订|调整|重写|更新|补充|完善)(?:一下)?(?:这[份个]?|该|原)?(?:计划|方案)|(?:计划|方案).{0,10}(?:改一下|再改|重改|修订|修改|调整|重写|不合理|有误|遗漏|不对|冲突)|批注|划选|红线|(?:删掉?|去掉|移除|修改|调整|改一下|换掉|重写)第\s*[0-9一二三四五六七八九十]+\s*(?:步|条|点|项|节)|(?:把)?第\s*[0-9一二三四五六七八九十]+\s*(?:步|条|点|项|节)[^\n。；！？]{0,16}(?:改|删|去|换|调|修|补|拆|合|移|重写|不要|别)|(?:但(?:是)?|不过|前提是|除了)[^\n。；！？]{0,20}(?:(?:先|请)?(?:改|修改|修订|调整|重写|更新|删|去掉|补|不要改|别改)(?:一下)?[^\n。；！？]{0,12}(?:计划|方案|第\s*[0-9一二三四五六七八九十]+\s*(?:步|条|点|项|节)|接口|schema|步骤|条款)|先别(?:执行|改|写|实施)|按(?:以下|下列|上面)?批注))/i;
const CONTEXTUAL_PLAN_REVISION_EN_RE =
  /\b(?:not\s+approved|reject(?:ed)?|den(?:y|ied)|changes\s+requested|request(?:ing)?\s+changes|revise|revision|rework|(?:update|modify|change|adjust|edit|fix|rewrite)\s+(?:the\s+|this\s+|your\s+)?plan|address\s+(?:the\s+)?(?:following\s+)?(?:annotations?|comments?|feedback)|annotations?|redline|line\s+\d+\s*:|do\s+not\s+(?:proceed|implement|execute)|don['’]t\s+(?:proceed|implement|execute)|hold\s+off|before\s+(?:implementing|executing|coding))\b|\b(?:but|however|except)\b[^\n.!?;]{0,48}\b(?:revise|update|modify|change|adjust|rewrite|remove|drop|keep\s+backwards|fix\s+(?:the\s+)?plan|step\s+\d+|section\s+\d+|before\s+(?:implementing|executing|proceeding))\b/i;
const LEADING_CD_CMD_RE = /^(?:(?:cd\s+(?:\/d\s+)?|pushd\s+|Set-Location\s+)(?:"[^"]+"|'[^']+'|[^\s;&|]+)\s*(?:&&|;)\s*)+/i;
const CD_SEGMENT_RE = /^(?:cd(?:\s+\/d)?|pushd|Set-Location(?:\s+-Path)?)\s+(.+)$/i;
const PURE_COMMENT_LINE_RE = /^\s*(?:$|\/\/|\/\*|\*\/|\*(?:\s|$)|<!--|-->|'''|"""|#(?!\[|(?:include|define|ifdef|ifndef|endif|pragma|else|elif|undef)\b|[A-Za-z_$][\w$]*\s*(?:[=;(])))/;
const CODE_STATEMENT_RE =
  /(?:[=;{}()[\]]|^\s*"[^"]+"\s*:|^\s*(?:break|continue|pass|return|raise|yield|debugger|fallthrough)\b\s*(?:(?:\/\/|#).*)?$|^\s*(?:(?:async\s+)?(?:for|with)|if|elif|else|while|try|except|finally|match|case|default)\b[^#\r\n]*:\s*(?:(?:\/\/|#).*)?$|^\s*(?:raise|yield|del|assert|global|nonlocal|await|throw|delete|goto|defer)\s+\S|\b(?:return|import|export|def|function|class|const|let|var|package|func)\s+\S)/;
const MAX_CUSTOM_SEGMENTS = 8;
const MAX_CHAIN_PARTS = 32;
const MAX_AUTO_CHAIN_SEGMENTS = 16;
const MAX_CUSTOM_CMD_LEN = 240;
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

function normalizeSkipNegations(text) {
  return String(text || "").replace(
    /(?:别|不要|请勿|不应|不可|不能|不许)\s*(?:跳过|省略)|\b(?:do\s+not|don['’]t|never|must\s+not)\s+(?:skip|omit)\b/gi,
    "执行"
  );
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

function isPlanArtifactCommentPreamble(rawInput) {
  if (typeof rawInput !== "string" || !rawInput) return false;
  const m = IMPLEMENTATION_PLAN_URI_PREFIX_RE.exec(rawInput);
  if (!m) return false;
  let isPlanUri = false;
  try {
    isPlanUri = PLAN_URI_BASENAME_RE.test(decodeURIComponent(new URL(m[1]).pathname));
  } catch {
    return false;
  }
  if (!isPlanUri) return false;
  return !IMPLEMENTATION_PLAN_URI_CLEAN_APPROVAL_RE.test(rawInput);
}

function stripCodeForPlanIntent(text) {
  return String(text || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\r\n]+`/g, " ");
}

function countPatternMatches(text, re) {
  re.lastIndex = 0;
  const matches = text.match(re);
  return matches ? matches.length : 0;
}

function hasStructuredPlanRevisionMarkers(text) {
  if (typeof text !== "string" || !text.trim()) return false;
  const stripped = stripCodeForPlanIntent(text);
  if (
    PLANNOTATOR_HARD_DENIAL_RE.test(stripped) ||
    STRUCTURED_PLAN_FEEDBACK_HEADING_RE.test(stripped) ||
    STRUCTURED_PLAN_FEEDBACK_TAG_RE.test(stripped) ||
    EXPLICIT_ZH_PLAN_REJECT_ANNOTATION_RE.test(stripped)
  ) {
    return true;
  }
  const strongCount = countPatternMatches(stripped, STRONG_PLAN_ANNOTATION_ITEM_RE);
  const hasBlockquote = BLOCKQUOTE_LINE_RE.test(stripped);
  const hasPlanCue = PLAN_REVIEW_CONTEXT_CUE_RE.test(stripped);
  if (strongCount >= 2) return true;
  if (strongCount >= 1 && (hasBlockquote || hasPlanCue)) return true;
  if (hasBlockquote && hasPlanCue) return true;
  return false;
}

/**
 * Detect structured external-tool (e.g. Plannotator) or inline artifact/chat plan
 * revision annotations so feedback on a plan is never misclassified as approval.
 */
export function isPlanRevisionFeedback(inputEnvelope, { followsPlan = false } = {}) {
  const raw = typeof inputEnvelope === "string" ? inputEnvelope : "";
  if (!raw.trim()) return false;
  if (isPlanArtifactCommentPreamble(raw)) return true;
  const request = unwrapUserRequestText(raw);
  if (!request) return false;
  if (hasStructuredPlanRevisionMarkers(request)) return true;
  if (!followsPlan) return false;
  const stripped = stripCodeForPlanIntent(request).trim();
  if (!stripped) return false;
  if (CONTEXTUAL_PLAN_REVISION_ZH_RE.test(stripped) || CONTEXTUAL_PLAN_REVISION_EN_RE.test(stripped)) {
    return true;
  }
  if (
    BLOCKQUOTE_LINE_RE.test(stripped) ||
    countPatternMatches(stripped, STRONG_PLAN_ANNOTATION_ITEM_RE) >= 1 ||
    countPatternMatches(stripped, CONTEXTUAL_PLAN_ANNOTATION_ITEM_RE) >= 1
  ) {
    return true;
  }
  return false;
}

export function confirmsPlanReply(reply) {
  const raw = typeof reply === "string" ? reply.trim() : "";
  if (!raw) return false;
  if (/[\r\n]/.test(raw) || /^\s*(?:#|>|[-*]\s|\d+[.)]\s)/.test(raw)) return false;
  if (isPlanRevisionFeedback(raw, { followsPlan: true })) return false;
  const text = raw.replace(/[。.!！\s]+$/, "");
  if (!text) return false;
  if (/^(?:ok(?:ay)?|yes|approved?|proceed|go ahead|implement (?:the|this) plan)$/i.test(text)) return true;
  const approval = /^(?:确认|同意|批准|通过|可以|好的?|没问题)(?:该?(?:方案|计划))?/.exec(text);
  if (approval?.[0] === text) return true;
  const action = text.slice(approval?.[0].length ?? 0).replace(/^[，,、\s]+/, "");
  return /^(?:请|先)?(?:按(?:照)?(?:此|该|这个|上面|上述)?(?:计划|方案)(?:执行|实施)|继续(?:执行|实施|推进)?|开始(?:执行|实施)|执行|实施)$/.test(action);
}

export function classifyPlanReply(inputEnvelope, { followsPlan = false, hasApprovedNotice = false } = {}) {
  const raw = typeof inputEnvelope === "string" ? inputEnvelope : "";
  const request = unwrapUserRequestText(raw);
  if (isPlanRevisionFeedback(raw, { followsPlan: Boolean(followsPlan || hasApprovedNotice) })) {
    return { decision: "revision_requested", reason: "plan_revision_feedback" };
  }
  const confirmed = confirmsPlanReply(request);
  if (hasApprovedNotice && (!request || confirmed)) {
    return { decision: "approved", reason: "approved_notice" };
  }
  if (followsPlan && confirmed) {
    return { decision: "approved", reason: "chat_approval" };
  }
  return { decision: "none", reason: "" };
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
// a comment replacement as executable code. With no usable before/after or
// explicit create payload there is insufficient evidence to enforce a check.
function changesCode(before, after) {
  if (typeof before !== "string" || typeof after !== "string") return false;
  const oldLines = before.split(/\r?\n/);
  const newLines = after.split(/\r?\n/);
  let first = 0, lastOld = oldLines.length, lastNew = newLines.length;
  while (first < lastOld && first < lastNew && oldLines[first] === newLines[first]) first++;
  while (lastOld > first && lastNew > first && oldLines[lastOld - 1] === newLines[lastNew - 1]) {
    lastOld--; lastNew--;
  }
  const changed = [...oldLines.slice(first, lastOld), ...newLines.slice(first, lastNew)];
  // Omit comment-bearing edits conservatively, including trailing comments and
  // block/docstring boundaries. Unknown mixed prose should not interrupt Stop.
  return changed.some(line => CODE_STATEMENT_RE.test(line)) &&
    changed.every(line => !/(?:\/\/|\/\*|\*\/|#|<!--|-->|'''|"""|^\s*\*)/.test(line));
}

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

function codePaths(tool, args, allowConfig, { delivery = false } = {}) {
  const target = args.Path ?? args.path ?? args.TargetFile ?? args.targetFile ?? args.filePath ?? args.AbsolutePath;
  const edits = tool === "apply_edits" ? decoded(args.edits) :
    decoded(args.ReplacementChunks ?? args.replacementChunks ?? [args]);
  if (!Array.isArray(edits)) return [];
  const checkHunk = delivery ? changesCodeForDelivery : changesCode;
  const result = [];
  for (const edit of edits) {
    if (!edit || typeof edit !== "object") continue;
    const file = decoded(tool === "apply_edits" ? edit.path : target);
    if (typeof file !== "string" || !(SOURCE.test(file) || (allowConfig && RUNTIME_CONFIG.test(file))) || EXAMPLE.test(file)) continue;
    const hunks = decoded(edit.hunks) ?? [edit];
    const changed = Array.isArray(hunks) && hunks.some(h => h && checkHunk(
      sourceText(h.target ?? h.Target ?? h.TargetContent ?? h.old_text ?? h.oldText ?? h.find),
      sourceText(h.replacement ?? h.Replacement ?? h.ReplacementContent ?? h.new_text ?? h.newText ?? h.replace)
    ));
    const nativeWrite = tool === "write_file" || tool === "write_to_file";
    const create = nativeWrite ? sourceText(args.CodeContent ?? args.Content ?? args.content) : edit.create;
    const overwrite = decoded(nativeWrite ? args.Overwrite ?? args.overwrite : edit.overwrite);
    const wroteCode = typeof create === "string" && create.split(/\r?\n/).some(line => checkHunk("", line));
    if (changed || wroteCode) {
      // The desktop can say "Created file." even for a whole-file overwrite.
      // This proves a source write for opt-in review, but without a before-image
      // only an explicit create or a substantive hunk can force verification.
      result.push({ file, canRequireCheck: changed || (nativeWrite ? overwrite === false : overwrite !== true) });
    }
  }
  return result;
}

// Walk ancestors of this edit only, stopping at its workspace or nearest package
// boundary. The Hook never executes project code and does no repository scan.
function projectFor(dir, root, cache) {
  if (cache.has(dir)) return cache.get(dir);
  let found = null;
  for (let current = dir; inside(root, current); current = path.dirname(current)) {
    const manifest = path.join(current, "package.json");
    if (fs.existsSync(manifest)) {
      found = { scope: current, command: "" };
      try {
        const st = fs.lstatSync(manifest);
        if (st.isFile() && st.size <= 256 * 1024) {
          const json = JSON.parse(fs.readFileSync(manifest, "utf8").replace(/^\uFEFF/, ""));
          const script = json.scripts?.test;
          if (typeof script === "string" && script.trim() && !/^(?:echo\b|exit\b|true\b)/i.test(script.trim())) {
            const pm = /^(pnpm|yarn|bun)@/.exec(json.packageManager)?.[1] ?? "npm";
            found.command = pm + " test";
          }
        }
      } catch {}
      break;
    }
    if (["go.mod", "Cargo.toml", "pyproject.toml", "setup.cfg"].some(f => fs.existsSync(path.join(current, f)))) {
      found = { scope: current, command: "" };
      break;
    }
    if (current === root || path.dirname(current) === current) break;
  }
  cache.set(dir, found);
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
  const scriptMatch = /^(?:npm|pnpm|yarn|bun)(?:\.cmd|\.exe)?\s+(?:run\s+)?(typecheck|lint|build|check|verify)$/i.exec(normalized);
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
  const matches = String(text || "").matchAll(/(?:`([^\r\n`]{1,64})`|(?:验证|测试命令|验收命令|运行|run|verify with|validation)\s*[:：]?\s*([^\n。，；;`]{1,64}))/gi);
  const cmds = [...new Set([...matches].map(m => (m[1] ?? m[2]).trim().replace(/[.!]$/, "").replace(/[ \t]+/g, " ")).filter(checkCommand))];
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
      const itemDir = item?.cwd ? location(item.cwd, cwd) : cwd;
      rawEntries.push({ raw: itemCmd, runDir: itemDir });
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

// Bind scope at dispatch time (background checks may finish after later edits).
// Keep no source snippets or arbitrarily user-supplied shell strings on disk.
export function planToolEvidence(plan, tool, args, payload, command) {
  if (!plan?.key) return null;
  const ctx = resolveToolWorkspaceContext(args, payload, { fallbackToHostCwd: false });
  if (!ctx) return null;
  const { cwd, findRoot, cwdAmbiguous } = ctx;
  const effectiveCwd = cwdAmbiguous ? "" : cwd;
  const packages = new Map();
  let wroteSource = false;
  const edited = new Map();
  const files = [];
  for (const edit of codePaths(tool, args, Boolean(plan.requested))) {
    const file = location(edit.file, effectiveCwd);
    const root = file && findRoot(file);
    if (!root || EXAMPLE.test(path.relative(root, file))) continue;
    const detected = projectFor(path.dirname(file), root, packages);
    const requested = plan.requested && plan.requested.scope === (detected?.scope ?? root) ? plan.requested : null;
    if (RUNTIME_CONFIG.test(file) && !requested) continue;
    wroteSource = true;
    const pkg = requested ?? detected;
    if (pkg && edit.canRequireCheck) edited.set(pkg.scope, pkg);
    if (tool === "apply_edits") recordEditedFile(files, file, edit.file, pkg?.scope || root, edit.canRequireCheck ? pkg : null);
  }

  const rawEntries = extractToolCommandEntries(tool, args, command, effectiveCwd);

  let checked = null;
  const checkedSegments = [];
  const multiEntry = rawEntries.length > 1;
  if (rawEntries.length === 1) {
    const singleEntry = rawEntries[0];
    const check = checkCommand(singleEntry.raw);
    const checkRoot = check && singleEntry.runDir && findRoot(singleEntry.runDir);
    const pkg = checkRoot && (projectFor(singleEntry.runDir, checkRoot, packages) ??
      (singleEntry.runDir === plan.requested?.scope ? plan.requested : null));
    if (pkg && pkg.scope === singleEntry.runDir) {
      checked = { scope: pkg.scope, command: check };
    }
  }

  const seenPlanSegs = new Set();
  for (const entry of rawEntries) {
    const resolvedSegs = resolveExecutedSegments(entry.raw, entry.runDir);
    if (!resolvedSegs.length) continue;
    const isChain = multiEntry || resolvedSegs.length > 1;
    for (const seg of resolvedSegs) {
      const norm = normalizeSingleCheckCommand(seg.raw);
      if (!norm || !seg.runDir) continue;
      const checkRoot = findRoot(seg.runDir);
      if (!checkRoot) continue;
      const pkg = projectFor(seg.runDir, checkRoot, packages) ??
        (seg.runDir === plan.requested?.scope ? plan.requested : null);
      if (!pkg || pkg.scope !== seg.runDir) continue;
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

// Store one edit watermark and the most recent terminal result per package.
// Replay is idempotent, including after the JSONL tail has been compacted.
export function advancePlan(plan, events) {
  if (!plan) return plan;
  const next = { ...plan, scopes: { ...plan.scopes } };
  const recordPlanCheck = (dir, command, step, failed) => {
    const scope = { ...next.scopes[dir] };
    // Project-wide npm test from multiple managers has one semantic key.
    const receipt = scope.checks?.[command];
    if (!receipt || step >= receipt.step) {
      scope.checks = { ...scope.checks, [command]: { step, passed: !failed, known: !failed || receipt?.known === true } };
      next.scopes[dir] = scope;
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
        const scope = { ...next.scopes[ed.scope] };
        if (scope.editStep === undefined || step >= scope.editStep) {
          scope.editStep = step;
          scope.declared = ed.command;
          next.scopes[ed.scope] = scope;
        }
      }
    }
    if (ev.kind === "cmd" && ev.terminal) {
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
  for (const [dir, scope] of Object.entries(plan?.scopes ?? {})) {
    if (scope.editStep === undefined) continue;
    const receipts = scope.checks ?? {};
    const command = scope.declared || Object.keys(receipts).find(cmd => receipts[cmd].known);
    if (!command) continue;
    const receipt = receipts[checkCommand(command)];
    if (receipt && receipt.step >= scope.editStep) {
      if (!receipt.passed) pending.push({ dir, command, failed: true });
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

function hasTestsDir(dir) {
  return ["tests", "test"].some(name => {
    try {
      return fs.statSync(path.join(dir, name)).isDirectory();
    } catch {
      return false;
    }
  });
}

function hasGoTestFiles(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).some(e => e.isFile() && /_test\.go$/i.test(e.name));
  } catch {
    return false;
  }
}

function stripLeadingCdAndRedirect(cmd) {
  if (typeof cmd !== "string") return "";
  return cmd
    .trim()
    .replace(LEADING_CD_CMD_RE, "")
    .replace(/\s+2>&1\s*$/, "")
    .trim();
}

function stripTrailingStderrRedirect(cmd) {
  if (typeof cmd !== "string") return "";
  return cmd.trim().replace(/\s+2>&1\s*$/, "").trim();
}

/**
 * Safely split a shell command string on `&&` (and `;` ONLY immediately after a
 * `cd`/`pushd`/`Set-Location` segment), while rejecting unquoted operators that
 * can mask a test failure (`||`, `|`, non-cd `;`, standalone `&`, backticks, `$(`),
 * empty chain segments, and unclosed quotes.
 */
function parseStrictAndChain(rawCmd, { maxParts = MAX_CHAIN_PARTS } = {}) {
  if (typeof rawCmd !== "string" || !rawCmd.trim()) {
    return { ok: true, parts: [], errorCode: "", error: "" };
  }
  const s = rawCmd.trim();
  const parts = [];
  let cur = "";
  let quote = "";
  let lastSep = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      cur += ch;
      if (ch === quote && (quote === "'" || !isEscapedByBackslash(s, i))) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "`" || (ch === "$" && s[i + 1] === "(")) {
      return {
        ok: false,
        parts: null,
        errorCode: "unsupported_syntax",
        error: "自定义验证命令不支持命令替换语法（反引号或 $()）"
      };
    }
    if (ch === "|") {
      // Both `||` and pipe `|` can mask non-zero exit codes
      return {
        ok: false,
        parts: null,
        errorCode: "unsupported_syntax",
        error: "自定义验证命令不支持管道（|）或逻辑或（||）"
      };
    }
    if (ch === ";") {
      const seg = cur.trim();
      if (!seg) {
        return {
          ok: false,
          parts: null,
          errorCode: "empty_segment",
          error: "自定义验证命令包含空的分号命令段"
        };
      }
      if (!CD_SEGMENT_RE.test(seg)) {
        return {
          ok: false,
          parts: null,
          errorCode: "unsupported_syntax",
          error: "自定义验证命令仅允许在 cd/pushd/Set-Location 后使用分号（;），其余多段请使用 && 连接"
        };
      }
      parts.push(seg);
      cur = "";
      lastSep = ";";
      if (parts.length > maxParts) {
        return {
          ok: false,
          parts: null,
          errorCode: "too_many_segments",
          error: `自定义验证命令分段过多（最多支持 ${MAX_CUSTOM_SEGMENTS} 个执行段）`
        };
      }
      continue;
    }
    if (ch === "&") {
      if (s[i + 1] === "&") {
        const seg = cur.trim();
        if (!seg) {
          return {
            ok: false,
            parts: null,
            errorCode: "empty_segment",
            error: "自定义验证命令包含空的 && 命令段"
          };
        }
        parts.push(seg);
        cur = "";
        lastSep = "&&";
        i++;
        if (parts.length > maxParts) {
          return {
            ok: false,
            parts: null,
            errorCode: "too_many_segments",
            error: `自定义验证命令分段过多（最多支持 ${MAX_CUSTOM_SEGMENTS} 个执行段）`
          };
        }
        continue;
      }
      // Allow fd redirection like `2>&1` or `>&2`, reject background `&`
      if (s[i - 1] === ">" || s[i + 1] === ">") {
        cur += ch;
        continue;
      }
      return {
        ok: false,
        parts: null,
        errorCode: "unsupported_syntax",
        error: "自定义验证命令不支持后台操作符（&）"
      };
    }
    cur += ch;
  }
  if (quote) {
    return {
      ok: false,
      parts: null,
      errorCode: "unclosed_quote",
      error: "自定义验证命令存在未闭合的引号"
    };
  }
  const tail = cur.trim();
  if (!tail) {
    if (lastSep) {
      return {
        ok: false,
        parts: null,
        errorCode: "empty_segment",
        error: `自定义验证命令末尾存在悬空的 ${lastSep}`
      };
    }
  } else {
    parts.push(tail);
    if (parts.length > maxParts) {
      return {
        ok: false,
        parts: null,
        errorCode: "too_many_segments",
        error: `自定义验证命令分段过多（最多支持 ${MAX_CUSTOM_SEGMENTS} 个执行段）`
      };
    }
  }
  return { ok: true, parts, errorCode: "", error: "" };
}

function isEscapedByBackslash(str, idx) {
  let count = 0;
  for (let j = idx - 1; j >= 0 && str[j] === "\\"; j--) count++;
  return count % 2 === 1;
}

export function collapseUnquotedWhitespace(raw) {
  if (typeof raw !== "string" || !raw) return "";
  let out = "";
  let quote = "";
  let pendingSpace = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      out += ch;
      if (ch === quote && (quote === "'" || !isEscapedByBackslash(raw, i))) {
        quote = "";
      }
      continue;
    }
    if (ch === " " || ch === "\t") {
      if (out.length > 0) pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      out += " ";
      pendingSpace = false;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    }
    out += ch;
  }
  return out;
}

function formatCdTargetForDisplay(dir) {
  if (!dir) return "";
  if (/[\s'"]/.test(dir)) {
    return `"${dir.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }
  return dir;
}

function splitStrictAndChain(rawCmd) {
  const res = parseStrictAndChain(rawCmd);
  return res.ok ? res.parts : null;
}

function parseCdTarget(segment) {
  const m = CD_SEGMENT_RE.exec(segment.trim());
  if (!m) return null;
  const rawTarget = m[1].trim();
  if (!rawTarget || rawTarget === "-" || /[$%`*?<>|;]/.test(rawTarget)) return undefined;
  const quoted = /^(['"])([\s\S]+)\1$/.exec(rawTarget);
  return quoted ? quoted[2] : rawTarget.trim();
}

export function splitChainedCommands(rawCmd) {
  const parts = splitStrictAndChain(rawCmd);
  if (!parts) return [];
  const out = [];
  for (const part of parts) {
    const cdTarget = parseCdTarget(part);
    if (cdTarget === undefined) return [];
    if (cdTarget !== null) continue;
    const cleaned = stripTrailingStderrRedirect(part);
    if (cleaned) out.push(cleaned);
    if (out.length > MAX_AUTO_CHAIN_SEGMENTS) return [];
  }
  return out;
}

/**
 * Walk `&&` (and cd `;`) segments sequentially, resolving `cd`/`pushd`/`Set-Location`
 * into each executable segment's true `runDir` so neither leading nor mid-chain `cd`
 * can misattribute a check to the wrong package.
 */
function resolveExecutedSegments(rawCmd, initialDir) {
  const parts = splitStrictAndChain(rawCmd);
  if (!parts || !parts.length) return [];
  let curDir = initialDir;
  const resolved = [];
  for (const part of parts) {
    const cdTarget = parseCdTarget(part);
    if (cdTarget === undefined) return [];
    if (cdTarget !== null) {
      const nextDir = location(cdTarget, curDir);
      if (!nextDir) return [];
      curDir = nextDir;
      continue;
    }
    const cleanSeg = stripTrailingStderrRedirect(part);
    if (!cleanSeg) continue;
    resolved.push({ raw: cleanSeg, runDir: curDir });
    if (resolved.length > MAX_AUTO_CHAIN_SEGMENTS) return [];
  }
  return resolved;
}

export function normalizeCustomSegment(segment) {
  const cleaned = collapseUnquotedWhitespace(stripLeadingCdAndRedirect(segment));
  if (!cleaned) return "";
  let norm = cleaned
    .replace(/^(npm|pnpm|yarn|bun|npx|pytest|go|cargo|node)(?:\.cmd|\.exe)?(?=\s|$)/i, (_, bin) => bin.toLowerCase())
    .replace(/^(?:python3?|py)(?:\.exe)?(?=\s|$)/i, "python");
  if (/^npm (?:t|run test)$/i.test(norm)) norm = "npm test";
  else if (/^(pnpm|yarn|bun) run test$/i.test(norm)) norm = norm.replace(/ run test$/i, " test");
  return redactBasicSecrets(norm).slice(0, 240);
}

/**
 * Single authoritative parser/validator shared by settings save (API/CLI) and
 * execution-time delivery gate evaluation. Rejects >8 executable segments and
 * unsupported shell syntax explicitly without silent truncation or fallback.
 */
export function inspectCustomCheckCommand(raw, { maxLen = MAX_CUSTOM_CMD_LEN } = {}) {
  if (typeof raw !== "string") {
    return {
      ok: false,
      empty: false,
      normalized: "",
      spec: null,
      errorCode: "invalid_type",
      error: "deliveryTestCommand must be a string"
    };
  }
  if (/[\x00-\x08\x0a-\x1f\x7f]/.test(raw)) {
    return {
      ok: false,
      empty: false,
      normalized: "",
      spec: null,
      errorCode: "control_chars",
      error: "deliveryTestCommand must be a single-line command without control characters"
    };
  }
  const normalized = collapseUnquotedWhitespace(raw);
  if (!normalized) {
    return { ok: true, empty: true, normalized: "", spec: null, errorCode: "", error: "" };
  }
  if (normalized.length > maxLen) {
    return {
      ok: false,
      empty: false,
      normalized,
      spec: null,
      errorCode: "too_long",
      error: `deliveryTestCommand must be at most ${maxLen} characters`
    };
  }
  const parsed = parseStrictAndChain(normalized);
  if (!parsed.ok) {
    return {
      ok: false,
      empty: false,
      normalized,
      spec: null,
      errorCode: parsed.errorCode,
      error: parsed.error
    };
  }
  let curSubDir = "";
  let execCount = 0;
  const seen = new Set();
  const segments = [];
  for (const part of parsed.parts) {
    const cdTarget = parseCdTarget(part);
    if (cdTarget === undefined) {
      return {
        ok: false,
        empty: false,
        normalized,
        spec: null,
        errorCode: "unsupported_cd",
        error: "自定义验证命令包含不支持的目录切换目标（不支持 -、环境变量或通配符）"
      };
    }
    if (cdTarget !== null) {
      curSubDir = curSubDir && !path.isAbsolute(cdTarget) ? path.join(curSubDir, cdTarget) : cdTarget;
      continue;
    }
    const rawSeg = stripTrailingStderrRedirect(part);
    const key = normalizeCustomSegment(rawSeg);
    if (!key) {
      return {
        ok: false,
        empty: false,
        normalized,
        spec: null,
        errorCode: "empty_segment",
        error: "自定义验证命令包含空执行段"
      };
    }
    execCount += 1;
    if (execCount > MAX_CUSTOM_SEGMENTS) {
      return {
        ok: false,
        empty: false,
        normalized,
        spec: null,
        errorCode: "too_many_segments",
        error: `自定义验证命令最多支持 ${MAX_CUSTOM_SEGMENTS} 个执行段（当前超出上限）`
      };
    }
    const dedupKey = `${pathKey(curSubDir)}\0${key}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    segments.push({
      raw: curSubDir && curSubDir !== "." ? `cd ${formatCdTargetForDisplay(curSubDir)} && ${rawSeg}` : rawSeg,
      key,
      subDir: curSubDir
    });
  }
  if (!segments.length) {
    return {
      ok: false,
      empty: false,
      normalized,
      spec: null,
      errorCode: "no_command_segment",
      error: "自定义验证命令未包含可执行验证段"
    };
  }
  return {
    ok: true,
    empty: false,
    normalized,
    spec: {
      raw: normalized,
      fullKey: segments.map(s => s.key).join(" && "),
      segments
    },
    errorCode: "",
    error: ""
  };
}

export function parseCustomCheckSpec(customCommand) {
  const res = inspectCustomCheckCommand(customCommand);
  return res.ok && !res.empty ? res.spec : null;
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

function detectNodePackageManager(dir, json) {
  const fromField = /^(pnpm|yarn|bun)@/.exec(json?.packageManager)?.[1];
  if (fromField) return fromField;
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

function inspectManifestsInDir(current, fileDir, root) {
  const candidates = [];

  const pkgPath = path.join(current, "package.json");
  if (fs.existsSync(pkgPath)) {
    let command = "";
    try {
      const text = readSmallText(pkgPath);
      if (text) {
        const json = JSON.parse(text);
        const script = json.scripts?.test;
        if (typeof script === "string" && script.trim() && !/^(?:echo\b|exit\b|true\b)/i.test(script.trim())) {
          command = `${detectNodePackageManager(current, json)} test`;
        }
      }
    } catch {}
    candidates.push({ scope: current, root, command, family: "node" });
  }

  const pytestIni = path.join(current, "pytest.ini");
  const pyproject = path.join(current, "pyproject.toml");
  const setupCfg = path.join(current, "setup.cfg");
  if (fs.existsSync(pytestIni)) {
    candidates.push({ scope: current, root, command: "pytest", family: "python" });
  } else if (fs.existsSync(pyproject)) {
    const text = readSmallText(pyproject);
    const hasPytest = /\[tool\.pytest(?:\.|\])/i.test(text) || hasTestsDir(current);
    candidates.push({ scope: current, root, command: hasPytest ? "pytest" : "", family: "python" });
  } else if (fs.existsSync(setupCfg)) {
    const text = readSmallText(setupCfg);
    const hasPytest = /\[tool:pytest\]/i.test(text) || hasTestsDir(current);
    candidates.push({ scope: current, root, command: hasPytest ? "pytest" : "", family: "python" });
  }

  if (fs.existsSync(path.join(current, "go.mod"))) {
    const hasGoTests = hasGoTestFiles(fileDir) || hasGoTestFiles(current) || hasTestsDir(current);
    candidates.push({ scope: current, root, command: hasGoTests ? "go test ./..." : "", family: "go" });
  }

  const cargoToml = path.join(current, "Cargo.toml");
  if (fs.existsSync(cargoToml)) {
    const text = readSmallText(cargoToml);
    const hasCargoSuite =
      /\[(?:package|workspace)\]/i.test(text) &&
      (hasTestsDir(current) || /\[dev-dependencies\]/i.test(text) || fs.existsSync(path.join(current, "src")));
    candidates.push({ scope: current, root, command: hasCargoSuite ? "cargo test" : "", family: "rust" });
  }

  return candidates;
}

export function detectDeliveryProject(fileDir, root, cache = new Map(), editedFile = "") {
  const pref = familyForEditedFile(editedFile);
  const cacheKey = `${pathKey(fileDir)}\0${pathKey(root)}\0${pref}`;
  if (cache.has(cacheKey)) return cache.get(cacheKey);

  let found = null;
  for (let current = fileDir; inside(root, current); current = path.dirname(current)) {
    const candidates = inspectManifestsInDir(current, fileDir, root);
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
  cache.set(cacheKey, result);
  return result;
}

export function matchesCustomCheckCommand(rawCmd, customCommand) {
  const spec = parseCustomCheckSpec(customCommand);
  if (!spec || typeof rawCmd !== "string" || !rawCmd.trim()) return false;
  const segs = splitChainedCommands(rawCmd).map(normalizeCustomSegment).filter(Boolean);
  if (!segs.length) return false;
  const specKeys = new Set(spec.segments.map(s => s.key));
  return segs.some(k => specKeys.has(k));
}

export function deliveryGateToolEvidence(gate, tool, args, payload, command, customCommand = "") {
  if (!gate?.key) return null;
  const ctx = resolveToolWorkspaceContext(args, payload, { fallbackToHostCwd: true });
  if (!ctx) return null;
  const { cwd, findRoot, cwdAmbiguous } = ctx;
  const effectiveCwd = cwdAmbiguous ? "" : cwd;
  const packages = new Map();
  const customCheck = inspectCustomCheckCommand(customCommand);
  const hasValidCustom = customCheck.ok && !customCheck.empty;
  const hasInvalidCustom = !customCheck.ok && !customCheck.empty;
  const hasChainedRequest = Boolean(!hasValidCustom && !hasInvalidCustom && gate.requested?.command?.includes("&&"));
  const trackCustomSegments = hasValidCustom || hasChainedRequest;

  let wroteSource = false;
  const edited = new Map();
  const files = [];
  for (const edit of codePaths(tool, args, true, { delivery: true })) {
    const file = location(edit.file, effectiveCwd);
    const root = file && findRoot(file);
    if (!root || EXAMPLE.test(path.relative(root, file))) continue;
    const pkg = detectDeliveryProject(path.dirname(file), root, packages, file);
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
    const isChain = multiEntry || resolvedSegs.length > 1;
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
      const pkg = detectDeliveryProject(group.runDir, group.root, packages);
      let autoKeys = [];
      if (pathKey(pkg.scope) === pathKey(group.runDir)) {
        autoKeys = [...new Set(group.rawSegs.map(autoCheckCanonicalKey).filter(Boolean))];
      }
      const autoKey = autoKeys.length === 1 ? autoKeys[0] : "";
      const segments = trackCustomSegments
        ? group.rawSegs.map(normalizeCustomSegment).filter(Boolean)
        : [];
      if (!autoKeys.length && !segments.length) continue;
      checked.push({
        runDir: group.runDir,
        root: group.root,
        autoKey,
        ...(autoKeys.length > 0 ? { autoKeys } : {}),
        ...(isChain ? { isChain: true } : {}),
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

    if (ev.kind === "cmd" && ev.terminal && Array.isArray(data.checked)) {
      for (const entry of data.checked) {
        if (!entry?.runDir) continue;
        const dKey = pathKey(entry.runDir);
        const autoKeys =
          Array.isArray(entry.autoKeys) && entry.autoKeys.length > 0
            ? entry.autoKeys
            : entry.autoKey
              ? [entry.autoKey]
              : [];
        if (autoKeys.length > 0) {
          progress = addEditBoundary(progress, order);
          // Multi-segment chains only credit individual segments on trusted terminal success;
          // failure short-circuit cannot prove which segment passed and must not pollute untouched scopes.
          if (!entry.isChain || !ev.failed) {
            const prevScope = next.scopes[dKey] || {};
            const autoChecks = { ...(prevScope.autoChecks || {}) };
            for (const ak of autoKeys) {
              if (!ak) continue;
              autoChecks[ak] = mergeReceipt(autoChecks[ak], { order, passed: !ev.failed });
            }
            next.scopes[dKey] = { ...prevScope, dir: prevScope.dir || entry.runDir, autoChecks };
          }
        }
        if (customSpec && Array.isArray(entry.segments) && entry.segments.length > 0) {
          for (const segKey of entry.segments) {
            if (!segKey) continue;
            if (customKeySet?.has(segKey)) progress = addEditBoundary(progress, order);
            if (entry.isChain && ev.failed) continue;
            const rKey = `${dKey}\0${segKey}`;
            next.customReceipts[rKey] = mergeReceipt(next.customReceipts[rKey], {
              runDir: entry.runDir,
              root: entry.root || "",
              segKey,
              order,
              passed: !ev.failed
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
      if (
        matchingOrigEdits &&
        matchingOrigEdits.length > 0 &&
        receiptStatus(receipt, matchingOrigEdits) === "passed"
      ) {
        const minPassTs = maxTsOf(matchingCarriedEdits) + 1;
        const origPassTs = bestPassingTs(receipt, matchingOrigEdits);
        const passTs = Math.min(passCapTs, Math.max(minPassTs, origPassTs || passCapTs));
        nextAutoChecks[cmdKey] = {
          order: { stepIdx: null, ts: passTs, sub: 0 },
          passed: true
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
