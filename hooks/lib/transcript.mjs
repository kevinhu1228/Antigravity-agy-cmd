import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  classifyModelTier,
  extractActiveSlashCommands,
  hasMeaningfulArtifactMeta,
  isBrainArtifactPlanPath,
  isCompactSlashCommand,
  isDowngradedLightModel,
  isResumeNormalSessionRequest,
  nonEmptyString,
  normalizeSubagentRole,
  unwrapUserRequestText
} from "./common.mjs";
import {
  computeTranscriptGeneration,
  lookupConfirmedWorkerIdentity,
  recordConfirmedWorkerIdentity
} from "./diagnostics.mjs";
import { confirmsPlanReply, isPlanRevisionFeedback } from "./command-intent.mjs";
import { extractInvokeSubagentResearchTargets, parseResearchVerdict } from "./integrity-guard.mjs";

const HEAD_READ_BYTES = 64 * 1024;
const TAIL_READ_BYTES = 256 * 1024;

const KNOWN_STEP_TYPES = new Set([
  "USER_INPUT",
  "PLANNER_RESPONSE",
  "SYSTEM_MESSAGE",
  "ERROR_MESSAGE",
  "GENERIC",
  "TOOL_CALL",
  "TOOL_RESULT",
  "THINKING",
  "METADATA"
]);
const HOST_RATE_LIMIT_RE =
  /\bRESOURCE_EXHAUSTED\b|\(code 429\)|\bHTTP 429\b|No capacity available|would have ended on a model turn/i;

export function isHostRateLimitErrorStep(step) {
  if (!step || typeof step !== "object") return false;
  return (
    step.source === "SYSTEM" &&
    step.type === "ERROR_MESSAGE" &&
    typeof step.error === "string" &&
    HOST_RATE_LIMIT_RE.test(step.error)
  );
}
const STRUCTURED_PLAN_MARKER_RE = /<!--\s*agy-cmd:awaiting-(?:plan-approval|user-input)\s*-->/i;
const INLINE_PLAN_HEADING_RE =
  /(?:^|\n)[ \t]*#{1,3}[ \t]*(?:\*\*)?(?:(?:实施计划|修改方案|变更方案)(?=$|[\r\n\s:：\-—–(（\[【*])|(?:Implementation Plan|Proposed Plan)\b)/i;
const GRILL_BADGE_RE = /\[agy-cmd\s*→\s*\/grill-me\s*追问\]/;
const QUESTION_LEAD_IN_RE =
  /问题|拍板|确认|对齐|方向|选项|选择|边界|细节|节点|范围|粒度|力度|偏好|取舍|决策|卡片|选完|敲定|\b(?:questions?|options?|choices?|clarif(?:y|ying|ications?)|confirm(?:ation)?|decide|choose)\b/i;

const MESSAGE_SENDER_RE = /\[Message\]\s+timestamp=\S+(?:[ \t]+(?!content=|sender=)[\w-]+=\S+)*[ \t]+sender=([^\s\]]+)/i;
const HOST_IDLE_WAKEUP_NOTICE_RE = /^\[Notice\]\s+The conversation has been idle for \d+m with background tasks or subagents still running\.(?: You can check their status or stop anything that is stuck or no longer needed\.)?$/;
const HOST_MESSAGE_PREAMBLE = "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.";

function messageSender(content) {
  return content.match(MESSAGE_SENDER_RE)?.[1]?.toLowerCase() || "";
}

function extractMessageBody(content) {
  if (typeof content !== "string" || !content) return "";
  let text = content.trim();
  if (text.startsWith(HOST_MESSAGE_PREAMBLE)) {
    text = text.slice(HOST_MESSAGE_PREAMBLE.length).trim();
  }
  if (text.startsWith("<SYSTEM_MESSAGE>")) {
    text = text.slice("<SYSTEM_MESSAGE>".length);
    const endIdx = text.lastIndexOf("</SYSTEM_MESSAGE>");
    if (endIdx >= 0) text = text.slice(0, endIdx);
    text = text.trim();
  }
  const contentIdx = text.search(/\bcontent=/);
  if (contentIdx >= 0) {
    return text.slice(contentIdx + "content=".length).trim();
  }
  return text;
}

function isRejectedSubagentReceiptItem(item) {
  return Boolean(item && typeof item === "object" && (item.error || item.success === false || item.status === "ERROR"));
}

function extractEmbeddedJsonValue(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed[0] === "{" || trimmed[0] === "[") {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {}
  }
  const start = trimmed.search(/[\[{]/);
  if (start < 0) return null;
  const stack = [trimmed[start] === "{" ? "}" : "]"];
  let inString = false;
  let escaped = false;
  for (let i = start + 1; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") stack.push("}");
    else if (ch === "[") stack.push("]");
    else if (ch === "}" || ch === "]") {
      if (stack[stack.length - 1] !== ch) return null;
      stack.pop();
      if (stack.length === 0) {
        try {
          const parsed = JSON.parse(trimmed.slice(start, i + 1));
          return parsed && typeof parsed === "object" ? parsed : null;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function extractSubagentReceiptList(parsed) {
  if (!parsed || typeof parsed !== "object") return null;
  if (Array.isArray(parsed)) return parsed;
  return Array.isArray(parsed.subagents)
    ? parsed.subagents
    : Array.isArray(parsed.results)
      ? parsed.results
      : Array.isArray(parsed.agents)
        ? parsed.agents
        : null;
}

function matchesSubagentReceiptRole(item, index, role, dispatch, targetIdxSet) {
  const itemType = normalizeSubagentRole(item.TypeName ?? item.typeName ?? item.type_name ?? item.type);
  return (
    itemType === role ||
    (!itemType && dispatch.kind === "batch" && targetIdxSet?.has(index)) ||
    (!itemType && dispatch.kind === "flat" && index === 0)
  );
}

function isReceiptRejectedForRole(parsed, dispatch, role) {
  if (!parsed || typeof parsed !== "object") return false;
  if (isRejectedSubagentReceiptItem(parsed)) return true;
  const list = extractSubagentReceiptList(parsed);
  if (!list) return false;
  const targetIdxSet = Array.isArray(dispatch?.targetIndices) ? new Set(dispatch.targetIndices) : null;
  const targets = list.filter(
    (item, i) => item && typeof item === "object" && matchesSubagentReceiptRole(item, i, role, dispatch, targetIdxSet)
  );
  return targets.length > 0 && targets.every(isRejectedSubagentReceiptItem);
}

function extractSubagentIdsFromGeneric(body, dispatch, role = "research", preParsed = undefined) {
  if (typeof body !== "string" || !body.trim() || !dispatch) return [];
  const trimmed = body.trim();
  const normalizeId = (raw) => {
    const s = nonEmptyString(raw).replace(/^["'`(<[]+|["'`>)\],.;:]+$/g, "");
    return s && s.length >= 4 && s.length <= 128 && !/\s/.test(s) ? s : "";
  };
  const targetIdxSet = Array.isArray(dispatch.targetIndices) ? new Set(dispatch.targetIndices) : null;

  // 1. Structured JSON result (single object, array, or { subagents / results / agents: [...] })
  const parsed = preParsed === undefined ? extractEmbeddedJsonValue(trimmed) : preParsed;
  if (parsed && typeof parsed === "object") {
    const list = extractSubagentReceiptList(parsed);
    if (list) {
      const ids = [];
      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        if (!item || typeof item !== "object" || isRejectedSubagentReceiptItem(item)) continue;
        if (!matchesSubagentReceiptRole(item, i, role, dispatch, targetIdxSet)) continue;
        const id = normalizeId(item.conversationId ?? item.conversation_id ?? item.subagentId ?? item.id);
        if (id && !ids.includes(id)) ids.push(id);
      }
      return ids;
    } else if (dispatch.kind === "flat") {
      if (isRejectedSubagentReceiptItem(parsed)) return [];
      const itemType = normalizeSubagentRole(parsed.TypeName ?? parsed.typeName ?? parsed.type_name ?? parsed.type);
      if (itemType && itemType !== role) return [];
      const id = normalizeId(parsed.conversationId ?? parsed.conversation_id ?? parsed.subagentId ?? parsed.id);
      if (id) return [id];
    }
  }

  // 2. Multi-line text output with labeled lines (e.g. `research: conversationId=...` or indexed list)
  const idTokenRe = /\b(?:conversation[_ ]?id|subagent[_ ]?id|id)["']?\s*[:=]\s*["'`]?([A-Za-z0-9._:/-]{4,128})/gi;
  if (dispatch.kind === "batch") {
    const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const labeledIds = [];
    for (const line of lines) {
      if (!(role === "self" ? /\bself\b/i : /\bresearch\b/i).test(line)) continue;
      idTokenRe.lastIndex = 0;
      const m = idTokenRe.exec(line);
      if (m) {
        const id = normalizeId(m[1]);
        if (id && !labeledIds.includes(id)) labeledIds.push(id);
      }
    }
    if (labeledIds.length > 0) return labeledIds;

    // Positional fallback ONLY when the number of extracted IDs matches the exact batch length
    const allIds = [];
    idTokenRe.lastIndex = 0;
    let m;
    while ((m = idTokenRe.exec(trimmed)) !== null) {
      const id = normalizeId(m[1]);
      if (id && !allIds.includes(id)) allIds.push(id);
    }
    if (dispatch.totalBatchItems > 0 && allIds.length === dispatch.totalBatchItems && targetIdxSet) {
      return dispatch.targetIndices.map((idx) => allIds[idx]).filter(Boolean);
    }
    // Single-target batch with single ID
    if (dispatch.totalBatchItems === 1 && allIds.length === 1) {
      return allIds;
    }
    return [];
  }

  // 3. Flat single dispatch
  idTokenRe.lastIndex = 0;
  const m = idTokenRe.exec(trimmed);
  if (m) {
    const id = normalizeId(m[1]);
    if (id) return [id];
  }
  const uuidMatch = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i.exec(trimmed);
  if (uuidMatch) return [uuidMatch[1]];
  return [];
}

function isHostIdleNotice(step) {
  if (step?.type !== "SYSTEM_MESSAGE" || (step.source && step.source !== "SYSTEM") || typeof step.content !== "string") return false;
  let text = step.content.trim();
  if (text.startsWith(HOST_MESSAGE_PREAMBLE)) text = text.slice(HOST_MESSAGE_PREAMBLE.length).trim();
  if (text.startsWith("<SYSTEM_MESSAGE>") && text.endsWith("</SYSTEM_MESSAGE>")) {
    text = text.slice("<SYSTEM_MESSAGE>".length, -"</SYSTEM_MESSAGE>".length).trim();
  }
  text = text.replace(/^\[Message\]\s+timestamp=\S+\s+sender=system\s+(?:priority=\S+\s+)?content=/, "");
  return HOST_IDLE_WAKEUP_NOTICE_RE.test(text);
}

const messageIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function pendingMessageIds(directory) {
  const dir = fs.opendirSync(directory);
  try {
    const ids = [];
    let entry;
    while ((entry = dir.readSync())) {
      if (ids.length >= 32 || !entry.isFile() || !messageIdPattern.test(entry.name) ||
          fs.lstatSync(path.join(directory, entry.name)).size !== 0) return null;
      ids.push(entry.name);
    }
    return ids.sort();
  } finally {
    dir.closeSync();
  }
}

// hub 2.38 can invoke PreInvocation before appending a pending notice to either transcript.
// Only the current queue is authoritative. Already-delivered messages must never suppress a turn.
function inspectPendingIdleMessages(transcriptPath, conversationId, plannerTimestamp) {
  const logs = path.dirname(transcriptPath);
  const generated = path.dirname(logs);
  if (!path.isAbsolute(transcriptPath) || !/^transcript(?:_full)?\.jsonl$/.test(path.basename(transcriptPath)) ||
      path.basename(logs) !== "logs" || path.basename(generated) !== ".system_generated") return [];
  if (path.basename(path.dirname(generated)) !== conversationId) return null;

  const messages = path.join(generated, "messages");
  const pending = path.join(messages, "undelivered");
  try {
    for (const directory of [messages, pending]) {
      const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
      if (!stat) return [];
      if (!stat.isDirectory()) return null;
    }
    const ids = pendingMessageIds(pending);
    if (!ids) return null;
    if (!ids.length) return [];

    const plannerTime = Date.parse(plannerTimestamp);
    if (!Number.isFinite(plannerTime)) return null;
    for (const id of ids) {
      const file = path.join(messages, id + ".json");
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 16384 || stat.size === 0) return null;
      const message = JSON.parse(fs.readFileSync(file, "utf8"));
      if (message?.id !== id || message.recipient !== conversationId || message.sender !== "system" ||
          !(Date.parse(message.timestamp) > plannerTime) || typeof message.content !== "string" ||
          !HOST_IDLE_WAKEUP_NOTICE_RE.test(message.content.trim())) return null;
    }
    // A delivery or concurrent enqueue during classification invalidates this observation.
    return pendingMessageIds(pending)?.join(",") === ids.join(",") ? ids : null;
  } catch {
    return null;
  }
}

const SWARM_WORKER_SYS_RE =
  /<swarm_worker\b|<\/swarm_worker>|You are the swarm's stall monitor|\[Swarm Worker\]/i;
const SYSTEM_MESSAGE_NEEDLE = Buffer.from("SYSTEM_MESSAGE");
const SWARM_END_SYS_RE =
  /<swarm_ended\b|<\/swarm_ended>|^\s*(?:\[Swarm\]\s*)?(?:Swarm(?:\s+session)?\s+(?:ended|completed|stopped|closed)|All\s+swarm\s+workers\s+(?:have\s+been\s+)?killed)\b/im;
const SWARM_TOOL_NAME_RE = /^(?:swarm|post_board|post_message|read_board|swarm_wait)$/i;
const SWARM_PLAN_FILE_RE = /[\\/]\.system_generated[\\/]swarm[\\/]plan\.json$/i;
const LEADING_SWARM_SLASH_RE = /^\s*\/swarm(?=$|\s)/i;
const LEADING_GOAL_SLASH_RE = /^\s*\/goal(?=$|\s)/i;
const GOAL_END_MARKER_RE = /(?<!\\)<!--\s*GOAL_(COMPLETE|CANCELLED)\s*-->/g;
const BG_TASK_SENDER_RE = /\[Message\]\s+timestamp=[^\n]*\bsender=[^\s\]]*\/task-(\d+)\b/;
const PLAN_MODE_DENY_RE =
  /(?:plan\s*mode\s+is\s+on|only\s+read[- ]?only\s+tools|read[- ]?only\s+mode|cannot\s+write\s+in\s+plan|writes?\s+(?:are|is)\s+(?:disabled|blocked|not\s+allowed|forbidden)|tool\s+not\s+allowed\s+in\s+plan|plan\s*mode\s+is\s+read[- ]?only|计划模式|只读模式)/i;
const PLAN_MODE_OFF_RE = /^Plan mode is off\.?$/i;
const USER_PERMISSION_DENIED_RE =
  /(?:permission\s+check\s+failed\b[^\r\n]{0,240}\buser\s+denied\s+permission\b|\buser\s+denied\s+permission\s+for\b)/i;
const PRE_TOOL_HOOK_DENIED_RE =
  /(?:tool\s+call\s+denied\s+by\s+pre-tool\s+hook:|\[agy-cmd\s+(?:禁止子智能体拦截|强规划·轻执行拦截)\])/i;
const HOST_STEP_ERROR_PREFIX_RE = /^Encountered error in step execution:\s*/i;
const PLAN_WRITE_TOOL_RE = /\b(?:write_file|write_to_file)\b/i;
const IMPLEMENTATION_PLAN_FILE_RE = /(?:^|[\\/])(?:implementation[_ -]plan(?:[_ -][^\\/]*)?|plan)\.md$/i;
const USER_SETTINGS_MODEL_RE =
  /<USER_SETTINGS_CHANGE>[\s\S]*?setting\s+`?Model Selection`?\s+from\s+[^\r\n]+?\s+to\s+([^\r\n<]+?)(?:\.(?:\s|$)|<\/USER_SETTINGS_CHANGE>|\r?\n|$)/gi;

export function extractModelFromSettingsChange(text) {
  if (typeof text !== "string" || !text.includes("USER_SETTINGS_CHANGE")) return "";
  let latest = "";
  USER_SETTINGS_MODEL_RE.lastIndex = 0;
  let match;
  while ((match = USER_SETTINGS_MODEL_RE.exec(text)) !== null) {
    const candidate = nonEmptyString(match[1]).replace(/[.。]+$/, "").trim();
    if (candidate) latest = candidate;
  }
  return latest;
}

function stripInlineCodeSpans(text) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] !== "`") {
      out += text[i];
      i += 1;
      continue;
    }
    let runEnd = i;
    while (runEnd < text.length && text[runEnd] === "`") runEnd += 1;
    const tickLen = runEnd - i;
    let j = runEnd;
    let foundClose = -1;
    while (j < text.length) {
      if (text[j] === "\n" && text[j + 1] === "\n") break;
      if (text[j] === "`") {
        let closeEnd = j;
        while (closeEnd < text.length && text[closeEnd] === "`") closeEnd += 1;
        if (closeEnd - j === tickLen) {
          foundClose = closeEnd;
          break;
        }
        j = closeEnd;
        continue;
      }
      j += 1;
    }
    if (foundClose !== -1) {
      out += " ";
      i = foundClose;
    } else {
      out += text.slice(i, runEnd);
      i = runEnd;
    }
  }
  return out;
}

function stripLeadingBlockquoteMarkers(line) {
  let depth = 0;
  let rest = line;
  while (true) {
    const m = rest.match(/^[ \t]{0,3}>[ \t]?(.*)$/);
    if (!m) break;
    depth += 1;
    rest = m[1];
  }
  return { depth, rest };
}

function stripMarkdownCodeForMarkers(text, { finalLineOnly = false } = {}) {
  if (typeof text !== "string" || !text) return "";
  const lines = text.split(/\r?\n/);
  const proseLines = [];
  let fenceChar = "";
  let fenceLen = 0;
  for (const [i, line] of lines.entries()) {
    const { depth: quoteDepth, rest: unquoted } = stripLeadingBlockquoteMarkers(line);
    if (quoteDepth > 0 && !finalLineOnly) {
      continue;
    }
    if (fenceChar) {
      const closeMatch = unquoted.match(/^[ \t]*(`{3,}|~{3,})[ \t]*$/);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }
    // Skip 4-space or tab indented code blocks outside fences
    if (/^(?: {4}|\t)/.test(unquoted)) {
      continue;
    }
    const openMatch = unquoted.match(/^(?:[ \t]*(?:[-*+]|\d+[.)])[ \t]+)?[ \t]*(`{3,}|~{3,})(.*)$/);
    if (openMatch) {
      const ch = openMatch[1][0];
      if (ch === "~" || !openMatch[2].includes("`")) {
        fenceChar = ch;
        fenceLen = openMatch[1].length;
        continue;
      }
    }
    if (!finalLineOnly || i === lines.length - 1) proseLines.push(unquoted);
  }
  return stripInlineCodeSpans(proseLines.join("\n"));
}

function detectDanglingAskQuestion(content, { userTurnHasGrillSlash, sawAskInTurn }) {
  const text = content.trimEnd();
  if (!/[:：][*_]*$/.test(text)) return null;
  const line = stripMarkdownCodeForMarkers(text, { finalLineOnly: true })
    .trim().replace(/[*_]+$/, "");
  if (!/[:：]$/.test(line)) return null;
  // A protocol, path, number or standalone technical label can also end in a colon.
  if (/(?:\b(?:https?|ftp|file|sidecar|[a-z])|:\/\/\S*|\b[a-z]:[\\/]\S*):$/i.test(line)) return null;
  const leadIn = QUESTION_LEAD_IN_RE.test(line);
  if (!leadIn && /^[*_]*[\w.+-]+[:：]$/.test(line)) return null;
  const firstLine = text.trimStart().split(/\r?\n/, 1)[0];
  if (GRILL_BADGE_RE.test(firstLine)) return "badge_colon";
  const lastLine = text.slice(text.lastIndexOf("\n") + 1);
  if (userTurnHasGrillSlash || sawAskInTurn || /\/grill-me(?![\w-])/i.test(lastLine)) return "grill_colon";
  return leadIn ? "leadin_colon" : null;
}

export function extractGoalEndReason(text) {
  if (typeof text !== "string" || !text.includes("GOAL_")) return "";
  const cleaned = stripMarkdownCodeForMarkers(text);
  GOAL_END_MARKER_RE.lastIndex = 0;
  let reason = "";
  let match;
  while ((match = GOAL_END_MARKER_RE.exec(cleaned)) !== null) {
    reason = match[1].toLowerCase();
  }
  return reason;
}

function isSwarmTeardownToolOutput(body) {
  if (typeof body !== "string" || !body.trim()) return false;
  const trimmed = body.trim();
  if (
    /\b(?:no\s+active\s+(?:swarm\s+)?workers|0\s+active\s+(?:swarm\s+)?workers|all\s+(?:swarm\s+)?workers\s+(?:are\s+|have\s+been\s+)?killed|swarm(?:\s+session)?\s+(?:ended|closed))\b/i.test(
      trimmed
    )
  ) {
    return true;
  }
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        if (parsed.swarmEnded === true || parsed.swarm_ended === true || parsed.activeWorkers === 0) {
          return true;
        }
        const rawMembers = Array.isArray(parsed.members)
          ? parsed.members
          : Array.isArray(parsed.workers)
            ? parsed.workers
            : null;
        if (rawMembers) {
          const workers = rawMembers.filter(
            (m) =>
              m &&
              typeof m === "object" &&
              String(m.name || "").toLowerCase() !== "coordinator" &&
              String(m.role || "").toLowerCase() !== "coordinator"
          );
          if (
            workers.length > 0 &&
            workers.every((w) => String(w.state || w.status || "").toLowerCase() === "killed")
          ) {
            return true;
          }
        }
      }
    } catch {}
  }
  // Plain-text member status listing: require structured multi-line roster/status output
  // with at least one killed member row and zero live/active/remaining workers (never match a
  // single-line kill acknowledgement like "Killed worker w1." or "... w2 still active").
  const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return false;
  let killedLines = 0;
  let liveLines = 0;
  const hasRosterHeader = /\b(?:status|roster|members?|workers?|swarm)\b/i.test(trimmed);
  for (const line of lines) {
    if (/^\s*coordinator\b/i.test(line)) continue;
    if (/\b(?:working|waiting|stopped|running|still\s+active|\d+\s+active|[1-9]\d*\s+remaining)\b/i.test(line)) {
      liveLines += 1;
    } else if (/^(?:[-*•]\s*)?[a-z0-9][a-z0-9._-]{0,31}\s*(?:[:|—–-]|\()\s*.*\bkilled\b/i.test(line) || /\bstatus\s*[:=]\s*killed\b/i.test(line)) {
      killedLines += 1;
    }
  }
  return hasRosterHeader && killedLines > 0 && liveLines === 0;
}

function sanitizePlanArtifactLabel(rawPath, { allowAnyMarkdown = false } = {}) {
  if (typeof rawPath !== "string" || !rawPath.trim()) return "";
  let cleaned = rawPath.trim().replace(/^["']|["']$/g, "");
  if (/^file:\/\//i.test(cleaned)) {
    try {
      cleaned = decodeURIComponent(new URL(cleaned).pathname);
    } catch {
      return "";
    }
  }
  cleaned = cleaned.replace(/[\x00-\x1f\x7f`]+/g, "").replace(/\\/g, "/").replace(/\/+$/, "");
  if (!cleaned) return "";
  const base = cleaned.split("/").filter(Boolean).pop() || "";
  if (!base || base.length > 96) return "";
  if (IMPLEMENTATION_PLAN_FILE_RE.test(base)) return base;
  return allowAnyMarkdown && /^[A-Za-z0-9._-]+\.md$/i.test(base) ? base : "";
}

// The desktop approval button sends a preamble outside the (usually empty) USER_REQUEST.
export function isPlanApprovalNotice(input) {
  const preamble = /^Comments on artifact URI: (file:\/\/[^\r\n]+)\r?\n\s*The user has approved this document\.\s*<USER_REQUEST>/i.exec(input);
  if (!preamble) return false;
  try {
    return IMPLEMENTATION_PLAN_FILE_RE.test(decodeURIComponent(new URL(preamble[1]).pathname));
  } catch {
    return false;
  }
}

export function extractApprovedPlanArtifactLabel(input) {
  if (typeof input !== "string" || !input) return "";
  const preamble = /^Comments on artifact URI: (file:\/\/[^\r\n]+)\r?\n\s*The user has approved this document\.\s*<USER_REQUEST>/i.exec(input);
  if (!preamble) return "";
  return sanitizePlanArtifactLabel(preamble[1]);
}

export function rawTranscriptPath(payload = {}) {
  if (!payload || typeof payload !== "object") return "";
  return nonEmptyString(payload.transcriptPath ?? payload.transcript_path);
}

export function resolveTranscriptPath(payload = {}) {
  const candidate = rawTranscriptPath(payload);
  if (!candidate) return "";
  try {
    const st = fs.statSync(candidate);
    return st.isFile() ? candidate : "";
  } catch {
    return "";
  }
}

function isSwarmWorkerSystemStep(step) {
  return Boolean(
    step &&
      step.type === "SYSTEM_MESSAGE" &&
      typeof step.content === "string" &&
      SWARM_WORKER_SYS_RE.test(step.content)
  );
}

function stripLeadingUtf8BomAndWs(buf, start, end) {
  let s = start;
  let e = end;
  while (s < e && buf[s] <= 32) s += 1;
  if (s + 2 < e && buf[s] === 0xef && buf[s + 1] === 0xbb && buf[s + 2] === 0xbf) {
    s += 3;
    while (s < e && buf[s] <= 32) s += 1;
  }
  while (e > s && buf[e - 1] <= 32) e -= 1;
  return { s, e };
}

const JSON_UNICODE_ESCAPE_NEEDLE = Buffer.from("\\u");

function bufferHasSwarmWorkerSystemStep(buf, start, end) {
  let searchPos = start;
  let sawNeedle = false;
  while (searchPos < end) {
    const hit = buf.indexOf(SYSTEM_MESSAGE_NEEDLE, searchPos);
    if (hit < 0 || hit >= end) break;
    sawNeedle = true;
    const nlBefore = hit > start ? buf.lastIndexOf(0x0a, hit - 1) : -1;
    const lineStart = nlBefore >= start ? nlBefore + 1 : start;
    const nlAfter = buf.indexOf(0x0a, hit + SYSTEM_MESSAGE_NEEDLE.length);
    const lineEnd = nlAfter >= 0 && nlAfter < end ? nlAfter : end;
    const { s, e } = stripLeadingUtf8BomAndWs(buf, lineStart, lineEnd);
    if (e > s) {
      try {
        const obj = JSON.parse(buf.toString("utf8", s, e));
        if (isSwarmWorkerSystemStep(obj)) return true;
      } catch {}
    }
    searchPos = lineEnd + 1;
  }
  // Fallback for valid JSONL where `"SYSTEM_MESSAGE"` uses JSON `\uXXXX` escapes:
  // only scan lines when a `\u` escape actually appears in the window.
  const escHit = buf.indexOf(JSON_UNICODE_ESCAPE_NEEDLE, start);
  if (escHit >= 0 && escHit < end) {
    let pos = start;
    while (pos < end) {
      const nextNl = buf.indexOf(0x0a, pos);
      const lineEnd = nextNl >= 0 && nextNl < end ? nextNl : end;
      const rawStart = pos;
      pos = nextNl >= 0 && nextNl < end ? nextNl + 1 : end;
      const lineEsc = buf.indexOf(JSON_UNICODE_ESCAPE_NEEDLE, rawStart);
      if (lineEsc < 0 || lineEsc >= lineEnd) continue;
      if (sawNeedle) {
        const lineNeedle = buf.indexOf(SYSTEM_MESSAGE_NEEDLE, rawStart);
        if (lineNeedle >= 0 && lineNeedle < lineEnd) continue;
      }
      const { s, e } = stripLeadingUtf8BomAndWs(buf, rawStart, lineEnd);
      if (s >= e) continue;
      try {
        const obj = JSON.parse(buf.toString("utf8", s, e));
        if (isSwarmWorkerSystemStep(obj)) return true;
      } catch {}
    }
  }
  return false;
}

// Per-line UTF-8 decoding preserves V8 OneByteString representation on ASCII JSON lines
// so JSON.parse stays on its fast OneByte path even when other lines contain CJK text.
function parseLinesPerLineFromBuffer(buf, startPos, endPos, baseOffset, { maxSteps = Infinity, stopOnUserInput = false } = {}) {
  const entries = [];
  let malformedLines = 0;
  let pos = startPos;
  while (pos < endPos && entries.length < maxSteps) {
    const nextNl = buf.indexOf(0x0a, pos);
    const lineEnd = nextNl >= 0 && nextNl < endPos ? nextNl : endPos;
    const byteOffset = baseOffset + pos;
    const rawStart = pos;
    pos = nextNl >= 0 && nextNl < endPos ? nextNl + 1 : endPos;
    const { s, e } = stripLeadingUtf8BomAndWs(buf, rawStart, lineEnd);
    if (s >= e) continue;
    try {
      const obj = JSON.parse(buf.toString("utf8", s, e));
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        entries.push({ step: obj, byteOffset });
        if (stopOnUserInput && obj.type === "USER_INPUT") break;
      } else {
        malformedLines += 1;
      }
    } catch {
      malformedLines += 1;
    }
  }
  return { entries, malformedLines };
}

function readTranscriptHeadRaw(transcriptPath, maxBytes = HEAD_READ_BYTES, { maxSteps = Infinity } = {}) {
  if (!transcriptPath) {
    return { steps: [], entries: [], malformedLines: 0, truncatedTail: "", truncated: false, fileSize: 0, readStatus: "missing" };
  }
  let fd = null;
  try {
    fd = fs.openSync(transcriptPath, "r");
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size === 0) {
      return { steps: [], entries: [], malformedLines: 0, truncatedTail: "", truncated: false, fileSize: 0, readStatus: "empty" };
    }
    const readLen = Math.min(st.size, maxBytes);
    const truncated = st.size > readLen;
    const buf = Buffer.allocUnsafe(readLen);
    const bytesRead = fs.readSync(fd, buf, 0, readLen, 0);
    let parseEnd = bytesRead;
    let truncatedTail = "";
    if (truncated) {
      const lastNlByte = buf.lastIndexOf(0x0a, bytesRead - 1);
      if (lastNlByte >= 0) {
        truncatedTail = buf.toString("utf8", lastNlByte + 1, Math.min(bytesRead, lastNlByte + 1 + 1024));
        parseEnd = lastNlByte;
      } else {
        truncatedTail = buf.toString("utf8", 0, Math.min(bytesRead, 1024));
        parseEnd = 0;
      }
    }
    const effectiveMaxSteps =
      truncated && Number.isFinite(maxSteps) && !bufferHasSwarmWorkerSystemStep(buf, 0, parseEnd)
        ? maxSteps
        : Infinity;
    const { entries, malformedLines } = parseLinesPerLineFromBuffer(buf, 0, parseEnd, 0, { maxSteps: effectiveMaxSteps });
    const steps = entries.map((e) => e.step);
    const readStatus = steps.length === 0 && !truncatedTail ? "malformed" : "ok";
    return { steps, entries, malformedLines, truncatedTail, truncated, fileSize: st.size, readStatus };
  } catch {
    return { steps: [], entries: [], malformedLines: 0, truncatedTail: "", truncated: false, fileSize: 0, readStatus: "unreadable" };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

export function readTranscriptHead(transcriptPath, maxBytes = HEAD_READ_BYTES) {
  return readTranscriptHeadRaw(transcriptPath, maxBytes).steps;
}

function parseNonNegStepIdx(rawIdx) {
  if (rawIdx === null || rawIdx === undefined || rawIdx === "" || typeof rawIdx === "boolean") {
    return null;
  }
  if (typeof rawIdx === "string" && rawIdx.trim() === "") {
    return null;
  }
  const n = Number(rawIdx);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

function parseStepCreatedAtMs(step) {
  if (!step || typeof step !== "object") return 0;
  const raw = step.created_at ?? step.createdAt ?? step.timestamp;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === "string" && raw.trim()) {
    const asNum = Number(raw);
    if (Number.isFinite(asNum) && asNum > 0) return asNum;
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

function readTranscriptTailFromFd(fd, fileSize, maxBytes = TAIL_READ_BYTES) {
  const offset = Math.max(0, fileSize - maxBytes);
  const truncated = offset > 0;
  const readLen = fileSize - offset;
  const buf = Buffer.allocUnsafe(readLen);
  const bytesRead = fs.readSync(fd, buf, 0, readLen, offset);
  let startPos = 0;
  if (truncated) {
    const firstNl = buf.indexOf(0x0a, 0);
    if (firstNl < 0 || firstNl >= bytesRead) {
      return { entries: [], truncated: true, fileSize, malformedLines: 0, readStatus: "truncated_empty" };
    }
    startPos = firstNl + 1;
  }
  const { entries, malformedLines } = parseLinesPerLineFromBuffer(buf, startPos, bytesRead, offset);
  const readStatus =
    entries.length === 0
      ? malformedLines > 0
        ? "malformed"
        : truncated
          ? "truncated_empty"
          : "empty"
      : "ok";
  return { entries, truncated, fileSize, malformedLines, readStatus };
}

function readTranscriptTailRaw(transcriptPath, maxBytes = TAIL_READ_BYTES) {
  const empty = { entries: [], truncated: false, fileSize: 0, malformedLines: 0, readStatus: "missing" };
  if (!transcriptPath) return empty;
  let fd = null;
  try {
    fd = fs.openSync(transcriptPath, "r");
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size === 0) {
      return { entries: [], truncated: false, fileSize: 0, malformedLines: 0, readStatus: "empty" };
    }
    return readTranscriptTailFromFd(fd, st.size, maxBytes);
  } catch {
    return { entries: [], truncated: false, fileSize: 0, malformedLines: 0, readStatus: "unreadable" };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

export function readTranscriptTail(transcriptPath, maxBytes = TAIL_READ_BYTES) {
  return readTranscriptTailRaw(transcriptPath, maxBytes).entries.map((entry) => entry.step);
}

/**
 * Antigravity's real hook payloads omit explicit parentConversationId/isSubagent fields,
 * so main vs subagent sessions are distinguished reliably from the transcript head:
 * - Main sessions contain a `USER_INPUT` step near step 0.
 * - Subagent sessions have zero `USER_INPUT` steps and begin with `SYSTEM_MESSAGE`
 *   (including `[Message] timestamp=... sender=...` dispatch from parent).
 */
function hasSwarmWorkerInEntries(entries) {
  for (let i = 0; i < entries.length; i++) {
    if (isSwarmWorkerSystemStep(entries[i].step)) return true;
  }
  return false;
}

function tailFdHasSwarmWorker(fd, fileSize, maxBytes = TAIL_READ_BYTES) {
  const offset = Math.max(0, fileSize - maxBytes);
  const readLen = fileSize - offset;
  const buf = Buffer.allocUnsafe(readLen);
  const bytesRead = fs.readSync(fd, buf, 0, readLen, offset);
  let startPos = 0;
  if (offset > 0) {
    const firstNl = buf.indexOf(0x0a, 0);
    if (firstNl < 0 || firstNl >= bytesRead) return false;
    startPos = firstNl + 1;
  }
  return bufferHasSwarmWorkerSystemStep(buf, startPos, bytesRead);
}

export function inspectSubagentTranscript(transcriptPath, { includeTailRaw = false, includeHead4k = false } = {}) {
  if (!transcriptPath) {
    return { status: "not_applicable", isSubagent: false, source: "none", rolledPastWindow: false };
  }
  let fd = null;
  try {
    fd = fs.openSync(transcriptPath, "r");
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return { status: "not_applicable", isSubagent: false, source: "missing", rolledPastWindow: false };
    }
    if (st.size === 0) {
      return { status: "not_applicable", isSubagent: false, source: "empty", rolledPastWindow: false };
    }
    const fileSize = st.size;
    const readLen = Math.min(fileSize, HEAD_READ_BYTES);
    const truncated = fileSize > readLen;
    const headBuf = Buffer.allocUnsafe(readLen);
    const bytesRead = fs.readSync(fd, headBuf, 0, readLen, 0);
    const makeHeadGen = () =>
      includeHead4k ? { headBuf: headBuf.subarray(0, Math.min(bytesRead, 4096)), fileSize } : null;

    let parseEnd = bytesRead;
    let truncatedTail = "";
    if (truncated) {
      const lastNlByte = headBuf.lastIndexOf(0x0a, bytesRead - 1);
      if (lastNlByte >= 0) {
        truncatedTail = headBuf.toString("utf8", lastNlByte + 1, Math.min(bytesRead, lastNlByte + 1 + 1024));
        parseEnd = lastNlByte;
      } else {
        truncatedTail = headBuf.toString("utf8", 0, Math.min(bytesRead, 1024));
        parseEnd = 0;
      }
    }

    if (bufferHasSwarmWorkerSystemStep(headBuf, 0, parseEnd)) {
      const headGen = makeHeadGen();
      return {
        status: "confirmed",
        isSubagent: true,
        source: "swarm_worker_head",
        rolledPastWindow: false,
        ...(headGen ? { _headGen: headGen } : {})
      };
    }
    if (
      truncatedTail &&
      /"type"\s*:\s*"SYSTEM_MESSAGE"/.test(truncatedTail) &&
      SWARM_WORKER_SYS_RE.test(truncatedTail)
    ) {
      const headGen = makeHeadGen();
      return {
        status: "confirmed",
        isSubagent: true,
        source: "swarm_worker_head_truncated",
        rolledPastWindow: false,
        ...(headGen ? { _headGen: headGen } : {})
      };
    }

    const parsedHead =
      !truncated && includeTailRaw
        ? parseLinesPerLineFromBuffer(headBuf, 0, parseEnd, 0)
        : parseLinesPerLineFromBuffer(headBuf, 0, parseEnd, 0, { maxSteps: 12, stopOnUserInput: true });
    const headEntries = parsedHead.entries;
    const malformedLines = parsedHead.malformedLines;

    const fullFileTailRaw =
      includeTailRaw && !truncated
        ? {
            entries: headEntries,
            truncated: false,
            fileSize,
            malformedLines,
            readStatus: headEntries.length === 0 ? (malformedLines > 0 ? "malformed" : "empty") : "ok"
          }
        : null;

    if (headEntries.length === 0 && !truncatedTail) {
      if (malformedLines > 0) {
        const headGen = makeHeadGen();
        return {
          status: "unknown",
          isSubagent: false,
          source: "malformed",
          rolledPastWindow: false,
          ...(headGen ? { _headGen: headGen } : {})
        };
      }
      return { status: "not_applicable", isSubagent: false, source: "empty", rolledPastWindow: false };
    }

    let hasUserInput = false;
    let hasSubagentMessage = false;
    let systemHeadCount = 0;
    const sampleLen = Math.min(headEntries.length, 12);

    for (let i = 0; i < sampleLen; i++) {
      const step = headEntries[i].step;
      if (step.type === "USER_INPUT") {
        hasUserInput = true;
        break;
      }
      if (step.type === "SYSTEM_MESSAGE") {
        const content = typeof step.content === "string" ? step.content : "";
        const sender = messageSender(content);
        if (sender === "system" || isHostIdleNotice(step)) continue;
        systemHeadCount += 1;
        if (sender) {
          hasSubagentMessage = true;
        }
      }
    }

    // Handle giant (>64KB) line 0 or line 1 in `transcript_full.jsonl` whose JSON line was truncated
    if (!hasUserInput && truncatedTail && sampleLen < 12) {
      if (/"type"\s*:\s*"USER_INPUT"/.test(truncatedTail)) {
        hasUserInput = true;
      } else if (/"type"\s*:\s*"SYSTEM_MESSAGE"/.test(truncatedTail)) {
        const sender = messageSender(truncatedTail);
        if (sender !== "system") {
          systemHeadCount += 1;
          if (sender) hasSubagentMessage = true;
        }
      }
    }

    if (hasUserInput) {
      // A Swarm worker spawned via `fork: "coordinator"` inherits the coordinator's
      // opening USER_INPUT, then receives a `<swarm_worker>` SYSTEM_MESSAGE later in the log.
      const rolledPastWindow = fileSize > HEAD_READ_BYTES + TAIL_READ_BYTES;
      let tailRaw = fullFileTailRaw;
      if (truncated) {
        if (!includeTailRaw) {
          if (tailFdHasSwarmWorker(fd, fileSize, TAIL_READ_BYTES)) {
            const headGen = makeHeadGen();
            return {
              status: "confirmed",
              isSubagent: true,
              source: "swarm_worker_tail",
              rolledPastWindow,
              ...(headGen ? { _headGen: headGen } : {})
            };
          }
        } else {
          tailRaw = readTranscriptTailFromFd(fd, fileSize, TAIL_READ_BYTES);
          if (hasSwarmWorkerInEntries(tailRaw.entries)) {
            const headGen = makeHeadGen();
            return {
              status: "confirmed",
              isSubagent: true,
              source: "swarm_worker_tail",
              rolledPastWindow,
              _tailRaw: tailRaw,
              ...(headGen ? { _headGen: headGen } : {})
            };
          }
        }
      }
      const headGen = rolledPastWindow ? makeHeadGen() : null;
      return {
        status: rolledPastWindow ? "unknown" : "not_applicable",
        isSubagent: false,
        source: rolledPastWindow ? "fork_window_gap" : "main_user_input",
        rolledPastWindow,
        ...(includeTailRaw && tailRaw ? { _tailRaw: tailRaw } : {}),
        ...(headGen ? { _headGen: headGen } : {})
      };
    }
    if (hasSubagentMessage) {
      const headGen = makeHeadGen();
      return {
        status: "confirmed",
        isSubagent: true,
        source: "subagent_message",
        rolledPastWindow: false,
        ...(headGen ? { _headGen: headGen } : {})
      };
    }
    if (
      systemHeadCount >= 2 &&
      (headEntries[0]?.step?.type === "SYSTEM_MESSAGE" ||
        (sampleLen === 0 && /"type"\s*:\s*"SYSTEM_MESSAGE"/.test(truncatedTail)))
    ) {
      return {
        status: "confirmed",
        isSubagent: true,
        source: "system_head",
        rolledPastWindow: false
      };
    }
    return {
      status: "not_applicable",
      isSubagent: false,
      source: "unmatched",
      rolledPastWindow: false,
      ...(fullFileTailRaw ? { _tailRaw: fullFileTailRaw } : {})
    };
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR" || err?.code === "EISDIR") {
      return { status: "not_applicable", isSubagent: false, source: "missing", rolledPastWindow: false };
    }
    return { status: "unknown", isSubagent: false, source: "unreadable", rolledPastWindow: false };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

export function isSubagentTranscript(transcriptPath) {
  return inspectSubagentTranscript(transcriptPath).isSubagent;
}

/**
 * Resolve worker/subagent identity with positive-evidence persistence across rolling windows,
 * bound to `(convId, transcript generation)` so rewinds/forks invalidate cleanly.
 */
export function resolveWorkerTranscriptIdentity(
  transcriptPath,
  { stateDir = "", convId = "", nowMs = Date.now(), includeTailRaw = false } = {}
) {
  const inspected = inspectSubagentTranscript(transcriptPath, {
    includeTailRaw,
    includeHead4k: Boolean(stateDir && convId)
  });
  const headGen = inspected._headGen || null;
  if (headGen) delete inspected._headGen;
  if (!transcriptPath) return inspected;

  if (inspected.isSubagent) {
    // Only persist explicit positive worker markers (`swarm_worker_*`, `subagent_message`);
    // never persist heuristic `system_head`, which can match transiently before USER_INPUT flushes.
    if (stateDir && convId && inspected.source !== "system_head") {
      const gen = computeTranscriptGeneration(transcriptPath, headGen);
      if (gen) {
        recordConfirmedWorkerIdentity(stateDir, convId, gen, inspected.source, nowMs);
      }
    }
    return inspected;
  }

  if (
    stateDir &&
    convId &&
    (inspected.rolledPastWindow || inspected.status === "unknown")
  ) {
    const persisted = lookupConfirmedWorkerIdentity(
      stateDir,
      convId,
      () => computeTranscriptGeneration(transcriptPath, headGen),
      nowMs
    );
    if (persisted?.confirmed) {
      return {
        status: "confirmed",
        isSubagent: true,
        source: `persisted:${persisted.source}`,
        rolledPastWindow: inspected.rolledPastWindow,
        ...(includeTailRaw && inspected._tailRaw ? { _tailRaw: inspected._tailRaw } : {})
      };
    }
  }

  return inspected;
}

const HOST_TRUNCATED_PREVIEW_HEADER_RE =
  /^The tool's output was truncated due to being too long\.[^\r\n]*\r?\n(?:[ \t]*\r?\n)*Here is a preview with [^\r\n]{1,80} truncated:\r?\n(?:\r?\n)*/i;
const HOST_BG_DURATION_HEADER_RE =
  /^Duration:[ \t]*(?:<\s*)?\d+(?:\.\d+)?\s*(?:ms|s|m(?:\s*\d+(?:\.\d+)?s)?|h(?:\s*\d+m(?:\s*\d+(?:\.\d+)?s)?)?)\r?\n(?=(?:The tool's output was truncated due to being too long\.|Command exited with code \d+|Checks:\s*\d+\/\d+\s+passed))/i;

export function stripTranscriptStepHeaders(content) {
  if (typeof content !== "string" || !content) return "";
  let s = content
    .replace(/^(?:(?:Created At|Completed At):[^\n]*\r?\n|A pre-tool hook changed[^\n]*\r?\n|\r?\n)+/i, "")
    .trimStart();
  // Strip host-prepended long-output truncation preview banners and background-task Duration
  // metadata lines only when they appear in the leading banner area before the exit header.
  for (let i = 0; i < 3; i++) {
    const next = s
      .replace(HOST_TRUNCATED_PREVIEW_HEADER_RE, "")
      .replace(HOST_BG_DURATION_HEADER_RE, "");
    if (next === s) break;
    s = next.trimStart();
  }
  return s.trim();
}

function parseToolCallArgs(rawArgs) {
  if (!rawArgs) return {};
  if (typeof rawArgs === "object") return rawArgs;
  if (typeof rawArgs === "string") {
    try {
      const parsed = JSON.parse(rawArgs);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

// Only the host's explicit creation receipt can supply a reusable address. The
// legacy generic ID fallback also accepts arbitrary UUIDs in logs and URLs.
const FLASH_CREATION_RE = /^(?:Created the following subagent:\s*)?\{\s*"conversation_?id"\s*:\s*"([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})"/i;
const FLASH_DELIVERY_RE = /^Message sent to "([^"]+)"\.?$/i;

function isFlashBrief(value) {
  let message = nonEmptyString(value);
  if (message.startsWith('"')) {
    try { message = nonEmptyString(JSON.parse(message)); } catch { return false; }
  }
  return /\bOWNS\b/i.test(message) && /\bDONE_WHEN\b/i.test(message);
}

function confirmedFlash(executions) {
  const active = executions.filter(e => e.status !== "failed" && !e.superseded);
  const worker = active.length === 1 ? active[0] : null;
  return worker?.flashId && worker.confirmedReply ? worker.flashId : "";
}

function isSubagentReceipt(body, error, status, concurrent) {
  if (status === "ERROR" || error || HOST_STEP_ERROR_PREFIX_RE.test(body)) {
    return !concurrent || [error, body].some(text =>
      /\binvoke_subagent\b/i.test(text) || /^subagent (?:launch|service|dispatch)\b/i.test(text));
  }
  if (/^(?:created the following subagents?:|launched subagents?\b|subagents? (?:invoked|launched|created)\b)/i.test(body)) return true;
  if (/^(?:\{|\[)/.test(body) && /"(?:conversation_?id|subagent_?id|subagents)"\s*:/i.test(body)) return true;
  return !concurrent && /(?:conversation[_ ]?id|subagent|research|invoked|launched)/i.test(body);
}

// The outer call can succeed even when only the read-only part of a batch launched.
function recordExecutionReceipt(execution, body, failed, launchedLightExecutorIds = null) {
  if (execution.wake) {
    // Delivery is not completion. Only a later reply from this worker counts.
    if (failed || FLASH_DELIVERY_RE.exec(body)?.[1]?.toLowerCase() !== execution.flashId) execution.status = "failed";
    else execution.delivered = true;
    return;
  }
  const parsed = extractEmbeddedJsonValue(body);
  const result = parsed ?? parseToolCallArgs(body);
  const rejected = isRejectedSubagentReceiptItem;
  if (failed || rejected(result)) {
    execution.status = "failed";
    return;
  }
  const items = extractSubagentReceiptList(result);
  if (Array.isArray(items)) {
    const accepted = i => items[i] != null && !rejected(items[i]);
    execution.otherLaunched = execution.roles.some((role, i) =>
      role && role !== "research" && role !== "self" && accepted(i));
    if (!execution.targetIndices.some(accepted)) {
      execution.status = "failed";
      return;
    }
  }
  execution.status = "launched";
  if (execution.targetIndices.length) {
    execution.ids = extractSubagentIdsFromGeneric(body, execution, "self", parsed).map(id => id.toLowerCase());
    if (execution.flash && execution.ids.length === 1 &&
        FLASH_CREATION_RE.exec(body)?.[1]?.toLowerCase() === execution.ids[0]) {
      execution.flashId = execution.ids[0];
    }
    if (launchedLightExecutorIds && Array.isArray(execution.lightTargetIndices) && execution.lightTargetIndices.length > 0) {
      let lightIds = [];
      if (execution.kind === "batch" && Array.isArray(items) && items.length === execution.totalBatchItems) {
        for (const idx of execution.lightTargetIndices) {
          const item = items[idx];
          if (!item || typeof item !== "object" || rejected(item)) continue;
          const rawId = nonEmptyString(item.conversationId ?? item.conversation_id ?? item.subagentId ?? item.id)
            .replace(/^["'`(<[]+|["'`>)\],.;:]+$/g, "")
            .toLowerCase();
          if (rawId && rawId.length >= 4 && rawId.length <= 128 && !/\s/.test(rawId)) {
            lightIds.push(rawId);
          }
        }
      } else {
        const lightDispatch =
          execution.kind === "batch"
            ? { ...execution, targetIndices: execution.lightTargetIndices }
            : execution;
        lightIds = extractSubagentIdsFromGeneric(body, lightDispatch, "self", parsed).map(id => id.toLowerCase());
      }
      for (const lid of lightIds) {
        if (lid) launchedLightExecutorIds.add(lid);
      }
    }
  }
}

function isPlanWriteToolCall(call) {
  if (!call || typeof call !== "object") return false;
  const name = nonEmptyString(call.name);
  if (!PLAN_WRITE_TOOL_RE.test(name)) return false;
  const args = parseToolCallArgs(call.args);
  if (hasMeaningfulArtifactMeta(args.ArtifactMetadata ?? args.artifactMetadata)) return true;
  const rawPath = String(
    args.Path ?? args.path ?? args.TargetFile ?? args.targetFile ?? args.filePath ?? ""
  ).replace(/^["']|["']$/g, "");
  return isBrainArtifactPlanPath(rawPath);
}

function requestsPlanFeedback(call) {
  if (!PLAN_WRITE_TOOL_RE.test(nonEmptyString(call?.name))) return false;
  const args = parseToolCallArgs(call.args);
  const meta = parseToolCallArgs(args.ArtifactMetadata ?? args.artifactMetadata);
  const target = String(args.Path ?? args.path ?? args.TargetFile ?? args.targetFile ?? "").replace(/^"|"$/g, "");
  return (meta.RequestFeedback ?? meta.requestFeedback) === true &&
    (IMPLEMENTATION_PLAN_FILE_RE.test(target) || (meta.ArtifactType ?? meta.artifactType) === "IMPLEMENTATION_PLAN");
}

/**
 * Single bounded tail scan of `transcript.jsonl` returning:
 * - stepsByIndex: Map<step_index, step> for GENERIC tool result steps
 * - taskResultsByStepIdx: Map<step_index, { stepIndex, text }> for completed background tasks
 * - latestPlanModeDenial: active PreToolUse-denied Plan Mode artifact write (cleared on `Plan mode is off.` or new USER_INPUT)
 * - latestUserInput: most recent USER_INPUT step content (fallback if payload.lastUserInput is omitted)
 */
export function inspectTranscriptTail(transcriptPath, { preloadedTailRaw = null, idleConversationId = "" } = {}) {
  const buildAdapter = (readStatus, malformedLines = 0, unknownStepTypes = 0, states = {}) => ({
    schemaVersion: 1,
    readStatus,
    malformedLines,
    unknownStepTypes,
    states: {
      planApproval: states.planApproval || "not_applicable",
      bgTasks: states.bgTasks || "not_applicable",
      swarm: states.swarm || "not_applicable",
      toolReceipts: states.toolReceipts || "not_applicable"
    }
  });
  const empty = {
    stepsByIndex: new Map(),
    plannerKeyByStepIdx: new Map(),
    taskResultsByStepIdx: new Map(),
    latestPlanModeDenial: null,
    latestUserPermissionDenial: null,
    latestUserInput: "",
    latestUserInputKey: "",
    latestUserInputRef: null,
    userInputsByKey: {},
    latestPlanPromptKey: "",
    planRequest: "",
    planRequestStepKey: "",
    planRequestRef: null,
    planCheckText: "",
    planArtifactLabel: "",
    hasPlanSpec: false,
    invokedResearchBeforePlan: false,
    researchInvokeCountSinceUserInput: 0,
    latestResearchInvokeStep: null,
    latestResearchInvokeKey: "",
    researchDispatchesSinceUserInput: [],
    latestResearchReply: null,
    latestPlannerText: "",
    awaitingPlanReply: false,
    latestInputFollowsPlan: false,
    hasPlannerResponseSinceUserInput: false,
    hasBgTaskCompletionSinceUserInput: false,
    selfDispatchStatus: "none",
    previousFlash: null,
    currentFlash: null,
    launchedLightExecutorIds: [],
    hasLaunchedExecutor: false,
    invokedSelfSubagentSinceUserInput: false,
    invokedNonResearchSubagentSinceUserInput: false,
    hasSubagentReplySinceUserInput: false,
    trailingHostIdleWakeupOnly: false,
    lastFlushedStepIndex: null,
    hasSwarmActivity: false,
    swarmLifecycle: "none",
    latestSwarmActivityKey: "",
    latestSwarmActivityStep: null,
    latestSwarmEndKey: "",
    latestSwarmEndStep: null,
    goalLifecycle: "none",
    latestGoalStartKey: "",
    latestGoalStartStep: null,
    latestGoalStartInput: "",
    latestGoalEndKey: "",
    latestGoalEndStep: null,
    latestGoalEndReason: "",
    hasUserInputAfterGoalEnd: false,
    tailRolledOverWithoutUserInput: false,
    askQuestionCountSinceUserInput: 0,
    danglingAskQuestion: null,
    awaitingUserApprovalOrQuestion: false,
    hostRateLimitStop: false,
    latestModel: "",
    latestSettingsModel: "",
    orchestratorDetectedInTail: false,
    latestContextTokens: 0,
    sawCompactInTail: false,
    hasNonCompactUserInputAfterCompact: false,
    nonCompactUserInputsAfterCompact: 0,
    truncated: false,
    adapter: buildAdapter("missing")
  };
  if (!transcriptPath) return empty;

  const { entries, truncated, fileSize, malformedLines, readStatus } =
    preloadedTailRaw && Array.isArray(preloadedTailRaw.entries)
      ? preloadedTailRaw
      : readTranscriptTailRaw(transcriptPath, TAIL_READ_BYTES);
  if (entries.length === 0) {
    const isUnknownRead = readStatus === "unreadable" || readStatus === "malformed" || readStatus === "truncated_empty";
    return {
      ...empty,
      truncated: Boolean(truncated),
      tailRolledOverWithoutUserInput: Boolean(truncated && fileSize > 0),
      adapter: buildAdapter(
        readStatus,
        malformedLines,
        0,
        isUnknownRead
          ? { planApproval: "unknown", bgTasks: "unknown", swarm: "unknown", toolReceipts: "unknown" }
          : {}
      )
    };
  }

  const stepsByIndex = new Map();
  const plannerKeyByStepIdx = new Map();
  const taskResultsByStepIdx = new Map();
  let latestPlanModeDenial = null;
  let latestUserPermissionDenial = null;
  let latestUserInput = "";
  let latestUserInputKey = "";
  let latestUserInputRef = null;
  const userInputsByKey = new Map();
  let latestPlanPromptKey = "";
  let planRequest = "";
  let planRequestStepKey = "";
  let planRequestRef = null;
  let planCheckText = "";
  let planArtifactLabel = "";
  let hasPlanSpec = false;
  let sawResearchSinceUserInput = false;
  let researchInvokeCountSinceUserInput = 0;
  let latestResearchInvokeStep = null;
  let latestResearchInvokeKey = "";
  let researchDispatchesSinceUserInput = [];
  let pendingDispatchQueue = [];
  const dispatchesByToolCallId = new Map();
  const researchSubagentIdMap = new Map();
  let latestResearchReply = null;
  let latestPlannerText = "";
  let invokedResearchBeforePlan = false;
  let wrotePlanArtifactInTurn = false;
  let isPlanRevisionTurn = false;
  let lastPlannerStep = null;
  let lastPlannerStepKey = "";
  let askQuestionCountSinceUserInput = 0;
  let userTurnHasGrillSlash = false;
  let danglingAskQuestion = null;
  let awaitingUserApprovalOrQuestion = false;
  let waitingForPlanReply = false;
  let latestInputFollowsPlan = false;
  let hasPlannerResponseSinceUserInput = false;
  let hasBgTaskCompletionSinceUserInput = false;
  // A tool request alone does not confirm that a worker was launched.
  const executions = [];
  const launchedLightExecutorIds = new Set();
  let previousFlash = null;
  const currentFlash = () => {
    const id = confirmedFlash(executions);
    if (!id || !latestUserInputKey) return null;
    const request =
      planRequest &&
      (isPlanApprovalNotice(latestUserInput) ||
        (latestInputFollowsPlan && confirmsPlanReply(unwrapUserRequestText(latestUserInput))))
        ? planRequest
        : latestUserInput;
    return { id, request: unwrapUserRequestText(request) };
  };
  let swarmLifecycle = "none";
  let latestSwarmActivityKey = "";
  let latestSwarmActivityStep = null;
  let latestSwarmEndKey = "";
  let latestSwarmEndStep = null;
  let pendingSwarmTeardownCheck = false;
  let goalLifecycle = "none";
  let latestGoalStartKey = "";
  let latestGoalStartStep = null;
  let latestGoalStartInput = "";
  let latestGoalEndKey = "";
  let latestGoalEndStep = null;
  let latestGoalEndReason = "";
  let hasUserInputAfterGoalEnd = false;
  let rateLimitCount = 0;
  let lastRateLimitStepIdx = null;
  let hasPlannerResponseAfterRateLimit = false;
  let latestModel = "";
  let latestSettingsModel = "";
  let orchestratorDetectedInTail = false;
  let turnSawPremiumModel = false;
  let turnSawMidFlashModel = false;
  let latestContextTokens = 0;
  let sawCompactInTail = false;
  let hasNonCompactUserInputAfterCompact = false;
  let nonCompactUserInputsAfterCompact = 0;
  let unknownStepTypes = 0;
  let idleTailClean = !truncated;
  let sawTrailingIdleNotice = false;
  let lastFlushedStepIndex = null;

  for (const { step, byteOffset } of entries) {
    const idx = parseNonNegStepIdx(step.step_index);
    const stepKey = idx !== null ? `step:${idx}` : `byte:${byteOffset}`;
    if (step.type === "PLANNER_RESPONSE") {
      idleTailClean = true;
      sawTrailingIdleNotice = false;
    } else if (isHostIdleNotice(step)) {
      sawTrailingIdleNotice = true;
      if (lastFlushedStepIndex !== null && idx !== null && idx !== lastFlushedStepIndex + 1) idleTailClean = false;
    } else {
      idleTailClean = false;
    }
    lastFlushedStepIndex = idx;
    if (typeof step.type === "string" && step.type && !KNOWN_STEP_TYPES.has(step.type)) {
      unknownStepTypes += 1;
    }

    if (step.type === "USER_INPUT") {
      turnSawPremiumModel = false;
      turnSawMidFlashModel = false;
      const prevFlash = currentFlash();
      const prevWasWaitingForPlan = waitingForPlanReply;
      latestInputFollowsPlan = prevWasWaitingForPlan;
      waitingForPlanReply = false;
      wrotePlanArtifactInTurn = false;
      pendingSwarmTeardownCheck = false;
      const stepContent = typeof step.content === "string" ? step.content : "";
      askQuestionCountSinceUserInput = 0;
      userTurnHasGrillSlash = false;
      danglingAskQuestion = null;
      isPlanRevisionTurn = Boolean(
        prevWasWaitingForPlan && isPlanRevisionFeedback(stepContent, { followsPlan: true })
      );
      if (!prevWasWaitingForPlan) {
        // Previous turn did not end with a pending plan; clear stale plan-cycle research/artifact state.
        invokedResearchBeforePlan = false;
        planArtifactLabel = "";
        hasPlanSpec = false;
      }
      // A draft may intervene before its approval click. Don't carry an
      // address across unrelated turns or a truncated launch history.
      previousFlash = prevFlash || (prevWasWaitingForPlan && !executions.length ? previousFlash : null);
      const createdAt = nonEmptyString(step.created_at);
      latestUserInputKey =
        idx !== null
          ? `step:${idx}`
          : createdAt
            ? `ts:${createdAt}@${byteOffset}`
            : `byte:${byteOffset}`;
      hasPlannerResponseSinceUserInput = false;
      hasBgTaskCompletionSinceUserInput = false;
      executions.length = 0;
      sawResearchSinceUserInput = false;
      researchInvokeCountSinceUserInput = 0;
      latestResearchInvokeStep = null;
      latestResearchInvokeKey = "";
      researchDispatchesSinceUserInput = [];
      pendingDispatchQueue = [];
      dispatchesByToolCallId.clear();
      researchSubagentIdMap.clear();
      latestResearchReply = null;
      latestPlannerText = "";
      if (typeof step.content === "string" && step.content.trim()) {
        latestUserInput = step.content;
        latestUserInputRef = { stepKey: latestUserInputKey, stepIdx: idx, byteOffset };
        if (latestUserInputKey) {
          userInputsByKey.set(latestUserInputKey, step.content);
          if (userInputsByKey.size > 16) {
            const oldestKey = userInputsByKey.keys().next().value;
            userInputsByKey.delete(oldestKey);
          }
        }
        const settingsModel = extractModelFromSettingsChange(step.content);
        if (settingsModel) {
          latestSettingsModel = settingsModel;
          latestModel = settingsModel;
          orchestratorDetectedInTail = classifyModelTier(settingsModel).tier === "orchestrator";
        }
        const unwrapped = unwrapUserRequestText(step.content);
        userTurnHasGrillSlash = extractActiveSlashCommands(unwrapped).has("grill-me");
        if (isCompactSlashCommand(unwrapped)) {
          previousFlash = null;
          swarmLifecycle = "none";
          latestSwarmEndKey = stepKey;
          latestSwarmEndStep = idx;
          goalLifecycle = "none";
          latestGoalStartKey = "";
          latestGoalStartStep = null;
          latestGoalStartInput = "";
          latestGoalEndKey = "";
          latestGoalEndStep = null;
          latestGoalEndReason = "";
          hasUserInputAfterGoalEnd = false;
          latestContextTokens = 0;
          sawCompactInTail = true;
          hasNonCompactUserInputAfterCompact = false;
          nonCompactUserInputsAfterCompact = 0;
        } else {
          if (sawCompactInTail) {
            hasNonCompactUserInputAfterCompact = true;
            nonCompactUserInputsAfterCompact += 1;
          }
          if (LEADING_SWARM_SLASH_RE.test(unwrapped)) {
            swarmLifecycle = "active";
            latestSwarmActivityKey = stepKey;
            latestSwarmActivityStep = idx;
          } else if (isResumeNormalSessionRequest(unwrapped)) {
            swarmLifecycle = "ended";
            latestSwarmEndKey = stepKey;
            latestSwarmEndStep = idx;
          }
          if (LEADING_GOAL_SLASH_RE.test(unwrapped)) {
            goalLifecycle = "active";
            latestGoalStartKey = stepKey;
            latestGoalStartStep = idx;
            latestGoalStartInput = unwrapped;
            hasUserInputAfterGoalEnd = false;
          } else if (isResumeNormalSessionRequest(unwrapped) && (goalLifecycle === "active" || truncated)) {
            goalLifecycle = "ended";
            latestGoalEndKey = stepKey;
            latestGoalEndStep = idx;
            latestGoalEndReason = "cancelled";
            hasUserInputAfterGoalEnd = true;
          } else if (goalLifecycle === "ended") {
            hasUserInputAfterGoalEnd = true;
          }
        }
      }
      // A new user turn supersedes any prior turn's Plan Mode denial, permission denial, or approval wait
      pendingSwarmTeardownCheck = false;
      latestPlanModeDenial = null;
      latestUserPermissionDenial = null;
      lastPlannerStep = null;
      lastPlannerStepKey = "";
      awaitingUserApprovalOrQuestion = false;
      rateLimitCount = 0;
      lastRateLimitStepIdx = null;
      hasPlannerResponseAfterRateLimit = false;
      continue;
    }

    if (step.type === "ERROR_MESSAGE") danglingAskQuestion = null;
    if (isHostRateLimitErrorStep(step)) {
      rateLimitCount += 1;
      lastRateLimitStepIdx = idx;
      hasPlannerResponseAfterRateLimit = false;
      continue;
    }

    if (step.type === "PLANNER_RESPONSE") {
      lastPlannerStep = step;
      lastPlannerStepKey = stepKey;
      hasPlannerResponseSinceUserInput = true;
      const stepModel = nonEmptyString(step.model ?? step.metadata?.model);
      if (stepModel) {
        latestModel = stepModel;
        const stepTier = classifyModelTier(stepModel);
        if (stepTier.tier === "orchestrator") {
          orchestratorDetectedInTail = true;
        } else if (stepTier.tier === "premium") {
          turnSawPremiumModel = true;
        } else if (stepTier.tier === "mid_flash") {
          turnSawMidFlashModel = true;
        }
        if (turnSawPremiumModel && turnSawMidFlashModel) {
          orchestratorDetectedInTail = true;
        }
      }
      const inTok = parseNonNegStepIdx(step.input_tokens ?? step.usage?.input_tokens);
      const cacheTok = parseNonNegStepIdx(step.cache_read_tokens ?? step.usage?.cache_read_tokens);
      if (inTok !== null || cacheTok !== null) {
        latestContextTokens = (inTok ?? 0) + (cacheTok ?? 0);
      }
      if (rateLimitCount > 0 && (idx === null || lastRateLimitStepIdx === null || idx > lastRateLimitStepIdx)) {
        hasPlannerResponseAfterRateLimit = true;
      }
      pendingSwarmTeardownCheck = false;
      const pContent = typeof step.content === "string" ? step.content : "";
      if (pContent.trim()) {
        latestPlannerText = pContent.slice(-2000);
      }
      const goalEndReason = extractGoalEndReason(pContent);
      if (goalEndReason) {
        goalLifecycle = "ended";
        latestGoalEndKey = stepKey;
        latestGoalEndStep = idx;
        latestGoalEndReason = goalEndReason;
        hasUserInputAfterGoalEnd = false;
      }
      const pCalls = Array.isArray(step.tool_calls)
        ? step.tool_calls
        : Array.isArray(step.toolCalls)
          ? step.toolCalls
          : [];
      let sawSwarmCall = false;
      let sawTeardownProbeCall = false;
      let calledAskQuestion = false;
      // Positional GENERIC pairing only applies to the immediately preceding PLANNER_RESPONSE
      pendingDispatchQueue = [];
      const queueDispatch = (call, execution, dispatchRec = null) => {
        if (execution) executions.push(execution);
        const toolCallId = nonEmptyString(call.id ?? call.tool_call_id ?? call.toolCallId);
        const entry = { toolCallId, dispatchRec, execution, concurrent: pCalls.length > 1 };
        pendingDispatchQueue.push(entry);
        if (toolCallId) dispatchesByToolCallId.set(toolCallId, entry);
        return entry;
      };
      for (const c of pCalls) {
        const name = nonEmptyString(c?.name);
        if (name === "ask_question") {
          calledAskQuestion = true;
          askQuestionCountSinceUserInput += 1;
          continue;
        }
        if (name === "send_message") {
          const args = parseToolCallArgs(c.args);
          const recipient = normalizeSubagentRole(args.Recipient ?? args.recipient);
          const known = confirmedFlash(executions) || (!executions.length && previousFlash?.id);
          // Ordinary status pings, research, or messages to an arbitrary UUID
          // must never satisfy the execution or Stop guards.
          if (known && recipient === known && isFlashBrief(args.Message ?? args.message)) {
            for (const e of executions) if (e.flashId === known) e.superseded = true;
            queueDispatch(c, { wake: true, flashId: known, ids: [known], targetIndices: [0], status: "pending" });
          }
          continue;
        }
        if (name === "invoke_subagent") {
          const cArgs = parseToolCallArgs(c?.args);
          const researchTarget = extractInvokeSubagentResearchTargets(cArgs);
          const batch = parseToolCallArgs(cArgs.Subagents ?? cArgs.subagents);
          const batchList = Array.isArray(batch) ? batch : null;
          const itemList = batchList || [cArgs];
          const roles = itemList.map(item =>
            normalizeSubagentRole(item?.TypeName ?? item?.typeName ?? item?.type_name));
          const lightTargetIndices = itemList.flatMap((item, i) => {
            if (roles[i] !== "self") return [];
            const itemModel = item?.Model ?? item?.model;
            const itemPrompt = typeof (item?.Prompt ?? item?.prompt) === "string" ? (item?.Prompt ?? item?.prompt) : "";
            const isLight =
              isDowngradedLightModel(itemModel, { activeModel: latestModel, settingsModel: latestSettingsModel }) ||
              /\[agy-cmd\s*→\s*(?:强规划·轻执行|轻模型执行)\]/.test(itemPrompt);
            return isLight ? [i] : [];
          });
          const execution = roles.some(role => role && role !== "research") ? {
            kind: batchList ? "batch" : "flat",
            flash: !batchList && roles[0] === "self" && normalizeSubagentRole(cArgs.Model ?? cArgs.model) === "flash" &&
              normalizeSubagentRole(cArgs.Workspace ?? cArgs.workspace) === "inherit",
            roles, totalBatchItems: roles.length,
            targetIndices: roles.flatMap((role, i) => role === "self" ? [i] : []),
            lightTargetIndices,
            status: "pending", ids: [], replied: false, otherLaunched: false
          } : null;
          const callId = nonEmptyString(c.id ?? c.tool_call_id ?? c.toolCallId);
          let dispatchRec = null;
          if (researchTarget.kind !== "none") {
            sawResearchSinceUserInput = true;
            researchInvokeCountSinceUserInput += 1;
            latestResearchInvokeKey = stepKey;
            if (idx !== null) {
              latestResearchInvokeStep = idx;
            }
            dispatchRec = {
              stepKey,
              stepIdx: idx,
              createdAtMs: parseStepCreatedAtMs(step),
              toolCallId: callId,
              kind: researchTarget.kind,
              targetIndices: researchTarget.kind === "batch" ? researchTarget.targetIndices : [0],
              totalBatchItems: researchTarget.kind === "batch" ? researchTarget.items.length : 1,
              subagentIds: [],
              resolvedGeneric: false,
              failed: false,
              hookDenied: false,
              replyStepKey: "",
              replyStepIdx: null,
              replySubagentId: "",
              verdict: null
            };
            researchDispatchesSinceUserInput.push(dispatchRec);
          }
          if (execution || dispatchRec) {
            queueDispatch(c, execution, dispatchRec);
          }
          continue;
        }
        if (SWARM_TOOL_NAME_RE.test(name)) {
          sawSwarmCall = true;
          if (name.toLowerCase() === "swarm") {
            const cArgs = parseToolCallArgs(c?.args);
            const action = nonEmptyString(cArgs.action).toLowerCase();
            if (action === "kill" || action === "status") {
              sawTeardownProbeCall = true;
            }
          }
          continue;
        }
        if (PLAN_WRITE_TOOL_RE.test(name)) {
          const args = parseToolCallArgs(c?.args);
          const rawPath = String(
            args.Path ?? args.path ?? args.TargetFile ?? args.targetFile ?? args.filePath ?? ""
          ).replace(/^["']|["']$/g, "");
          if (SWARM_PLAN_FILE_RE.test(rawPath)) {
            sawSwarmCall = true;
          }
        }
      }
      if (sawSwarmCall) {
        swarmLifecycle = "active";
        latestSwarmActivityKey = stepKey;
        latestSwarmActivityStep = idx;
        pendingSwarmTeardownCheck = sawTeardownProbeCall;
      }
      const structuredAwaitFlag = Boolean(
        step.awaiting_user_approval === true ||
          step.awaitingUserApproval === true ||
          step.metadata?.awaitingUserApproval === true ||
          step.metadata?.waitingForUser === true ||
          STRUCTURED_PLAN_MARKER_RE.test(pContent)
      );
      const inlinePlanAfterDenial = Boolean(
        latestPlanModeDenial && pCalls.length === 0 && INLINE_PLAN_HEADING_RE.test(pContent)
      );
      const showsLegacyPlanBadge = /^\s*(?:\*\*)?\[agy-cmd\s*→\s*\/plan\s*审批\]/.test(pContent);
      const showsPlan = Boolean(
        structuredAwaitFlag || inlinePlanAfterDenial || showsLegacyPlanBadge
      );
      if (calledAskQuestion || pCalls.length > 0 || showsPlan) {
        waitingForPlanReply = !calledAskQuestion && (showsPlan || pCalls.some(requestsPlanFeedback));
        if (waitingForPlanReply) {
          latestPlanPromptKey = stepKey;
          if (!isPlanRevisionTurn || !planRequest) {
            planRequest = latestUserInput;
            planRequestStepKey = latestUserInputKey;
            planRequestRef = latestUserInputRef;
          }
          invokedResearchBeforePlan = isPlanRevisionTurn
            ? Boolean(invokedResearchBeforePlan || sawResearchSinceUserInput)
            : sawResearchSinceUserInput;
          const artifact = pCalls.find(requestsPlanFeedback);
          if (artifact) {
            const args = parseToolCallArgs(artifact.args);
            const rawPlanTarget = String(
              args.Path ?? args.path ?? args.TargetFile ?? args.targetFile ?? ""
            ).replace(/^["']|["']$/g, "");
            planArtifactLabel = sanitizePlanArtifactLabel(rawPlanTarget, { allowAnyMarkdown: true });
            // The validation section usually closes the plan. Use only visible
            // bounded text, without opening an arbitrary artifact URI.
            const planText = args.Content ?? args.content ?? args.CodeContent ?? args.codeContent ?? pContent;
            planCheckText = typeof planText === "string" ? planText.slice(-4096) : "";
            hasPlanSpec = Boolean(planArtifactLabel || (typeof planText === "string" && planText.trim()));
            wrotePlanArtifactInTurn = true;
          } else if (!wrotePlanArtifactInTurn) {
            planArtifactLabel = "";
            planCheckText = typeof pContent === "string" ? pContent.slice(-4096) : "";
            hasPlanSpec = Boolean(typeof pContent === "string" && pContent.trim());
          } else {
            // Same-turn summary message after write_file(RequestFeedback: true): preserve artifact label & content.
            if (!planCheckText && typeof pContent === "string" && pContent.trim()) {
              planCheckText = pContent.slice(-4096);
            }
            hasPlanSpec = Boolean(planArtifactLabel || planCheckText.trim());
          }
        }
      }
      const calledPlanWrite = pCalls.some((c) => isPlanWriteToolCall(c));
      const hasApprovalBadge = /\[agy-cmd\s*→\s*\/plan\s*审批\]/.test(pContent);
      const isPlanApprovalStep = waitingForPlanReply || hasApprovalBadge;
      const reason = pCalls.length === 0 && !isPlanApprovalStep
        ? detectDanglingAskQuestion(pContent, { userTurnHasGrillSlash, sawAskInTurn: askQuestionCountSinceUserInput > 0 })
        : null;
      danglingAskQuestion = reason ? { stepKey, stepIdx: idx, reason } : null;
      if (danglingAskQuestion) {
        // A previous card in this turn cannot satisfy the new question.
        awaitingUserApprovalOrQuestion = false;
      } else if (calledAskQuestion || calledPlanWrite || structuredAwaitFlag || inlinePlanAfterDenial || hasApprovalBadge || GRILL_BADGE_RE.test(pContent)) {
        awaitingUserApprovalOrQuestion = true;
      } else if (pCalls.length > 0) {
        // Subsequent non-plan/non-question tool calls mean execution resumed after user answered
        awaitingUserApprovalOrQuestion = false;
      }
      if (pCalls.length > 0) {
        latestUserPermissionDenial = null;
      }
      continue;
    }

    if (step.type === "SYSTEM_MESSAGE") {
      const content = typeof step.content === "string" ? step.content : "";
      if (SWARM_END_SYS_RE.test(content)) {
        swarmLifecycle = "ended";
        latestSwarmEndKey = stepKey;
        latestSwarmEndStep = idx;
        pendingSwarmTeardownCheck = false;
      }
      const taskMatch = content.match(BG_TASK_SENDER_RE);
      if (taskMatch && /finished with result:/i.test(content)) {
        hasBgTaskCompletionSinceUserInput = true;
        const taskStepIdx = Number(taskMatch[1]);
        const resultIdx = content.search(/finished with result:\s*\r?\n?/i);
        const body =
          resultIdx >= 0
            ? content.slice(resultIdx).replace(/^finished with result:\s*\r?\n?/i, "")
            : content;
        if (Number.isFinite(taskStepIdx)) {
          taskResultsByStepIdx.set(taskStepIdx, {
            stepIndex: idx,
            text: stripTranscriptStepHeaders(body)
          });
        }
      }
      const sender = messageSender(content);
      if (sender && sender !== "system" && !BG_TASK_SENDER_RE.test(content)) {
        const matchedDispatch = researchSubagentIdMap.get(sender);
        if (matchedDispatch && (matchedDispatch.stepIdx === null || idx === null || idx > matchedDispatch.stepIdx)) {
          const replyBody = extractMessageBody(content);
          const verdict = parseResearchVerdict(replyBody);
          matchedDispatch.replyStepKey = stepKey;
          matchedDispatch.replyStepIdx = idx;
          matchedDispatch.replySubagentId = sender;
          matchedDispatch.verdict = verdict;
          latestResearchReply = {
            dispatchStepKey: matchedDispatch.stepKey,
            dispatchStepIdx: matchedDispatch.stepIdx,
            subagentId: sender,
            replyStepKey: stepKey,
            replyStepIdx: idx,
            verdict
          };
        } else if (executions.length) {
          // Older hosts can send a reply before the launch receipt.
          const candidates = executions.filter(e => e.targetIndices.length && e.status !== "failed" && !e.superseded);
          const uniqueWorker = executions.length === 1 && !researchDispatchesSinceUserInput.length;
          const self = candidates.find(e => e.ids.includes(sender)) ||
            (candidates.length === 1 && !candidates[0].ids.length && !/\bresearch\b/i.test(sender) &&
              (uniqueWorker || /\bself\b/i.test(sender)) ? candidates[0] : null);
          if (self && (!self.wake || self.delivered)) {
            self.replied = true;
            if (self.flashId === sender) self.confirmedReply = true;
          }
        }
      }
      continue;
    }

    if (step.type === "GENERIC") {
      danglingAskQuestion = null;
      if (idx !== null) {
        stepsByIndex.set(idx, step);
        if (lastPlannerStepKey) {
          plannerKeyByStepIdx.set(idx, lastPlannerStepKey);
        }
      }
      const rawContent = typeof step.content === "string" ? step.content : "";
      const body = stripTranscriptStepHeaders(rawContent);
      const errText = nonEmptyString(step.error);

      if ((pendingDispatchQueue.length > 0 || dispatchesByToolCallId.size > 0) && step.status !== "RUNNING") {
        const genericToolCallId = nonEmptyString(step.tool_call_id ?? step.toolCallId ?? step.metadata?.toolCallId);
        let entry = null;
        if (genericToolCallId) {
          // Receipt carries a toolCallId: strictly match ONLY by that ID, never fall back positionally.
          if (dispatchesByToolCallId.has(genericToolCallId)) {
            entry = dispatchesByToolCallId.get(genericToolCallId);
            dispatchesByToolCallId.delete(genericToolCallId);
            const qIdx = pendingDispatchQueue.findIndex((entry) => entry?.toolCallId === genericToolCallId);
            if (qIdx >= 0) pendingDispatchQueue.splice(qIdx, 1);
          }
        } else if (pendingDispatchQueue.length > 0) {
          // Match receipts without a tool_call_id conservatively: unrelated sibling tool
          // output must never consume a pending subagent/send_message dispatch, while
          // multi-dispatch planner turns pair by recipient, role/batch shape, or FIFO order.
          const explicitTool = nonEmptyString(step.tool_name ?? step.toolName ?? step.metadata?.toolName);
          const parsedBody = step.status !== "ERROR" && !errText ? extractEmbeddedJsonValue(body) : null;
          const wakeMatch = FLASH_DELIVERY_RE.exec(body);
          const wakeTargetId = wakeMatch ? wakeMatch[1].toLowerCase() : "";
          const matchesPending = (pending) => {
            if (!pending) return false;
            if (explicitTool) {
              return explicitTool === (pending.execution?.wake ? "send_message" : "invoke_subagent");
            }
            if (pending.execution?.wake) {
              return (
                Boolean(wakeMatch) ||
                (!pending.concurrent && (step.status === "ERROR" || Boolean(errText) || HOST_STEP_ERROR_PREFIX_RE.test(body)))
              );
            }
            return isSubagentReceipt(body, errText, step.status, pending.concurrent);
          };
          let matchIdx = -1;
          const eligibleIndices = [];
          for (let q = 0; q < pendingDispatchQueue.length; q++) {
            if (matchesPending(pendingDispatchQueue[q])) eligibleIndices.push(q);
          }
          if (eligibleIndices.length === 1) {
            matchIdx = eligibleIndices[0];
          } else if (eligibleIndices.length > 1) {
            if (wakeTargetId) {
              const wakeMatches = eligibleIndices.filter(
                (q) => pendingDispatchQueue[q]?.execution?.wake && pendingDispatchQueue[q].execution.flashId === wakeTargetId
              );
              if (wakeMatches.length === 1) matchIdx = wakeMatches[0];
            }
            if (matchIdx < 0 && parsedBody) {
              const list = extractSubagentReceiptList(parsedBody);
              const receiptRoles = new Set(
                (list || [parsedBody])
                  .map((item) => normalizeSubagentRole(item?.TypeName ?? item?.typeName ?? item?.type_name ?? item?.type))
                  .filter(Boolean)
              );
              if (receiptRoles.size > 0) {
                const wantsResearch = receiptRoles.has("research");
                const wantsNonResearch = [...receiptRoles].some((r) => r !== "research");
                const roleMatches = eligibleIndices.filter((q) => {
                  const p = pendingDispatchQueue[q];
                  if (!p || p.execution?.wake) return false;
                  const hasResearch = Boolean(p.dispatchRec);
                  const hasExec = Boolean(p.execution);
                  return (
                    (wantsResearch && hasResearch && !wantsNonResearch) ||
                    (wantsNonResearch && hasExec && !wantsResearch) ||
                    (wantsResearch && wantsNonResearch && hasResearch && hasExec)
                  );
                });
                if (roleMatches.length >= 1) matchIdx = roleMatches[0];
              }
              if (matchIdx < 0 && Array.isArray(list)) {
                const batchMatches = eligibleIndices.filter((q) => {
                  const p = pendingDispatchQueue[q];
                  return (
                    p &&
                    !p.execution?.wake &&
                    ((p.dispatchRec?.kind === "batch" && p.dispatchRec.totalBatchItems === list.length) ||
                      (p.execution?.kind === "batch" && p.execution.totalBatchItems === list.length))
                  );
                });
                if (batchMatches.length === 1) matchIdx = batchMatches[0];
              }
            }
            // Never guess positionally across mixed research + non-research dispatches
            // (a `self` worker receipt must never be attributed to a `research` blind reviewer).
            // For homogeneous multi-dispatch turns (all research-only or all non-research), pair FIFO.
            if (matchIdx < 0) {
              const hasResearch = eligibleIndices.some((q) => Boolean(pendingDispatchQueue[q]?.dispatchRec));
              const hasNonResearch = eligibleIndices.some((q) => Boolean(pendingDispatchQueue[q]?.execution));
              if (hasResearch !== hasNonResearch) {
                matchIdx = eligibleIndices[0];
              }
            }
          }
          if (matchIdx >= 0) {
            entry = pendingDispatchQueue.splice(matchIdx, 1)[0];
            if (entry?.toolCallId) {
              dispatchesByToolCallId.delete(entry.toolCallId);
            }
          }
        }
        const failed = step.status === "ERROR" || Boolean(errText) || HOST_STEP_ERROR_PREFIX_RE.test(body);
        const hookDenied =
          failed && (PRE_TOOL_HOOK_DENIED_RE.test(errText) || PRE_TOOL_HOOK_DENIED_RE.test(body));
        const { execution, dispatchRec } = entry || {};
        if (execution) recordExecutionReceipt(execution, body, failed, launchedLightExecutorIds);
        if (dispatchRec) {
          dispatchRec.resolvedGeneric = true;
          const parsedReceipt = failed ? null : extractEmbeddedJsonValue(body);
          if (hookDenied) {
            dispatchRec.hookDenied = true;
            dispatchRec.failed = false;
          } else if (failed || isReceiptRejectedForRole(parsedReceipt, dispatchRec, "research")) {
            dispatchRec.failed = true;
          } else {
            const ids = extractSubagentIdsFromGeneric(body, dispatchRec, "research", parsedReceipt);
            dispatchRec.subagentIds = ids;
            for (const sid of ids) {
              researchSubagentIdMap.set(sid.toLowerCase(), dispatchRec);
            }
          }
        }
      }

      if (pendingSwarmTeardownCheck && step.status !== "ERROR" && !errText) {
        if (isSwarmTeardownToolOutput(body)) {
          pendingSwarmTeardownCheck = false;
          swarmLifecycle = "ended";
          latestSwarmEndKey = stepKey;
          latestSwarmEndStep = idx;
        }
      }

      // If Plan Mode was explicitly exited after an earlier denial, clear the denial
      if (step.status !== "ERROR" && PLAN_MODE_OFF_RE.test(body)) {
        latestPlanModeDenial = null;
        continue;
      }

      // Catch real Antigravity PreToolUse Plan Mode write_file denials & host user permission denials
      if (step.status === "ERROR" || Boolean(errText)) {
        const isUserPermDenied = Boolean(
          (errText && USER_PERMISSION_DENIED_RE.test(errText)) ||
            (HOST_STEP_ERROR_PREFIX_RE.test(body) && USER_PERMISSION_DENIED_RE.test(body.slice(0, 500)))
        );
        if (isUserPermDenied) {
          latestUserPermissionDenial = {
            stepIdx: idx,
            stepKey,
            hasAlternativeInstruction: /\balternative\s*:/i.test(errText || body.slice(0, 600))
          };
        }
        const combined = `${errText}\n${body}`;
        if (PLAN_MODE_DENY_RE.test(combined) && PLAN_WRITE_TOOL_RE.test(combined)) {
          const calls = Array.isArray(lastPlannerStep?.tool_calls)
            ? lastPlannerStep.tool_calls
            : Array.isArray(lastPlannerStep?.toolCalls)
              ? lastPlannerStep.toolCalls
              : null;
          // If preceding PLANNER_RESPONSE tool_calls are visible, confirm write_file targeted an artifact/plan
          // (avoid hijacking an accidental non-plan source edit); if unavailable, still catch write_file denial.
          const writeCalls = calls ? calls.filter((c) => PLAN_WRITE_TOOL_RE.test(nonEmptyString(c?.name))) : null;
          const matchesPlanArtifact =
            !writeCalls || writeCalls.length === 0 || writeCalls.some((c) => isPlanWriteToolCall(c));
          if (matchesPlanArtifact) {
            latestPlanModeDenial = {
              stepIdx: idx,
              key: `tx:${idx ?? "unknown"}`,
              error: errText || body.slice(0, 200)
            };
          }
        }
      }
    }
  }

  const tailRolledOverWithoutUserInput = Boolean(truncated && !latestUserInputKey && fileSize > 0);
  const allUnknownTypes = entries.length > 0 && unknownStepTypes === entries.length;
  const highMalformed = malformedLines > 0 && entries.length === 0;
  const planApprovalState =
    allUnknownTypes || highMalformed || tailRolledOverWithoutUserInput
      ? "unknown"
      : latestPlanModeDenial || latestInputFollowsPlan || awaitingUserApprovalOrQuestion
        ? "confirmed"
        : "not_applicable";
  const bgTasksState =
    allUnknownTypes || highMalformed
      ? "unknown"
      : taskResultsByStepIdx.size > 0 || hasBgTaskCompletionSinceUserInput
        ? "confirmed"
        : "not_applicable";
  const swarmState =
    allUnknownTypes || highMalformed
      ? "unknown"
      : swarmLifecycle === "active" || swarmLifecycle === "ended"
        ? "confirmed"
        : "not_applicable";
  const toolReceiptsState =
    allUnknownTypes || highMalformed
      ? "unknown"
      : stepsByIndex.size > 0 || taskResultsByStepIdx.size > 0
        ? "confirmed"
        : "not_applicable";
  const launched = e => e.status !== "failed" && (e.status === "launched" || e.replied);
  const selfCalls = executions.filter(e => e.targetIndices.length && !e.superseded && (!e.wake || e.replied || e.status === "failed"));
  const selfDispatchStatus = selfCalls.some(launched) ? "launched"
    : selfCalls.some(e => e.status === "pending") ? "pending" : selfCalls.length ? "failed" : "none";

  const hostRateLimitStop =
    rateLimitCount >= 2 || (rateLimitCount >= 1 && !hasPlannerResponseAfterRateLimit);

  // A pending message may precede either transcript. Bind that evidence to this planner step.
  const cleanIdleTail = idleTailClean && !malformedLines;
  const pendingIdleIds = idleConversationId && cleanIdleTail
    ? inspectPendingIdleMessages(transcriptPath, idleConversationId, lastPlannerStep?.created_at)
    : [];
  const idlePlannerBoundary = cleanIdleTail && pendingIdleIds && !sawTrailingIdleNotice &&
    lastPlannerStep && lastFlushedStepIndex !== null && Date.parse(lastPlannerStep.created_at) > 0
    ? JSON.stringify([path.dirname(transcriptPath), lastFlushedStepIndex, lastPlannerStep.created_at])
    : "";

  return {
    stepsByIndex,
    plannerKeyByStepIdx,
    taskResultsByStepIdx,
    latestPlanModeDenial,
    latestUserPermissionDenial,
    latestUserInput,
    latestUserInputKey,
    latestUserInputRef,
    userInputsByKey: Object.fromEntries(userInputsByKey),
    latestPlanPromptKey,
    planRequest,
    planRequestStepKey,
    planRequestRef,
    planCheckText,
    planArtifactLabel,
    hasPlanSpec,
    invokedResearchBeforePlan,
    researchInvokeCountSinceUserInput,
    latestResearchInvokeStep,
    latestResearchInvokeKey,
    researchDispatchesSinceUserInput,
    latestResearchReply,
    latestPlannerText,
    awaitingPlanReply: waitingForPlanReply,
    latestInputFollowsPlan,
    hasPlannerResponseSinceUserInput,
    hasBgTaskCompletionSinceUserInput,
    previousFlash,
    currentFlash: currentFlash(),
    launchedLightExecutorIds: [...launchedLightExecutorIds],
    invokedSelfSubagentSinceUserInput: selfCalls.length > 0,
    invokedNonResearchSubagentSinceUserInput: executions.length > 0,
    selfDispatchStatus,
    hasLaunchedExecutor: executions.some(e => launched(e) || e.otherLaunched),
    hasSubagentReplySinceUserInput: selfCalls.some(e => launched(e) && e.replied),
    trailingHostIdleWakeupOnly: cleanIdleTail && sawTrailingIdleNotice && pendingIdleIds !== null,
    pendingIdleIds,
    idlePlannerBoundary,
    lastFlushedStepIndex,
    hasSwarmActivity: swarmLifecycle === "active",
    swarmLifecycle,
    latestSwarmActivityKey,
    latestSwarmActivityStep,
    latestSwarmEndKey,
    latestSwarmEndStep,
    goalLifecycle,
    latestGoalStartKey,
    latestGoalStartStep,
    latestGoalStartInput,
    latestGoalEndKey,
    latestGoalEndStep,
    latestGoalEndReason,
    hasUserInputAfterGoalEnd,
    tailRolledOverWithoutUserInput,
    askQuestionCountSinceUserInput,
    danglingAskQuestion,
    awaitingUserApprovalOrQuestion,
    hostRateLimitStop,
    latestModel,
    latestSettingsModel,
    orchestratorDetectedInTail,
    latestContextTokens,
    sawCompactInTail,
    hasNonCompactUserInputAfterCompact,
    nonCompactUserInputsAfterCompact,
    truncated: Boolean(truncated),
    adapter: buildAdapter(
      allUnknownTypes ? "malformed" : readStatus,
      malformedLines,
      unknownStepTypes,
      {
        planApproval: planApprovalState,
        bgTasks: bgTasksState,
        swarm: swarmState,
        toolReceipts: toolReceiptsState
      }
    )
  };
}

/**
 * Lightweight single-step lookup used by PostToolUse when payload omits `toolResponse`.
 * Reuses a preloaded transcript tail when available to avoid a second disk read.
 */
export function findTranscriptStep(transcriptPath, stepIdx, { preloadedTailRaw = null } = {}) {
  const target = parseNonNegStepIdx(stepIdx);
  if (!transcriptPath || target === null) return null;
  const steps =
    preloadedTailRaw && Array.isArray(preloadedTailRaw.entries)
      ? preloadedTailRaw.entries.map((entry) => entry.step)
      : readTranscriptTail(transcriptPath, 32 * 1024);
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i];
    if (s.type === "GENERIC" && parseNonNegStepIdx(s.step_index) === target) {
      return s;
    }
  }
  return null;
}

function hashUserText24(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) return "";
  return crypto.createHash("sha256").update(rawText.trim()).digest("hex").slice(0, 24);
}

/**
 * Bounded O(1) recovery of a historical USER_INPUT step that has rolled out of the
 * 256 KB transcript tail (e.g. long >380 KB sessions). Reads first by exact byteOffset,
 * then falls back to the 64 KB transcript head, and verifies against expectedHash when set.
 */
export function readTranscriptUserInputByRef(transcriptPath, ref = null, expectedHash = "") {
  if (!transcriptPath || typeof transcriptPath !== "string") return "";
  const wantHash = typeof expectedHash === "string" ? expectedHash.trim() : "";
  const checkContent = (rawContent) => {
    if (typeof rawContent !== "string" || !rawContent.trim()) return "";
    const unwrapped = unwrapUserRequestText(rawContent);
    if (!unwrapped) return "";
    if (!wantHash) return unwrapped;
    if (hashUserText24(unwrapped) === wantHash || hashUserText24(rawContent) === wantHash) {
      return unwrapped;
    }
    return "";
  };

  // 1. O(1) bounded pread at the recorded byteOffset (handles rolled-over transcripts at any offset)
  const offset = Number(ref?.byteOffset);
  const wantStepIdx = parseNonNegStepIdx(ref?.stepIdx);
  if (Number.isSafeInteger(offset) && offset >= 0) {
    let fd = null;
    try {
      const st = fs.statSync(transcriptPath);
      if (st.isFile() && offset < st.size) {
        const readLen = Math.min(64 * 1024, st.size - offset);
        const buf = Buffer.allocUnsafe(readLen);
        fd = fs.openSync(transcriptPath, "r");
        const bytesRead = fs.readSync(fd, buf, 0, readLen, offset);
        const slice = buf.subarray(0, bytesRead);
        const nl = slice.indexOf(0x0a);
        const line = (nl >= 0 ? slice.subarray(0, nl) : slice).toString("utf8").replace(/\r$/, "").trim();
        if (line) {
          const parsed = JSON.parse(line);
          if (parsed && parsed.type === "USER_INPUT") {
            const pIdx = parseNonNegStepIdx(parsed.step_index);
            if (wantStepIdx === null || pIdx === null || pIdx === wantStepIdx) {
              const hit = checkContent(parsed.content);
              if (hit) return hit;
            }
          }
        }
      }
    } catch {
      // Fall through to bounded head scan
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
    }
  }

  // 2. Bounded head scan (64 KB): covers step:0 and early user turns when byteOffset was omitted or shifted
  const wantStepKey = nonEmptyString(ref?.stepKey);
  const head = readTranscriptHeadRaw(transcriptPath, HEAD_READ_BYTES);
  if (Array.isArray(head.entries) && head.entries.length > 0) {
    // First pass: exact stepIdx / stepKey match
    if (wantStepIdx !== null || wantStepKey) {
      for (const { step, byteOffset } of head.entries) {
        if (!step || step.type !== "USER_INPUT") continue;
        const pIdx = parseNonNegStepIdx(step.step_index);
        const pKey = pIdx !== null ? `step:${pIdx}` : `byte:${byteOffset}`;
        const stepMatches =
          (wantStepIdx !== null && pIdx === wantStepIdx) || (wantStepKey && pKey === wantStepKey);
        if (!stepMatches) continue;
        const hit = checkContent(step.content);
        if (hit) return hit;
      }
    }
    // Second pass: hash match anywhere in the head when ref shifted
    if (wantHash) {
      for (const { step } of head.entries) {
        if (!step || step.type !== "USER_INPUT") continue;
        const hit = checkContent(step.content);
        if (hit) return hit;
      }
    }
  }
  return "";
}
