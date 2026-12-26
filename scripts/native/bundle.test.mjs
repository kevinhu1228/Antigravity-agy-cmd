// Development only. Run explicitly with node --test scripts/native/bundle.test.mjs.
// Every native command receives a disposable HOME, plugin slot, config and state.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { readReleaseArchive } from "../../sidecars/panel/update-archive.mjs";
import { buildCandidates, targets } from "./bundle.mjs";

import { repo, current, native, digest, json, temporary, isolate } from "./fixture.mjs";

test("hook dependencies avoid the server and process launcher on all release targets", t => {
  const isolated = temporary(t);
  for (const target of targets) {
    const [GOOS, GOARCH] = target.split("-");
    const env = { ...isolate(isolated), GOOS, GOARCH, CGO_ENABLED: "0", GOPROXY: "off",
      GOTOOLCHAIN: "local", GOENV: "off", GOWORK: "off", GOTELEMETRY: "off" };
    const deps = execFileSync("go", ["list", "-deps", "./internal/hook"], {
      env, cwd: repo, encoding: "utf8", windowsHide: true
    }).trim().split(/\r?\n/);
    assert.ok(deps.some(p => p.endsWith("/internal/hook")));
    assert.deepEqual(deps.filter(p => p === "net/http" || p === "os/exec" ||
      /\/internal\/(?:panel|admin|mcp|update)$/.test(p)), [], target);
  }
});

test("candidate output must be a fresh explicit directory and a known platform", async t => {
  const dir = temporary(t);
  const output = path.join(dir, "output");
  const sentinel = path.join(dir, "keep.txt");
  fs.writeFileSync(sentinel, "unchanged");
  await assert.rejects(buildCandidates({}), /absolute/i);
  await assert.rejects(buildCandidates({ outDir: "local" }), /absolute/i);
  await assert.rejects(buildCandidates({ outDir: dir }), /exist/i);
  await assert.rejects(buildCandidates({ outDir: output, platforms: ["linux-other"] }), /target/i);
  await assert.rejects(buildCandidates({ outDir: output, platforms: [] }), /target/i);
  await assert.rejects(buildCandidates({ outDir: output, platforms: [current, current] }), /target/i);
  assert.equal(fs.readFileSync(sentinel, "utf8"), "unchanged");
  assert.equal(fs.existsSync(output), false);
});

test("six reproducible native candidates preserve the portable package and ship a single matching executable", async t => {
  const dir = temporary(t);
  const first = path.join(dir, "first");
  const second = path.join(dir, "second");
  const a = await buildCandidates({ outDir: first });
  const b = await buildCandidates({ outDir: second });
  assert.deepEqual(a, b);
  assert.equal(a.version, json(path.join(repo, "plugin.json")).version);
  assert.deepEqual(a.assets.map(item => item.target), targets);
  assert.equal(targets.length, 6);
  assert.equal(new Set(a.assets.map(item => item.sha256)).size, 6);
  assert.deepEqual(fs.readdirSync(first).sort(), [...a.assets.map(item => item.assetName), "SHA256SUMS.txt"].sort());
  const sums = fs.readFileSync(path.join(first, "SHA256SUMS.txt"), "utf8");
  for (const item of a.assets) {
    const bytes = fs.readFileSync(path.join(first, item.assetName));
    assert.equal(digest(bytes), item.sha256);
    assert.ok(sums.includes(item.sha256 + "  " + item.assetName + "\n"));
    assert.ok(bytes.length <= 16 << 20 && item.unpackedBytes <= 48 << 20);
    const files = await readReleaseArchive(bytes);
    const binary = "hooks/agy-cmd" + (item.target.startsWith("windows-") ? ".exe" : "");
    assert.deepEqual([...files.keys()].filter(key => /^hooks\/agy-cmd(?:\.exe)?$/i.test(key)), [binary]);
    assert.ok(files.get(binary).length > 1 << 20);
    assert.ok(![...files.keys()].some(p => /^(?:scripts|cmd|internal)\//.test(p)));
    const manifest = JSON.parse(files.get("sidecars/panel/bundle-manifest.json"));
    const original = json(path.join(repo, "sidecars/panel/bundle-manifest.json"));
    original.requiredFiles.push(binary);
    assert.deepEqual(manifest, original);
    for (const name of ["hooks.json", "sidecars/panel/sidecar.json", "sidecars/panel/index.html"]) {
      assert.ok(files.get(name).equals(fs.readFileSync(path.join(repo, name))), name);
    }
  }
  const host = a.assets.find(item => item.target === current);
  assert.ok(host, "native smoke check requires one of the six target architectures");
  const hostZip = path.join(first, host.assetName);
  const source = path.join(dir, "source");
  const home = path.join(dir, "用户 space");
  fs.mkdirSync(home);
  const files = await readReleaseArchive(fs.readFileSync(hostZip));
  for (const [rel, bytes] of files) {
    const dest = path.join(source, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, bytes, { mode: rel === native ? 0o755 : 0o644, flag: "wx" });
  }
  const env = isolate(home);
  const cfg = env.ANTIGRAVITY_CONFIG_DIR;
  const slot = path.join(cfg, "plugins/agy-cmd");
  const neighbor = path.join(cfg, "plugins/agy-dart");
  fs.mkdirSync(neighbor, { recursive: true });
  fs.writeFileSync(path.join(neighbor, "plugin.json"), "sibling");
  fs.writeFileSync(path.join(cfg, "config.json"), JSON.stringify({ plugins: { "agy-dart": { enabled: true } } }));
  const run = (root, args, input) => JSON.parse(execFileSync(path.join(root, native), args, {
    env, cwd: home, input, encoding: "utf8", windowsHide: true, timeout: 30_000
  }));
  const admin = (root, verb) => run(root, [verb, "--config-dir", cfg, "--state-dir", env.AGY_CMD_STATE_DIR, "--json"]);
  // Start with a real portable installation in this fake slot. The original
  // installer reads this checkout and writes only to the isolated fixture.
  const portableCLI = path.join(repo, "skills/agy-cmd/scripts/setup-auto-router.mjs");
  const prior = JSON.parse(execFileSync(process.execPath,
    [portableCLI, "--install", "--config-dir", cfg, "--state-dir", env.AGY_CMD_STATE_DIR, "--json"],
    { env, cwd: home, encoding: "utf8", windowsHide: true, timeout: 30_000 }));
  assert.equal(prior.ok, true);
  assert.equal(fs.existsSync(path.join(slot, native)), false);
  fs.mkdirSync(env.AGY_CMD_STATE_DIR, { recursive: true });
  const history = path.join(env.AGY_CMD_STATE_DIR, "retained-session.json");
  const localRule = path.join(slot, "rules/custom.local.md");
  fs.writeFileSync(history, '{"state":"retained"}');
  fs.writeFileSync(localRule, "local");
  const installed = admin(source, "--install");
  assert.equal(installed.ok, true);
  assert.equal(installed.syncedBundle, true);
  assert.equal(installed.pluginDir, slot);
  assert.equal(admin(slot, "--status").ok, true);
  assert.equal(admin(slot, "--sync-check").ok, true);
  assert.equal(admin(slot, "--install").ok, true);
  assert.equal(fs.readFileSync(path.join(neighbor, "plugin.json"), "utf8"), "sibling");
  assert.equal(json(path.join(cfg, "config.json")).plugins["agy-dart"].enabled, true);
  assert.equal(fs.readFileSync(localRule, "utf8"), "local");
  assert.equal(json(history).state, "retained");
  const hooks = json(path.join(slot, "hooks.json"))["agy-cmd-router"];
  assert.equal(Object.keys(hooks).length, 5);
  for (const [event, [group]] of Object.entries(hooks)) {
    const handler = group.hooks?.[0] ?? group;
    assert.ok(handler.command.includes(path.join(slot, native)) && handler.command.endsWith(" hook " + event));
    const output = run(slot, ["hook", event], JSON.stringify({ conversationId: "isolated-smoke", cwd: home }));
    assert.ok(output && typeof output === "object");
  }
  const panel = json(path.join(slot, "sidecars/panel/sidecar.json"));
  assert.equal(panel.command, path.join(slot, native));
  assert.deepEqual(panel.args, ["panel"]);
  assert.ok(!fs.existsSync(path.join(slot, ".update-in-progress")));

  // Keep the real executable mapped during replacement. The running stdio
  // server must survive, and any deferred Windows cleanup must be recoverable.
  const client = spawn(path.join(slot, native), ["mcp"], { env, cwd: home, windowsHide: true, timeout: 20_000 });
  const completed = once(client, "close");
  const stream = createInterface({ input: client.stdout })[Symbol.asyncIterator]();
  const request = async (id, method) => {
    client.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params: {} }) + "\n");
    const frame = await stream.next();
    assert.equal(frame.done, false);
    const message = JSON.parse(frame.value);
    assert.equal(message.id, id);
    return message.result;
  };
  try {
    assert.equal((await request(1, "initialize")).serverInfo.version, a.version);
    assert.equal(admin(source, "--install").ok, true);
    assert.deepEqual(await request(2, "ping"), {});
    assert.equal(admin(slot, "--status").ok, true);
    const marker = path.join(slot, ".update-in-progress");
    const pending = fs.existsSync(marker) ? json(marker) : null;
    assert.equal(admin(slot, "--install").ok, true);
    assert.deepEqual(await request(3, "ping"), {});
    if (pending) {
      assert.equal(pending.phase, "committed");
      assert.ok(pending.token);
      assert.deepEqual(json(marker), pending, "no-op repin must preserve ownership of a mapped image");
    }
  } finally {
    client.stdin.end();
    const [code] = await completed;
    assert.equal(code, 0);
  }
  assert.equal(admin(slot, "--install").ok, true);
  assert.equal(fs.existsSync(path.join(slot, ".update-in-progress")), false);
  assert.ok(!fs.readdirSync(path.dirname(slot)).some(name => name.startsWith(".agy-cmd-update-")));

  // An interrupted replace left a backup and a partially installed README.
  // The installed executable itself must replay the journal and repin safely.
  const workName = ".agy-cmd-update-candidate";
  const work = path.join(path.dirname(slot), workName);
  fs.mkdirSync(path.join(work, "backup/prev"), { recursive: true });
  const priorReadme = files.get("README.md");
  fs.writeFileSync(path.join(work, "backup/prev/README.md"), priorReadme);
  fs.writeFileSync(path.join(slot, "README.md"), "interrupted write");
  const identity = { schemaVersion: 2, source: "go", token: "test-only",
    previousVersion: a.version, targetVersion: a.version };
  fs.writeFileSync(path.join(work, "journal.json"), JSON.stringify({
    ...identity, freshInstall: false, orderedInstall: ["README.md"], preexistingPaths: ["README.md"], obsoleteFiles: []
  }));
  fs.writeFileSync(path.join(slot, ".update-in-progress"), JSON.stringify({
    ...identity, phase: "recovery", workDirName: workName, journalFile: "journal.json"
  }));
  assert.equal(admin(slot, "--install").recoveredUpdate, "recovered");
  assert.ok(fs.readFileSync(path.join(slot, "README.md")).equals(priorReadme));
  assert.equal(fs.existsSync(work), false);
  assert.equal(fs.existsSync(path.join(slot, ".update-in-progress")), false);
  assert.equal(admin(slot, "--sync-check").ok, true);

  // This test-only transport uses an ephemeral public key and no network.
  const goEnv = { ...env, AGY_CMD_TEST_NATIVE_ZIP: hostZip, AGY_CMD_TEST_NATIVE_SHA256: host.sha256,
    CGO_ENABLED: "0", GOENV: "off", GOWORK: "off", GOTOOLCHAIN: "local", GOPROXY: "off", GOTELEMETRY: "off" };
  for (const key of ["GOCACHE", "GOPATH", "GOROOT"]) if (process.env[key]) goEnv[key] = process.env[key];
  const out = execFileSync("go", ["test", "-tags=nativebundle", "-count=1", "-v", "-run", "^TestNativeCandidateLifecycle$", "./internal/update"], {
    cwd: repo, env: goEnv, encoding: "utf8", windowsHide: true, timeout: 180_000
  });
  assert.match(out, /--- PASS: TestNativeCandidateLifecycle/);
  assert.ok(out.includes(host.sha256));
});
