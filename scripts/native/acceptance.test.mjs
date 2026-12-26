// Development only. node --test scripts/native/acceptance.test.mjs
// Optional AGY_CMD_ACCEPTANCE_BIN=<absolute Go executable>. For comparison set
// AGY_CMD_ACCEPTANCE_ENGINE=node. The same assertions apply, including known
// v2.18.4 gaps. The "contract " cases can be replayed separately on both.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { before, after } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { checkCopy } from "./rollback-check.mjs";
import { readEvents } from "../../hooks/lib/state.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const engine = process.env.AGY_CMD_ACCEPTANCE_ENGINE || "go";
const run = promisify(execFile);
const read = file => fs.readFileSync(file, "utf8");
const json = file => JSON.parse(read(file));
const pending = dir => fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith(".jsonl")) : [];
const lines = file => read(file).trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
let scratch, binary;

function isolated(home) {
  const env = {};
  for (const key of ["PATH", "PATHEXT", "SystemRoot", "ComSpec", "WINDIR"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  for (const key of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR", "XDG_CONFIG_HOME"]) {
    env[key] = home;
  }
  env.ANTIGRAVITY_CONFIG_DIR = path.join(home, "config");
  env.AGY_CMD_PLUGINS_DIR = path.join(home, "config/plugins");
  env.AGY_CMD_STATE_DIR = path.join(home, "state");
  env.AGY_CMD_SESSION_LOCK_WAIT_MS = "40";
  env.AGY_CMD_DEV_ROOT = repo;
  return env;
}

before(() => {
  assert.ok(["node", "go"].includes(engine), "use AGY_CMD_ACCEPTANCE_ENGINE=node or go");
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "agy-accept-"));
  if (engine === "node") return;
  binary = process.env.AGY_CMD_ACCEPTANCE_BIN;
  if (!binary) {
    binary = path.join(scratch, process.platform === "win32" ? "agy-cmd.exe" : "agy-cmd");
    const env = { ...isolated(scratch), GOCACHE: path.join(scratch, "cache"), GOPATH: path.join(scratch, "gopath"),
      CGO_ENABLED: "0", GOENV: "off", GOWORK: "off", GOPROXY: "off", GOTOOLCHAIN: "local", GOTELEMETRY: "off" };
    execFileSync("go", ["build", "-trimpath", "-buildvcs=false", "-o", binary, "./cmd/agy-cmd"], {
      env, cwd: repo, windowsHide: true, stdio: ["ignore", "ignore", "inherit"]
    });
  }
  assert.ok(path.isAbsolute(binary) && fs.statSync(binary).isFile(), "provide an absolute development executable");
});
after(() => {
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 4 });
});

const request = "修复脚本问题并运行测试，禁止调用子智能体";
const worker = { TypeName: "research", Prompt: "inspect the fixture" };
const message = { Recipient: "other", Message: "inspect the fixture" };
const example = "例如用户说「允许调用子智能体」只是一段示例";

function fixture() {
  const home = fs.mkdtempSync(path.join(scratch, "h-"));
  const env = isolated(home);
  const cwd = path.join(home, "小项目 space");
  const state = env.AGY_CMD_STATE_DIR;
  const config = path.join(state, "settings.json");
  const base = path.join(state, "sessions", "main");
  const snapshot = base + ".state.json";
  const log = base + ".events.jsonl";
  const spill = base + ".pending";
  const file = path.join(cwd, "value.mjs");
  const spec = path.join(cwd, "value.test.mjs");
  const cmd = { CommandLine: "node --test", Cwd: cwd };
  const fake = { ...cmd, CommandLine: 'sh -c "node --test || true"' };
  const weak = { Path: spec, Target: "assert.equal(value, 1)", Replacement: "assert.ok(value)" };
  fs.mkdirSync(cwd);
  fs.mkdirSync(path.dirname(base), { recursive: true });
  fs.writeFileSync(config, JSON.stringify({ configuredByUser: true, planTier: "paid", autoRetryMode: "count",
    autoRetryMax: 3, deliveryTestGateEnabled: true, deliveryTestCommand: "node --test",
    integrityGuardEnabled: true, boostEnabled: true, lightExecutorMode: "auto" }));
  fs.writeFileSync(path.join(cwd, "package.json"), JSON.stringify({ name: "fixture", scripts: { test: "node --test" } }));
  fs.writeFileSync(file, "export const value = 1;\n");
  fs.writeFileSync(spec, [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { value } from "./value.mjs";',
    'test("expected value", () => assert.equal(value, 1));'
  ].join("\n"));

  // Exercise the actual stdin/stdout boundary in a fresh process per event.
  async function hook(name, payload = {}) {
    const leaf = name.replace(/[A-Z]/g, ch => "-" + ch.toLowerCase()).slice(1) + ".mjs";
    const [exe, args] = engine === "node"
      ? [process.execPath, [path.join(repo, "hooks/bootstrap.mjs"), name, leaf]]
      : [binary, ["hook", name]];
    const task = run(exe, args, { env, cwd, windowsHide: true, timeout: 15_000, encoding: "utf8" });
    task.child.stdin.end(JSON.stringify({ conversationId: "main", cwd, workspacePaths: [cwd], ...payload }));
    const { stdout, stderr } = await task;
    assert.equal(stderr, "", name + " unexpected stderr");
    const result = JSON.parse(stdout);
    assert.ok(result && typeof result === "object" && !Array.isArray(result), name + " invalid response");
    return result;
  }
  const invoke = (text = request, steps = 1, extra) => hook("PreInvocation", {
    invocationNum: 0, initialNumSteps: steps, lastUserInput: text, ...extra
  });
  const pre = (name, args, extra) => hook("PreToolUse", { toolCall: { name, args }, ...extra });
  const post = (stepIdx, name, args, toolResponse, extra) => hook("PostToolUse", {
    stepIdx, toolCall: { name, args }, toolResponse, ...extra
  });
  const stop = executionNum => hook("Stop", { terminationReason: "NO_TOOL_CALL", executionNum });
  // Only run our own, fixed fixture tests. The fake-green shell command is
  // data supplied to the hooks and is never executed.
  function verify(expected) {
    const result = spawnSync(process.execPath, ["--test"], { cwd, env, windowsHide: true, encoding: "utf8", timeout: 15_000 });
    const output = result.stdout + result.stderr;
    assert.equal(result.status, expected, result.error?.message || output);
    assert.match(output, /expected value/);
    if (expected) assert.match(output, /ERR_ASSERTION|AssertionError/);
    return "Command exited with code " + result.status + ".\n" + output;
  }
  async function edit(value) {
    const args = { Path: file, Target: read(file).trim(), Replacement: "export const value = " + value + ";" };
    assert.notEqual(args.Target, args.Replacement);
    assert.equal((await pre("edit_file", args)).decision, "allow");
    fs.writeFileSync(file, args.Replacement + "\n");
    return args;
  }
  async function failedTurn() {
    await invoke();
    await post(10, "edit_file", await edit(2), "Successfully edited value.mjs");
    await post(11, "run_command", cmd, verify(1));
    const events = lines(log);
    assert.deepEqual(events.map(e => [e.stepIdx, e.kind, e.failed]), [[10, "edit", false], [11, "cmd", true]]);
    assert.equal(events[1].isVerify, true);
  }
  return { base, config, snapshot, log, spill, cmd, fake, weak, invoke, pre, post, stop, verify, edit, failedTurn };
}

async function forbid(f) {
  for (const [tool, args] of [["invoke_subagent", worker], ["send_message", message]]) {
    const verdict = await f.pre(tool, args);
    assert.equal(verdict.decision, "deny", tool);
    assert.match(verdict.reason, /禁止子智能体/);
  }
  assert.equal(json(f.snapshot).sessionForbidsSubagents, true);
}

async function fakeGreen(f) {
  const verdict = await f.pre("run_command", f.fake);
  assert.equal(verdict.decision, "deny");
  assert.match(verdict.reason, /伪绿/);
  // A host may still deliver this contradictory receipt. It cannot count.
  await f.post(14, "run_command", f.fake, "Command exited with code 0.\nok 1");
  assert.equal(lines(f.log).at(-1).isFakeGreen, true);
}

async function brake(f, status) {
  for (const n of [1, 2, 3]) {
    const out = await f.stop(n);
    const state = json(f.snapshot);
    const outcome = state.lastStopOutcome;
    assert.equal(out.decision, n === 1 ? "continue" : "allow", "Stop " + n);
    assert.equal(outcome.decision, out.decision);
    assert.equal(outcome.verificationStatus, status, "Stop " + n);
    assert.equal(state.turnAutoRetries, 1, "replayed Stop charged another retry");
    if (n > 1) assert.equal(outcome.reasonCode, "no_progress_guard");
  }
}

test("contract explicit ban survives an example, compaction, and a false success", async () => {
  const f = fixture();
  await f.failedTurn();
  await f.invoke(example, 12);
  await forbid(f);
  await f.invoke("/compact", 13);
  await forbid(f);
  const verdict = await f.pre("edit_file", f.weak);
  assert.equal(verdict.decision, "force_ask");
  assert.match(verdict.reason, /弱化/);
  await fakeGreen(f);
  await f.stop(1);
  assert.equal(json(f.snapshot).lastStopOutcome.verificationStatus, "insufficient_evidence");
  await f.invoke("现在允许调用子智能体", 15);
  assert.equal((await f.pre("invoke_subagent", worker)).decision, "allow");
  assert.equal(json(f.snapshot).sessionForbidsSubagents, false);
});

for (const text of ["示例：“允许调用子智能体”。", "原文「允许调用子智能体」只是一句引述"]) {
  test("hardening quoted authorization is inert: " + text, async () => {
    const f = fixture();
    await f.invoke();
    await f.invoke(text, 2);
    await forbid(f);
    await f.invoke("/compact", 3);
    await forbid(f);
  });
}

test("contract false success cannot erase failure and no-progress cannot erase a subsequent repair", async () => {
  const f = fixture();
  await f.failedTurn();
  await fakeGreen(f);
  await brake(f, "failed");
  await f.post(15, "edit_file", await f.edit(1), "Successfully edited value.mjs");
  await f.post(16, "run_command", f.cmd, f.verify(0));
  assert.equal((await f.stop(4)).decision, "allow");
  assert.equal(json(f.snapshot).lastStopOutcome.verificationStatus, "passed");
  await forbid(f);
});

// With an advancing executionNum the host may have retried independently.
for (const [execution, expected] of [[2, 2], [3, 3]]) {
  test("hardening a repeated failure does not spend retries, host execution " + execution, async () => {
    const f = fixture();
    await f.failedTurn();
    assert.equal((await f.stop(1)).decision, "continue");
    const failure = f.verify(1);
    await f.post(11, "run_command", f.cmd, failure);
    assert.equal((await f.stop(2)).decision, "allow");
    assert.equal(json(f.snapshot).lastStopOutcome.reasonCode, "no_progress_guard");
    assert.equal(json(f.snapshot).lastStopOutcome.verificationStatus, "failed");
    assert.equal(json(f.snapshot).turnAutoRetries, 1);
    assert.equal(lines(f.log).filter(e => e.failed && e.stepIdx === 11).length, 2);
    await f.post(12, "run_command", f.cmd, failure);
    assert.equal((await f.stop(execution)).decision, "continue");
    assert.equal(json(f.snapshot).turnAutoRetries, expected);
    assert.equal(json(f.snapshot).turnBaseExecutionNum, 1);
    if (execution === 3) {
      await f.post(13, "run_command", f.cmd, failure);
      assert.equal((await f.stop(4)).decision, "allow");
      assert.equal(json(f.snapshot).lastStopOutcome.reasonCode, "retry_limit_reached");
    }
  });
}

test("contract sibling sessions and worker receipts cannot grant permission or clear a parent failure", async () => {
  const f = fixture();
  await f.failedTurn();
  const before = [read(f.snapshot), read(f.log)];
  const other = { conversationId: "child/../main" };
  await f.invoke("现在允许调用子智能体", 2, other);
  assert.equal((await f.pre("invoke_subagent", worker, other)).decision, "allow");
  const child = { metadata: { parentConversationId: "parent" } };
  assert.deepEqual(await f.invoke("现在允许调用子智能体", 12, child), {});
  await f.post(13, "run_command", f.cmd, "Command exited with code 0.", child);
  assert.deepEqual([read(f.snapshot), read(f.log)], before);
  await forbid(f);
  await brake(f, "failed");
});

test("contract damaged settings do not lift a session ban or disable integrity checks", async () => {
  const f = fixture();
  await f.invoke();
  const broken = '{"integrityGuardEnabled": false,';
  fs.writeFileSync(f.config, broken);
  await forbid(f);
  assert.equal((await f.pre("edit_file", f.weak)).decision, "force_ask");
  assert.equal((await f.pre("run_command", f.fake)).decision, "deny");
  assert.equal(read(f.config), broken);
});

test("hardening malformed state preserves the original bytes and inline constraints", async () => {
  const f = fixture();
  const broken = '{"sessionForbidsSubagents": true,';
  fs.writeFileSync(f.snapshot, broken);
  assert.equal((await f.pre("invoke_subagent", worker)).decision, "force_ask");
  assert.equal((await f.pre("invoke_subagent", worker, { lastUserInput: request })).decision, "deny");
  // Once the new instruction has been persisted separately, it is conclusive.
  assert.equal((await f.pre("invoke_subagent", worker)).decision, "deny");
  assert.equal((await f.pre("swarm", { action: "kill" })).decision, "allow");
  assert.equal((await f.pre("post_board", { message: "[done]" })).decision, "allow");
  assert.equal((await f.pre("edit_file", f.weak)).decision, "force_ask");
  await f.post(11, "run_command", f.cmd, "Command exited with code 1.");
  assert.equal(lines(f.log)[0].failed, true);
  await f.stop(1);
  assert.equal(read(f.snapshot), broken);
});

async function withParentLock(f, work) {
  const lock = f.base + ".lock";
  const owner = JSON.stringify({ pid: process.pid, ts: Date.now(), token: randomUUID() });
  const fd = fs.openSync(lock, "wx");
  try {
    fs.writeFileSync(fd, owner);
    await work();
  } finally {
    fs.closeSync(fd);
    assert.equal(read(lock), owner, "live parent lock was replaced");
    fs.unlinkSync(lock);
  }
}

test("contract lock timeout preserves deny and force_ask without overwriting the live owner", async () => {
  const f = fixture();
  await f.invoke();
  const original = read(f.snapshot);
  await withParentLock(f, async () => {
    await forbid(f);
    assert.equal((await f.pre("edit_file", f.weak)).decision, "force_ask");
    assert.equal(read(f.snapshot), original);
  });
});

test("contract a narrow Boost grant permits its worker without lifting the session ban", async () => {
  const f = fixture();
  const coder = { TypeName: "DeepCoder", Prompt: "inspect the fixture" };
  // PreInvocation can lag. Each fresh process must also honor inline input.
  const boost = { lastUserInput: "/boost 排查 auth 竞态" };
  const calls = [
    ["invoke_subagent", coder, { lastUserInput: request }, "deny"],
    ["swarm", { action: "status" }, {}, "allow"],
    ["swarm", { action: "kill" }, {}, "allow"],
    ["swarm", { action: "add", name: "helper", brief: "inspect" }, {}, "deny"],
    ["invoke_subagent", coder, boost, "allow"],
    ["invoke_subagent", worker, boost, "deny"],
    ["send_message", message, boost, "deny"],
    ["invoke_subagent", coder, {}, "deny"]
  ];
  for (const [name, args, extra, decision] of calls) {
    assert.equal((await f.pre(name, args, extra)).decision, decision, name + " " + JSON.stringify(args));
    assert.equal(json(f.snapshot).sessionForbidsSubagents, true);
  }
  assert.equal((await f.pre("send_message", message, { lastUserInput: "现在允许调用子智能体" })).decision, "allow");
  assert.equal(json(f.snapshot).sessionForbidsSubagents, false);
  assert.equal((await f.pre("invoke_subagent", coder)).decision, "allow");
});

// A successful test ran before the edit. The host delivers it late, competing
// with both the edit and the failing verification in independent processes.
async function delayed(f, step, fail) {
  await f.invoke();
  const success = f.verify(0);
  const edit = await f.edit(2);
  const failure = fail && f.verify(1);
  await withParentLock(f, async () => {
    const jobs = [
      f.post(10, "edit_file", edit, "Successfully edited value.mjs"),
      f.post(step, "run_command", f.cmd, success)
    ];
    if (fail) jobs.push(f.post(11, "run_command", f.cmd, failure));
    for (const job of await Promise.allSettled(jobs)) {
      if (job.status === "rejected") throw job.reason;
      assert.deepEqual(job.value, {});
    }
    const files = pending(f.spill);
    assert.equal(files.length, jobs.length, "all completed PostToolUse calls must survive lock contention");
    const rows = files.flatMap(name => lines(path.join(f.spill, name)));
    assert.equal(rows.length, jobs.length);
    assert.equal(new Set(rows.map(e => e.eventId)).size, jobs.length);
    assert.ok(rows.every(e => typeof e.eventId === "string" && e.eventId.length > 0));
    assert.ok(rows.some(e => e.stepIdx === 10 && e.kind === "edit"));
    assert.ok(rows.some(e => (e.stepIdx ?? undefined) === step && e.isVerify && !e.failed));
    assert.equal(rows.some(e => e.stepIdx === 11 && e.isVerify && e.failed), fail);
  });
}

for (const step of [9, undefined]) {
  const mode = step === 9 ? "earlier step" : "no step";
  test("hardening pending recovery preserves failure exactly once with late pass and " + mode, async () => {
    const f = fixture();
    await delayed(f, step, true);
    // Simulate a main-log write of the edit followed by a failed flush.
    // Its fallback file carries the same event ID and must be deduplicated.
    const copied = pending(f.spill).map(name => path.join(f.spill, name)).find(file => lines(file)[0].kind === "edit");
    fs.appendFileSync(f.log, read(copied));
    await brake(f, "failed");
    assert.deepEqual(pending(f.spill), []);
    const rows = lines(f.log);
    assert.equal(rows.length, 3);
    assert.equal(new Set(rows.map(e => e.eventId)).size, 3);
    assert.equal(rows.filter(e => e.failed && e.isVerify && e.stepIdx === 11).length, 1);
    await forbid(f);
  });

  for (const fail of [true, false]) {
    const expected = fail ? "failed" : "insufficient_evidence";
    test("hardening torn log and pending results remain " + expected + " with late pass and " + mode, async () => {
      const f = fixture();
      await delayed(f, step, fail);
      const partial = '{"kind":"cmd","terminal":';
      fs.appendFileSync(f.log, partial);
      await brake(f, expected);
      assert.ok(read(f.log).includes(partial), "damaged original was silently discarded");
      await forbid(f);
    });
  }
}

test("hardening torn line cannot swallow the next failing verification", async () => {
  const f = fixture();
  await f.invoke();
  await f.post(10, "edit_file", await f.edit(2), "Successfully edited value.mjs");
  const partial = '{"kind":"cmd","terminal":';
  fs.appendFileSync(f.log, partial);
  await f.post(11, "run_command", f.cmd, f.verify(1));
  const rows = read(f.log).trim().split(/\r?\n/);
  assert.equal(rows[1], partial);
  const last = JSON.parse(rows[2]);
  assert.ok(last.stepIdx === 11 && last.isVerify && last.failed);
  await brake(f, "failed");
});

test("hardening a late unindexed pass cannot cover a real edit and a fresh run can", async () => {
  const f = fixture();
  await f.invoke();
  const old = f.verify(0);
  const edit = await f.edit(2);
  // Force the old success to acquire a later callback timestamp.
  await withParentLock(f, async () => {
    await f.post(10, "edit_file", edit, "Successfully edited value.mjs");
    await f.post(undefined, "run_command", f.cmd, old);
  });
  await brake(f, "insufficient_evidence");
  await f.post(12, "edit_file", await f.edit(1), "Successfully edited value.mjs");
  await f.post(13, "run_command", f.cmd, f.verify(0));
  assert.equal((await f.stop(4)).decision, "allow");
  assert.equal(json(f.snapshot).lastStopOutcome.verificationStatus, "passed");
});

test("hardening rollback preflight sees a failed native callback hidden from legacy Stop", async () => {
  for (const [input, expected] of [["完成验证", "allow"], ["修复脚本问题并运行测试", "continue"]]) {
    const f = fixture();
    const root = path.dirname(f.config);
    await f.invoke(input);
    await f.post(2, "run_command", f.cmd, f.verify(0));
    assert.equal(checkCopy(root).ok, true);
    await withParentLock(f, () => f.post(3, "run_command", f.cmd, "Command exited with code 1.\nAssertionError"));
    assert.deepEqual(readEvents(root, "main", { compact: false }).map(e => e.failed), [false]);
    assert.ok(checkCopy(root).issues.some(i => i.reason === "pending"));
    assert.equal((await f.stop(1)).decision, expected, input);
    assert.equal(json(f.snapshot).lastStopOutcome.verificationStatus, "failed");
    assert.deepEqual(readEvents(root, "main", { compact: false }).map(e => e.failed), [false, true]);
    assert.ok(checkCopy(root).issues.some(i => i.reason === "native-receipt"));
  }
});

test("hardening a model limit outlives lock contention but expires at the next user turn", async () => {
  const f = fixture();
  await f.invoke("检查项目");
  const fast = { TypeName: "self", Model: "flash", Prompt: "inspect" };
  await withParentLock(f, async () => {
    assert.equal((await f.pre("invoke_subagent", fast, { lastUserInput: "禁止模型降级" })).decision, "deny");
  });
  assert.equal((await f.pre("invoke_subagent", fast)).decision, "deny");
  assert.equal((await f.pre("invoke_subagent", worker)).decision, "allow");
  assert.equal((await f.pre("invoke_subagent", { ...worker, Model: "flash" })).decision, "deny");
  assert.equal(read(f.snapshot).includes("禁止模型降级"), false);
  await f.invoke("使用轻量模型处理新任务", 5);
  assert.equal((await f.pre("invoke_subagent", fast)).decision, "allow");
});

test("hardening a direct ban held behind a busy lock survives a new process and is releasable", async () => {
  const f = fixture();
  await f.invoke("允许调用子智能体");
  await withParentLock(f, async () => {
    assert.equal((await f.pre("send_message", message, { lastUserInput: request })).decision, "deny");
  });
  assert.ok(checkCopy(path.dirname(f.config)).issues.some(i => i.reason === "pending"));
  await forbid(f);
  assert.equal((await f.pre("send_message", message, { lastUserInput: "现在允许调用子智能体" })).decision, "allow");
  assert.equal((await f.pre("invoke_subagent", worker)).decision, "allow");
});

test("hardening the actual MCP pipe drains every response before EOF, including the trailing request", async () => {
  const env = isolated(fs.mkdtempSync(path.join(scratch, "m-")));
  const [exe, args] = engine === "node"
    ? [process.execPath, [path.join(repo, "mcp/server.mjs"), "--sandbox-tmp"]]
    : [binary, ["mcp", "--sandbox-tmp"]];
  const count = 20;
  const messages = Array.from({ length: count }, (_, id) =>
    JSON.stringify({ jsonrpc: "2.0", id, method: id % 2 === 0 ? "tools/list" : "ping" }));
  const session = run(exe, args, { env, cwd: env.HOME, timeout: 15_000,
    maxBuffer: 2 << 20, encoding: "utf8", windowsHide: true });
  session.child.stdin.end(messages.join("\n"));
  const { stdout, stderr } = await session;
  assert.equal(stderr, "");
  assert.ok(Buffer.byteLength(stdout) > 64 * 1024);
  const replies = stdout.trimEnd().split("\n").map(line => JSON.parse(line));
  assert.equal(replies.length, count);
  for (const [id, reply] of replies.entries()) {
    assert.equal(reply.id, id);
    assert.equal(reply.jsonrpc, "2.0");
    if (id % 2 === 0) assert.equal(reply.result.tools.length, 5);
    else assert.deepEqual(reply.result, {});
  }
});
