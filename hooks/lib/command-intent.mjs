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

export const LEADING_CD_CMD_RE =
  /^(?:(?:cd\s+(?:\/d\s+)?|pushd\s+|(?:Set-Location|Push-Location)\s+(?:-(?:Literal)?Path\s+)?)(?:"[^"]+"|'[^']+'|[^\s;&|]+)\s*(?:&&|;)\s*)+/i;
export const CD_SEGMENT_RE =
  /^(?:cd(?:\s+\/d)?|pushd|(?:Set-Location|Push-Location)(?:\s+-(?:Literal)?Path)?)\s+(.+)$/i;
export const POP_DIR_SEGMENT_RE = /^(?:Pop-Location|popd)$/i;
const MAX_CUSTOM_SEGMENTS = 8;
const MAX_CHAIN_PARTS = 32;
export const MAX_AUTO_CHAIN_SEGMENTS = 16;
const MAX_CUSTOM_CMD_LEN = 240;

const SUBSHELL_WRAPPER_RE =
  /\b(?:cmd(?:\.exe)?\s+\/[ck]|(?:powershell|pwsh)(?:\.exe)?\s+(?:-[A-Za-z]+\s+)*-(?:c|command)|(?:ba|z|da)?sh\s+-[a-z]*c)\s+("([^"]*)"|'([^']*)')/gi;

const PS_FAIL_TERM =
  "(?:\\$LASTEXITCODE\\s*-ne\\s*0|0\\s*-ne\\s*\\$LASTEXITCODE|-not\\s+\\$\\?|!\\s*\\$\\?|\\$\\?\\s*-eq\\s*\\$false|\\$false\\s*-eq\\s*\\$\\?)";
const PS_FAIL_COND_RE = new RegExp(`^\\s*${PS_FAIL_TERM}(?:\\s+-or\\s+${PS_FAIL_TERM})*\\s*$`, "i");
const PS_SAVE_EXIT_RE = /^\$([A-Za-z_]\w*)\s*=\s*\$LASTEXITCODE$/i;
const PS_EXIT_LAST_RE = /^exit\s+\$LASTEXITCODE$/i;
const PS_EXIT_NONZERO_RE = /^exit\s+[1-9]\d*$/i;
const PS_EXIT_VAR_RE = /^exit\s+\$([A-Za-z_]\w*)$/i;

const PS_OK_TERM =
  "(?:\\$LASTEXITCODE\\s*-eq\\s*0|0\\s*-eq\\s*\\$LASTEXITCODE|\\$\\?|\\$\\?\\s*-eq\\s*\\$true|\\$true\\s*-eq\\s*\\$\\?)";
const PS_OK_COND_RE = new RegExp(`^\\s*${PS_OK_TERM}(?:\\s+-and\\s+${PS_OK_TERM})*\\s*$`, "i");
const PS_CONTROL_FLOW_START_RE = /^(?:if|elseif|else|try|catch|finally|for|foreach|while|do|switch)\b/i;
const PS_PRINT_CMD_HEAD_RE = /^(?:Write-Output|Write-Host|echo)\b/i;

const READ_ONLY_MUTATING_HINT_RE =
  /(?:\b(?:Remove-Item|Set-Content|Add-Content|Out-File|Copy-Item|Move-Item|New-Item|Rename-Item|Clear-Content|Clear-Item|Set-ItemProperty|Remove-ItemProperty|Invoke-Expression|iex|Invoke-WebRequest|Invoke-RestMethod|Start-Process|Stop-Process|rm|mv|cp|mkdir|rmdir|touch|chmod|chown|tee|curl|wget|patch)\b|\bsed\s+-i\b|\bperl\s+-[a-z]*p[a-z]*i\b|\bgit\s+(?:apply|checkout|restore|reset|cherry-pick|revert|commit|push|pull|merge|rebase|clean|add|stash|mv|rm)\b)/i;

const READ_ONLY_INSPECT_HEAD_RE =
  /^\s*(?:git(?:\.exe)?\s+(?:-C\s+(?:"[^"]+"|'[^']+'|\S+)\s+)?(?:(?:status|diff|log|show|branch|rev-parse|ls-files|grep)\b|remote(?:\s+-v)?$|tag\s+(?:-l|--list|--points-at)\b|config\s+(?:--get|--list|-l)\b)|ls\b|dir\b|pwd\b|echo\b|rg\b|ripgrep\b|grep\b|egrep\b|fgrep\b|findstr\b|select-string\b|sls\b|which\b|where(?:\.exe)?\b|command\s+-v\b|Get-ChildItem\b|gci\b|Get-Location\b|gl\b|Test-Path\b|Get-Item\b|gi\b|Get-ItemProperty\b|gp\b|Get-Content\b|gc\b|Get-Date\b|Resolve-Path\b|Measure-Object\b|cat\b|head\b|tail\b|wc\b|stat\b|file\b|sort\b|uniq\b|(?:node|python3?|py|npm|pnpm|yarn|bun|git|go|cargo|rustc|java|dotnet|gh|agy|uv|docker|pytest|vitest|jest|tsc|eslint|ruff|mypy)(?:\.exe|\.cmd)?\s+(?:-v|-V|--version)(?=$|\s))/i;

const READ_ONLY_PIPE_STAGE_SIMPLE_RE =
  /^\s*(?:Select-Object|select|Sort-Object|sort|Format-Table|ft|Format-List|fl|Format-Wide|Measure-Object|measure|Group-Object|group|Select-String|sls|Out-String|head|tail|wc|uniq|cut|tr|grep|egrep|fgrep|rg|ripgrep|findstr|cat|nl)(?:\.exe)?(?=$|\s)/i;

const READ_ONLY_WHERE_STAGE_RE = /^\s*(?:Where-Object|where|\?)(?=\s|$)/i;
const READ_ONLY_FOREACH_PROP_RE =
  /^\s*(?:ForEach-Object|foreach|%)\s+(?:(?:-MemberName\s+)?[A-Za-z_][\w.]*|\{\s*\$_\.[A-Za-z_][\w.]*\s*\})\s*$/i;

const TRAILING_SEARCH_FILTER_RE =
  /^\s*(?:select-string|sls|rg|ripgrep|grep|egrep|fgrep|findstr)(?:\.exe)?(?=$|\s)/i;

const VERIFY_SCRIPT_EXEC_RE =
  /(?:^|[;&|(\s])(?:(?:node|tsx|ts-node|deno|bun|python3?|py|bash|sh|pwsh|powershell)(?:\.exe|\.cmd)?\s+(?:[^\s;&|]+\s+){0,8}["']?(?:[^\s"'`;&|]*[/\\])?(?:run_?tests?|test_[A-Za-z0-9_.-]+|verify[-_][A-Za-z0-9_.-]+)\.(?:py|sh|ps1|mjs|cjs|js|ts)["']?|["']?(?:\.[\\/]|[^\s"'`;&|]*[/\\])(?:run_?tests?|test_[A-Za-z0-9_.-]+|verify[-_][A-Za-z0-9_.-]+)\.(?:py|sh|ps1|mjs|cjs|js|ts)["']?)(?=$|[\s;&|)])/i;

const VERIFY_UNQUOTED_TOKEN_RE =
  /(?:^|[;&|(\s])(?:(?:npm|pnpm|yarn|bun)(?:\.cmd|\.exe)?(?:\s+(?:--prefix|--dir|--cwd|-C)(?:=|\s+)(?:"[^"]*"|'[^']*'|[^\s;&|]+)){0,4}(?:\s+(?:test|t|run\s+(?:(?:build|check|verify|lint|test|typecheck)(?:[:_-][A-Za-z0-9:_-]*)?)|(?:build|check|verify|lint|typecheck)(?:[:_-][A-Za-z0-9:_-]*)?))|(?:npx|pnpx|bunx)(?:\.cmd|\.exe)?\s+(?:--yes\s+|-y\s+)?(?:vitest|jest|playwright|cypress|mocha|ava|tsc|eslint|biome|typecheck|lint)|(?:vitest|jest|pytest|mocha|ava|playwright|cypress|rspec|phpunit|tsc|eslint|biome|ruff|flake8|mypy|ctest)(?:\.cmd|\.exe)?|(?:[^\s;&|]*[/\\])?(?:gradlew?(?:\.bat)?|mvnw?(?:\.cmd)?)|(?:cargo(?:\.exe)?\s+(?:test|check|build|clippy)|go(?:\.exe)?\s+(?:test|build|vet)|dotnet(?:\.exe)?\s+(?:test|build)|bazel(?:\.exe)?\s+(?:test|build)|make(?:\.exe)?\s+(?:test|check|build|lint|verify)|cmake(?:\.exe)?\s+--build|deno(?:\.exe)?\s+(?:test|check|lint)|swift(?:\.exe)?\s+(?:test|build)|mix\s+test|composer\s+test)|(?:node|tsx)(?:\.exe|\.cmd)?\s+(?:[^\s;&|]+\s+){0,8}--test|(?:python3?|py)(?:\.exe)?\s+(?:[^\s;&|]+\s+){0,8}-m\s+(?:unittest|pytest)|uv(?:\.exe)?\s+run\s+(?:pytest|ruff|mypy|python3?\s+-m\s+(?:pytest|unittest)))(?=$|[\s;&|)])/i;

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

export function stripQuotedShellArgs(cmd) {
  if (typeof cmd !== "string" || !cmd) return "";
  let out = "";
  let quote = "";
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      if ((ch === "\\" || ch === "`") && quote === '"' && i + 1 < cmd.length) {
        i += 1;
        out += "  ";
        continue;
      }
      if (ch === quote) {
        quote = "";
        out += ch;
      } else {
        out += " ";
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    out += ch;
  }
  return out;
}

export function unwrapSubshellCommands(rawCmd) {
  return String(rawCmd || "").replace(SUBSHELL_WRAPPER_RE, (_, __, dq, sq) => ` ${dq ?? sq ?? ""} `);
}

function hasUnsafeOutputRedirect(unquotedCmd) {
  // Allow `2>&1`, `>&2`, `2>$null`, `2>/dev/null`; reject any other unquoted `>`
  const masked = unquotedCmd
    .replace(/(?:^|[\s;])2>&1(?=$|[\s;|&)])/g, " ")
    .replace(/(?:^|[\s;])>&2(?=$|[\s;|&)])/g, " ")
    .replace(/(?:^|[\s;])2>\s*(?:\$null|\/dev\/null|nul)(?=$|[\s;|&)])/gi, " ");
  return />/.test(masked);
}

export function splitTopLevelByDelims(raw, { splitPipe = false, splitNewline = false } = {}) {
  const s = String(raw || "");
  const items = [];
  let start = 0;
  let quote = "";
  let braceDepth = 0;
  let parenDepth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if ((ch === "\\" || ch === "`") && quote === '"' && i + 1 < s.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
      continue;
    }
    if (ch === "}") {
      braceDepth -= 1;
      if (braceDepth < 0) return { ok: false, items: null };
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      continue;
    }
    if (ch === ")") {
      parenDepth -= 1;
      if (parenDepth < 0) return { ok: false, items: null };
      continue;
    }
    if (braceDepth > 0 || parenDepth > 0) continue;

    if (splitPipe) {
      if (ch === "|") {
        if (s[i + 1] === "|") return { ok: false, items: null };
        items.push({ text: s.slice(start, i), start, end: i, sepAfter: "|" });
        start = i + 1;
      }
      continue;
    }

    if (ch === ";") {
      items.push({ text: s.slice(start, i), start, end: i, sepAfter: ";" });
      start = i + 1;
      continue;
    }
    if (splitNewline && (ch === "\n" || ch === "\r")) {
      const end = i;
      if (ch === "\r" && s[i + 1] === "\n") i += 1;
      items.push({ text: s.slice(start, end), start, end, sepAfter: "\n" });
      start = i + 1;
      continue;
    }
    if (ch === "&" && s[i + 1] === "&") {
      items.push({ text: s.slice(start, i), start, end: i, sepAfter: "&&" });
      i += 1;
      start = i + 1;
      continue;
    }
  }
  if (quote || braceDepth !== 0 || parenDepth !== 0) {
    return { ok: false, items: null };
  }
  items.push({ text: s.slice(start), start, end: s.length, sepAfter: "" });
  return { ok: true, items };
}

function isSafeWhereObjectStage(stageRaw) {
  const unquoted = stripQuotedShellArgs(stageRaw);
  if (READ_ONLY_MUTATING_HINT_RE.test(unquoted)) return false;
  if (hasUnsafeOutputRedirect(unquoted)) return false;
  if (/[;`|]|\$\(/.test(unquoted)) return false;
  // Reject bare assignment `=` (PowerShell comparisons use -eq/-ne/-gt/-lt/-match/-like)
  if (/(?<![=!<>])=(?!=)/.test(unquoted)) return false;
  if (/\b(?:Invoke-|Start-|Stop-|Set-|Remove-|Add-|New-|Clear-|Write-)\w+/i.test(unquoted)) return false;
  return true;
}

export function isReadOnlyInspectCommand(cmdStr) {
  if (typeof cmdStr !== "string" || !cmdStr.trim()) return false;
  const unquoted = stripQuotedShellArgs(cmdStr);
  if (/[`]|\$\(|\|\|/.test(unquoted)) return false;
  // PowerShell grouping `(...)` can execute arbitrary subcommands (e.g. `echo (npm test)`) while returning exit 0
  if (/[()]/.test(unquoted) && (VERIFY_UNQUOTED_TOKEN_RE.test(unquoted) || VERIFY_SCRIPT_EXEC_RE.test(unquoted))) {
    return false;
  }
  if (hasUnsafeOutputRedirect(unquoted)) return false;
  if (READ_ONLY_MUTATING_HINT_RE.test(unquoted)) return false;
  // Reject standalone background `&` (keep `&&`, `2>&1`, `>&2`)
  for (let i = 0; i < unquoted.length; i++) {
    if (unquoted[i] !== "&") continue;
    if (unquoted[i + 1] === "&") {
      i += 1;
      continue;
    }
    if (unquoted[i - 1] === ">" || unquoted[i + 1] === ">") continue;
    return false;
  }

  const stmtsRes = splitTopLevelByDelims(cmdStr.trim(), { splitNewline: true });
  if (!stmtsRes.ok || !stmtsRes.items) return false;
  let hasReadOnlyStmt = false;
  for (const item of stmtsRes.items) {
    const stmt = item.text.trim();
    if (!stmt) {
      if (item.sepAfter === "\n" || item.sepAfter === "") continue;
      return false;
    }
    if (CD_SEGMENT_RE.test(stmt) || POP_DIR_SEGMENT_RE.test(stmt)) continue;
    const pipeRes = splitTopLevelByDelims(stmt, { splitPipe: true });
    if (!pipeRes.ok || !pipeRes.items || pipeRes.items.length === 0) return false;
    const head = pipeRes.items[0].text
      .trim()
      .replace(/\s+(?:2>&1|2>\s*(?:\$null|\/dev\/null|nul))\s*$/i, "")
      .trim();
    if (!head || !READ_ONLY_INSPECT_HEAD_RE.test(head)) return false;
    for (let j = 1; j < pipeRes.items.length; j++) {
      const stage = pipeRes.items[j].text
        .trim()
        .replace(/\s+(?:2>&1|2>\s*(?:\$null|\/dev\/null|nul))\s*$/i, "")
        .trim();
      if (!stage) return false;
      if (READ_ONLY_PIPE_STAGE_SIMPLE_RE.test(stage)) continue;
      if (READ_ONLY_WHERE_STAGE_RE.test(stage) && isSafeWhereObjectStage(stage)) continue;
      if (READ_ONLY_FOREACH_PROP_RE.test(stage)) continue;
      return false;
    }
    hasReadOnlyStmt = true;
  }
  return hasReadOnlyStmt;
}

export function hasTrailingBenignSearchPipe(cmdStr) {
  if (typeof cmdStr !== "string" || !cmdStr.trim()) return false;
  const stmtsRes = splitTopLevelByDelims(cmdStr.trim(), { splitNewline: true });
  if (!stmtsRes.ok || !stmtsRes.items) return false;
  const nonEmpty = stmtsRes.items.map((it) => it.text.trim()).filter(Boolean);
  if (nonEmpty.length === 0) return false;
  const lastStmt = nonEmpty[nonEmpty.length - 1];
  const lastUnquoted = stripQuotedShellArgs(lastStmt);
  if (/\|\|/.test(lastUnquoted)) return false;
  const pipeRes = splitTopLevelByDelims(lastStmt, { splitPipe: true });
  if (!pipeRes.ok || !pipeRes.items || pipeRes.items.length < 2) return false;
  const tailStage = pipeRes.items[pipeRes.items.length - 1].text
    .trim()
    .replace(/\s+(?:2>&1|2>\s*(?:\$null|\/dev\/null|nul))\s*$/i, "")
    .trim();
  return TRAILING_SEARCH_FILTER_RE.test(tailStage);
}

export function hasVerifyCommand(rawCmd) {
  if (typeof rawCmd !== "string" || !rawCmd.trim()) return false;
  if (isReadOnlyInspectCommand(rawCmd)) return false;
  const unwrapped = unwrapSubshellCommands(rawCmd);
  if (VERIFY_SCRIPT_EXEC_RE.test(unwrapped)) return true;
  const unquoted = stripQuotedShellArgs(unwrapped);
  return VERIFY_UNQUOTED_TOKEN_RE.test(unquoted);
}

export function peelLeadingCdSegments(rawCmd, initialDir = "") {
  if (typeof rawCmd !== "string" || !rawCmd.trim()) {
    return { dir: initialDir, rest: "", peeled: 0, unsafe: false };
  }
  let curDir = initialDir;
  let rest = rawCmd.trim();
  let peeled = 0;
  const singleLeadingRe =
    /^((?:cd\s+(?:\/d\s+)?|pushd\s+|(?:Set-Location|Push-Location)\s+(?:-(?:Literal)?Path\s+)?)(?:"[^"]+"|'[^']+'|[^\s;&|]+))\s*(?:&&|;)\s*/i;
  while (peeled < 8) {
    const m = singleLeadingRe.exec(rest);
    if (!m) break;
    const cdTarget = parseCdTarget(m[1]);
    if (cdTarget === undefined) {
      return { dir: initialDir, rest: rawCmd.trim(), peeled: 0, unsafe: true };
    }
    if (cdTarget === null) break;
    if (path.isAbsolute(cdTarget)) {
      curDir = path.resolve(cdTarget);
    } else if (curDir && path.isAbsolute(curDir)) {
      curDir = path.resolve(curDir, cdTarget);
    } else {
      curDir = curDir ? path.join(curDir, cdTarget) : cdTarget;
    }
    rest = rest.slice(m[0].length).trim();
    peeled += 1;
  }
  return { dir: curDir, rest, peeled, unsafe: false };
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

function parsePsIfBlock(seg) {
  const s = String(seg || "").trim();
  if (!/^if\s*\(/i.test(s)) return null;
  let i = s.indexOf("(");
  let depth = 0;
  let quote = "";
  let condEnd = -1;
  for (; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if ((ch === "\\" || ch === "`") && quote === '"' && i + 1 < s.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        condEnd = i;
        break;
      }
    }
  }
  if (condEnd < 0) return null;
  const cond = s.slice(s.indexOf("(") + 1, condEnd).trim();
  let braceStart = condEnd + 1;
  while (braceStart < s.length && /\s/.test(s[braceStart])) braceStart++;
  if (s[braceStart] !== "{") return null;
  let bDepth = 0;
  let braceEnd = -1;
  quote = "";
  for (let j = braceStart; j < s.length; j++) {
    const ch = s[j];
    if (quote) {
      if ((ch === "\\" || ch === "`") && quote === '"' && j + 1 < s.length) {
        j += 1;
        continue;
      }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "{") bDepth += 1;
    else if (ch === "}") {
      bDepth -= 1;
      if (bDepth === 0) {
        braceEnd = j;
        break;
      }
    }
  }
  if (braceEnd < 0) return null;
  // Reject any trailing tokens (`else`, `elseif`, extra commands) after the closing brace
  if (s.slice(braceEnd + 1).trim()) return null;
  return { cond, body: s.slice(braceStart + 1, braceEnd).trim() };
}

function findMatchingDelim(str, openIdx, openCh, closeCh) {
  let depth = 0;
  let quote = "";
  for (let i = openIdx; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if ((ch === "\\" || ch === "`") && quote === '"' && i + 1 < str.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function isSafePsFailFastBody(body) {
  const split = splitTopLevelByDelims(String(body || "").trim(), { splitNewline: true });
  if (!split.ok || !split.items) return false;
  const stmts = [];
  for (const it of split.items) {
    if (it.sepAfter === "&&") return false;
    const text = it.text.trim();
    if (!text) continue;
    stmts.push(text);
  }
  if (stmts.length === 0) return false;
  const last = stmts[stmts.length - 1];
  const saveMatch = PS_SAVE_EXIT_RE.exec(stmts[0]);
  if (saveMatch && saveMatch[1].toLowerCase() !== "lastexitcode") {
    if (stmts.length < 2) return false;
    const exitVar = PS_EXIT_VAR_RE.exec(last);
    if (!exitVar || exitVar[1].toLowerCase() !== saveMatch[1].toLowerCase()) return false;
    for (let i = 1; i < stmts.length - 1; i++) {
      if (!POP_DIR_SEGMENT_RE.test(stmts[i])) return false;
    }
    return true;
  }
  if (!PS_EXIT_LAST_RE.test(last) && !PS_EXIT_NONZERO_RE.test(last)) return false;
  for (let i = 0; i < stmts.length - 1; i++) {
    if (!POP_DIR_SEGMENT_RE.test(stmts[i])) return false;
  }
  return true;
}

function isPurePsPrintStmt(seg) {
  const s = String(seg || "").trim();
  if (!s || !PS_PRINT_CMD_HEAD_RE.test(s)) return false;
  const unquoted = stripQuotedShellArgs(s);
  if (!PS_PRINT_CMD_HEAD_RE.test(unquoted.trim())) return false;
  // Reject any redirection, pipeline, logical operator, subexpression/grouping, or chained statement
  if (/[<>|&;`(){}]|\$\(/.test(unquoted)) return false;
  return true;
}

function parsePsCapturedFailGuard(seg, capturedRcVars) {
  if (!(capturedRcVars instanceof Set) || capturedRcVars.size === 0) return null;
  const blk = parsePsIfBlock(seg);
  if (!blk || !blk.cond || !blk.body) return null;
  // Condition must be a pure `-or` disjunction of `$var -ne 0` / `0 -ne $var` (no `-and`!)
  const terms = blk.cond.split(/\s+-or\s+/i).map((t) => t.trim()).filter(Boolean);
  if (terms.length === 0) return null;
  const checkedVars = new Set();
  let checksLastExitCode = false;
  for (const term of terms) {
    const clean = term.replace(/^\(\s*([\s\S]+?)\s*\)$/, "$1").trim();
    const m1 = /^\$([A-Za-z_]\w*)\s*-ne\s*0$/i.exec(clean);
    const m2 = /^0\s*-ne\s*\$([A-Za-z_]\w*)$/i.exec(clean);
    const m = m1 || m2;
    if (!m) return null;
    const varName = m[1].toLowerCase();
    if (varName === "lastexitcode") {
      checksLastExitCode = true;
    } else {
      checkedVars.add(varName);
    }
  }
  // Every previously captured exit-code variable MUST be checked in this disjunction
  for (const v of capturedRcVars) {
    if (!checkedVars.has(v)) return null;
  }
  // Reject unknown/uninitialized variables so a guard cannot check an unrelated var
  for (const v of checkedVars) {
    if (!capturedRcVars.has(v)) return null;
  }

  const split = splitTopLevelByDelims(blk.body.trim(), { splitNewline: true });
  if (!split.ok || !split.items) return null;
  const stmts = [];
  for (const it of split.items) {
    if (it.sepAfter === "&&") return null;
    const text = it.text.trim();
    if (!text) continue;
    stmts.push(text);
  }
  if (stmts.length === 0) return null;
  const last = stmts[stmts.length - 1];
  for (let i = 0; i < stmts.length - 1; i++) {
    if (!POP_DIR_SEGMENT_RE.test(stmts[i])) return null;
  }

  // Multi-variable disjunction MUST exit with a non-zero literal (exiting `$rc1` could be 0 when `$rc2` failed!).
  // Single-variable disjunction (with no `$LASTEXITCODE` mix) may exit non-zero literal or that exact variable.
  if (PS_EXIT_NONZERO_RE.test(last)) {
    return { checksLastExitCode, checkedVars };
  }
  if (!checksLastExitCode && checkedVars.size === 1) {
    const exitVar = PS_EXIT_VAR_RE.exec(last);
    if (exitVar && checkedVars.has(exitVar[1].toLowerCase())) {
      return { checksLastExitCode: false, checkedVars };
    }
  }
  return null;
}

function matchPsExitPreservingTail(items, startIdx) {
  if (!Array.isArray(items) || startIdx < 0 || startIdx >= items.length) return false;
  const rem = items.slice(startIdx);
  for (let i = 0; i < rem.length - 1; i++) {
    if (rem[i].sepAfter !== ";") return false;
  }
  if (rem[rem.length - 1].sepAfter !== "") return false;
  const lastText = rem[rem.length - 1].text;
  const saveMatch = PS_SAVE_EXIT_RE.exec(rem[0].text);
  if (saveMatch && saveMatch[1].toLowerCase() !== "lastexitcode") {
    if (rem.length < 2) return false;
    const exitVar = PS_EXIT_VAR_RE.exec(lastText);
    if (!exitVar || exitVar[1].toLowerCase() !== saveMatch[1].toLowerCase()) return false;
    for (let i = 1; i < rem.length - 1; i++) {
      if (!POP_DIR_SEGMENT_RE.test(rem[i].text) && !isPurePsPrintStmt(rem[i].text)) return false;
    }
    return true;
  }
  if (!PS_EXIT_LAST_RE.test(lastText)) return false;
  for (let i = 0; i < rem.length - 1; i++) {
    if (!POP_DIR_SEGMENT_RE.test(rem[i].text)) return false;
  }
  return true;
}

function parsePsTryFinallyBlock(seg) {
  const s = String(seg || "").trim();
  if (!/^try\s*\{/i.test(s)) return null;
  const tryOpen = s.indexOf("{");
  if (tryOpen < 0) return null;
  const tryClose = findMatchingDelim(s, tryOpen, "{", "}");
  if (tryClose < 0) return null;
  const afterTry = s.slice(tryClose + 1);
  const finMatch = /^\s*finally\s*\{/i.exec(afterTry);
  if (!finMatch) return null;
  const finOpen = tryClose + 1 + finMatch[0].length - 1;
  const finClose = findMatchingDelim(s, finOpen, "{", "}");
  if (finClose < 0) return null;
  if (s.slice(finClose + 1).trim()) return null;
  const tryBody = s.slice(tryOpen + 1, tryClose).trim();
  const finallyBody = s.slice(finOpen + 1, finClose).trim();
  if (!tryBody || !finallyBody) return null;
  const finSplit = splitTopLevelByDelims(finallyBody, { splitNewline: true });
  if (!finSplit.ok || !finSplit.items) return null;
  let popCount = 0;
  for (const it of finSplit.items) {
    if (it.sepAfter === "&&") return null;
    const text = it.text.trim();
    if (!text) continue;
    if (!POP_DIR_SEGMENT_RE.test(text)) return null;
    popCount += 1;
  }
  if (popCount === 0) return null;
  return { tryBody, finallyBody, popCount };
}

function matchPsFailFastGuard(seg) {
  const blk = parsePsIfBlock(seg);
  if (!blk) return false;
  return PS_FAIL_COND_RE.test(blk.cond) && isSafePsFailFastBody(blk.body);
}

function matchPsSuccessBlock(seg) {
  const blk = parsePsIfBlock(seg);
  if (!blk || !blk.body) return null;
  if (!PS_OK_COND_RE.test(blk.cond)) return null;
  return blk;
}

const UNSAFE_PRE_VERIFY_CONTROL_RE =
  /\b(?:exit|return|throw|break|continue|try|catch|trap|if|for|foreach|while|switch|Start-Process|Invoke-Expression|iex)\b/i;

function isSafePreVerifySetupStmt(stmt) {
  const s = String(stmt || "").trim();
  if (!s || /\$\(|`/.test(s)) return false;
  const unquoted = stripQuotedShellArgs(s);
  if (
    UNSAFE_PRE_VERIFY_CONTROL_RE.test(unquoted) ||
    /[`;]|\$\(|\|\|/.test(unquoted) ||
    hasUnsafeOutputRedirect(unquoted)
  ) {
    return false;
  }
  if (/^\$env:[A-Za-z_]\w*\s*=\s*(?:'[^']*'|"[^"]*"|\$null)$/i.test(s)) {
    return true;
  }
  if (unquoted.includes("|")) {
    const pipeRes = splitTopLevelByDelims(s, { splitPipe: true });
    if (!pipeRes.ok || !pipeRes.items || pipeRes.items.length < 2 || pipeRes.items.length > 3) return false;
    const stages = pipeRes.items.map((it) => it.text.trim());
    if (
      !/^(?:Get-ChildItem|gci)\s+(?:-(?:Literal)?Path\s+)?(?:"Env:[^"]*"|'Env:[^']*'|Env:(?:[\\/]?[A-Za-z0-9_*?.-]*)?)$/i.test(
        stages[0]
      )
    ) {
      return false;
    }
    if (stages.length === 3 && !(READ_ONLY_WHERE_STAGE_RE.test(stages[1]) && isSafeWhereObjectStage(stages[1]))) {
      return false;
    }
    return /^(?:Remove-Item|ri)(?:\s+-(?:Force|Recurse))*$/i.test(stages[stages.length - 1]);
  }
  return /^(?:Remove-Item|ri)\s+\S/i.test(s) && !/[&()$]/.test(unquoted);
}

function parseStrictChainWithPsFailFast(
  rawCmd,
  { maxParts = MAX_CHAIN_PARTS, allowSafePreVerifySetup = false, _depth = 0 } = {}
) {
  if (_depth > 4) {
    return {
      ok: false,
      parts: null,
      errorCode: "unsupported_syntax",
      error: "命令嵌套层数过深"
    };
  }
  const s = rawCmd.trim();
  const items = [];
  let cur = "";
  let quote = "";
  let braceDepth = 0;
  let parenDepth = 0;
  let lastSep = "";

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      cur += ch;
      if ((ch === "\\" || ch === "`") && quote === '"' && i + 1 < s.length) {
        i += 1;
        cur += s[i];
        continue;
      }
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
      if (!allowSafePreVerifySetup || s[i + 1] === "|") {
        return {
          ok: false,
          parts: null,
          errorCode: "unsupported_syntax",
          error: "自定义验证命令不支持管道（|）或逻辑或（||）"
        };
      }
      cur += ch;
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
      cur += ch;
      continue;
    }
    if (ch === "}") {
      braceDepth -= 1;
      if (braceDepth < 0) {
        return { ok: false, parts: null, errorCode: "unsupported_syntax", error: "存在未匹配的花括号" };
      }
      cur += ch;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      cur += ch;
      continue;
    }
    if (ch === ")") {
      parenDepth -= 1;
      if (parenDepth < 0) {
        return { ok: false, parts: null, errorCode: "unsupported_syntax", error: "存在未匹配的括号" };
      }
      cur += ch;
      continue;
    }
    if (ch === "&") {
      if (s[i + 1] === "&") {
        if (braceDepth === 0 && parenDepth === 0) {
          const seg = cur.trim();
          if (!seg) {
            return { ok: false, parts: null, errorCode: "empty_segment", error: "自定义验证命令包含空的 && 命令段" };
          }
          items.push({ text: seg, sepAfter: "&&" });
          cur = "";
          lastSep = "&&";
          i += 1;
          continue;
        }
        cur += "&&";
        i += 1;
        continue;
      }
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
    if (braceDepth === 0 && parenDepth === 0 && (ch === ";" || ch === "\n" || ch === "\r")) {
      const sep = ch === ";" ? ";" : "\n";
      if (ch === "\r" && s[i + 1] === "\n") i += 1;
      const seg = cur.trim();
      if (!seg) {
        if (sep === "\n") continue;
        return { ok: false, parts: null, errorCode: "empty_segment", error: "自定义验证命令包含空的分号命令段" };
      }
      items.push({ text: seg, sepAfter: ";" });
      cur = "";
      lastSep = sep;
      continue;
    }
    cur += ch;
  }

  if (quote) {
    return { ok: false, parts: null, errorCode: "unclosed_quote", error: "自定义验证命令存在未闭合的引号" };
  }
  if (braceDepth !== 0 || parenDepth !== 0) {
    return { ok: false, parts: null, errorCode: "unsupported_syntax", error: "存在未闭合的括号或花括号" };
  }
  const tail = cur.trim();
  if (!tail) {
    if (lastSep && lastSep !== "\n") {
      return { ok: false, parts: null, errorCode: "empty_segment", error: `自定义验证命令末尾存在悬空的 ${lastSep}` };
    }
    if (items.length > 0 && lastSep === "\n") {
      items[items.length - 1].sepAfter = "";
    }
  } else {
    items.push({ text: tail, sepAfter: "" });
  }

  const parts = [];
  let hasExecCommand = false;
  let lastWasFailFastGuard = false;
  let pendingUncapturedExec = false;
  let endedWithExit = false;
  const capturedRcVars = new Set();
  const pushPart = (p) => {
    parts.push(p);
    return parts.length <= maxParts;
  };
  const tooManySegmentsErr = () => ({
    ok: false,
    parts: null,
    errorCode: "too_many_segments",
    error: `自定义验证命令分段过多（最多支持 ${MAX_CUSTOM_SEGMENTS} 个执行段）`
  });

  for (let i = 0; i < items.length; i++) {
    const { text: seg, sepAfter } = items[i];
    const nextSeg = i + 1 < items.length ? items[i + 1].text : "";

    if (allowSafePreVerifySetup && !hasExecCommand && !pendingUncapturedExec && isSafePreVerifySetupStmt(seg)) {
      continue;
    }

    const tryFin = parsePsTryFinallyBlock(seg);
    if (!tryFin && stripQuotedShellArgs(seg).includes("|")) {
      return {
        ok: false,
        parts: null,
        errorCode: "unsupported_syntax",
        error: "自定义验证命令不支持管道（|）或逻辑或（||）"
      };
    }

    if (CD_SEGMENT_RE.test(seg)) {
      if (pendingUncapturedExec) {
        return {
          ok: false,
          parts: null,
          errorCode: "unsupported_syntax",
          error: "前序命令缺少失败短路守卫或退出码保存，目录切换可能掩盖失败退出码"
        };
      }
      if (!pushPart(seg)) return tooManySegmentsErr();
      continue;
    }

    if (POP_DIR_SEGMENT_RE.test(seg)) {
      if (pendingUncapturedExec) {
        if (capturedRcVars.size === 0 && matchPsExitPreservingTail(items, i)) {
          endedWithExit = true;
          pendingUncapturedExec = false;
          break;
        }
        return {
          ok: false,
          parts: null,
          errorCode: "unsupported_syntax",
          error: "Pop-Location/popd 缺少失败短路守卫或退出码透传，可能掩盖前序失败退出码"
        };
      }
      if (capturedRcVars.size === 0 && matchPsExitPreservingTail(items, i)) {
        endedWithExit = true;
        break;
      }
      // Single captured rc var terminated by `[Pop-Location;]+ exit $rc`
      if (
        capturedRcVars.size === 1 &&
        i + 1 < items.length &&
        items.slice(i, -1).every((it) => it.sepAfter === ";" && (POP_DIR_SEGMENT_RE.test(it.text) || isPurePsPrintStmt(it.text))) &&
        items[items.length - 1].sepAfter === ""
      ) {
        const exitVar = PS_EXIT_VAR_RE.exec(items[items.length - 1].text);
        if (exitVar && capturedRcVars.has(exitVar[1].toLowerCase())) {
          capturedRcVars.clear();
          endedWithExit = true;
          break;
        }
      }
      const hasSubsequentNonPop = items.slice(i + 1).some((it) => !POP_DIR_SEGMENT_RE.test(it.text));
      if (hasSubsequentNonPop && !pushPart(seg)) {
        return tooManySegmentsErr();
      }
      continue;
    }

    const saveMatch = PS_SAVE_EXIT_RE.exec(seg);
    if (saveMatch && saveMatch[1].toLowerCase() !== "lastexitcode") {
      if (!pendingUncapturedExec || sepAfter === "&&") {
        return {
          ok: false,
          parts: null,
          errorCode: "unsupported_syntax",
          error: "PowerShell 退出码保存变量位置不合法"
        };
      }
      const varKey = saveMatch[1].toLowerCase();
      if (capturedRcVars.has(varKey)) {
        return {
          ok: false,
          parts: null,
          errorCode: "unsupported_syntax",
          error: "PowerShell 退出码保存变量重复覆盖前序退出码"
        };
      }
      if (capturedRcVars.size === 0 && matchPsExitPreservingTail(items, i)) {
        endedWithExit = true;
        pendingUncapturedExec = false;
        break;
      }
      capturedRcVars.add(varKey);
      pendingUncapturedExec = false;
      lastWasFailFastGuard = false;
      continue;
    }

    if (PS_PRINT_CMD_HEAD_RE.test(seg)) {
      if (!isPurePsPrintStmt(seg)) {
        return {
          ok: false,
          parts: null,
          errorCode: "unsupported_syntax",
          error: "打印语句包含子表达式、重定向或管道，可能掩盖前序或内嵌命令退出码"
        };
      }
      const prevSepAfter = i > 0 ? items[i - 1].sepAfter : "";
      if (pendingUncapturedExec) {
        return {
          ok: false,
          parts: null,
          errorCode: "unsupported_syntax",
          error: "命令后存在无守卫的打印语句，可能掩盖失败退出码"
        };
      }
      if (sepAfter === "&&") {
        if (capturedRcVars.size > 0 || (hasExecCommand && !lastWasFailFastGuard)) {
          return {
            ok: false,
            parts: null,
            errorCode: "unsupported_syntax",
            error: "命令后存在无守卫的打印语句，可能掩盖失败退出码"
          };
        }
        if (hasExecCommand) lastWasFailFastGuard = true;
        continue;
      }
      if (prevSepAfter === "&&" && sepAfter === ";") {
        return {
          ok: false,
          parts: null,
          errorCode: "unsupported_syntax",
          error: "命令后存在无守卫的打印语句，可能掩盖失败退出码"
        };
      }
      if (hasExecCommand && capturedRcVars.size === 0 && !lastWasFailFastGuard) {
        return {
          ok: false,
          parts: null,
          errorCode: "unsupported_syntax",
          error: "命令后存在无守卫的打印语句，可能掩盖失败退出码"
        };
      }
      // Pure banner/status output before first exec, after fail-fast guard, inside strict && chain, or between rc-captured checks
      continue;
    }

    if (matchPsFailFastGuard(seg)) {
      if (!hasExecCommand || sepAfter === "&&") {
        return {
          ok: false,
          parts: null,
          errorCode: "unsupported_syntax",
          error: "PowerShell 短路守卫位置不合法"
        };
      }
      lastWasFailFastGuard = true;
      pendingUncapturedExec = false;
      continue;
    }

    const capturedGuard = parsePsCapturedFailGuard(seg, capturedRcVars);
    if (capturedGuard) {
      if (sepAfter === "&&" || (pendingUncapturedExec && !capturedGuard.checksLastExitCode)) {
        return {
          ok: false,
          parts: null,
          errorCode: "unsupported_syntax",
          error: "PowerShell 退出码聚合守卫漏检未捕获命令的退出码"
        };
      }
      capturedRcVars.clear();
      pendingUncapturedExec = false;
      lastWasFailFastGuard = true;
      if (sepAfter === "") {
        endedWithExit = true;
      }
      continue;
    }

    const okBlk = matchPsSuccessBlock(seg);
    if (okBlk) {
      if (!hasExecCommand || sepAfter === "&&" || capturedRcVars.size > 0) {
        return {
          ok: false,
          parts: null,
          errorCode: "unsupported_syntax",
          error: "PowerShell 条件链位置不合法"
        };
      }
      const okFollowedByExitTail = sepAfter === ";" && matchPsExitPreservingTail(items, i + 1);
      // After `if ($LASTEXITCODE -eq 0) { ... };`, any following segment MUST also be guarded
      // (or an exit-preserving tail), otherwise a failing earlier command would let the unguarded
      // trailing command mask exit code to 0.
      if (sepAfter === ";" && !okFollowedByExitTail) {
        if (!nextSeg || (!matchPsFailFastGuard(nextSeg) && !matchPsSuccessBlock(nextSeg))) {
          return {
            ok: false,
            parts: null,
            errorCode: "unsupported_syntax",
            error: "PowerShell 条件链后存在无守卫的尾随语句，可能掩盖前序失败退出码"
          };
        }
      }
      const cleanedBody = okBlk.body.replace(/;\s*$/, "").trim();
      const inner = parseStrictChainWithPsFailFast(cleanedBody, {
        maxParts: maxParts - parts.length,
        _depth: _depth + 1
      });
      if (!inner.ok || !inner.parts || inner.parts.length === 0) {
        return inner.ok
          ? { ok: false, parts: null, errorCode: "empty_segment", error: "PowerShell 条件块为空" }
          : inner;
      }
      for (const p of inner.parts) {
        if (!pushPart(p)) return tooManySegmentsErr();
      }
      lastWasFailFastGuard = false;
      pendingUncapturedExec = !okFollowedByExitTail;
      if (okFollowedByExitTail) {
        endedWithExit = true;
        break;
      }
      continue;
    }

    if (tryFin) {
      if (sepAfter === "&&" || capturedRcVars.size > 0) {
        return {
          ok: false,
          parts: null,
          errorCode: "unsupported_syntax",
          error: "PowerShell try/finally 块不支持与 && 或聚合退出码混用"
        };
      }
      const hasExitTail = sepAfter === ";" && matchPsExitPreservingTail(items, i + 1);
      const inner = parseStrictChainWithPsFailFast(tryFin.tryBody.replace(/;\s*$/, "").trim(), {
        maxParts: maxParts - parts.length,
        allowSafePreVerifySetup: allowSafePreVerifySetup && !hasExecCommand,
        _depth: _depth + 1
      });
      if (!inner.ok || !inner.parts || inner.parts.length === 0 || !inner.hasExecCommand) {
        return inner.ok
          ? { ok: false, parts: null, errorCode: "empty_segment", error: "PowerShell try 块缺少可执行命令" }
          : inner;
      }
      if (!hasExitTail && !inner.endedWithExit && !inner.endedWithFailFastGuard) {
        return {
          ok: false,
          parts: null,
          errorCode: "unsupported_syntax",
          error: "PowerShell try/finally 块缺少退出码透传或失败短路守卫，finally 清理会掩盖失败退出码"
        };
      }
      for (const p of inner.parts) {
        if (!pushPart(p)) return tooManySegmentsErr();
      }
      hasExecCommand = true;
      if (hasExitTail) {
        endedWithExit = true;
        lastWasFailFastGuard = false;
        pendingUncapturedExec = false;
        break;
      }
      if (sepAfter === ";") {
        if (inner.endedWithExit || !inner.endedWithFailFastGuard) {
          return {
            ok: false,
            parts: null,
            errorCode: "unsupported_syntax",
            error: "PowerShell try/finally 块后存在无守卫的尾随语句"
          };
        }
        const hasSubsequentNonPop = items.slice(i + 1).some((it) => !POP_DIR_SEGMENT_RE.test(it.text));
        if (hasSubsequentNonPop) {
          for (let k = 0; k < tryFin.popCount; k++) {
            if (!pushPart("Pop-Location")) return tooManySegmentsErr();
          }
        }
        lastWasFailFastGuard = true;
        pendingUncapturedExec = false;
        continue;
      }
      endedWithExit = Boolean(inner.endedWithExit);
      lastWasFailFastGuard = Boolean(inner.endedWithFailFastGuard);
      pendingUncapturedExec = !endedWithExit && !lastWasFailFastGuard;
      continue;
    }

    if (PS_CONTROL_FLOW_START_RE.test(seg)) {
      return {
        ok: false,
        parts: null,
        errorCode: "unsupported_syntax",
        error: "自定义验证命令不支持非严格短路控制流语句"
      };
    }

    if (!pushPart(seg)) return tooManySegmentsErr();
    hasExecCommand = true;
    lastWasFailFastGuard = sepAfter === "&&";
    pendingUncapturedExec = sepAfter !== "&&";

    if (sepAfter === ";") {
      if (capturedRcVars.size === 0 && matchPsExitPreservingTail(items, i + 1)) {
        endedWithExit = true;
        pendingUncapturedExec = false;
        break;
      }
      const nextIsSave = Boolean(nextSeg && PS_SAVE_EXIT_RE.test(nextSeg) && !/^\$lastexitcode\s*=/i.test(nextSeg));
      const nextIsAggregateGuardWithLast = Boolean(
        nextSeg && capturedRcVars.size > 0 && parsePsCapturedFailGuard(nextSeg, capturedRcVars)?.checksLastExitCode
      );
      if (
        !nextSeg ||
        (!matchPsFailFastGuard(nextSeg) &&
          !matchPsSuccessBlock(nextSeg) &&
          !nextIsSave &&
          !nextIsAggregateGuardWithLast)
      ) {
        return {
          ok: false,
          parts: null,
          errorCode: "unsupported_syntax",
          error: "自定义验证命令仅允许在 cd/pushd/Set-Location/Push-Location 后或严格 PowerShell 失败短路守卫前使用分号（;）"
        };
      }
    }
  }

  if (capturedRcVars.size > 0) {
    return {
      ok: false,
      parts: null,
      errorCode: "unsupported_syntax",
      error: "PowerShell 捕获的退出码变量未在末尾校验并透传非零退出码"
    };
  }

  if (_depth === 0) {
    return { ok: true, parts, errorCode: "", error: "" };
  }
  return {
    ok: true,
    parts,
    errorCode: "",
    error: "",
    hasExecCommand,
    endedWithExit,
    endedWithFailFastGuard: lastWasFailFastGuard
  };
}

/**
 * Safely split a shell command string on `&&` (and `;` ONLY immediately after a
 * `cd`/`pushd`/`Set-Location` segment, or strict PowerShell 5.1 fail-fast guards when
 * `allowPowerShellFailFast` is true), while rejecting unquoted operators that
 * can mask a test failure (`||`, `|`, unguarded `;`, standalone `&`, backticks, `$(`),
 * empty chain segments, and unclosed quotes.
 */
export function parseStrictAndChain(
  rawCmd,
  { maxParts = MAX_CHAIN_PARTS, allowPowerShellFailFast = false, allowSafePreVerifySetup = false } = {}
) {
  if (typeof rawCmd !== "string" || !rawCmd.trim()) {
    return { ok: true, parts: [], errorCode: "", error: "" };
  }
  if (allowPowerShellFailFast) {
    return parseStrictChainWithPsFailFast(rawCmd, { maxParts, allowSafePreVerifySetup });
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

export function splitStrictAndChain(rawCmd, options = {}) {
  const res = parseStrictAndChain(rawCmd, options);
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

export function splitChainedCommands(rawCmd, options = {}) {
  const parts = splitStrictAndChain(rawCmd, options);
  if (!parts) return [];
  const out = [];
  for (const part of parts) {
    if (POP_DIR_SEGMENT_RE.test(part.trim())) continue;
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
