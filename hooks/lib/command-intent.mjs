/**
 * Lightweight zero-fs, zero-audit parsing helpers shared by settings.mjs,
 * transcript.mjs, and plan-verification.mjs so startup/hot paths never drag in
 * full verification or test-audit modules.
 */
import path from "node:path";
import { redactBasicSecrets, unwrapUserRequestText } from "./common.mjs";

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
const MAX_CUSTOM_SEGMENTS = 8;
const MAX_CHAIN_PARTS = 32;
export const MAX_AUTO_CHAIN_SEGMENTS = 16;
const MAX_CUSTOM_CMD_LEN = 240;

function pathKeyInternal(p) {
  if (typeof p !== "string" || !p) return "";
  return process.platform === "win32" ? p.toLowerCase() : p;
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

export function stripLeadingCdAndRedirect(cmd) {
  if (typeof cmd !== "string") return "";
  return cmd
    .trim()
    .replace(LEADING_CD_CMD_RE, "")
    .replace(/\s+2>&1\s*$/, "")
    .trim();
}

export function stripTrailingStderrRedirect(cmd) {
  if (typeof cmd !== "string") return "";
  return cmd.trim().replace(/\s+2>&1\s*$/, "").trim();
}

function isEscapedByBackslash(str, idx) {
  let count = 0;
  for (let j = idx - 1; j >= 0 && str[j] === "\\"; j--) count++;
  return count % 2 === 1;
}

/**
 * Safely split a shell command string on `&&` (and `;` ONLY immediately after a
 * `cd`/`pushd`/`Set-Location` segment), while rejecting unquoted operators that
 * can mask a test failure (`||`, `|`, non-cd `;`, standalone `&`, backticks, `$(`),
 * empty chain segments, and unclosed quotes.
 */
export function parseStrictAndChain(rawCmd, { maxParts = MAX_CHAIN_PARTS } = {}) {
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

export function splitStrictAndChain(rawCmd) {
  const res = parseStrictAndChain(rawCmd);
  return res.ok ? res.parts : null;
}

export function parseCdTarget(segment) {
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
    const dedupKey = `${pathKeyInternal(curSubDir)}\0${key}`;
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
