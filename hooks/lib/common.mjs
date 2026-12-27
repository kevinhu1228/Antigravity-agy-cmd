import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
export { getUpdateMarkerStatus, hasActiveUpdateMarker, UPDATE_MARKER_NAME } from "./fs-atomic.mjs";

const LEADING_COMPACT_SLASH_RE = /^\s*\/compact(?=$|\s)/i;
const COMPACT_USAGE_QUERY_TAIL_RE =
  /^(?:(?:命令|指令)\s*)?(?:有什么(?:用|作用|区别|效果|影响)|是什么(?:意思|作用|功能)?|什么意思|怎么用|如何用|干什么(?:的|用)?|用来干(?:嘛|什么)|介绍|解释|说明|用法|文档|和\s*\/?\w+|与\s*\/?\w+|vs\.?\s*\/?\w+|\b(?:what\s+(?:is|does)|how\s+(?:does|to)|explain|meaning|usage|help)\b)/i;
const COMPACT_QUESTION_WORD_RE =
  /(?:吗|呢|什么|怎么|如何|为何|为什么|是否|能否|可不可以|\b(?:what|why|how|does|can|is|are|should)\b)/i;

const SUBAGENT_ROLE_RE =
  /(?:^|[-_\s/])(?:sub[-_]?agent|worker|research(?:er)?|verifier|review(?:er)?|explor(?:er|e)|audit(?:or)?|investigat(?:or)?|monitor|narrator|swarm[-_]?(?:worker|member))(?:$|[-_\s/])/i;

const SLASH_CMD_RE =
  /(?:^|[\s，。！？、,;!?(\[（`'"「『])\/(boost|goal|plan|teamwork|swarm|run-workflow|grill-me|compact|btw|browser|generative_ui)(?=$|[\s，。！？、,;!?)\]）`'"」』:：])/gi;

export const MODEL_ORCHESTRATOR_RE = /(?:^|[^a-z])orchestrator(?=$|[^a-z])/i;

const MODEL_TIER_LITE_RE =
  /\bflash[-_\s]*lite\b|\bhelix\b|\bhaiku\b|\b(?:gpt|o\d)[^\s]*mini\b|\bmini\b/i;
const MODEL_TIER_MID_FLASH_RE =
  /\b(?:hydrogen|helium)\b|\bgemini[-_\s]*flash[-_\s]*worker\b|\b(?:gemini[-_\s]*(?:2\.5|3(?:\.\d+)?)[-_/\s]*)?flash\b/i;
const MODEL_TIER_PREMIUM_RE =
  /\b(?:carbon|argon|neon)\b|\b(?:gemini[-_\s]*(?:2\.5|3(?:\.\d+)?|4(?:\.\d+)?)[-_/\s]*pro|gemini[-_\s]*pro)\b|\b(?:opus|fable|sonnet)\b|\bgpt[-_\s]*(?:5(?:\.\d+)?|4\.1|4o(?!-mini))\b|\bo[134](?:\b|-pro|-high)/i;

export function extractModelEffort(modelName) {
  const raw = nonEmptyString(modelName);
  if (!raw) return "unknown";
  if (/\(\s*(?:extra|max)\s*\)/i.test(raw)) return "xhigh";
  if (/(?:^|[^a-z])minimal(?=$|[^a-z])/i.test(raw)) return "minimal";
  if (/(?:^|[^a-z])(?:x[-_\s]?high|extra[-_\s]?high)(?=$|[^a-z])/i.test(raw)) return "xhigh";
  if (/(?:^|[^a-z])high(?=$|[^a-z])/i.test(raw)) return "high";
  if (/(?:^|[^a-z])(?:medium|med)(?=$|[^a-z])/i.test(raw)) return "medium";
  if (/(?:^|[^a-z])low(?=$|[^a-z])/i.test(raw)) return "low";
  return "unknown";
}

const LOW_FAMILIES = new Map([
  ["neon", "Neon"], ["carbon", "Carbon"], ["helium", "Helium"], ["hydrogen", "Hydrogen"]
]);

export function extractModelIdentity(modelName) {
  const raw = nonEmptyString(modelName).toLowerCase().replace(/_/g, "-");
  if (!raw) return "";
  if (MODEL_ORCHESTRATOR_RE.test(raw)) return "orchestrator";
  const gemini = raw.match(/^(?:gemini(?:[-\s]+4(?:\.\d+)?)?[-\s]+)?(neon|carbon|helium|hydrogen|argon)\b/);
  if (gemini) return gemini[1];
  // Keep version and variant tokens for other families, including unknown future models.
  return raw.replace(/(?:^|[-\s(]+)(?:x[-\s]?high|extra[-\s]?high|high|medium|med|low|minimal)\)?$|\s*\(\s*(?:max|extra)\s*\)$/i, "")
    .replace(/[\s./-]+/g, "-");
}

export function isSameModelIdentity(a, b) {
  const identity = extractModelIdentity(a);
  return Boolean(identity && identity === extractModelIdentity(b));
}

export function resolveSameLowTarget(activeModel, settingsModel = "") {
  const raw = nonEmptyString(activeModel) || nonEmptyString(settingsModel);
  const family = extractModelIdentity(raw);
  const label = LOW_FAMILIES.get(family);
  if (label) return { supported: true, family, displayHint: "Gemini " + label + " (Low)" };
  const known = classifyModelTier(raw).tier !== "unknown" ||
    /^(?:claude|gpt|o[1-4]|gemini[-_\s]+(?:2\.5|3(?:\.\d+)?))\b/i.test(raw.replace(/_/g, "-"));
  return { supported: known ? false : null, family: known ? family : "", displayHint: "" };
}

export function classifyModelTier(modelName) {
  const raw = nonEmptyString(modelName);
  if (!raw) return { tier: "unknown", rank: 0, effort: "unknown" };
  const effort = extractModelEffort(raw);
  if (MODEL_ORCHESTRATOR_RE.test(raw)) return { tier: "orchestrator", rank: 0, effort };
  if (MODEL_TIER_LITE_RE.test(raw)) return { tier: "lite", rank: 1, effort };
  if (MODEL_TIER_MID_FLASH_RE.test(raw)) return { tier: "mid_flash", rank: 2, effort };
  if (MODEL_TIER_PREMIUM_RE.test(raw)) return { tier: "premium", rank: 3, effort };
  return { tier: "unknown", rank: 0, effort };
}

export function isDowngradedLightModel(rawModel, { activeModel = "", settingsModel = "" } = {}) {
  const model = normalizeSubagentRole(rawModel);
  if (!model || model === "inherit" || model === "pro") return false;
  if (model === "flash" || model === "flash_lite") return true;
  const targetTier = classifyModelTier(model);
  const mainRaw = nonEmptyString(activeModel) || nonEmptyString(settingsModel);
  const mainTier = classifyModelTier(mainRaw);
  const mainEffort =
    mainTier.effort !== "unknown"
      ? mainTier.effort
      : !nonEmptyString(activeModel) || isSameModelIdentity(activeModel, settingsModel)
        ? classifyModelTier(settingsModel).effort
        : "unknown";
  if (targetTier.effort === "low" || targetTier.effort === "minimal") {
    if (mainRaw && isSameModelIdentity(model, mainRaw) && mainEffort === targetTier.effort) {
      return false;
    }
    return true;
  }
  if (targetTier.rank > 0) {
    if (mainTier.rank > 0 && targetTier.rank < mainTier.rank) return true;
    if (mainTier.rank === 0 && targetTier.tier === "lite") return true;
  }
  return false;
}

export function decodeQuotedScalar(value) {
  let text = nonEmptyString(value);
  if (text.startsWith('"')) {
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed === "string") text = parsed.trim();
    } catch {}
  }
  return text;
}

export function nonEmptyString(val) {
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : "";
}

export function unwrapUserRequestText(raw) {
  const s = nonEmptyString(raw);
  if (!s) return "";
  const m = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (m) {
    return nonEmptyString(m[1]);
  }
  return s;
}

export function readStdin(timeoutMs = 1000) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve("");
      return;
    }
    let data = "";
    let settled = false;
    const onData = (chunk) => {
      data += chunk;
    };
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.off("end", done);
      process.stdin.off("error", done);
      try {
        process.stdin.pause();
        process.stdin.unref?.();
      } catch {}
      resolve(data);
    };
    const timer = setTimeout(done, timeoutMs);
    timer.unref?.();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", onData);
    process.stdin.on("end", done);
    process.stdin.on("error", done);
  });
}

export function parseHookPayload(raw) {
  if (!raw) return null;
  if (typeof raw === "object") {
    return Array.isArray(raw) ? null : raw;
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function parseMaybeJson(val) {
  if (!val) return null;
  if (typeof val === "object") return val;
  if (typeof val === "string") {
    try {
      const parsed = JSON.parse(val);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

// Desktop transcripts may encode each tool argument as a JSON literal. Decode
// exactly one string layer for the role only, leaving prompts and other fields intact.
export function normalizeSubagentRole(value) {
  let role = nonEmptyString(value);
  if (role.startsWith('"')) {
    try {
      role = nonEmptyString(JSON.parse(role));
    } catch {
      return "";
    }
  }
  return role.includes('"') ? "" : role.toLowerCase();
}

export const EDIT_TOOL_NAMES = new Set([
  "edit_file",
  "write_file",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file",
  "apply_edits"
]);

// Note: ctx_execute is intentionally excluded (it is a read/analysis sandbox, not a build/test runner)
export const CMD_TOOL_NAMES = new Set(["run_command", "run_checks"]);

export const SUBAGENT_GUARD_TOOLS = new Set([
  "invoke_subagent",
  "define_subagent",
  "send_message",
  "swarm",
  "run_workflow",
  "post_message",
  "post_board"
]);

export function normalizeBareTool(rawName, args = {}) {
  const name = nonEmptyString(rawName);
  if (name === "call_mcp_tool") {
    args = parseMaybeJson(args) || {};
    const mcpTool = nonEmptyString(args.ToolName ?? args.toolName);
    const mcpArgs = parseMaybeJson(args.Arguments ?? args.arguments) || {};
    return { bareTool: mcpTool || "call_mcp_tool", effectiveArgs: mcpArgs };
  }
  if (SUBAGENT_GUARD_TOOLS.has(name)) {
    return { bareTool: name, effectiveArgs: parseMaybeJson(args) || {} };
  }
  const suffixMatch = name.match(/(?:^|[_:])(apply_edits|run_checks)$/);
  if (suffixMatch) {
    const parsedDirect = typeof args === "string" ? parseMaybeJson(args) : args;
    return { bareTool: suffixMatch[1], effectiveArgs: parsedDirect && typeof parsedDirect === "object" ? parsedDirect : {} };
  }
  return { bareTool: name, effectiveArgs: args && typeof args === "object" ? args : {} };
}

/**
 * Fast zero-I/O prefilter used by PostToolUse to short-circuit irrelevant tools
 * (e.g. read-only MCP calls routed through `call_mcp_tool` or `apply_edits` dryRun)
 * before dynamically importing heavy modules or reading transcript/settings/state.
 */
export function isTrackableToolPayload(payload) {
  if (!payload || typeof payload !== "object") return false;
  const toolCall = payload.toolCall && typeof payload.toolCall === "object" ? payload.toolCall : {};
  const { bareTool, effectiveArgs } = normalizeBareTool(toolCall.name, toolCall.args || {});
  if (!bareTool) return false;
  if (EDIT_TOOL_NAMES.has(bareTool)) {
    return !(bareTool === "apply_edits" && effectiveArgs.dryRun === true);
  }
  return CMD_TOOL_NAMES.has(bareTool);
}

export function resolveConversationId(payload = {}, env = process.env) {
  const p = payload && typeof payload === "object" ? payload : {};
  const e = env && typeof env === "object" ? env : {};
  const explicit =
    nonEmptyString(p.conversationId) ||
    nonEmptyString(p.conversation_id) ||
    nonEmptyString(p.sessionId) ||
    nonEmptyString(p.session_id) ||
    nonEmptyString(e.ANTIGRAVITY_CONVERSATION_ID);
  if (explicit) return explicit;

  const pathCandidates = [
    p.transcriptPath,
    p.transcript_path,
    p.metadata?.transcriptPath,
    p.metadata?.transcript_path,
    p.artifactDirectoryPath,
    p.artifact_directory_path,
    p.metadata?.artifactDirectoryPath,
    p.metadata?.artifact_directory_path
  ];
  for (const rawPath of pathCandidates) {
    const cleaned = nonEmptyString(rawPath);
    if (!cleaned) continue;
    let normalized = path.resolve(cleaned);
    if (process.platform === "win32") {
      normalized = normalized.toLowerCase();
    }
    const digest = crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 24);
    return `tx_${digest}`;
  }
  return "";
}

export function sanitizeConversationId(convId) {
  const raw = nonEmptyString(convId);
  if (!raw) return "";
  if (
    raw.length <= 96 &&
    raw !== "." &&
    raw !== ".." &&
    !raw.startsWith(".") &&
    !raw.includes("..") &&
    /^[A-Za-z0-9._-]+$/.test(raw)
  ) {
    return raw;
  }
  const digest = crypto.createHash("sha256").update(raw).digest("hex").slice(0, 24);
  return `h_${digest}`;
}

export function isStrictAbsolutePath(rawPath, platform = process.platform) {
  const value = nonEmptyString(rawPath);
  if (!value) return false;
  if (platform === "win32") {
    return path.win32.isAbsolute(value) && Boolean(path.win32.parse(value).root.slice(1));
  }
  return path.posix.isAbsolute(value);
}

export function resolveConfigDir(env = process.env, { platform = process.platform, homedir = os.homedir } = {}) {
  const e = env && typeof env === "object" ? env : {};
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  for (const candidate of [e.ANTIGRAVITY_CONFIG_DIR, e.GEMINI_CONFIG_DIR]) {
    const trimmed = nonEmptyString(candidate);
    if (isStrictAbsolutePath(trimmed, platform)) {
      return pathMod.resolve(trimmed);
    }
  }
  const antigravityGeminiDir = nonEmptyString(e.ANTIGRAVITY_GEMINI_DIR);
  if (isStrictAbsolutePath(antigravityGeminiDir, platform)) {
    return pathMod.join(pathMod.resolve(antigravityGeminiDir), "config");
  }
  const geminiHome = nonEmptyString(e.GEMINI_HOME);
  if (isStrictAbsolutePath(geminiHome, platform)) {
    const resolved = pathMod.resolve(geminiHome);
    if (pathMod.basename(resolved).toLowerCase() === ".gemini") {
      return pathMod.join(resolved, "config");
    }
    const directConfig = pathMod.join(resolved, "config");
    const nestedConfig = pathMod.join(resolved, ".gemini", "config");
    try {
      if (fs.existsSync(directConfig) && fs.statSync(directConfig).isDirectory() && !fs.existsSync(nestedConfig)) {
        return directConfig;
      }
    } catch {}
    return nestedConfig;
  }
  let sysHome = "";
  try {
    sysHome = nonEmptyString(typeof homedir === "function" ? homedir() : "");
  } catch {}
  const homeCandidates = platform === "win32" ? [e.USERPROFILE, e.HOME, sysHome] : [e.HOME, e.USERPROFILE, sysHome];
  for (const rawHome of homeCandidates) {
    const trimmed = nonEmptyString(rawHome);
    if (isStrictAbsolutePath(trimmed, platform)) {
      return pathMod.join(pathMod.resolve(trimmed), ".gemini", "config");
    }
  }
  return pathMod.join(pathMod.resolve(sysHome || os.tmpdir()), ".gemini", "config");
}

export function resolveStateDir(env = process.env) {
  const e = env && typeof env === "object" ? env : {};
  const custom = nonEmptyString(e.AGY_CMD_STATE_DIR);
  if (custom) return path.resolve(custom);
  const pluginData = nonEmptyString(e.PLUGIN_DATA);
  if (pluginData) {
    const resolved = path.resolve(pluginData);
    if (
      path.basename(path.dirname(resolved)).toLowerCase() === "plugin_data" &&
      path.basename(resolved).toLowerCase() !== "agy-cmd"
    ) {
      return path.join(path.dirname(resolved), "agy-cmd");
    }
    return resolved;
  }
  const antigravityGeminiDir = nonEmptyString(e.ANTIGRAVITY_GEMINI_DIR);
  if (isStrictAbsolutePath(antigravityGeminiDir)) {
    return path.join(path.resolve(antigravityGeminiDir), "antigravity", "plugin_data", "agy-cmd");
  }
  const geminiHome = nonEmptyString(e.GEMINI_HOME);
  if (isStrictAbsolutePath(geminiHome)) {
    const resolved = path.resolve(geminiHome);
    const geminiRoot =
      path.basename(resolved).toLowerCase() === ".gemini" ? resolved : path.join(resolved, ".gemini");
    return path.join(geminiRoot, "antigravity", "plugin_data", "agy-cmd");
  }
  try {
    const home = os.homedir();
    if (home) {
      return path.join(home, ".gemini", "antigravity", "plugin_data", "agy-cmd");
    }
  } catch {}
  return path.join(os.tmpdir(), "agy-cmd-state");
}

const BRAIN_ARTIFACT_MD_RE =
  /(?:^|[\\/])\.gemini[\\/]antigravity(?:-(?:ide|cli))?[\\/]brain[\\/][^\\/]+[\\/][^\\/]+\.md$/i;

function hasArtifactSchemaField(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  const keys = [
    "RequestFeedback",
    "requestFeedback",
    "UserFacing",
    "userFacing",
    "Summary",
    "summary",
    "ArtifactType",
    "artifactType"
  ];
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
    const v = obj[key];
    if (typeof v === "boolean") return true;
    if (typeof v === "string" && v.trim().length > 0) return true;
  }
  return false;
}

export function hasMeaningfulArtifactMeta(val) {
  if (!val) return false;
  if (typeof val === "object") return hasArtifactSchemaField(val);
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed.startsWith("{")) return false;
    try {
      return hasArtifactSchemaField(JSON.parse(trimmed));
    } catch {
      return false;
    }
  }
  return false;
}

export function isBrainArtifactPlanPath(rawPath) {
  const cleaned = String(rawPath || "").trim().replace(/^(['"])([\s\S]+)\1$/, "$2").trim();
  if (!cleaned) return false;
  return BRAIN_ARTIFACT_MD_RE.test(cleaned);
}

const VALID_HOST_SURFACES = new Set(["app", "ide", "cli"]);

const RESUME_NORMAL_SESSION_ZH_RE =
  /(?:恢复(?:普通|正常)(?:会话|模式|护栏)|退出\s*(?:\/?swarm|\/?goal|协作模式|协调器模式)|结束\s*(?:\/?swarm|\/?goal|协作模式|协调器模式)|关闭\s*(?:\/?swarm|\/?goal|协作模式)\s*豁免)/i;
const RESUME_NORMAL_SESSION_EN_RE =
  /\b(?:resume\s+normal\s+(?:session|mode|guardrails?)|(?:exit|end|leave)\s+\/?(?:swarm|goal)(?:\s+(?:session|mode))?)\b/i;
const RESUME_NEGATION_RE =
  /(?:别|不要|不用|不必|勿|请勿|暂不|先不|不(?:想|要))(?:\s*(?:现在|立刻|马上))?\s*$|(?:\b(?:do\s+not|don['’]t|never|avoid|not)\s+(?:want\s+to\s+)?)$/i;
const RESUME_INQUIRY_RE =
  /^(?:请问|什么是|(?:请|帮我)?(?:解释|介绍|说明)|如何|怎么|为什么|(?:what\s+is|how\s+(?:do|can|to)|explain)\b)|(?:是什么意思|什么意思)/i;
const BARE_RESUME_NORMAL_RE =
  /^(?:(?:请|帮我|麻烦|现在|直接|先|立即|马上|please|now)\s*)*(?:恢复(?:普通|正常)(?:会话|模式|护栏)|退出\s*(?:\/?swarm|\/?goal|协作模式|协调器模式)|结束\s*(?:\/?swarm|\/?goal|协作模式|协调器模式)|关闭\s*(?:\/?swarm|\/?goal|协作模式)\s*豁免|resume\s+normal\s+(?:session|mode|guardrails?)|(?:exit|end|leave)\s+\/?(?:swarm|goal)(?:\s+(?:session|mode))?)(?:\s*(?:吧|一下|了))?[。.!！\s]*$/i;

export function isResumeNormalSessionRequest(rawText) {
  const s = nonEmptyString(rawText);
  if (!s) return false;
  const stripped = s.replace(/```[\s\S]*?```/g, " ");
  for (const rawClause of stripped.split(/[。.!！?？;\n,，]+/)) {
    const clause = rawClause.trim();
    if (!clause || RESUME_INQUIRY_RE.test(clause)) continue;
    const match = RESUME_NORMAL_SESSION_ZH_RE.exec(clause) || RESUME_NORMAL_SESSION_EN_RE.exec(clause);
    if (!match) continue;
    const prefix = clause.slice(0, match.index);
    if (RESUME_NEGATION_RE.test(prefix)) continue;
    return true;
  }
  return false;
}

export function isBareResumeNormalSessionRequest(rawText) {
  const s = nonEmptyString(rawText);
  if (!s) return false;
  const stripped = s.replace(/```[\s\S]*?```/g, " ").trim();
  return BARE_RESUME_NORMAL_RE.test(stripped);
}

export function detectHostSurface(payload = {}) {
  const p = parseHookPayload(payload);
  if (!p) return "unknown";
  const explicitCandidates = [
    p.hostSurface,
    p.host_surface,
    p.surface,
    p.metadata?.hostSurface,
    p.metadata?.host_surface,
    p.metadata?.surface
  ];
  for (const raw of explicitCandidates) {
    const norm = nonEmptyString(raw).toLowerCase();
    if (VALID_HOST_SURFACES.has(norm)) return norm;
  }
  const candidates = [
    p.transcriptPath,
    p.transcript_path,
    p.artifactDirectoryPath,
    p.artifact_directory_path
  ];
  for (const raw of candidates) {
    const s = nonEmptyString(raw);
    if (!s) continue;
    const norm = s.replace(/\\/g, "/").toLowerCase();
    if (/\/\.gemini\/antigravity-ide(?:\/|$)/.test(norm)) return "ide";
    if (/\/\.gemini\/antigravity-cli(?:\/|$)/.test(norm)) return "cli";
    if (/\/\.gemini\/antigravity(?:\/|$)/.test(norm)) return "app";
  }
  return "unknown";
}

function normalizeSlashList(val) {
  if (!Array.isArray(val)) return null;
  const out = new Set();
  for (const item of val) {
    const raw = typeof item === "string" ? item : item?.name ?? item?.command;
    const norm = nonEmptyString(raw).replace(/^\/+/, "").toLowerCase();
    if (norm) out.add(norm);
  }
  return out;
}

/**
 * Inspect structured host capability / available slash command fields if provided
 * in the hook payload. Returns "available", "unavailable", or "unknown".
 */
export function resolveHostSlashCapability(payload = {}, commandName = "") {
  const cmd = nonEmptyString(commandName).replace(/^\/+/, "").toLowerCase();
  if (!cmd) return "unknown";
  const p = parseHookPayload(payload);
  if (!p) return "unknown";

  const containers = [p, p.metadata, p.capabilities, p.metadata?.capabilities].filter(
    (c) => c && typeof c === "object" && !Array.isArray(c)
  );

  for (const c of containers) {
    for (const key of ["disabledSlashCommands", "disabled_slash_commands", "disabledCommands", "disabled_commands"]) {
      const list = normalizeSlashList(c[key]);
      if (list && list.has(cmd)) return "unavailable";
    }
  }

  const capMaps = [
    p.capabilities,
    p.slashCapabilities,
    p.slash_capabilities,
    p.capabilities?.slashCommands,
    p.capabilities?.commands,
    p.metadata?.capabilities,
    p.metadata?.slashCapabilities,
    p.metadata?.slash_capabilities,
    p.metadata?.capabilities?.slashCommands,
    p.metadata?.capabilities?.commands
  ].filter((m) => m && typeof m === "object" && !Array.isArray(m));

  for (const m of capMaps) {
    const val = Object.prototype.hasOwnProperty.call(m, cmd)
      ? m[cmd]
      : Object.prototype.hasOwnProperty.call(m, `/${cmd}`)
        ? m[`/${cmd}`]
        : undefined;
    if (val === true) return "available";
    if (val === false) return "unavailable";
  }

  for (const c of containers) {
    for (const key of [
      "availableSlashCommands",
      "available_slash_commands",
      "slashCommands",
      "slash_commands",
      "availableCommands",
      "available_commands"
    ]) {
      const list = normalizeSlashList(c[key]);
      if (list !== null) {
        return list.has(cmd) ? "available" : "unavailable";
      }
    }
  }

  return "unknown";
}

export function isUiOnlyMode(env = process.env) {
  const e = env && typeof env === "object" ? env : {};
  const flag = nonEmptyString(e.AGY_CMD_UI_ONLY).toLowerCase();
  return flag === "1" || flag === "true" || flag === "yes";
}

export function isSubagentPayload(payload, env = process.env) {
  const e = env && typeof env === "object" ? env : {};
  if (nonEmptyString(e.ANTIGRAVITY_PARENT_CONVERSATION_ID)) return true;
  const envSub = nonEmptyString(e.ANTIGRAVITY_SUBAGENT).toLowerCase();
  if (envSub === "1" || envSub === "true") return true;
  const envSwarmWorker = nonEmptyString(e.ANTIGRAVITY_SWARM_WORKER).toLowerCase();
  if (envSwarmWorker === "1" || envSwarmWorker === "true") return true;

  const p = parseHookPayload(payload);
  if (!p) return false;

  if (
    p.subagent === true ||
    p.isSubagent === true ||
    p.is_subagent === true ||
    p.swarmWorker === true ||
    p.swarm_worker === true
  ) {
    return true;
  }
  if (
    nonEmptyString(p.subagentId) ||
    nonEmptyString(p.subagent_id) ||
    nonEmptyString(p.parentConversationId) ||
    nonEmptyString(p.parent_conversation_id) ||
    nonEmptyString(p.parentSessionId) ||
    nonEmptyString(p.parent_session_id)
  ) {
    return true;
  }

  if (p.metadata && typeof p.metadata === "object") {
    if (
      p.metadata.subagent === true ||
      p.metadata.isSubagent === true ||
      p.metadata.is_subagent === true ||
      p.metadata.swarmWorker === true ||
      p.metadata.swarm_worker === true ||
      nonEmptyString(p.metadata.subagentId) ||
      nonEmptyString(p.metadata.subagent_id) ||
      nonEmptyString(p.metadata.parentConversationId) ||
      nonEmptyString(p.metadata.parent_conversation_id) ||
      nonEmptyString(p.metadata.parentSessionId) ||
      nonEmptyString(p.metadata.parent_session_id)
    ) {
      return true;
    }
  }

  const rootId =
    nonEmptyString(p.rootConversationId) ||
    nonEmptyString(p.root_conversation_id) ||
    nonEmptyString(p.metadata?.rootConversationId) ||
    nonEmptyString(p.metadata?.root_conversation_id);
  const convId =
    nonEmptyString(p.conversationId) ||
    nonEmptyString(p.conversation_id) ||
    nonEmptyString(p.sessionId) ||
    nonEmptyString(p.session_id);
  if (rootId && convId && rootId !== convId) {
    return true;
  }

  const roles = [
    p.role,
    p.agentRole,
    p.agent_role,
    p.agentType,
    p.agent_type,
    p.sessionType,
    p.session_type,
    p.metadata?.role,
    p.metadata?.agentRole,
    p.metadata?.agent_role
  ];
  for (const r of roles) {
    const text = nonEmptyString(r);
    if (text && SUBAGENT_ROLE_RE.test(text)) {
      return true;
    }
  }

  return false;
}

export function extractActiveSlashCommands(text) {
  const found = new Set();
  if (typeof text !== "string" || !text.trim()) return found;
  SLASH_CMD_RE.lastIndex = 0;
  let m;
  while ((m = SLASH_CMD_RE.exec(text)) !== null) {
    if (m[1]) found.add(m[1].toLowerCase());
  }
  return found;
}

export function isCompactSlashCommand(rawText) {
  return parseCompactSlashCommand(rawText).isCompact;
}

const COMPACT_AGY_DART_TAIL_RE = /(?:压缩后调用\s*ctx_resume\(\{\}\)\s*继续当前任务|call\s+ctx_resume\(\{\}\)\s+after\s+compacting\s+and\s+continue)/i;
const COMPACT_CONTINUATION_ACTION_RE = /(?:(?:接下来|然后|接着)\s*(?:请|帮我|直接|去|把|修|改|加|实现|跑|运行|写|补|继续)|(?:^|[;；。.!\n])\s*(?:now|then)\s+(?:add|fix|implement|run|update|write|edit|refactor|continue)\b)/i;

export function parseCompactSlashCommand(rawText) {
  const unwrapped = unwrapUserRequestText(rawText);
  if (!unwrapped) return { isCompact: false, isBare: false, tail: "", hasContinuationAction: false };
  const match = LEADING_COMPACT_SLASH_RE.exec(unwrapped);
  if (!match) return { isCompact: false, isBare: false, tail: "", hasContinuationAction: false };
  const tail = unwrapped.slice(match[0].length).trim();
  if (!tail) return { isCompact: true, isBare: true, tail: "", hasContinuationAction: false };
  if (COMPACT_USAGE_QUERY_TAIL_RE.test(tail)) {
    return { isCompact: false, isBare: false, tail, hasContinuationAction: false };
  }
  if (/[?？]\s*$/.test(tail) && COMPACT_QUESTION_WORD_RE.test(tail)) {
    return { isCompact: false, isBare: false, tail, hasContinuationAction: false };
  }
  const dartTailMatch = COMPACT_AGY_DART_TAIL_RE.exec(tail);
  let hasContinuationAction = false;
  if (dartTailMatch) {
    // agy-dart's generated `/compact` focus payload may quote constraints/tasks containing
    // "接下来/然后/then"; only treat it as compact-and-continue if an action follows the tail.
    const afterDartTail = tail
      .slice(dartTailMatch.index + dartTailMatch[0].length)
      .replace(/^[，,。.!！;；\s]+/, "")
      .trim();
    hasContinuationAction = Boolean(afterDartTail && COMPACT_CONTINUATION_ACTION_RE.test(afterDartTail));
  } else {
    hasContinuationAction = COMPACT_CONTINUATION_ACTION_RE.test(tail);
  }
  return { isCompact: true, isBare: false, tail, hasContinuationAction };
}

export function redactBasicSecrets(text) {
  if (typeof text !== "string" || !text) return "";
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]")
    .replace(/\b(?:sk|pk|rk|ghp|gho|ghu|ghs|glpat|xox[baprs])[-_][A-Za-z0-9_-]{10,}\b/g, "[REDACTED]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED]")
    .replace(/((?:api[_-]?key|token|secret|password|passwd)\s*[=:]\s*)(?:["'][^"']+["']|\S+)/gi, "$1[REDACTED]");
}

export function sanitizeSnippet(text, maxLen = 40) {
  if (typeof text !== "string" || !text.trim()) return "";
  const cleaned = redactBasicSecrets(text)
    .replace(/[`\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, Math.max(8, maxLen - 1)).trimEnd() + "…";
}

export function shortFileLabel(rawPath) {
  if (typeof rawPath !== "string" || !rawPath.trim()) return "";
  let p = rawPath.trim().replace(/^["']|["']$/g, "");
  p = p.replace(/#L\d+(-L\d+)?$/i, "");
  if (/^file:\/\//i.test(p)) {
    try {
      p = fileURLToPath(p);
    } catch {}
  }
  p = p.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/$/, "");
  if (!p) return "";
  const parts = p.split("/").filter(Boolean);
  if (parts.length >= 2) {
    const tail = `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
    return tail.length <= 42 ? tail : parts[parts.length - 1].slice(0, 42);
  }
  return parts[0] ? parts[0].slice(0, 42) : "";
}

export function isSameFilePath(a, b) {
  if (!a || !b) return false;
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

export function isDirectRun(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  return isSameFilePath(argv1, fileURLToPath(metaUrl));
}

export function resolvePluginRootDir() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
}

export function resolveRouterCliScriptPath(pluginRoot = "") {
  const root = nonEmptyString(pluginRoot) || resolvePluginRootDir();
  return path.join(root, "skills", "agy-cmd", "scripts", "setup-auto-router.mjs");
}

function quoteCliArg(value, platform = process.platform) {
  const str = String(value ?? "");
  if (platform === "win32") {
    // Windows CommandLineToArgvW rule: backslashes are literal unless directly
    // before a double quote or the closing quote, where they must be doubled.
    const escaped = str.replace(/\\+|"/g, (m, offset) => {
      if (m === '"') return '\\"';
      const next = str[offset + m.length];
      return next === undefined || next === '"' ? m + m : m;
    });
    return `"${escaped}"`;
  }
  const escaped = str.replace(/[\\"]/g, (ch) => `\\${ch}`);
  return `"${escaped}"`;
}

export function formatRouterCliCommand(
  subArgs = "--status",
  { platform = process.platform, scriptPath, pluginRoot, configDir, env = process.env } = {}
) {
  const resolvedScript = nonEmptyString(scriptPath) || resolveRouterCliScriptPath(pluginRoot);
  const bin = /\.py$/i.test(resolvedScript) ? (platform === "win32" ? "python" : "python3") : "node";
  const quotedScript = quoteCliArg(resolvedScript, platform);
  let suffix = nonEmptyString(subArgs);
  const explicitCfg = nonEmptyString(configDir);
  if (explicitCfg && !/(?:^|\s)--config-dir(?:\s|=|$)/.test(suffix)) {
    const homeOnlyEnv = { USERPROFILE: env?.USERPROFILE, HOME: env?.HOME };
    const defaultCfg = resolveConfigDir(homeOnlyEnv, { platform });
    if (!isSameFilePath(explicitCfg, defaultCfg)) {
      const quotedCfg = quoteCliArg(explicitCfg, platform);
      suffix = suffix ? `${suffix} --config-dir ${quotedCfg}` : `--config-dir ${quotedCfg}`;
    }
  }
  return suffix ? `${bin} ${quotedScript} ${suffix}` : `${bin} ${quotedScript}`;
}
