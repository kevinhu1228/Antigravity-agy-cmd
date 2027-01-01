import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runBootstrap } from "../hooks/bootstrap.mjs";
import { UPDATE_MARKER_NAME } from "../hooks/lib/fs-atomic.mjs";
import { ANTI_BLOAT_GUARD_RULE, buildSessionStartRules, REPRO_BEFORE_FIX_RULE } from "../hooks/lib/rules.mjs";
import {
  createDefaultSettings,
  getLegacySettingsFilePath,
  getSettingsFilePath,
  MAX_EXTERNAL_REVIEWER_CUSTOM_LEN,
  readSettings,
  SettingsCorruptError,
  updateSettings
} from "../hooks/lib/settings.mjs";
import { runSessionStart } from "../hooks/session-start.mjs";

function makeTmpDir(prefix = "agy-cmd-v5-ss-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeEnv(stateDir, extra = {}) {
  return {
    AGY_CMD_STATE_DIR: stateDir,
    ANTIGRAVITY_PARENT_CONVERSATION_ID: "",
    ANTIGRAVITY_SUBAGENT: "",
    ANTIGRAVITY_SWARM_WORKER: "",
    ORCA_DISPATCH_ID: "",
    ORCA_TASK_ID: "",
    ...extra
  };
}

test("SessionStart: all 7 switches default off returns {} with zero overhead", async () => {
  const dir = makeTmpDir();
  try {
    const out = await runSessionStart({ conversationId: "main-1" }, makeEnv(dir));
    assert.deepEqual(out, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SessionStart: single switch and all 7 switches emit natural-language rules", async () => {
  const dir = makeTmpDir();
  try {
    updateSettings(dir, { plainExplainReminderEnabled: true });
    const single = await runSessionStart({ conversationId: "main-2" }, makeEnv(dir));
    assert.equal(single.injectSteps?.length, 1);
    const singleMsg = single.injectSteps[0].systemMessage.systemMessage;
    assert.match(singleMsg, /\[agy-cmd 大白话回复\]/);
    assert.doesNotMatch(singleMsg, /缺陷先复现|反过度设计|开发自动建工作树|外部跨模型协作与复核/);

    updateSettings(dir, {
      reproBeforeFixEnabled: true,
      antiBloatGuardEnabled: true,
      confirmRequirementsEnabled: true,
      devWorktreeEnabled: true,
      externalReviewEnabled: true,
      externalReviewer: "orca",
      externalReviewEffort: "codex_63_ultra",
      lightExecutorEnabled: true,
      lightExecutorModel: "same_low",
      plainExplainReminderEnabled: true
    });
    const allOn = await runSessionStart({ conversationId: "main-3" }, makeEnv(dir));
    const msg = allOn.injectSteps[0].systemMessage.systemMessage;
    assert.match(msg, /\[agy-cmd 缺陷先复现\] 发现的bug必须在隔离环境中测试实证，有证据再报告。/);
    assert.match(msg, /\[agy-cmd 反过度设计\] 优先复用现有测试，不给低频低危场景堆特例；新增分支和用例要有明确依据，否则删并；交付前逐块复核全量改动并说明删减点。/);
    assert.match(msg, /\[agy-cmd 动工前先复述需求\]/);
    assert.match(msg, /\[agy-cmd 开发自动建工作树\].*git worktree.*不动主工作区.*经用户确认再合并回主分支并清理.*external-review\.md/);
    assert.match(msg, /\[agy-cmd 外部跨模型协作与复核\].*Orca（优先 Codex） · Codex 6\.3 Ultra（仅 Codex）/);
    assert.match(msg, /初审只读.*终审\/复现允许在隔离分支\/副本实测完清理.*禁碰主工作区与本机配置/);
    assert.match(msg, /仅用户确认含外部协作的方案后.*经 Orca 优先调 Codex.*唯一写手.*成果合并后再清/);
    assert.match(msg, /按原话透传遵循.*纯问答\/禁派工\/子任务跳过.*external-review\.md/);
    assert.match(msg, /\[agy-cmd 强规划·轻执行\].*禁原样传 same_low/);
    assert.match(msg, /\[agy-cmd 大白话回复\]/);

    // External review reference card must embed both verbatim rule bodies and drop --force cleanup example
    const extDoc = fs.readFileSync(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "skills", "agy-cmd", "references", "external-review.md"),
      "utf8"
    );
    assert.ok(extDoc.includes(REPRO_BEFORE_FIX_RULE.replace(/^\[agy-cmd 缺陷先复现\] /, "")));
    assert.ok(extDoc.includes(ANTI_BLOAT_GUARD_RULE.replace(/^\[agy-cmd 反过度设计\] /, "")));
    assert.doesNotMatch(extDoc, /git worktree remove --force/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SessionStart: skips subagents, Orca workers, empty workspacePaths, and active update marker", async () => {
  const dir = makeTmpDir();
  const fakePluginRoot = makeTmpDir("agy-cmd-v5-root-");
  try {
    updateSettings(dir, { reproBeforeFixEnabled: true });
    const env = makeEnv(dir);

    assert.deepEqual(await runSessionStart({ conversationId: "s1", parentConversationId: "p1" }, env), {});
    assert.deepEqual(await runSessionStart({ conversationId: "s2", role: "researcher" }, env), {});
    assert.deepEqual(await runSessionStart({ conversationId: "s3", rootConversationId: "root" }, env), {});
    assert.deepEqual(await runSessionStart({ conversationId: "s4" }, makeEnv(dir, { ANTIGRAVITY_SUBAGENT: "1" })), {});
    assert.deepEqual(await runSessionStart({ conversationId: "s5" }, makeEnv(dir, { ORCA_DISPATCH_ID: "d-1" })), {});
    assert.deepEqual(await runSessionStart({ conversationId: "s6" }, makeEnv(dir, { ORCA_TASK_ID: "t-1" })), {});
    assert.deepEqual(await runSessionStart({ conversationId: "s7", workspacePaths: [] }, env), {});

    // Marker exists -> fail-open immediately without waiting
    fs.writeFileSync(path.join(fakePluginRoot, UPDATE_MARKER_NAME), '{"phase":"replacing"}\n', "utf8");
    const markerOut = await runSessionStart({ conversationId: "main-ok" }, env, { pluginRoot: fakePluginRoot });
    assert.deepEqual(markerOut, {});

    // bootstrap.mjs also rejects retired hooks and fails open when marker exists
    fs.writeFileSync(path.join(fakePluginRoot, "plugin.json"), JSON.stringify({ name: "agy-cmd", version: "5.0.0" }));
    fs.mkdirSync(path.join(fakePluginRoot, "hooks"), { recursive: true });
    fs.writeFileSync(path.join(fakePluginRoot, "hooks", "session-start.mjs"), "export {};\n");
    const bootMarkerOk = await runBootstrap("SessionStart", "session-start.mjs", {
      env: makeEnv(dir, { AGY_CMD_DEV_ROOT: fakePluginRoot })
    });
    assert.equal(bootMarkerOk, false);
    const bootRetiredOk = await runBootstrap("Stop", "stop.mjs", {
      env: makeEnv(dir, { AGY_CMD_DEV_ROOT: fakePluginRoot })
    });
    assert.equal(bootRetiredOk, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(fakePluginRoot, { recursive: true, force: true });
  }
});

test("settings.v5.json: custom external reviewer validation and disk-corrupted empty skip", async () => {
  const dir = makeTmpDir();
  try {
    // Rejects blank custom when reviewer === "custom"
    assert.throws(
      () => updateSettings(dir, { externalReviewer: "custom", externalReviewerCustom: "   " }),
      (err) => err?.statusCode === 400
    );
    // Rejects control chars (\n, \r, \t, \x00)
    for (const bad of ["codex\nrm -rf", "codex\r", "codex\tflag", "a\x00b"]) {
      assert.throws(
        () => updateSettings(dir, { externalReviewer: "custom", externalReviewerCustom: bad }),
        (err) => err?.statusCode === 400
      );
    }
    // Rejects > 160 chars
    assert.throws(
      () =>
        updateSettings(dir, {
          externalReviewer: "custom",
          externalReviewerCustom: "x".repeat(MAX_EXTERNAL_REVIEWER_CUSTOM_LEN + 1)
        }),
      (err) => err?.statusCode === 400
    );

    // Valid custom saves and renders plain-text preference
    const saved = updateSettings(dir, {
      externalReviewEnabled: true,
      externalReviewer: "custom",
      externalReviewerCustom: "  用本地异构模型审边界并在隔离目录跑复现测试  "
    });
    assert.equal(saved.externalReviewerCustom, "用本地异构模型审边界并在隔离目录跑复现测试");
    const rules = buildSessionStartRules(saved);
    assert.equal(rules.length, 1);
    assert.match(rules[0], /\[agy-cmd 外部跨模型协作与复核\].*自定义偏好：用本地异构模型审边界并在隔离目录跑复现测试/);
    assert.match(rules[0], /初审只读.*终审\/复现允许在隔离分支\/副本实测完清理.*禁碰主工作区与本机配置.*按原话透传遵循/);
    assert.doesNotMatch(rules[0], /自定义只读偏好/);

    // Manually corrupted disk file with custom="" -> hook skips external review rule cleanly in 1 line
    fs.writeFileSync(
      getSettingsFilePath(dir),
      JSON.stringify({
        version: 5,
        externalReviewEnabled: true,
        externalReviewer: "custom",
        externalReviewerCustom: ""
      }) + "\n",
      "utf8"
    );
    const out = await runSessionStart({ conversationId: "main-corrupt-custom" }, makeEnv(dir));
    assert.deepEqual(out, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v4 read-only whitelist inheritance: preserves settings.json, enforces requireExplicitSubagents guard, merges on first save", async () => {
  const dir = makeTmpDir();
  try {
    const legacyPayload = {
      version: 3,
      planTier: "paid",
      boostEnabled: true,
      reproBeforeFixEnabled: true,
      antiBloatGuardEnabled: true,
      confirmRequirementsEnabled: true,
      externalReviewEnabled: true,
      externalReviewer: "codex",
      externalReviewEffort: "codex_63_ultra",
      lightExecutorMode: "plan_approved",
      lightExecutorModel: "flash_lite",
      plainExplainReminderEnabled: true,
      autoUpdateCheck: false,
      autoUpdateInstall: true,
      updateSource: "cn"
    };
    const legacyText = JSON.stringify(legacyPayload, null, 2) + "\n";
    fs.writeFileSync(getLegacySettingsFilePath(dir), legacyText, "utf8");

    // Read-only inheritance does not create settings.v5.json or touch settings.json
    const inherited = readSettings(dir);
    assert.equal(inherited.version, 5);
    assert.equal(inherited.reproBeforeFixEnabled, true);
    assert.equal(inherited.antiBloatGuardEnabled, true);
    assert.equal(inherited.confirmRequirementsEnabled, true);
    assert.equal(inherited.devWorktreeEnabled, false);
    assert.equal(inherited.externalReviewEnabled, true);
    assert.equal(inherited.externalReviewer, "codex");
    assert.equal(inherited.externalReviewEffort, "codex_63_ultra");
    assert.equal(inherited.lightExecutorEnabled, true);
    assert.equal(inherited.lightExecutorModel, "flash_lite");
    assert.equal(inherited.plainExplainReminderEnabled, true);
    assert.equal(inherited.autoUpdateCheck, false);
    assert.equal(inherited.autoUpdateInstall, true);
    assert.equal(inherited.updateSource, "cn");
    assert.equal(fs.existsSync(getSettingsFilePath(dir)), false);

    // Legacy claude channel remains readable and renders rule cleanly
    const claudeRules = buildSessionStartRules({
      externalReviewEnabled: true,
      externalReviewer: "claude",
      externalReviewEffort: "max"
    });
    assert.equal(claudeRules.length, 1);
    assert.match(claudeRules[0], /通道：Claude · 尽量最高思考/);

    // First partial save merges inherited fields atomically into settings.v5.json without modifying settings.json
    const afterFirstSave = updateSettings(dir, { plainExplainReminderEnabled: false });
    assert.equal(afterFirstSave.reproBeforeFixEnabled, true);
    assert.equal(afterFirstSave.externalReviewer, "codex");
    assert.equal(afterFirstSave.lightExecutorEnabled, true);
    assert.equal(afterFirstSave.plainExplainReminderEnabled, false);
    assert.equal(fs.existsSync(getSettingsFilePath(dir)), true);
    assert.equal(fs.readFileSync(getLegacySettingsFilePath(dir), "utf8"), legacyText);

    // 2-line safety guard: legacy requireExplicitSubagents: true suppresses externalReview & lightExecutor
    const dir2 = makeTmpDir();
    try {
      fs.writeFileSync(
        getLegacySettingsFilePath(dir2),
        JSON.stringify({
          version: 3,
          requireExplicitSubagents: true,
          externalReviewEnabled: true,
          lightExecutorMode: "auto",
          reproBeforeFixEnabled: true
        }) + "\n",
        "utf8"
      );
      const guarded = readSettings(dir2);
      assert.equal(guarded.reproBeforeFixEnabled, true);
      assert.equal(guarded.externalReviewEnabled, false);
      assert.equal(guarded.lightExecutorEnabled, false);
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }

    // Corrupted settings.v5.json must NOT fall back to legacy settings.json
    fs.writeFileSync(getSettingsFilePath(dir), "{ broken json", "utf8");
    assert.deepEqual(readSettings(dir), createDefaultSettings());
    assert.deepEqual(await runSessionStart({ conversationId: "main-corrupt" }, makeEnv(dir)), {});
    assert.throws(() => readSettings(dir, { strict: true }), SettingsCorruptError);
    assert.throws(() => updateSettings(dir, { reproBeforeFixEnabled: true }), SettingsCorruptError);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("hooks.json inline launcher executes SessionStart end-to-end in subprocess", () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const hooks = JSON.parse(fs.readFileSync(path.join(repoRoot, "hooks.json"), "utf8"));
  assert.deepEqual(Object.keys(hooks["agy-cmd-router"]), ["SessionStart"]);
  const cmd = hooks["agy-cmd-router"].SessionStart[0].command;
  const dir = makeTmpDir("agy-cmd-v5-e2e-");
  try {
    const baseEnv = {
      ...process.env,
      ...makeEnv(dir),
      AGY_CMD_DEV_ROOT: repoRoot
    };
    const offRes = spawnSync(cmd, {
      shell: true,
      input: JSON.stringify({ conversationId: "e2e-off" }),
      encoding: "utf8",
      env: baseEnv
    });
    assert.equal(offRes.status, 0);
    assert.deepEqual(JSON.parse(offRes.stdout.trim()), {});

    updateSettings(dir, { plainExplainReminderEnabled: true });
    const onRes = spawnSync(cmd, {
      shell: true,
      input: JSON.stringify({ conversationId: "e2e-on" }),
      encoding: "utf8",
      env: baseEnv
    });
    assert.equal(onRes.status, 0);
    const parsed = JSON.parse(onRes.stdout.trim());
    assert.match(parsed.injectSteps?.[0]?.systemMessage?.systemMessage || "", /\[agy-cmd 大白话回复\]/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
