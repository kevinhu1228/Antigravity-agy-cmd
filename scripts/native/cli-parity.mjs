// Development only: node scripts/native/cli-parity.mjs
// Windows: use a short TEMP; the original suite caps pinned hooks at 2 KiB.
// Optional AGY_CMD_ACCEPTANCE_BIN supplies an absolute development binary.
// Replay the unmodified setup-cli suite twice. Only the direct MJS CLI
// subprocess changes. Python, offline installers, tag updaters, in-process
// JS exports, archive fixtures and every assertion remain the originals.
import assert from "node:assert/strict";
import childProcess, { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(import.meta.url);
const repo = path.resolve(path.dirname(here), "../..");
const suite = path.join(repo, "test/setup-cli.test.mjs");
const entry = path.join("skills", "agy-cmd", "scripts", "setup-auto-router.mjs");
const win = process.platform === "win32";

function intercept(log, binary) {
  delete process.env.AGY_CMD_CLI_TRACE;
  delete process.env.AGY_CMD_ACCEPTANCE_BIN;
  const original = spawnSync;
  const tmp = os.tmpdir() + path.sep;
  childProcess.spawnSync = function (file, args, options) {
    if (!Array.isArray(args) || typeof args[0] !== "string") return original(...arguments);
    const script = args[0];
    const call = file === process.execPath && path.basename(script) === path.basename(entry);
    if (!call) {
      const result = original(...arguments);
      let kind = "probe";
      if (script === "-B" && args[1]?.endsWith("setup_auto_router.py")) kind = "python-shim";
      else if (file === "git") kind = "git";
      else if (args.some(a => /(?:^|[/\\])install\.(ps1|sh)$/.test(a))) kind = "installer";
      else if (file === process.execPath && args[1]?.startsWith("--zip=")) kind = "extractor";
      fs.appendFileSync(log, JSON.stringify({ kind }) + "\n");
      return result;
    }
    assert.ok(script === path.join(repo, entry) || script.startsWith(tmp));
    assert.ok(fs.statSync(script).isFile());
    const bundle = script.endsWith(path.sep + entry);
    const root = path.resolve(path.dirname(script), bundle ? "../../.." : "..");
    const source = root === repo ? "checkout" : !bundle ? "scriptOnly"
      : path.basename(path.dirname(root)) === "plugins" ? "installed" : "standalone";
    const argv = args.slice(1);
    for (const [i, flag] of argv.entries()) {
      if (flag === "--config-dir" || flag === "--state-dir") {
        const dir = argv[i + 1]; // the suite also supplies missing values and another flag
        if (dir && !dir.startsWith("--")) assert.ok(path.resolve(dir).startsWith(tmp));
      }
    }
    const result = binary ? original(binary, argv, {
      ...options, env: { ...(options.env ?? process.env), AGY_CMD_DEV_ROOT: root }
    }) : original(...arguments);
    // Only the trace omits each test's random temporary directory name.
    const input = argv.map(a => a.startsWith(tmp) ? path.relative(tmp, a).split(path.sep).slice(1).join("/") : a);
    fs.appendFileSync(log, JSON.stringify({ kind: "cli", source, input, status: result.status }) + "\n");
    return result;
  };
  syncBuiltinESMExports();
}

function isolated(home) {
  const env = { GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" };
  for (const key of ["PATHEXT", "SystemRoot", "ComSpec", "WINDIR"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  for (const key of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR", "XDG_CONFIG_HOME", "GH_CONFIG_DIR"]) {
    env[key] = home;
  }
  // Prevent real CLI auth probes without changing the suite's mock probes.
  if (win) {
    const exts = (env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";");
    env.PATH = process.env.PATH.split(path.delimiter)
      .filter(dir => dir && !exts.some(ext => fs.existsSync(path.join(dir, "gh" + ext)))).join(path.delimiter);
  } else {
    fs.writeFileSync(path.join(home, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    env.PATH = home + path.delimiter + process.env.PATH;
  }
  return env;
}

function replay(scratch, engine, binary = "") {
  const home = path.join(scratch, engine + "-cli"); // Go may already own APPDATA/go.
  fs.mkdirSync(home);
  const log = path.join(home, "calls.jsonl");
  console.log(`\n=== setup-cli: ${engine} ===`);
  // --import applies only to this test runner. Never propagate NODE_OPTIONS.
  const result = spawnSync(process.execPath, ["--import", import.meta.url, "--test", "--test-reporter=spec", suite], {
    cwd: repo, windowsHide: true, stdio: "inherit",
    env: { ...isolated(home), AGY_CMD_CLI_TRACE: log, AGY_CMD_ACCEPTANCE_BIN: binary }
  });
  if (result.error) throw result.error;
  const calls = fs.readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const cli = calls.filter(c => c.kind === "cli");
  const counts = {};
  for (const { kind, source } of calls) counts[source || kind] = (counts[source || kind] || 0) + 1;
  const flags = new Set(cli.flatMap(c => c.input).filter(a => a.startsWith("--") && !["--nonexistent-flag", "--unknown"].includes(a)));
  const exits = {};
  for (const { status } of cli) exits[status] = (exits[status] || 0) + 1;
  console.log(JSON.stringify({ engine, direct: cli.length, counts, flags: [...flags].sort(), exits }));
  if (result.status !== 0) process.exitCode = 1;
  else assert.equal(flags.size, 34, "expected 30 baseline flags plus --confirm-requirements, --external-review, --external-reviewer, and --external-review-effort");
  return cli;
}

function main(scratch) {
  const binary = path.join(scratch, win ? "agy-cmd.exe" : "agy-cmd");
  const supplied = process.env.AGY_CMD_ACCEPTANCE_BIN;
  if (supplied) {
    assert.ok(path.isAbsolute(supplied) && fs.statSync(supplied).isFile());
    fs.copyFileSync(supplied, binary);
  } else {
    const env = { ...isolated(scratch), GOCACHE: path.join(scratch, "cache"), GOPATH: path.join(scratch, "gopath"),
      CGO_ENABLED: "0", GOENV: "off", GOWORK: "off", GOPROXY: "off", GOTOOLCHAIN: "local", GOTELEMETRY: "off" };
    execFileSync("go", ["build", "-trimpath", "-buildvcs=false", "-o", binary, "./cmd/agy-cmd"],
      { cwd: repo, env, windowsHide: true, stdio: ["ignore", "ignore", "inherit"] });
  }
  const node = replay(scratch, "node");
  const go = replay(scratch, "go", binary);
  if (process.exitCode) return;
  assert.equal(go.length, node.length, "direct CLI invocation count changed");
  for (const [i, call] of go.entries()) {
    assert.deepEqual(call, node[i], `call ${i + 1}: CLI arguments, source layout or exit code changed`);
  }
  assert.deepEqual([...new Set(go.map(c => c.status))].sort(), [0, 1, 2, 3]);
  console.log(`Matched ${go.length} direct CLI calls. Nested installer and Python processes use the original scripts.`);
}

if (process.argv[1] === suite && process.env.AGY_CMD_CLI_TRACE) {
  intercept(process.env.AGY_CMD_CLI_TRACE, process.env.AGY_CMD_ACCEPTANCE_BIN);
} else if (process.argv[1] === here) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "cli-"));
  try { main(scratch); }
  finally { fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 4 }); }
}
