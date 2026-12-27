// Package tests use the installed command strings and CLI shims, not the
// test driver. The nested shell has no Node, Python or developer tools on PATH.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { readReleaseArchive } from "../../sidecars/panel/update-archive.mjs";
import { buildCandidates } from "./bundle.mjs";
import { current, native, json, temporary, isolate, repo, win } from "./fixture.mjs";

const cli = "skills/agy-cmd/scripts/setup-auto-router.mjs";
const ps = win ? path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe") : "";
function invoke(file, args, options, code = 0) {
  // Windows runners can spend over 30 seconds launching a cold PowerShell
  // installer while the other test process builds the platform archives.
  const timeout = file === ps ? 90_000 : 30_000;
  const r = spawnSync(file, args, { windowsHide: true, timeout, encoding: "utf8", ...options });
  if (r.error) throw r.error;
  assert.equal(r.status, code, [file, args, r.stderr, r.stdout].join("\n").slice(0, 1500));
  if (!code) assert.equal(r.stderr, "");
  return r.stdout.trim();
}
function stripped(home) {
  const env = isolate(home);
  env.AGY_CMD_DISABLE_AUTO_UPDATE_CHECK = "1";
  env.AGY_CMD_DISABLE_AUTO_UPDATE_INSTALL = "1";
  if (win) {
    env.PATH = path.join(process.env.SystemRoot, "System32");
  } else {
    const bin = path.join(home, "path");
    fs.mkdirSync(bin);
    for (const name of "sh dirname uname basename awk sed tr chmod mktemp rm cat cp sha256sum shasum unzip wc head".split(" ")) {
      const found = process.env.PATH.split(":").map(d => path.join(d, name)).find(f => fs.existsSync(f));
      if (found) fs.symlinkSync(found, path.join(bin, name));
    }
    env.PATH = bin;
  }
  for (const name of ["node", "python", "python3"]) {
    assert.ok(!env.PATH.split(path.delimiter).some(dir => fs.existsSync(path.join(dir, name + (win ? ".exe" : "")))));
  }
  return env;
}

function install(root, args, opts, code = 0) {
  const file = path.join(root, win ? "install.ps1" : "install.sh");
  return win ? invoke(ps, ["-NoProfile", "-NonInteractive", "-File", file, ...args], opts, code)
    : invoke("/bin/sh", [file, ...args], opts, code);
}

test("native launchers and recovery at actual process boundaries", async t => {
  const dir = temporary(t);
  const output = path.join(dir, "build");
  const report = await buildCandidates({ outDir: output, platforms: [current] });
  const { assetName, sha256 } = report.assets[0];
  const zip = path.join(output, assetName);
  const sums = path.join(output, "SHA256SUMS.txt");
  const files = await readReleaseArchive(fs.readFileSync(zip));

  function fixture() {
    const home = path.join(dir, "用户's $local " + fs.readdirSync(dir).length);
    const source = path.join(home, "source");
    fs.mkdirSync(home);
    const env = stripped(home);
    const cfg = env.ANTIGRAVITY_CONFIG_DIR;
    const slot = path.join(cfg, "plugins/agy-cmd");
    const args = ["--config-dir", cfg, "--state-dir", env.AGY_CMD_STATE_DIR, "--json"];
    const opts = { cwd: home, env };
    for (const [rel, bytes] of files) {
      const dest = path.join(source, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, bytes, { mode: rel === native ? 0o755 : 0o644, flag: "wx" });
    }
    const run = (root, flags, status = 0) => invoke(path.join(root, native), [...flags, ...args], opts, status);
    const admin = (root, flags, status) => JSON.parse(run(root, flags, status));
    const check = () => {
      assert.equal(admin(slot, ["--sync-check"]).ok, true);
      const panel = json(path.join(slot, "sidecars/panel/sidecar.json"));
      assert.equal(panel.command, path.join(slot, native));
      assert.deepEqual(panel.args, ["panel"]);
      assert.equal(panel.ui_config.views[0].entrypoint, "SIDECAR_UI_ENTRYPOINT_AUX_PANE");
      const hooks = json(path.join(slot, "hooks.json"))["agy-cmd-router"];
      assert.equal(Object.keys(hooks).length, 5);
      for (const [name, [group]] of Object.entries(hooks)) {
        const cmd = (group.hooks?.[0] ?? group).command;
        const file = path.join(slot, native);
        const quoted = win ? '"' + file + '"' : "'" + file.replaceAll("'", "'\\''") + "'";
        assert.equal(cmd, quoted + " hook " + name);
      }
      return hooks;
    };
    return { source, home, env, cfg, slot, opts, args, run, admin, check };
  }

  await t.test("an undeclared executable cannot take over portable entrypoints", t => {
    const f = fixture();
    const manifest = "sidecars/panel/bundle-manifest.json";
    fs.copyFileSync(path.join(repo, manifest), path.join(f.source, manifest));
    const py = win ? "python" : "python3";
    const python = execFileSync(py, ["-I", "-c", "import sys;print(sys.executable)"], { encoding: "utf8" }).trim();
    const shim = path.join(f.source, "skills/agy-cmd/scripts/setup_auto_router.py");
    for (const [file, prefix] of [[process.execPath, [path.join(f.source, cli)]], [python, ["-I", "-B", shim]]]) {
      invoke(file, [...prefix, "--tier", ...f.args], f.opts, 1);
    }
    install(f.source, f.args, f.opts, 1);
    assert.equal(fs.existsSync(f.slot), false);
  });

  await t.test("standalone shims require the program recorded at installation", t => {
    const f = fixture();
    const skill = path.join(f.cfg, "skills/agy-cmd");
    assert.equal(f.admin(f.source, ["--install", "--standalone"]).ok, true);
    const py = win ? "python" : "python3";
    const python = execFileSync(py, ["-I", "-c", "import sys;print(sys.executable)"], { encoding: "utf8" }).trim();
    const shims = [[process.execPath, [path.join(skill, "scripts/setup-auto-router.mjs")]],
      [python, ["-I", "-B", path.join(skill, "scripts/setup_auto_router.py")]]];
    for (const [file, prefix] of shims) {
      assert.equal(JSON.parse(invoke(file, [...prefix, "--tier", ...f.args], f.opts)).mode, "standalone");
    }
    const record = path.join(f.cfg, ".agy-cmd-standalone-files.json");
    fs.writeFileSync(record, JSON.stringify({ ...json(record), [native]: "a".repeat(64) }));
    for (const [file, prefix] of shims) invoke(file, [...prefix, "--tier", ...f.args], f.opts, 1);
  });

  await t.test("local setup, self repair and two-configuration migration need no interpreter", t => {
    const f = fixture();
    const text = install(f.source, ["--plan-tier", "paid", ...f.args], f.opts);
    assert.equal(JSON.parse(text).ok, true);
    f.check();
    assert.equal(f.admin(f.slot, ["--tier"]).planTier, "paid");
    assert.equal(JSON.parse(install(f.slot, f.args, f.opts)).ok, true);
    const other = path.join(f.home, "other");
    const otherSlot = path.join(other, "plugins/agy-cmd");
    const env = { ...f.env, AGY_CMD_PLUGINS_DIR: path.join(other, "plugins") };
    const text2 = install(f.slot, ["--config-dir", other, "--json"], { ...f.opts, env });
    assert.equal(JSON.parse(text2).ok, true);
    assert.equal(json(path.join(otherSlot, "sidecars/panel/sidecar.json")).command, path.join(otherSlot, native));
    f.check();
  });

  await t.test("installer validates checksums and hashes before activation, even from the extracted directory", t => {
    const f = fixture();
    const bad = "0".repeat(64);
    for (const validation of [[], ["--sha256", bad]]) {
      install(f.source, ["--archive", zip, ...validation, ...f.args], f.opts, 1);
      assert.ok(!fs.existsSync(f.slot));
      assert.ok(!fs.existsSync(f.cfg));
    }
    const text = install(f.source, ["--archive", zip, "--checksums", sums, ...f.args], f.opts);
    assert.equal(JSON.parse(text).ok, true);
    f.check();
    assert.equal(JSON.parse(install(f.slot, ["--archive", zip, "--sha256", sha256, ...f.args], f.opts)).ok, true);
    f.check();
  });

  await t.test("offline external installer starts a verified platform ZIP with no Node", t => {
    const f = fixture();
    install(repo, ["--archive", zip, "--sha256", "1".repeat(64), ...f.args], f.opts, 1);
    assert.equal(fs.existsSync(f.slot), false);
    const text = install(repo, ["--archive", zip, "--checksums", sums, ...f.args], f.opts);
    assert.equal(JSON.parse(text).ok, true);
    f.check();
  });

  await t.test("remote bootstrap uses a matching checksum-listed native artifact without Node", t => {
    const f = fixture();
    const name = win ? "install.ps1" : "install.sh";
    const download = path.join(f.home, "release");
    const tag = "v" + report.version;
    fs.mkdirSync(download);
    fs.copyFileSync(zip, path.join(download, assetName));
    const list = path.join(download, "SHA256SUMS.txt");
    fs.writeFileSync(list, "\ufeff" + sha256.toUpperCase() + "  *" + assetName + "\r\n");
    // Replace only the network transport. Keep the unaltered version parser,
    // platform selection, checksum checks, extraction and child process.
    const original = fs.readFileSync(path.join(repo, name), "utf8").replaceAll("\r\n", "\n");
    const fixtureScript = win ? original.replace(/function Download-HttpsFile\([^\n]+\n[\s\S]*?\n\}/, match =>
      match.split("\n")[0] + '\n  if (-not $Url.StartsWith($env:EXPECTED_URL)) { throw "unexpected URL" }' +
      '\n  [IO.File]::Copy((Join-Path $env:FIXTURE_RELEASE ([IO.Path]::GetFileName($Url))), $OutFile)\n}') :
      original.replace(/download_file\(\) \{[\s\S]*?\n\}/, () =>
        'download_file() {\n  case "$1" in "$EXPECTED_URL"*) ;; *) exit 97 ;; esac\n  cp "$FIXTURE_RELEASE/${1##*/}" "$2"\n}');
    assert.notEqual(fixtureScript, original);
    assert.ok(!fixtureScript.includes(win ? "HttpWebRequest" : "curl -fsSL --proto"));
    fs.writeFileSync(path.join(f.home, name), fixtureScript, { mode: 0o700 });
    const opts = { ...f.opts, env: { ...f.env, FIXTURE_RELEASE: download,
      EXPECTED_URL: "https://github.com/zou172866/Antigravity-agy-cmd/releases/download/" + tag + "/" } };
    install(f.home, ["--version", tag, "--sha256", "0".repeat(64), ...f.args], opts, 1);
    assert.equal(fs.existsSync(f.cfg), false);
    const result = install(f.home, ["--version", tag, ...f.args], opts);
    assert.equal(JSON.parse(result.split("\n").at(-1)).ok, true);
    f.check();
    fs.appendFileSync(list, "0".repeat(64) + "  " + assetName + "\n");
    install(f.home, ["--version", tag, ...f.args], opts, 1);
    f.check();
  });

  await t.test("installed hooks survive both host shells, foreign cwd, updates and invalid dev root", t => {
    const f = fixture();
    assert.equal(f.admin(f.source, ["--install"]).ok, true);
    const hooks = f.check();
    const input = JSON.stringify({ conversationId: "trusted", lastUserInput: "修复测试", initialNumSteps: 1,
      terminationReason: "NO_TOOL_CALL", fullyIdle: true, toolCall: { name: "run_command",
        args: { CommandLine: "npm test || true" } }, toolResponse: "Command exited with code 1." });
    const raw = (cmd, env) => JSON.parse(invoke(win ? process.env.ComSpec : "/bin/sh",
      win ? ["/c", cmd] : ["-c", cmd], { ...f.opts, env, input, windowsVerbatimArguments: win }));
    const log = path.join(f.env.AGY_CMD_STATE_DIR, "hook-bootstrap.log");
    const marker = path.join(f.slot, ".update-in-progress");
    const command = name => (hooks[name][0].hooks?.[0] ?? hooks[name][0]).command;
    for (const name of Object.keys(hooks)) {
      const cmd = command(name);
      assert.ok(cmd.length < 300, cmd);
      for (const response of [raw(cmd, f.env), JSON.parse(invoke(cmd, [], { ...f.opts, input, shell: true }))]) {
        assert.equal(typeof response, "object");
        if (name === "PreToolUse") assert.equal(response.decision, "deny");
      }
    }
    assert.ok(fs.existsSync(path.join(f.env.AGY_CMD_STATE_DIR, "sessions/trusted.events.jsonl")));
    assert.ok(!fs.existsSync(log));
    fs.writeFileSync(marker, JSON.stringify({ pid: process.pid, phase: "replacing" }));
    for (const name of Object.keys(hooks)) {
      assert.deepEqual(raw(command(name), f.env), ["PreToolUse", "Stop"].includes(name) ? { decision: "allow" } : {});
    }
    const rows = fs.readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
    assert.deepEqual(rows.map(r => r.hook), Object.keys(hooks));
    assert.ok(rows.every(r => r.reason === "update_in_progress"));
    fs.unlinkSync(marker);
    const badEnv = { ...f.env, AGY_CMD_DEV_ROOT: path.join(f.home, "missing") };
    assert.deepEqual(raw(command("PreToolUse"), badEnv), { decision: "allow" });
    assert.ok(fs.readFileSync(log, "utf8").includes("invalid_dev_root"));
  });

  await t.test("standalone CLI, skill and MCP guide remain usable after extraction is removed", t => {
    const f = fixture();
    const standalone = path.join(f.cfg, "skills/agy-cmd");
    const flags = ["--install", "--standalone", "--plan-tier", "paid"];
    assert.equal(f.admin(f.source, flags).mode, "standalone");
    assert.equal(f.admin(f.source, ["--sync-check", "--standalone"]).ok, true);
    const copied = path.join(standalone, native);
    assert.ok(fs.existsSync(copied));
    fs.renameSync(f.source, path.join(f.home, "unavailable"));
    assert.equal(f.admin(standalone, ["--tier"]).planTier, "paid");
    assert.equal(f.admin(standalone, ["--install", "--standalone"]).ok, true);
    assert.equal(f.admin(standalone, ["--sync-check", "--standalone"]).ok, true);
    for (const file of ["SKILL.md", "references/cli-config.md"]) {
      const text = fs.readFileSync(path.join(standalone, file), "utf8");
      assert.ok(text.includes("./" + native + " --tier --json"), file);
      assert.ok(!text.includes("node scripts/setup-auto-router.mjs"), file);
    }
    const request = { id: 1, jsonrpc: "2.0", method: "tools/call",
      params: { name: "cmd_route_guide", arguments: { topic: "cli-config", maxChars: 12000 } } };
    const reply = JSON.parse(invoke(copied, ["mcp"], { ...f.opts, input: JSON.stringify(request) + "\n" }));
    assert.ok(reply.result.structuredContent.content.includes("./" + native + " --tier --json"));
    assert.equal(fs.existsSync(f.slot), false);
    const source = path.join(f.home, "unavailable");
    fs.writeFileSync(path.join(standalone, "my-own.md"), "keep");
    assert.equal(f.admin(source, ["--install"]).mode, "plugin");
    f.check();
    assert.ok(!fs.existsSync(standalone));
    const backups = path.join(f.cfg, "backups");
    const backup = path.join(backups, fs.readdirSync(backups).find(d => d.startsWith("agy-cmd-legacy-skill-")));
    assert.equal(fs.readFileSync(path.join(backup, "my-own.md"), "utf8"), "keep");
    assert.equal(fs.existsSync(path.join(backup, native)), false);
  });

  await t.test("a running standalone installer migrates its own directory to a full verified package", t => {
    const f = fixture();
    const skill = path.join(f.cfg, "skills/agy-cmd");
    assert.equal(f.admin(f.source, ["--install", "--standalone", "--plan-tier", "paid"]).ok, true);
    fs.renameSync(f.source, path.join(f.home, "gone"));
    fs.writeFileSync(path.join(skill, "user-notes.md"), "keep");
    const r = f.admin(skill, ["installer", "--archive", zip, "--sha256", sha256]);
    assert.equal(r.mode, "plugin");
    f.check();
    assert.equal(f.admin(f.slot, ["--tier"]).planTier, "paid");
    assert.equal(fs.existsSync(path.join(skill, "SKILL.md")), false);
    const backups = path.join(f.cfg, "backups");
    const backup = path.join(backups, fs.readdirSync(backups).find(d => d.startsWith("agy-cmd-legacy-skill-")));
    assert.equal(fs.readFileSync(path.join(backup, "user-notes.md"), "utf8"), "keep");
  });

  await t.test("renamed executable and portable setup cannot downgrade a standalone skill", t => {
    const f = fixture();
    const skill = path.join(f.cfg, "skills/agy-cmd");
    assert.equal(f.admin(f.source, ["--install", "--standalone"]).ok, true);
    const before = fs.readFileSync(path.join(skill, "SKILL.md"));
    const renamed = path.join(f.home, win ? "renamed.exe" : "renamed");
    fs.copyFileSync(path.join(f.source, native), renamed);
    for (const [file, prefix] of [[renamed, []], [process.execPath, [path.join(repo, cli)]]]) {
      invoke(file, [...prefix, "--install", "--standalone", ...f.args], f.opts, 2);
      assert.ok(fs.existsSync(path.join(skill, native)));
      assert.ok(before.equals(fs.readFileSync(path.join(skill, "SKILL.md"))));
    }
  });

  await t.test("legacy CLI names hand control to Go and never silently repin a broken slot", t => {
    const f = fixture();
    const script = path.join(f.source, cli);
    assert.equal(JSON.parse(invoke(process.execPath, [script, "--install", ...f.args], f.opts)).ok, true);
    f.check();
    const py = win ? "python" : "python3";
    const python = execFileSync(py, ["-I", "-c", "import sys;print(sys.executable)"], { encoding: "utf8" }).trim();
    const shim = path.join(f.slot, "skills/agy-cmd/scripts/setup_auto_router.py");
    const tier = invoke(python, ["-I", "-B", shim, "--tier", ...f.args], f.opts);
    assert.deepEqual(JSON.parse(tier), f.admin(f.slot, ["--tier"]));
    const hooks = path.join(f.slot, "hooks.json");
    const initial = fs.readFileSync(hooks);
    const binary = path.join(f.slot, native);
    fs.renameSync(binary, binary + ".gone");
    for (const [file, args] of [[process.execPath, [path.join(f.slot, cli)]], [python, ["-I", "-B", shim]]]) {
      invoke(file, [...args, "--install", ...f.args], f.opts, 1);
      assert.ok(initial.equals(fs.readFileSync(hooks)));
    }
    // A portable source from this development tree must not replace a native slot.
    invoke(process.execPath, [path.join(repo, cli), "--install", ...f.args], f.opts, 2);
    assert.ok(initial.equals(fs.readFileSync(hooks)));
  });

  await t.test("copyable native UI advice runs in the platform shell", t => {
    const f = fixture();
    assert.ok(f.admin(f.source, ["--install"]).ok);
    const reply = JSON.parse(invoke(path.join(f.slot, native), ["hook", "SessionStart"], {
      ...f.opts, input: JSON.stringify({ conversationId: "first", hostSurface: "cli" })
    }));
    const hint = reply.injectSteps[0].systemMessage.systemMessage;
    const cmd = hint.split(String.fromCharCode(96)).find(part => part.endsWith(" --status"));
    const target = path.join(f.slot, native);
    const quoted = win ? "& '" + target.replaceAll("'", "''") + "'" :
      '"' + target.replace(/["$\\\x60]/g, ch => "\\" + ch) + '"';
    assert.equal(cmd, quoted + " --status", hint);
    const result = win ? invoke(ps, ["-NoProfile", "-NonInteractive", "-EncodedCommand",
      Buffer.from(cmd + " --json", "utf16le").toString("base64")], f.opts) :
      invoke("/bin/sh", ["-c", cmd + " --json"], f.opts);
    assert.equal(JSON.parse(result).ok, true);
  });
});
