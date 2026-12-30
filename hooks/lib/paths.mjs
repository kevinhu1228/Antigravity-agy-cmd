import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PLUGIN_NAME = "agy-cmd";

const SUBAGENT_ROLE_RE =
  /(?:^|[-_\s/])(?:sub[-_]?agent|worker|research(?:er)?|verifier|review(?:er)?|explor(?:er|e)|audit(?:or)?|investigat(?:or)?|monitor|narrator|swarm[-_]?(?:worker|member))(?:$|[-_\s/])/i;

export function nonEmptyString(val) {
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : "";
}

export function isStrictAbsolutePath(rawPath, platform = process.platform) {
  const value = nonEmptyString(rawPath);
  if (!value) return false;
  if (platform === "win32") {
    return path.win32.isAbsolute(value) && Boolean(path.win32.parse(value).root.slice(1));
  }
  return path.posix.isAbsolute(value);
}

export function resolveConfigDir(
  env = process.env,
  { platform = process.platform, homedir = os.homedir } = {}
) {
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
      if (
        fs.existsSync(directConfig) &&
        fs.statSync(directConfig).isDirectory() &&
        !fs.existsSync(nestedConfig)
      ) {
        return directConfig;
      }
    } catch {}
    return nestedConfig;
  }
  let sysHome = "";
  try {
    sysHome = nonEmptyString(typeof homedir === "function" ? homedir() : "");
  } catch {}
  const homeCandidates =
    platform === "win32" ? [e.USERPROFILE, e.HOME, sysHome] : [e.HOME, e.USERPROFILE, sysHome];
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
      path.basename(resolved).toLowerCase() !== PLUGIN_NAME
    ) {
      return path.join(path.dirname(resolved), PLUGIN_NAME);
    }
    return resolved;
  }
  const antigravityGeminiDir = nonEmptyString(e.ANTIGRAVITY_GEMINI_DIR);
  if (isStrictAbsolutePath(antigravityGeminiDir)) {
    return path.join(path.resolve(antigravityGeminiDir), "antigravity", "plugin_data", PLUGIN_NAME);
  }
  const geminiHome = nonEmptyString(e.GEMINI_HOME);
  if (isStrictAbsolutePath(geminiHome)) {
    const resolved = path.resolve(geminiHome);
    const geminiRoot =
      path.basename(resolved).toLowerCase() === ".gemini" ? resolved : path.join(resolved, ".gemini");
    return path.join(geminiRoot, "antigravity", "plugin_data", PLUGIN_NAME);
  }
  try {
    const home = os.homedir();
    if (home) {
      return path.join(home, ".gemini", "antigravity", "plugin_data", PLUGIN_NAME);
    }
  } catch {}
  return path.join(os.tmpdir(), "agy-cmd-state");
}

export function resolvePluginRootDir() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
}

export function isSameFilePath(a, b) {
  if (!a || !b) return false;
  const norm = (p) => {
    const resolved = path.resolve(p);
    let real = resolved;
    try {
      real = process.platform === "win32" ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
    } catch {}
    return process.platform === "win32" ? real.toLowerCase() : real;
  };
  return norm(a) === norm(b);
}

export function isPathInsideOrEqual(parentDir, candidatePath) {
  if (!parentDir || !candidatePath) return false;
  const check = (a, b) => {
    const lhs = process.platform === "win32" ? a.toLowerCase() : a;
    const rhs = process.platform === "win32" ? b.toLowerCase() : b;
    const rel = path.relative(lhs, rhs);
    return rel === "" || (!path.isAbsolute(rel) && rel.split(path.sep)[0] !== "..");
  };
  const resolvedParent = path.resolve(parentDir);
  const resolvedCandidate = path.resolve(candidatePath);
  if (check(resolvedParent, resolvedCandidate)) return true;
  const toReal = (p) => {
    try {
      return process.platform === "win32" ? fs.realpathSync.native(p) : fs.realpathSync(p);
    } catch {
      return p;
    }
  };
  return check(toReal(resolvedParent), toReal(resolvedCandidate));
}

export function isDirectRun(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  return isSameFilePath(argv1, fileURLToPath(metaUrl));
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

export function isOrcaWorkerEnv(env = process.env) {
  const e = env && typeof env === "object" ? env : {};
  return Boolean(nonEmptyString(e.ORCA_DISPATCH_ID) || nonEmptyString(e.ORCA_TASK_ID));
}

export function isEmptyWorkspacePayload(payload) {
  if (!payload || typeof payload !== "object") return false;
  const wsPaths = payload.workspacePaths ?? payload.workspace_paths;
  return Array.isArray(wsPaths) && wsPaths.length === 0;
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
