#!/usr/bin/env node
/**
 * agy-cmd hook bootstrapper:
 * Standalone zero-dependency entrypoint for all lifecycle hooks.
 *
 * Keeps zero static relative imports so Node never links a half-updated ESM
 * module graph while `.update-in-progress` is active. Supports both:
 *   - Mode A (installed pinned path): `node "<plugin>/hooks/bootstrap.mjs" <HookEvent> <script.mjs>`
 *   - Mode B (compact static loader): `import(bootstrapUrl).then(m => m.runBootstrap(HookEvent, scriptFile))`
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PLUGIN_NAME = "agy-cmd";
const HOOK_DIR_NAME = "hooks";
const VALID_HOOK_EVENTS = new Set(["SessionStart", "PreToolUse", "PostToolUse", "PreInvocation", "Stop"]);
const ALLOW_FALLBACK_EVENTS = new Set(["PreToolUse", "Stop"]);
const SAFE_SCRIPT_FILE_RE = /^[A-Za-z0-9_.-]+\.mjs$/;

export function neutralOutputForHook(hookEvent) {
  return ALLOW_FALLBACK_EVENTS.has(hookEvent) ? { decision: "allow" } : {};
}

export function isStrictAbsolutePath(value, platform = process.platform) {
  if (typeof value !== "string" || !value) return false;
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  if (!pathMod.isAbsolute(value)) return false;
  if (platform === "win32") {
    return Boolean(pathMod.parse(value).root.slice(1));
  }
  return true;
}

export function isInsideDir(parentDir, targetPath) {
  const relative = path.relative(parentDir, targetPath);
  if (!relative) return false;
  if (path.isAbsolute(relative)) return false;
  return relative.split(path.sep)[0] !== "..";
}

export function resolveBootstrapStateDir(env = process.env, systemHome = "") {
  const explicitState = env?.AGY_CMD_STATE_DIR?.trim();
  if (explicitState) {
    return path.resolve(explicitState);
  }
  const pluginData = env?.PLUGIN_DATA?.trim();
  if (pluginData) {
    const resolved = path.resolve(pluginData);
    const parent = path.dirname(resolved);
    if (
      path.basename(parent).toLowerCase() === "plugin_data" &&
      path.basename(resolved).toLowerCase() !== PLUGIN_NAME
    ) {
      return path.join(parent, PLUGIN_NAME);
    }
    return resolved;
  }

  let geminiRoot = "";
  const agyGemini = env?.ANTIGRAVITY_GEMINI_DIR?.trim();
  if (isStrictAbsolutePath(agyGemini)) {
    geminiRoot = path.resolve(agyGemini);
  } else {
    const geminiHome = env?.GEMINI_HOME?.trim();
    if (isStrictAbsolutePath(geminiHome)) {
      const resolved = path.resolve(geminiHome);
      geminiRoot =
        path.basename(resolved).toLowerCase() === ".gemini" ? resolved : path.join(resolved, ".gemini");
    } else if (systemHome) {
      geminiRoot = path.join(systemHome, ".gemini");
    }
  }
  return geminiRoot
    ? path.join(geminiRoot, "antigravity", "plugin_data", PLUGIN_NAME)
    : path.join(os.tmpdir(), "agy-cmd-state");
}

function logBootstrapFailure(hookEvent, reason, env, systemHome) {
  try {
    const stateDir = resolveBootstrapStateDir(env, systemHome);
    fs.mkdirSync(stateDir, { recursive: true });
    fs.appendFileSync(
      path.join(stateDir, "hook-bootstrap.log"),
      JSON.stringify({ ts: new Date().toISOString(), hook: hookEvent, reason }) + "\n",
      { mode: 0o600 }
    );
  } catch {}
}

function emitNeutral(hookEvent) {
  console.log(JSON.stringify(neutralOutputForHook(hookEvent)));
}

function buildRootCandidates(env, systemHome, { allowSelfRoot = false, ownRoot = "" } = {}) {
  const devRoot = env?.AGY_CMD_DEV_ROOT?.trim() || "";
  if (devRoot) {
    return { dev: true, candidates: [[devRoot, null]] };
  }

  const candidates = [
    [env?.PLUGIN_ROOT, null],
    [env?.AGY_PLUGIN_ROOT, null]
  ];
  if (allowSelfRoot && ownRoot) {
    candidates.push([ownRoot, null]);
  }
  const addSlot = (base) => {
    if (isStrictAbsolutePath(base)) {
      candidates.push([path.join(base, "plugins", PLUGIN_NAME), base]);
    }
  };
  addSlot(env?.ANTIGRAVITY_CONFIG_DIR);
  addSlot(env?.GEMINI_CONFIG_DIR);
  if (isStrictAbsolutePath(env?.ANTIGRAVITY_GEMINI_DIR)) {
    addSlot(path.join(env.ANTIGRAVITY_GEMINI_DIR, "config"));
  }
  if (isStrictAbsolutePath(env?.GEMINI_HOME)) {
    addSlot(path.join(env.GEMINI_HOME, ".gemini", "config"));
    addSlot(path.join(env.GEMINI_HOME, "config"));
  }
  for (const home of [env?.USERPROFILE, env?.HOME, systemHome]) {
    if (isStrictAbsolutePath(home)) {
      addSlot(path.join(home, ".gemini", "config"));
    }
  }
  return { dev: false, candidates };
}

export async function runBootstrap(
  hookEvent,
  scriptFile,
  { allowSelfRoot = false, env = process.env } = {}
) {
  const safeEvent = VALID_HOOK_EVENTS.has(hookEvent) ? hookEvent : "Unknown";
  let systemHome = "";
  try {
    systemHome = os.homedir();
  } catch {}

  const fail = (reason) => {
    logBootstrapFailure(safeEvent, reason, env, systemHome);
    emitNeutral(safeEvent);
    return false;
  };

  if (
    !VALID_HOOK_EVENTS.has(hookEvent) ||
    typeof scriptFile !== "string" ||
    !SAFE_SCRIPT_FILE_RE.test(scriptFile) ||
    scriptFile.toLowerCase() === "bootstrap.mjs" ||
    scriptFile.includes("..")
  ) {
    return fail("invalid_hook_args");
  }

  const ownRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const { dev, candidates } = buildRootCandidates(env, systemHome, { allowSelfRoot, ownRoot });

  let target = "";
  let updating = false;
  let guard = null;

  for (const [candidateRoot, slotBase] of candidates) {
    try {
      if (!isStrictAbsolutePath(candidateRoot)) continue;
      const root = fs.realpathSync(candidateRoot);
      if (slotBase) {
        const expectedSlot = path.join(fs.realpathSync(slotBase), "plugins", PLUGIN_NAME);
        if (path.relative(expectedSlot, root)) continue;
      }
      try {
        fs.lstatSync(path.join(root, ".update-in-progress"));
        updating = true;
      } catch (err) {
        if (err?.code !== "ENOENT") {
          updating = true;
        }
      }
      const manifest = fs.realpathSync(path.join(root, "plugin.json"));
      const entry = fs.realpathSync(path.join(root, HOOK_DIR_NAME, scriptFile));
      if (!isInsideDir(root, manifest)) {
        if (updating) break;
        continue;
      }
      if (!isInsideDir(path.join(root, HOOK_DIR_NAME), entry)) {
        if (updating) break;
        continue;
      }
      if (!fs.statSync(manifest).isFile() || !fs.statSync(entry).isFile()) {
        if (updating) break;
        continue;
      }
      const parsedManifest = JSON.parse(fs.readFileSync(manifest, "utf8").replace(/^\uFEFF/, "").trim());
      if (parsedManifest?.name !== PLUGIN_NAME) {
        if (updating) break;
        continue;
      }
      if (updating) {
        const libDir = path.join(root, HOOK_DIR_NAME, "lib");
        const helper = fs.realpathSync(path.join(libDir, "fs-atomic.mjs"));
        if (!isInsideDir(libDir, helper)) break;
        guard = [root, helper];
      }
      target = entry;
      break;
    } catch {
      if (updating) break;
    }
  }

  const load = () => {
    process.argv[1] = target;
    return import(pathToFileURL(target).href);
  };

  if (updating) {
    if (!guard) {
      return fail("update_in_progress");
    }
    try {
      const mod = await import(pathToFileURL(guard[1]).href);
      const loaded = await mod.loadHookAfterUpdate(guard[0], load);
      if (loaded === false) {
        return fail("update_in_progress");
      }
      return true;
    } catch {
      return fail("update_in_progress");
    }
  }

  if (target) {
    try {
      await load();
      return true;
    } catch {
      return fail("hook_load_failed");
    }
  }

  return fail(dev ? "invalid_dev_root" : "no_trusted_root");
}

function isSelfDirectRun() {
  try {
    const entryArg = process.argv[1];
    if (!entryArg) return false;
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    const argPath = fs.realpathSync(path.resolve(entryArg));
    return process.platform === "win32"
      ? selfPath.toLowerCase() === argPath.toLowerCase()
      : selfPath === argPath;
  } catch {
    return false;
  }
}

if (isSelfDirectRun()) {
  const hookEvent = process.argv[2] || "";
  const scriptFile = process.argv[3] || "";
  runBootstrap(hookEvent, scriptFile, { allowSelfRoot: true }).catch(() => {
    emitNeutral(hookEvent);
  });
}
