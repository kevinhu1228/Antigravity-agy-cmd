import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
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
import { clearPanelStatCaches, countTrackedSessions, dispatchPanelApi, RESET_DIAGNOSTICS_ROUTE } from "../sidecars/panel/api-handler.mjs";
import {
  createBackendReloadWatcher,
  createSafeSidecarAgentHandlers,
  installSafeSidecarAgentRoutes,
  listenOnSafeLoopbackPort,
  runSidecarAgentApi,
  SIDECAR_METADATA_ROUTE,
  SIDECAR_NEW_CONVERSATION_ROUTE,
  SIDECAR_SEND_MESSAGE_ROUTE,
  WHATWG_BAD_EPHEMERAL_PORTS
} from "../sidecars/panel/server-runtime.mjs";
import {
  createHostLivenessGuard,
  defaultProbePortFree,
  HOST_LIVENESS_VERSION,
  parseLoopbackPort
} from "../sidecars/panel/host-liveness.mjs";
import {
  createCleanShutdown,
  createStandaloneRuntime,
  createStandaloneServer,
  maybeStartHostLivenessGuard,
  renderPanelHtml
} from "../sidecars/panel/server.mjs";
import { UPDATE_MARKER_NAME } from "../sidecars/panel/version-update.mjs";

function makeTmpDir(prefix = "agy-cmd-v21-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function listenOnFetchSafePort(server, host = "127.0.0.1") {
  return listenOnSafeLoopbackPort(server, 0, { host });
}

function makeEnv(stateDir, extra = {}) {
  return {
    ...process.env,
    AGY_CMD_STATE_DIR: stateDir,
    ANTIGRAVITY_PARENT_CONVERSATION_ID: "",
    ANTIGRAVITY_PROJECT_ID: "",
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

  const port = await listenOnFetchSafePort(server);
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
    assert.ok(html.includes('data-light-exec-model="same_low"'));
    assert.ok(html.includes('id="light-exec-box"'));
    assert.ok(html.includes('id="light-exec-boost-warn"'));
    assert.ok(html.includes('id="lbl-light-exec-status"'));
    assert.ok(html.includes("仅关轻执行"));
    assert.ok(html.includes("禁止调用子智能体"));
    assert.ok(html.includes("允许调用子智能体"));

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

  const extReviewerBtns = ["auto", "codex", "claude", "orca"].map((v) => {
    const el = makeEl(`btn-ext-${v}`);
    el.dataset = { externalReviewer: v };
    return el;
  });
  const extEffortBtns = ["max", "default", "codex_63_ultra"].map((v) => {
    const el = makeEl(`btn-ext-effort-${v}`);
    el.dataset = { externalReviewEffort: v };
    return el;
  });
  let pollCb = null;
  const ctx = {
    document: {
      hidden: false,
      activeElement: null,
      documentElement: { style: { getPropertyValue: () => "" }, setAttribute() {} },
      getElementById: getEl,
      querySelectorAll: (sel) =>
        sel === "[data-external-reviewer]"
          ? extReviewerBtns
          : sel === "[data-external-review-effort]"
            ? extEffortBtns
            : []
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

  // Release lock and run concurrent settings API + Node CLI writes to distinct fields
  fs.unlinkSync(lockPath);
  process.env.AGY_CMD_SETTINGS_LOCK_WAIT_MS = "2500";
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const cliScript = path.join(repoRoot, "skills", "agy-cmd", "scripts", "setup-auto-router.mjs");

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
    runSub(process.execPath, [cliScript, "--delivery-test-gate", "on", "--plan-fallback", "off", "--state-dir", dir, "--json"])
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
  const port = await listenOnFetchSafePort(server);
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(resolve));
  });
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
  await r2.text();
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

const EXPECTED_HOST_LIVENESS_SHA256 = "4ef037f35ee4d69c364a0cea05e6f01de3ffcd3cc8232f9ffbf23225e1328d6b";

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
  assert.equal(HOST_LIVENESS_VERSION, 2);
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

test("Sidecar settings: explicit-only subagents default off and reject non-boolean changes atomically", (t) => {
  const dir = makeTmpDir("agy-cmd-explicit-subagents-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const patch = (body) => dispatchPanelApi("/api/settings", body, { stateDir: dir });
  assert.equal(readSettings(dir).requireExplicitSubagents, false);
  for (const legacy of [{}, { requireExplicitSubagents: "true" }]) {
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ version: 3, ...legacy }));
    assert.equal(readSettings(dir).requireExplicitSubagents, false);
  }
  assert.equal(patch({ requireExplicitSubagents: true }).body.settings.requireExplicitSubagents, true);
  const original = readSettings(dir);
  assert.equal(patch({ requireExplicitSubagents: "false", planTier: "paid" }).status, 400);
  assert.deepEqual(readSettings(dir), original);
  assert.equal(patch({ freeFallbackEnabled: false }).body.settings.requireExplicitSubagents, true);
  assert.equal(patch({ requireExplicitSubagents: false }).body.settings.requireExplicitSubagents, false);
  assert.equal(readSettings(dir).freeFallbackEnabled, false);
});

test("Sidecar API & UI index.html: Plan-High / Execute-Light 3-mode switch, explicit-only subagents, model selector, Boost conflict notice, and 1x self validation", async (t) => {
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
  assert.match(htmlSource, /禁止自动调用子智能体/);
  assert.match(htmlSource, /id="chk-explicit-subagents" type="checkbox" role="switch"/);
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
  const modelBtns = ["flash", "flash_lite", "same_low"].map((m) => makeEl(`btn-model-${m}`, { lightExecModel: m }));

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
  const explicit = getEl("chk-explicit-subagents");
  assert.equal(explicit.checked, false);
  explicit.checked = true;
  await explicit.trigger("change");
  assert.equal(readSettings(dir).requireExplicitSubagents, true);
  assert.equal(getEl("row-explicit-subagents-status").hidden, false);
  explicit.checked = false;
  await explicit.trigger("change");
  assert.equal(getEl("row-explicit-subagents-status").hidden, true);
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

  await modelBtns[2].trigger("click");
  assert.equal(readSettings(dir).lightExecutorModel, "same_low");
  assert.match(getEl("lbl-light-exec-status").textContent, /本模型低思考 same_low（1×）/);
  assert.deepEqual(modelBtns.map(b => b.classList.contains("active")), [false, false, true]);

  // Enable paid + boostEnabled + boostAfterPlanApproval -> Boost priority warning appears, row-free-plan-review STAYS visible
  updateSettings(dir, { planTier: "paid", boostEnabled: true, boostAfterPlanApproval: true });
  await modeBtns[1].trigger("click");
  assert.equal(getEl("light-exec-boost-warn").hidden, false);
  assert.deepEqual(modelBtns.map(b => b.classList.contains("active")), [false, false, true]);
  assert.equal(getEl("row-free-plan-review").hidden, false);
  assert.match(getEl("lbl-plan-review-status").textContent, /完工后独立盲审：已开启/);

  // The master switch suppresses automatic routing without erasing the user's choices.
  explicit.checked = true;
  await explicit.trigger("change");
  const protectedSettings = readSettings(dir);
  assert.equal(protectedSettings.requireExplicitSubagents, true);
  assert.equal(protectedSettings.freePlanReviewEnabled, true);
  assert.equal(protectedSettings.boostAfterPlanApproval, true);
  assert.equal(protectedSettings.lightExecutorMode, "plan_approved");
  assert.equal(protectedSettings.lightExecutorModel, "same_low");
  assert.equal(getEl("light-exec-boost-warn").hidden, true);
  explicit.checked = false;
  await explicit.trigger("change");
  assert.equal(readSettings(dir).requireExplicitSubagents, false);
  assert.equal(getEl("light-exec-boost-warn").hidden, false);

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

  // Match the actual scope policy and avoid promising savings before any work runs.
  assert.doesNotMatch(htmlSource, /省额度也更快|有价差的多文件任务可直接派发/);
  assert.match(htmlSource, /小任务.*主会话/);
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
  assert.equal(folds.length, 8, "Expected 8 collapsible rule-fold sections across Card 1 and Card 2");

  // None of the <details class="rule-fold"> elements may be nested inside a <label>,
  // otherwise clicking "详细规则" would toggle the associated switch.
  for (const labelMatch of html.matchAll(/<label\b[^>]*>[\s\S]*?<\/label>/g)) {
    assert.doesNotMatch(labelMatch[0], /class="rule-fold"|<details\b/, "rule-fold must sit outside <label>");
  }

  // Every toggle-item wrapper keeps its original row-* id and pairs a <label class="toggle-head" for="..."> with sibling <details class="rule-fold">
  for (const [rowId, chkId] of [
    ["row-integrity-guard", "chk-integrity-guard"],
    ["row-strict-delivery", "chk-strict-delivery"],
    ["row-delivery-gate", "chk-delivery-gate"],
    ["row-explicit-subagents", "chk-explicit-subagents"],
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
  assert.match(allFoldText, /首次盲审 1 次，未通过最多复审 2 次/);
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
  assert.equal(freeState.integrityGuardStatusZh, "防偷懒硬护栏：已开启（0 额度）");
  assert.equal(freeState.strictDeliveryStatusZh, "严格交付模式：关闭");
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

test("Sidecar UI Macaron palette: default macaron, anti-FOUC init, dual-script CSP nonce, toggle & persistence, and host color-scheme orthogonality", async (t) => {
  const dir = makeTmpDir("agy-cmd-macaron-ui-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const htmlSource = renderPanelHtml("vm-csrf-macaron");

  // 1. Markup, orthogonal attributes, preserved classic vars, macaron vars, and open-source font compliance
  assert.match(htmlSource, /<html lang="zh-CN" data-color-scheme="light" data-palette="macaron">/);
  assert.ok(htmlSource.includes('id="palette-toggle-btn"'));
  assert.ok(htmlSource.includes('id="palette-toggle-label"'));
  assert.ok(htmlSource.includes(":root[data-color-scheme=\"light\"]"));
  assert.ok(htmlSource.includes("--bg-canvas: #f6f8fa;"));
  assert.ok(htmlSource.includes("--accent: #4338ca;"));
  assert.ok(htmlSource.includes(":root[data-color-scheme=\"dark\"]"));
  assert.ok(htmlSource.includes("--bg-canvas: #0f172a;"));
  assert.ok(htmlSource.includes(":root[data-palette=\"macaron\"][data-color-scheme=\"light\"]"));
  assert.ok(htmlSource.includes(":root[data-palette=\"macaron\"][data-color-scheme=\"dark\"]"));
  assert.doesNotMatch(htmlSource, /rgba\(79,\s*70,\s*229,\s*0\.12\)/);

  const macaronRules = [...htmlSource.matchAll(/:root\[data-palette="macaron"\][^{]*\{[^}]*\}/g)].map((m) => m[0]);
  assert.ok(macaronRules.length >= 10, `Expected scoped macaron CSS rules, found ${macaronRules.length}`);
  const allMacaronCss = macaronRules.join("\n");
  assert.ok(allMacaronCss.includes("color-scheme: light;"));
  assert.ok(allMacaronCss.includes("color-scheme: dark;"));
  assert.ok(allMacaronCss.includes("'Source Han Sans CN', sans-serif"));
  assert.ok(allMacaronCss.includes("lining-nums tabular-nums"));
  const fontDecls = [...allMacaronCss.matchAll(/font-family\s*:\s*([^;]+);/gi)].map((m) => m[1].trim());
  assert.ok(fontDecls.length >= 2, "Expected explicit font-family declarations in macaron CSS");
  for (const decl of fontDecls) {
    assert.match(
      decl,
      /^(?:'Source Han Sans CN',\s*sans-serif(?:\s*!important)?|inherit)$/i,
      `Unexpected font-family in macaron CSS: ${decl}`
    );
  }

  // 2. Standalone HTTP server injects matching per-request CSP nonce into BOTH inline scripts
  const csrf = "macaron-csp-csrf";
  const server = createStandaloneServer({ stateDir: dir, csrfToken: csrf });
  const port = await listenOnFetchSafePort(server);
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${port}`;
  const resp = await fetch(`${base}/`);
  assert.equal(resp.status, 200);
  const csp = resp.headers.get("content-security-policy") || "";
  const nonceMatch = /script-src\s+'self'\s+'nonce-([A-Za-z0-9+/=_-]+)'/.exec(csp);
  assert.ok(nonceMatch, `Expected script-src nonce in CSP header, got: ${csp}`);
  const servedHtml = await resp.text();
  const nonce = nonceMatch[1];
  assert.ok(servedHtml.includes(`<script data-palette-init nonce="${nonce}">`), "Head anti-FOUC script must carry CSP nonce");
  assert.ok(servedHtml.includes(`<script nonce="${nonce}">`), "Main body script must carry CSP nonce");
  const inlineTags = [...servedHtml.matchAll(/<script(?![^>]*\bsrc=)([^>]*)>/gi)];
  assert.equal(inlineTags.length, 2, "Expected exactly 2 inline script tags");
  for (const tag of inlineTags) {
    assert.ok(tag[1].includes(`nonce="${nonce}"`), `Inline script tag missing CSP nonce: ${tag[0]}`);
  }

  // 3. Anti-FOUC head script tests (default macaron, invalid fallback, stored classic, SecurityError fallback)
  const headInitMatch = /<script\s+data-palette-init>([\s\S]*?)<\/script>/i.exec(htmlSource);
  assert.ok(headInitMatch, "Expected <script data-palette-init> block in <head>");
  const headInitScript = headInitMatch[1];

  const runHeadInit = (storageImpl) => {
    const attrs = { "data-color-scheme": "light", "data-palette": "macaron" };
    const ctx = {
      window: { localStorage: storageImpl },
      document: {
        documentElement: {
          setAttribute(k, v) { attrs[k] = String(v); },
          getAttribute(k) { return attrs[k] ?? null; }
        }
      }
    };
    vm.runInNewContext(headInitScript, ctx);
    return attrs["data-palette"];
  };
  const makeStorage = (initial = {}) => {
    const store = new Map(Object.entries(initial));
    return {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
      _store: store
    };
  };

  assert.equal(runHeadInit(makeStorage()), "macaron");
  assert.equal(runHeadInit(makeStorage({ "agy-cmd-ui-palette": "invalid-theme" })), "macaron");
  assert.equal(runHeadInit(makeStorage({ "agy-cmd-ui-palette": "sakura" })), "sakura");
  assert.equal(runHeadInit(makeStorage({ "agy-cmd-ui-palette": "classic" })), "classic");
  assert.equal(
    runHeadInit({ getItem() { throw new Error("SecurityError"); } }),
    "macaron"
  );

  // 4. Main UI script: default macaron, orthogonal host theme sync, toggle classic <-> macaron & reload persistence
  const bareScriptBlocks = [...htmlSource.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
  assert.equal(bareScriptBlocks.length, 1, "Bare <script> extractor must still match only the main body script");
  const mainScript = bareScriptBlocks[0][1];

  const bootPanelVm = async (storage, initialHostBg = "") => {
    const attrs = { "data-color-scheme": "light", "data-palette": "macaron" };
    const winListeners = new Map();
    const elements = new Map();
    const makeEl = (id) => {
      const listeners = new Map();
      return {
        id,
        hidden: id === "toast",
        disabled: false,
        checked: false,
        value: id === "inp-max" ? "3" : "",
        textContent: "",
        title: "",
        dataset: {},
        attributes: {},
        style: { getPropertyValue: () => "" },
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
        setAttribute(k, v) { this.attributes[k] = String(v); },
        getAttribute(k) { return this.attributes[k] ?? null; },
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

    let hostBg = initialHostBg;
    const ctx = {
      document: {
        hidden: false,
        activeElement: null,
        documentElement: {
          style: { getPropertyValue: (prop) => (prop === "--background" ? hostBg : "") },
          setAttribute(k, v) { attrs[k] = String(v); },
          getAttribute(k) { return attrs[k] ?? null; }
        },
        getElementById: getEl,
        querySelectorAll: () => []
      },
      window: {
        localStorage: storage,
        addEventListener(type, fn) {
          if (!winListeners.has(type)) winListeners.set(type, []);
          winListeners.get(type).push(fn);
        },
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

    // Run anti-FOUC head script first, then main body script
    vm.runInNewContext(headInitScript, ctx);
    vm.runInNewContext(mainScript, ctx);
    await new Promise((r) => setTimeout(r, 15));

    return {
      attrs,
      getEl,
      setHostBg(val) {
        hostBg = val;
        for (const fn of winListeners.get("message") || []) {
          fn({ data: { type: "theme-change" } });
        }
      },
      dispatchStorage(ev) {
        for (const fn of winListeners.get("storage") || []) {
          fn(ev);
        }
      }
    };
  };

  const sharedStorage = makeStorage();
  const vm1 = await bootPanelVm(sharedStorage);
  assert.equal(vm1.attrs["data-palette"], "macaron");
  assert.equal(vm1.attrs["data-color-scheme"], "light");
  assert.equal(vm1.getEl("palette-toggle-label").textContent, "马卡龙");
  assert.equal(vm1.getEl("palette-toggle-btn").attributes["aria-pressed"], "true");
  assert.equal(vm1.getEl("palette-toggle-btn").attributes["data-palette"], "macaron");
  assert.equal(vm1.getEl("palette-toggle-btn").classList.contains("is-macaron"), true);
  assert.equal(vm1.getEl("palette-toggle-btn").classList.contains("is-sakura"), false);
  assert.equal(vm1.getEl("palette-toggle-btn").title, "当前：马卡龙主题（点击切换至樱花粉雪）");

  // Host theme flip to dark must NOT alter data-palette
  vm1.setHostBg("#111827");
  assert.equal(vm1.attrs["data-color-scheme"], "dark");
  assert.equal(vm1.attrs["data-palette"], "macaron");

  // Click 1: #palette-toggle-btn switches macaron -> sakura, persists, preserves dark color-scheme
  await vm1.getEl("palette-toggle-btn").trigger("click");
  assert.equal(vm1.attrs["data-palette"], "sakura");
  assert.equal(vm1.attrs["data-color-scheme"], "dark");
  assert.equal(sharedStorage.getItem("agy-cmd-ui-palette"), "sakura");
  assert.equal(vm1.getEl("palette-toggle-label").textContent, "樱花粉雪");
  assert.equal(vm1.getEl("palette-toggle-btn").attributes["aria-pressed"], "true");
  assert.equal(vm1.getEl("palette-toggle-btn").attributes["data-palette"], "sakura");
  assert.equal(vm1.getEl("palette-toggle-btn").classList.contains("is-macaron"), false);
  assert.equal(vm1.getEl("palette-toggle-btn").classList.contains("is-sakura"), true);
  assert.equal(vm1.getEl("palette-toggle-btn").title, "当前：樱花粉雪主题（点击切回经典配色）");
  assert.equal(vm1.getEl("toast").textContent, "已切换至樱花粉雪主题");

  // Simulated reload with persisted sakura boots directly into sakura and stays orthogonal to host dark/light flips
  const vmSakura = await bootPanelVm(sharedStorage, "#111827");
  assert.equal(vmSakura.attrs["data-palette"], "sakura");
  assert.equal(vmSakura.attrs["data-color-scheme"], "dark");
  assert.equal(vmSakura.getEl("palette-toggle-label").textContent, "樱花粉雪");
  assert.equal(vmSakura.getEl("palette-toggle-btn").attributes["aria-pressed"], "true");
  assert.equal(vmSakura.getEl("palette-toggle-btn").attributes["data-palette"], "sakura");
  assert.equal(vmSakura.getEl("palette-toggle-btn").classList.contains("is-sakura"), true);
  assert.equal(vmSakura.getEl("palette-toggle-btn").classList.contains("is-macaron"), false);
  vmSakura.setHostBg("#ffffff");
  assert.equal(vmSakura.attrs["data-color-scheme"], "light");
  assert.equal(vmSakura.attrs["data-palette"], "sakura");
  vmSakura.setHostBg("#111827");
  assert.equal(vmSakura.attrs["data-color-scheme"], "dark");
  assert.equal(vmSakura.attrs["data-palette"], "sakura");

  // Click 2: #palette-toggle-btn switches sakura -> classic, persists, preserves dark color-scheme
  await vmSakura.getEl("palette-toggle-btn").trigger("click");
  assert.equal(vmSakura.attrs["data-palette"], "classic");
  assert.equal(vmSakura.attrs["data-color-scheme"], "dark");
  assert.equal(sharedStorage.getItem("agy-cmd-ui-palette"), "classic");
  assert.equal(vmSakura.getEl("palette-toggle-label").textContent, "经典");
  assert.equal(vmSakura.getEl("palette-toggle-btn").attributes["aria-pressed"], "false");
  assert.equal(vmSakura.getEl("palette-toggle-btn").attributes["data-palette"], "classic");
  assert.equal(vmSakura.getEl("palette-toggle-btn").classList.contains("is-macaron"), false);
  assert.equal(vmSakura.getEl("palette-toggle-btn").classList.contains("is-sakura"), false);
  assert.equal(vmSakura.getEl("palette-toggle-btn").title, "当前：经典主题（点击切回马卡龙配色）");
  assert.equal(vmSakura.getEl("toast").textContent, "已切回经典主题");

  // Simulated reload with persisted storage boots directly into classic
  const vm2 = await bootPanelVm(sharedStorage);
  assert.equal(vm2.attrs["data-palette"], "classic");
  assert.equal(vm2.getEl("palette-toggle-label").textContent, "经典");
  assert.equal(vm2.getEl("palette-toggle-btn").attributes["aria-pressed"], "false");
  assert.equal(vm2.getEl("palette-toggle-btn").attributes["data-palette"], "classic");
  assert.equal(vm2.getEl("palette-toggle-btn").classList.contains("is-macaron"), false);
  assert.equal(vm2.getEl("palette-toggle-btn").classList.contains("is-sakura"), false);

  // Click 3: classic -> restores macaron and persists
  await vm2.getEl("palette-toggle-btn").trigger("click");
  assert.equal(vm2.attrs["data-palette"], "macaron");
  assert.equal(sharedStorage.getItem("agy-cmd-ui-palette"), "macaron");
  assert.equal(vm2.getEl("palette-toggle-label").textContent, "马卡龙");
  assert.equal(vm2.getEl("palette-toggle-btn").attributes["aria-pressed"], "true");
  assert.equal(vm2.getEl("palette-toggle-btn").attributes["data-palette"], "macaron");
  assert.equal(vm2.getEl("palette-toggle-btn").classList.contains("is-macaron"), true);
  assert.equal(vm2.getEl("palette-toggle-btn").classList.contains("is-sakura"), false);
  assert.equal(vm2.getEl("palette-toggle-btn").title, "当前：马卡龙主题（点击切换至樱花粉雪）");
  assert.equal(vm2.getEl("toast").textContent, "已切换至马卡龙主题");

  // Cross-tab storage sync: accepts macaron/sakura/classic, falls back invalid/null to macaron, ignores unrelated keys
  vm2.dispatchStorage({ key: "unrelated-key", newValue: "sakura" });
  assert.equal(vm2.attrs["data-palette"], "macaron");

  vm2.dispatchStorage({ key: "agy-cmd-ui-palette", newValue: "sakura" });
  assert.equal(vm2.attrs["data-palette"], "sakura");
  assert.equal(vm2.getEl("palette-toggle-label").textContent, "樱花粉雪");
  assert.equal(vm2.getEl("palette-toggle-btn").attributes["aria-pressed"], "true");
  assert.equal(vm2.getEl("palette-toggle-btn").attributes["data-palette"], "sakura");
  assert.equal(vm2.getEl("palette-toggle-btn").classList.contains("is-sakura"), true);
  assert.equal(vm2.getEl("palette-toggle-btn").classList.contains("is-macaron"), false);

  vm2.dispatchStorage({ key: "agy-cmd-ui-palette", newValue: "classic" });
  assert.equal(vm2.attrs["data-palette"], "classic");
  assert.equal(vm2.getEl("palette-toggle-label").textContent, "经典");
  assert.equal(vm2.getEl("palette-toggle-btn").attributes["aria-pressed"], "false");
  assert.equal(vm2.getEl("palette-toggle-btn").classList.contains("is-sakura"), false);
  assert.equal(vm2.getEl("palette-toggle-btn").classList.contains("is-macaron"), false);

  vm2.dispatchStorage({ key: "agy-cmd-ui-palette", newValue: "bogus-palette" });
  assert.equal(vm2.attrs["data-palette"], "macaron");
  assert.equal(vm2.getEl("palette-toggle-label").textContent, "马卡龙");
  assert.equal(vm2.getEl("palette-toggle-btn").classList.contains("is-macaron"), true);

  vm2.dispatchStorage({ key: "agy-cmd-ui-palette", newValue: "sakura" });
  assert.equal(vm2.attrs["data-palette"], "sakura");
  vm2.dispatchStorage({ key: "agy-cmd-ui-palette", newValue: null });
  assert.equal(vm2.attrs["data-palette"], "macaron");
});

test("Sidecar UI S19 Sakura palette: light/dark tokens, pure Source Han Sans CN font, zero-green palette, and WCAG AA >= 4.5:1 contrast", () => {
  const htmlSource = renderPanelHtml("vm-csrf-sakura");

  const extractBlock = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const m = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(htmlSource);
    assert.ok(m, `Expected CSS block for ${selector}`);
    return m[1];
  };

  const parseVars = (blockBody) => {
    const vars = {};
    for (const m of blockBody.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
      vars[m[1]] = m[2].trim();
    }
    return vars;
  };

  const lightBlock = extractBlock(':root[data-palette="sakura"][data-color-scheme="light"]');
  const darkBlock = extractBlock(':root[data-palette="sakura"][data-color-scheme="dark"]');
  assert.ok(lightBlock.includes("color-scheme: light;"));
  assert.ok(darkBlock.includes("color-scheme: dark;"));

  const lightVars = parseVars(lightBlock);
  const darkVars = parseVars(darkBlock);

  const expectedLight = {
    "--bg-canvas": "#FFF5F8",
    "--bg-card": "#FFE5EC",
    "--bg-subtle": "#FFF9FB",
    "--bg-hover": "#FFD6E1",
    "--border": "#FFC2D1",
    "--border-strong": "#F4A5BA",
    "--text-primary": "#733146",
    "--text-secondary": "#7E3A50",
    "--text-muted": "#85455A",
    "--accent": "#8F2447",
    "--accent-soft": "#FFD6E1",
    "--accent-border": "#FF8FAB",
    "--ok-dot": "#E87498",
    "--ok-text": "#8C2B4B",
    "--ok-soft": "#FFEAF0",
    "--ok-border": "#FFB3C6",
    "--warn-text": "#8A3E2D",
    "--warn-soft": "#FFF0EB",
    "--warn-border": "#F2B8A6",
    "--warn-btn-bg": "#FF8FAB",
    "--danger-text": "#8E1B3A",
    "--danger-soft": "#FFE0E9",
    "--danger-border": "#E87A98",
    "--star-glyph": "#C74B77",
    "--btn-primary-bg": "#FF8FAB",
    "--btn-primary-hover": "#F57596",
    "--btn-primary-fg": "#4E182A",
    "--radius": "12px"
  };

  const expectedDark = {
    "--bg-canvas": "#1A0E14",
    "--bg-card": "#25141C",
    "--bg-subtle": "#301A24",
    "--bg-hover": "#3A202D",
    "--border": "#5C2E42",
    "--border-strong": "#7C3F59",
    "--text-primary": "#FCEAF0",
    "--text-secondary": "#E2BAC8",
    "--text-muted": "#C48EA2",
    "--accent": "#FFA6BE",
    "--accent-soft": "rgba(255, 143, 171, 0.16)",
    "--accent-border": "#FF8FAB",
    "--ok-dot": "#FF8FAB",
    "--ok-text": "#FF9BB4",
    "--ok-soft": "rgba(255, 143, 171, 0.16)",
    "--ok-border": "rgba(255, 143, 171, 0.48)",
    "--warn-text": "#F7BCA4",
    "--warn-soft": "rgba(247, 188, 164, 0.15)",
    "--warn-border": "rgba(247, 188, 164, 0.45)",
    "--warn-btn-bg": "#FF8FAB",
    "--danger-text": "#FF7F9F",
    "--danger-soft": "rgba(224, 82, 123, 0.18)",
    "--danger-border": "#E0527B",
    "--star-glyph": "#FFA6BE",
    "--btn-primary-bg": "#FF8FAB",
    "--btn-primary-hover": "#FFA6BE",
    "--btn-primary-fg": "#2B0D18",
    "--radius": "12px"
  };

  for (const [k, v] of Object.entries(expectedLight)) {
    assert.equal(lightVars[k], v, `Sakura light ${k} mismatch`);
  }
  for (const [k, v] of Object.entries(expectedDark)) {
    assert.equal(darkVars[k], v, `Sakura dark ${k} mismatch`);
  }

  // Scoped Sakura rules & strict Source Han Sans CN open-source font compliance
  const sakuraRules = [...htmlSource.matchAll(/:root\[data-palette="sakura"\][^{]*\{[^}]*\}/g)].map((m) => m[0]);
  assert.ok(sakuraRules.length >= 15, `Expected scoped sakura CSS rules, found ${sakuraRules.length}`);
  const allSakuraCss = sakuraRules.join("\n");

  assert.match(
    allSakuraCss,
    /:root\[data-palette="sakura"\],\s*:root\[data-palette="sakura"\]\s+body,\s*:root\[data-palette="sakura"\]\s+button,\s*:root\[data-palette="sakura"\]\s+input\s*\{[^}]*font-family:\s*'Source Han Sans CN',\s*sans-serif\s*!important;/
  );
  assert.ok(allSakuraCss.includes("font-variant-numeric: lining-nums tabular-nums;"));

  const sakuraFontDecls = [...allSakuraCss.matchAll(/font-family\s*:\s*([^;]+);/gi)].map((m) => m[1].trim());
  assert.ok(sakuraFontDecls.length >= 2, "Expected explicit font-family declarations in sakura CSS");
  for (const decl of sakuraFontDecls) {
    assert.match(
      decl,
      /^'Source Han Sans CN',\s*sans-serif(?:\s*!important)?$/i,
      `Unexpected font-family in sakura CSS: ${decl}`
    );
  }

  // Verify key milkshake component styles
  const lightRadioActive = extractBlock(':root[data-palette="sakura"][data-color-scheme="light"] .radio-row.active');
  const darkRadioActive = extractBlock(':root[data-palette="sakura"][data-color-scheme="dark"] .radio-row.active');
  assert.match(lightRadioActive, /background:\s*#FFD6E2;/i);
  assert.match(darkRadioActive, /background:\s*#3A1E2B;/i);
  assert.match(extractBlock(':root[data-palette="sakura"] .onboard-card'), /border-left:\s*3\.5px solid #FF8FAB;/i);
  assert.match(extractBlock(':root[data-palette="sakura"] .palette-dot'), /background:\s*#FF8FAB;/i);
  assert.match(extractBlock(':root[data-palette="sakura"] .brand-icon'), /background:\s*#FF8FAB;[\s\S]*color:\s*var\(--btn-primary-fg\);/i);
  assert.match(extractBlock(':root[data-palette="sakura"] .onboard-btn'), /background:\s*#FF8FAB;[\s\S]*color:\s*var\(--btn-primary-fg\);/i);
  assert.match(extractBlock(':root[data-palette="sakura"] input[role="switch"]:checked'), /background:\s*#FF8FAB;/i);
  assert.match(extractBlock(':root[data-palette="sakura"] input[role="switch"]:checked::before'), /background:\s*var\(--btn-primary-fg\);/i);

  const lightToastBlock = extractBlock(':root[data-palette="sakura"][data-color-scheme="light"] .toast');
  const darkToastBlock = extractBlock(':root[data-palette="sakura"][data-color-scheme="dark"] .toast');
  const extractProp = (block, prop) => {
    const m = new RegExp(`${prop}\\s*:\\s*([^;]+);`, "i").exec(block);
    assert.ok(m, `Expected ${prop} in block`);
    return m[1].trim();
  };

  // Color parser + WCAG 2.1 contrast ratio helper
  const parseColor = (raw) => {
    if (raw.startsWith("#")) {
      const h = raw.slice(1);
      return [
        parseInt(h.slice(0, 2), 16),
        parseInt(h.slice(2, 4), 16),
        parseInt(h.slice(4, 6), 16),
        1
      ];
    }
    const m = /^rgba?\(([^)]+)\)$/i.exec(raw);
    assert.ok(m, `Unparseable color: ${raw}`);
    const parts = m[1].split(",").map((s) => Number(s.trim()));
    return [parts[0], parts[1], parts[2], parts.length > 3 ? parts[3] : 1];
  };
  const compositeOver = (fg, bg) => {
    const a = fg[3];
    return [
      fg[0] * a + bg[0] * (1 - a),
      fg[1] * a + bg[1] * (1 - a),
      fg[2] * a + bg[2] * (1 - a),
      1
    ];
  };
  const relLum = ([r, g, b]) => {
    const lin = (c) => {
      const v = c / 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  };
  const contrastRatio = (fgStr, bgStr, baseStr) => {
    let bg = parseColor(bgStr);
    if (bg[3] < 1) bg = compositeOver(bg, parseColor(baseStr));
    let fg = parseColor(fgStr);
    if (fg[3] < 1) fg = compositeOver(fg, bg);
    const l1 = relLum(fg);
    const l2 = relLum(bg);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };

  // Pure pink-berry zero-green verification across all color tokens in both modes
  for (const [modeName, vars] of [["light", lightVars], ["dark", darkVars]]) {
    for (const [token, val] of Object.entries(vars)) {
      if (!val.startsWith("#") && !val.startsWith("rgb")) continue;
      const [r, g, b] = parseColor(val);
      assert.ok(!(g > r && g > b), `Sakura ${modeName} ${token} (${val}) must not be green-dominant`);
    }
  }

  // WCAG AA >= 4.5:1 checks across all Light & Dark foreground/background pairs
  const wcagPairs = [
    ["light text-primary / bg-canvas", lightVars["--text-primary"], lightVars["--bg-canvas"]],
    ["light text-primary / bg-card", lightVars["--text-primary"], lightVars["--bg-card"]],
    ["light text-primary / bg-subtle", lightVars["--text-primary"], lightVars["--bg-subtle"]],
    ["light text-primary / bg-hover", lightVars["--text-primary"], lightVars["--bg-hover"]],
    ["light text-primary / radio-row.active", lightVars["--text-primary"], "#FFD6E2"],
    ["light text-secondary / bg-card", lightVars["--text-secondary"], lightVars["--bg-card"]],
    ["light text-secondary / bg-subtle", lightVars["--text-secondary"], lightVars["--bg-subtle"]],
    ["light text-secondary / radio-row.active", lightVars["--text-secondary"], "#FFD6E2"],
    ["light text-muted / bg-canvas", lightVars["--text-muted"], lightVars["--bg-canvas"]],
    ["light text-muted / bg-card", lightVars["--text-muted"], lightVars["--bg-card"]],
    ["light text-muted / bg-subtle", lightVars["--text-muted"], lightVars["--bg-subtle"]],
    ["light accent / bg-card", lightVars["--accent"], lightVars["--bg-card"]],
    ["light accent / accent-soft", lightVars["--accent"], lightVars["--accent-soft"]],
    ["light ok-text / ok-soft", lightVars["--ok-text"], lightVars["--ok-soft"]],
    ["light ok-text / bg-card", lightVars["--ok-text"], lightVars["--bg-card"]],
    ["light warn-text / warn-soft", lightVars["--warn-text"], lightVars["--warn-soft"]],
    ["light warn-text / bg-card", lightVars["--warn-text"], lightVars["--bg-card"]],
    ["light danger-text / danger-soft", lightVars["--danger-text"], lightVars["--danger-soft"]],
    ["light btn-primary-fg / btn-primary-bg", lightVars["--btn-primary-fg"], lightVars["--btn-primary-bg"]],
    ["light btn-primary-fg / btn-primary-hover", lightVars["--btn-primary-fg"], lightVars["--btn-primary-hover"]],
    ["light toast", extractProp(lightToastBlock, "color"), extractProp(lightToastBlock, "background")],
    ["dark text-primary / bg-canvas", darkVars["--text-primary"], darkVars["--bg-canvas"]],
    ["dark text-primary / bg-card", darkVars["--text-primary"], darkVars["--bg-card"]],
    ["dark text-primary / bg-subtle", darkVars["--text-primary"], darkVars["--bg-subtle"]],
    ["dark text-primary / bg-hover", darkVars["--text-primary"], darkVars["--bg-hover"]],
    ["dark text-primary / radio-row.active", darkVars["--text-primary"], "#3A1E2B"],
    ["dark text-secondary / bg-card", darkVars["--text-secondary"], darkVars["--bg-card"]],
    ["dark text-secondary / bg-subtle", darkVars["--text-secondary"], darkVars["--bg-subtle"]],
    ["dark text-secondary / radio-row.active", darkVars["--text-secondary"], "#3A1E2B"],
    ["dark text-muted / bg-canvas", darkVars["--text-muted"], darkVars["--bg-canvas"]],
    ["dark text-muted / bg-card", darkVars["--text-muted"], darkVars["--bg-card"]],
    ["dark text-muted / bg-subtle", darkVars["--text-muted"], darkVars["--bg-subtle"]],
    ["dark accent / bg-card", darkVars["--accent"], darkVars["--bg-card"]],
    ["dark accent / accent-soft", darkVars["--accent"], darkVars["--accent-soft"], darkVars["--bg-card"]],
    ["dark ok-text / ok-soft", darkVars["--ok-text"], darkVars["--ok-soft"], darkVars["--bg-card"]],
    ["dark warn-text / warn-soft", darkVars["--warn-text"], darkVars["--warn-soft"], darkVars["--bg-card"]],
    ["dark danger-text / danger-soft", darkVars["--danger-text"], darkVars["--danger-soft"], darkVars["--bg-card"]],
    ["dark btn-primary-fg / btn-primary-bg", darkVars["--btn-primary-fg"], darkVars["--btn-primary-bg"]],
    ["dark btn-primary-fg / btn-primary-hover", darkVars["--btn-primary-fg"], darkVars["--btn-primary-hover"]],
    ["dark toast", extractProp(darkToastBlock, "color"), extractProp(darkToastBlock, "background")]
  ];

  for (const [label, fg, bg, base] of wcagPairs) {
    const ratio = contrastRatio(fg, bg, base);
    assert.ok(ratio >= 4.5, `WCAG AA failed for ${label}: ${ratio.toFixed(2)}:1 (< 4.5:1)`);
  }
});

test("PR #63 P1: index.html enforces zero commercial/OS fonts, supports --surface-bg + computed host theme, and refreshes on visibilitychange", async (t) => {
  const dir = makeTmpDir("agy-cmd-p1-panel-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const htmlSource = renderPanelHtml("vm-csrf-p1-panel");

  // 1. Strict open-source font compliance across the ENTIRE index.html
  const forbiddenFonts = [
    "Segoe UI",
    "Microsoft YaHei",
    "Microsoft YaHei UI",
    "微软雅黑",
    "PingFang SC",
    "Hiragino Sans GB",
    "STSong",
    "STZhongsong",
    "Songti SC",
    "SimSun",
    "SimHei",
    "FangSong",
    "KaiTi",
    "DengXian",
    "Bahnschrift",
    "Consolas",
    "Arial",
    "Helvetica",
    "Helvetica Neue",
    "Times New Roman",
    "Cambria",
    "Georgia",
    "DIN Alternate",
    "SF Pro",
    "SF Mono",
    "SFMono-Regular",
    "Menlo",
    "Monaco",
    "-apple-system",
    "BlinkMacSystemFont",
    "ui-monospace",
    "monospace"
  ];
  for (const fontName of forbiddenFonts) {
    const escaped = fontName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    assert.doesNotMatch(
      htmlSource,
      new RegExp(`(?<![A-Za-z0-9-])${escaped}(?![A-Za-z0-9-])`, "i"),
      `Forbidden font reference found in sidecars/panel/index.html: ${fontName}`
    );
  }

  const allFontDecls = [...htmlSource.matchAll(/font-family\s*:\s*([^;]+);/gi)].map((m) => m[1].trim());
  assert.ok(allFontDecls.length >= 6, `Expected font-family declarations in index.html, found ${allFontDecls.length}`);
  for (const decl of allFontDecls) {
    assert.match(
      decl,
      /^(?:'Source Han Sans CN',\s*sans-serif(?:\s*!important)?|inherit)$/i,
      `Disallowed font-family declaration in index.html: ${decl}`
    );
  }

  // Verify base html/body, .cmd-input, and code rules explicitly use Source Han Sans CN
  assert.match(
    htmlSource,
    /html,\s*body\s*\{[^}]*font-family:\s*'Source Han Sans CN',\s*sans-serif\s*!important;[^}]*font-synthesis-weight:\s*none;/
  );
  assert.match(
    htmlSource,
    /\.cmd-input\s*\{[^}]*font-family:\s*'Source Han Sans CN',\s*sans-serif;[^}]*font-variant-numeric:\s*lining-nums tabular-nums;/
  );
  assert.match(
    htmlSource,
    /(?:^|\n)\s*code\s*\{[^}]*font-family:\s*'Source Han Sans CN',\s*sans-serif;[^}]*font-variant-numeric:\s*lining-nums tabular-nums;/
  );

  // 2. Static checks for --surface-bg order in syncHostTheme and visibilitychange binding
  const syncFnMatch = /function\s+syncHostTheme\s*\(\)\s*\{([\s\S]*?)\n      \}/.exec(htmlSource);
  assert.ok(syncFnMatch, "Expected syncHostTheme() in index.html");
  const syncBody = syncFnMatch[1];
  const idxBg = syncBody.indexOf("--background");
  const idxSurface = syncBody.indexOf("--surface-bg");
  const idxSideBar = syncBody.indexOf("--vscode-sideBar-background");
  const idxEditor = syncBody.indexOf("--vscode-editor-background");
  assert.ok(idxBg >= 0 && idxSurface > idxBg && idxSideBar > idxSurface && idxEditor > idxSideBar);
  assert.ok(syncBody.includes("getComputedStyle"));
  assert.match(htmlSource, /document\.addEventListener\(\s*["']visibilitychange["']/);

  // 3. Runtime VM tests for syncHostTheme (--surface-bg + getComputedStyle fallback) and visibilitychange refresh
  const bareScriptBlocks = [...htmlSource.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
  const mainScript = bareScriptBlocks[0][1];

  const attrs = { "data-color-scheme": "light", "data-palette": "macaron" };
  const docListeners = new Map();
  const winListeners = new Map();
  const elements = new Map();
  const makeEl = (id) => {
    const listeners = new Map();
    return {
      id,
      hidden: id === "toast",
      disabled: false,
      checked: false,
      value: id === "inp-max" ? "3" : "",
      textContent: "",
      title: "",
      dataset: {},
      attributes: {},
      style: { getPropertyValue: () => "" },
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
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return this.attributes[k] ?? null; },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      }
    };
  };
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  };

  let inlineVars = {};
  let computedVars = { "--surface-bg": "#18181b" };
  let stateFetchCount = 0;

  const docObj = {
    hidden: false,
    activeElement: null,
    documentElement: {
      style: { getPropertyValue: (prop) => inlineVars[prop] || "" },
      setAttribute(k, v) { attrs[k] = String(v); },
      getAttribute(k) { return attrs[k] ?? null; }
    },
    getElementById: getEl,
    querySelectorAll: () => [],
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    }
  };
  const ctx = {
    document: docObj,
    window: {
      getComputedStyle: () => ({ getPropertyValue: (prop) => computedVars[prop] || "" }),
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, []);
        winListeners.get(type).push(fn);
      },
      fetch: async (urlPath, opts = {}) => {
        if (urlPath === "/api/state") stateFetchCount += 1;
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

  // Initial boot picks up host-injected computed :root --surface-bg (#18181b -> dark)
  assert.equal(attrs["data-color-scheme"], "dark");

  // Inline --surface-bg light overrides computed dark
  inlineVars = { "--surface-bg": "#f8fafc" };
  for (const fn of winListeners.get("message") || []) fn({ data: { type: "theme-change" } });
  assert.equal(attrs["data-color-scheme"], "light");

  // Inline --background takes precedence over inline --surface-bg
  inlineVars = { "--background": "#0f172a", "--surface-bg": "#ffffff" };
  for (const fn of winListeners.get("message") || []) fn({ data: { type: "theme-change" } });
  assert.equal(attrs["data-color-scheme"], "dark");

  // visibilitychange handler refreshes immediately only when visible and inpMax not focused
  const visHandlers = docListeners.get("visibilitychange") || [];
  assert.equal(visHandlers.length, 1);

  const countAfterBoot = stateFetchCount;
  docObj.hidden = true;
  for (const fn of visHandlers) fn();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(stateFetchCount, countAfterBoot, "Hidden document must not refresh on visibilitychange");

  docObj.hidden = false;
  docObj.activeElement = getEl("inp-max");
  for (const fn of visHandlers) fn();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(stateFetchCount, countAfterBoot, "Focused inp-max must not refresh on visibilitychange");

  updateSettings(dir, { autoRetryMax: 9 });
  docObj.activeElement = null;
  for (const fn of visHandlers) fn();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(stateFetchCount, countAfterBoot + 1, "Visible unfocused document must refresh immediately on visibilitychange");
  assert.equal(getEl("inp-max").value, "9");
});

test("Sidecar UI P2-5 & P1-6: navigator.language takes precedence over static <html lang='zh-CN'> on /api/version and /api/update", async (t) => {
  const dir = makeTmpDir("agy-cmd-ui-lang-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const html = renderPanelHtml("lang-csrf-token");
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  const mainScript = scripts[scripts.length - 1][1];
  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) {
      const listeners = new Map();
      elements.set(id, {
        id,
        value: "",
        textContent: "",
        hidden: false,
        disabled: false,
        dataset: {},
        style: {},
        classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
        setAttribute() {},
        getAttribute: () => "",
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
        click() {
          for (const fn of listeners.get("click") || []) fn({ preventDefault() {}, target: this });
        },
        focus() {},
        scrollIntoView() {},
        querySelector: () => null,
        querySelectorAll: () => [],
        appendChild() {},
        replaceChildren() {},
        _listeners: listeners
      });
    }
    return elements.get(id);
  };

  const apiCalls = [];
  const docObj = {
    hidden: false,
    activeElement: null,
    documentElement: {
      lang: "zh-CN",
      style: { getPropertyValue: () => "" },
      setAttribute() {},
      removeAttribute() {}
    },
    getElementById: getEl,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: (tag) => getEl(`created-${tag}-${Math.random()}`),
    addEventListener() {}
  };
  const scheduledTimers = [];
  const ctx = {
    document: docObj,
    window: {
      getComputedStyle: () => ({ getPropertyValue: () => "" }),
      addEventListener() {},
      fetch: async (urlPath, opts = {}) => {
        const body = JSON.parse(opts.body || "{}");
        apiCalls.push({ urlPath, body });
        if (urlPath === "/api/version") {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              status: "update",
              currentVersion: "2.14.6",
              latestVersion: "2.14.7",
              releaseTag: "v2.14.7",
              releaseUrl: "https://github.com/zou172866/Antigravity-agy-cmd/releases/tag/v2.14.7",
              assetName: "agy-cmd-v2.14.7.zip",
              assetUrl: "https://github.com/zou172866/Antigravity-agy-cmd/releases/download/v2.14.7/agy-cmd-v2.14.7.zip",
              assetSha256: "c".repeat(64),
              assetFormat: "zip"
            })
          };
        }
        if (urlPath === "/api/update") {
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, status: "updated", version: "2.14.7", previousVersion: "2.14.6" })
          };
        }
        const out = dispatchPanelApi(urlPath, body, { stateDir: dir });
        return { ok: out.status >= 200 && out.status < 300, status: out.status, json: async () => structuredClone(out.body) };
      }
    },
    navigator: { language: "en-US" },
    requestAnimationFrame: (fn) => fn(),
    setTimeout: (fn) => {
      scheduledTimers.push(fn);
      return scheduledTimers.length;
    },
    clearTimeout() {},
    setInterval: () => 1
  };
  ctx.window.window = ctx.window;

  vm.runInNewContext(mainScript, ctx);
  await new Promise((r) => setTimeout(r, 25));
  for (const fn of scheduledTimers.splice(0)) {
    await fn();
  }
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(
    apiCalls.some((c) => c.urlPath === "/api/version"),
    false,
    "panel open must not trigger an unsolicited auto-check timer"
  );

  getEl("version-check-btn").click();
  await new Promise((r) => setTimeout(r, 25));

  const versionCall = apiCalls.find((c) => c.urlPath === "/api/version");
  assert.ok(versionCall, "clicking check update must trigger /api/version");
  assert.equal(versionCall.body.mode, "manual");
  assert.equal(versionCall.body.fresh, true);
  assert.equal(versionCall.body.lang, "en-US", "navigator.language must override static <html lang='zh-CN'>");

  getEl("version-update-btn").click();
  await new Promise((r) => setTimeout(r, 25));

  const updateCall = apiCalls.find((c) => c.urlPath === "/api/update");
  assert.ok(updateCall, "clicking update must trigger /api/update");
  assert.equal(updateCall.body.lang, "en-US", "/api/update must forward resolved UI language");
});

test("Batch 3 (P1-7 / P3-2): host-liveness v2 isolates PPID vs port signals, dual-stack probes real loopback sockets, /api/version forwards env, and index.html uses real Source Han Sans CN weights", async (t) => {
  // 1. Signal isolation: seenPpidAlive=true must NOT arm ls_port_free when port was never observed busy
  {
    const clock = createFakeClock(0);
    const reasons = [];
    const g = createHostLivenessGuard({
      ppid: 8888,
      lsAddress: "localhost:13412",
      graceMs: 60_000,
      ppidIntervalMs: 60_000,
      probeIntervalMs: 300_000,
      confirmCount: 2,
      isPidAlive: () => true,
      probePortFree: async () => true,
      onHostGone: (r) => reasons.push(r),
      now: clock.now,
      setIntervalFn: clock.setIntervalFn,
      clearIntervalFn: clock.clearIntervalFn
    });
    g.start();
    await clock.advance(900_000);
    assert.deepEqual(reasons, [], "port-free probes must never fire without prior seenPortBusy");
    assert.equal(g.state().seenPpidAlive, true);
    assert.equal(g.state().seenPortBusy, false);
    assert.equal(g.state().dualStack, true);
    assert.equal(g.state().portFreeStreak, 0);
    g.stop();
  }

  // 2. Real loopback TCP sockets: localhost dual-stack probe detects busy on 127.0.0.1 and ::1
  {
    const srv4 = net.createServer();
    await new Promise((resolve, reject) => {
      srv4.once("error", reject);
      srv4.listen({ port: 0, host: "127.0.0.1", exclusive: true }, resolve);
    });
    const port4 = srv4.address().port;
    try {
      assert.equal(await defaultProbePortFree(`localhost:${port4}`), false, "busy IPv4 socket must report not-free");
    } finally {
      await new Promise((resolve) => srv4.close(resolve));
    }
    assert.equal(await defaultProbePortFree(`localhost:${port4}`), true, "released IPv4 socket must report free");

    // Best-effort IPv6 loopback dual-stack check (skips only if host OS disables IPv6)
    const srv6 = net.createServer();
    let v6Bound = false;
    try {
      await new Promise((resolve, reject) => {
        srv6.once("error", reject);
        srv6.listen({ port: 0, host: "::1", exclusive: true }, resolve);
      });
      v6Bound = true;
    } catch {}
    if (v6Bound) {
      const port6 = srv6.address().port;
      try {
        assert.equal(await defaultProbePortFree(`localhost:${port6}`), false, "busy IPv6 ::1 socket must keep localhost busy");
      } finally {
        await new Promise((resolve) => srv6.close(resolve));
      }
      assert.equal(await defaultProbePortFree(`localhost:${port6}`), true, "released IPv6 ::1 socket must report free");
    }
  }

  // 3. Standalone /api/version forwards injected env (AGY_CMD_DISABLE_AUTO_UPDATE_CHECK=1)
  {
    const dir = makeTmpDir("agy-cmd-ver-env-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const csrf = "batch3-csrf-token";
    const srv = createStandaloneServer({
      stateDir: dir,
      csrfToken: csrf,
      env: { ...process.env, AGY_CMD_DISABLE_AUTO_UPDATE_CHECK: "1" },
      versionChecker: async () => {
        throw new Error("checker must not be invoked when disabled via env");
      }
    });
    const port = await listenOnFetchSafePort(srv);
    t.after(() => {
      srv.closeAllConnections?.();
      return new Promise((resolve) => srv.close(resolve));
    });
    const res = await fetch(`http://127.0.0.1:${port}/api/version`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Agy-Cmd-Csrf": csrf
      },
      body: JSON.stringify({ mode: "auto" })
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.status, "idle");
    assert.equal(body.disabled, true);
  }

  // 4. Panel HTML uses only real Source Han Sans CN weights (no 600/650/800)
  {
    const html = renderPanelHtml("font-check-csrf");
    assert.equal(/font-weight\s*:\s*(600|650|800)\b/.test(html), false, "index.html must not use synthetic 600/650/800 weights");
    assert.match(html, /'Source Han Sans CN', sans-serif/);
  }
});

test("Footprint optimization: Sidecar fs.watch reload, lazy updater imports, mtime session cache, and panel poll backoff", async (t) => {
  const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

  // 1. Sidecar runtime & api-handler do not statically import version-update.mjs or update-archive.mjs
  for (const rel of ["sidecars/panel/server-runtime.mjs", "sidecars/panel/api-handler.mjs"]) {
    const src = fs.readFileSync(path.join(PLUGIN_ROOT, rel), "utf8");
    assert.equal(/^import\s+[\s\S]*?from\s+["']\.\/(?:version-update|update-archive)\.mjs["']/m.test(src), false, `${rel} must lazy-load updater modules`);
  }

  // 2. createBackendReloadWatcher uses fs.watch + debounce, respects isUpdateBusy, closes cleanly, and degrades gracefully
  {
    const watchedDirs = [];
    const closedDirs = [];
    const dirCallbacks = new Map();
    const mtimes = new Map([
      ["/p/plugin.json", 100],
      ["/p/sidecars/panel/server.mjs", 100],
      ["/p/hooks/lib/common.mjs", 100]
    ]);
    let busy = true;
    let changes = 0;
    const timeouts = [];
    const intervals = [];

    const watcher = createBackendReloadWatcher({
      files: [...mtimes.keys()],
      isUpdateBusy: () => busy,
      onChange: () => {
        changes += 1;
      },
      watchFn: (dir, _opts, cb) => {
        watchedDirs.push(dir);
        dirCallbacks.set(dir, cb);
        return {
          on() {},
          close() {
            closedDirs.push(dir);
          }
        };
      },
      statFn: (fp) => ({ mtimeMs: mtimes.get(fp) }),
      debounceMs: 300,
      fallbackIntervalMs: 60_000,
      setTimeoutFn: (fn, ms) => {
        const entry = { fn, ms, cleared: false };
        timeouts.push(entry);
        return entry;
      },
      clearTimeoutFn: (entry) => {
        if (entry) entry.cleared = true;
      },
      setIntervalFn: (fn, ms) => {
        const entry = { fn, ms, cleared: false };
        intervals.push(entry);
        return entry;
      },
      clearIntervalFn: (entry) => {
        if (entry) entry.cleared = true;
      }
    });

    watcher.start();
    assert.equal(watcher.getWatcherCount(), 3);
    assert.equal(watchedDirs.length, 3);
    assert.equal(intervals.length, 1);
    assert.equal(intervals[0].ms, 60_000, "healthy fs.watch must use 60s low-frequency fallback");

    // Busy update suppresses change trigger
    mtimes.set("/p/hooks/lib/common.mjs", 200);
    dirCallbacks.get("/p/hooks/lib")();
    dirCallbacks.get("/p/hooks/lib")(); // second event debounces first
    assert.equal(timeouts.length, 2);
    assert.equal(timeouts[0].cleared, true, "debounce must cancel superseded timer");
    timeouts[1].fn();
    assert.equal(changes, 0, "busy update must suppress reload trigger");

    // Once update finishes, next watch event triggers reload & closes all watchers
    busy = false;
    dirCallbacks.get("/p/hooks/lib")();
    timeouts[2].fn();
    assert.equal(changes, 1);
    assert.equal(closedDirs.length, 3, "all fs.watch handles must close after triggering");
    assert.equal(intervals[0].cleared, true);

    // Degraded fallback when fs.watch throws
    const degradedIntervals = [];
    const degraded = createBackendReloadWatcher({
      files: ["/p/plugin.json"],
      watchFn: () => {
        throw new Error("ENOSPC");
      },
      statFn: () => ({ mtimeMs: 100 }),
      fallbackIntervalMs: 60_000,
      degradedFallbackIntervalMs: 10_000,
      setIntervalFn: (fn, ms) => {
        degradedIntervals.push({ fn, ms, cleared: false });
        return degradedIntervals[degradedIntervals.length - 1];
      },
      clearIntervalFn: (e) => {
        if (e) e.cleared = true;
      }
    });
    degraded.start();
    assert.equal(degraded.getWatcherCount(), 0);
    assert.equal(degradedIntervals[0].ms, 10_000, "failed fs.watch must fall back to degraded interval");
    degraded.stop();
    assert.equal(degradedIntervals[0].cleared, true);
  }

  // 3. countTrackedSessions caches quiescent directory mtime and invalidates on directory changes
  {
    const dir = makeTmpDir("agy-cmd-scache-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const sessDir = path.join(dir, "sessions");
    fs.mkdirSync(sessDir, { recursive: true });
    fs.writeFileSync(path.join(sessDir, "a.state.json"), "{}");
    const past = new Date(Date.now() - 5000);
    fs.utimesSync(sessDir, past, past);
    clearPanelStatCaches();
    assert.equal(countTrackedSessions(dir), 1);
    assert.equal(countTrackedSessions(dir), 1);
    // Add second session and advance directory mtime past racy window
    fs.writeFileSync(path.join(sessDir, "b.state.json"), "{}");
    const newer = new Date(Date.now() - 2000);
    fs.utimesSync(sessDir, newer, newer);
    assert.equal(countTrackedSessions(dir), 2, "session count cache must invalidate when dir mtime advances");
  }

  // 4. Panel index.html backs off idle unchanged /api/state polls and resets immediately on interaction, visibilitychange, and pending star retry
  {
    const dir = makeTmpDir("agy-cmd-poll-backoff-");
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    for (let i = 0; i < 3; i++) recordAutoRetryStat(dir, `bo-${i}`);
    const htmlSource = renderPanelHtml("vm-backoff-csrf");
    const scriptBlocks = [...htmlSource.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)];
    const mainScript = scriptBlocks[scriptBlocks.length - 1][1];
    const elements = new Map();
    const getEl = (id) => {
      if (!elements.has(id)) {
        const listeners = new Map();
        elements.set(id, {
          id,
          value: "",
          checked: false,
          hidden: false,
          disabled: false,
          textContent: "",
          title: "",
          dataset: {},
          style: {},
          classList: { add() {}, remove() {}, toggle() {} },
          setAttribute() {},
          addEventListener(ev, fn) {
            listeners.set(ev, fn);
          },
          trigger(ev) {
            return listeners.get(ev)?.();
          }
        });
      }
      return elements.get(id);
    };

    let stateCalls = 0;
    let starPostCalls = 0;
    let failNextStarPost = false;
    let pollCb = null;
    const docListeners = new Map();
    const ctx = {
      document: {
        hidden: false,
        activeElement: null,
        documentElement: { style: { getPropertyValue: () => "" }, setAttribute() {} },
        addEventListener(ev, fn) {
          docListeners.set(ev, fn);
        },
        getElementById: getEl,
        querySelectorAll: () => []
      },
      window: {
        addEventListener() {},
        fetch: async (urlPath, opts = {}) => {
          if (urlPath === "/api/state") stateCalls += 1;
          if (urlPath === "/api/star-prompt") {
            starPostCalls += 1;
            if (failNextStarPost) {
              failNextStarPost = false;
              return { ok: false, status: 503, json: async () => ({ ok: false, error: "busy" }) };
            }
          }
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
    assert.equal(stateCalls, 1, "initial mount fetches /api/state once");

    // Fire 10 idle ticks: tick 1 observes evaluateStarPrompt's one-time triggeredAt write,
    // then adaptive skip [0, 1, 3, 4] fires on ticks 2/4/8 and skips ticks 3/5/6/7/9/10 (5 calls total, pollSkipRemaining > 0).
    for (let i = 0; i < 10; i++) {
      pollCb();
      await new Promise((r) => setTimeout(r, 8));
    }
    assert.equal(stateCalls, 5, `adaptive backoff should skip 6 of 10 idle ticks (got ${stateCalls} total calls)`);

    // 4a. While backed off (pollSkipRemaining === 2 > 0), user input resets backoff so the very next tick fetches immediately
    const beforeInput = stateCalls;
    getEl("inp-delivery-cmd").value = "npm test";
    getEl("inp-delivery-cmd").trigger("input");
    pollCb();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(stateCalls, beforeInput + 1, "user input must reset backoff so next poll tick fires immediately");

    // 4b. Re-enter backoff (unchanged poll sets pollSkipRemaining = 1), then returning via visibilitychange refreshes immediately
    pollCb();
    await new Promise((r) => setTimeout(r, 10));
    const beforeVis = stateCalls;
    docListeners.get("visibilitychange")?.();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(stateCalls, beforeVis + 1, "visibilitychange must reset backoff and refresh immediately");

    // 4c. Re-enter backoff (unchanged poll sets pollSkipRemaining = 1 > 0), then fail a star-prompt dismiss (503) so pendingStarResolution is queued;
    // the very next pollCb() must bypass backoff immediately and flush /api/star-prompt!
    pollCb();
    await new Promise((r) => setTimeout(r, 10));
    failNextStarPost = true;
    getEl("star-banner-dismiss-btn").trigger("click");
    await new Promise((r) => setTimeout(r, 12));
    assert.equal(starPostCalls, 1, "initial star dismiss attempt should hit transient 503");
    assert.equal(readSettings(dir).starPrompt.state, "pending");

    const beforeRetryTick = stateCalls;
    pollCb();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(stateCalls, beforeRetryTick + 1, "pending star retry must bypass backoff on the very next poll tick");
    assert.equal(starPostCalls, 2, "bypassed poll tick must flush pending /api/star-prompt retry");
    assert.equal(readSettings(dir).starPrompt.state, "dismissed", "retried star state must persist");
  }
});

test("listenOnSafeLoopbackPort skips WHATWG bad ephemeral ports when port === 0 and honors explicit non-zero port", async () => {
  assert.equal(WHATWG_BAD_EPHEMERAL_PORTS.has(5060), true);
  assert.equal(WHATWG_BAD_EPHEMERAL_PORTS.has(6667), true);
  assert.equal(WHATWG_BAD_EPHEMERAL_PORTS.has(10080), true);

  // 1. Ephemeral port === 0 skips blocked ports and settles on the first safe one.
  const assigned = [5060, 5061, 6679, 7282];
  let idx = 0;
  let currentPort = 0;
  let closeCalls = 0;
  const fakeAutoServer = {
    once() {},
    off() {},
    listen(p, _host, cb) {
      assert.equal(p, 0);
      currentPort = assigned[idx++];
      cb();
    },
    address() {
      return { port: currentPort };
    },
    close(cb) {
      closeCalls += 1;
      cb();
    }
  };
  const boundAuto = await listenOnSafeLoopbackPort(fakeAutoServer, 0);
  assert.equal(boundAuto, 7282);
  assert.equal(closeCalls, 3, "must close and retry each WHATWG-blocked ephemeral port");

  // 2. Explicit non-zero port (e.g. AGY_CMD_PANEL_PORT=5060) is respected without retrying
  let explicitCloseCalls = 0;
  const fakePinnedServer = {
    once() {},
    off() {},
    listen(p, _host, cb) {
      assert.equal(p, 5060);
      cb();
    },
    address() {
      return { port: 5060 };
    },
    close(cb) {
      explicitCloseCalls += 1;
      cb();
    }
  };
  const boundPinned = await listenOnSafeLoopbackPort(fakePinnedServer, 5060);
  assert.equal(boundPinned, 5060);
  assert.equal(explicitCloseCalls, 0, "explicit non-zero port must not be rejected or retried");
});

test("Audit v2.15.3 regressions: /api/resume-normal-session seals canceled-turn swarm steps, clears/renders goalActive, and rejects prototype smuggling", async (t) => {
  const dir = makeTmpDir("agy-cmd-audit-2153-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = makeEnv(dir);

  // 1. Swarm turn calls `swarm` at step 4 then terminates via USER_CANCELED before updating swarmLastActivityStep;
  //    clicking panel /api/resume-normal-session must prevent resurrection on mid-turn & next ordinary turn,
  //    while still allowing a brand-new explicit `/swarm` turn later.
  const swarmConv = "audit-canceled-swarm";
  const swarmTx = path.join(dir, "audit-canceled-swarm.jsonl");
  fs.writeFileSync(
    swarmTx,
    JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>\n/swarm 并行修改\n</USER_REQUEST>" }) + "\n",
    "utf8"
  );
  await runPreInvocation(
    { conversationId: swarmConv, transcriptPath: swarmTx, invocationNum: 0, initialNumSteps: 2, lastUserInput: "/swarm 并行修改" },
    env,
    1000
  );
  fs.appendFileSync(
    swarmTx,
    JSON.stringify({
      step_index: 4,
      type: "PLANNER_RESPONSE",
      content: "Spawning worker",
      tool_calls: [{ name: "swarm", args: { action: "add", name: "worker-a" } }]
    }) + "\n",
    "utf8"
  );
  await runStop(
    {
      conversationId: swarmConv,
      transcriptPath: swarmTx,
      terminationReason: "USER_CANCELED",
      fullyIdle: true,
      lastUserInput: "/swarm 并行修改"
    },
    env,
    1500
  );
  assert.equal(readState(dir, swarmConv).swarmActive, true);
  assert.equal(readState(dir, swarmConv).swarmLastActivityStep, 0);

  const resumedSwarm = dispatchPanelApi("/api/resume-normal-session", { conversationId: swarmConv }, { stateDir: dir });
  assert.equal(resumedSwarm.status, 200);
  assert.equal(resumedSwarm.body.activeSession?.swarmActive, false);
  assert.equal(readState(dir, swarmConv).manualResumePending, true);

  // Mid-turn continuation echoing the interrupted `/swarm` prompt must NOT resurrect swarmActive
  await runPreInvocation(
    { conversationId: swarmConv, transcriptPath: swarmTx, invocationNum: 1, initialNumSteps: 4, lastUserInput: "/swarm 并行修改" },
    env,
    1800
  );
  assert.equal(readState(dir, swarmConv).swarmActive, false);

  // Next ordinary user turn consumes manualResumePending and keeps swarmActive === false
  fs.appendFileSync(
    swarmTx,
    JSON.stringify({ step_index: 5, type: "USER_INPUT", content: "<USER_REQUEST>\n普通修复任务\n</USER_REQUEST>" }) + "\n",
    "utf8"
  );
  await runPreInvocation(
    { conversationId: swarmConv, transcriptPath: swarmTx, invocationNum: 0, initialNumSteps: 6, lastUserInput: "普通修复任务" },
    env,
    2000
  );
  const afterOrdinary = readState(dir, swarmConv);
  assert.equal(afterOrdinary.swarmActive, false);
  assert.equal(afterOrdinary.manualResumePending, false);
  assert.ok(afterOrdinary.swarmClearedAtStep >= 6);

  // Explicit new `/swarm` after another panel resume still activates cleanly
  dispatchPanelApi("/api/resume-normal-session", { conversationId: swarmConv }, { stateDir: dir });
  fs.appendFileSync(
    swarmTx,
    JSON.stringify({ step_index: 7, type: "USER_INPUT", content: "<USER_REQUEST>\n/swarm 新一轮并行任务\n</USER_REQUEST>" }) + "\n",
    "utf8"
  );
  await runPreInvocation(
    { conversationId: swarmConv, transcriptPath: swarmTx, invocationNum: 0, initialNumSteps: 8, lastUserInput: "/swarm 新一轮并行任务" },
    env,
    3000
  );
  assert.equal(readState(dir, swarmConv).swarmActive, true);
  assert.equal(readState(dir, swarmConv).manualResumePending, false);

  // 2. Active `/goal` exposes activeSession.goalActive, renders `#row-swarm-resume` with `/goal` label, and clears via button
  const goalConv = "audit-active-goal";
  const goalTx = path.join(dir, "audit-active-goal.jsonl");
  fs.writeFileSync(
    goalTx,
    JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>\n/goal 长程清理编译告警\n</USER_REQUEST>" }) + "\n",
    "utf8"
  );
  await runPreInvocation(
    { conversationId: goalConv, transcriptPath: goalTx, invocationNum: 0, initialNumSteps: 1, lastUserInput: "/goal 长程清理编译告警" },
    env,
    4000
  );
  const goalPanelState = dispatchPanelApi("/api/state", { conversationId: goalConv }, { stateDir: dir });
  assert.equal(goalPanelState.status, 200);
  assert.equal(goalPanelState.body.activeSession?.goalActive, true);
  assert.equal(goalPanelState.body.activeSession?.swarmActive, false);

  const html = renderPanelHtml("tok");
  const scriptBlocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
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
        conversationId: goalConv,
        async fetch(url, init = {}) {
          const out = dispatchPanelApi(url, init.body ? JSON.parse(init.body) : {}, { stateDir: dir, defaultConvId: goalConv });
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

  assert.equal(getEl("row-swarm-resume").hidden, false);
  assert.match(getEl("lbl-active-mode-exempt").textContent, /\/goal 长程治理豁免模式/);

  await getEl("btn-resume-normal").trigger("click");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(getEl("row-swarm-resume").hidden, true);
  assert.equal(dispatchPanelApi("/api/state", { conversationId: goalConv }, { stateDir: dir }).body.activeSession?.goalActive, false);

  fs.appendFileSync(
    goalTx,
    JSON.stringify({ step_index: 2, type: "USER_INPUT", content: "<USER_REQUEST>\n普通问答\n</USER_REQUEST>" }) + "\n",
    "utf8"
  );
  await runPreInvocation(
    { conversationId: goalConv, transcriptPath: goalTx, invocationNum: 0, initialNumSteps: 3, lastUserInput: "普通问答" },
    env,
    5000
  );
  assert.equal(readState(dir, goalConv).goalActive, false);

  // 3. Prototype-smuggled objects are rejected by dispatchPanelApi and updateSettings
  recordAutoRetryStat(dir, "proto-conv");
  assert.equal(readSettings(dir).stats.totalAutoRetries, 1);

  const smuggledBody = Object.create({ planTier: "paid", boostEnabled: true, resetStats: true, conversationId: "evil" });
  const apiRes = dispatchPanelApi("/api/settings", smuggledBody, { stateDir: dir });
  assert.equal(apiRes.status, 400);
  assert.match(apiRes.body.error || "", /JSON object/);
  assert.equal(readSettings(dir).planTier, "free");
  assert.equal(readSettings(dir).stats.totalAutoRetries, 1);

  assert.throws(
    () => updateSettings(dir, Object.create({ planTier: "paid", resetStats: true })),
    (err) => err?.statusCode === 400
  );
  assert.equal(readSettings(dir).planTier, "free");
  assert.equal(readSettings(dir).stats.totalAutoRetries, 1);
});

test("Issue #3: /_sidecar/* overrides sidecar_sdk execFileSync with async windowsHide:true execFile, LRU cache, in-flight dedup & flag-injection defense", async () => {
  class MockSidecarResponse {
    constructor(body, { contentType = "text/plain", status = 200, headers } = {}) {
      this.body = body;
      this.contentType = contentType;
      this.status = status;
      this.headers = headers;
    }
  }

  let nowMs = 10_000;
  const execCalls = [];
  let releaseSlowCall = null;
  let shouldFailNext = false;

  const baseEnv = Object.freeze({
    PATH: process.env.PATH || "",
    ANTIGRAVITY_AGENTAPI_EXE: "C:\\Program Files\\Antigravity\\resources\\bin\\language_server.exe"
  });

  const fakeExecFile = (file, args, opts, cb) => {
    execCalls.push({ file, args: [...args], opts: { ...opts } });
    if (shouldFailNext) {
      shouldFailNext = false;
      queueMicrotask(() => cb(new Error("agentapi temporary failure"), ""));
      return;
    }
    if (args[1] === "get-conversation-metadata" && args[2] === "conv-slow") {
      releaseSlowCall = () => {
        cb(
          null,
          JSON.stringify({
            response: {
              conversationMetadata: {
                conversationId: "conv-slow",
                metadata: { projectId: "proj-slow" }
              }
            }
          })
        );
      };
      return;
    }
    queueMicrotask(() => {
      cb(
        null,
        JSON.stringify({
          ok: true,
          subcommand: args[1],
          args: args.slice(1),
          projectId: opts?.env?.ANTIGRAVITY_PROJECT_ID || "",
          response: {
            conversationMetadata: {
              conversationId: args[args.length - 1],
              metadata: { projectId: `proj-${args[args.length - 1]}` }
            }
          }
        })
      );
    });
  };

  // 1. Direct runSidecarAgentApi fallback when ANTIGRAVITY_AGENTAPI_EXE is unset
  const fallbackCalls = [];
  const rawOut = await runSidecarAgentApi(["get-conversation-metadata", "conv-plain"], {
    env: { PATH: "/usr/bin" },
    execFileFn: (file, args, opts, cb) => {
      fallbackCalls.push({ file, args, opts });
      cb(null, "non-json-stdout\n");
    }
  });
  assert.deepEqual(rawOut, { raw: "non-json-stdout" });
  assert.equal(fallbackCalls.length, 1);
  assert.equal(fallbackCalls[0].file, "agentapi");
  assert.deepEqual(fallbackCalls[0].args, ["get-conversation-metadata", "conv-plain"]);
  assert.equal(fallbackCalls[0].opts.windowsHide, true);

  // 2. Override handlers on a mock SidecarApp whose built-in run() registers throwing sync handlers
  const registered = new Map();
  const mockApp = {
    api(route, fn, method = "POST") {
      registered.set(`${method.toUpperCase()}:${route}`, fn);
    },
    async run() {
      this.api(SIDECAR_METADATA_ROUTE, () => {
        throw new Error("built-in execFileSync metadata must be overridden");
      });
      this.api(SIDECAR_SEND_MESSAGE_ROUTE, () => {
        throw new Error("built-in execFileSync send-message must be overridden");
      });
      this.api(SIDECAR_NEW_CONVERSATION_ROUTE, () => {
        throw new Error("built-in execFileSync new-conversation must be overridden");
      });
      await new Promise((r) => setTimeout(r, 5));
    }
  };

  const runPromise = mockApp.run();
  const installed = installSafeSidecarAgentRoutes(mockApp, {
    execFileFn: fakeExecFile,
    env: baseEnv,
    SidecarResponse: MockSidecarResponse,
    nowFn: () => nowMs,
    ttlMs: 5_000,
    maxEntries: 2
  });
  await runPromise;
  installed.reinstall();

  const metaRoute = registered.get(`POST:${SIDECAR_METADATA_ROUTE}`);
  const sendRoute = registered.get(`POST:${SIDECAR_SEND_MESSAGE_ROUTE}`);
  const newConvRoute = registered.get(`POST:${SIDECAR_NEW_CONVERSATION_ROUTE}`);
  assert.equal(typeof metaRoute, "function");
  assert.equal(typeof sendRoute, "function");
  assert.equal(typeof newConvRoute, "function");

  // 3. Reject unsafe IDs, flag injection, invalid models, and __proto__ smuggling with HTTP 400 & 0 subprocess spawns
  const protoSmuggled = Object.assign({}, JSON.parse('{"__proto__":{"conversationId":"conv-1","message":"hi"}}'));
  for (const badMeta of [
    ["not-an-object"],
    protoSmuggled,
    {},
    { conversationId: "" },
    { conversationId: "../escape" },
    { conversationId: "--help" },
    { conversationId: "-v" },
    { conversationId: "__unbound__" }
  ]) {
    const res = await metaRoute(badMeta);
    assert.ok(res instanceof MockSidecarResponse);
    assert.equal(res.status, 400);
  }
  for (const badSend of [
    protoSmuggled,
    { conversationId: "--help", message: "hello" },
    { conversationId: "conv-1", message: "   " },
    { conversationId: "conv-1", message: "bad\0msg" },
    { conversationId: "conv-1", message: "hello", title: 123 },
    { conversationId: "conv-1", message: "hello", projectId: "bad\nproj" }
  ]) {
    const res = await sendRoute(badSend);
    assert.equal(res.status, 400);
  }
  for (const badNew of [
    protoSmuggled,
    { message: "" },
    { message: "hello", model: "--as-user" },
    { message: "hello", model: "bad model space" },
    { message: "hello", title: ["bad"] }
  ]) {
    const res = await newConvRoute(badNew);
    assert.equal(res.status, 400);
  }
  assert.equal(execCalls.length, 0, "Invalid requests must never spawn ANTIGRAVITY_AGENTAPI_EXE");

  // 4. Metadata hit passes windowsHide:true, caches within TTL, coalesces concurrent in-flight requests, and evicts LRU
  const m1 = await metaRoute({ conversationId: "conv-a" });
  assert.equal(m1.response.conversationMetadata.metadata.projectId, "proj-conv-a");
  assert.equal(execCalls.length, 1);
  assert.equal(execCalls[0].file, baseEnv.ANTIGRAVITY_AGENTAPI_EXE);
  assert.deepEqual(execCalls[0].args, ["agentapi", "get-conversation-metadata", "conv-a"]);
  assert.equal(execCalls[0].opts.windowsHide, true);

  const m1Cached = await metaRoute({ conversationId: "conv-a" });
  assert.equal(m1Cached.response.conversationMetadata.metadata.projectId, "proj-conv-a");
  assert.equal(execCalls.length, 1, "Second request within TTL must hit cache without spawning language_server.exe");

  // Concurrent in-flight deduplication
  const pSlow1 = metaRoute({ conversationId: "conv-slow" });
  const pSlow2 = metaRoute({ conversationId: "conv-slow" });
  assert.equal(execCalls.length, 2, "Concurrent requests for same conversationId must coalesce");
  releaseSlowCall();
  const [slow1, slow2] = await Promise.all([pSlow1, pSlow2]);
  assert.equal(slow1.response.conversationMetadata.metadata.projectId, "proj-slow");
  assert.equal(slow2.response.conversationMetadata.metadata.projectId, "proj-slow");

  // Promote conv-a to MRU, then insert conv-c (maxEntries=2 -> evicts conv-slow, keeps conv-a)
  await metaRoute({ conversationId: "conv-a" });
  assert.equal(execCalls.length, 2);
  await metaRoute({ conversationId: "conv-c" });
  assert.equal(execCalls.length, 3);
  assert.equal(installed.getMetadataCacheSize(), 2);
  await metaRoute({ conversationId: "conv-a" });
  assert.equal(execCalls.length, 3, "MRU conv-a must remain cached");

  // Transient error returns 500 without poisoning cache
  shouldFailNext = true;
  const failRes = await metaRoute({ conversationId: "conv-err" });
  assert.ok(failRes instanceof MockSidecarResponse);
  assert.equal(failRes.status, 500);
  assert.match(JSON.parse(failRes.body).error, /temporary failure/);
  const retryOk = await metaRoute({ conversationId: "conv-err" });
  assert.equal(retryOk.response.conversationMetadata.metadata.projectId, "proj-conv-err");

  // TTL expiry triggers fresh lookup
  nowMs += 6_000;
  const countBeforeExpiry = execCalls.length;
  await metaRoute({ conversationId: "conv-err" });
  assert.equal(execCalls.length, countBeforeExpiry + 1);

  // 5. send-message & new-conversation pass windowsHide:true, propagate projectId, and neutralize leading-dash prompts/titles
  const sent = await sendRoute({
    conversationId: "conv-target",
    message: "- leading dash message",
    title: "--as-user",
    projectId: "-1870732469773246571"
  });
  assert.equal(sent.ok, true);
  const lastSendCall = execCalls.at(-1);
  assert.equal(lastSendCall.opts.windowsHide, true);
  assert.equal(lastSendCall.opts.env.ANTIGRAVITY_PROJECT_ID, "-1870732469773246571");
  assert.deepEqual(lastSendCall.args, [
    "agentapi",
    "send-message",
    "--title=--as-user",
    "conv-target",
    "- leading dash message"
  ]);

  const created = await newConvRoute({
    message: "--help me summarize PRs",
    model: "gemini-3.8-flash-high",
    title: "- weekly report",
    projectId: "proj-new-1"
  });
  assert.equal(created.ok, true);
  const lastNewCall = execCalls.at(-1);
  assert.equal(lastNewCall.opts.windowsHide, true);
  assert.equal(lastNewCall.opts.env.ANTIGRAVITY_PROJECT_ID, "proj-new-1");
  assert.deepEqual(lastNewCall.args, [
    "agentapi",
    "new-conversation",
    "--model=gemini-3.8-flash-high",
    "--title=- weekly report",
    "--",
    "--help me summarize PRs"
  ]);
  assert.equal(Object.hasOwn(baseEnv, "ANTIGRAVITY_PROJECT_ID"), false);
});

test("Issue #3 e2e: server.mjs SidecarApp boot overrides built-in /_sidecar/* routes over live loopback HTTP", async () => {
  const httpMod = await import("node:http");
  const tmpDir = makeTmpDir("agy-cmd-issue3-e2e-");
  const cfgDir = path.join(tmpDir, "cfg");
  const stateDir = path.join(tmpDir, "state");
  const sdkDir = path.join(cfgDir, "node_modules", "sidecar_sdk");
  const callsLogPath = path.join(tmpDir, "agentapi-calls.jsonl");
  fs.mkdirSync(sdkDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  // Ensure extensionless `agentapi` script in tmpDir executes as CommonJS when invoked by process.execPath
  fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ type: "commonjs" }) + "\n", "utf8");
  fs.writeFileSync(
    path.join(tmpDir, "agentapi"),
    [
      'const fs = require("node:fs");',
      "const args = process.argv.slice(2);",
      "fs.appendFileSync(process.env.FAKE_AGENTAPI_LOG, JSON.stringify({ args, projectId: process.env.ANTIGRAVITY_PROJECT_ID || '' }) + '\\n', 'utf8');",
      "const sub = args[0];",
      "const last = args[args.length - 1] || '';",
      "process.stdout.write(JSON.stringify({",
      "  ok: true,",
      "  sub,",
      "  args,",
      "  response: { conversationMetadata: { conversationId: last, metadata: { projectId: 'e2e-proj-' + last } } }",
      "}));"
    ].join("\n") + "\n",
    "utf8"
  );

  // Minimal faithful replica of Antigravity's sidecar_sdk/index.mjs whose built-in /_sidecar/* routes throw if not overridden
  fs.writeFileSync(
    path.join(sdkDir, "index.mjs"),
    [
      'import { createServer } from "node:http";',
      "export class Response {",
      "  constructor(body, { contentType = 'text/plain', status = 200, headers } = {}) {",
      "    this.body = body; this.contentType = contentType; this.status = status; this.headers = headers;",
      "  }",
      "}",
      "export class SidecarApp {",
      "  #token = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;",
      "  #port = parseInt(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT, 10);",
      "  #server = null;",
      "  #pages = new Map();",
      "  #apis = new Map();",
      "  get config() { return { conversationId: process.env.ANTIGRAVITY_CONVERSATION_ID || '' }; }",
      "  page(p, fn) { this.#pages.set(p, fn); }",
      "  api(p, fn, m = 'POST') {",
      "    if (!this.#apis.has(p)) this.#apis.set(p, new Map());",
      "    this.#apis.get(p).set(m.toUpperCase(), fn);",
      "  }",
      "  run() {",
      "    const boom = () => { throw new Error('UNPATCHED_EXECFILESYNC_CALLED'); };",
      "    this.api('/_sidecar/send-message', boom);",
      "    this.api('/_sidecar/new-conversation', boom);",
      "    this.api('/_sidecar/get-conversation-metadata', boom);",
      "    const server = createServer((req, res) => {",
      "      const url = new URL(req.url, 'http://127.0.0.1');",
      "      if (req.method !== 'GET' && req.headers['x-sidecar-token'] !== this.#token) {",
      "        res.writeHead(401, { 'Content-Type': 'application/json' });",
      "        res.end(JSON.stringify({ error: 'unauthorized' }));",
      "        return;",
      "      }",
      "      const methodMap = this.#apis.get(url.pathname);",
      "      const handler = methodMap && methodMap.get(req.method);",
      "      if (!handler) { res.writeHead(404); res.end('Not found'); return; }",
      "      let body = '';",
      "      req.on('data', (c) => { body += c; });",
      "      req.on('end', async () => {",
      "        try {",
      "          const data = {};",
      "          if (body) Object.assign(data, JSON.parse(body));",
      "          const out = await handler(data);",
      "          if (out instanceof Response || (out && typeof out === 'object' && out.contentType && out.body !== undefined)) {",
      "            res.writeHead(out.status || 200, { 'Content-Type': out.contentType, ...out.headers });",
      "            res.end(out.body);",
      "            return;",
      "          }",
      "          res.writeHead(200, { 'Content-Type': 'application/json' });",
      "          res.end(JSON.stringify(out));",
      "        } catch (err) {",
      "          res.writeHead(500, { 'Content-Type': 'application/json' });",
      "          res.end(JSON.stringify({ error: err.message }));",
      "        }",
      "      });",
      "    });",
      "    return new Promise((resolve) => {",
      "      this.#server = server.listen(this.#port, '127.0.0.1', () => {",
      "        console.log('[sidecar] listening on 127.0.0.1:' + server.address().port);",
      "        resolve(server);",
      "      });",
      "    });",
      "  }",
      "  close() { return new Promise((r) => this.#server ? this.#server.close(() => r()) : r()); }",
      "}"
    ].join("\n") + "\n",
    "utf8"
  );

  const serverEntry = fileURLToPath(new URL("../sidecars/panel/server.mjs", import.meta.url));
  const uiToken = "issue3-sidecar-token";
  const child = spawn(process.execPath, [serverEntry], {
    cwd: tmpDir,
    env: makeEnv(stateDir, {
      ANTIGRAVITY_CONFIG_DIR: cfgDir,
      ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:65530",
      ANTIGRAVITY_CSRF_TOKEN: "fake-ls-csrf",
      ANTIGRAVITY_SIDECAR_WEB_PORT: "0",
      ANTIGRAVITY_SIDECAR_UI_TOKEN: uiToken,
      ANTIGRAVITY_CONVERSATION_ID: "conv-boot-1",
      ANTIGRAVITY_AGENTAPI_EXE: process.execPath,
      AGY_CMD_DISABLE_LIVENESS_GUARD: "1",
      AGY_CMD_NO_UPDATE_CHECK: "1",
      FAKE_AGENTAPI_LOG: callsLogPath
    }),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });

  const postSidecarJson = (port, pathname, payload) =>
    new Promise((resolve, reject) => {
      const raw = JSON.stringify(payload);
      const req = httpMod.request(
        {
          hostname: "127.0.0.1",
          port,
          path: pathname,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(raw),
            "X-Sidecar-Token": uiToken
          }
        },
        (res) => {
          let buf = "";
          res.setEncoding("utf8");
          res.on("data", (d) => {
            buf += d;
          });
          res.on("end", () => {
            resolve({ status: res.statusCode, json: JSON.parse(buf) });
          });
        }
      );
      req.on("error", reject);
      req.end(raw);
    });

  try {
    const boundPort = await new Promise((resolve, reject) => {
      let stdoutBuf = "";
      let stderrBuf = "";
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for sidecar listen; stdout=${stdoutBuf} stderr=${stderrBuf}`));
      }, 8000);
      child.stdout.on("data", (chunk) => {
        stdoutBuf += chunk.toString("utf8");
        const m = /\[sidecar\] listening on 127\.0\.0\.1:(\d+)/.exec(stdoutBuf);
        if (m) {
          clearTimeout(timer);
          resolve(Number(m[1]));
        }
      });
      child.stderr.on("data", (chunk) => {
        stderrBuf += chunk.toString("utf8");
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Sidecar exited early (${code}): ${stderrBuf}`));
      });
    });

    const meta1 = await postSidecarJson(boundPort, SIDECAR_METADATA_ROUTE, { conversationId: "conv-boot-1" });
    assert.equal(meta1.status, 200);
    assert.equal(meta1.json.response.conversationMetadata.metadata.projectId, "e2e-proj-conv-boot-1");

    const meta2 = await postSidecarJson(boundPort, SIDECAR_METADATA_ROUTE, { conversationId: "conv-boot-1" });
    assert.equal(meta2.status, 200);
    assert.equal(meta2.json.response.conversationMetadata.metadata.projectId, "e2e-proj-conv-boot-1");

    const badMeta = await postSidecarJson(boundPort, SIDECAR_METADATA_ROUTE, { conversationId: "--help" });
    assert.equal(badMeta.status, 400);
    assert.equal(badMeta.json.error, "invalid_conversation_id");

    const sendRes = await postSidecarJson(boundPort, SIDECAR_SEND_MESSAGE_ROUTE, {
      conversationId: "conv-boot-1",
      message: "ping from sidecar",
      projectId: "e2e-proj-conv-boot-1"
    });
    assert.equal(sendRes.status, 200);
    assert.equal(sendRes.json.ok, true);

    const newRes = await postSidecarJson(boundPort, SIDECAR_NEW_CONVERSATION_ROUTE, {
      message: "- start with dash",
      projectId: "e2e-proj-conv-boot-1"
    });
    assert.equal(newRes.status, 200);
    assert.equal(newRes.json.ok, true);

    const recorded = fs
      .readFileSync(callsLogPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    // meta2 hit cache, badMeta was rejected at validation -> exactly 3 real subprocess executions
    assert.equal(recorded.length, 3);
    assert.deepEqual(recorded[0], { args: ["get-conversation-metadata", "conv-boot-1"], projectId: "" });
    assert.deepEqual(recorded[1], {
      args: ["send-message", "conv-boot-1", "ping from sidecar"],
      projectId: "e2e-proj-conv-boot-1"
    });
    assert.deepEqual(recorded[2], {
      args: ["new-conversation", "--model=flash", "--", "- start with dash"],
      projectId: "e2e-proj-conv-boot-1"
    });
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
        resolve();
      }, 3000);
      child.once("exit", () => {
        clearTimeout(killTimer);
        resolve();
      });
    });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Anti-Shortcut settings & UI: legacy defaults, strictDeliveryMode toggles without mutating deliveryTestGateEnabled, and new Stop exitReasonZh labels", (t) => {
  const dir = makeTmpDir("agy-cmd-anti-shortcut-panel-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. Legacy settings.json lacking integrityGuardEnabled & strictDeliveryMode defaults cleanly to true / false
  fs.writeFileSync(
    path.join(dir, "settings.json"),
    JSON.stringify({ version: 3, planTier: "free", deliveryTestGateEnabled: false }, null, 2) + "\n",
    "utf8"
  );
  const s0 = dispatchPanelApi("/api/state", {}, { stateDir: dir }).body;
  assert.equal(s0.settings.integrityGuardEnabled, true);
  assert.equal(s0.settings.strictDeliveryMode, false);
  assert.equal(s0.deliveryGateStatusZh, "交付前测试：关闭");
  assert.equal(s0.integrityGuardStatusZh, "防偷懒硬护栏：已开启（0 额度）");
  assert.equal(s0.strictDeliveryStatusZh, "严格交付模式：关闭");

  // 2. Enabling strictDeliveryMode enables effective gate WITHOUT flipping stored deliveryTestGateEnabled; turning it off restores original false
  const sOn = dispatchPanelApi("/api/settings", { strictDeliveryMode: true }, { stateDir: dir }).body;
  assert.equal(sOn.settings.strictDeliveryMode, true);
  assert.equal(sOn.settings.deliveryTestGateEnabled, false);
  assert.equal(sOn.deliveryGateStatusZh, "交付前测试：由严格交付模式启用 · 自动探测项目测试");
  assert.match(sOn.strictDeliveryStatusZh, /首次盲审 1 次，未通过最多复审 2 次/);

  const sOff = dispatchPanelApi("/api/settings", { strictDeliveryMode: false }, { stateDir: dir }).body;
  assert.equal(sOff.settings.strictDeliveryMode, false);
  assert.equal(sOff.settings.deliveryTestGateEnabled, false);
  assert.equal(sOff.deliveryGateStatusZh, "交付前测试：关闭");

  // And if deliveryTestGateEnabled was independently true, toggling strictDeliveryMode on then off preserves true
  dispatchPanelApi("/api/settings", { deliveryTestGateEnabled: true }, { stateDir: dir });
  dispatchPanelApi("/api/settings", { strictDeliveryMode: true }, { stateDir: dir });
  const sPreserve = dispatchPanelApi("/api/settings", { strictDeliveryMode: false }, { stateDir: dir }).body;
  assert.equal(sPreserve.settings.deliveryTestGateEnabled, true);
  assert.equal(sPreserve.deliveryGateStatusZh, "交付前测试：已开启 · 自动探测项目测试");

  // 3. New Stop exitReason codes translate cleanly in activeSession.lastStopOutcome
  const convId = "conv-exit-zh";
  const sessionsDir = path.join(dir, "sessions");
  fs.mkdirSync(sessionsDir, { recursive: true });
  for (const [reason, expectedZh] of [
    ["review_verdict_rejected", "盲审未通过续跑修复"],
    ["review_stale_after_edit", "审后改码触发复核"],
    ["strict_review_missing", "严格模式盲审补验提醒"],
    ["review_service_unavailable", "盲审服务不可用（未核实放行）"],
    ["review_reply_unmatched", "盲审未收到匹配回执（未核实放行）"],
    ["review_retry_exhausted", "盲审复审耗尽（未核实放行）"],
    ["stub_placeholder_detected", "未实现空壳占位拦截"],
    ["zero_edit_false_completion", "零改动宣称完成核验"]
  ]) {
    fs.writeFileSync(
      path.join(sessionsDir, `${convId}.state.json`),
      JSON.stringify({
        userTurnCount: 1,
        lastStopOutcome: { decision: "allow", verificationStatus: "insufficient_evidence", exitReason: reason, ts: 1000 }
      }),
      "utf8"
    );
    const snap = dispatchPanelApi("/api/state", { conversationId: convId }, { stateDir: dir }).body;
    assert.equal(snap.activeSession?.lastStopOutcome?.exitReasonZh, expectedZh);
  }

  // 4. Panel HTML renders both new switches and status lines
  const html = renderPanelHtml("csrf-anti-shortcut");
  for (const id of [
    "chk-integrity-guard",
    "chk-strict-delivery",
    "lbl-integrity-guard-status",
    "lbl-strict-delivery-status"
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html missing #${id}`);
  }

  // 5. High-cost review / plan-boost switches include model-tier & token-cost guidance
  for (const rowId of ["row-strict-delivery", "row-pre-plan-review", "row-plan-boost"]) {
    const startIdx = html.indexOf(`id="${rowId}"`);
    assert.ok(startIdx >= 0, `index.html missing #${rowId}`);
    const endIdx = html.indexOf("</details>", startIdx);
    assert.ok(endIdx > startIdx, `index.html missing </details> for #${rowId}`);
    const block = html.slice(startIdx, endIdx);
    assert.match(block, /适合中低档模型或高危改动；顶配旗舰模型高思考模式下会额外消耗约 20%–55% 额度，按需开启/, `missing tier/cost guidance in #${rowId}`);
  }
});

test("Audit P2-5g: standalone shutdownCleanly does not stall on dead recovery or interrupted update markers", async (t) => {
  const dir = makeTmpDir("agy-cmd-p25g-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pluginRoot = path.join(dir, "plugin");
  const stateDir = path.join(dir, "state");
  fs.mkdirSync(pluginRoot, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  const markerPath = path.join(pluginRoot, UPDATE_MARKER_NAME);

  for (const phase of ["recovery", "interrupted"]) {
    const marker =
      phase === "recovery"
        ? { schemaVersion: 2, pid: 99999991, startedAt: Date.now() - 5000, phase: "recovery" }
        : { schemaVersion: 2, pid: 99999991, startedAt: Date.now() - 5000, phase: "replacing" };
    fs.writeFileSync(markerPath, JSON.stringify(marker) + "\n", "utf8");

    let exitedWith = null;
    const rt = createStandaloneRuntime({
      stateDir,
      pluginRoot,
      env: { ...process.env, AGY_CMD_DISABLE_AUTO_UPDATE_CHECK: "1" },
      exit: (code) => {
        exitedWith = code;
      },
      log: () => {}
    });
    const t0 = Date.now();
    await rt.shutdownCleanly(0);
    const elapsed = Date.now() - t0;
    assert.equal(exitedWith, 0, `shutdown must complete cleanly for phase=${phase}`);
    assert.ok(elapsed < 2000, `shutdown must not stall on dead ${phase} marker (took ${elapsed}ms)`);
  }
});

test("Sidecar API & UI index.html: engineering discipline switches default off, 400 validation, real HTML placement & ARIA, VM toggle & poll sync", async (t) => {
  const dir = makeTmpDir("agy-cmd-discipline-ui-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. Normalization & 400 validation
  for (const legacy of [
    { version: 1 },
    {
      version: 2,
      reproBeforeFixEnabled: "true",
      antiBloatGuardEnabled: 1,
      plainExplainReminderEnabled: "yes",
      confirmRequirementsEnabled: "yes",
      externalReviewEnabled: 1,
      externalReviewer: "unknown",
      externalReviewEffort: "ultra"
    },
    {
      version: 3,
      reproBeforeFixEnabled: null,
      antiBloatGuardEnabled: "on",
      plainExplainReminderEnabled: 1,
      confirmRequirementsEnabled: null,
      externalReviewEnabled: "true",
      externalReviewer: 123,
      externalReviewEffort: 99
    }
  ]) {
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify(legacy) + "\n");
    const s = readSettings(dir);
    assert.equal(s.reproBeforeFixEnabled, false);
    assert.equal(s.antiBloatGuardEnabled, false);
    assert.equal(s.plainExplainReminderEnabled, false);
    assert.equal(s.confirmRequirementsEnabled, false);
    assert.equal(s.externalReviewEnabled, false);
    assert.equal(s.externalReviewer, "auto");
    assert.equal(s.externalReviewEffort, "max");
  }
  assert.equal(dispatchPanelApi("/api/settings", { reproBeforeFixEnabled: "yes" }, { stateDir: dir }).status, 400);
  assert.equal(dispatchPanelApi("/api/settings", { antiBloatGuardEnabled: 1 }, { stateDir: dir }).status, 400);
  assert.equal(dispatchPanelApi("/api/settings", { plainExplainReminderEnabled: "on" }, { stateDir: dir }).status, 400);
  assert.equal(dispatchPanelApi("/api/settings", { confirmRequirementsEnabled: "on" }, { stateDir: dir }).status, 400);
  assert.equal(dispatchPanelApi("/api/settings", { externalReviewEnabled: 1 }, { stateDir: dir }).status, 400);
  assert.equal(dispatchPanelApi("/api/settings", { externalReviewer: "gemini" }, { stateDir: dir }).status, 400);
  assert.equal(dispatchPanelApi("/api/settings", { externalReviewer: 123 }, { stateDir: dir }).status, 400);
  assert.equal(dispatchPanelApi("/api/settings", { externalReviewEffort: "ultra" }, { stateDir: dir }).status, 400);
  assert.equal(dispatchPanelApi("/api/settings", { externalReviewEffort: 1 }, { stateDir: dir }).status, 400);
  assert.equal(readSettings(dir).reproBeforeFixEnabled, false);
  assert.equal(readSettings(dir).antiBloatGuardEnabled, false);
  assert.equal(readSettings(dir).plainExplainReminderEnabled, false);
  assert.equal(readSettings(dir).confirmRequirementsEnabled, false);
  assert.equal(readSettings(dir).externalReviewEnabled, false);
  assert.equal(readSettings(dir).externalReviewer, "auto");
  assert.equal(readSettings(dir).externalReviewEffort, "max");

  // 2. Real HTML placement (outside #delivery-gate-box, inside Card 1), unique IDs, ARIA, honest copy
  const htmlSource = renderPanelHtml("vm-csrf-discipline");
  const gateBoxStart = htmlSource.indexOf('id="delivery-gate-box"');
  const offWarnIdx = htmlSource.indexOf('id="delivery-off-warn"', gateBoxStart);
  const gateBoxCloseEnd = htmlSource.indexOf("</div>", htmlSource.indexOf("</div>", offWarnIdx) + 6);
  const card1HintFootIdx = htmlSource.indexOf('<div class="hint-foot">', gateBoxCloseEnd);
  for (const [rowId, chkId, lblId, helpId] of [
    ["row-repro-before-fix", "chk-repro-before-fix", "repro-before-fix-label", "repro-before-fix-help"],
    ["row-anti-bloat-guard", "chk-anti-bloat-guard", "anti-bloat-guard-label", "anti-bloat-guard-help"],
    ["row-plain-explain-reminder", "chk-plain-explain-reminder", "plain-explain-reminder-label", "plain-explain-reminder-help"],
    ["row-confirm-requirements", "chk-confirm-requirements", "confirm-requirements-label", "confirm-requirements-help"],
    ["row-external-review", "chk-external-review", "external-review-label", "external-review-help"]
  ]) {
    assert.equal([...htmlSource.matchAll(new RegExp(`id="${rowId}"`, "g"))].length, 1, `duplicate or missing #${rowId}`);
    assert.equal([...htmlSource.matchAll(new RegExp(`id="${chkId}"`, "g"))].length, 1, `duplicate or missing #${chkId}`);
    const rowIdx = htmlSource.indexOf(`id="${rowId}"`);
    assert.ok(rowIdx > gateBoxCloseEnd && rowIdx < card1HintFootIdx, `#${rowId} must sit outside #delivery-gate-box inside Card 1 .gate-section`);
    assert.match(
      htmlSource,
      new RegExp(`id="${chkId}"[^>]*role="switch"[^>]*aria-labelledby="${lblId}"[^>]*aria-describedby="${helpId}"`),
      `#${chkId} must declare switch role and ARIA labels`
    );
  }
  assert.match(htmlSource, /repro-before-fix-help[^>]*>[^<]*下次新主会话生效/);
  assert.match(htmlSource, /anti-bloat-guard-help[^>]*>[^<]*下次新主会话生效/);
  assert.match(htmlSource, /plain-explain-reminder-help[^>]*>[^<]*宝宝我可能听不懂/);
  assert.match(htmlSource, /confirm-requirements-help[^>]*>[^<]*下次新主会话生效/);
  assert.match(htmlSource, /external-review-help[^>]*>[^<]*只读不改文件/);
  assert.match(htmlSource, /id="external-review-box"[^>]*hidden/);
  assert.match(htmlSource, /可能产生外部模型费用/);

  // 3. VM toggle & poll sync across free tier
  const scriptBlocks = [...htmlSource.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
  const mainScript = scriptBlocks[scriptBlocks.length - 1][1];
  const elements = new Map();
  const makeEl = (id) => {
    const listeners = new Map();
    return {
      id,
      hidden: id === "delivery-gate-box" || id === "light-exec-box" || id === "light-exec-boost-warn",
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
  const extReviewerBtns = ["auto", "codex", "claude", "orca"].map((v) => {
    const el = makeEl(`btn-ext-${v}`);
    el.dataset = { externalReviewer: v };
    return el;
  });
  const extEffortBtns = ["max", "default", "codex_63_ultra"].map((v) => {
    const el = makeEl(`btn-ext-effort-${v}`);
    el.dataset = { externalReviewEffort: v };
    return el;
  });
  let pollCb = null;
  const ctx = {
    document: {
      hidden: false,
      activeElement: null,
      documentElement: { style: { getPropertyValue: () => "" }, setAttribute() {} },
      getElementById: getEl,
      querySelectorAll: (sel) =>
        sel === "[data-external-reviewer]"
          ? extReviewerBtns
          : sel === "[data-external-review-effort]"
            ? extEffortBtns
            : []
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

  assert.equal(getEl("chk-repro-before-fix").checked, false);
  assert.equal(getEl("chk-anti-bloat-guard").checked, false);
  assert.equal(getEl("chk-plain-explain-reminder").checked, false);
  assert.equal(getEl("chk-confirm-requirements").checked, false);
  assert.equal(getEl("chk-external-review").checked, false);
  assert.equal(getEl("external-review-box").hidden, true);

  getEl("chk-repro-before-fix").checked = true;
  await getEl("chk-repro-before-fix").trigger("change");
  assert.equal(readSettings(dir).reproBeforeFixEnabled, true);
  assert.equal(readSettings(dir).antiBloatGuardEnabled, false);
  assert.equal(readSettings(dir).planTier, "free");
  assert.match(getEl("toast").textContent, /下次新主会话生效/);

  getEl("chk-anti-bloat-guard").checked = true;
  await getEl("chk-anti-bloat-guard").trigger("change");
  assert.equal(readSettings(dir).antiBloatGuardEnabled, true);
  assert.match(getEl("toast").textContent, /下次新主会话生效/);

  getEl("chk-repro-before-fix").checked = false;
  await getEl("chk-repro-before-fix").trigger("change");
  assert.equal(readSettings(dir).reproBeforeFixEnabled, false);
  assert.match(getEl("toast").textContent, /不撤回当前会话已注入内容/);

  getEl("chk-plain-explain-reminder").checked = true;
  await getEl("chk-plain-explain-reminder").trigger("change");
  assert.equal(readSettings(dir).plainExplainReminderEnabled, true);
  assert.match(getEl("toast").textContent, /下轮回复前生效/);

  getEl("chk-plain-explain-reminder").checked = false;
  await getEl("chk-plain-explain-reminder").trigger("change");
  assert.equal(readSettings(dir).plainExplainReminderEnabled, false);
  assert.match(getEl("toast").textContent, /已关闭回复前白话提醒/);

  // Confirm requirements & external review toggles + reviewer selector + conflict warnings
  getEl("chk-confirm-requirements").checked = true;
  await getEl("chk-confirm-requirements").trigger("change");
  assert.equal(readSettings(dir).confirmRequirementsEnabled, true);
  assert.match(getEl("toast").textContent, /动工前先复述需求已开启/);

  getEl("chk-external-review").checked = true;
  await getEl("chk-external-review").trigger("change");
  assert.equal(readSettings(dir).externalReviewEnabled, true);
  assert.equal(getEl("external-review-box").hidden, false);
  assert.equal(getEl("external-review-explicit-warn").hidden, true);
  assert.equal(getEl("external-review-overlap-warn").hidden, true);

  await extReviewerBtns[1].trigger("click");
  assert.equal(readSettings(dir).externalReviewer, "codex");
  assert.equal(extReviewerBtns[1].classList.contains("active"), true);
  assert.equal(extEffortBtns[0].classList.contains("active"), true);

  await extEffortBtns[1].trigger("click");
  assert.equal(readSettings(dir).externalReviewEffort, "default");
  assert.equal(extEffortBtns[1].classList.contains("active"), true);

  await extEffortBtns[2].trigger("click");
  assert.equal(readSettings(dir).externalReviewEffort, "codex_63_ultra");
  assert.equal(extEffortBtns[2].classList.contains("active"), true);
  assert.match(getEl("toast").textContent, /Codex 6\.3 Ultra/);

  // External update synced on poll (including explicit-subagents pause warning)
  updateSettings(dir, {
    reproBeforeFixEnabled: true,
    antiBloatGuardEnabled: false,
    plainExplainReminderEnabled: true,
    confirmRequirementsEnabled: false,
    externalReviewEnabled: true,
    externalReviewer: "claude",
    externalReviewEffort: "max",
    requireExplicitSubagents: true
  });
  assert.equal(typeof pollCb, "function");
  pollCb();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(getEl("chk-repro-before-fix").checked, true);
  assert.equal(getEl("chk-anti-bloat-guard").checked, false);
  assert.equal(getEl("chk-plain-explain-reminder").checked, true);
  assert.equal(getEl("chk-confirm-requirements").checked, false);
  assert.equal(getEl("chk-external-review").checked, true);
  assert.equal(extReviewerBtns[2].classList.contains("active"), true);
  assert.equal(extEffortBtns[0].classList.contains("active"), true);
  assert.equal(getEl("external-review-explicit-warn").hidden, false);
  assert.equal(getEl("external-review-overlap-warn").hidden, true);

  // Overlap warning appears when explicitOnly is off and built-in review is on
  updateSettings(dir, { requireExplicitSubagents: false, freePlanReviewEnabled: true });
  pollCb();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(getEl("external-review-explicit-warn").hidden, true);
  assert.equal(getEl("external-review-overlap-warn").hidden, false);
});
