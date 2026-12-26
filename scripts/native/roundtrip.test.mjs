// Requires local v2.18.4 Git history. Every install and backup stays under
// a disposable HOME. Only the fixture runs commands from the installed files.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { readReleaseArchive } from "../../sidecars/panel/update-archive.mjs";
import { buildCandidates } from "./bundle.mjs";
import { current, digest, isolate, json, native, repo, temporary } from "./fixture.mjs";
import { checkCopy } from "./rollback-check.mjs";

const baseline = "ddbe384e6375f02a12e586a4775db5b0f11c63b9";

test("v2.18.4 → native → restored v2.18.4 → native retains live session and settings", async t => {
  const dir = temporary(t);
  const home = path.join(dir, "测试 home");
  fs.mkdirSync(home);
  const env = { ...isolate(home), AGY_CMD_DISABLE_AUTO_UPDATE_CHECK: "1", AGY_CMD_DISABLE_AUTO_UPDATE_INSTALL: "1" };
  const opts = { cwd: home, env, windowsHide: true, timeout: 30000 };
  const cfg = env.ANTIGRAVITY_CONFIG_DIR;
  const state = env.AGY_CMD_STATE_DIR;
  const slot = path.join(cfg, "plugins/agy-cmd");
  const old = path.join(dir, "old");
  const previous = path.join(dir, "before-upgrade");
  const script = path.join("skills", "agy-cmd", "scripts", "setup-auto-router.mjs");
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { ...opts, maxBuffer: 16 << 20 });
  assert.equal(git("rev-parse", "v2.18.4^{commit}").toString().trim(), baseline);
  const files = await readReleaseArchive(git("archive", "--format=zip", "--prefix=agy-cmd-v2.18.4/", baseline));
  for (const [name, data] of files) {
    const target = path.join(old, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data, { flag: "wx" });
  }

  const outDir = path.join(dir, "build");
  const { assets: [asset], version } = await buildCandidates({ outDir, platforms: [current] });
  const archive = path.join(outDir, asset.assetName);
  const bytes = fs.readFileSync(archive);
  assert.equal(digest(bytes), asset.sha256);
  const program = (await readReleaseArchive(bytes)).get(native);
  const installer = path.join(dir, path.basename(native));
  fs.writeFileSync(installer, program, { mode: 0o700, flag: "wx" });
  const admin = (file, ...args) => {
    const raw = execFileSync(file, [...args, "--config-dir", cfg, "--state-dir", state, "--json"], opts);
    assert.equal(JSON.parse(raw).ok, true);
  };
  const upgrade = () => admin(installer, "installer", "--archive", archive, "--sha256", asset.sha256);
  const hook = (name, payload) => {
    const [group] = json(path.join(slot, "hooks.json"))["agy-cmd-router"][name];
    const { command } = group.hooks?.[0] ?? group;
    assert.ok(command.includes(slot));
    const input = JSON.stringify({ conversationId: "main", cwd: home, workspacePaths: [home], ...payload });
    const r = spawnSync(command, { ...opts, shell: true, input, encoding: "utf8" });
    assert.equal(r.status, 0, r.error?.message || r.stderr);
    assert.equal(r.stderr, "");
    return JSON.parse(r.stdout);
  };

  const sibling = path.join(cfg, "plugins/agy-dart/plugin.json");
  const local = path.join(slot, "rules/personal.local.md");
  fs.mkdirSync(path.dirname(sibling), { recursive: true });
  fs.writeFileSync(sibling, '{"name":"agy-dart"}');
  fs.writeFileSync(path.join(cfg, "config.json"), '{"plugins":{"agy-dart":{"enabled":true}}}');
  admin(process.execPath, path.join(old, script), "--install", "--auto-retry", "5");
  fs.writeFileSync(local, "保留此规则\n");
  hook("PreInvocation", { invocationNum: 0, initialNumSteps: 1, lastUserInput: "修复测试，禁止调用子智能体" });
  const verify = (go, max) => {
    assert.equal(json(path.join(slot, "plugin.json")).version, go ? version : "2.18.4");
    assert.equal(fs.existsSync(path.join(slot, native)), go);
    if (go) assert.deepEqual(fs.readFileSync(path.join(slot, native)), program);
    else assert.deepEqual(fs.readFileSync(path.join(slot, script)), files.get(script.split(path.sep).join("/")));
    assert.equal(json(path.join(state, "settings.json")).autoRetryMax, max);
    assert.equal(json(path.join(state, "sessions/main.state.json")).sessionForbidsSubagents, true);
    const result = hook("PreToolUse", { toolCall: { name: "invoke_subagent", args: { TypeName: "research", Prompt: "inspect" } } });
    assert.equal(result.decision, "deny");
    assert.match(result.reason, /禁止子智能体/);
    assert.equal(fs.readFileSync(local, "utf8"), "保留此规则\n");
    assert.equal(fs.readFileSync(sibling, "utf8"), '{"name":"agy-dart"}');
    assert.equal(json(path.join(cfg, "config.json")).plugins["agy-dart"].enabled, true);
  };
  verify(false, 5);
  fs.cpSync(slot, previous, { recursive: true });
  upgrade();
  verify(true, 5);
  admin(path.join(slot, native), "--auto-retry", "7");
  hook("PostToolUse", {
    stepIdx: 2, toolCall: { name: "run_command", args: { CommandLine: "npm test", Cwd: home } },
    toolResponse: "Command exited with code 1.\nFAILED check.test.js"
  });
  const log = path.join(state, "sessions/main.events.jsonl");
  const failure = fs.readFileSync(log, "utf8");
  assert.equal(JSON.parse(failure).failed, true);

  // Never restore older code over unhandled state. The fixture has no
  // concurrent writers and retains both generations outside the plugin slot.
  const restore = copy => {
    const check = checkCopy(copy);
    assert.equal(check.ok, true, JSON.stringify(check.issues));
    fs.renameSync(slot, path.join(dir, "native-backup"));
    fs.cpSync(previous, slot, { recursive: true });
  };
  const unsafe = path.join(dir, "pending-copy");
  fs.cpSync(state, unsafe, { recursive: true });
  fs.mkdirSync(path.join(unsafe, "sessions/main.pending"), { recursive: true });
  fs.writeFileSync(path.join(unsafe, "sessions/main.pending/failed.jsonl"), failure);
  assert.throws(() => restore(unsafe), /"reason":"pending"/);
  verify(true, 7);
  const safe = path.join(dir, "state-backup");
  fs.cpSync(state, safe, { recursive: true });
  restore(safe);
  verify(false, 7);
  hook("Stop", { terminationReason: "NO_TOOL_CALL", fullyIdle: true });
  const outcome = () => json(path.join(state, "sessions/main.state.json")).lastStopOutcome.verificationStatus;
  assert.equal(outcome(), "failed");
  admin(process.execPath, path.join(slot, script), "--auto-retry", "4");
  upgrade();
  verify(true, 4);
  assert.equal(outcome(), "failed");
  assert.equal(fs.readFileSync(log, "utf8"), failure);
});
