// Development-only preload for synchronous exports of hooks/lib/*.mjs.
// Stateful hooks use replacement only: stop:runStop, pre-tool-use:runPreToolUse,
// post-tool-use:runPostToolUse, session-start:runSessionStart, pre-invocation:runPreInvocation.
// Also set AGY_CMD_REPLAY_ROOT to the disposable fixture root containing HOME and TEMP.
// node --import ./scripts/native/replay.mjs --test test/hooks.test.mjs
// AGY_CMD_REPLAY_TARGETS=detector:evaluateStop,test-audit:allowsTestWeakening
// AGY_CMD_REPLAY_BIN=/absolute/path/to/go-test-binary (built by go test -c)
// AGY_CMD_REPLAY_RUN=TestReplay    AGY_CMD_REPLAY_LOG=/absolute/temp/replay.jsonl
// MODE=compare (default), observe (Node only), replace (Go only).
// Only use isolated fixtures: the local diagnostic log includes failing inputs.
import childProcess, { execFile } from "node:child_process";
import { Worker, MessageChannel, receiveMessageOnPort } from "node:worker_threads";
import { appendFileSync, closeSync, openSync } from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const env = process.env;
const mode = env.AGY_CMD_REPLAY_MODE || "compare";
const strict = env.AGY_CMD_REPLAY_STRICT !== "0";
const freeze = env.AGY_CMD_REPLAY_FREEZE === "1";
const binary = env.AGY_CMD_REPLAY_BIN || "";
const run = env.AGY_CMD_REPLAY_RUN || "TestReplay";
const log = env.AGY_CMD_REPLAY_LOG || "";
const targets = new Map();
const root = env.AGY_CMD_REPLAY_ROOT || "";
const hooks = new Set(["session-start", "pre-tool-use", "post-tool-use", "pre-invocation", "stop"]);
const paths = new Set([
  "AGY_CMD_STATE_DIR", "PLUGIN_DATA", "PLUGIN_ROOT", "AGY_PLUGIN_ROOT", "AGY_CMD_DEV_ROOT",
  "ANTIGRAVITY_CONFIG_DIR", "GEMINI_CONFIG_DIR", "ANTIGRAVITY_GEMINI_DIR",
  "GEMINI_HOME", "HOME", "USERPROFILE"
]);
const switches = new Set([
  "AGY_CMD_UI_ONLY", "AGY_CMD_DIAGNOSTICS_LOCK_WAIT_MS", "AGY_CMD_SESSION_LOCK_WAIT_MS",
  "AGY_CMD_SETTINGS_LOCK_WAIT_MS", "ANTIGRAVITY_VERSION", "ANTIGRAVITY_HOST_VERSION",
  "ANTIGRAVITY_CONVERSATION_ID", "ANTIGRAVITY_PARENT_CONVERSATION_ID",
  "ANTIGRAVITY_SUBAGENT", "ANTIGRAVITY_SWARM_WORKER", "PLUGIN_NAME"
]);
let serial = 0;

function inFixture(value) {
  if (!isAbsolute(root) || dirname(resolve(root)) === resolve(root) || !isAbsolute(value)) return false;
  const suffix = relative(root, value);
  return !isAbsolute(suffix) && !/^\.\.(?:[\\/]|$)/.test(suffix);
}

function hookEnv(source) {
  const safe = {};
  for (const [name, value] of Object.entries(source)) {
    if (switches.has(name) || (paths.has(name) && typeof value === "string" && (!value || inFixture(value)))) {
      safe[name] = value;
    }
  }
  return safe;
}

function encode(value) {
  return JSON.stringify(value, (key, item) => {
    if (item === process.env || (item?.PATH && (item.USERPROFILE || item.HOME))) return hookEnv(item);
    if (item instanceof Set) return { $set: [...item] };
    if (item instanceof Map) return { $map: [...item] };
    return item;
  });
}

function decode(data) {
  return JSON.parse(data, (_, item) => {
    if (!item || typeof item !== "object" || Array.isArray(item) || Object.keys(item).length !== 1) return item;
    if (Array.isArray(item.$set)) return new Set(item.$set);
    if (Array.isArray(item.$map)) return new Map(item.$map);
    return item;
  });
}

// Keep one append handle per test process. Re-opening for every call
// allowed a concurrent Windows log reader to interrupt a nested replay.
let logHandle;
function record(entry) {
  if (!log) return;
  if (logHandle === undefined) {
    logHandle = openSync(log, "a", 0o600);
    process.once("exit", () => closeSync(logHandle));
  }
  appendFileSync(logHandle, encode(entry) + "\n");
}

const options = { encoding: "utf8", windowsHide: true, timeout: 30_000, maxBuffer: 32 << 20 };
const flags = [`-test.run=^${run}$`];

let channel;
const signal = new Int32Array(new SharedArrayBuffer(4));
function native(input) {
  if (!channel) {
    const { port1, port2 } = new MessageChannel();
    const worker = new Worker(new URL("./replay-worker.mjs", import.meta.url), {
      execArgv: [], workerData: { port: port2, signal, binary, flags }, transferList: [port2]
    });
    worker.unref();
    channel = port1;
    process.once("beforeExit", () => {
      channel.close();
      worker.ref();
    });
  }
  Atomics.store(signal, 0, 0);
  channel.postMessage(input);
  if (Atomics.wait(signal, 0, 0, options.timeout) === "timed-out") throw new Error("Go driver timeout");
  const { error, line } = receiveMessageOnPort(channel).message;
  if (error) throw new Error(error);
  return parseReply(line);
}

function parseReply(stdout) {
  const reply = decode(stdout.split("\n", 1)[0]);
  if (typeof reply?.ok !== "boolean" || (!reply.ok && !reply.error)) {
    throw new Error("Expected a Go replay response with ok and result or error");
  }
  return reply;
}

// Keep concurrent hook calls concurrent. The original hook must not run after
// a failed replacement because either implementation can commit session state.
async function replaceHook(id, args) {
  const safe = hookEnv(args[1] || env);
  if (!safe.AGY_CMD_STATE_DIR && !safe.PLUGIN_DATA && !safe.HOME && !safe.USERPROFILE) {
    throw new Error("Hook replay requires a state directory or HOME under AGY_CMD_REPLAY_ROOT");
  }
  args[1] = safe;
  const nowMs = Date.now();
  const input = encode({ module: id.module, name: id.name, args, nowMs, cwd: process.cwd() });
  const childEnv = { ...safe };
  for (const key of ["SystemRoot", "WINDIR", "ComSpec", "PATH", "PATHEXT", "AGY_CMD_REPLAY_RUN", "AGY_CMD_REPLAY_BIN"]) {
    if (env[key]) childEnv[key] = env[key];
  }
  for (const key of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR"]) {
    if (!childEnv[key]) childEnv[key] = env[key] && inFixture(env[key]) ? env[key] : root;
  }
  let response;
  try {
    const stdout = await new Promise((fulfill, reject) => {
      const child = execFile(binary, flags, { ...options, env: childEnv }, (err, out, stderr) =>
        err ? reject(new Error(stderr || out || err.message)) : fulfill(out));
      child.stdin?.on("error", reject);
      child.stdin?.end(input);
    });
    response = parseReply(stdout);
  } catch (error) {
    record({ ...id, status: "driver-error", input: JSON.parse(input), message: error.message });
    throw error;
  }
  record({ ...id, status: "replaced" });
  if (!response.ok) throw Object.assign(new Error(response.error.message), response.error);
  return response.result;
}

function original(fn, receiver, args, nowMs) {
  const previous = Date.now;
  if (freeze) Date.now = () => nowMs;
  try {
    const result = Reflect.apply(fn, receiver, args);
    if (result?.then instanceof Function) throw new Error("Only synchronous exports can be replayed");
    return { ok: true, result };
  } catch (error) {
    const { name, message, code } = error;
    return { ok: false, error: { name, message, code }, cause: error };
  } finally {
    if (freeze) Date.now = previous;
  }
}

// UUIDs differ across independent runs. Accept a renaming only after checking
// the UUID version, the one-to-one relation and every edit/verify occurrence.
function sameResult(name, expected, actual) {
  const reference = decode(encode(expected));
  if (isDeepStrictEqual(reference, actual)) return true;
  if (name !== "classifyToolEvents" || !Array.isArray(reference.result) ||
      !Array.isArray(actual.result) || actual.result.length !== reference.result.length) return false;
  const renames = new Map(), seen = new Set();
  const v4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const normalized = actual.result.map((event, i) => {
    const native = event?.inlineBatch, legacy = reference.result[i]?.inlineBatch;
    if (!v4.test(native) || !v4.test(legacy)) return event;
    if (!renames.has(native) && !seen.has(legacy)) {
      renames.set(native, legacy);
      seen.add(legacy);
    }
    return { ...event, inlineBatch: renames.get(native) };
  });
  return isDeepStrictEqual(reference, { ...actual, result: normalized });
}

export function wrap(module, name, fn) {
  if (typeof fn !== "function") throw new TypeError(`Unknown replay export ${module}:${name}`);
  return function replayed(...args) {
    const id = { pid: process.pid, index: ++serial, module, name };
    if (hooks.has(module)) return replaceHook(id, args);
    const nowMs = Date.now();
    const input = encode({ module, name, args, nowMs, cwd: process.cwd() });
    const expected = mode === "replace" ? null : original(fn, this, args, nowMs);
    const { cause, ...comparable } = expected || {};
    if (comparable.ok && comparable.result === undefined) comparable.result = null;
    let actual;
    try {
      if (mode !== "observe") actual = native(input);
    } catch (error) {
      record({ ...id, status: "driver-error", input: JSON.parse(input), message: error.message });
      throw error;
    }
    const difference = mode === "compare" && !sameResult(name, comparable, actual);
    if (difference || mode === "observe") {
      record({ ...id, status: difference ? "different" : "observed", input: JSON.parse(input), expected: comparable, actual });
    } else {
      record({ ...id, status: mode === "replace" ? "replaced" : "equal" });
    }
    if (difference && strict) {
      throw new Error(`Replay mismatch ${module}:${name} #${id.index} (${log || "set AGY_CMD_REPLAY_LOG for full evidence"})`);
    }
    if (expected) {
      if (!expected.ok) throw cause;
      return expected.result;
    }
    if (!actual.ok) throw Object.assign(new Error(actual.error.message), actual.error);
    return actual.result;
  };
}

for (const selector of (env.AGY_CMD_REPLAY_TARGETS || "").split(",").map(s => s.trim()).filter(Boolean)) {
  const match = /^([a-z0-9-]+):([A-Za-z_$][\w$]*)$/.exec(selector);
  if (!match) throw new Error(`Invalid replay selector ${selector}`);
  const [, module, name] = match;
  if (hooks.has(module) && (mode !== "replace" || !inFixture(root))) {
    throw new Error("Stateful hook replay requires AGY_CMD_REPLAY_MODE=replace and an isolated AGY_CMD_REPLAY_ROOT");
  }
  const url = new URL(`../../hooks/${hooks.has(module) ? "" : "lib/"}${module}.mjs`, import.meta.url).href;
  if (!targets.has(url)) targets.set(url, { module, names: new Set() });
  targets.get(url).names.add(name);
}

if (targets.size) {
  if (!["compare", "observe", "replace"].includes(mode)) throw new Error("Invalid AGY_CMD_REPLAY_MODE");
  if (mode !== "observe" && (!isAbsolute(binary) || !/^Test[A-Za-z0-9_]+$/.test(run))) {
    throw new Error("Set the absolute AGY_CMD_REPLAY_BIN and a valid AGY_CMD_REPLAY_RUN test name");
  }
  if (log && !isAbsolute(log)) throw new Error("AGY_CMD_REPLAY_LOG must be an absolute temporary path");
  registerHooks({
    load(url, context, nextLoad) {
      const target = targets.get(url);
      if (!target) return nextLoad(url, context);
      // Keep original bindings and imports intact, including re-exports.
      const origin = JSON.stringify(url + "?agy-cmd-replay-original");
      const lines = [
        `import { wrap as __wrap } from ${JSON.stringify(import.meta.url)};`,
        `import * as __origin from ${origin};`,
        `export * from ${origin};`
      ];
      for (const name of target.names) {
        lines.push(`export const ${name} = __wrap("${target.module}", "${name}", __origin.${name});`);
      }
      return { format: "module", shortCircuit: true, source: lines.join("\n") };
    }
  });
}

// Keep the original transport clients and assertions. Only replace launches
// of the named repository entry points in disposable test environments.
// In particular, the Docker copy-closure test still boots its own Node server.
if (env.AGY_CMD_REPLAY_CLIENT) {
  const binary = env.AGY_CMD_REPLAY_CLIENT;
  if (mode !== "replace" || !inFixture(binary)) throw new Error("Client replay requires an isolated binary");
  const scripts = new Map([
    ["mcp/server.mjs", "mcp"],
    ["sidecars/panel/server.mjs", "panel"],
    ["skills/agy-cmd/scripts/setup-auto-router.mjs", "cli"]
  ].map(([file, route]) => [fileURLToPath(new URL("../../" + file, import.meta.url)), route]));
  const repo = fileURLToPath(new URL("../../", import.meta.url));
  const direct = new Map([...hooks].map(name => [
    resolve(repo, "hooks", name + ".mjs"), name.split("-").map(part => part[0].toUpperCase() + part.slice(1)).join("")
  ]));
  const originalSync = childProcess.spawnSync;
  childProcess.spawnSync = (command, args, options) => {
    const route = command === process.execPath && Array.isArray(args) && args.length === 1 &&
      typeof args[0] === "string" && direct.get(resolve(options?.cwd || process.cwd(), args[0]));
    if (!route) return originalSync(command, args, options);
    const child = options?.env;
    if (!child?.HOME || !child.AGY_CMD_STATE_DIR || !inFixture(child.HOME) || !inFixture(child.AGY_CMD_STATE_DIR)) {
      throw new Error("Refusing a non-isolated Hook replay");
    }
    record({ module: "process", name: route, status: "replaced" });
    return originalSync(binary, ["hook", route], { ...options, env: { ...child, AGY_CMD_DEV_ROOT: repo } });
  };
  const spawn = childProcess.spawn;
  childProcess.spawn = (command, args, options) => {
    const route = command === process.execPath && scripts.get(args?.[0]);
    if (!route) return spawn(command, args, options);
    const child = options.env;
    if (!child || !inFixture(child.HOME) || (child.AGY_CMD_STATE_DIR && !inFixture(child.AGY_CMD_STATE_DIR))) {
      throw new Error("Refusing a non-isolated transport replay");
    }
    record({ module: "process", name: route, status: "replaced" });
    const argv = args.slice(1);
    if (route !== "cli") argv.unshift(route);
    return spawn(binary, argv, { ...options, env: { ...child, AGY_CMD_DEV_ROOT: fileURLToPath(new URL("../../", import.meta.url)) } });
  };
  syncBuiltinESMExports();
}
