import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { readHostDiagnostics, recordHostDiagnostic } from "../hooks/lib/diagnostics.mjs";
import {
  createDefaultSettings,
  parseTurnRetryOverride,
  readSettings,
  recordAutoRetryStat,
  SettingsLockTimeoutError,
  updateAutoUpdateState,
  updateSettings
} from "../hooks/lib/settings.mjs";
import { readState, writeState } from "../hooks/lib/state.mjs";
import { runPostToolUse } from "../hooks/post-tool-use.mjs";
import { runPreInvocation } from "../hooks/pre-invocation.mjs";
import { runSessionStart } from "../hooks/session-start.mjs";
import { runStop } from "../hooks/stop.mjs";
import crypto from "node:crypto";
import { dispatchPanelApi, RESET_DIAGNOSTICS_ROUTE } from "../sidecars/panel/api-handler.mjs";
import { createHostLivenessGuard, HOST_LIVENESS_VERSION, parseLoopbackPort } from "../sidecars/panel/host-liveness.mjs";
import {
  createCleanShutdown,
  createStandaloneServer,
  maybeStartHostLivenessGuard,
  renderPanelHtml
} from "../sidecars/panel/server.mjs";
import { UPDATE_MARKER_NAME } from "../sidecars/panel/version-update.mjs";

function makeTmpDir(prefix = "agy-cmd-v21-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeEnv(stateDir, extra = {}) {
  return {
    ...process.env,
    AGY_CMD_STATE_DIR: stateDir,
    ANTIGRAVITY_PARENT_CONVERSATION_ID: "",
    ANTIGRAVITY_SUBAGENT: "",
    AGY_CMD_UI_ONLY: "",
    ...extra
  };
}

test("defaults: strictly starts in Free-Tier Safe Mode (boostEnabled=false) with smart count=3 retries and configuredByUser=false", () => {
  const dir = makeTmpDir();
  const s = readSettings(dir);
  assert.deepEqual(s, createDefaultSettings());
  assert.equal(s.version, 3);
  assert.equal(s.planTier, "free");
  assert.equal(s.boostEnabled, false);
  assert.equal(s.boostAfterPlanApproval, false);
  assert.equal(s.prePlanReviewEnabled, false);
  assert.equal(s.freePlanReviewEnabled, false);
  assert.equal(s.autoRetryMode, "count");
  assert.equal(s.autoRetryMax, 3);
  assert.equal(s.autoRetryScope, "smart");
  assert.equal(s.deliveryTestGateEnabled, false);
  assert.equal(s.deliveryTestCommand, "");
  assert.equal(s.configuredByUser, false);
  assert.equal(s.onboardingShown, false);

  // Legacy v1 unconfigured goal_only auto-migrates to smart, whereas explicit user goal_only stays preserved
  const dirLegacy = makeTmpDir();
  fs.writeFileSync(
    path.join(dirLegacy, "settings.json"),
    JSON.stringify({ version: 1, planTier: "free", autoRetryScope: "goal_only", configuredByUser: false }) + "\n"
  );
  assert.equal(readSettings(dirLegacy).autoRetryScope, "smart");
  assert.equal(readSettings(dirLegacy).prePlanReviewEnabled, false);
  assert.equal(readSettings(dirLegacy).freePlanReviewEnabled, false);

  const dirExplicit = makeTmpDir();
  fs.writeFileSync(
    path.join(dirExplicit, "settings.json"),
    JSON.stringify({ version: 1, planTier: "free", autoRetryScope: "goal_only", configuredByUser: true }) + "\n"
  );
  assert.equal(readSettings(dirExplicit).autoRetryScope, "goal_only");

  // Legacy v2 (e.g. v2.3.0) or versionless disk settings reset boostAfterPlanApproval to false while keeping paid/boostEnabled
  for (const legacyPayload of [
    { version: 2, planTier: "paid", boostEnabled: true, boostAfterPlanApproval: true, configuredByUser: true },
    { planTier: "paid", boostEnabled: true, boostAfterPlanApproval: true, configuredByUser: true }
  ]) {
    const dirV2 = makeTmpDir();
    fs.writeFileSync(path.join(dirV2, "settings.json"), JSON.stringify(legacyPayload) + "\n");
    const migrated = readSettings(dirV2);
    assert.equal(migrated.version, 3);
    assert.equal(migrated.planTier, "paid");
    assert.equal(migrated.boostEnabled, true);
    assert.equal(migrated.boostAfterPlanApproval, false);

    const panelState = dispatchPanelApi("/api/state", {}, { stateDir: dirV2 });
    assert.equal(panelState.status, 200);
    assert.equal(panelState.body.settings.version, 3);
    assert.equal(panelState.body.settings.boostEnabled, true);
    assert.equal(panelState.body.settings.boostAfterPlanApproval, false);

    // Updating an unrelated field writes v3 with boostAfterPlanApproval kept false
    const afterRetryEdit = updateSettings(dirV2, { autoRetryMax: 5 });
    assert.equal(afterRetryEdit.version, 3);
    assert.equal(afterRetryEdit.boostEnabled, true);
    assert.equal(afterRetryEdit.boostAfterPlanApproval, false);
    assert.equal(readSettings(dirV2).boostAfterPlanApproval, false);

    // Explicit opt-in after v3 migration persists across reads
    const reEnabled = updateSettings(dirV2, { boostAfterPlanApproval: true });
    assert.equal(reEnabled.version, 3);
    assert.equal(reEnabled.boostAfterPlanApproval, true);
    assert.equal(readSettings(dirV2).boostAfterPlanApproval, true);
  }
});

test("parseTurnRetryOverride parses off / count (Arabic & Chinese) / infinite and ignores global config sentences", () => {
  assert.deepEqual(parseTurnRetryOverride("帮我修单测，这次不用重试"), { mode: "off", max: 0 });
  assert.deepEqual(parseTurnRetryOverride("帮我把所有单测修好，一直重试"), { mode: "infinite", max: null });
  assert.deepEqual(parseTurnRetryOverride("修一下报错，最多重试 5 次"), { mode: "count", max: 5 });
  assert.deepEqual(parseTurnRetryOverride("修一下报错，自动重试十二次"), { mode: "count", max: 12 });
  assert.deepEqual(parseTurnRetryOverride("fix tests, retry up to 4 times"), { mode: "count", max: 4 });
  assert.equal(parseTurnRetryOverride("把 agy-cmd 自动重试改成 5 次"), null);
  assert.equal(parseTurnRetryOverride("解释一下 config.toml"), null);
});

test("SessionStart onboarding reminder fires strictly ONCE on main session and skips subagents", async () => {
  const dir = makeTmpDir();
  const env = makeEnv(dir);

  // Subagent session must NOT trigger onboarding or consume the one-time flag
  const subOut = await runSessionStart({ conversationId: "sub-1", parentConversationId: "p-1" }, env);
  assert.deepEqual(subOut, {});
  assert.equal(readSettings(dir).onboardingShown, false);

  // First main session emits protojson-safe onboarding reminder with sidecar:// pill
  const firstMain = await runSessionStart({ conversationId: "main-1" }, env);
  assert.equal(firstMain.injectSteps?.length, 1);
  assert.deepEqual(Object.keys(firstMain.injectSteps[0].systemMessage), ["systemMessage"]);
  assert.match(firstMain.injectSteps[0].systemMessage.systemMessage, /sidecar:\/\/agy-cmd\/panel\//);
  assert.match(firstMain.injectSteps[0].systemMessage.systemMessage, /Boost/);
  assert.equal(readSettings(dir).onboardingShown, true);
  assert.equal(readSettings(dir).configuredByUser, false);

  // Second main session returns {} (zero steady-state overhead)
  const secondMain = await runSessionStart({ conversationId: "main-2" }, env);
  assert.deepEqual(secondMain, {});
});

test("Free-Tier Safe default suppresses /boost & /teamwork; switching to Paid unlocks /boost", async () => {
  const dir = makeTmpDir();
  const env = makeEnv(dir);

  // 1. Default Free tier: 3 consecutive failures -> emits free fallback, NEVER "/boost"
  for (let i = 0; i < 3; i++) {
    await runPostToolUse(
      { conversationId: "c-free", toolCall: { name: "run_command", args: { CommandLine: "pytest" } }, error: "exit status 1" },
      env,
      1000 + i * 10
    );
  }
  const freeOut = await runPreInvocation(
    { conversationId: "c-free", invocationNum: 1, initialNumSteps: 4, lastUserInput: "修一下 pytest" },
    env,
    1050
  );
  assert.equal(freeOut.injectSteps?.length, 1);
  const freeMsg = freeOut.injectSteps[0].systemMessage.systemMessage;
  assert.match(freeMsg, /自动换视角排查/);
  assert.doesNotMatch(freeMsg, /\/(?:boost|teamwork|swarm|run-workflow)\b/i);
  assert.match(freeMsg, /main session/i);

  // Repo-wide migration in Free tier -> emits phased plan fallback, NEVER "/teamwork <cmd>"
  const freeTw = await runPreInvocation(
    { conversationId: "c-free-tw", invocationNum: 0, initialNumSteps: 1, lastUserInput: "做整个项目的仓库级迁移" },
    env,
    1100
  );
  assert.equal(freeTw.injectSteps?.length, 1);
  assert.match(freeTw.injectSteps[0].systemMessage.systemMessage, /分阶段迁移规划/);

  // Paid tier enables automatic Boost delegation on repeated failures.
  const updated = updateSettings(dir, { planTier: "paid" });
  assert.equal(updated.planTier, "paid");
  assert.equal(updated.boostEnabled, true);
  assert.equal(updated.configuredByUser, true);

  for (let i = 0; i < 3; i++) {
    await runPostToolUse(
      { conversationId: "c-paid", toolCall: { name: "run_command", args: { CommandLine: "pytest" } }, error: "exit status 1" },
      env,
      2000 + i * 10
    );
  }
  const paidOut = await runPreInvocation(
    { conversationId: "c-paid", invocationNum: 1, initialNumSteps: 4, lastUserInput: "修一下 pytest" },
    env,
    2050
  );
  assert.equal(paidOut.injectSteps?.length, 1);
  const paidMsg = paidOut.injectSteps[0].systemMessage.systemMessage;
  assert.match(paidMsg, /自动 Boost/);
  assert.match(paidMsg, /invoke_subagent once with TypeName='DeepCoder' and Workspace='inherit'/);

  // Switching back to Free forces boostEnabled=false
  const backToFree = updateSettings(dir, { planTier: "free" });
  assert.equal(backToFree.planTier, "free");
  assert.equal(backToFree.boostEnabled, false);
});

test("Stop hook: enforces count=2 cap, stops immediately on pass, and respects off & infinite modes", async () => {
  const dir = makeTmpDir();
  const env = makeEnv(dir);
  updateSettings(dir, { autoRetryMode: "count", autoRetryMax: 2, autoRetryScope: "goal_only" });

  const convId = "stop-count-2";
  // Turn entry with unattended goal
  const pre = await runPreInvocation(
    { conversationId: convId, invocationNum: 0, initialNumSteps: 1, lastUserInput: "帮我把所有单测修到全绿，中途别停" },
    env,
    3000
  );
  assert.equal(pre.injectSteps?.length, 1);
  assert.match(pre.injectSteps[0].systemMessage.systemMessage, /自动续跑已启用/);
  assert.match(pre.injectSteps[0].systemMessage.systemMessage, /最多自动续跑 2 次/);

  // Attempt 1 fails -> Stop continues (1/2)
  await runPostToolUse(
    { conversationId: convId, toolCall: { name: "run_command", args: { CommandLine: "pytest" } }, error: "exit status 1" },
    env,
    3100
  );
  const s1 = await runStop(
    { conversationId: convId, executionNum: 0, terminationReason: "NO_TOOL_CALL", fullyIdle: true, lastUserInput: "帮我把所有单测修到全绿，中途别停" },
    env,
    3150
  );
  assert.equal(s1.decision, "continue");
  assert.match(s1.reason, /1\/2/);

  // Attempt 2 edits & fails again -> Stop continues (2/2)
  await runPostToolUse({ conversationId: convId, toolCall: { name: "edit_file", args: { Path: "a.py" } } }, env, 3200);
  await runPostToolUse(
    { conversationId: convId, toolCall: { name: "run_command", args: { CommandLine: "pytest" } }, error: "exit status 1" },
    env,
    3250
  );
  const s2 = await runStop(
    { conversationId: convId, executionNum: 1, continuationActive: true, terminationReason: "NO_TOOL_CALL", fullyIdle: true, lastUserInput: "帮我把所有单测修到全绿，中途别停" },
    env,
    3300
  );
  assert.equal(s2.decision, "continue");
  assert.match(s2.reason, /2\/2/);

  // Attempt 3 still fails -> reaches cap 2 -> Stop allows!
  await runPostToolUse({ conversationId: convId, toolCall: { name: "edit_file", args: { Path: "a.py" } } }, env, 3350);
  await runPostToolUse(
    { conversationId: convId, toolCall: { name: "run_command", args: { CommandLine: "pytest" } }, error: "exit status 1" },
    env,
    3400
  );
  const s3 = await runStop(
    { conversationId: convId, executionNum: 2, continuationActive: true, terminationReason: "NO_TOOL_CALL", fullyIdle: true, lastUserInput: "帮我把所有单测修到全绿，中途别停" },
    env,
    3450
  );
  assert.deepEqual(s3, { decision: "allow" });
  assert.equal(readSettings(dir).stats.totalAutoRetries, 2);

  // Verify single-turn NL override: "这次不用重试" forces allow even when global count=2
  const convOff = "stop-override-off";
  await runPreInvocation(
    { conversationId: convOff, invocationNum: 0, initialNumSteps: 1, lastUserInput: "修到全绿，但这次不用重试" },
    env,
    4000
  );
  await runPostToolUse(
    { conversationId: convOff, toolCall: { name: "run_command", args: { CommandLine: "pytest" } }, error: "exit status 1" },
    env,
    4050
  );
  assert.deepEqual(
    await runStop({ conversationId: convOff, executionNum: 0, terminationReason: "NO_TOOL_CALL", fullyIdle: true, lastUserInput: "修到全绿，但这次不用重试" }, env, 4100),
    { decision: "allow" }
  );

  // Verify infinite mode continues past 3 retries, and stops immediately once pytest passes OR USER_CANCELED
  updateSettings(dir, { autoRetryMode: "infinite" });
  const convInf = "stop-inf";
  await runPreInvocation(
    { conversationId: convInf, invocationNum: 0, initialNumSteps: 1, lastUserInput: "修到全绿，中途别停" },
    env,
    5000
  );
  for (let round = 0; round < 4; round++) {
    await runPostToolUse(
      { conversationId: convInf, toolCall: { name: "run_command", args: { CommandLine: "pytest" } }, error: "exit status 1" },
      env,
      5100 + round * 50
    );
    const r = await runStop(
      { conversationId: convInf, executionNum: round, continuationActive: round > 0, terminationReason: "NO_TOOL_CALL", fullyIdle: true },
      env,
      5120 + round * 50
    );
    assert.equal(r.decision, "continue");
    assert.match(r.reason, /无限模式/);
  }

  // User clicks stop button (`USER_CANCELED`) -> MUST allow immediately even in infinite mode!
  assert.deepEqual(
    await runStop({ conversationId: convInf, executionNum: 4, continuationActive: true, terminationReason: "USER_CANCELED", fullyIdle: true }, env, 5400),
    { decision: "allow" }
  );

  // Passing test -> MUST allow immediately!
  await runPostToolUse(
    { conversationId: convInf, toolCall: { name: "run_command", args: { CommandLine: "pytest" } }, toolResponse: "Command exited with code 0." },
    env,
    5450
  );
  assert.deepEqual(
    await runStop({ conversationId: convInf, executionNum: 4, continuationActive: true, terminationReason: "NO_TOOL_CALL", fullyIdle: true }, env, 5500),
    { decision: "allow" }
  );
});

test("Stop hook safety brake: No-Progress Guard allows stopping when model asks a question without new edits/commands", async () => {
  const dir = makeTmpDir();
  const env = makeEnv(dir);
  updateSettings(dir, { autoRetryMode: "infinite" });
  const convId = "no-progress-1";

  await runPreInvocation(
    { conversationId: convId, invocationNum: 0, initialNumSteps: 1, lastUserInput: "一直重试直到全部通过" },
    env,
    6000
  );
  await runPostToolUse(
    { conversationId: convId, toolCall: { name: "run_command", args: { CommandLine: "npm test" } }, error: "exit status 1" },
    env,
    6050
  );

  // 1st stop -> continues
  const first = await runStop(
    { conversationId: convId, executionNum: 0, terminationReason: "NO_TOOL_CALL", fullyIdle: true },
    env,
    6100
  );
  assert.equal(first.decision, "continue");

  // Model realizes DB password is missing and stops to ask user WITHOUT running any new edit/command -> MUST allow!
  const second = await runStop(
    { conversationId: convId, executionNum: 1, continuationActive: true, terminationReason: "NO_TOOL_CALL", fullyIdle: true },
    env,
    6150
  );
  assert.deepEqual(second, { decision: "allow" });
});

test("Stop hook default smart scope: zero-passphrase auto-retry on code edits & failing tests, zero false positives on read-only/env probes", async () => {
  const dir = makeTmpDir();
  const env = makeEnv(dir);
  // Uses pure out-of-the-box default settings (autoRetryScope = "smart", max = 3)

  // 1. Normal feature/refactor prompt (ZERO magic phrase) + edit + custom script failure -> MUST continue, with 0 PreInvocation noise!
  const cEdit = "smart-edit-fail";
  const pre1 = await runPreInvocation(
    { conversationId: cEdit, invocationNum: 0, initialNumSteps: 1, lastUserInput: "给导出接口加一个字段校验" },
    env,
    7000
  );
  assert.deepEqual(pre1, {});
  await runPostToolUse({ conversationId: cEdit, toolCall: { name: "edit_file", args: { Path: "src/export.js" } } }, env, 7020);
  await runPostToolUse(
    { conversationId: cEdit, toolCall: { name: "run_command", args: { CommandLine: "node scripts/smoke.js" } }, error: "exit status 1" },
    env,
    7040
  );
  const stopEdit = await runStop(
    { conversationId: cEdit, executionNum: 0, terminationReason: "NO_TOOL_CALL", fullyIdle: true, lastUserInput: "给导出接口加一个字段校验" },
    env,
    7060
  );
  assert.equal(stopEdit.decision, "continue");
  assert.match(stopEdit.reason, /1\/3/);

  // 2. Normal bugfix / compound "analyze + fix" prompts + failing verify BEFORE edit -> MUST continue!
  for (const [id, prompt, ts] of [
    ["smart-verify-1", "不要修改别的文件，修好 auth.py 的报错", 7100],
    ["smart-verify-2", "分析一下为什么挂了，顺便修好", 7150]
  ]) {
    await runPreInvocation({ conversationId: id, invocationNum: 0, initialNumSteps: 1, lastUserInput: prompt }, env, ts);
    await runPostToolUse(
      { conversationId: id, toolCall: { name: "run_command", args: { CommandLine: "pytest" } }, error: "exit status 1" },
      env,
      ts + 20
    );
    const stopRes = await runStop(
      { conversationId: id, executionNum: 0, terminationReason: "NO_TOOL_CALL", fullyIdle: true, lastUserInput: prompt },
      env,
      ts + 40
    );
    assert.equal(stopRes.decision, "continue", `Expected continue for "${prompt}"`);
  }

  // 3. Natural diagnostic / inquiry / status-check prompts WITHOUT any explicit "先别改代码" declaration -> MUST auto-recognize & allow stop!
  for (const [id, prompt, ts] of [
    ["smart-ask-why", "为什么 pytest 会挂？", 7200],
    ["smart-ask-cause", "帮我看看这个报错是什么原因", 7230],
    ["smart-ask-past-edit", "为什么我刚才修改之后还是挂？", 7260],
    ["smart-diagnose", "排查一下编译不过的问题出在哪", 7290],
    ["smart-check-fixed", "看看修好了吗？", 7310],
    ["smart-pure-run", "跑一下 pytest", 7340]
  ]) {
    await runPreInvocation({ conversationId: id, invocationNum: 0, initialNumSteps: 1, lastUserInput: prompt }, env, ts);
    await runPostToolUse(
      { conversationId: id, toolCall: { name: "run_command", args: { CommandLine: "pytest" } }, error: "exit status 1" },
      env,
      ts + 10
    );
    assert.deepEqual(
      await runStop(
        { conversationId: id, executionNum: 0, terminationReason: "NO_TOOL_CALL", fullyIdle: true, lastUserInput: prompt },
        env,
        ts + 20
      ),
      { decision: "allow" },
      `Natural inquiry "${prompt}" must auto-allow without needing explicit declaration`
    );
  }

  // 4. Plan approval pause (`implementation_plan.md` artifact write + `[agy-cmd → /plan 审批]`) -> MUST NOT count plan file as code edit & MUST allow stop!
  const cPlanWait = "smart-plan-wait";
  const planTx = path.join(dir, "plan-wait.jsonl");
  fs.writeFileSync(
    planTx,
    [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: "<USER_REQUEST>\n重构三个核心模块并修好测试\n</USER_REQUEST>" },
      { step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", content: "Command exited with code 1.\nFAILED" },
      {
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          {
            name: "write_file",
            args: {
              Path: "/mock/home/.gemini/antigravity/brain/c1/implementation_plan.md",
              ArtifactMetadata: { RequestFeedback: true, UserFacing: true, Summary: "Plan" }
            }
          }
        ]
      },
      { step_index: 4, source: "MODEL", type: "GENERIC", status: "DONE", content: "Created file." },
      { step_index: 5, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "`[agy-cmd → /plan 审批]`\n请确认方案" }
    ]
      .map((x) => JSON.stringify(x))
      .join("\n") + "\n"
  );
  await runPreInvocation(
    { conversationId: cPlanWait, transcriptPath: planTx, invocationNum: 0, initialNumSteps: 1, lastUserInput: "重构三个核心模块并修好测试" },
    env,
    7360
  );
  await runPostToolUse(
    { conversationId: cPlanWait, transcriptPath: planTx, stepIdx: 2, toolCall: { name: "run_command", args: { CommandLine: "pytest" } } },
    env,
    7370
  );
  await runPostToolUse(
    {
      conversationId: cPlanWait,
      transcriptPath: planTx,
      stepIdx: 4,
      toolCall: {
        name: "write_file",
        args: {
          Path: "/mock/home/.gemini/antigravity/brain/c1/implementation_plan.md",
          ArtifactMetadata: { RequestFeedback: true, UserFacing: true, Summary: "Plan" }
        }
      }
    },
    env,
    7380
  );
  assert.deepEqual(
    await runStop(
      { conversationId: cPlanWait, transcriptPath: planTx, executionNum: 0, terminationReason: "NO_TOOL_CALL", fullyIdle: true, lastUserInput: "重构三个核心模块并修好测试" },
      env,
      7390
    ),
    { decision: "allow" }
  );

  // 5. Environment probe ("看看本机装没装 docker" -> `docker info` exit 1, zero edits, non-verify cmd) -> smart allows, all_failures continues!
  const cProbe = "smart-env-probe";
  await runPreInvocation(
    { conversationId: cProbe, invocationNum: 0, initialNumSteps: 1, lastUserInput: "看看本机装没装 docker" },
    env,
    7400
  );
  await runPostToolUse(
    { conversationId: cProbe, toolCall: { name: "run_command", args: { CommandLine: "docker info" } }, error: "exit status 1" },
    env,
    7420
  );
  assert.deepEqual(
    await runStop(
      { conversationId: cProbe, executionNum: 0, terminationReason: "NO_TOOL_CALL", fullyIdle: true, lastUserInput: "看看本机装没装 docker" },
      env,
      7440
    ),
    { decision: "allow" }
  );

  updateSettings(dir, { autoRetryScope: "all_failures" });
  const stopAll = await runStop(
    { conversationId: cProbe, executionNum: 0, terminationReason: "NO_TOOL_CALL", fullyIdle: true, lastUserInput: "看看本机装没装 docker" },
    env,
    7460
  );
  assert.equal(stopAll.decision, "continue");
});

test("Sidecar HTTP server: serves UI, persists settings, blocks CSRF/cross-origin/GET-api, and syncs live with hooks", async () => {
  const dir = makeTmpDir();
  const csrf = "test-csrf-token-123456";
  const server = createStandaloneServer({ stateDir: dir, csrfToken: csrf });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. GET / serves panel HTML with CSRF injected and onboarding card
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes(csrf));
    assert.ok(html.includes("首次使用提示"));
    assert.ok(html.includes('id="chk-free-plan-review"'));
    assert.ok(html.includes('id="chk-delivery-gate"'));
    assert.ok(html.includes('id="inp-delivery-cmd"'));
    assert.ok(html.includes('id="btn-save-delivery-cmd"'));
    assert.ok(html.includes('id="btn-clear-delivery-cmd"'));
    assert.ok(html.includes('data-light-exec-mode="off"'));
    assert.ok(html.includes('data-light-exec-mode="plan_approved"'));
    assert.ok(html.includes('data-light-exec-mode="auto"'));
    assert.ok(html.includes('data-light-exec-model="flash"'));
    assert.ok(html.includes('data-light-exec-model="flash_lite"'));
    assert.ok(html.includes('id="light-exec-box"'));
    assert.ok(html.includes('id="light-exec-boost-warn"'));
    assert.ok(html.includes('id="lbl-light-exec-status"'));

    // 2. Security: GET /api/state -> 405; missing CSRF -> 401; cross-site -> 403
    const getApi = await fetch(`${base}/api/state`);
    assert.equal(getApi.status, 405);

    const noCsrf = await fetch(`${base}/api/state`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}"
    });
    assert.equal(noCsrf.status, 401);

    const crossSite = await fetch(`${base}/api/state`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Agy-Cmd-Csrf": csrf,
        "Sec-Fetch-Site": "cross-site"
      },
      body: "{}"
    });
    assert.equal(crossSite.status, 403);

    // 3. Valid POST /api/state returns Free-Tier Safe defaults
    const stRes = await fetch(`${base}/api/state`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agy-Cmd-Csrf": csrf },
      body: "{}"
    });
    assert.equal(stRes.status, 200);
    const stData = await stRes.json();
    assert.equal(stData.settings.planTier, "free");
    assert.equal(stData.settings.boostEnabled, false);
    assert.equal(stData.settings.boostAfterPlanApproval, false);
    assert.equal(stData.settings.freePlanReviewEnabled, false);
    assert.equal(stData.settings.deliveryTestGateEnabled, false);
    assert.equal(stData.settings.deliveryTestCommand, "");
    assert.match(stData.deliveryGateStatusZh, /交付前测试：关闭/);
    assert.match(stData.planReviewStatusZh, /完工后独立盲审：关闭/);
    assert.equal(stData.settings.configuredByUser, false);

    const reviewPatch = (value) => fetch(`${base}/api/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agy-Cmd-Csrf": csrf },
      body: JSON.stringify({ freePlanReviewEnabled: value })
    });
    assert.equal((await reviewPatch("true")).status, 400);
    const enabledReview = await reviewPatch(true);
    assert.equal(enabledReview.status, 200);
    const enabledReviewBody = await enabledReview.json();
    const { settings: reviewed } = enabledReviewBody;
    assert.equal(reviewed.freePlanReviewEnabled, true);
    assert.equal(reviewed.planTier, "free");
    assert.equal(reviewed.boostEnabled, false);
    assert.match(enabledReviewBody.planReviewStatusZh, /完工后独立盲审：已开启/);
    assert.equal(readSettings(dir).freePlanReviewEnabled, true);
    // 4. Invalid autoRetryMax rejected with 400
    const badPatch = await fetch(`${base}/api/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agy-Cmd-Csrf": csrf },
      body: JSON.stringify({ autoRetryMax: 999 })
    });
    assert.equal(badPatch.status, 400);

    // 4b. Delivery test gate validation & persistence (independent of tier/boost, preserves custom command on toggle off)
    const gatePost = (patch) =>
      fetch(`${base}/api/settings`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Agy-Cmd-Csrf": csrf },
        body: JSON.stringify(patch)
      });
    assert.equal((await gatePost({ deliveryTestGateEnabled: "yes" })).status, 400);
    assert.equal((await gatePost({ deliveryTestCommand: "npm test\necho hi" })).status, 400);
    assert.equal((await gatePost({ deliveryTestCommand: "a".repeat(241) })).status, 400);
    assert.equal((await gatePost({ deliveryTestCommand: 123 })).status, 400);

    const gateOnRes = await gatePost({
      deliveryTestGateEnabled: true,
      deliveryTestCommand: "  npm run typecheck  &&  npm test  "
    });
    assert.equal(gateOnRes.status, 200);
    const gateOnData = await gateOnRes.json();
    assert.equal(gateOnData.settings.deliveryTestGateEnabled, true);
    assert.equal(gateOnData.settings.deliveryTestCommand, "npm run typecheck && npm test");
    assert.equal(gateOnData.settings.planTier, "free");
    assert.equal(gateOnData.settings.boostEnabled, false);
    assert.match(gateOnData.deliveryGateStatusZh, /命令：npm run typecheck && npm test/);

    const gateOffRes = await gatePost({ deliveryTestGateEnabled: false });
    assert.equal(gateOffRes.status, 200);
    const gateOffData = await gateOffRes.json();
    assert.equal(gateOffData.settings.deliveryTestGateEnabled, false);
    assert.equal(gateOffData.settings.deliveryTestCommand, "npm run typecheck && npm test");
    assert.equal(readSettings(dir).deliveryTestCommand, "npm run typecheck && npm test");

    // 5. Update via Sidecar UI -> sets autoRetryMode="off", planTier="paid" -> immediately read by hooks!
    const updRes = await fetch(`${base}/api/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agy-Cmd-Csrf": csrf },
      body: JSON.stringify({ autoRetryMode: "off", planTier: "paid", boostAfterPlanApproval: true })
    });
    assert.equal(updRes.status, 200);
    const updData = await updRes.json();
    assert.equal(updData.settings.autoRetryMode, "off");
    assert.equal(updData.settings.planTier, "paid");
    assert.equal(updData.settings.boostEnabled, true);
    assert.equal(updData.settings.boostAfterPlanApproval, true);
    assert.equal(updData.settings.freePlanReviewEnabled, true);
    assert.equal(updData.settings.configuredByUser, true);

    // Hook immediately sees autoRetryMode="off" -> suggests /goal instead of arming auto-retry
    const env = makeEnv(dir);
    const hookOut = await runPreInvocation(
      { conversationId: "live-sync", invocationNum: 0, initialNumSteps: 1, lastUserInput: "修到全绿，中途别停" },
      env,
      9000
    );
    assert.equal(hookOut.injectSteps?.length, 1);
    assert.match(hookOut.injectSteps[0].systemMessage.systemMessage, /建议 \/goal/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Sidecar UI index.html: Delivery Test Gate toggle, custom command save/clear, dirty-input poll protection, and off-retry warning", async () => {
  const dir = makeTmpDir("agy-cmd-gate-ui-");
  const htmlSource = renderPanelHtml("vm-csrf");
  const scriptBlocks = [...htmlSource.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
  const mainScript = scriptBlocks[scriptBlocks.length - 1][1];

  const elements = new Map();
  const makeEl = (id) => {
    const listeners = new Map();
    return {
      id,
      hidden: id === "delivery-gate-box" || id === "btn-clear-delivery-cmd" || id === "delivery-off-warn",
      value: id === "inp-max" ? "3" : "",
      checked: false,
      disabled: false,
      textContent: "",
      style: { getPropertyValue: () => "" },
      dataset: {},
      classList: {
        _s: new Set(),
        add(c) { this._s.add(c); },
        remove(c) { this._s.delete(c); },
        toggle(c, force) {
          const on = force === undefined ? !this._s.has(c) : Boolean(force);
          if (on) this._s.add(c);
          else this._s.delete(c);
          return on;
        },
        contains(c) { return this._s.has(c); }
      },
      setAttribute() {},
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      async trigger(type, ev = { preventDefault() {} }) {
        for (const fn of listeners.get(type) || []) {
          await fn(ev);
        }
      }
    };
  };
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  };

  let pollCb = null;
  const ctx = {
    document: {
      hidden: false,
      activeElement: null,
      documentElement: { style: { getPropertyValue: () => "" }, setAttribute() {} },
      getElementById: getEl,
      querySelectorAll: () => []
    },
    window: {
      addEventListener() {},
      fetch: async (urlPath, opts = {}) => {
        const out = dispatchPanelApi(urlPath, JSON.parse(opts.body || "{}"), { stateDir: dir });
        return { ok: out.status >= 200 && out.status < 300, status: out.status, json: async () => structuredClone(out.body) };
      }
    },
    navigator: {},
    requestAnimationFrame: (fn) => fn(),
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: (fn) => {
      pollCb = fn;
      return 1;
    }
  };
  ctx.window.window = ctx.window;
  vm.runInNewContext(mainScript, ctx);
  await new Promise((r) => setTimeout(r, 15));

  // Initial render: gate OFF, custom box hidden
  assert.equal(getEl("chk-delivery-gate").checked, false);
  assert.equal(getEl("delivery-gate-box").hidden, true);
  assert.match(getEl("lbl-gate-status").textContent, /交付前测试：关闭/);

  // Toggle gate ON -> custom box opens
  getEl("chk-delivery-gate").checked = true;
  await getEl("chk-delivery-gate").trigger("change");
  assert.equal(readSettings(dir).deliveryTestGateEnabled, true);
  assert.equal(getEl("delivery-gate-box").hidden, false);
  assert.equal(getEl("delivery-off-warn").hidden, true);

  // Typing unsaved command marks dirty -> 3s poll must NOT overwrite the input!
  getEl("inp-delivery-cmd").value = "npm run typecheck && npm test";
  await getEl("inp-delivery-cmd").trigger("input");
  assert.equal(getEl("btn-clear-delivery-cmd").hidden, false);
  assert.ok(typeof pollCb === "function");
  pollCb();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(getEl("inp-delivery-cmd").value, "npm run typecheck && npm test");

  // Save custom command via Save button -> persists and updates status
  await getEl("btn-save-delivery-cmd").trigger("click");
  assert.equal(readSettings(dir).deliveryTestCommand, "npm run typecheck && npm test");
  assert.match(getEl("lbl-gate-status").textContent, /命令：npm run typecheck && npm test/);

  // External autoRetryMode=off update -> poll shows warning banner when gate is ON
  updateSettings(dir, { autoRetryMode: "off" });
  pollCb();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(getEl("delivery-off-warn").hidden, false);

  // Clear button resets custom command back to auto-detect
  await getEl("btn-clear-delivery-cmd").trigger("click");
  assert.equal(readSettings(dir).deliveryTestCommand, "");
  assert.equal(getEl("inp-delivery-cmd").value, "");
  assert.equal(getEl("btn-clear-delivery-cmd").hidden, true);

  // Tab normalizes cleanly; IME composing Enter does NOT save; emptying input keeps Clear visible when server has a saved command
  getEl("inp-delivery-cmd").value = "npm\trun\ttest";
  await getEl("inp-delivery-cmd").trigger("input");
  await getEl("inp-delivery-cmd").trigger("keydown", { key: "Enter", isComposing: true, preventDefault() {} });
  assert.equal(readSettings(dir).deliveryTestCommand, "");
  await getEl("inp-delivery-cmd").trigger("keydown", { key: "Enter", isComposing: false, preventDefault() {} });
  assert.equal(readSettings(dir).deliveryTestCommand, "npm run test");
  getEl("inp-delivery-cmd").value = "";
  await getEl("inp-delivery-cmd").trigger("input");
  assert.equal(getEl("btn-clear-delivery-cmd").hidden, false);
});

test("P1 Batch A panel API & UI: rejects invalid/9-segment deliveryTestCommand preserving old value, surfaces pre-existing invalid config, and supports /api/resume-normal-session", async (t) => {
  const dir = makeTmpDir("agy-cmd-p1a-panel-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const valid8 = Array.from({ length: 8 }, (_, i) => `npm run check${i + 1}`).join(" && ");
  const invalid9 = Array.from({ length: 9 }, (_, i) => `npm run check${i + 1}`).join(" && ");

  // 1. Valid 8-segment command saves cleanly; 9-segment and unsupported syntax return 400 and preserve valid8
  const ok8 = dispatchPanelApi(
    "/api/settings",
    { deliveryTestGateEnabled: true, deliveryTestCommand: valid8 },
    { stateDir: dir }
  );
  assert.equal(ok8.status, 200);
  assert.equal(ok8.body.settings.deliveryTestCommand, valid8);
  assert.equal(ok8.body.deliveryCommandError, "");

  for (const bad of [invalid9, "npm test | cat", "npm test || true", "npm test; echo ok", "cd backend", "npm test &&"]) {
    const res = dispatchPanelApi("/api/settings", { deliveryTestCommand: bad }, { stateDir: dir });
    assert.equal(res.status, 400, bad);
    assert.equal(res.body.ok, false, bad);
    assert.equal(readSettings(dir).deliveryTestCommand, valid8, `Old value changed on: ${bad}`);
  }

  // 2. Pre-existing invalid command on disk surfaces deliveryCommandError & 需修正 summary
  const settingsPath = path.join(dir, "settings.json");
  const raw = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  raw.deliveryTestCommand = invalid9;
  fs.writeFileSync(settingsPath, JSON.stringify(raw, null, 2) + "\n", "utf8");

  const invalidState = dispatchPanelApi("/api/state", {}, { stateDir: dir });
  assert.equal(invalidState.status, 200);
  assert.ok(invalidState.body.deliveryCommandError);
  assert.match(invalidState.body.deliveryGateStatusZh, /自定义命令无效（需修正/);

  // 3. Swarm active session exposes swarmActive and /api/resume-normal-session clears it with anti-reactivation watermark
  const convId = "panel-swarm-conv";
  const txPath = path.join(dir, "panel-swarm.jsonl");
  fs.writeFileSync(
    txPath,
    JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>\n/swarm 并行修改\n</USER_REQUEST>" }) + "\n",
    "utf8"
  );
  const env = makeEnv(dir);
  await runPreInvocation(
    { conversationId: convId, transcriptPath: txPath, invocationNum: 0, initialNumSteps: 2, lastUserInput: "/swarm 并行修改" },
    env,
    1000
  );

  const beforeResume = dispatchPanelApi("/api/state", { conversationId: convId }, { stateDir: dir });
  assert.equal(beforeResume.status, 200);
  assert.equal(beforeResume.body.activeSession?.swarmActive, true);

  const badResume = dispatchPanelApi("/api/resume-normal-session", { conversationId: convId, extra: 1 }, { stateDir: dir });
  assert.equal(badResume.status, 400);

  const resumed = dispatchPanelApi("/api/resume-normal-session", { conversationId: convId }, { stateDir: dir });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.activeSession?.swarmActive, false);

  // Subsequent PreInvocation reading the same transcript tail must NOT re-activate swarmActive!
  fs.appendFileSync(
    txPath,
    JSON.stringify({ step_index: 5, type: "USER_INPUT", content: "<USER_REQUEST>\n普通任务\n</USER_REQUEST>" }) + "\n",
    "utf8"
  );
  await runPreInvocation(
    { conversationId: convId, transcriptPath: txPath, invocationNum: 0, initialNumSteps: 6, lastUserInput: "普通任务" },
    env,
    2000
  );
  const afterNormal = dispatchPanelApi("/api/state", { conversationId: convId }, { stateDir: dir });
  assert.equal(afterNormal.body.activeSession?.swarmActive, false);

  // 4. Panel inline script renders #delivery-cmd-error and wires #btn-resume-normal button
  const html = renderPanelHtml("tok");
  const scriptBlocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
  assert.ok(scriptBlocks.length >= 1);
  const mainScript = scriptBlocks[scriptBlocks.length - 1][1];
  const elements = new Map();
  const makeEl = (id = "") => ({
    id,
    value: "",
    checked: false,
    hidden: false,
    disabled: false,
    textContent: "",
    href: "",
    dataset: {},
    listeners: {},
    style: { getPropertyValue: () => "" },
    setAttribute() {},
    classList: {
      set: new Set(),
      add(c) { this.set.add(c); },
      remove(c) { this.set.delete(c); },
      toggle(c, force) { if (force) this.set.add(c); else this.set.delete(c); },
      contains(c) { return this.set.has(c); }
    },
    addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); },
    async trigger(ev, arg = {}) { for (const fn of this.listeners[ev] || []) await fn(arg); }
  });
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  };
  // Put convId back in Swarm mode for UI button test
  fs.appendFileSync(
    txPath,
    JSON.stringify({ step_index: 10, type: "USER_INPUT", content: "<USER_REQUEST>\n/swarm 再次并行\n</USER_REQUEST>" }) + "\n",
    "utf8"
  );
  await runPreInvocation(
    { conversationId: convId, transcriptPath: txPath, invocationNum: 0, initialNumSteps: 11, lastUserInput: "/swarm 再次并行" },
    env,
    3000
  );

  const ctx = {
    document: {
      hidden: false,
      activeElement: null,
      documentElement: { style: { getPropertyValue: () => "" }, setAttribute() {} },
      getElementById: (id) => getEl(id),
      querySelectorAll: () => []
    },
    window: {
      addEventListener() {},
      sidecar: {
        conversationId: convId,
        async fetch(url, init = {}) {
          const out = dispatchPanelApi(url, init.body ? JSON.parse(init.body) : {}, { stateDir: dir, defaultConvId: convId });
          return { ok: out.status >= 200 && out.status < 300, status: out.status, async json() { return structuredClone(out.body); } };
        }
      }
    },
    navigator: {},
    requestAnimationFrame: (fn) => fn(),
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {}
  };
  ctx.window.window = ctx.window;
  vm.runInNewContext(mainScript, ctx);
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(getEl("delivery-cmd-error").hidden, false);
  assert.match(getEl("delivery-cmd-error").textContent, /已保存的自定义命令无效/);
  assert.equal(getEl("row-swarm-resume").hidden, false);

  await getEl("btn-resume-normal").trigger("click");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(getEl("row-swarm-resume").hidden, true);
  assert.equal(dispatchPanelApi("/api/state", { conversationId: convId }, { stateDir: dir }).body.activeSession?.swarmActive, false);
});

test("P1 Batch B · B-2: settings lock timeout aborts writes with 503 preserving file/lock, telemetry stays fail-open, and concurrent JS+Python writes do not clobber", async (t) => {
  const dir = makeTmpDir("agy-cmd-b2-lock-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const prevWait = process.env.AGY_CMD_SETTINGS_LOCK_WAIT_MS;
  t.after(() => {
    if (prevWait === undefined) delete process.env.AGY_CMD_SETTINGS_LOCK_WAIT_MS;
    else process.env.AGY_CMD_SETTINGS_LOCK_WAIT_MS = prevWait;
  });

  updateSettings(dir, { planTier: "paid", boostEnabled: true, autoRetryMax: 4 });
  const lockPath = path.join(dir, ".settings.lock");
  const holderToken = "0123456789abcdef";
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: holderToken, ts: Date.now() }) + "\n");
  process.env.AGY_CMD_SETTINGS_LOCK_WAIT_MS = "50";

  // 1. Strict write paths reject with 503 SETTINGS_LOCK_TIMEOUT and keep settings.json & foreign lock intact
  assert.throws(
    () => updateSettings(dir, { autoRetryMax: 9 }),
    (err) => err instanceof SettingsLockTimeoutError && err.statusCode === 503 && err.retryable === true
  );
  const apiRes = dispatchPanelApi("/api/settings", { autoRetryMax: 9 }, { stateDir: dir });
  assert.equal(apiRes.status, 503);
  assert.equal(apiRes.body.code, "SETTINGS_LOCK_TIMEOUT");
  assert.equal(apiRes.body.retryable, true);

  const dismissRes = dispatchPanelApi("/api/dismiss-onboarding", {}, { stateDir: dir });
  assert.equal(dismissRes.status, 503);
  assert.equal(dismissRes.body.code, "SETTINGS_LOCK_TIMEOUT");

  const starRes = dispatchPanelApi("/api/star-prompt", { state: "dismissed" }, { stateDir: dir });
  assert.equal(starRes.status, 503);
  assert.equal(starRes.body.code, "SETTINGS_LOCK_TIMEOUT");

  assert.equal(readSettings(dir).autoRetryMax, 4, "Original settings must remain untouched on lock timeout");
  assert.equal(JSON.parse(fs.readFileSync(lockPath, "utf8")).token, holderToken, "Holder lock must not be unlinked");

  // 2. Non-critical telemetry & /api/state read remain fail-open under lock contention
  assert.doesNotThrow(() => recordAutoRetryStat(dir, "c1"));
  assert.equal(updateAutoUpdateState(dir, { failedVersion: "2.9.9" }), null);
  const stateRead = dispatchPanelApi("/api/state", {}, { stateDir: dir });
  assert.equal(stateRead.status, 200);
  assert.equal(stateRead.body.settings.autoRetryMax, 4);

  // Release lock and run concurrent JS + Python CLI writes to distinct fields
  fs.unlinkSync(lockPath);
  process.env.AGY_CMD_SETTINGS_LOCK_WAIT_MS = "2500";
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const pyScript = path.join(repoRoot, "skills", "agy-cmd", "scripts", "setup_auto_router.py");
  const pyBin = process.platform === "win32" ? "python" : "python3";

  const runSub = (cmd, args) =>
    new Promise((resolve, reject) => {
      const child = spawn(cmd, args, {
        env: { ...process.env, AGY_CMD_SETTINGS_LOCK_WAIT_MS: "2500" },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      });
      let out = "", err = "";
      child.stdout.on("data", (d) => { out += d; });
      child.stderr.on("data", (d) => { err += d; });
      child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`${cmd} exit ${code}: ${err || out}`))));
    });

  const jsWorker = `
    import { updateSettings } from ${JSON.stringify(new URL("../hooks/lib/settings.mjs", import.meta.url).href)};
    updateSettings(process.argv[1], { autoRetryMax: 12, freeFallbackEnabled: false });
  `;
  await Promise.all([
    runSub(process.execPath, ["--input-type=module", "-e", jsWorker, dir]),
    runSub(pyBin, [pyScript, "--delivery-test-gate", "on", "--plan-fallback", "off", "--state-dir", dir, "--json"])
  ]);

  const merged = readSettings(dir);
  assert.equal(merged.autoRetryMax, 12);
  assert.equal(merged.freeFallbackEnabled, false);
  assert.equal(merged.deliveryTestGateEnabled, true);
  assert.equal(merged.planFallbackEnabled, false);
});

test("P1 Batch C · Panel exposes stratified Stop outcome & hostDiagnostics", async (t) => {
  const dir = makeTmpDir("agy-cmd-c-panel-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = makeEnv(dir);
  const convId = "panel-stop-strat";
  updateSettings(dir, { autoRetryMode: "count", autoRetryMax: 1, autoRetryScope: "all_failures" });
  await runPreInvocation({ conversationId: convId, invocationNum: 0, initialNumSteps: 1, lastUserInput: "修测试" }, env, 1000);
  await runPostToolUse(
    { conversationId: convId, toolCall: { name: "run_command", args: { CommandLine: "npm test" } }, error: "exit 1" },
    env,
    1010
  );
  // 1st stop -> continue (failed / auto_continue)
  const s1 = await runStop({ conversationId: convId, terminationReason: "NO_TOOL_CALL", fullyIdle: true }, env, 1020);
  assert.equal(s1.decision, "continue");
  const st1 = dispatchPanelApi("/api/state", { conversationId: convId }, { stateDir: dir });
  assert.equal(st1.status, 200);
  assert.equal(st1.body.activeSession?.lastStopOutcome?.verificationStatus, "failed");
  assert.equal(st1.body.activeSession?.lastStopOutcome?.verificationStatusZh, "验证失败");
  assert.equal(st1.body.activeSession?.lastStopOutcome?.exitReason, "auto_continue");
  assert.equal(typeof st1.body.hostDiagnostics?.totals, "object");

  // 2nd stop with no new progress -> allow via no_progress_guard, still tagged `failed` (not falsely `passed`)
  const s2 = await runStop({ conversationId: convId, terminationReason: "NO_TOOL_CALL", fullyIdle: true }, env, 1030);
  assert.equal(s2.decision, "allow");
  const st2 = dispatchPanelApi("/api/state", { conversationId: convId }, { stateDir: dir });
  assert.equal(st2.body.activeSession?.lastStopOutcome?.verificationStatus, "failed");
  assert.equal(st2.body.activeSession?.lastStopOutcome?.exitReason, "no_progress_guard");
  assert.match(st2.body.activeSession?.lastStopOutcome?.exitReasonZh || "", /无新进展/);

  // 3rd check: approved_plan_missing_review renders localized Chinese stop label on panel
  const reviewConvId = "panel-stop-missing-review";
  writeState(dir, reviewConvId, {
    ...readState(dir, reviewConvId),
    lastStopOutcome: {
      decision: "continue",
      verificationStatus: "insufficient_evidence",
      exitReason: "approved_plan_missing_review",
      ts: 1040
    }
  });
  const st3 = dispatchPanelApi("/api/state", { conversationId: reviewConvId }, { stateDir: dir });
  assert.equal(st3.body.activeSession?.lastStopOutcome?.verificationStatus, "insufficient_evidence");
  assert.equal(st3.body.activeSession?.lastStopOutcome?.verificationStatusZh, "证据不足");
  assert.equal(st3.body.activeSession?.lastStopOutcome?.exitReason, "approved_plan_missing_review");
  assert.equal(st3.body.activeSession?.lastStopOutcome?.exitReasonZh, "盲审真实调起补验提醒");
});

test("P2 · S2 P2 Standalone HTTP CSP: emits per-request script nonce CSP header matching inline script without breaking API saves", async (t) => {
  const dir = makeTmpDir("agy-cmd-p2-csp-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const csrf = "csp-test-csrf-token";
  const server = createStandaloneServer({ stateDir: dir, csrfToken: csrf });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  const r1 = await fetch(`${base}/`);
  assert.equal(r1.status, 200);
  const csp1 = r1.headers.get("content-security-policy") || "";
  const html1 = await r1.text();
  const m1 = /script-src\s+'self'\s+'nonce-([A-Za-z0-9+/=_-]+)'/.exec(csp1);
  assert.ok(m1, `Expected script-src nonce in CSP header, got: ${csp1}`);
  assert.match(csp1, /object-src\s+'none'/);
  assert.match(csp1, /frame-ancestors\s+'none'/);
  assert.ok(html1.includes(`<script nonce="${m1[1]}">`), "Inline script tag must carry matching CSP nonce");
  assert.ok(html1.includes('<script src="/preload.js"></script>'), "Preload script tag must remain intact");

  const r2 = await fetch(`${base}/`);
  const csp2 = r2.headers.get("content-security-policy") || "";
  const m2 = /script-src\s+'self'\s+'nonce-([A-Za-z0-9+/=_-]+)'/.exec(csp2);
  assert.ok(m2 && m2[1] !== m1[1], "Each GET / request must receive a fresh random CSP nonce");

  // Settings save still works cleanly under standalone HTTP mode
  const saveRes = await fetch(`${base}/api/settings`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Agy-Cmd-Csrf": csrf },
    body: JSON.stringify({ autoRetryMax: 6 })
  });
  assert.equal(saveRes.status, 200);
  assert.equal((await saveRes.json()).settings.autoRetryMax, 6);
});

test("Phase 2 optimization · Sidecar recovery banner, host diagnostics UI + /api/reset-diagnostics & paid-tier toast accuracy", async (t) => {
  const dir = makeTmpDir("agy-cmd-opt2-panel-");
  const fakePluginRoot = path.join(dir, "plugin-root");
  fs.mkdirSync(fakePluginRoot, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. Clean plugin root -> updateRecoveryNeeded: false, empty diagnostics
  const cleanState = dispatchPanelApi("/api/state", {}, { stateDir: dir, pluginRoot: fakePluginRoot });
  assert.equal(cleanState.status, 200);
  assert.equal(cleanState.body.updateRecoveryNeeded, false);
  assert.equal(cleanState.body.recoveryCliCommand, "");
  assert.deepEqual(cleanState.body.hostDiagnostics.totals, {});

  // 2. Reject unexpected fields on /api/reset-diagnostics
  const badReset = dispatchPanelApi(RESET_DIAGNOSTICS_ROUTE, { extra: true }, { stateDir: dir, pluginRoot: fakePluginRoot });
  assert.equal(badReset.status, 400);

  // 3. Recovery marker + non-zero diagnostics surfaced through API and rendered in index.html DOM
  const htmlSource = renderPanelHtml("vm-csrf-opt2");
  const scriptBlocks = [...htmlSource.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
  const mainScript = scriptBlocks[scriptBlocks.length - 1][1];

  const elements = new Map();
  const makeEl = (id, dataset = {}) => {
    const listeners = new Map();
    return {
      id,
      hidden: id === "recovery-banner" || id === "row-host-diagnostics" || id === "toast",
      value: id === "inp-max" ? "3" : "",
      checked: false,
      disabled: false,
      textContent: "",
      style: { getPropertyValue: () => "" },
      dataset: { ...dataset },
      classList: {
        _s: new Set(),
        add(c) { this._s.add(c); },
        remove(c) { this._s.delete(c); },
        toggle(c, force) {
          const on = force === undefined ? !this._s.has(c) : Boolean(force);
          if (on) this._s.add(c);
          else this._s.delete(c);
          return on;
        },
        contains(c) { return this._s.has(c); }
      },
      setAttribute() {},
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      async trigger(type, ev = { preventDefault() {} }) {
        for (const fn of listeners.get(type) || []) {
          await fn(ev);
        }
      }
    };
  };
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  };
  const tierFreeBtn = makeEl("btn-tier-free", { tier: "free" });
  const tierPaidBtn = makeEl("btn-tier-paid", { tier: "paid" });

  let pollCb = null;
  const ctx = {
    document: {
      hidden: false,
      activeElement: null,
      documentElement: { style: { getPropertyValue: () => "" }, setAttribute() {} },
      getElementById: getEl,
      querySelectorAll: (sel) => (sel === "[data-tier]" ? [tierFreeBtn, tierPaidBtn] : [])
    },
    window: {
      addEventListener() {},
      fetch: async (urlPath, opts = {}) => {
        const out = dispatchPanelApi(urlPath, JSON.parse(opts.body || "{}"), {
          stateDir: dir,
          pluginRoot: fakePluginRoot
        });
        return { ok: out.status >= 200 && out.status < 300, status: out.status, json: async () => structuredClone(out.body) };
      }
    },
    navigator: {},
    requestAnimationFrame: (fn) => fn(),
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: (fn) => {
      pollCb = fn;
      return 1;
    }
  };
  ctx.window.window = ctx.window;
  vm.runInNewContext(mainScript, ctx);
  await new Promise((r) => setTimeout(r, 15));

  // Normal state: both recovery banner and diagnostics row stay hidden (zero visual noise)
  assert.equal(getEl("recovery-banner").hidden, true);
  assert.equal(getEl("row-host-diagnostics").hidden, true);

  // Simulate interrupted recovery marker & host diagnostic counters -> next poll reveals both
  fs.writeFileSync(
    path.join(fakePluginRoot, UPDATE_MARKER_NAME),
    JSON.stringify({ schemaVersion: 2, pid: 99999999, startedAt: 1, phase: "recovery" }) + "\n",
    "utf8"
  );
  recordHostDiagnostic(dir, { surface: "app", hostVersion: "2.35.1", reason: "transcript_parse_unknown", count: 2 });
  pollCb();
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(getEl("recovery-banner").hidden, false);
  assert.equal(getEl("recovery-cmd-text").hidden, true);
  assert.ok(getEl("recovery-desc-text").textContent.includes(fakePluginRoot));
  assert.equal(getEl("row-host-diagnostics").hidden, false);
  assert.match(getEl("lbl-host-diagnostics").textContent, /轨迹解析异常 2/);

  // The panel must preserve the displayed count and report a failed reset while the store is busy.
  const previousWait = process.env.AGY_CMD_DIAGNOSTICS_LOCK_WAIT_MS;
  const lockPath = path.join(dir, ".diagnostics.lock");
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: "other-reset", ts: Date.now() }));
  try {
    process.env.AGY_CMD_DIAGNOSTICS_LOCK_WAIT_MS = "0";
    const blocked = dispatchPanelApi(RESET_DIAGNOSTICS_ROUTE, {}, { stateDir: dir, pluginRoot: fakePluginRoot });
    assert.equal(blocked.status, 503);
    assert.equal(blocked.body.ok, false);
    assert.equal(blocked.body.retryable, true);
    await getEl("btn-reset-diagnostics").trigger("click");
    assert.match(getEl("toast").textContent, /重试/);
    assert.equal(getEl("row-host-diagnostics").hidden, false);
    assert.equal(readHostDiagnostics(dir).totals.transcript_parse_unknown, 2);
  } finally {
    if (previousWait === undefined) delete process.env.AGY_CMD_DIAGNOSTICS_LOCK_WAIT_MS;
    else process.env.AGY_CMD_DIAGNOSTICS_LOCK_WAIT_MS = previousWait;
    fs.unlinkSync(lockPath);
  }

  // Clicking "清零诊断" resets diagnostics.json and hides the row cleanly
  await getEl("btn-reset-diagnostics").trigger("click");
  assert.equal(getEl("row-host-diagnostics").hidden, true);
  assert.equal(getEl("toast").textContent, "本地诊断计数已清零");
  assert.deepEqual(readHostDiagnostics(dir).totals, {});

  // An unwritable diagnostics target also fails when both unlink and atomic overwrite fail.
  fs.mkdirSync(path.join(dir, "diagnostics.json"));
  assert.equal(dispatchPanelApi(RESET_DIAGNOSTICS_ROUTE, {}, { stateDir: dir }).status, 503);
  fs.rmdirSync(path.join(dir, "diagnostics.json"));

  // 4. Paid-tier button toast matches actual boostEnabled state
  // Free -> Paid automatically enables Boost and announces it
  await tierPaidBtn.trigger("click");
  assert.equal(readSettings(dir).planTier, "paid");
  assert.equal(readSettings(dir).boostEnabled, true);
  assert.equal(getEl("toast").textContent, "已切换至会员模式并开启 Boost 接入");

  // Manually disable Boost while staying Paid -> clicking Paid again must NOT claim Boost was enabled
  updateSettings(dir, { planTier: "paid", boostEnabled: false });
  await tierPaidBtn.trigger("click");
  assert.equal(readSettings(dir).boostEnabled, false);
  assert.equal(getEl("toast").textContent, "已保持会员模式（Boost 自动接入保持关闭）");
});

const EXPECTED_HOST_LIVENESS_SHA256 = "9ef4eecfd3b20e50f13752ef1cb8bb81270aa7314ab9884bff9b6e5ebf2165f4";

function createFakeClock(startMs = 1_000_000) {
  let nowMs = startMs;
  let nextId = 1;
  const timers = new Map();
  const setIntervalFn = (fn, delayMs) => {
    const id = nextId++;
    const handle = { id, fn, delayMs, nextAt: nowMs + delayMs, repeating: true, unrefCalled: false, unref() { this.unrefCalled = true; } };
    timers.set(id, handle);
    return handle;
  };
  const clearIntervalFn = (handle) => {
    if (handle && typeof handle === "object") timers.delete(handle.id);
    else timers.delete(handle);
  };
  const setTimeoutFn = (fn, delayMs) => {
    const id = nextId++;
    const handle = { id, fn, delayMs, nextAt: nowMs + delayMs, repeating: false, unrefCalled: false, unref() { this.unrefCalled = true; } };
    timers.set(id, handle);
    return handle;
  };
  const advance = async (deltaMs) => {
    const targetMs = nowMs + deltaMs;
    while (true) {
      let earliest = null;
      for (const h of timers.values()) {
        if (h.nextAt <= targetMs && (!earliest || h.nextAt < earliest.nextAt)) {
          earliest = h;
        }
      }
      if (!earliest) break;
      nowMs = earliest.nextAt;
      if (earliest.repeating) {
        earliest.nextAt = nowMs + earliest.delayMs;
      } else {
        timers.delete(earliest.id);
      }
      earliest.fn();
      await Promise.resolve();
      await Promise.resolve();
    }
    nowMs = targetMs;
  };
  return {
    now: () => nowMs,
    setIntervalFn,
    clearIntervalFn,
    setTimeoutFn,
    advance,
    timers
  };
}

test("v2.8.4 (#1663): host-liveness guard state machine, parseLoopbackPort, env kill-switch, shutdownCleanly & cross-repo SHA-256 parity", async () => {
  // 1. SHA-256 parity check (pinned identical across agy-cmd and agy-dart)
  const __dir = path.dirname(fileURLToPath(import.meta.url));
  const livenessFile = path.resolve(__dir, "../sidecars/panel/host-liveness.mjs");
  const actualSha = crypto.createHash("sha256").update(fs.readFileSync(livenessFile)).digest("hex");
  assert.equal(HOST_LIVENESS_VERSION, 1);
  assert.equal(actualSha, EXPECTED_HOST_LIVENESS_SHA256);

  // 2. parseLoopbackPort allowlist & non-loopback rejection
  assert.equal(parseLoopbackPort("10.0.0.5:1234"), null);
  assert.equal(parseLoopbackPort("example.com:80"), null);
  assert.equal(parseLoopbackPort("0.0.0.0:13412"), null);
  assert.equal(parseLoopbackPort("http://user:pass@127.0.0.1:13412"), null);
  assert.deepEqual(parseLoopbackPort("127.0.0.1:13412"), { host: "127.0.0.1", port: 13412 });
  assert.deepEqual(parseLoopbackPort("localhost:13412"), { host: "127.0.0.1", port: 13412 });
  assert.deepEqual(parseLoopbackPort("[::1]:13412"), { host: "::1", port: 13412 });
  assert.deepEqual(parseLoopbackPort("http://127.0.0.1:13412"), { host: "127.0.0.1", port: 13412 });

  // 3. Grace period: both ppid and port report dead during grace -> never calls onHostGone
  {
    const clock = createFakeClock(0);
    const reasons = [];
    const g = createHostLivenessGuard({
      ppid: 4242,
      lsAddress: "127.0.0.1:13412",
      graceMs: 60_000,
      ppidIntervalMs: 10_000,
      probeIntervalMs: 15_000,
      confirmCount: 2,
      isPidAlive: () => false,
      probePortFree: () => true,
      onHostGone: (r) => reasons.push(r),
      now: clock.now,
      setIntervalFn: clock.setIntervalFn,
      clearIntervalFn: clock.clearIntervalFn
    });
    g.start();
    for (const h of clock.timers.values()) assert.equal(h.unrefCalled, true);
    await clock.advance(55_000);
    assert.deepEqual(reasons, []);
    g.stop();
  }

  // 4. Never observed alive after start, always dead past grace -> never calls onHostGone
  {
    const clock = createFakeClock(0);
    const reasons = [];
    const g = createHostLivenessGuard({
      ppid: 4242,
      lsAddress: "127.0.0.1:13412",
      graceMs: 60_000,
      ppidIntervalMs: 30_000,
      probeIntervalMs: 60_000,
      confirmCount: 2,
      isPidAlive: () => false,
      probePortFree: () => true,
      onHostGone: (r) => reasons.push(r),
      now: clock.now,
      setIntervalFn: clock.setIntervalFn,
      clearIntervalFn: clock.clearIntervalFn
    });
    g.start();
    await clock.advance(300_000);
    assert.deepEqual(reasons, []);
    assert.equal(g.state().seenAlive, false);
    g.stop();
  }

  // 5. Observed alive first, then 2 consecutive dead ppid checks -> calls onHostGone once with 'ppid'
  {
    const clock = createFakeClock(0);
    const reasons = [];
    let pidAlive = true;
    const g = createHostLivenessGuard({
      ppid: 7212,
      lsAddress: "127.0.0.1:13412",
      graceMs: 60_000,
      ppidIntervalMs: 60_000,
      probeIntervalMs: 300_000,
      confirmCount: 2,
      isPidAlive: () => pidAlive,
      probePortFree: () => false,
      onHostGone: (r) => reasons.push(r),
      now: clock.now,
      setIntervalFn: clock.setIntervalFn,
      clearIntervalFn: clock.clearIntervalFn
    });
    g.start();
    assert.equal(g.state().seenAlive, true);
    pidAlive = false;
    await clock.advance(60_000);
    assert.deepEqual(reasons, []);
    await clock.advance(60_000);
    assert.equal(reasons.length, 1);
    assert.match(reasons[0], /ppid/i);
    assert.equal(g.state().stopped, true);
    await clock.advance(200_000);
    assert.equal(reasons.length, 1);
  }

  // 6. PID stays alive (PID reuse simulation), port free 2 consecutive times -> calls onHostGone with 'ls_port'
  {
    const clock = createFakeClock(0);
    const reasons = [];
    let portFree = false;
    const g = createHostLivenessGuard({
      ppid: 7212,
      lsAddress: "127.0.0.1:13412",
      graceMs: 60_000,
      ppidIntervalMs: 60_000,
      probeIntervalMs: 300_000,
      confirmCount: 2,
      isPidAlive: () => true,
      probePortFree: async () => portFree,
      onHostGone: (r) => reasons.push(r),
      now: clock.now,
      setIntervalFn: clock.setIntervalFn,
      clearIntervalFn: clock.clearIntervalFn
    });
    g.start();
    await Promise.resolve();
    portFree = true;
    await clock.advance(300_000);
    assert.deepEqual(reasons, []);
    await clock.advance(300_000);
    assert.equal(reasons.length, 1);
    assert.match(reasons[0], /ls_port/i);
    assert.equal(g.state().stopped, true);
  }

  // 7. Alternating dead -> alive -> dead does not trigger (must be consecutive)
  {
    const clock = createFakeClock(0);
    const reasons = [];
    const seq = [true, false, true, false, true, false];
    let idx = 0;
    const g = createHostLivenessGuard({
      ppid: 7212,
      lsAddress: "",
      graceMs: 60_000,
      ppidIntervalMs: 60_000,
      confirmCount: 2,
      isPidAlive: () => seq[Math.min(idx++, seq.length - 1)],
      onHostGone: (r) => reasons.push(r),
      now: clock.now,
      setIntervalFn: clock.setIntervalFn,
      clearIntervalFn: clock.clearIntervalFn
    });
    g.start();
    await clock.advance(300_000);
    assert.deepEqual(reasons, []);
    g.stop();
  }

  // 8. Probe returning null (unavailable) neither increments nor resets streak
  {
    const clock = createFakeClock(0);
    const reasons = [];
    const seq = [true, false, null, null, false];
    let idx = 0;
    const g = createHostLivenessGuard({
      ppid: 7212,
      lsAddress: "",
      graceMs: 60_000,
      ppidIntervalMs: 60_000,
      confirmCount: 2,
      isPidAlive: () => seq[Math.min(idx++, seq.length - 1)],
      onHostGone: (r) => reasons.push(r),
      now: clock.now,
      setIntervalFn: clock.setIntervalFn,
      clearIntervalFn: clock.clearIntervalFn
    });
    g.start();
    await clock.advance(60_000); // false -> streak 1
    assert.equal(g.state().ppidMissStreak, 1);
    assert.deepEqual(reasons, []);
    await clock.advance(60_000); // null -> stays 1
    assert.equal(g.state().ppidMissStreak, 1);
    assert.deepEqual(reasons, []);
    await clock.advance(60_000); // null -> stays 1
    assert.equal(g.state().ppidMissStreak, 1);
    assert.deepEqual(reasons, []);
    await clock.advance(60_000); // false -> streak 2 -> trigger
    assert.equal(reasons.length, 1);
    assert.match(reasons[0], /ppid/i);
  }

  // 9. Disable env var prevents guard creation
  {
    let created = 0;
    const g = maybeStartHostLivenessGuard({
      env: { AGY_CMD_DISABLE_LIVENESS_GUARD: "1", ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:13412" },
      onHostGone: () => {},
      createGuard: () => {
        created += 1;
        return { start() {}, stop() {} };
      }
    });
    assert.equal(g, null);
    assert.equal(created, 0);
  }

  // 10. shutdownCleanly waits ~3s while isPluginUpdateBusy() is true then exits once on duplicate calls
  {
    const clock = createFakeClock(0);
    let busy = true;
    const exits = [];
    let closed = 0;
    const shutdown = createCleanShutdown({
      isBusy: () => busy,
      onClose: async () => { closed += 1; },
      exit: (code) => exits.push({ code, atMs: clock.now() }),
      pollIntervalMs: 500,
      maxWaitMs: 15_000,
      setTimeoutFn: clock.setTimeoutFn,
      now: clock.now
    });

    const p1 = shutdown(0);
    const p2 = shutdown(0);
    await clock.advance(2500);
    assert.equal(exits.length, 0);
    busy = false;
    await clock.advance(500);
    await Promise.all([p1, p2]);
    assert.equal(closed, 1);
    assert.equal(exits.length, 1);
    assert.deepEqual(exits[0], { code: 0, atMs: 3000 });
  }
});

test("Sidecar API & UI index.html: Plan-High / Execute-Light 3-mode switch, model selector, Boost conflict notice, and 1x self validation", async (t) => {
  const dir = makeTmpDir("agy-cmd-light-exec-ui-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. API rejects invalid modes and non-1x models (including 'pro' and custom agent names)
  const badMode = dispatchPanelApi("/api/settings", { lightExecutorMode: "always" }, { stateDir: dir });
  assert.equal(badMode.status, 400);
  const badPro = dispatchPanelApi("/api/settings", { lightExecutorModel: "pro" }, { stateDir: dir });
  assert.equal(badPro.status, 400);
  const badCustom = dispatchPanelApi("/api/settings", { lightExecutorModel: "cmd-verifier" }, { stateDir: dir });
  assert.equal(badCustom.status, 400);
  assert.equal(readSettings(dir).lightExecutorMode, "off");
  assert.equal(readSettings(dir).lightExecutorModel, "flash");

  // 2. VM UI test of Card 2 light-executor controls & Card 3 status line
  const htmlSource = renderPanelHtml("vm-csrf-light");
  const scriptBlocks = [...htmlSource.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
  const mainScript = scriptBlocks[scriptBlocks.length - 1][1];

  const elements = new Map();
  const makeEl = (id, dataset = {}) => {
    const listeners = new Map();
    return {
      id,
      hidden: id === "light-exec-box" || id === "light-exec-boost-warn" || id === "delivery-gate-box",
      value: id === "inp-max" ? "3" : "",
      checked: false,
      disabled: false,
      textContent: "",
      style: { getPropertyValue: () => "" },
      dataset,
      classList: {
        _s: new Set(),
        add(c) { this._s.add(c); },
        remove(c) { this._s.delete(c); },
        toggle(c, force) {
          const on = force === undefined ? !this._s.has(c) : Boolean(force);
          if (on) this._s.add(c);
          else this._s.delete(c);
          return on;
        },
        contains(c) { return this._s.has(c); }
      },
      setAttribute() {},
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      async trigger(type, ev = { preventDefault() {} }) {
        for (const fn of listeners.get(type) || []) {
          await fn(ev);
        }
      }
    };
  };
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  };
  const modeBtns = ["off", "plan_approved", "auto"].map((m) => makeEl(`btn-mode-${m}`, { lightExecMode: m }));
  const modelBtns = ["flash", "flash_lite"].map((m) => makeEl(`btn-model-${m}`, { lightExecModel: m }));

  const ctx = {
    document: {
      hidden: false,
      activeElement: null,
      documentElement: { style: { getPropertyValue: () => "" }, setAttribute() {} },
      getElementById: getEl,
      querySelectorAll: (sel) => {
        if (sel === "[data-light-exec-mode]") return modeBtns;
        if (sel === "[data-light-exec-model]") return modelBtns;
        return [];
      }
    },
    window: {
      addEventListener() {},
      fetch: async (urlPath, opts = {}) => {
        const out = dispatchPanelApi(urlPath, JSON.parse(opts.body || "{}"), { stateDir: dir });
        return { ok: out.status >= 200 && out.status < 300, status: out.status, json: async () => structuredClone(out.body) };
      }
    },
    navigator: {},
    requestAnimationFrame: (fn) => fn(),
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1
  };
  ctx.window.window = ctx.window;
  vm.runInNewContext(mainScript, ctx);
  await new Promise((r) => setTimeout(r, 15));

  // Initial render: OFF, sub-box hidden, warning hidden, plan-review visible on free tier
  assert.equal(modeBtns[0].classList.contains("active"), true);
  assert.equal(getEl("light-exec-box").hidden, true);
  assert.equal(getEl("light-exec-boost-warn").hidden, true);
  assert.match(getEl("lbl-light-exec-status").textContent, /强规划 · 轻执行：关闭/);
  assert.equal(getEl("row-free-plan-review").hidden, false);
  assert.match(getEl("lbl-plan-review-status").textContent, /完工后独立盲审：关闭/);

  // Toggle chk-free-plan-review on free tier -> updates lbl-plan-review-status without changing tier/boost
  getEl("chk-free-plan-review").checked = true;
  await getEl("chk-free-plan-review").trigger("change");
  assert.equal(readSettings(dir).freePlanReviewEnabled, true);
  assert.equal(readSettings(dir).planTier, "free");
  assert.equal(readSettings(dir).boostEnabled, false);
  assert.match(getEl("lbl-plan-review-status").textContent, /完工后独立盲审：已开启/);

  // Click "plan_approved" -> sub-box opens, flash active
  await modeBtns[1].trigger("click");
  assert.equal(readSettings(dir).lightExecutorMode, "plan_approved");
  assert.equal(modeBtns[1].classList.contains("active"), true);
  assert.equal(modelBtns[0].classList.contains("active"), true);
  assert.equal(getEl("light-exec-box").hidden, false);
  assert.equal(getEl("light-exec-boost-warn").hidden, true);
  assert.match(getEl("lbl-light-exec-status").textContent, /获批后派工 · flash（1×）/);

  // Switch to "flash_lite" & "auto"
  await modelBtns[1].trigger("click");
  assert.equal(readSettings(dir).lightExecutorModel, "flash_lite");
  assert.equal(modelBtns[1].classList.contains("active"), true);
  await modeBtns[2].trigger("click");
  assert.equal(readSettings(dir).lightExecutorMode, "auto");
  assert.match(getEl("lbl-light-exec-status").textContent, /全自动一条龙 · flash_lite（1×）/);

  // Enable paid + boostEnabled + boostAfterPlanApproval -> Boost priority warning appears, row-free-plan-review STAYS visible
  updateSettings(dir, { planTier: "paid", boostEnabled: true, boostAfterPlanApproval: true });
  await modeBtns[1].trigger("click");
  assert.equal(getEl("light-exec-boost-warn").hidden, false);
  assert.equal(getEl("row-free-plan-review").hidden, false);
  assert.match(getEl("lbl-plan-review-status").textContent, /完工后独立盲审：已开启/);

  // Toggle chk-free-plan-review off on paid tier -> updates status without changing paid/boost
  getEl("chk-free-plan-review").checked = false;
  await getEl("chk-free-plan-review").trigger("change");
  assert.equal(readSettings(dir).freePlanReviewEnabled, false);
  assert.equal(readSettings(dir).planTier, "paid");
  assert.equal(readSettings(dir).boostEnabled, true);
  assert.match(getEl("lbl-plan-review-status").textContent, /完工后独立盲审：关闭/);

  // Switch back to "off" -> sub-box and warning hide cleanly
  await modeBtns[0].trigger("click");
  assert.equal(readSettings(dir).lightExecutorMode, "off");
  assert.equal(getEl("light-exec-box").hidden, true);
  assert.equal(getEl("light-exec-boost-warn").hidden, true);

  // Panel copy reflects monotonic 60k/100k/120k ladder and native Orchestrator auto-skip
  assert.match(htmlSource, /XHigh ≥60k \/ 常规 ≥100k/);
  assert.match(htmlSource, /同价模型仅 ≥120k 才隔离/);
  assert.match(htmlSource, /原生 Orchestrator/);
});

test("Sidecar API & UI index.html: prePlanReviewEnabled default off, legacy normalization, 400 validation, all-tier toggle & status line", async (t) => {
  const dir = makeTmpDir("agy-cmd-pre-plan-ui-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. Legacy/corrupt settings normalize strictly to false
  for (const legacy of [
    { version: 1 },
    { version: 2, prePlanReviewEnabled: "true" },
    { version: 3, prePlanReviewEnabled: 1 }
  ]) {
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify(legacy) + "\n");
    assert.equal(readSettings(dir).prePlanReviewEnabled, false);
  }

  // 2. API rejects non-boolean values with 400 and persists valid boolean without altering planTier/boostEnabled
  const badRes = dispatchPanelApi("/api/settings", { prePlanReviewEnabled: "yes" }, { stateDir: dir });
  assert.equal(badRes.status, 400);
  assert.equal(readSettings(dir).prePlanReviewEnabled, false);

  const okRes = dispatchPanelApi("/api/settings", { prePlanReviewEnabled: true }, { stateDir: dir });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.body.settings.prePlanReviewEnabled, true);
  assert.equal(okRes.body.settings.planTier, "free");
  assert.equal(okRes.body.settings.boostEnabled, false);
  assert.match(okRes.body.prePlanReviewStatusZh, /写码前计划冷审：已开启/);

  // Reset to default off for VM UI interaction test
  updateSettings(dir, { prePlanReviewEnabled: false });

  // 3. VM DOM test: #chk-pre-plan-review toggle & #lbl-pre-plan-review-status across free and paid tiers
  const htmlSource = renderPanelHtml("vm-csrf-preplan");
  assert.match(htmlSource, /id="chk-pre-plan-review"/);
  assert.match(htmlSource, /id="lbl-pre-plan-review-status"/);
  assert.match(htmlSource, /已实现 \/ 遗漏 \/ 偏离原方案/);

  const scriptBlocks = [...htmlSource.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
  const mainScript = scriptBlocks[scriptBlocks.length - 1][1];
  const elements = new Map();
  const makeEl = (id, dataset = {}) => {
    const listeners = new Map();
    return {
      id,
      hidden: id === "light-exec-box" || id === "light-exec-boost-warn" || id === "delivery-gate-box",
      value: id === "inp-max" ? "3" : "",
      checked: false,
      disabled: false,
      textContent: "",
      style: { getPropertyValue: () => "" },
      dataset,
      classList: {
        _s: new Set(),
        add(c) { this._s.add(c); },
        remove(c) { this._s.delete(c); },
        toggle(c, force) {
          const on = force === undefined ? !this._s.has(c) : Boolean(force);
          if (on) this._s.add(c);
          else this._s.delete(c);
          return on;
        },
        contains(c) { return this._s.has(c); }
      },
      setAttribute() {},
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      async trigger(type, ev = { preventDefault() {} }) {
        for (const fn of listeners.get(type) || []) {
          await fn(ev);
        }
      }
    };
  };
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  };
  const ctx = {
    document: {
      hidden: false,
      activeElement: null,
      documentElement: { style: { getPropertyValue: () => "" }, setAttribute() {} },
      getElementById: getEl,
      querySelectorAll: () => []
    },
    window: {
      addEventListener() {},
      fetch: async (urlPath, opts = {}) => {
        const out = dispatchPanelApi(urlPath, JSON.parse(opts.body || "{}"), { stateDir: dir });
        return { ok: out.status >= 200 && out.status < 300, status: out.status, json: async () => structuredClone(out.body) };
      }
    },
    navigator: {},
    requestAnimationFrame: (fn) => fn(),
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1
  };
  ctx.window.window = ctx.window;
  vm.runInNewContext(mainScript, ctx);
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(getEl("row-pre-plan-review").hidden, false);
  assert.equal(getEl("chk-pre-plan-review").checked, false);
  assert.match(getEl("lbl-pre-plan-review-status").textContent, /写码前计划冷审：关闭/);

  // Toggle ON on free tier
  getEl("chk-pre-plan-review").checked = true;
  await getEl("chk-pre-plan-review").trigger("change");
  assert.equal(readSettings(dir).prePlanReviewEnabled, true);
  assert.equal(readSettings(dir).planTier, "free");
  assert.equal(readSettings(dir).boostEnabled, false);
  assert.match(getEl("lbl-pre-plan-review-status").textContent, /写码前计划冷审：已开启/);
  assert.match(getEl("toast").textContent, /写码前计划冷审/);

  // Switch to paid tier and toggle OFF without affecting paid/boost
  updateSettings(dir, { planTier: "paid", boostEnabled: true });
  getEl("chk-pre-plan-review").checked = false;
  await getEl("chk-pre-plan-review").trigger("change");
  assert.equal(readSettings(dir).prePlanReviewEnabled, false);
  assert.equal(readSettings(dir).planTier, "paid");
  assert.equal(readSettings(dir).boostEnabled, true);
  assert.match(getEl("lbl-pre-plan-review-status").textContent, /写码前计划冷审：关闭/);
});

test("Review #22, #23 & #3: UI serializes rapid toggles, reflects effective auto-update state, and passes --config-dir in recovery command", async (t) => {
  const tmp = makeTmpDir("agy-cmd-r22-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const stateDir = path.join(tmp, "state");
  const html = renderPanelHtml("csrf-r22");
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  const mainScript = scripts[scripts.length - 1][1];

  const elements = new Map();
  const makeEl = (id) => {
    const listeners = new Map();
    return {
      id,
      hidden: false,
      disabled: false,
      checked: false,
      value: "",
      textContent: "",
      title: "",
      dataset: {},
      attributes: {},
      classList: {
        _s: new Set(),
        add(c) { this._s.add(c); },
        remove(c) { this._s.delete(c); },
        toggle(c, f) { if (f === undefined ? !this._s.has(c) : f) this._s.add(c); else this._s.delete(c); },
        contains(c) { return this._s.has(c); }
      },
      setAttribute(k, v) { this.attributes[k] = v; },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      async trigger(type, ev = { preventDefault() {} }) {
        for (const fn of listeners.get(type) || []) {
          await fn(ev);
        }
      }
    };
  };
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  };

  let settingsReqNum = 0;
  const dispatchedPatches = [];
  let mockEnv = { ...process.env };
  delete mockEnv.AGY_CMD_DISABLE_AUTO_UPDATE_INSTALL;
  delete mockEnv.AGY_CMD_AUTO_UPDATE_INSTALL;
  delete mockEnv.AGY_CMD_DISABLE_AUTO_UPDATE_CHECK;
  delete mockEnv.AGY_CMD_AUTO_UPDATE_CHECK;

  const ctx = {
    document: {
      hidden: false,
      activeElement: null,
      documentElement: { style: { getPropertyValue: () => "" }, setAttribute() {} },
      getElementById: getEl,
      querySelectorAll: () => []
    },
    window: {
      addEventListener() {},
      fetch: async (urlPath, opts = {}) => {
        const body = JSON.parse(opts.body || "{}");
        if (urlPath === "/api/settings") {
          settingsReqNum += 1;
          const myNum = settingsReqNum;
          dispatchedPatches.push(body);
          // Delay first request to prove FIFO queue prevents out-of-order persistence
          if (myNum === 1) {
            await new Promise((r) => setTimeout(r, 45));
          }
        }
        const out = dispatchPanelApi(urlPath, body, { stateDir, env: mockEnv });
        return {
          ok: out.status >= 200 && out.status < 300,
          status: out.status,
          json: async () => structuredClone(out.body)
        };
      }
    },
    navigator: {},
    requestAnimationFrame: (fn) => fn(),
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1
  };
  ctx.window.window = ctx.window;
  vm.runInNewContext(mainScript, ctx);
  await new Promise((r) => setTimeout(r, 20));

  // Review #22: fire ON then immediately OFF without awaiting first request
  getEl("chk-delivery-gate").checked = true;
  const p1 = getEl("chk-delivery-gate").trigger("change");
  getEl("chk-delivery-gate").checked = false;
  const p2 = getEl("chk-delivery-gate").trigger("change");
  await Promise.all([p1, p2]);
  assert.equal(readSettings(stateDir).deliveryTestGateEnabled, false, "backend must persist final OFF state");
  assert.equal(getEl("chk-delivery-gate").checked, false, "UI must match backend OFF state");
  assert.deepEqual(
    dispatchedPatches.slice(0, 2),
    [{ deliveryTestGateEnabled: true }, { deliveryTestGateEnabled: false }]
  );

  // Rapid double-click on btn-inc increments sequentially (3 -> 4 -> 5)
  await Promise.all([getEl("btn-inc").trigger("click"), getEl("btn-inc").trigger("click")]);
  assert.equal(readSettings(stateDir).autoRetryMax, 5);

  // Review #23: turn autoUpdateInstall ON, then turn autoUpdateCheck OFF -> button reflects effective OFF while keeping stored preference
  await getEl("auto-update-install-btn").trigger("click");
  assert.equal(readSettings(stateDir).autoUpdateInstall, true);
  assert.equal(getEl("auto-update-install-btn").textContent, "自动更新：开");

  getEl("chk-auto-update-check").checked = false;
  await getEl("chk-auto-update-check").trigger("change");
  assert.equal(readSettings(stateDir).autoUpdateInstall, true, "stored user preference preserved");
  assert.equal(readSettings(stateDir).autoUpdateCheck, false);
  assert.equal(getEl("auto-update-install-btn").textContent, "自动更新：关", "button must reflect effective state");
  assert.equal(getEl("auto-update-install-btn").attributes["aria-pressed"], "false");
  assert.match(getEl("auto-update-install-btn").title, /自动检查更新已关闭/);

  // Env var disabling auto-update install forces button OFF & disabled, without disabling auto-check checkbox
  mockEnv = { ...mockEnv, AGY_CMD_DISABLE_AUTO_UPDATE_INSTALL: "1" };
  getEl("chk-auto-update-check").checked = true;
  await getEl("chk-auto-update-check").trigger("change");
  assert.equal(getEl("auto-update-install-btn").textContent, "自动更新：关");
  assert.equal(getEl("auto-update-install-btn").disabled, true);
  assert.equal(getEl("chk-auto-update-check").disabled, false, "install-only env var must not disable auto-check checkbox");
  assert.match(getEl("auto-update-install-btn").title, /环境变量/);

  // Env var disabling auto-check DOES disable chk-auto-update-check
  mockEnv = { ...mockEnv, AGY_CMD_DISABLE_AUTO_UPDATE_CHECK: "1" };
  await getEl("chk-auto-update-check").trigger("change");
  assert.equal(getEl("chk-auto-update-check").disabled, true);

  // Review #3 (sidecar side): custom config dir recoveryCliCommand includes --install and --config-dir even when ANTIGRAVITY_CONFIG_DIR is set
  const customCfg = path.join(tmp, "custom-cfg");
  const customPluginRoot = path.join(customCfg, "plugins", "agy-cmd");
  fs.mkdirSync(customPluginRoot, { recursive: true });
  const workDirName = ".agy-cmd-update-x";
  fs.writeFileSync(
    path.join(customPluginRoot, UPDATE_MARKER_NAME),
    JSON.stringify({ schemaVersion: 2, pid: 99999999, phase: "recovery", workDirName, token: "txn" }) + "\n"
  );
  const getRecoveryState = () => dispatchPanelApi("/api/state", {}, {
    stateDir,
    pluginRoot: customPluginRoot,
    env: { ...process.env, ANTIGRAVITY_CONFIG_DIR: customCfg }
  }).body;
  const missing = getRecoveryState();
  assert.equal(missing.updateRecoveryNeeded, true);
  assert.equal(missing.updateRecoveryHasJournal, false);
  assert.equal(missing.recoveryCliCommand, "");
  assert.equal(missing.recoveryPluginDir, customPluginRoot);
  assert.equal(missing.recoveryConfigDir, customCfg);

  mockEnv = { ...process.env, ANTIGRAVITY_CONFIG_DIR: customCfg };
  const origFetch = ctx.window.fetch;
  ctx.window.fetch = async (urlPath, opts = {}) => {
    const body = JSON.parse(opts.body || "{}");
    const out = dispatchPanelApi(urlPath, body, { stateDir, pluginRoot: customPluginRoot, env: mockEnv });
    return { ok: out.status >= 200 && out.status < 300, status: out.status, json: async () => structuredClone(out.body) };
  };
  await getEl("btn-reset-stats").trigger("click");
  assert.equal(getEl("recovery-banner").hidden, false);
  assert.match(getEl("recovery-desc-text").textContent, /移到 plugins 目录外备份.*重新安装/);
  assert.ok(getEl("recovery-desc-text").textContent.includes(customPluginRoot));
  assert.equal(getEl("recovery-cmd-text").hidden, true);

  const workDir = path.join(customCfg, "plugins", workDirName);
  fs.mkdirSync(workDir);
  const journalPath = path.join(workDir, "journal.json");
  const journal = { orderedInstall: [], obsoleteFiles: [], token: "txn" };
  fs.writeFileSync(journalPath, JSON.stringify({ ...journal, token: "another-txn" }));
  assert.equal(getRecoveryState().updateRecoveryHasJournal, false);
  fs.writeFileSync(journalPath, JSON.stringify(journal));
  const available = getRecoveryState();
  assert.equal(available.updateRecoveryHasJournal, true);
  assert.match(available.recoveryCliCommand, /--install/);
  assert.match(available.recoveryCliCommand, /--config-dir/);
  assert.ok(available.recoveryCliCommand.includes(customCfg));
  await getEl("btn-reset-stats").trigger("click");
  assert.equal(getEl("recovery-cmd-text").hidden, false);
  assert.equal(getEl("recovery-cmd-text").textContent, available.recoveryCliCommand);
  fs.unlinkSync(journalPath);
  await getEl("btn-reset-stats").trigger("click");
  assert.equal(getEl("recovery-cmd-text").hidden, true);
  assert.equal(getEl("recovery-cmd-text").textContent, "");
  ctx.window.fetch = origFetch;
});

test("Sidecar UI index.html: collapsible rule-fold blocks stay outside <label> and preserve detailed rules alongside simplified status lines", (t) => {
  const dir = makeTmpDir("agy-cmd-rule-fold-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const html = renderPanelHtml("csrf-rule-fold");
  const folds = [...html.matchAll(/<details class="rule-fold">[\s\S]*?<\/details>/g)];
  assert.equal(folds.length, 5, "Expected 5 collapsible rule-fold sections across Card 1 and Card 2");

  // None of the <details class="rule-fold"> elements may be nested inside a <label>,
  // otherwise clicking "详细规则" would toggle the associated switch.
  for (const labelMatch of html.matchAll(/<label\b[^>]*>[\s\S]*?<\/label>/g)) {
    assert.doesNotMatch(labelMatch[0], /class="rule-fold"|<details\b/, "rule-fold must sit outside <label>");
  }

  // Every toggle-item wrapper keeps its original row-* id and pairs a <label class="toggle-head" for="..."> with sibling <details class="rule-fold">
  for (const [rowId, chkId] of [
    ["row-delivery-gate", "chk-delivery-gate"],
    ["row-pre-plan-review", "chk-pre-plan-review"],
    ["row-free-plan-review", "chk-free-plan-review"],
    ["row-plan-boost", "chk-plan-boost"]
  ]) {
    const pattern = new RegExp(
      `<div class="toggle-item" id="${rowId}"[^>]*>\\s*<label class="toggle-head" for="${chkId}">[\\s\\S]*?<\\/label>\\s*<details class="rule-fold">`
    );
    assert.match(html, pattern, `${rowId} must pair toggle-head label with sibling rule-fold`);
  }

  // Core technical details stay available inside collapsed rule-fold blocks
  const allFoldText = folds.map((m) => m[0]).join("\n");
  assert.match(allFoldText, /自动探测项目测试/);
  assert.match(allFoldText, /research/);
  assert.match(allFoldText, /已实现 \/ 遗漏 \/ 偏离原方案/);
  assert.match(allFoldText, /\/swarm execute our plan/);
  assert.match(allFoldText, /XHigh ≥60k \/ 常规 ≥100k/);
  assert.match(allFoldText, /同价模型仅 ≥120k 才隔离/);
  assert.match(allFoldText, /原生 Orchestrator/);

  // Simplified status lines across free & paid modes
  const freeState = dispatchPanelApi("/api/state", {}, { stateDir: dir }).body;
  assert.equal(freeState.summaryZh, "自动重试：最多 3 次（智能判断）");
  assert.equal(freeState.boostStatusZh, "免费版安全模式 · 已跳过付费指令");
  assert.equal(freeState.deliveryGateStatusZh, "交付前测试：关闭");
  assert.equal(freeState.lightExecutorStatusZh, "强规划 · 轻执行：关闭");
  assert.equal(freeState.prePlanReviewStatusZh, "写码前计划冷审：关闭");
  assert.equal(freeState.planReviewStatusZh, "完工后独立盲审：关闭");

  const paidOn = dispatchPanelApi(
    "/api/settings",
    {
      autoRetryMode: "infinite",
      autoRetryScope: "all_failures",
      planTier: "paid",
      boostEnabled: true,
      deliveryTestGateEnabled: true,
      lightExecutorMode: "plan_approved",
      lightExecutorModel: "flash",
      prePlanReviewEnabled: true,
      freePlanReviewEnabled: true
    },
    { stateDir: dir }
  ).body;
  assert.equal(paidOn.summaryZh, "自动重试：一直重试至全绿（失败就重试）");
  assert.equal(paidOn.boostStatusZh, "Pro/Ultra 会员 · /boost 自动接入：开启");
  assert.equal(paidOn.deliveryGateStatusZh, "交付前测试：已开启 · 自动探测项目测试");
  assert.equal(paidOn.lightExecutorStatusZh, "强规划 · 轻执行：获批后派工 · flash（1×）");
  assert.equal(paidOn.prePlanReviewStatusZh, "写码前计划冷审：已开启");
  assert.equal(paidOn.planReviewStatusZh, "完工后独立盲审：已开启");

  const paidBoostOff = dispatchPanelApi(
    "/api/settings",
    { autoRetryMode: "off", boostEnabled: false },
    { stateDir: dir }
  ).body;
  assert.equal(paidBoostOff.summaryZh, "自动重试：关闭");
  assert.equal(paidBoostOff.boostStatusZh, "Pro/Ultra 会员 · /boost 自动接入：关闭");
});
