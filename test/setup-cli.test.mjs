import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { getLegacySettingsFilePath, getSettingsFilePath, readSettings } from "../hooks/lib/settings.mjs";
import { extractInstallerZipBlock, INSTALLER_ZIP_NODE_SCRIPT } from "../scripts/installer-zip-helper.mjs";
import {
  assertInstallSafety,
  getPluginStatus,
  installPlugin,
  InstallSafetyError,
  removePlugin,
  runCli
} from "../skills/agy-cmd/scripts/setup-auto-router.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const REPO_VERSION = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")).version;

function makeTmpDir(prefix = "agy-cmd-v5-cli-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("Install 4 safety guards: refuse foreign dir, stateDir inside plugin, .git/managedByHost, and Node < 20 without touching files", () => {
  const base = makeTmpDir();
  const configDir = path.join(base, "config");
  const stateDir = path.join(base, "state");
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  try {
    // 1. Foreign non-empty directory
    const foreignDir = path.join(base, "foreign");
    fs.mkdirSync(foreignDir, { recursive: true });
    fs.writeFileSync(path.join(foreignDir, "important.txt"), "keep-intact", "utf8");
    assert.throws(
      () => installPlugin({ sourceRoot: REPO_ROOT, configDir, targetDir: foreignDir, stateDir }),
      (err) => err instanceof InstallSafetyError && err.code === "FOREIGN_NON_EMPTY_DIR"
    );
    assert.equal(fs.readFileSync(path.join(foreignDir, "important.txt"), "utf8"), "keep-intact");

    // 2. stateDir or configDir inside/equal to targetDir refused without touching host config.json
    const targetWithState = path.join(configDir, "plugins", "agy-cmd");
    const nestedState = path.join(targetWithState, "data");
    assert.throws(
      () => installPlugin({ sourceRoot: REPO_ROOT, configDir, targetDir: targetWithState, stateDir: nestedState }),
      (err) => err instanceof InstallSafetyError && err.code === "STATE_INSIDE_PLUGIN"
    );

    const hostCfgJson = JSON.stringify({
      plugins: { other: { enabled: true }, "agy-cmd": { enabled: false } }
    });
    const sameTargetCfg = path.join(base, "same-target-cfg");
    fs.mkdirSync(sameTargetCfg, { recursive: true });
    fs.writeFileSync(path.join(sameTargetCfg, "plugin.json"), JSON.stringify({ name: "agy-cmd", version: "4.1.0" }));
    fs.writeFileSync(path.join(sameTargetCfg, "config.json"), hostCfgJson);
    assert.throws(
      () =>
        runCli([
          "--install",
          "--config-dir",
          sameTargetCfg,
          "--plugin-dir",
          sameTargetCfg,
          "--state-dir",
          stateDir
        ]),
      (err) => err instanceof InstallSafetyError && err.code === "CONFIG_INSIDE_PLUGIN"
    );
    assert.equal(fs.readFileSync(path.join(sameTargetCfg, "config.json"), "utf8"), hostCfgJson);

    const parentTarget = path.join(base, "parent-target");
    const nestedCfg = path.join(parentTarget, "cfg");
    fs.mkdirSync(nestedCfg, { recursive: true });
    fs.writeFileSync(path.join(parentTarget, "plugin.json"), JSON.stringify({ name: "agy-cmd", version: "4.1.0" }));
    fs.writeFileSync(path.join(nestedCfg, "config.json"), hostCfgJson);
    assert.throws(
      () =>
        runCli([
          "--install",
          "--config-dir",
          nestedCfg,
          "--plugin-dir",
          parentTarget,
          "--state-dir",
          stateDir
        ]),
      (err) => err instanceof InstallSafetyError && err.code === "CONFIG_INSIDE_PLUGIN"
    );
    assert.equal(fs.readFileSync(path.join(nestedCfg, "config.json"), "utf8"), hostCfgJson);

    // 3a. .git directory present
    const gitTarget = path.join(base, "git-checkout");
    fs.mkdirSync(path.join(gitTarget, ".git"), { recursive: true });
    fs.writeFileSync(path.join(gitTarget, "plugin.json"), JSON.stringify({ name: "agy-cmd", version: "4.1.0" }));
    assert.throws(
      () => installPlugin({ sourceRoot: REPO_ROOT, configDir, targetDir: gitTarget, stateDir }),
      (err) => err instanceof InstallSafetyError && err.code === "GIT_CHECKOUT"
    );
    assert.equal(fs.existsSync(path.join(gitTarget, ".git")), true);

    // 3b. Host-managed (installedFrom in config.json)
    const managedConfig = path.join(base, "managed-config");
    fs.mkdirSync(managedConfig, { recursive: true });
    fs.writeFileSync(
      path.join(managedConfig, "config.json"),
      JSON.stringify({ plugins: { "agy-cmd": { enabled: true, installedFrom: "marketplace" } } })
    );
    assert.throws(
      () =>
        installPlugin({
          sourceRoot: REPO_ROOT,
          configDir: managedConfig,
          targetDir: path.join(managedConfig, "plugins", "agy-cmd"),
          stateDir
        }),
      (err) => err instanceof InstallSafetyError && err.code === "MANAGED_BY_HOST"
    );

    // 4. Node < 20
    assert.throws(
      () =>
        assertInstallSafety({
          targetDir: path.join(configDir, "plugins", "agy-cmd"),
          configDir,
          stateDir,
          nodeVersion: "18.20.4"
        }),
      (err) => err instanceof InstallSafetyError && err.code === "NODE_TOO_OLD"
    );

    // 5. Incomplete source missing required file (e.g. hooks/session-start.mjs) -> refuses before touching existing install
    const incompleteSource = path.join(base, "incomplete-source");
    fs.mkdirSync(incompleteSource, { recursive: true });
    fs.writeFileSync(path.join(incompleteSource, "plugin.json"), JSON.stringify({ name: "agy-cmd", version: REPO_VERSION }));
    const healthyOld = path.join(configDir, "plugins", "agy-cmd");
    fs.mkdirSync(healthyOld, { recursive: true });
    fs.writeFileSync(path.join(healthyOld, "plugin.json"), JSON.stringify({ name: "agy-cmd", version: "4.1.0" }));
    assert.throws(
      () => installPlugin({ sourceRoot: incompleteSource, configDir, targetDir: healthyOld, stateDir }),
      (err) => err instanceof InstallSafetyError && err.code === "INCOMPLETE_SOURCE"
    );
    assert.equal(JSON.parse(fs.readFileSync(path.join(healthyOld, "plugin.json"), "utf8")).version, "4.1.0");

    // 5b. Source with multi-group duplicate SessionStart hooks.json -> refused before touching existing install
    const badHooksSource = path.join(base, "bad-hooks-source");
    fs.cpSync(REPO_ROOT, badHooksSource, {
      recursive: true,
      filter: (src) => {
        const rel = path.relative(REPO_ROOT, src).replace(/\\/g, "/");
        return !rel || (!rel.startsWith(".git") && !rel.startsWith("evals") && !rel.startsWith("test"));
      }
    });
    const baseHooks = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "hooks.json"), "utf8"));
    fs.writeFileSync(
      path.join(badHooksSource, "hooks.json"),
      JSON.stringify({
        "agy-cmd-router": baseHooks["agy-cmd-router"],
        "second-group": { SessionStart: baseHooks["agy-cmd-router"].SessionStart }
      })
    );
    assert.throws(
      () => installPlugin({ sourceRoot: badHooksSource, configDir, targetDir: healthyOld, stateDir }),
      (err) => err instanceof InstallSafetyError && err.code === "INCOMPLETE_SOURCE"
    );
    assert.equal(JSON.parse(fs.readFileSync(path.join(healthyOld, "plugin.json"), "utf8")).version, "4.1.0");

    // 6. Corrupt / non-regular config.json refused before mutating plugin dir
    const badCfgDir = path.join(base, "bad-cfg");
    fs.mkdirSync(path.join(badCfgDir, "config.json"), { recursive: true }); // directory in place of config.json
    assert.throws(
      () =>
        installPlugin({
          sourceRoot: REPO_ROOT,
          configDir: badCfgDir,
          targetDir: path.join(badCfgDir, "plugins", "agy-cmd"),
          stateDir
        }),
      (err) => err instanceof InstallSafetyError && err.code === "UNSAFE_CONFIG_FILE"
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("Migration from old Go/Node plugin dir: replaces cleanly, preserves enabled=false & local.md, and rolls back on failure", () => {
  const base = makeTmpDir();
  const configDir = path.join(base, "config");
  const targetDir = path.join(configDir, "plugins", "agy-cmd");
  const stateDir = path.join(base, "state");
  try {
    // Seed old v4 Go/Node installation + disabled state + legacy settings.json
    fs.mkdirSync(path.join(targetDir, "hooks"), { recursive: true });
    fs.mkdirSync(path.join(targetDir, "rules"), { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, "plugin.json"), JSON.stringify({ name: "agy-cmd", version: "4.1.0" }));
    fs.writeFileSync(path.join(targetDir, "hooks", "agy-cmd.exe"), "fake-go-binary");
    fs.writeFileSync(path.join(targetDir, "hooks", "stop.mjs"), "// old v4 stop hook");
    fs.writeFileSync(path.join(targetDir, "rules", "user.local.md"), "# keep user rule\n");
    fs.writeFileSync(
      path.join(configDir, "config.json"),
      JSON.stringify({ plugins: { "agy-cmd": { enabled: false } } })
    );
    const legacySettings = JSON.stringify({ version: 3, reproBeforeFixEnabled: true }) + "\n";
    fs.writeFileSync(getLegacySettingsFilePath(stateDir), legacySettings);

    // 1. Mid-install rename failure rolls back .bak cleanly
    let renameCalls = 0;
    assert.throws(() => {
      installPlugin({
        sourceRoot: REPO_ROOT,
        configDir,
        targetDir,
        stateDir,
        renameFn: (from, to) => {
          renameCalls += 1;
          if (renameCalls === 2) throw new Error("disk full on swap");
          fs.renameSync(from, to);
        }
      });
    }, /disk full on swap/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(targetDir, "plugin.json"), "utf8")).version, "4.1.0");
    assert.equal(fs.existsSync(path.join(targetDir, "hooks", "agy-cmd.exe")), true);

    // 2. Successful migration removes Go/v4 files, preserves enabled=false & user.local.md, leaves settings.json untouched
    // Also verify post-commit .bak cleanup failure warns WITHOUT rolling back the committed v5 install!
    const res = installPlugin({
      sourceRoot: REPO_ROOT,
      configDir,
      targetDir,
      stateDir,
      removeBackupFn: (bakDir) => {
        fs.unlinkSync(path.join(bakDir, "plugin.json"));
        const err = new Error("EBUSY on backup cleanup");
        err.code = "EBUSY";
        throw err;
      }
    });
    assert.equal(res.ok, true);
    assert.equal(res.version, REPO_VERSION);
    assert.equal(res.enabled, false);
    assert.match(res.backupCleanupWarning || "", /EBUSY/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(targetDir, "plugin.json"), "utf8")).version, REPO_VERSION);
    assert.equal(fs.existsSync(path.join(targetDir, "hooks", "agy-cmd.exe")), false);
    assert.equal(fs.existsSync(path.join(targetDir, "hooks", "stop.mjs")), false);
    assert.equal(fs.existsSync(path.join(targetDir, "hooks", "session-start.mjs")), true);
    assert.equal(fs.readFileSync(path.join(targetDir, "rules", "user.local.md"), "utf8"), "# keep user rule\n");
    assert.equal(fs.readFileSync(getLegacySettingsFilePath(stateDir), "utf8"), legacySettings);
    assert.equal(fs.existsSync(getSettingsFilePath(stateDir)), false);

    // Verify status & remove
    const st = getPluginStatus({ configDir, targetDir, stateDir });
    assert.equal(st.installed, true);
    assert.equal(st.version, REPO_VERSION);
    assert.equal(st.enabled, false);
    assert.equal(st.settings.reproBeforeFixEnabled, true);

    const rem = removePlugin({ configDir });
    assert.equal(rem.enabled, false);
    assert.equal(fs.readFileSync(getLegacySettingsFilePath(stateDir), "utf8"), legacySettings);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("CLI flags: updates 7 switches, preserves legacy reviewer compat, rejects retired v4 flags with non-zero error", () => {
  const base = makeTmpDir();
  const configDir = path.join(base, "config");
  const stateDir = path.join(base, "state");
  try {
    const out = runCli([
      "--config-dir",
      configDir,
      "--state-dir",
      stateDir,
      "--repro-before-fix",
      "on",
      "--dev-worktree",
      "on",
      "--external-review",
      "on",
      "--external-reviewer",
      "orca",
      "--external-review-effort",
      "codex_63_ultra",
      "--light-executor",
      "on",
      "--light-executor-model",
      "flash_lite",
      "--plain-explain",
      "on",
      "--json"
    ]);
    assert.equal(out.ok, true);
    const s = readSettings(stateDir, { strict: true });
    assert.equal(s.reproBeforeFixEnabled, true);
    assert.equal(s.devWorktreeEnabled, true);
    assert.equal(s.externalReviewEnabled, true);
    assert.equal(s.externalReviewer, "orca");
    assert.equal(s.externalReviewEffort, "codex_63_ultra");
    assert.equal(s.lightExecutorEnabled, true);
    assert.equal(s.lightExecutorModel, "flash_lite");
    assert.equal(s.plainExplainReminderEnabled, true);

    // Custom reviewer & legacy claude channel both remain valid
    runCli([
      "--state-dir",
      stateDir,
      "--external-reviewer",
      "custom",
      "--external-reviewer-custom",
      "本地异构模型审边界并在隔离目录跑测"
    ]);
    assert.equal(readSettings(stateDir, { strict: true }).externalReviewerCustom, "本地异构模型审边界并在隔离目录跑测");
    runCli(["--state-dir", stateDir, "--external-reviewer", "claude"]);
    assert.equal(readSettings(stateDir, { strict: true }).externalReviewer, "claude");

    const helpLines = [];
    const origLog = console.log;
    console.log = (...args) => helpLines.push(args.join(" "));
    try {
      assert.deepEqual(runCli(["--help"]), { ok: true, help: true });
    } finally {
      console.log = origLog;
    }
    const helpOut = helpLines.join("\n");
    assert.match(helpOut, /--dev-worktree/);
    assert.match(helpOut, /<codex\|auto\|orca\|custom>/);
    assert.match(helpOut, /自定义外审偏好/);
    assert.doesNotMatch(helpOut, /自定义只读审查偏好/);

    // Retired v4 flags, conflicting actions, and invalid settings on --install must be rejected cleanly
    for (const legacyFlag of ["--auto-retry", "--plan-tier", "--boost", "--standalone", "--tier"]) {
      assert.throws(() => runCli(["--state-dir", stateDir, legacyFlag]), /不支持的参数/);
    }
    assert.throws(() => runCli(["--state-dir", stateDir, "--external-reviewer-custom"]), /缺少参数值/);
    assert.throws(() => runCli(["--install", "--remove", "--config-dir", configDir, "--state-dir", stateDir]), /动作参数冲突/);

    // Invalid setting combined with --install must fail BEFORE mutating targetDir
    const untouchedTarget = path.join(configDir, "plugins", "agy-cmd");
    assert.throws(
      () => runCli(["--install", "--config-dir", configDir, "--state-dir", stateDir, "--update-source", "bad"]),
      /updateSource/
    );
    assert.equal(fs.existsSync(untouchedTarget), false);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("Installers: install.ps1 (CRLF) & install.sh (LF) stay synced with helper and drop Go/Python paths", () => {
  const ps1Buf = fs.readFileSync(path.join(REPO_ROOT, "install.ps1"));
  const shBuf = fs.readFileSync(path.join(REPO_ROOT, "install.sh"));
  assert.ok(ps1Buf.includes(Buffer.from("\r\n")), "install.ps1 must use CRLF");
  assert.ok(!shBuf.includes(0x0d), "install.sh must use pure LF");

  const ps1Text = ps1Buf.toString("utf8");
  const shText = shBuf.toString("utf8");
  assert.equal(extractInstallerZipBlock(ps1Text), INSTALLER_ZIP_NODE_SCRIPT);
  assert.equal(extractInstallerZipBlock(shText), INSTALLER_ZIP_NODE_SCRIPT);
  assert.match(ps1Text, /agy-cmd-node-\$Tag\.zip/);
  assert.match(shText, /agy-cmd-node-\$TAG\.zip/);
  assert.doesNotMatch(ps1Text, /setup_auto_router\.py|agy-cmd\.exe/);
  assert.doesNotMatch(shText, /setup_auto_router\.py|hooks\/agy-cmd/);
});
