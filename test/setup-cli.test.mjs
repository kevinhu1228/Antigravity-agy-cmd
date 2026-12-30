import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");
const PY_SCRIPT = path.join(PLUGIN_ROOT, "skills", "agy-cmd", "scripts", "setup_auto_router.py");
const MJS_SCRIPT = path.join(PLUGIN_ROOT, "skills", "agy-cmd", "scripts", "setup-auto-router.mjs");
const PLUGIN_RULE_PATH = path.join(PLUGIN_ROOT, "rules", "AGENTS.md");
const PLUGIN_JSON_PATH = path.join(PLUGIN_ROOT, "plugin.json");
const HOOKS_JSON_PATH = path.join(PLUGIN_ROOT, "hooks.json");
const PACKAGE_JSON_PATH = path.join(PLUGIN_ROOT, "package.json");
const PARITY_SAMPLES_PATH = path.join(PLUGIN_ROOT, "test", "fixtures", "parity-samples.json");

const GITHUB_REPO_URL = "https://github.com/zou172866/Antigravity-agy-cmd";
const GH_STAR_COMMAND = "gh api -X PUT /user/starred/zou172866/Antigravity-agy-cmd";
const UPDATE_MARKER_NAME = ".update-in-progress";
const UPDATE_JOURNAL_NAME = "journal.json";
const UPDATE_WORK_PREFIX = ".agy-cmd-update-";
const STANDALONE_RECEIPT_NAME = ".agy-cmd-standalone-files.json";

function normalizeLf(text) {
  return String(text || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function findPythonBin() {
  const cands = process.platform === "win32" ? ["python", "python3"] : ["python3", "python"];
  for (const bin of cands) {
    const r = spawnSync(bin, ["-B", "-c", "import sys; raise SystemExit(0 if sys.version_info >= (3, 8) else 1)"], {
      stdio: "ignore",
      windowsHide: true
    });
    if (!r.error && r.status === 0) return bin;
  }
  return null;
}

const USE_PYTHON_RUNNER = process.env.AGY_CMD_CLI_RUNNER === "python" || !fs.existsSync(MJS_SCRIPT);
const PYTHON_BIN = findPythonBin();

function resolveCliInvocation(scriptOverride = null, { forcePython = false } = {}) {
  const usePy = forcePython || (scriptOverride ? scriptOverride.endsWith(".py") : USE_PYTHON_RUNNER);
  if (usePy) {
    if (!PYTHON_BIN) throw new Error("Python 3.8+ required when AGY_CMD_CLI_RUNNER=python");
    return { bin: PYTHON_BIN, prefixArgs: ["-B", scriptOverride || PY_SCRIPT] };
  }
  return { bin: process.execPath, prefixArgs: [scriptOverride || MJS_SCRIPT] };
}

function resolveInstalledCliPath(pluginDir, { forcePython = false } = {}) {
  const usePy = forcePython || USE_PYTHON_RUNNER;
  return path.join(
    pluginDir,
    "skills",
    "agy-cmd",
    "scripts",
    usePy ? "setup_auto_router.py" : "setup-auto-router.mjs"
  );
}

function resolveStandaloneCliPath(skillRoot, { forcePython = false } = {}) {
  const usePy = forcePython || USE_PYTHON_RUNNER;
  return path.join(skillRoot, "scripts", usePy ? "setup_auto_router.py" : "setup-auto-router.mjs");
}

function runCli(args, { script = null, env = process.env, cwd = PLUGIN_ROOT, forcePython = false } = {}) {
  const { bin, prefixArgs } = resolveCliInvocation(script, { forcePython });
  return spawnSync(bin, [...prefixArgs, ...args], {
    cwd,
    env: { ...env, PYTHONDONTWRITEBYTECODE: "1" },
    encoding: "utf8",
    windowsHide: true
  });
}

function makeTmpDir(t, prefix = "agy-cmd-cli-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function stripPathEnv(baseEnv = process.env, extraDirs = []) {
  const out = { ...baseEnv };
  delete out.PATH;
  delete out.Path;
  const dirs = [path.dirname(process.execPath), ...extraDirs];
  if (USE_PYTHON_RUNNER && PYTHON_BIN) {
    const pyDirProbe = spawnSync(PYTHON_BIN, ["-B", "-c", "import os,sys; print(os.path.dirname(os.path.realpath(sys.executable)))"], {
      encoding: "utf8",
      windowsHide: true
    });
    if (pyDirProbe.status === 0 && pyDirProbe.stdout.trim()) {
      dirs.push(pyDirProbe.stdout.trim());
    }
  }
  const joined = dirs.filter(Boolean).join(path.delimiter);
  out.PATH = joined;
  if (process.platform === "win32") out.Path = joined;
  return out;
}

function createValidPluginSkeleton(pDir) {
  fs.mkdirSync(path.join(pDir, "rules"), { recursive: true });
  fs.mkdirSync(path.join(pDir, "hooks"), { recursive: true });
  fs.mkdirSync(path.join(pDir, "sidecars", "panel"), { recursive: true });
  fs.mkdirSync(path.join(pDir, "skills", "agy-cmd"), { recursive: true });
  fs.writeFileSync(path.join(pDir, "plugin.json"), '{"name":"agy-cmd"}\n', "utf8");
  fs.writeFileSync(path.join(pDir, "skills", "agy-cmd", "SKILL.md"), "# agy-cmd\n", "utf8");
  for (const name of [
    "bootstrap.mjs",
    "session-start.mjs",
    "pre-tool-use.mjs",
    "post-tool-use.mjs",
    "pre-invocation.mjs",
    "stop.mjs"
  ]) {
    fs.writeFileSync(path.join(pDir, "hooks", name), "// stub\n", "utf8");
  }
  for (const name of ["sidecar.json", "server.mjs", "index.html"]) {
    fs.writeFileSync(path.join(pDir, "sidecars", "panel", name), "{}\n", "utf8");
  }
  fs.writeFileSync(
    path.join(pDir, "hooks.json"),
    JSON.stringify({
      "agy-cmd-router": {
        SessionStart: [{ type: "command", command: "node ./hooks/session-start.mjs" }],
        PostToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "node ./hooks/post-tool-use.mjs" }] }],
        PreInvocation: [{ type: "command", command: "node ./hooks/pre-invocation.mjs" }],
        Stop: [{ type: "command", command: "node ./hooks/stop.mjs" }]
      }
    }) + "\n",
    "utf8"
  );
}

function copyDirClean(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === "__pycache__" || entry.name.endsWith(".pyc") || entry.name.endsWith(".pyo")) continue;
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirClean(s, d);
    else if (entry.isFile()) fs.copyFileSync(s, d);
  }
}

test("Phase 0 / Baseline 1: all 26 explicit CLI flags, syntax/semantic exit codes (0/1/2/3), and conflict preservation", (t) => {
  const tmp = makeTmpDir(t, "agy-cmd-26flags-");
  const cfg = path.join(tmp, "cfg");
  const st = path.join(tmp, "state");

  // 1. Parse/argparse errors MUST exit 2
  const exit2Cases = [
    ["no-args", []],
    ["mutually-exclusive", ["--tier", "--status"]],
    ["mutually-exclusive-install-remove", ["--install", "--remove"]],
    ["bad-choice-plan-tier", ["--plan-tier", "sample"]],
    ["bad-choice-retry-scope", ["--retry-scope", "always"]],
    ["bad-choice-boost", ["--boost", "yes"]],
    ["bad-choice-light-executor", ["--light-executor", "always"]],
    ["bad-choice-light-model", ["--light-executor-model", "pro"]],
    ["bad-choice-pre-plan-review", ["--pre-plan-review", "always"]],
    ["bad-choice-update-source", ["--update-source", "mirror"]],
    ["unknown-flag", ["--nonexistent-flag"]],
    ["missing-value", ["--auto-retry"]]
  ];
  for (const [label, args] of exit2Cases) {
    const r = runCli(["--config-dir", cfg, "--state-dir", st, ...args]);
    assert.equal(r.status, 2, `${label} must exit 2, got ${r.status} (stderr=${r.stderr})`);
    assert.ok(r.stderr.trim().length > 0, `${label} must write error to stderr`);
  }

  // 2. Initialize known baseline state, then test ALL 17 mutation flags
  const rInit = runCli([
    "--state-dir", st,
    "--auto-retry", "5",
    "--retry-scope", "goal_only",
    "--plan-tier", "paid",
    "--boost", "off",
    "--boost-after-plan-approval", "on",
    "--pre-plan-review", "on",
    "--free-plan-review", "on",
    "--light-executor", "plan_approved",
    "--light-executor-model", "flash_lite",
    "--delivery-test-gate", "on",
    "--delivery-test-cmd", "  npm run typecheck  &&  npm test  ",
    "--free-fallback", "off",
    "--plan-fallback", "off",
    "--auto-update-check", "off",
    "--auto-update-install", "off",
    "--update-source", "cn",
    "--json"
  ]);
  assert.equal(rInit.status, 0, rInit.stderr);
  const sInit = JSON.parse(rInit.stdout).settings;
  assert.equal(sInit.autoRetryMode, "count");
  assert.equal(sInit.autoRetryMax, 5);
  assert.equal(sInit.autoRetryScope, "goal_only");
  assert.equal(sInit.planTier, "paid");
  assert.equal(sInit.boostEnabled, false);
  assert.equal(sInit.boostAfterPlanApproval, true);
  assert.equal(sInit.prePlanReviewEnabled, true);
  assert.equal(sInit.freePlanReviewEnabled, true);
  assert.equal(sInit.lightExecutorMode, "plan_approved");
  assert.equal(sInit.lightExecutorModel, "flash_lite");
  assert.equal(sInit.deliveryTestGateEnabled, true);
  assert.equal(sInit.deliveryTestCommand, "npm run typecheck && npm test");
  assert.equal(sInit.freeFallbackEnabled, false);
  assert.equal(sInit.planFallbackEnabled, false);
  assert.equal(sInit.autoUpdateCheck, false);
  assert.equal(sInit.autoUpdateInstall, false);
  assert.equal(sInit.updateSource, "cn");
  assert.equal(sInit.configuredByUser, true);
  assert.equal(sInit.onboardingShown, true);

  const sameLow = runCli(["--state-dir", st, "--light-executor-model", "same_low", "--json"]);
  assert.equal(sameLow.status, 0, sameLow.stderr);
  assert.equal(JSON.parse(sameLow.stdout).settings.lightExecutorModel, "same_low");

  // Paid -> Paid preserves boostEnabled=false
  const rSamePaid = runCli(["--plan-tier", "paid", "--state-dir", st, "--json"]);
  assert.equal(rSamePaid.status, 0, rSamePaid.stderr);
  assert.equal(JSON.parse(rSamePaid.stdout).settings.boostEnabled, false);

  // Enabling --auto-update-install automatically turns autoUpdateCheck back on
  const rAutoInst = runCli(["--auto-update-install", "on", "--state-dir", st, "--json"]);
  assert.equal(rAutoInst.status, 0, rAutoInst.stderr);
  assert.equal(JSON.parse(rAutoInst.stdout).settings.autoUpdateInstall, true);
  assert.equal(JSON.parse(rAutoInst.stdout).settings.autoUpdateCheck, true);

  // --reset-stats preserves tier/boost/starPrompt while zeroing stats
  const settingsFile = path.join(st, "settings.json");
  const seeded = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
  seeded.stats = { totalAutoRetries: 9, lastAutoRetryAt: "2026-01-01T00:00:00Z", lastAutoRetryConvId: "c1" };
  seeded.starPrompt = { state: "dismissed", triggeredAt: "2026-01-01T00:00:00Z", resolvedAt: "2026-01-02T00:00:00Z", milestoneAutoRetries: 9 };
  fs.writeFileSync(settingsFile, JSON.stringify(seeded, null, 2) + "\n", "utf8");
  const rReset = runCli(["--reset-stats", "--state-dir", st, "--json"]);
  assert.equal(rReset.status, 0, rReset.stderr);
  const sReset = JSON.parse(rReset.stdout).settings;
  assert.equal(sReset.stats.totalAutoRetries, 0);
  assert.equal(sReset.stats.lastAutoRetryAt, "");
  assert.equal(sReset.planTier, "paid");
  assert.equal(sReset.starPrompt.state, "dismissed");

  // 3. Semantic conflict `--plan-tier free --boost on` MUST exit 1 and preserve disk untouched
  const beforeConflictRaw = fs.readFileSync(settingsFile, "utf8");
  const rConflict = runCli(["--plan-tier", "free", "--boost", "on", "--state-dir", st]);
  assert.equal(rConflict.status, 1, `free+boost conflict must exit 1, got ${rConflict.status}`);
  assert.match(rConflict.stderr, /免费版模式|--plan-tier free/);
  assert.equal(fs.readFileSync(settingsFile, "utf8"), beforeConflictRaw, "disk settings.json must remain unchanged");

  // 4. Value validation failures MUST exit 1 and preserve disk untouched
  const exit1Cases = [
    ["bad-retry-str", ["--auto-retry", "abc"]],
    ["bad-retry-high", ["--auto-retry", "99"]],
    ["bad-retry-neg", ["--auto-retry", "-2"]],
    ["bad-delivery-subst", ["--delivery-test-cmd", "npm test && $(whoami)"]],
    ["bad-delivery-multiline", ["--delivery-test-cmd", "npm test\necho bad"]],
    ["bad-delivery-overlong", ["--delivery-test-cmd", "a".repeat(241)]]
  ];
  for (const [label, args] of exit1Cases) {
    const r = runCli(["--state-dir", st, ...args]);
    assert.equal(r.status, 1, `${label} must exit 1, got ${r.status} (stderr=${r.stderr})`);
    assert.equal(fs.readFileSync(settingsFile, "utf8"), beforeConflictRaw, `${label} must preserve disk settings.json`);
  }

  // 5. Auto-retry aliases: infinite, 0/off, free -> forces boostEnabled false; --boost on -> auto-promotes paid
  const rBoostOn = runCli(["--auto-retry", "off", "--plan-tier", "free", "--state-dir", st, "--json"]);
  assert.equal(rBoostOn.status, 0, rBoostOn.stderr);
  assert.equal(JSON.parse(rBoostOn.stdout).settings.autoRetryMode, "off");
  assert.equal(JSON.parse(rBoostOn.stdout).settings.planTier, "free");
  assert.equal(JSON.parse(rBoostOn.stdout).settings.boostEnabled, false);

  const rAutoPromote = runCli(["--auto-retry", "infinite", "--boost", "on", "--state-dir", st, "--json"]);
  assert.equal(rAutoPromote.status, 0, rAutoPromote.stderr);
  const sPromoted = JSON.parse(rAutoPromote.stdout).settings;
  assert.equal(sPromoted.autoRetryMode, "infinite");
  assert.equal(sPromoted.planTier, "paid");
  assert.equal(sPromoted.boostEnabled, true);

  // Clear delivery-test-cmd with empty string
  const rClearCmd = runCli(["--delivery-test-cmd", "", "--state-dir", st, "--json"]);
  assert.equal(rClearCmd.status, 0, rClearCmd.stderr);
  assert.equal(JSON.parse(rClearCmd.stdout).settings.deliveryTestCommand, "");

  // 6. Active .settings.lock timeout MUST exit 3 with structured JSON and preserve lock & settings
  const lockPath = path.join(st, ".settings.lock");
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: "keep-holder", ts: Date.now() }) + "\n", "utf8");
  const rLocked = runCli(["--auto-retry", "9", "--state-dir", st, "--json"], {
    env: { ...process.env, AGY_CMD_SETTINGS_LOCK_WAIT_MS: "50" }
  });
  assert.equal(rLocked.status, 3, rLocked.stdout + rLocked.stderr);
  const lockJson = JSON.parse(rLocked.stdout);
  assert.equal(lockJson.ok, false);
  assert.equal(lockJson.code, "SETTINGS_LOCK_TIMEOUT");
  assert.equal(lockJson.retryable, true);
  assert.equal(JSON.parse(fs.readFileSync(lockPath, "utf8")).token, "keep-holder");
  fs.unlinkSync(lockPath);

  // 7. Corrupt settings.json MUST exit 2 with SETTINGS_CORRUPT and preserve raw file
  const corruptRaw = "{not valid json";
  fs.writeFileSync(settingsFile, corruptRaw, "utf8");
  const rCorrupt = runCli(["--auto-retry", "4", "--state-dir", st, "--json"]);
  assert.equal(rCorrupt.status, 2, rCorrupt.stdout + rCorrupt.stderr);
  assert.equal(JSON.parse(rCorrupt.stdout).code, "SETTINGS_CORRUPT");
  assert.equal(fs.readFileSync(settingsFile, "utf8"), corruptRaw);

  // 8. UTF-8 BOM settings.json preserves paid/boost/stats on CLI save
  const bomPayload = {
    version: 3,
    planTier: "paid",
    boostEnabled: true,
    autoRetryMax: 3,
    stats: { totalAutoRetries: 17, lastAutoRetryAt: "2026-12-01T00:00:00Z", lastAutoRetryConvId: "c1" }
  };
  fs.writeFileSync(settingsFile, Buffer.from("\ufeff" + JSON.stringify(bomPayload, null, 2) + "\n", "utf8"));
  const rBom = runCli(["--auto-retry", "4", "--state-dir", st, "--json"]);
  assert.equal(rBom.status, 0, rBom.stdout + rBom.stderr);
  const sBom = JSON.parse(rBom.stdout).settings;
  assert.equal(sBom.planTier, "paid");
  assert.equal(sBom.boostEnabled, true);
  assert.equal(sBom.autoRetryMax, 4);
  assert.equal(sBom.stats.totalAutoRetries, 17);
});

test("Phase 0 / Baseline 2: empty-dir fresh install, overwrite install, and damaged-dir in-place CLI recovery", (t) => {
  const tmp = makeTmpDir(t, "agy-cmd-lifecycle-");
  const cfg = path.join(tmp, "A&B (测试) cfg");
  const st = path.join(tmp, "state");
  const pluginDir = path.join(cfg, "plugins", "agy-cmd");
  const pkgVer = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, "utf8")).version;

  // 1. Empty-directory fresh install (does not prematurely create settings.json, pins Mode A hooks.json)
  const rFresh = runCli(["--install", "--config-dir", cfg, "--state-dir", st, "--json"]);
  assert.equal(rFresh.status, 0, rFresh.stdout + rFresh.stderr);
  const freshJson = JSON.parse(rFresh.stdout);
  assert.equal(freshJson.ok, true);
  assert.equal(freshJson.mode, "plugin");
  assert.equal(freshJson.syncedBundle, true);
  assert.equal(fs.existsSync(path.join(st, "settings.json")), false, "fresh install must not create settings.json");
  const installedHooks = fs.readFileSync(path.join(pluginDir, "hooks.json"), "utf8");
  assert.equal(installedHooks.includes("node -e"), false, "installed hooks.json must be Mode A pinned");
  assert.ok(Buffer.byteLength(installedHooks, "utf8") < 2048);

  // Sync check passes from both repo CLI and installed CLI
  const rSync1 = runCli(["--sync-check", "--config-dir", cfg, "--state-dir", st, "--json"]);
  assert.equal(rSync1.status, 0, rSync1.stdout + rSync1.stderr);
  assert.equal(JSON.parse(rSync1.stdout).ok, true);

  // 2. Overwrite install preserves pinned sidecar node command, rules/*.local.md, .gitignore, sibling plugins; removes obsolete files
  const scPath = path.join(pluginDir, "sidecars", "panel", "sidecar.json");
  const scObj = JSON.parse(fs.readFileSync(scPath, "utf8"));
  const pinnedNode = process.platform === "win32" ? "C:\\Program Files\\nodejs\\node.exe" : "/usr/local/bin/node";
  scObj.command = pinnedNode;
  fs.writeFileSync(scPath, JSON.stringify(scObj, null, 2) + "\n", "utf8");
  fs.writeFileSync(path.join(pluginDir, "rules", "custom.local.md"), "# user local rule\n", "utf8");
  fs.writeFileSync(path.join(pluginDir, ".gitignore"), "*.tmp\n", "utf8");
  fs.writeFileSync(path.join(pluginDir, "obsolete-artifact.txt"), "stale\n", "utf8");
  const siblingRole = path.join(cfg, "plugins", "agy-dart", "agents", "dart-reviewer.md");
  fs.mkdirSync(path.dirname(siblingRole), { recursive: true });
  fs.writeFileSync(siblingRole, "# sibling\n", "utf8");

  const rOver = runCli(["--install", "--config-dir", cfg, "--state-dir", st, "--json"]);
  assert.equal(rOver.status, 0, rOver.stdout + rOver.stderr);
  assert.equal(JSON.parse(fs.readFileSync(scPath, "utf8")).command, pinnedNode);
  assert.equal(fs.readFileSync(path.join(pluginDir, "rules", "custom.local.md"), "utf8"), "# user local rule\n");
  assert.equal(fs.existsSync(path.join(pluginDir, ".gitignore")), true);
  assert.equal(fs.existsSync(path.join(pluginDir, "obsolete-artifact.txt")), false);
  assert.equal(fs.readFileSync(siblingRole, "utf8"), "# sibling\n");
  assert.equal(runCli(["--sync-check", "--config-dir", cfg, "--state-dir", st, "--json"]).status, 0);

  // 3. In-place recovery launched directly from the DAMAGED installed directory's own CLI
  //    Simulate mid-replace crash where plugin.json, hooks/stop.mjs, hooks/lib/settings.mjs, AND sidecars/panel/version-update.mjs were moved to backup/prev
  const workDir = path.join(pluginDir, "..", `${UPDATE_WORK_PREFIX}inplace-dmg1`);
  const movedRels = [
    "hooks/stop.mjs",
    "hooks/lib/settings.mjs",
    "sidecars/panel/version-update.mjs",
    "plugin.json"
  ];
  fs.mkdirSync(path.join(workDir, "next"), { recursive: true });
  for (const rel of movedRels) {
    const live = path.join(pluginDir, rel);
    const saved = path.join(workDir, "backup", "prev", rel);
    fs.mkdirSync(path.dirname(saved), { recursive: true });
    fs.renameSync(live, saved);
  }
  fs.writeFileSync(
    path.join(workDir, UPDATE_JOURNAL_NAME),
    JSON.stringify({
      schemaVersion: 2,
      token: "tok-dmg-inplace",
      previousVersion: pkgVer,
      targetVersion: "9.9.9",
      freshInstall: false,
      orderedInstall: movedRels,
      preexistingPaths: movedRels,
      obsoleteFiles: []
    }),
    "utf8"
  );
  const markerPath = path.join(pluginDir, UPDATE_MARKER_NAME);
  fs.writeFileSync(
    markerPath,
    JSON.stringify({
      schemaVersion: 2,
      pid: 99999999,
      token: "tok-dmg-inplace",
      phase: "replacing",
      startedAt: Date.now() - 5000,
      previousVersion: pkgVer,
      workDirName: path.basename(workDir),
      journalFile: UPDATE_JOURNAL_NAME
    }) + "\n",
    "utf8"
  );

  const installedCli = resolveInstalledCliPath(pluginDir);
  const rRecover = runCli(["--install", "--config-dir", cfg, "--state-dir", st, "--json"], { script: installedCli });
  assert.equal(rRecover.status, 0, rRecover.stdout + rRecover.stderr);
  const recJson = JSON.parse(rRecover.stdout);
  assert.equal(recJson.ok, true);
  assert.equal(recJson.recoveredUpdate, "recovered");
  for (const rel of movedRels) {
    assert.equal(fs.existsSync(path.join(pluginDir, rel)), true, `missing recovered file: ${rel}`);
  }
  assert.equal(fs.readFileSync(path.join(pluginDir, "rules", "custom.local.md"), "utf8"), "# user local rule\n");
  assert.equal(fs.existsSync(markerPath), false, "marker must be removed after recovery");
  assert.equal(fs.existsSync(workDir), false, "workDir must be removed after recovery");
  assert.equal(
    runCli(["--sync-check", "--config-dir", cfg, "--state-dir", st, "--json"], { script: installedCli }).status,
    0
  );
});

test("Phase 0 / Baseline 3: in-place rules/AGENTS.md 1-char tamper detected by installed CLI (exit 2) and repaired by --install", (t) => {
  const tmp = makeTmpDir(t, "agy-cmd-rule-drift-");
  const cfg = path.join(tmp, "cfg");
  const st = path.join(tmp, "state");
  const pluginDir = path.join(cfg, "plugins", "agy-cmd");

  assert.equal(runCli(["--install", "--config-dir", cfg, "--state-dir", st, "--json"]).status, 0);
  const installedCli = resolveInstalledCliPath(pluginDir);
  const installedRulePath = path.join(pluginDir, "rules", "AGENTS.md");
  const origRule = fs.readFileSync(installedRulePath, "utf8");

  // Mutate a single character inside installed rules/AGENTS.md
  const tampered = origRule.replace("仅桌面", "限桌面");
  assert.notEqual(tampered, origRule);
  fs.writeFileSync(installedRulePath, tampered, "utf8");

  // Running --sync-check --json from the INSTALLED directory's own CLI MUST detect drift and exit 2
  const rDrift = runCli(["--sync-check", "--config-dir", cfg, "--state-dir", st, "--json"], { script: installedCli });
  assert.equal(rDrift.status, 2, `Expected exit 2 on in-place rule drift, got ${rDrift.status}: ${rDrift.stdout}`);
  const driftJson = JSON.parse(rDrift.stdout);
  assert.equal(driftJson.ok, false);
  assert.ok(
    driftJson.issues.some((msg) => msg.includes("AGENTS.md") || msg.includes("漂移")),
    `Expected rule drift issue, got: ${JSON.stringify(driftJson.issues)}`
  );

  // Running --install from the INSTALLED directory's own CLI MUST restore the canonical rule body
  const rRepair = runCli(["--install", "--config-dir", cfg, "--state-dir", st, "--json"], { script: installedCli });
  assert.equal(rRepair.status, 0, rRepair.stdout + rRepair.stderr);
  assert.equal(normalizeLf(fs.readFileSync(installedRulePath, "utf8")), normalizeLf(origRule));

  const rOk = runCli(["--sync-check", "--config-dir", cfg, "--state-dir", st, "--json"], { script: installedCli });
  assert.equal(rOk.status, 0, rOk.stdout + rOk.stderr);
  assert.equal(JSON.parse(rOk.stdout).ok, true);
});

test("Phase 0 / Baseline 4: standalone skill mode (isolated copy without hooks/lib), receipt pruning, and legacy skill migration backup", (t) => {
  const tmp = makeTmpDir(t, "agy-cmd-standalone-");

  // 1. Standalone missing rule --sync-check exits 1
  const emptyCfg = path.join(tmp, "empty-cfg");
  const rMissing = runCli(["--standalone", "--sync-check", "--config-dir", emptyCfg, "--json"]);
  assert.equal(rMissing.status, 1, rMissing.stdout);
  assert.equal(JSON.parse(rMissing.stdout).ok, false);

  // 2. Copy ONLY skills/agy-cmd/ to an isolated directory (no hooks/, no sidecars/, no plugin.json)
  const isolatedSkill = path.join(tmp, "isolated", "skills", "agy-cmd");
  copyDirClean(path.join(PLUGIN_ROOT, "skills", "agy-cmd"), isolatedSkill);
  fs.writeFileSync(path.join(isolatedSkill, "retired.md"), "from package\n", "utf8");
  fs.writeFileSync(path.join(isolatedSkill, "edited.md"), "from package\n", "utf8");

  const saCfg = path.join(tmp, "sa-cfg");
  const saState = path.join(tmp, "sa-state");
  const saCli = resolveStandaloneCliPath(isolatedSkill);
  const destSkill = path.join(saCfg, "skills", "agy-cmd");
  fs.mkdirSync(destSkill, { recursive: true });
  fs.writeFileSync(path.join(destSkill, "local-notes.md"), "user notes\n", "utf8");

  const rSa1 = runCli(["--install", "--standalone", "--config-dir", saCfg, "--state-dir", saState, "--json"], {
    script: saCli
  });
  assert.equal(rSa1.status, 0, rSa1.stdout + rSa1.stderr);
  assert.equal(fs.existsSync(path.join(saCfg, "rules", "agy-auto-router.md")), true);
  assert.equal(fs.existsSync(path.join(saCfg, STANDALONE_RECEIPT_NAME)), true);

  // --tier --json & --status --json work in isolated standalone mode
  const rTier = runCli(["--tier", "--json", "--config-dir", saCfg, "--state-dir", saState], { script: saCli });
  assert.equal(rTier.status, 0, rTier.stdout + rTier.stderr);
  const tierObj = JSON.parse(rTier.stdout);
  assert.equal(tierObj.ok, true);
  assert.equal(tierObj.mode, "standalone");
  assert.equal(tierObj.planTier, "free");
  assert.match(tierObj.configRev, /^[0-9a-f]{16}$/);

  for (const args of [["--light-executor-model", "same_low"], ["--light-executor", "auto"]]) {
    const result = runCli([...args, "--json", "--config-dir", saCfg, "--state-dir", saState], { script: saCli });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).settings.lightExecutorModel, "same_low");
  }

  // Reinstall prunes unmodified retired.md, keeps user-edited edited.md & user local-notes.md
  fs.writeFileSync(path.join(destSkill, "edited.md"), "user edits\n", "utf8");
  fs.unlinkSync(path.join(isolatedSkill, "retired.md"));
  fs.unlinkSync(path.join(isolatedSkill, "edited.md"));
  assert.equal(
    runCli(["--install", "--standalone", "--config-dir", saCfg, "--state-dir", saState, "--json"], { script: saCli }).status,
    0
  );
  assert.equal(fs.existsSync(path.join(destSkill, "retired.md")), false);
  assert.equal(fs.readFileSync(path.join(destSkill, "edited.md"), "utf8"), "user edits\n");
  assert.equal(fs.readFileSync(path.join(destSkill, "local-notes.md"), "utf8"), "user notes\n");

  // Standalone drift detection on SKILL.md -> exit 2, reinstall fixes -> exit 0
  fs.writeFileSync(path.join(destSkill, "SKILL.md"), "# stale\n", "utf8");
  const rDrift = runCli(["--sync-check", "--standalone", "--config-dir", saCfg, "--json"], { script: saCli });
  assert.equal(rDrift.status, 2, rDrift.stdout);
  assert.equal(
    runCli(["--install", "--standalone", "--config-dir", saCfg, "--state-dir", saState, "--json"], { script: saCli }).status,
    0
  );
  assert.equal(
    runCli(["--sync-check", "--standalone", "--config-dir", saCfg, "--json"], { script: saCli }).status,
    0
  );

  // Installed standalone CLI (without bundle-manifest.json) validates DEFAULT_STANDALONE_SKILL_FILES:
  // missing or zero-byte legacy/new reference cards must fail --sync-check (exit 2) naming the file
  const installedSaCli = resolveStandaloneCliPath(destSkill);
  assert.equal(fs.existsSync(path.join(saCfg, "sidecars", "panel", "bundle-manifest.json")), false);
  assert.equal(
    runCli(["--standalone", "--sync-check", "--config-dir", saCfg, "--state-dir", saState, "--json"], {
      script: installedSaCli
    }).status,
    0
  );
  const standaloneRefCards = [
    "references/cli-config.md",
    "references/desktop-commands-matrix.md",
    "references/multi-agent-playbooks.md",
    "references/swarm-playbook.md",
    "references/workflow-playbook.md",
    "references/goal-teamwork-playbook.md"
  ];
  for (const rel of standaloneRefCards) {
    const abs = path.join(destSkill, rel);
    const orig = fs.readFileSync(abs);
    assert.ok(orig.length > 0, `standalone installed card must be non-empty: ${rel}`);
    // Missing card -> exit 2 naming file
    fs.unlinkSync(abs);
    const rMiss = runCli(["--standalone", "--sync-check", "--config-dir", saCfg, "--state-dir", saState, "--json"], {
      script: installedSaCli
    });
    assert.equal(rMiss.status, 2, `missing ${rel} should exit 2: ${rMiss.stdout}`);
    assert.ok(
      JSON.parse(rMiss.stdout).issues.some((i) => i.includes(path.basename(rel))),
      `missing ${rel} issue should name file: ${rMiss.stdout}`
    );
    // Zero-byte card -> exit 2 naming file
    fs.writeFileSync(abs, "", "utf8");
    const rEmpty = runCli(["--standalone", "--sync-check", "--config-dir", saCfg, "--state-dir", saState, "--json"], {
      script: installedSaCli
    });
    assert.equal(rEmpty.status, 2, `empty ${rel} should exit 2: ${rEmpty.stdout}`);
    assert.ok(
      JSON.parse(rEmpty.stdout).issues.some((i) => i.includes(path.basename(rel))),
      `empty ${rel} issue should name file: ${rEmpty.stdout}`
    );
    // Restore -> exit 0
    fs.writeFileSync(abs, orig);
    assert.equal(
      runCli(["--standalone", "--sync-check", "--config-dir", saCfg, "--state-dir", saState, "--json"], {
        script: installedSaCli
      }).status,
      0
    );
  }

  // 3. Migrate standalone -> plugin mode backs up user-added & user-modified files and removes legacy skill dir
  const rMig = runCli(["--install", "--config-dir", saCfg, "--state-dir", saState, "--json"]);
  assert.equal(rMig.status, 0, rMig.stdout + rMig.stderr);
  const migObj = JSON.parse(rMig.stdout);
  assert.equal(migObj.ok, true);
  assert.equal(fs.existsSync(destSkill), false);
  assert.equal(fs.existsSync(path.join(saCfg, STANDALONE_RECEIPT_NAME)), false);
  assert.ok(migObj.legacySkillBackupDir);
  assert.deepEqual(migObj.preservedLegacySkillFiles.sort(), ["edited.md", "local-notes.md"]);
  assert.equal(fs.readFileSync(path.join(migObj.legacySkillBackupDir, "edited.md"), "utf8"), "user edits\n");
  assert.equal(fs.readFileSync(path.join(migObj.legacySkillBackupDir, "local-notes.md"), "utf8"), "user notes\n");
  assert.equal(fs.existsSync(path.join(migObj.legacySkillBackupDir, "SKILL.md")), false);
  assert.equal(runCli(["--sync-check", "--config-dir", saCfg, "--state-dir", saState, "--json"]).status, 0);
});

test("Phase 0 / Baseline 5: gitCheckout guard, pathConflict cleanup, env precedence, legacy v2 settings migration, and Star hint JSON isolation", (t) => {
  const tmp = makeTmpDir(t, "agy-cmd-guards-");

  // 1. Git checkout guard refuses overwrite (exit 2, reason=gitCheckout)
  const gitCfg = path.join(tmp, "git-cfg");
  const gitPlugin = path.join(gitCfg, "plugins", "agy-cmd");
  fs.mkdirSync(path.join(gitPlugin, ".git"), { recursive: true });
  fs.writeFileSync(path.join(gitPlugin, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
  fs.writeFileSync(path.join(gitPlugin, "notes.md"), "keep\n", "utf8");
  const rGit = runCli(["--install", "--config-dir", gitCfg, "--state-dir", path.join(tmp, "git-st"), "--json"]);
  assert.equal(rGit.status, 2, rGit.stdout);
  assert.equal(JSON.parse(rGit.stdout).reason, "gitCheckout");
  assert.equal(fs.readFileSync(path.join(gitPlugin, "notes.md"), "utf8"), "keep\n");
  assert.equal(fs.existsSync(path.join(gitPlugin, UPDATE_MARKER_NAME)), false);

  // 2. Pre-flight pathConflict cleans marker & temp workDir
  const confCfg = path.join(tmp, "conf-cfg");
  const confPlugin = path.join(confCfg, "plugins", "agy-cmd");
  fs.mkdirSync(path.join(confPlugin, "README.md"), { recursive: true });
  const rConf = runCli(["--install", "--config-dir", confCfg, "--state-dir", path.join(tmp, "conf-st"), "--json"]);
  assert.equal(rConf.status, 2, rConf.stdout);
  assert.equal(JSON.parse(rConf.stdout).reason, "pathConflict");
  assert.equal(fs.existsSync(path.join(confPlugin, UPDATE_MARKER_NAME)), false);
  const leftovers = fs.readdirSync(path.dirname(confPlugin)).filter((n) => n.startsWith(UPDATE_WORK_PREFIX));
  assert.deepEqual(leftovers, []);

  // 3. Active live-PID marker blocks concurrent install with busy (exit 3)
  const cfg = path.join(tmp, "cfg");
  const st = path.join(tmp, "st");
  const pDir = path.join(cfg, "plugins", "agy-cmd");
  assert.equal(runCli(["--install", "--config-dir", cfg, "--state-dir", st, "--json"]).status, 0);
  const markerPath = path.join(pDir, UPDATE_MARKER_NAME);
  fs.writeFileSync(
    markerPath,
    JSON.stringify({ schemaVersion: 2, pid: process.pid, phase: "replacing", startedAt: Date.now() }) + "\n",
    "utf8"
  );
  const rBusy = runCli(["--install", "--config-dir", cfg, "--state-dir", st, "--json"]);
  assert.equal(rBusy.status, 3, rBusy.stdout);
  assert.equal(JSON.parse(rBusy.stdout).reason, "busy");
  fs.unlinkSync(markerPath);

  // 4. Legacy v2 settings.json resets boostAfterPlanApproval to false on --install while preserving user fields
  fs.mkdirSync(st, { recursive: true });
  const legacyV2 = {
    version: 2,
    planTier: "paid",
    boostEnabled: true,
    boostAfterPlanApproval: true,
    configuredByUser: true,
    onboardingShown: true,
    starPrompt: { state: "clicked", triggeredAt: "2026-11-22T00:00:00Z", resolvedAt: "2026-11-22T00:01:00Z", milestoneAutoRetries: 3 },
    updatedAt: "2026-11-24T00:00:00Z"
  };
  fs.writeFileSync(path.join(st, "settings.json"), JSON.stringify(legacyV2) + "\n", "utf8");
  assert.equal(runCli(["--install", "--config-dir", cfg, "--state-dir", st, "--json"]).status, 0);
  const migrated = JSON.parse(fs.readFileSync(path.join(st, "settings.json"), "utf8"));
  assert.equal(migrated.version, 3);
  assert.equal(migrated.planTier, "paid");
  assert.equal(migrated.boostEnabled, true);
  assert.equal(migrated.boostAfterPlanApproval, false);
  assert.equal(migrated.starPrompt.state, "clicked");
  assert.equal(migrated.updatedAt, "2026-11-24T00:00:00Z");

  // 5. Stripped PATH Star hint + pure JSON isolation + --remove disables plugin
  const strippedEnv = stripPathEnv(process.env);
  const okChk = runCli(["--sync-check", "--config-dir", cfg, "--state-dir", st], { env: strippedEnv });
  assert.equal(okChk.status, 0, okChk.stdout + okChk.stderr);
  assert.equal(okChk.stdout.split(GITHUB_REPO_URL).length - 1, 1);
  assert.equal(okChk.stdout.includes(GH_STAR_COMMAND), false);

  const okChkJson = runCli(["--sync-check", "--json", "--config-dir", cfg, "--state-dir", st], { env: strippedEnv });
  assert.equal(okChkJson.status, 0);
  assert.equal(JSON.parse(okChkJson.stdout).ok, true);
  assert.equal(okChkJson.stdout.includes(GITHUB_REPO_URL), false);

  const rem = runCli(["--remove", "--config-dir", cfg, "--json"], { env: strippedEnv });
  assert.equal(rem.status, 0);
  assert.equal(JSON.parse(rem.stdout).enabled, false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(cfg, "config.json"), "utf8")).plugins["agy-cmd"].enabled, false);

  // Disabled plugin --status omits Star hint
  const disabledSt = runCli(["--status", "--config-dir", cfg, "--state-dir", st], { env: strippedEnv });
  assert.equal(disabledSt.status, 0);
  assert.equal(disabledSt.stdout.includes(GITHUB_REPO_URL), false);

  // 6. Malformed config.json protection
  const badCfgDir = path.join(tmp, "bad-cfg");
  createValidPluginSkeleton(path.join(badCfgDir, "plugins", "agy-cmd"));
  fs.writeFileSync(path.join(badCfgDir, "config.json"), "{broken json", "utf8");
  const rBadCfg = runCli(["--install", "--config-dir", badCfgDir, "--state-dir", path.join(tmp, "bad-st")]);
  assert.notEqual(rBadCfg.status, 0);
  assert.equal(fs.readFileSync(path.join(badCfgDir, "config.json"), "utf8"), "{broken json");

  // 7. Env config-dir precedence: relative ANTIGRAVITY_CONFIG_DIR ignored, falls back to GEMINI_CONFIG_DIR
  const envCfg = path.join(tmp, "env-cfg");
  assert.equal(runCli(["--install", "--standalone", "--config-dir", envCfg, "--json"]).status, 0);
  const rEnv = runCli(["--status", "--json"], {
    env: { ...process.env, ANTIGRAVITY_CONFIG_DIR: "relative/path", GEMINI_CONFIG_DIR: envCfg }
  });
  assert.equal(rEnv.status, 0, rEnv.stdout + rEnv.stderr);
  assert.equal(JSON.parse(rEnv.stdout).installed, true);
  assert.equal(JSON.parse(rEnv.stdout).mode, "standalone");
});

test("Phase 0 / Baseline 6: parity-samples.json custom commands & legacy verifier invariants + manifest/hooks schema", (t) => {
  const tmp = makeTmpDir(t, "agy-cmd-parity-");
  const fixtures = JSON.parse(fs.readFileSync(PARITY_SAMPLES_PATH, "utf8"));
  const st = path.join(tmp, "st");

  for (const sample of fixtures.customCommandSamples) {
    const r = runCli(["--delivery-test-cmd", sample.cmd, "--state-dir", st, "--json"]);
    assert.equal(
      r.status === 0,
      sample.valid,
      `customCommand sample ${JSON.stringify(sample.cmd)} expected valid=${sample.valid}, got status=${r.status} (${r.stderr})`
    );
    if (sample.valid && "normalized" in sample) {
      assert.equal(JSON.parse(r.stdout).settings.deliveryTestCommand, sample.normalized);
    }
  }

  // Legacy verifier invariants via CLI --sync-check
  const cfg = path.join(tmp, "cfg");
  const pDir = path.join(cfg, "plugins", "agy-cmd");
  assert.equal(runCli(["--install", "--config-dir", cfg, "--state-dir", st, "--json"]).status, 0);
  const rolePath = path.join(pDir, "agents", "cmd-verifier.md");
  fs.mkdirSync(path.dirname(rolePath), { recursive: true });
  for (const sample of fixtures.verifierRoleSamples) {
    fs.writeFileSync(rolePath, sample.content, "utf8");
    const chk = runCli(["--sync-check", "--config-dir", cfg, "--state-dir", st, "--json"]);
    const hasVerifierIssue = JSON.parse(chk.stdout).issues.some((m) => m.includes("cmd-verifier.md"));
    assert.equal(
      !hasVerifierIssue,
      sample.valid,
      `verifierRole sample ${sample.name} expected valid=${sample.valid}, got issues=${chk.stdout}`
    );
  }
  // Re-install prunes legacy agents/cmd-verifier.md cleanly
  assert.equal(runCli(["--install", "--config-dir", cfg, "--state-dir", st, "--json"]).status, 0);
  assert.equal(fs.existsSync(path.join(pDir, "agents")), false);

  // Missing required hook file fails --sync-check even when invoked from installed CLI
  const installedCli = resolveInstalledCliPath(pDir);
  fs.unlinkSync(path.join(pDir, "hooks", "lib", "state.mjs"));
  const rMissingMod = runCli(["--sync-check", "--config-dir", cfg, "--json"], { script: installedCli });
  assert.equal(rMissingMod.status, 2, rMissingMod.stdout);
  assert.ok(JSON.parse(rMissingMod.stdout).issues.some((i) => i.includes("state.mjs")));
});

const EXPECTED_SPLIT_REF_RELS = Object.freeze([
  "skills/agy-cmd/references/multi-agent-playbooks.md",
  "skills/agy-cmd/references/cli-config.md",
  "skills/agy-cmd/references/swarm-playbook.md",
  "skills/agy-cmd/references/workflow-playbook.md",
  "skills/agy-cmd/references/goal-teamwork-playbook.md"
]);

async function buildCandidateReleaseFixture(t, prefix) {
  const packScript = path.join(PLUGIN_ROOT, "scripts", "pack-release.mjs");
  if (!fs.existsSync(packScript)) {
    return null;
  }
  const tmp = makeTmpDir(t, prefix);
  const { packRelease } = await import(pathToFileURL(packScript).href);
  const { readReleaseArchive } = await import(pathToFileURL(path.join(PLUGIN_ROOT, "sidecars/panel/update-archive.mjs")).href);

  const candRepo = path.join(tmp, "cand-repo");
  copyDirClean(PLUGIN_ROOT, candRepo);
  const candVersion = "2.99.0";
  const candTag = `v${candVersion}`;
  const pkgObj = JSON.parse(fs.readFileSync(path.join(candRepo, "package.json"), "utf8"));
  pkgObj.version = candVersion;
  fs.writeFileSync(path.join(candRepo, "package.json"), JSON.stringify(pkgObj, null, 2) + "\n", "utf8");
  const plgObj = JSON.parse(fs.readFileSync(path.join(candRepo, "plugin.json"), "utf8"));
  plgObj.version = candVersion;
  fs.writeFileSync(path.join(candRepo, "plugin.json"), JSON.stringify(plgObj, null, 2) + "\n", "utf8");

  const packOut = path.join(tmp, "packed");
  const packed = await packRelease({ repoRoot: candRepo, outDir: packOut });
  const candZipBuf = fs.readFileSync(packed.zipPath);
  const assetUrl = `https://github.com/zou172866/Antigravity-agy-cmd/releases/download/${candTag}/${packed.assetName}`;
  const mockFetch = async (url) => {
    if (String(url) === assetUrl) {
      return new Response(candZipBuf, {
        status: 200,
        headers: { "content-type": "application/zip", "content-length": String(candZipBuf.length) }
      });
    }
    return new Response("not found", { status: 404 });
  };
  return { tmp, candVersion, candTag, packed, candZipBuf, assetUrl, mockFetch, readReleaseArchive };
}

async function extractGitTagInstalledDir(tmp, tag, slotName, readReleaseArchive) {
  const archiveZip = path.join(tmp, `${slotName}-${tag}.zip`);
  const arch = spawnSync(
    "git",
    ["-C", PLUGIN_ROOT, "archive", "--format=zip", `--prefix=agy-cmd-${tag}/`, "-o", archiveZip, tag],
    { encoding: "utf8", windowsHide: true }
  );
  assert.equal(arch.status, 0, arch.stderr);
  const extracted = await readReleaseArchive(fs.readFileSync(archiveZip));
  const cfgDir = path.join(tmp, slotName, "cfg");
  const installedRoot = path.join(cfgDir, "plugins", "agy-cmd");
  for (const [rel, buf] of extracted) {
    if (rel.startsWith("scripts/") || rel.startsWith("docs/")) continue;
    const dst = path.join(installedRoot, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, buf);
  }
  return { cfgDir, installedRoot };
}

test("Phase 0 / Baseline 7a: candidate ZIP includes non-empty split cards & legacy stub, and prepareReleaseFiles rejects empty stub or missing card", async (t) => {
  const fx = await buildCandidateReleaseFixture(t, "agy-cmd-cand-zip-");
  if (!fx) {
    t.skip("pack-release.mjs runs from source repository only");
    return;
  }
  const candEntries = await fx.readReleaseArchive(fx.candZipBuf);
  for (const rel of EXPECTED_SPLIT_REF_RELS) {
    const buf = candEntries.get(rel);
    assert.ok(buf && buf.length > 0, `candidate ZIP must contain non-empty ${rel}`);
  }
  const { prepareReleaseFiles } = await import(pathToFileURL(path.join(PLUGIN_ROOT, "sidecars/panel/version-update.mjs")).href);
  const emptyStubMap = new Map(candEntries);
  emptyStubMap.set("skills/agy-cmd/references/multi-agent-playbooks.md", Buffer.alloc(0));
  assert.throws(
    () => prepareReleaseFiles(emptyStubMap, fx.candVersion),
    (err) => err?.reason === "incomplete",
    "zero-byte multi-agent-playbooks.md stub must fail prepareReleaseFiles with incomplete"
  );
  const missingCardMap = new Map(candEntries);
  missingCardMap.delete("skills/agy-cmd/references/swarm-playbook.md");
  assert.throws(
    () => prepareReleaseFiles(missingCardMap, fx.candVersion),
    (err) => err?.reason === "incomplete",
    "missing new reference card must fail prepareReleaseFiles with incomplete"
  );
});

test("Phase 0 / Baseline 7b: real v2.14.13 Git tag updater upgrades to candidate ZIP, handles interrupted rollback, and boots upgraded CLI", async (t) => {
  if (!fs.existsSync(path.join(PLUGIN_ROOT, "scripts", "pack-release.mjs")) || !fs.existsSync(path.join(PLUGIN_ROOT, ".git"))) {
    t.skip("real v2.14.13 git tag upgrade test runs from source repository only");
    return;
  }
  const tagProbe = spawnSync("git", ["-C", PLUGIN_ROOT, "rev-parse", "--verify", "refs/tags/v2.14.13"], {
    encoding: "utf8",
    windowsHide: true
  });
  if (tagProbe.status !== 0) {
    t.skip("git tag v2.14.13 not present in local checkout");
    return;
  }

  const fx = await buildCandidateReleaseFixture(t, "agy-cmd-v21413-upgrade-");
  const releaseInfo = {
    status: "update",
    currentVersion: "2.14.13",
    latestVersion: fx.candVersion,
    releaseTag: fx.candTag,
    assetName: fx.packed.assetName,
    assetUrl: fx.assetUrl,
    assetSha256: fx.packed.sha256,
    releaseUrl: `${GITHUB_REPO_URL}/releases/tag/${fx.candTag}`
  };

  // A. Normal upgrade executed by v2.14.13's REAL version-update.mjs
  const slotOk = await extractGitTagInstalledDir(fx.tmp, "v2.14.13", "ok", fx.readReleaseArchive);
  const v21413Mod = await import(`${pathToFileURL(path.join(slotOk.installedRoot, "sidecars", "panel", "version-update.mjs")).href}?slot=ok`);
  const updateOk = v21413Mod.createPluginUpdater({
    sidecarDirectory: path.join(slotOk.installedRoot, "sidecars", "panel"),
    pluginsDirectory: path.dirname(slotOk.installedRoot),
    downloadOptions: { fetchImpl: fx.mockFetch },
    checkVersion: async () => releaseInfo
  });
  const upRes = await updateOk(fx.candVersion, {
    expectedAsset: { assetName: fx.packed.assetName, assetUrl: fx.assetUrl, assetSha256: fx.packed.sha256 }
  });
  assert.equal(upRes.ok, true, `v2.14.13 real updater failed: ${JSON.stringify(upRes)}`);
  assert.equal(JSON.parse(fs.readFileSync(path.join(slotOk.installedRoot, "plugin.json"), "utf8")).version, fx.candVersion);
  assert.equal(fs.existsSync(path.join(slotOk.installedRoot, UPDATE_MARKER_NAME)), false);
  for (const rel of EXPECTED_SPLIT_REF_RELS) {
    assert.ok(fs.statSync(path.join(slotOk.installedRoot, rel)).size > 0, `v2.14.13 upgraded install must have non-empty ${rel}`);
  }

  // Upgraded installation CLI boots cleanly and passes --sync-check --json
  const rChk = runCli(["--sync-check", "--config-dir", slotOk.cfgDir, "--state-dir", path.join(fx.tmp, "ok-st"), "--json"], {
    script: resolveInstalledCliPath(slotOk.installedRoot)
  });
  assert.equal(rChk.status, 0, rChk.stdout + rChk.stderr);
  assert.equal(JSON.parse(rChk.stdout).ok, true);

  // B. Interrupted mid-replace rollback executed by v2.14.13's REAL version-update.mjs restores v2.14.13 cleanly
  const slotRb = await extractGitTagInstalledDir(fx.tmp, "v2.14.13", "rb", fx.readReleaseArchive);
  const v21413ModRb = await import(
    `${pathToFileURL(path.join(slotRb.installedRoot, "sidecars", "panel", "version-update.mjs")).href}?slot=rb`
  );
  let moveCalls = 0;
  const failingMove = async (from, to) => {
    moveCalls += 1;
    if (moveCalls === 5) {
      const err = new Error("Injected EBUSY mid-upgrade");
      err.code = "EBUSY";
      throw err;
    }
    await fs.promises.rename(from, to);
  };
  const updateRb = v21413ModRb.createPluginUpdater({
    sidecarDirectory: path.join(slotRb.installedRoot, "sidecars", "panel"),
    pluginsDirectory: path.dirname(slotRb.installedRoot),
    downloadOptions: { fetchImpl: fx.mockFetch },
    move: failingMove,
    checkVersion: async () => releaseInfo
  });
  const rbRes = await updateRb(fx.candVersion, {
    expectedAsset: { assetName: fx.packed.assetName, assetUrl: fx.assetUrl, assetSha256: fx.packed.sha256 }
  });
  assert.equal(rbRes.ok, false);
  assert.equal(rbRes.diagnostics?.restored, true, `Expected clean rollback: ${JSON.stringify(rbRes)}`);
  assert.equal(JSON.parse(fs.readFileSync(path.join(slotRb.installedRoot, "plugin.json"), "utf8")).version, "2.14.13");
  assert.equal(fs.existsSync(path.join(slotRb.installedRoot, UPDATE_MARKER_NAME)), false);
  assert.equal(fs.existsSync(path.join(slotRb.installedRoot, "hooks", "stop.mjs")), true);
});

test("Phase 0 / Baseline 7c: real v2.15.0 Git tag updater upgrades cleanly to candidate ZIP and boots upgraded CLI", async (t) => {
  if (!fs.existsSync(path.join(PLUGIN_ROOT, "scripts", "pack-release.mjs")) || !fs.existsSync(path.join(PLUGIN_ROOT, ".git"))) {
    t.skip("real v2.15.0 git tag upgrade test runs from source repository only");
    return;
  }
  const tag215Probe = spawnSync("git", ["-C", PLUGIN_ROOT, "rev-parse", "--verify", "refs/tags/v2.15.0"], {
    encoding: "utf8",
    windowsHide: true
  });
  if (tag215Probe.status !== 0) {
    t.skip("git tag v2.15.0 not present in local checkout");
    return;
  }

  const fx = await buildCandidateReleaseFixture(t, "agy-cmd-v2150-upgrade-");
  const slot215 = await extractGitTagInstalledDir(fx.tmp, "v2.15.0", "v2150", fx.readReleaseArchive);
  const v215Mod = await import(`${pathToFileURL(path.join(slot215.installedRoot, "sidecars", "panel", "version-update.mjs")).href}?slot=v2150`);
  const releaseInfo215 = {
    status: "update",
    currentVersion: "2.15.0",
    latestVersion: fx.candVersion,
    releaseTag: fx.candTag,
    assetName: fx.packed.assetName,
    assetUrl: fx.assetUrl,
    assetSha256: fx.packed.sha256,
    releaseUrl: `${GITHUB_REPO_URL}/releases/tag/${fx.candTag}`
  };
  const update215 = v215Mod.createPluginUpdater({
    sidecarDirectory: path.join(slot215.installedRoot, "sidecars", "panel"),
    pluginsDirectory: path.dirname(slot215.installedRoot),
    downloadOptions: { fetchImpl: fx.mockFetch },
    checkVersion: async () => releaseInfo215
  });
  const up215 = await update215(fx.candVersion, {
    expectedAsset: { assetName: fx.packed.assetName, assetUrl: fx.assetUrl, assetSha256: fx.packed.sha256 }
  });
  assert.equal(up215.ok, true, `v2.15.0 real updater failed: ${JSON.stringify(up215)}`);
  assert.equal(JSON.parse(fs.readFileSync(path.join(slot215.installedRoot, "plugin.json"), "utf8")).version, fx.candVersion);
  for (const rel of EXPECTED_SPLIT_REF_RELS) {
    assert.ok(fs.statSync(path.join(slot215.installedRoot, rel)).size > 0, `v2.15.0 upgraded install must have non-empty ${rel}`);
  }
  const chk215 = runCli(["--sync-check", "--config-dir", slot215.cfgDir, "--state-dir", path.join(fx.tmp, "v2150-st"), "--json"], {
    script: resolveInstalledCliPath(slot215.installedRoot)
  });
  assert.equal(chk215.status, 0, chk215.stdout + chk215.stderr);
  assert.equal(JSON.parse(chk215.stdout).ok, true);
});

test("Phase 2 / Suite 8: rules/AGENTS.md exact RULE_BODY parity, skill/playbooks/matrix/detector invariants, and manifest schema", async () => {
  const cli = await import(pathToFileURL(MJS_SCRIPT).href);
  const disk = normalizeLf(fs.readFileSync(PLUGIN_RULE_PATH, "utf8"));
  assert.equal(disk, normalizeLf(cli.RULE_BODY));
  for (const needle of [
    "仅桌面", "exit_plan_mode", "[agy-cmd → /grill-me 追问]", "[agy-cmd → /plan 审批]",
    "`[agy-cmd 自动路由](sidecar://agy-cmd/panel/)`", "Swarm 成员", "强依赖或紧耦合禁止强行并行",
    "[agy-cmd → /swarm]", "[agy-cmd → /run-workflow]", "--tier --json", "重型准入",
    "纯只读免写审批", "获批执行轨", "点名 `/goal` 且授权免逐轮询问时", "待确认清单",
    "记待确认清单，跳过，续做独立项", "禁 `exit_plan_mode` 绕过"
  ]) {
    assert.equal(disk.includes(needle), true, `rules/AGENTS.md missing: ${needle}`);
  }
  assert.equal(disk.includes("[agy-cmd → 建议 /swarm]"), false);
  assert.equal(disk.startsWith("---"), false);
  const heavyGateProhibition = "免费、未知、IDE 或未读技能禁主动、禁亮重型徽标、禁私调 `swarm`";
  const workflowBadgePos = disk.indexOf("[agy-cmd → /run-workflow]");
  const swarmBadgePos = disk.indexOf("[agy-cmd → /swarm]");
  assert.ok(workflowBadgePos >= 0 && swarmBadgePos >= 0);
  for (const gateToken of [
    "重型先读 `agy-cmd`",
    "--tier --json",
    "planTier=paid",
    "Antigravity App",
    "开放对应工具",
    heavyGateProhibition
  ]) {
    const pos = disk.indexOf(gateToken);
    assert.ok(pos >= 0, `rules/AGENTS.md missing gate clause: ${gateToken}`);
    assert.ok(pos < workflowBadgePos, `${gateToken} (pos ${pos}) must precede [agy-cmd → /run-workflow] (pos ${workflowBadgePos})`);
    assert.ok(pos < swarmBadgePos, `${gateToken} (pos ${pos}) must precede [agy-cmd → /swarm] (pos ${swarmBadgePos})`);
  }

  const skillDir = path.join(PLUGIN_ROOT, "skills", "agy-cmd");
  const refsDir = path.join(skillDir, "references");
  const skill = fs.readFileSync(path.join(skillDir, "SKILL.md"), "utf8");
  for (const needle of [
    'model="inherit"', "编码选内置 `self`，只读选内置 `research`", "/swarm execute our plan",
    "显式工具调用授权", "含 `swarm_pane` 先读", "先读 `run-workflow`", "`OWNS`/`MUST NOT TOUCH`/`DONE MEANS`",
    "两类未知二分法", "decision-complete", "open_board",
    "Goal · 长程治理闭环", "swarm_monitor", "[agy-cmd → 建议 /compact]", "/compact <保留重点与后续任务>",
    "[agy-cmd → 自动换视角排查]", "configRev",
    "references/cli-config.md", "references/desktop-commands-matrix.md",
    "references/swarm-playbook.md", "references/workflow-playbook.md", "references/goal-teamwork-playbook.md"
  ]) {
    assert.equal(skill.includes(needle), true, `SKILL.md missing: ${needle}`);
  }
  for (const banned of ["dart-coder", "dart-reviewer", "cmd-verifier"]) {
    assert.equal(skill.includes(banned), false, `SKILL.md must not mention deprecated ${banned}`);
  }

  const cliDoc = fs.readFileSync(path.join(refsDir, "cli-config.md"), "utf8");
  for (const flag of [
    "--install", "--remove", "--status", "--tier", "--sync-check", "--reset-stats", "--standalone", "--json",
    "--auto-retry", "--retry-scope", "--plan-tier", "--boost", "--boost-after-plan-approval",
    "--pre-plan-review", "--free-plan-review", "--light-executor", "--light-executor-model",
    "--delivery-test-gate", "--delivery-test-cmd", "--repro-before-fix", "--anti-bloat-guard",
    "--free-fallback", "--plan-fallback",
    "--auto-update-check", "--auto-update-install", "--update-source", "--config-dir", "--state-dir",
    "-h", "--help", "setup_auto_router.py"
  ]) {
    assert.equal(cliDoc.includes(flag), true, `cli-config.md missing CLI option: ${flag}`);
  }
  assert.match(cliDoc, /--boost-after-plan-approval[^\n]*20%–55%/);
  assert.match(cliDoc, /--strict-delivery[^\n]*20%–55%/);
  assert.match(cliDoc, /--pre-plan-review[^\n]*20%–55%/);

  const swarmCard = fs.readFileSync(path.join(refsDir, "swarm-playbook.md"), "utf8");
  for (const needle of [
    "默认省略 `model`", "新版 Swarm 运行时协议要点", "open_board", "#seq",
    "选模合规", "flash_lite", "swarm_pane", "swarm_monitor", "Team Harness", "Swarm 启动前自检清单",
    "[dead_end]", "仅停当前分支", "复现清单", "make this 100x faster"
  ]) {
    assert.equal(swarmCard.includes(needle), true, `swarm-playbook.md missing: ${needle}`);
  }

  const workflowCard = fs.readFileSync(path.join(refsDir, "workflow-playbook.md"), "utf8");
  for (const needle of ["Workflow 1", "Workflow 2", "Fan-in Guard", "免费默认或 IDE"]) {
    assert.equal(workflowCard.includes(needle), true, `workflow-playbook.md missing: ${needle}`);
  }

  const goalCard = fs.readFileSync(path.join(refsDir, "goal-teamwork-playbook.md"), "utf8");
  for (const needle of [
    "Goal · 长程治理闭环", "GOAL_COMPLETE", "Teamwork", "development", "Subagents", "Boost", "复现清单",
    "Boris 三要素", "深度破局放大器",
    "delete half the codebase without breaking anything",
    "make this 100x faster",
    "turn every bug we've ever fixed into a property test",
    "find all implicit invariants, formally prove them or find counterexamples"
  ]) {
    assert.equal(goalCard.includes(needle), true, `goal-teamwork-playbook.md missing: ${needle}`);
  }

  const playbooksStub = fs.readFileSync(path.join(refsDir, "multi-agent-playbooks.md"), "utf8");
  assert.ok(Buffer.byteLength(normalizeLf(playbooksStub), "utf8") > 0);
  assert.ok(Buffer.byteLength(normalizeLf(playbooksStub), "utf8") <= 900);
  for (const target of ["swarm-playbook.md", "workflow-playbook.md", "goal-teamwork-playbook.md", "desktop-commands-matrix.md"]) {
    assert.equal(playbooksStub.includes(target), true, `multi-agent-playbooks.md stub missing: ${target}`);
  }

  const matrix = fs.readFileSync(path.join(refsDir, "desktop-commands-matrix.md"), "utf8");
  for (const needle of [
    "[skip-interview]", "TypeName='teamwork'", "v2.21.0+", "v1.2.15+",
    "IDE / IDE 扩展不支持", "/compact <保留重点与后续任务>",
    "swarm-playbook.md", "workflow-playbook.md", "goal-teamwork-playbook.md"
  ]) {
    assert.equal(matrix.includes(needle), true, `matrix missing: ${needle}`);
  }

  // Verify every relative markdown link in SKILL.md and references/*.md resolves to an existing file
  const linkDocs = [
    path.join(skillDir, "SKILL.md"),
    ...fs.readdirSync(refsDir).filter((f) => f.endsWith(".md")).map((f) => path.join(refsDir, f))
  ];
  for (const docPath of linkDocs) {
    const content = fs.readFileSync(docPath, "utf8");
    for (const m of content.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
      const target = m[1].trim();
      if (/^(https?:|sidecar:|mailto:|#)/.test(target)) continue;
      const cleanRel = target.split("#")[0];
      if (!cleanRel) continue;
      const resolved = path.resolve(path.dirname(docPath), cleanRel);
      assert.equal(fs.existsSync(resolved), true, `Broken relative link ${target} in ${path.relative(PLUGIN_ROOT, docPath)}`);
    }
  }

  const detectorSrc = fs.readFileSync(path.join(PLUGIN_ROOT, "hooks/lib/detector.mjs"), "utf8");
  for (const needle of [
    "1-based line number", "existing test assertions", "Plan Reconciliation:",
    "已实现 / 遗漏 / 偏离原方案", "pre_plan_cold_review", "[agy-cmd → 自动换视角排查]"
  ]) {
    assert.equal(detectorSrc.includes(needle), true, `detector.mjs missing: ${needle}`);
  }
  assert.equal(detectorSrc.includes("TypeName='cmd-verifier'"), false);
  assert.equal(detectorSrc.includes('"dart-reviewer"'), false);
  assert.equal(fs.existsSync(path.join(PLUGIN_ROOT, "agents")), false, "deprecated agents/ dir must not exist");

  // Manifest, hooks, sidecar & bundle-manifest schema (including relative standaloneSkillFiles <-> DEFAULT_STANDALONE_SKILL_FILES parity)
  const pluginMeta = JSON.parse(fs.readFileSync(PLUGIN_JSON_PATH, "utf8"));
  const pkgMeta = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, "utf8"));
  assert.equal(pluginMeta.name, "agy-cmd");
  assert.equal(pluginMeta.version, pkgMeta.version);
  assert.equal(fs.existsSync(path.join(PLUGIN_ROOT, pluginMeta.logo)), true);
  assert.equal(
    fs.readFileSync(path.join(PLUGIN_ROOT, "sidecars/panel/index.html"), "utf8").includes(`<span class="ver-pill">v${pkgMeta.version}</span>`),
    true
  );
  const bm = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "sidecars/panel/bundle-manifest.json"), "utf8"));
  assert.deepEqual([...bm.standaloneSkillFiles].sort(), [...cli.DEFAULT_STANDALONE_SKILL_FILES].sort());
  for (const rel of bm.standaloneSkillFiles) {
    assert.equal(rel.startsWith("skills/agy-cmd/"), false, `standaloneSkillFiles must stay skill-relative: ${rel}`);
    assert.equal(bm.requiredFiles.includes(`skills/agy-cmd/${rel}`), true, `requiredFiles missing skills/agy-cmd/${rel}`);
  }
  assert.equal(bm.standaloneSkillFiles.includes("scripts/setup-auto-router.mjs"), true);
  assert.equal(bm.requiredFiles.includes("skills/agy-cmd/scripts/setup-auto-router.mjs"), true);
  assert.equal(bm.requiredFiles.includes("skills/agy-cmd/scripts/setup_auto_router.py"), true);
  assert.equal(bm.replaceTailFiles.includes("skills/agy-cmd/scripts/setup-auto-router.mjs"), true);
  assert.deepEqual(cli.validateHooksJson(PLUGIN_ROOT, HOOKS_JSON_PATH), []);
  assert.deepEqual(cli.validateSidecar(PLUGIN_ROOT), []);
});

test("Phase 2 / Suite 9: env dir precedence parity, gh auth timeout fail-open, committed_stale, and Mode A hooks migration", async (t) => {
  const cli = await import(pathToFileURL(MJS_SCRIPT).href);
  const common = await import(pathToFileURL(path.join(PLUGIN_ROOT, "hooks/lib/common.mjs")).href);
  const tmp = makeTmpDir(t, "agy-cmd-env-");

  const agyCfg = path.join(tmp, "agy-cfg");
  const gemCfg = path.join(tmp, "gem-cfg");
  const agyGem = path.join(tmp, "custom-gemini");
  const gemHome = path.join(tmp, "gem-home");
  const userHome = path.join(tmp, "user-home");
  const baseEnv = { USERPROFILE: userHome, HOME: userHome };

  assert.equal(cli.resolveConfigDir(null, { ...baseEnv, ANTIGRAVITY_CONFIG_DIR: agyCfg, GEMINI_CONFIG_DIR: gemCfg }), path.resolve(agyCfg));
  assert.equal(cli.resolveConfigDir(null, { ...baseEnv, GEMINI_CONFIG_DIR: gemCfg, ANTIGRAVITY_GEMINI_DIR: agyGem }), path.resolve(gemCfg));
  assert.equal(cli.resolveConfigDir(null, { ...baseEnv, ANTIGRAVITY_GEMINI_DIR: agyGem, GEMINI_HOME: gemHome }), path.join(path.resolve(agyGem), "config"));
  assert.equal(cli.resolveConfigDir(null, { ...baseEnv, ANTIGRAVITY_GEMINI_DIR: "relative/gemini", GEMINI_HOME: gemHome }), path.join(path.resolve(gemHome), ".gemini", "config"));
  assert.equal(cli.resolveConfigDir(null, { ...baseEnv, ANTIGRAVITY_GEMINI_DIR: agyGem, GEMINI_HOME: gemHome }), common.resolveConfigDir({ ...baseEnv, ANTIGRAVITY_GEMINI_DIR: agyGem, GEMINI_HOME: gemHome }));
  assert.equal(cli.resolveStateDir(null, { ...baseEnv, ANTIGRAVITY_GEMINI_DIR: agyGem, GEMINI_HOME: gemHome }), common.resolveStateDir({ ...baseEnv, ANTIGRAVITY_GEMINI_DIR: agyGem, GEMINI_HOME: gemHome }));
  assert.equal(
    cli.resolveStateDir(null, { ...baseEnv, PLUGIN_DATA: path.join(tmp, "plugin_data", "agy-dart") }),
    path.join(path.resolve(tmp), "plugin_data", "agy-cmd")
  );

  // gh CLI auth timeout & custom PATH fail-open
  assert.equal(cli.isGhCliAuthenticated({ binName: "definitely-missing-gh-xyz-999" }), false);
  const noGhEnv = { ...process.env, PATH: path.join(tmp, "empty-bin"), Path: path.join(tmp, "empty-bin") };
  assert.equal(cli.isGhCliAuthenticated({ binName: "gh", env: noGhEnv }), false);
  assert.equal(cli.isGhCliAuthenticated({ binName: process.execPath, args: ["-e", "process.exit(1)"] }), false);
  assert.equal(cli.isGhCliAuthenticated({ binName: process.execPath, args: ["-e", "process.exit(0)"] }), true);
  const t0 = Date.now();
  assert.equal(cli.isGhCliAuthenticated({ binName: process.execPath, args: ["-e", "setTimeout(()=>{},5000)"], timeoutMs: 200 }), false);
  assert.ok(Date.now() - t0 < 1500, "gh auth timeout must fail open quickly");

  // committed_stale marker state even with live PID
  const nowMs = Date.now();
  assert.equal(
    cli.evaluateUpdateMarkerState(JSON.stringify({ schemaVersion: 2, pid: process.pid, startedAt: nowMs, phase: "committed" }), nowMs, { nowMs, isPidAliveFn: () => true }),
    "committed_stale"
  );

  // In-place --install migrates Mode B hooks.json -> Mode A, and skips mutation inside Git checkout
  const cfg = path.join(tmp, "cfg");
  const st = path.join(tmp, "st");
  const pDir = path.join(cfg, "plugins", "agy-cmd");
  assert.equal(runCli(["--install", "--config-dir", cfg, "--state-dir", st, "--json"]).status, 0);
  const rawStaticHooks = fs.readFileSync(HOOKS_JSON_PATH);
  fs.writeFileSync(path.join(pDir, "hooks.json"), rawStaticHooks);
  const installedCli = resolveInstalledCliPath(pDir);
  assert.equal(runCli(["--install", "--config-dir", cfg, "--state-dir", st, "--json"], { script: installedCli }).status, 0);
  const migratedHooks = fs.readFileSync(path.join(pDir, "hooks.json"), "utf8");
  assert.equal(migratedHooks.includes("node -e"), false);
  assert.ok(Buffer.byteLength(migratedHooks, "utf8") < 2048);

  // Inside Git checkout: in-place --install never mutates hooks.json
  fs.writeFileSync(path.join(pDir, "hooks.json"), rawStaticHooks);
  fs.mkdirSync(path.join(pDir, ".git"), { recursive: true });
  assert.equal(runCli(["--install", "--config-dir", cfg, "--state-dir", st, "--json"], { script: installedCli }).status, 0);
  assert.equal(fs.readFileSync(path.join(pDir, "hooks.json")).equals(rawStaticHooks), true);
});

test("Phase 2 / Suite 10: mid-replace rollback, retry rollback preserving bootstrap tail files, and concurrent tx marker ownership", async (t) => {
  const cli = await import(pathToFileURL(MJS_SCRIPT).href);
  const updateMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, "sidecars/panel/version-update.mjs")).href);
  const tmp = makeTmpDir(t, "agy-cmd-tx-");

  // 1. Mid-replace failure rolls back cleanly without leaving marker
  const pDir = path.join(tmp, "cfg1", "plugins", "agy-cmd");
  assert.equal(cli.syncPluginBundleIfNeeded(pDir, { libs: { updateMod } }), true);
  const origCommon = fs.readFileSync(path.join(pDir, "hooks/lib/common.mjs"), "utf8");
  assert.throws(() => cli.syncPluginBundleIfNeeded(pDir, { libs: { updateMod }, failAfterMoves: 3 }), /Injected move failure/);
  assert.equal(fs.existsSync(path.join(pDir, UPDATE_MARKER_NAME)), false);
  assert.equal(fs.readFileSync(path.join(pDir, "hooks/lib/common.mjs"), "utf8"), origCommon);

  // 2. Retry interrupted rollback preserves all bootstrap tail files even when legacy client consumed prev/
  const root = path.join(tmp, "retry", "plugins", "agy-cmd");
  const work = path.join(path.dirname(root), ".agy-cmd-update-retry");
  const prev = path.join(work, "backup", "prev");
  const files = ["hooks/stop.mjs", ...cli.REPLACE_TAIL_FILES];
  for (const rel of files) {
    for (const [dir, val] of [[root, "new"], [prev, "old"]]) {
      const dst = path.join(dir, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, rel === "plugin.json" ? JSON.stringify({ version: val }) : val, "utf8");
    }
  }
  fs.mkdirSync(path.join(work, "next"), { recursive: true });
  fs.writeFileSync(path.join(work, UPDATE_JOURNAL_NAME), JSON.stringify({
    orderedInstall: files, preexistingPaths: files, obsoleteFiles: [], previousVersion: "old", freshInstall: false, token: "retry"
  }));
  const marker = path.join(root, UPDATE_MARKER_NAME);
  fs.writeFileSync(marker, JSON.stringify({ phase: "recovery", token: "retry", workDirName: path.basename(work) }));

  assert.throws(() => cli.recoverInterruptedUpdate(root, {
    moveFn: (s, d) => {
      if (path.resolve(s) === path.resolve(path.join(root, "hooks/stop.mjs"))) throw new Error("temporarily locked");
      fs.mkdirSync(path.dirname(d), { recursive: true });
      fs.renameSync(s, d);
    }
  }));
  assert.equal(cli.readPluginVersionSync(root), "old");
  assert.equal(fs.existsSync(marker), true);
  const serverRel = "sidecars/panel/server.mjs";
  const cliRel = "skills/agy-cmd/scripts/setup-auto-router.mjs";
  fs.unlinkSync(path.join(prev, cliRel));
  fs.unlinkSync(path.join(prev, serverRel));
  fs.mkdirSync(path.dirname(path.join(work, "next", serverRel)), { recursive: true });
  fs.renameSync(path.join(root, serverRel), path.join(work, "next", serverRel));
  assert.equal(cli.recoverInterruptedUpdate(root).status, "recovered");
  assert.equal(fs.existsSync(marker), false);
  assert.equal(fs.existsSync(work), false);
  assert.equal(cli.readPluginVersionSync(root), "old");
  for (const rel of files.slice(0, -1)) assert.equal(fs.readFileSync(path.join(root, rel), "utf8"), "old");

  // 3. Committed sync cannot delete a concurrent Transaction B's marker
  const targetDir = path.join(tmp, "tx-conc", "plugins", "agy-cmd");
  const mp = path.join(targetDir, UPDATE_MARKER_NAME);
  const workB = path.join(path.dirname(targetDir), ".agy-cmd-update-txb");
  const tokenB = "1122334455667788";
  let injected = false;
  cli.syncPluginBundleIfNeeded(targetDir, {
    libs: { updateMod },
    afterCommitHook: () => {
      assert.equal(cli.recoverInterruptedUpdate(targetDir, { reclaimStale: true, isPidAliveFn: () => true }).status, "cleaned_committed");
      const rel = "hooks/lib/state.mjs";
      const orig = fs.readFileSync(path.join(targetDir, rel));
      fs.mkdirSync(path.join(workB, "next"), { recursive: true });
      fs.mkdirSync(path.dirname(path.join(workB, "backup/prev", rel)), { recursive: true });
      fs.writeFileSync(path.join(workB, "backup/prev", rel), orig);
      fs.writeFileSync(path.join(targetDir, rel), "// interrupted tx B\n");
      const curVer = cli.readPluginVersionSync(targetDir);
      fs.writeFileSync(path.join(workB, UPDATE_JOURNAL_NAME), JSON.stringify({
        schemaVersion: 2, token: tokenB, source: "node-cli", previousVersion: curVer, targetVersion: "9.9.9",
        freshInstall: false, orderedInstall: [rel], preexistingPaths: [rel], obsoleteFiles: []
      }));
      fs.writeFileSync(mp, JSON.stringify({
        schemaVersion: 2, pid: 99999999, token: tokenB, source: "node-cli", startedAt: Date.now() - 1000,
        previousVersion: curVer, targetVersion: "9.9.9", workDirName: path.basename(workB), journalFile: UPDATE_JOURNAL_NAME, phase: "replacing"
      }) + "\n");
      injected = true;
    }
  });
  assert.equal(injected, true);
  assert.equal(fs.existsSync(mp), true, "Tx A must NOT unlink Tx B's marker");
  assert.equal(JSON.parse(fs.readFileSync(mp, "utf8")).token, tokenB);
  assert.equal(cli.recoverInterruptedUpdate(targetDir, { reclaimStale: true, isPidAliveFn: () => false }).status, "recovered");
  assert.equal(fs.readFileSync(path.join(targetDir, "hooks/lib/state.mjs"), "utf8").includes("interrupted tx B"), false);
  assert.equal(fs.existsSync(mp), false);
});

test("Phase 2 / Suite 11: shared pure-Node ZIP extractor sync, security bounds, Python-free offline install (Win/POSIX), and legacy AGY_CMD_VERSION/archive fallback", async (t) => {
  const tmp = makeTmpDir(t, "agy-cmd-installer-");
  const psBytes = fs.readFileSync(path.join(PLUGIN_ROOT, "install.ps1"));
  const shBytes = fs.readFileSync(path.join(PLUGIN_ROOT, "install.sh"));
  assert.equal(shBytes.includes(0x0d), false, "install.sh must remain pure LF");
  assert.equal(psBytes.includes(Buffer.from("\r\n")), true, "install.ps1 must retain CRLF");

  const psText = psBytes.toString("utf8");
  const shText = shBytes.toString("utf8");
  const pkgVer = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, "utf8")).version;
  const expectedTag = `v${pkgVer}`;
  for (const [name, txt] of [["install.ps1", psText], ["install.sh", shText]]) {
    assert.equal(txt.includes(expectedTag), true, `${name} must reference ${expectedTag}`);
    assert.equal(txt.includes("process.versions.node"), true, `${name} must check Node >= 20`);
    assert.equal(txt.includes("Python 3.8+ is required to configure"), false, `${name} must not require Python upfront`);
    assert.equal(txt.includes("git clone"), false);
    assert.equal(txt.includes("archive/refs/heads/main"), false);
  }
  for (const needle of ["--connect-timeout", "--max-time", "AbortSignal.timeout", 'redirect:"manual"', "trap 'exit 130' INT", "trap 'exit 143' TERM"]) {
    assert.equal(shText.includes(needle), true, `install.sh missing security/trap guard: ${needle}`);
  }
  for (const needle of ["-TimeoutSec", "AllowAutoRedirect = $false", '$ErrorActionPreference = "Continue"']) {
    assert.equal(psText.includes(needle), true, `install.ps1 missing security/error guard: ${needle}`);
  }

  // Verify BOTH installers embed the exact same byte-identical shared pure-Node ZIP block
  const helperScript = path.join(PLUGIN_ROOT, "scripts", "installer-zip-helper.mjs");
  const startMark = "// AGY_CMD_INSTALLER_ZIP_START";
  const endMark = "// AGY_CMD_INSTALLER_ZIP_END";
  const extractBlock = (txt) => {
    const n = txt.replace(/\r\n/g, "\n");
    const s = n.indexOf(startMark), e = n.indexOf(endMark);
    return s >= 0 && e > s ? n.slice(s, e + endMark.length) : "";
  };
  const psBlock = extractBlock(psText);
  const shBlock = extractBlock(shText);
  assert.ok(psBlock.length > 500, "install.ps1 must embed shared ZIP block");
  assert.equal(psBlock, shBlock, "install.ps1 and install.sh MUST embed byte-identical ZIP extractor");
  if (fs.existsSync(helperScript)) {
    const helper = await import(pathToFileURL(helperScript).href);
    assert.equal(psBlock, helper.INSTALLER_ZIP_NODE_SCRIPT, "installers must match scripts/installer-zip-helper.mjs");
  }

  // Unit-test the shared pure-Node ZIP extractor directly: flat ZIP, bad SHA, path traversal, symlink, >2000 entries
  const { computeCrc32 } = await import(pathToFileURL(path.join(PLUGIN_ROOT, "sidecars/panel/update-archive.mjs")).href);
  const { deflateRawSync } = await import("node:zlib");
  function buildRawZip(items) {
    const locals = [], cds = [];
    let off = 0;
    for (const it of items) {
      const nameB = Buffer.from(it.name, "utf8");
      const raw = Buffer.isBuffer(it.data) ? it.data : Buffer.from(it.data || "", "utf8");
      const comp = it.store || raw.length === 0 ? raw : deflateRawSync(raw);
      const method = it.store || raw.length === 0 ? 0 : 8;
      const crc = computeCrc32(raw);
      const extAttr = ((it.unixMode ?? 0o100644) << 16) >>> 0;
      const l = Buffer.alloc(30);
      l.writeUInt32LE(0x04034b50, 0); l.writeUInt16LE(20, 4); l.writeUInt16LE(0x0800, 6); l.writeUInt16LE(method, 8);
      l.writeUInt32LE(crc >>> 0, 14); l.writeUInt32LE(comp.length, 18); l.writeUInt32LE(raw.length, 22); l.writeUInt16LE(nameB.length, 26);
      locals.push(l, nameB, comp);
      const c = Buffer.alloc(46);
      c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(0x0314, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(method, 10);
      c.writeUInt32LE(crc >>> 0, 16); c.writeUInt32LE(comp.length, 20); c.writeUInt32LE(raw.length, 24); c.writeUInt16LE(nameB.length, 28);
      c.writeUInt32LE(extAttr, 38); c.writeUInt32LE(off, 42);
      cds.push(c, nameB);
      off += l.length + nameB.length + comp.length;
    }
    const cdBuf = Buffer.concat(cds);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(items.length, 8); eocd.writeUInt16LE(items.length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(off, 16);
    return Buffer.concat([...locals, cdBuf, eocd]);
  }

  const extractorFile = path.join(tmp, "extract.cjs");
  fs.writeFileSync(extractorFile, psBlock, "utf8");
  const runExtractor = (zipBuf, name, { badSha = false } = {}) => {
    const zp = path.join(tmp, `${name}.zip`);
    const out = path.join(tmp, `out-${name}`);
    fs.writeFileSync(zp, zipBuf);
    fs.mkdirSync(out, { recursive: true });
    const sha = badSha ? "0".repeat(64) : crypto.createHash("sha256").update(zipBuf).digest("hex");
    return spawnSync(process.execPath, [extractorFile, `--zip=${zp}`, "--sums=", `--sha=${sha}`, `--out=${out}`], {
      encoding: "utf8",
      windowsHide: true
    });
  };

  // Flat ZIP with setup-auto-router.mjs resolves to mjs with zero stderr pollution
  const flatOk = runExtractor(buildRawZip([{ name: "skills/agy-cmd/scripts/setup-auto-router.mjs", data: "// ok\n" }]), "flat-mjs");
  assert.equal(flatOk.status, 0, flatOk.stderr);
  assert.equal(flatOk.stderr, "", "ZIP extractor must not emit progress info to stderr (breaks PowerShell 5.1)");
  assert.match(flatOk.stdout.trim(), /^mjs\t[0-9a-f]{64}\t.*setup-auto-router\.mjs$/);

  // Legacy ZIP with ONLY setup_auto_router.py resolves to py with zero stderr pollution
  const legacyPy = runExtractor(buildRawZip([{ name: "agy-cmd-v2.14.13/skills/agy-cmd/scripts/setup_auto_router.py", data: "# legacy\n" }]), "legacy-py");
  assert.equal(legacyPy.status, 0, legacyPy.stderr);
  assert.equal(legacyPy.stderr, "", "ZIP extractor must not emit progress info to stderr");
  assert.match(legacyPy.stdout.trim(), /^py\t[0-9a-f]{64}\t.*setup_auto_router\.py$/);

  // Security rejections: bad SHA, path traversal, dot entries, symlink, >2000 entries
  assert.notEqual(runExtractor(buildRawZip([{ name: "a.txt", data: "x" }]), "bad-sha", { badSha: true }).status, 0);
  assert.notEqual(runExtractor(buildRawZip([{ name: "../escape.txt", data: "x" }]), "trav").status, 0);
  for (const [tag, badName] of [["dot", "."], ["dot-slash", "./"], ["mid-dot", "a/./b.txt"]]) {
    const dotRes = runExtractor(buildRawZip([{ name: badName, data: "x" }]), tag);
    assert.notEqual(dotRes.status, 0, `ZIP entry ${JSON.stringify(badName)} must be rejected`);
    assert.match(dotRes.stderr, /Error: Unsafe archive path:/, `ZIP entry ${JSON.stringify(badName)} must fail cleanly without uncaught EISDIR stack`);
    assert.doesNotMatch(dotRes.stderr, /EISDIR/);
  }
  assert.notEqual(runExtractor(buildRawZip([{ name: "link", data: "/etc/passwd", unixMode: 0o120777 }]), "symlink").status, 0);
  const tooMany = Array.from({ length: 2001 }, (_, i) => ({ name: `f${i}.txt`, data: "a", store: true }));
  assert.notEqual(runExtractor(buildRawZip(tooMany), "too-many").status, 0);

  // Pack real release ZIP (or synthetic minimal archive if running inside unpacked ZIP without scripts/)
  const packScript = path.join(PLUGIN_ROOT, "scripts", "pack-release.mjs");
  if (!fs.existsSync(packScript)) return;
  const { packRelease } = await import(pathToFileURL(packScript).href);
  const packed = await packRelease({ repoRoot: PLUGIN_ROOT, outDir: path.join(tmp, "rel") });

  // Build Python-free PATH containing node + OS essentials (NO python/python3!)
  const nodeDir = path.dirname(process.execPath);
  const pyFreeEnv = { ...process.env };
  delete pyFreeEnv.PATH;
  delete pyFreeEnv.Path;
  delete pyFreeEnv.AGY_CMD_VERSION;
  const winSys = path.join(process.env.SystemRoot || "C:\\Windows", "System32");
  const psDir = path.join(winSys, "WindowsPowerShell", "v1.0");
  const pyFreePath = process.platform === "win32" ? [nodeDir, winSys, psDir].join(path.delimiter) : [nodeDir, "/bin", "/usr/bin"].join(path.delimiter);
  pyFreeEnv.PATH = pyFreePath;
  if (process.platform === "win32") pyFreeEnv.Path = pyFreePath;

  // Legacy .py-only archive for Python-free rejection + real positive Python fallback verification
  const legacyMarkerScript = [
    "import json, os, sys",
    "cfg = ''",
    "for i, a in enumerate(sys.argv):",
    "  if a == '--config-dir' and i + 1 < len(sys.argv): cfg = sys.argv[i + 1]",
    "if cfg:",
    "  os.makedirs(cfg, exist_ok=True)",
    "  with open(os.path.join(cfg, 'legacy-py-ran.json'), 'w', encoding='utf-8') as f:",
    "    json.dump({'argv': sys.argv[1:]}, f)",
    "sys.exit(0)"
  ].join("\n") + "\n";
  const legacyArchiveBuf = buildRawZip([{ name: "agy-cmd-v2.14.13/skills/agy-cmd/scripts/setup_auto_router.py", data: legacyMarkerScript }]);
  const legacyZipPath = path.join(tmp, "agy-cmd-v2.14.13-legacy.zip");
  const legacySha = crypto.createHash("sha256").update(legacyArchiveBuf).digest("hex");
  fs.writeFileSync(legacyZipPath, legacyArchiveBuf);

  if (process.platform === "win32") {
    const psExe = path.join(psDir, "powershell.exe");
    const psCfg = path.join(tmp, "ps-cfg");
    const psSt = path.join(tmp, "ps-st");
    // 1. Python-free offline install succeeds!
    const psOk = spawnSync(
      psExe,
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(PLUGIN_ROOT, "install.ps1"),
       "--archive", packed.zipPath, "--checksums", packed.sumsPath, "--config-dir", psCfg, "--state-dir", psSt],
      { encoding: "utf8", env: pyFreeEnv, windowsHide: true }
    );
    assert.equal(psOk.status, 0, `Python-free install.ps1 failed:\n${psOk.stdout}\n${psOk.stderr}`);
    assert.equal(psOk.stderr.trim(), "", `install.ps1 must emit zero stderr on success (no PowerShell NativeCommandError): ${psOk.stderr}`);
    assert.match(psOk.stdout, /\[agy-cmd\] SHA-256 verified \([0-9a-f]{64}\)\./);
    assert.equal(fs.existsSync(path.join(psCfg, "plugins", "agy-cmd", "plugin.json")), true);
    assert.equal(runCli(["--sync-check", "--config-dir", psCfg, "--state-dir", psSt, "--json"], { env: pyFreeEnv }).status, 0);

    // 2. Bad AGY_CMD_VERSION=main rejected
    const psBadEnvVer = spawnSync(
      psExe,
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(PLUGIN_ROOT, "install.ps1")],
      { encoding: "utf8", env: { ...pyFreeEnv, AGY_CMD_VERSION: "main" }, windowsHide: true }
    );
    assert.notEqual(psBadEnvVer.status, 0);

    // 3. Legacy .py-only archive fails cleanly with clear Python message under Python-free PATH
    const psLegacyNoPy = spawnSync(
      psExe,
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(PLUGIN_ROOT, "install.ps1"),
       "--archive", legacyZipPath, "--sha256", legacySha],
      { encoding: "utf8", env: pyFreeEnv, windowsHide: true }
    );
    assert.notEqual(psLegacyNoPy.status, 0);
    assert.match(psLegacyNoPy.stderr + psLegacyNoPy.stdout, /Python 3\.8\+/);

    // 4. Positive legacy .py fallback when Python is present on PATH
    if (PYTHON_BIN) {
      const psLegCfg = path.join(tmp, "ps-leg-cfg");
      const psLegOk = spawnSync(
        psExe,
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(PLUGIN_ROOT, "install.ps1"),
         "--archive", legacyZipPath, "--sha256", legacySha, "--config-dir", psLegCfg],
        { encoding: "utf8", env: process.env, windowsHide: true }
      );
      assert.equal(psLegOk.status, 0, `install.ps1 legacy Python fallback failed:\n${psLegOk.stdout}\n${psLegOk.stderr}`);
      const marker = JSON.parse(fs.readFileSync(path.join(psLegCfg, "legacy-py-ran.json"), "utf8"));
      assert.equal(marker.argv.includes("--install"), true);
    }
  }

  // POSIX sh offline install check when `sh` is present (Linux/macOS or Windows Git Bash)
  const shProbe = spawnSync("sh", ["-c", "echo ok"], { encoding: "utf8", windowsHide: true });
  if (!shProbe.error && shProbe.status === 0) {
    const shBinProbe = process.platform === "win32"
      ? spawnSync("where.exe", ["sh"], { encoding: "utf8", windowsHide: true })
      : { status: 0, stdout: "/bin/sh\n" };
    const shExe = (shBinProbe.stdout || "").split(/\r?\n/).map((l) => l.trim()).find(Boolean) || "sh";
    const shBinDir = path.dirname(shExe);
    const posixPyFreeEnv = { ...pyFreeEnv };
    // Ensure sh/cut/mktemp/rm are reachable without adding Python directories
    const posixDirs = process.platform === "win32" ? [nodeDir, shBinDir, winSys] : [nodeDir, "/bin", "/usr/bin"];
    posixPyFreeEnv.PATH = posixDirs.join(path.delimiter);
    if (process.platform === "win32") posixPyFreeEnv.Path = posixPyFreeEnv.PATH;

    const shCfg = path.join(tmp, "sh-cfg");
    const shSt = path.join(tmp, "sh-st");
    const shOk = spawnSync(
      shExe,
      [path.join(PLUGIN_ROOT, "install.sh"), "--archive", packed.zipPath, "--checksums", packed.sumsPath,
       "--config-dir", shCfg, "--state-dir", shSt],
      { encoding: "utf8", env: posixPyFreeEnv, windowsHide: true }
    );
    assert.equal(shOk.status, 0, `Python-free install.sh failed:\n${shOk.stdout}\n${shOk.stderr}`);
    assert.equal(shOk.stderr.trim(), "", `install.sh must emit zero stderr on success: ${shOk.stderr}`);
    assert.match(shOk.stdout, /\[agy-cmd\] SHA-256 verified \([0-9a-f]{64}\)\./);
    assert.equal(fs.existsSync(path.join(shCfg, "plugins", "agy-cmd", "plugin.json")), true);

    const shBadEnvVer = spawnSync(
      shExe,
      [path.join(PLUGIN_ROOT, "install.sh")],
      { encoding: "utf8", env: { ...posixPyFreeEnv, AGY_CMD_VERSION: "main" }, windowsHide: true }
    );
    assert.notEqual(shBadEnvVer.status, 0);

    // Symmetric Python-free legacy .py-only archive rejection in install.sh
    const shLegacyNoPy = spawnSync(
      shExe,
      [path.join(PLUGIN_ROOT, "install.sh"), "--archive", legacyZipPath, "--sha256", legacySha],
      { encoding: "utf8", env: posixPyFreeEnv, windowsHide: true }
    );
    if (process.platform === "win32" || !fs.existsSync("/usr/bin/python3")) {
      assert.notEqual(shLegacyNoPy.status, 0);
      assert.match(shLegacyNoPy.stderr + shLegacyNoPy.stdout, /Python 3\.8\+/);
    }

    // Positive legacy .py fallback in install.sh when Python is available
    if (PYTHON_BIN) {
      const shLegCfg = path.join(tmp, "sh-leg-cfg");
      const shLegOk = spawnSync(
        shExe,
        [path.join(PLUGIN_ROOT, "install.sh"), "--archive", legacyZipPath, "--sha256", legacySha, "--config-dir", shLegCfg],
        { encoding: "utf8", env: process.env, windowsHide: true }
      );
      assert.equal(shLegOk.status, 0, `install.sh legacy Python fallback failed:\n${shLegOk.stdout}\n${shLegOk.stderr}`);
      const marker = JSON.parse(fs.readFileSync(path.join(shLegCfg, "legacy-py-ran.json"), "utf8"));
      assert.equal(marker.argv.includes("--install"), true);
    }
  }
});

test("Phase 2 / Suite 13: validateHooksJson negative/Mode-A drift, non-JSON reminders, invalid summary, standalone coexistence, and dead-PID lock reclaim", async (t) => {
  const cli = await import(pathToFileURL(MJS_SCRIPT).href);
  const tmp = makeTmpDir(t, "agy-cmd-s13-");
  const cfg = path.join(tmp, "cfg");
  const st = path.join(tmp, "st");
  const pDir = path.join(cfg, "plugins", "agy-cmd");
  const legacyRule = path.join(cfg, "rules", "agy-auto-router.md");

  // 1. Non-JSON --install cleans stale standalone rule and prints onboarding reminder + sidecar URI
  fs.mkdirSync(path.dirname(legacyRule), { recursive: true });
  fs.writeFileSync(legacyRule, "stale standalone rule\n", "utf8");
  const rInst = runCli(["--install", "--config-dir", cfg, "--state-dir", st]);
  assert.equal(rInst.status, 0, rInst.stdout + rInst.stderr);
  assert.equal(fs.existsSync(legacyRule), false, "plugin --install must remove duplicate standalone rule");
  assert.match(rInst.stdout, /安装后重要提醒/);
  assert.match(rInst.stdout, /sidecar:\/\/agy-cmd\/panel\//);

  // Unconfigured non-JSON --status prints onboarding reminder & free default summary
  const rStat = runCli(["--status", "--config-dir", cfg, "--state-dir", st]);
  assert.equal(rStat.status, 0, rStat.stdout + rStat.stderr);
  assert.match(rStat.stdout, /安装后重要提醒/);
  assert.match(rStat.stdout, /免费版默认/);
  assert.match(rStat.stdout, /sidecar:\/\/agy-cmd\/panel\//);

  // 2. formatSettingsSummary & --status surface pre-existing invalid deliveryTestCommand on disk
  const settingsPath = path.join(st, "settings.json");
  fs.mkdirSync(st, { recursive: true });
  fs.writeFileSync(
    settingsPath,
    JSON.stringify({ version: 3, deliveryTestGateEnabled: true, deliveryTestCommand: "npm test || true" }) + "\n",
    "utf8"
  );
  const rBadSum = runCli(["--status", "--config-dir", cfg, "--state-dir", st]);
  assert.equal(rBadSum.status, 0);
  assert.match(rBadSum.stdout, /自定义命令无效，需修正/);
  const settingsMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, "hooks/lib/settings.mjs")).href);
  const intentMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, "hooks/lib/command-intent.mjs")).href);
  assert.match(
    cli.formatSettingsSummary(
      { deliveryTestGateEnabled: true, deliveryTestCommand: "npm test; rm -rf /" },
      { settingsMod, intentMod }
    ),
    /自定义命令无效，需修正/
  );
  fs.unlinkSync(settingsPath);

  // 3. Coexisting plugin + standalone rule: --tier --standalone & --status --standalone explicitly select standalone
  fs.writeFileSync(legacyRule, cli.RULE_CONTENT, "utf8");
  const rTierSa = runCli(["--tier", "--standalone", "--config-dir", cfg, "--state-dir", st, "--json"]);
  assert.equal(rTierSa.status, 0, rTierSa.stdout + rTierSa.stderr);
  assert.equal(JSON.parse(rTierSa.stdout).mode, "standalone");
  const rStatSa = runCli(["--status", "--standalone", "--config-dir", cfg, "--state-dir", st, "--json"]);
  assert.equal(rStatSa.status, 0, rStatSa.stdout + rStatSa.stderr);
  assert.equal(JSON.parse(rStatSa.stdout).mode, "standalone");
  fs.unlinkSync(legacyRule);

  // 4. Dead-PID stale update lock is atomically reclaimed with zero *.reclaim.*.tmp leftovers
  const lockPath = cli.getUpdateLockPath(pDir);
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, token: "dead-tok", ts: Date.now() - 10_000, op: "install" }) + "\n", "utf8");
  const past = new Date(Date.now() - 10_000);
  fs.utimesSync(lockPath, past, past);
  const rReclaim = runCli(["--install", "--config-dir", cfg, "--state-dir", st, "--json"]);
  assert.equal(rReclaim.status, 0, rReclaim.stdout + rReclaim.stderr);
  assert.equal(fs.existsSync(lockPath), false, "reclaimed lock must be released after install");
  const reclaimLeftovers = fs.readdirSync(path.dirname(lockPath)).filter((n) => n.includes(".reclaim."));
  assert.deepEqual(reclaimLeftovers, [], "zero *.reclaim.*.tmp files may remain");

  // 5. Prototype property names are rejected cleanly as unrecognized arguments (exit 2)
  assert.equal(runCli(["toString", "--state-dir", st]).status, 2);
  assert.equal(runCli(["constructor", "--state-dir", st]).status, 2);

  // 6. validateHooksJson negative cases + Mode A timeout drift
  const hooksPath = path.join(pDir, "hooks.json");
  const origHooks = fs.readFileSync(hooksPath, "utf8");

  // 6a. Empty {} hooks.json -> exit 2
  fs.writeFileSync(hooksPath, "{}\n", "utf8");
  const rEmptyHooks = runCli(["--sync-check", "--config-dir", cfg, "--state-dir", st, "--json"]);
  assert.equal(rEmptyHooks.status, 2);
  assert.ok(JSON.parse(rEmptyHooks.stdout).issues.some((m) => m.includes("为空或格式无效")));

  // 6b. Flat event misconfigured with matcher
  const badFlat = JSON.parse(origHooks);
  badFlat["agy-cmd-router"].Stop[0].matcher = ".*";
  fs.writeFileSync(hooksPath, JSON.stringify(badFlat, null, 2) + "\n", "utf8");
  assert.ok(cli.validateHooksJson(pDir, hooksPath).some((m) => m.includes("不应包含 matcher")));

  // 6c. Mode A timeout tamper triggers validateBundleSync drift (exit 2)
  const badTimeout = JSON.parse(origHooks);
  badTimeout["agy-cmd-router"].Stop[0].timeout = 999;
  fs.writeFileSync(hooksPath, JSON.stringify(badTimeout, null, 2) + "\n", "utf8");
  const rDrift = runCli(["--sync-check", "--config-dir", cfg, "--state-dir", st, "--json"]);
  assert.equal(rDrift.status, 2);
  assert.ok(JSON.parse(rDrift.stdout).issues.some((m) => m.includes("hooks.json")));

  // 6d. Mode A missing hooks/stop.mjs and missing hooks/bootstrap.mjs detected
  fs.writeFileSync(hooksPath, origHooks, "utf8");
  const stopScript = path.join(pDir, "hooks", "stop.mjs");
  const bootScript = path.join(pDir, "hooks", "bootstrap.mjs");
  const stopBak = fs.readFileSync(stopScript);
  fs.unlinkSync(stopScript);
  assert.ok(cli.validateHooksJson(pDir, hooksPath).some((m) => m.includes("stop.mjs")));
  fs.writeFileSync(stopScript, stopBak);

  const bootBak = fs.readFileSync(bootScript);
  fs.unlinkSync(bootScript);
  assert.ok(cli.validateHooksJson(pDir, hooksPath).some((m) => m.includes("bootstrap.mjs")));
  fs.writeFileSync(bootScript, bootBak);

  // 6e. Mode B (repo node -e) missing hooks/stop.mjs detected
  fs.copyFileSync(HOOKS_JSON_PATH, hooksPath);
  fs.unlinkSync(stopScript);
  assert.ok(cli.validateHooksJson(pDir, hooksPath).some((m) => m.includes("stop.mjs")));
  fs.writeFileSync(stopScript, stopBak);
  fs.writeFileSync(hooksPath, origHooks, "utf8");
  assert.deepEqual(cli.validateHooksJson(pDir, hooksPath), []);
});

test("Phase 2 / Suite 12: optional .py thin forwarding shim matches Node CLI exit codes/JSON and emits zero __pycache__", (t) => {
  if (!PYTHON_BIN) {
    t.skip("Python 3.8+ not present on PATH; pure-Node CLI requires no Python");
    return;
  }
  const tmp = makeTmpDir(t, "agy-cmd-py-shim-");
  const cfg = path.join(tmp, "cfg");
  const st = path.join(tmp, "st");
  const pyDir = path.dirname(PY_SCRIPT);

  // Compare .mjs vs .py shim across success, JSON, syntax exit 2, and semantic conflict exit 1
  for (const args of [
    ["--tier", "--json", "--config-dir", cfg, "--state-dir", st],
    ["--status", "--json", "--config-dir", cfg, "--state-dir", st],
    ["--plan-tier", "sample", "--state-dir", st],
    ["--plan-tier", "free", "--boost", "on", "--state-dir", st]
  ]) {
    const rNode = runCli(args, { forcePython: false });
    const rPy = runCli(args, { forcePython: true });
    assert.equal(rPy.status, rNode.status, `exit mismatch for ${args.join(" ")}: py=${rPy.status} node=${rNode.status}`);
    if (rNode.status === 0) assert.equal(rPy.stdout.trim(), rNode.stdout.trim());
  }
  assert.equal(fs.existsSync(path.join(pyDir, "__pycache__")), false, ".py shim must not create __pycache__");
});

test("Audit Regression Suite 14: symlink/junction hook checks, standalone fallback parity, post-commit locked error, and flag-eating guard", async (t) => {
  const cli = await import(pathToFileURL(MJS_SCRIPT).href);
  const tmp = makeTmpDir(t, "agy-cmd-audit14-");
  const linkType = process.platform === "win32" ? "junction" : "dir";

  // 1. Symlink / Windows junction pluginDir passes --sync-check & --status when hooks.json stores canonical realpath
  const realCfg = path.join(tmp, "real-cfg");
  const linkCfg = path.join(tmp, "link-cfg");
  const st = path.join(tmp, "st");
  fs.mkdirSync(realCfg, { recursive: true });
  fs.symlinkSync(realCfg, linkCfg, linkType);
  assert.equal(runCli(["--install", "--config-dir", realCfg, "--state-dir", st, "--json"]).status, 0);

  const chkViaLink = runCli(["--sync-check", "--config-dir", linkCfg, "--state-dir", st, "--json"]);
  assert.equal(chkViaLink.status, 0, `symlinked config-dir must pass --sync-check: ${chkViaLink.stdout}`);
  assert.equal(JSON.parse(chkViaLink.stdout).ok, true);

  const statViaLink = runCli(["--status", "--config-dir", linkCfg, "--state-dir", st, "--json"]);
  assert.equal(statViaLink.status, 0, statViaLink.stdout);
  assert.equal(JSON.parse(statViaLink.stdout).ok, true);

  // 2. Out-of-root hooks/ junction/symlink escape is rejected by validateHooksJson even when all scripts exist outside
  const realPlugin = path.join(realCfg, "plugins", "agy-cmd");
  // An update pins the long path even when Windows TEMP uses an 8.3 alias.
  const canonicalCfg = await fs.promises.realpath(realCfg);
  if (canonicalCfg !== realCfg) {
    assert.equal(runCli(["--install", "--config-dir", canonicalCfg, "--state-dir", st, "--json"]).status, 0);
    const viaAlias = runCli(["--sync-check", "--config-dir", realCfg, "--state-dir", st, "--json"]);
    assert.equal(viaAlias.status, 0, viaAlias.stdout + viaAlias.stderr);
    assert.equal(JSON.parse(viaAlias.stdout).ok, true);
  }
  const realHooks = path.join(realPlugin, "hooks");
  const outsideHooks = path.join(tmp, "outside-hooks");
  fs.cpSync(realHooks, outsideHooks, { recursive: true });
  const bakHooks = path.join(tmp, "bak-hooks");
  fs.renameSync(realHooks, bakHooks);
  fs.symlinkSync(outsideHooks, realHooks, linkType);
  try {
    const escapeIssues = cli.validateHooksJson(realPlugin, path.join(realPlugin, "hooks.json"));
    assert.ok(
      escapeIssues.some((m) => m.includes("引导脚本不存在或越界")),
      `hooks/ symlink escape must be flagged: ${JSON.stringify(escapeIssues)}`
    );
  } finally {
    fs.unlinkSync(realHooks);
    fs.renameSync(bakHooks, realHooks);
  }

  // 3. Standalone-only CLI (zero hooks/lib/) enforces delivery-test-cmd syntax, v2->v3 migration, and validateVerifier fallback
  const loneScript = path.join(tmp, "lone-skill", "scripts", "setup-auto-router.mjs");
  fs.mkdirSync(path.dirname(loneScript), { recursive: true });
  fs.copyFileSync(MJS_SCRIPT, loneScript);
  const loneSt = path.join(tmp, "lone-st");
  const loneCfg = path.join(tmp, "lone-cfg");
  fs.mkdirSync(loneSt, { recursive: true });
  fs.writeFileSync(
    path.join(loneSt, "settings.json"),
    JSON.stringify({
      version: 2,
      planTier: "paid",
      boostEnabled: true,
      boostAfterPlanApproval: true,
      stats: "corrupted-string",
      starPrompt: "corrupted"
    }) + "\n",
    "utf8"
  );

  // Dangerous shell injection rejected in standalone mode (exit 1) without corrupting file
  const rBadCmd = runCli(["--delivery-test-cmd", "npm test; rm -rf /", "--state-dir", loneSt, "--config-dir", loneCfg], {
    script: loneScript
  });
  assert.equal(rBadCmd.status, 1, `standalone mode must reject shell injection: ${rBadCmd.stdout} ${rBadCmd.stderr}`);

  // Valid command accepted AND migrates legacy v2 boostAfterPlanApproval -> false & normalizes corrupted stats/starPrompt
  const rGoodCmd = runCli(
    ["--delivery-test-cmd", "npm run lint && npm test", "--state-dir", loneSt, "--config-dir", loneCfg, "--json"],
    { script: loneScript }
  );
  assert.equal(rGoodCmd.status, 0, rGoodCmd.stderr);
  const migrated = JSON.parse(rGoodCmd.stdout).settings;
  assert.equal(migrated.version, 3);
  assert.equal(migrated.boostAfterPlanApproval, false, "standalone v2->v3 migration must reset boostAfterPlanApproval");
  assert.equal(migrated.deliveryTestCommand, "npm run lint && npm test");
  assert.equal(migrated.stats.totalAutoRetries, 0);
  assert.equal(migrated.starPrompt.state, "pending");

  // Standalone fallback preserves terminal `copied_cli` Star state across unrelated CLI mutations
  fs.writeFileSync(
    path.join(loneSt, "settings.json"),
    JSON.stringify({
      ...migrated,
      starPrompt: {
        state: "copied_cli",
        triggeredAt: "2026-06-01T00:00:00.000Z",
        resolvedAt: "2026-06-01T00:01:00.000Z",
        milestoneAutoRetries: 5
      }
    }) + "\n",
    "utf8"
  );
  const rKeepCopied = runCli(["--auto-retry", "4", "--state-dir", loneSt, "--config-dir", loneCfg, "--json"], {
    script: loneScript
  });
  assert.equal(rKeepCopied.status, 0, rKeepCopied.stderr);
  const afterCopiedMut = JSON.parse(rKeepCopied.stdout).settings;
  assert.equal(afterCopiedMut.autoRetryMax, 4);
  assert.equal(afterCopiedMut.starPrompt.state, "copied_cli", "standalone fallback must preserve copied_cli terminal state");
  assert.equal(afterCopiedMut.starPrompt.resolvedAt, "2026-06-01T00:01:00.000Z");
  assert.equal(afterCopiedMut.starPrompt.milestoneAutoRetries, 5);

  // validateVerifier(dir, null) accepts a valid verifier and rejects an invalid one without libs
  const vDir = path.join(tmp, "ver-fallback");
  fs.mkdirSync(path.join(vDir, "agents"), { recursive: true });
  const vFile = path.join(vDir, "agents", "cmd-verifier.md");
  fs.writeFileSync(
    vFile,
    [
      "---",
      "name: cmd-verifier",
      "description: Read-only verifier",
      "mainAgent: false",
      "subagent: true",
      "inheritMcp: false",
      "inheritCustomizations: false",
      "model: flash",
      'tools: ["read_file", "grep_search"]',
      "---",
      "Read-only verifier."
    ].join("\n") + "\n",
    "utf8"
  );
  assert.deepEqual(cli.validateVerifier(vDir, null), []);
  fs.writeFileSync(vFile, "---\nname: cmd-verifier\ntools: [\"run_command\"]\n---\nBad\n", "utf8");
  assert.equal(cli.validateVerifier(vDir, null).length, 1);

  // 4. Post-commit marker cleanup failure wraps OS error into UpdateTransactionError("locked") without rolling back
  const lockTarget = path.join(tmp, "locked-cfg", "plugins", "agy-cmd");
  assert.throws(
    () =>
      cli.syncPluginBundleIfNeeded(lockTarget, {
        unlinkFn: () => {
          const err = new Error("EPERM: file locked");
          err.code = "EPERM";
          throw err;
        }
      }),
    (err) => err instanceof cli.UpdateTransactionError && err.reason === "locked"
  );
  assert.equal(fs.existsSync(path.join(lockTarget, "plugin.json")), true, "committed files must not be rolled back");
  assert.equal(fs.existsSync(path.join(lockTarget, UPDATE_MARKER_NAME)), true, "locked marker remains for next cleanup");

  // 5. parseCliArgs rejects flag-eating (`--auto-retry --status`, `--config-dir --status --install`) with exit 2 while preserving `--auto-retry -1`
  for (const badArgs of [
    ["--auto-retry", "--status"],
    ["--config-dir", "--status", "--install"],
    ["--delivery-test-cmd", "--unknown"]
  ]) {
    const r = runCli(badArgs);
    assert.equal(r.status, 2, `${badArgs.join(" ")} must exit 2, got ${r.status}: ${r.stderr}`);
    assert.match(r.stderr, /expected one argument/);
  }
  const rNeg = runCli(["--auto-retry", "-1", "--state-dir", path.join(tmp, "neg-st"), "--json"]);
  assert.equal(rNeg.status, 0, rNeg.stderr);
  assert.equal(JSON.parse(rNeg.stdout).settings.autoRetryMode, "infinite");
  const rDashDash = runCli(["--delivery-test-cmd", "npm test -- --watch", "--state-dir", path.join(tmp, "neg-st"), "--json"]);
  assert.equal(rDashDash.status, 0, rDashDash.stderr);
  assert.equal(JSON.parse(rDashDash.stdout).settings.deliveryTestCommand, "npm test -- --watch");
});

test("Anti-Shortcut CLI flags: --integrity-guard & --strict-delivery validation, legacy settings backfill, and independent gate restoration", (t) => {
  const tmp = makeTmpDir(t, "agy-cmd-cli-integrity-");
  const st = path.join(tmp, "state");
  fs.mkdirSync(st, { recursive: true });

  // Invalid choices exit 2
  for (const bad of [
    ["--integrity-guard", "yes"],
    ["--strict-delivery", "always"]
  ]) {
    const r = runCli(["--state-dir", st, ...bad]);
    assert.equal(r.status, 2, `${bad.join(" ")} must exit 2`);
  }

  // Legacy settings.json defaults backfill cleanly
  fs.writeFileSync(
    path.join(st, "settings.json"),
    JSON.stringify({ version: 3, planTier: "free", deliveryTestGateEnabled: false }, null, 2) + "\n",
    "utf8"
  );
  const rOn = runCli(["--state-dir", st, "--strict-delivery", "on", "--json"]);
  assert.equal(rOn.status, 0, rOn.stderr);
  const sOn = JSON.parse(rOn.stdout).settings;
  assert.equal(sOn.integrityGuardEnabled, true);
  assert.equal(sOn.strictDeliveryMode, true);
  assert.equal(sOn.deliveryTestGateEnabled, false);

  // Human-readable output reflects unified effective gate and bounded re-review quota copy
  const rHuman = runCli(["--state-dir", st, "--integrity-guard", "off"]);
  assert.equal(rHuman.status, 0, rHuman.stderr);
  assert.match(rHuman.stdout, /交付门禁=由严格交付模式启用/);
  assert.match(rHuman.stdout, /防偷懒硬护栏=关闭/);
  assert.match(rHuman.stdout, /严格交付模式=开启（首次盲审 1 次，最多复审 2 次）/);

  // Turning off strictDeliveryMode restores deliveryTestGateEnabled=false
  const rOff = runCli(["--state-dir", st, "--strict-delivery", "off", "--integrity-guard", "on", "--json"]);
  assert.equal(rOff.status, 0, rOff.stderr);
  const sOff = JSON.parse(rOff.stdout).settings;
  assert.equal(sOff.strictDeliveryMode, false);
  assert.equal(sOff.deliveryTestGateEnabled, false);
  assert.equal(sOff.integrityGuardEnabled, true);
});

test("Audit P2-5c, P2-5f & P2-5h: CLI lock-after-version-check, standalone fallback parity (version:0 + Push-Location), BOM SHA256SUMS, and PS 5.1 arg forwarding / archive version isolation", async (t) => {
  const tmp = makeTmpDir(t, "agy-cmd-p25cfh-");

  // 1. P2-5h: Isolated standalone copy (no hooks/lib) preserves version:0 legacy boostAfterPlanApproval migration and accepts Push-Location
  const isoDir = path.join(tmp, "standalone-cli");
  fs.mkdirSync(isoDir, { recursive: true });
  const isoScript = path.join(isoDir, "setup-auto-router.mjs");
  fs.copyFileSync(MJS_SCRIPT, isoScript);
  const isoSt = path.join(tmp, "iso-state");
  fs.mkdirSync(isoSt, { recursive: true });
  fs.writeFileSync(
    path.join(isoSt, "settings.json"),
    JSON.stringify({ planTier: "paid", boostAfterPlanApproval: true }, null, 2) + "\n",
    "utf8"
  );
  // --status reports settings only for a plugin. Keep its skeleton free of
  // hooks/lib so the isolated script must use its own settings fallback.
  const isoCfg = path.join(tmp, "iso-config");
  createValidPluginSkeleton(path.join(isoCfg, "plugins", "agy-cmd"));
  const isoArgs = ["--config-dir", isoCfg, "--state-dir", isoSt, "--json"];
  const rVer0 = spawnSync(process.execPath, [isoScript, "--status", ...isoArgs], {
    encoding: "utf8",
    windowsHide: true
  });
  assert.equal(rVer0.status, 0, rVer0.stderr);
  assert.equal(
    JSON.parse(rVer0.stdout).settings.boostAfterPlanApproval,
    false,
    "standalone fallback must treat missing version as legacy version:0 (matching settings.mjs)"
  );

  const rPushLoc = spawnSync(
    process.execPath,
    [isoScript, "--delivery-test-cmd", "Push-Location -LiteralPath pkg; npm test", ...isoArgs],
    { encoding: "utf8", windowsHide: true }
  );
  assert.equal(rPushLoc.status, 0, rPushLoc.stderr);
  assert.equal(
    JSON.parse(rPushLoc.stdout).settings.deliveryTestCommand,
    "Push-Location -LiteralPath pkg; npm test"
  );

  // 2. P2-5c: syncPluginBundleIfNeeded reads previousVersion inside update lock so a concurrent Sidecar update during staging never wedges rollback in recovery
  const cli = await import(pathToFileURL(MJS_SCRIPT).href);
  const targetDir = path.join(tmp, "plugins", "agy-cmd");
  fs.mkdirSync(path.join(targetDir, "sidecars", "panel"), { recursive: true });
  fs.writeFileSync(path.join(targetDir, "plugin.json"), JSON.stringify({ name: "agy-cmd", version: "2.18.0" }) + "\n");
  fs.writeFileSync(
    path.join(targetDir, "sidecars", "panel", "sidecar.json"),
    JSON.stringify({ command: "node", args: ["server.mjs"], restart_policy: "always" }) + "\n"
  );
  let simulatedConcurrentBump = false;
  assert.throws(
    () =>
      cli.syncPluginBundleIfNeeded(targetDir, {
        failAfterMoves: 1,
        libs: {
          updateMod: {
            preservePinnedNodeCommand(buf) {
              if (!simulatedConcurrentBump) {
                simulatedConcurrentBump = true;
                // Simulate concurrent Sidecar update finishing while CLI is staging (before withUpdateLock)
                fs.writeFileSync(
                  path.join(targetDir, "plugin.json"),
                  JSON.stringify({ name: "agy-cmd", version: "2.19.0" }) + "\n"
                );
              }
              return buf;
            }
          }
        }
      }),
    (err) => err?.message === "Injected move failure" && !(err instanceof cli.UpdateTransactionError && err.reason === "recovery")
  );
  assert.equal(simulatedConcurrentBump, true);
  assert.equal(cli.readPluginVersionSync(targetDir), "2.19.0", "rollback must verify against locked post-staging version");
  assert.equal(fs.existsSync(path.join(targetDir, UPDATE_MARKER_NAME)), false, "clean rollback must clear marker");

  // 3. P2-5f: UTF-8 BOM SHA256SUMS.txt + install.ps1 ignores AGY_CMD_VERSION on explicit --archive & preserves empty/quoted args in PS 5.1
  const helperScript = path.join(PLUGIN_ROOT, "scripts", "installer-zip-helper.mjs");
  const packScript = path.join(PLUGIN_ROOT, "scripts", "pack-release.mjs");
  if (!fs.existsSync(helperScript) || !fs.existsSync(packScript)) {
    return;
  }
  const helper = await import(pathToFileURL(helperScript).href);
  const { packRelease } = await import(pathToFileURL(packScript).href);
  const packOut = path.join(tmp, "dist");
  const packed = await packRelease({ repoRoot: PLUGIN_ROOT, outDir: packOut });
  const bomSumsPath = path.join(tmp, "SHA256SUMS-BOM.txt");
  fs.writeFileSync(bomSumsPath, "\uFEFF" + fs.readFileSync(packed.sumsPath, "utf8"), "utf8");

  const extractScript = path.join(tmp, "extract.cjs");
  const unpackDir = path.join(tmp, "unpacked-bom");
  fs.writeFileSync(extractScript, helper.INSTALLER_ZIP_NODE_SCRIPT, "utf8");
  fs.mkdirSync(unpackDir, { recursive: true });
  const extRes = spawnSync(
    process.execPath,
    [extractScript, `--zip=${packed.zipPath}`, `--sums=${bomSumsPath}`, "--sha=", `--out=${unpackDir}`],
    { encoding: "utf8", windowsHide: true }
  );
  assert.equal(extRes.status, 0, `BOM SHA256SUMS.txt must be accepted: ${extRes.stderr}`);

  if (process.platform === "win32") {
    const psCfg = path.join(tmp, "ps51-cfg");
    const psSt = path.join(tmp, "ps51-st");
    // Pre-seed deliveryTestCommand so we can verify `--delivery-test-cmd ""` clears it through PS 5.1 forwarding!
    fs.mkdirSync(psSt, { recursive: true });
    fs.writeFileSync(
      path.join(psSt, "settings.json"),
      JSON.stringify({ version: 3, deliveryTestCommand: "npm test" }, null, 2) + "\n",
      "utf8"
    );
    const psClear = spawnSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        path.join(PLUGIN_ROOT, "install.ps1"),
        "--archive",
        packed.zipPath,
        "--checksums",
        bomSumsPath,
        "--config-dir",
        psCfg,
        "--state-dir",
        psSt,
        "--delivery-test-cmd",
        ""
      ],
      {
        encoding: "utf8",
        env: { ...process.env, AGY_CMD_VERSION: "main" },
        windowsHide: true
      }
    );
    assert.equal(
      psClear.status,
      0,
      `install.ps1 with explicit --archive must ignore AGY_CMD_VERSION=main and forward empty arg:\n${psClear.stdout}\n${psClear.stderr}`
    );
    const savedAfterClear = JSON.parse(fs.readFileSync(path.join(psSt, "settings.json"), "utf8"));
    assert.equal(savedAfterClear.deliveryTestCommand, "", 'PS 5.1 must preserve empty "" argument');

    // Also verify embedded double quotes survive PS 5.1 forwarding cleanly
    const quotedCmd = 'npm run "test:unit"';
    const psQuoted = spawnSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        path.join(PLUGIN_ROOT, "install.ps1"),
        "--config-dir",
        psCfg,
        "--state-dir",
        psSt,
        "--delivery-test-cmd",
        quotedCmd
      ],
      { encoding: "utf8", windowsHide: true }
    );
    assert.equal(psQuoted.status, 0, `PS 5.1 quoted arg failed:\n${psQuoted.stdout}\n${psQuoted.stderr}`);
    const savedQuoted = JSON.parse(fs.readFileSync(path.join(psSt, "settings.json"), "utf8"));
    assert.equal(savedQuoted.deliveryTestCommand, quotedCmd, "PS 5.1 must preserve embedded double quotes");
  }
});

test("Engineering discipline CLI flags: --repro-before-fix & --anti-bloat-guard validation, status summary, and standalone fallback preservation", (t) => {
  const tmp = makeTmpDir(t, "agy-cmd-cli-discipline-");
  const st = path.join(tmp, "state");
  const cfg = path.join(tmp, "cfg");
  fs.mkdirSync(st, { recursive: true });
  createValidPluginSkeleton(path.join(cfg, "plugins", "agy-cmd"));

  // 1. Invalid choices exit 2
  for (const bad of [
    ["--repro-before-fix", "yes"],
    ["--anti-bloat-guard", "always"]
  ]) {
    const r = runCli(["--config-dir", cfg, "--state-dir", st, ...bad]);
    assert.equal(r.status, 2, `${bad.join(" ")} must exit 2`);
  }

  // 2. Toggle ON independently & verify JSON + human summary
  const rOn = runCli(["--config-dir", cfg, "--state-dir", st, "--repro-before-fix", "on", "--anti-bloat-guard", "on", "--json"]);
  assert.equal(rOn.status, 0, rOn.stderr);
  const sOn = JSON.parse(rOn.stdout).settings;
  assert.equal(sOn.reproBeforeFixEnabled, true);
  assert.equal(sOn.antiBloatGuardEnabled, true);
  assert.equal(sOn.planTier, "free");
  assert.equal(sOn.boostEnabled, false);

  const rStatusOn = runCli(["--config-dir", cfg, "--state-dir", st, "--status"]);
  assert.equal(rStatusOn.status, 0, rStatusOn.stderr);
  assert.match(rStatusOn.stdout, /缺陷先复现=开启（新主会话） \| 反过度设计=开启（新主会话）/);

  // 3. Toggle OFF & verify human summary
  const rOff = runCli(["--config-dir", cfg, "--state-dir", st, "--repro-before-fix", "off", "--anti-bloat-guard", "off"]);
  assert.equal(rOff.status, 0, rOff.stderr);
  assert.match(rOff.stdout, /缺陷先复现=关闭 \| 反过度设计=关闭/);

  // 3b. Confirm requirements & external review flags + validation
  const rExtOn = runCli([
    "--config-dir", cfg, "--state-dir", st,
    "--confirm-requirements", "on", "--external-review", "on", "--external-reviewer", "codex", "--external-review-effort", "codex_63_ultra", "--json"
  ]);
  assert.equal(rExtOn.status, 0, rExtOn.stderr);
  const extOnJson = JSON.parse(rExtOn.stdout);
  assert.equal(extOnJson.settings.confirmRequirementsEnabled, true);
  assert.equal(extOnJson.settings.externalReviewEnabled, true);
  assert.equal(extOnJson.settings.externalReviewer, "codex");
  assert.equal(extOnJson.settings.externalReviewEffort, "codex_63_ultra");

  const rExtStatus = runCli(["--config-dir", cfg, "--state-dir", st, "--status"]);
  assert.equal(rExtStatus.status, 0, rExtStatus.stderr);
  assert.match(rExtStatus.stdout, /动工前复述=开启（新主会话） \| 外部跨模型复核=开启（codex·Codex 6\.3 Ultra，新主会话）/);

  const rExtBad = runCli(["--config-dir", cfg, "--state-dir", st, "--external-reviewer", "invalid"]);
  assert.equal(rExtBad.status, 2);
  const rExtEffortBad = runCli(["--config-dir", cfg, "--state-dir", st, "--external-review-effort", "ultra"]);
  assert.equal(rExtEffortBad.status, 2);

  const rExtOff = runCli([
    "--config-dir", cfg, "--state-dir", st,
    "--confirm-requirements", "off", "--external-review", "off", "--external-reviewer", "auto", "--external-review-effort", "max"
  ]);
  assert.equal(rExtOff.status, 0, rExtOff.stderr);
  assert.match(rExtOff.stdout, /动工前复述=关闭 \| 外部跨模型复核=关闭/);

  // 4. Standalone fallback (no hooks/lib) preserves reproBeforeFixEnabled, antiBloatGuardEnabled, confirmRequirementsEnabled, externalReviewEnabled, externalReviewer, externalReviewEffort, and requireExplicitSubagents across unrelated write
  const isoDir = path.join(tmp, "standalone-discipline");
  fs.mkdirSync(isoDir, { recursive: true });
  const isoScript = path.join(isoDir, "setup-auto-router.mjs");
  fs.copyFileSync(MJS_SCRIPT, isoScript);
  const isoSt = path.join(tmp, "iso-st");
  const isoCfg = path.join(tmp, "iso-cfg");
  fs.mkdirSync(isoSt, { recursive: true });
  createValidPluginSkeleton(path.join(isoCfg, "plugins", "agy-cmd"));
  fs.writeFileSync(
    path.join(isoSt, "settings.json"),
    JSON.stringify({
      version: 3,
      reproBeforeFixEnabled: true,
      antiBloatGuardEnabled: true,
      plainExplainReminderEnabled: true,
      confirmRequirementsEnabled: true,
      externalReviewEnabled: true,
      externalReviewer: "claude",
      externalReviewEffort: "default",
      requireExplicitSubagents: true
    }, null, 2) + "\n",
    "utf8"
  );
  const rPreserve = spawnSync(
    process.execPath,
    [isoScript, "--auto-retry", "5", "--config-dir", isoCfg, "--state-dir", isoSt, "--json"],
    { encoding: "utf8", windowsHide: true }
  );
  assert.equal(rPreserve.status, 0, rPreserve.stderr);
  const preserved = JSON.parse(rPreserve.stdout).settings;
  assert.equal(preserved.autoRetryMax, 5);
  assert.equal(preserved.reproBeforeFixEnabled, true);
  assert.equal(preserved.antiBloatGuardEnabled, true);
  assert.equal(preserved.plainExplainReminderEnabled, true);
  assert.equal(preserved.confirmRequirementsEnabled, true);
  assert.equal(preserved.externalReviewEnabled, true);
  assert.equal(preserved.externalReviewer, "claude");
  assert.equal(preserved.externalReviewEffort, "default");
  assert.equal(preserved.requireExplicitSubagents, true);
});
