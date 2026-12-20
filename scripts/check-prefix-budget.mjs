#!/usr/bin/env node
/**
 * Prefix, skill, reference-card, and dynamic-injection byte budget guard for agy-cmd.
 * Prevents always-on context prefix, on-demand skill/reference docs, and single/combined
 * PreInvocation injections from silently bloating.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const BUDGETS = Object.freeze({
  rulesAgentsBytes: 1800,
  skillFrontmatterBytes: 240,
  skillMdBytes: 7400,
  maxSingleInjectBytes: 1500,
  maxCompactUnknownBareBytes: 750,
  maxCombinedInjectBytes: 2150,
  multiPlaybooksStubBytes: 900,
  maxRefCardBytes: 12600
});

const EXPECTED_REF_FILES = Object.freeze([
  "cli-config.md",
  "desktop-commands-matrix.md",
  "goal-teamwork-playbook.md",
  "multi-agent-playbooks.md",
  "swarm-playbook.md",
  "workflow-playbook.md"
]);

function utf8Bytes(str) {
  return Buffer.byteLength(str, "utf8");
}

function normalizeLf(str) {
  return str.replace(/\r\n/g, "\n");
}

function extractNodeRuleBody(jsSrc) {
  const m = jsSrc.match(/export const RULE_BODY = `([\s\S]*?)`;/);
  return m ? m[1].replace(/\\`/g, "`").replace(/\\\$\{/g, "${") : "";
}

async function runBudgetCheck() {
  const failures = [];
  const rows = [];

  const rulesPath = path.join(REPO_ROOT, "rules", "AGENTS.md");
  const skillPath = path.join(REPO_ROOT, "skills", "agy-cmd", "SKILL.md");
  const refsDir = path.join(REPO_ROOT, "skills", "agy-cmd", "references");
  const cliPath = path.join(REPO_ROOT, "skills", "agy-cmd", "scripts", "setup-auto-router.mjs");

  const rulesRaw = normalizeLf(fs.readFileSync(rulesPath, "utf8"));
  const rulesBytes = utf8Bytes(rulesRaw);
  rows.push(["rules/AGENTS.md (always-on)", rulesBytes, BUDGETS.rulesAgentsBytes]);
  if (rulesBytes > BUDGETS.rulesAgentsBytes) {
    failures.push(`rules/AGENTS.md (${rulesBytes} B) exceeds budget (${BUDGETS.rulesAgentsBytes} B)`);
  }

  const cliSrc = normalizeLf(fs.readFileSync(cliPath, "utf8"));
  const cliRuleBody = extractNodeRuleBody(cliSrc);
  if (cliRuleBody !== rulesRaw) {
    failures.push("rules/AGENTS.md does not match RULE_BODY in skills/agy-cmd/scripts/setup-auto-router.mjs");
  }

  const skillRaw = normalizeLf(fs.readFileSync(skillPath, "utf8"));
  const skillBytes = utf8Bytes(skillRaw);
  rows.push(["skills/agy-cmd/SKILL.md (on-demand)", skillBytes, BUDGETS.skillMdBytes]);
  if (skillBytes > BUDGETS.skillMdBytes) {
    failures.push(`skills/agy-cmd/SKILL.md (${skillBytes} B) exceeds budget (${BUDGETS.skillMdBytes} B)`);
  }

  const fmMatch = skillRaw.match(/^---\n([\s\S]*?)\n---/);
  const fmBytes = fmMatch ? utf8Bytes(fmMatch[1]) : 0;
  rows.push(["SKILL.md frontmatter (always-on)", fmBytes, BUDGETS.skillFrontmatterBytes]);
  if (!fmMatch || fmBytes > BUDGETS.skillFrontmatterBytes) {
    failures.push(`SKILL.md frontmatter (${fmBytes} B) exceeds budget (${BUDGETS.skillFrontmatterBytes} B)`);
  }

  // Reference cards: verify expected set exists (prevents silent file deletion) + per-card caps
  const diskRefs = fs.readdirSync(refsDir).filter((f) => f.endsWith(".md")).sort();
  for (const expected of EXPECTED_REF_FILES) {
    if (!diskRefs.includes(expected)) {
      failures.push(`Missing expected reference card: skills/agy-cmd/references/${expected}`);
    }
  }
  for (const name of diskRefs) {
    const raw = normalizeLf(fs.readFileSync(path.join(refsDir, name), "utf8"));
    const bytes = utf8Bytes(raw);
    const limit = name === "multi-agent-playbooks.md" ? BUDGETS.multiPlaybooksStubBytes : BUDGETS.maxRefCardBytes;
    const label = name === "multi-agent-playbooks.md" ? `ref:${name} (stub)` : `ref:${name}`;
    rows.push([label, bytes, limit]);
    if (bytes === 0 || !raw.trim()) {
      failures.push(`skills/agy-cmd/references/${name} must be non-empty`);
    } else if (bytes > limit) {
      failures.push(`skills/agy-cmd/references/${name} (${bytes} B) exceeds budget (${limit} B)`);
    }
    if (name === "multi-agent-playbooks.md") {
      for (const target of ["swarm-playbook.md", "workflow-playbook.md", "goal-teamwork-playbook.md", "desktop-commands-matrix.md"]) {
        if (!raw.includes(target)) {
          failures.push(`multi-agent-playbooks.md stub missing link to ${target}`);
        }
      }
    }
  }

  // Dynamic PreInvocation injection samples (single & combined worst-case fixtures)
  const { evaluatePreInvocation } = await import("../hooks/lib/detector.mjs");
  const { classifyToolEvents } = await import("../hooks/lib/detector-facts.mjs");
  const { buildHostGroundTruthBlock, MAX_GROUND_TRUTH_BYTES } = await import("../hooks/lib/integrity-guard.mjs");

  const basePlan = {
    key: "plan:budget",
    active: true,
    wroteSource: true,
    hasApprovedPlanSpec: true,
    planArtifactLabel: "implementation_plan.md",
    reviewRequested: false,
    scopes: {}
  };
  const failEv = classifyToolEvents(
    { stepIdx: 1, toolCall: { name: "run_command", args: { CommandLine: "npm test" } }, toolResponse: "Command exited with code 1." },
    800,
    { plan: basePlan }
  )[0];
  const auditEditEv = classifyToolEvents(
    {
      stepIdx: 2,
      toolCall: {
        name: "edit_file",
        args: {
          Path: "test/auth.test.mjs",
          Target: 'test("a", () => {\n  assert.equal(a, 1);\n  assert.equal(b, 2);\n});',
          Replacement: 'test.skip("a", () => {\n  assert.equal(a, 1);\n});'
        }
      },
      toolResponse: "Made 1 replacement."
    },
    850,
    { plan: basePlan }
  )[0];
  const planBlockEv = classifyToolEvents(
    {
      stepIdx: 2,
      toolCall: {
        name: "write_file",
        args: {
          Path: "/tmp/brain/x/implementation_plan.md",
          ArtifactMetadata: { RequestFeedback: true, UserFacing: true, Summary: "Plan" }
        }
      },
      error: "Tool write_file is not allowed in read-only Plan Mode"
    },
    900
  )[0];
  const twoOsc = [
    { ts: 800, kind: "edit", files: ["src/auth.ts"], applied: true, stepIdx: 2 },
    { ts: 820, kind: "cmd", cmd: "npm test", failed: true, isVerify: true, terminal: true, stepIdx: 3 },
    { ts: 850, kind: "edit", files: ["src/auth.ts"], applied: true, stepIdx: 4 },
    { ts: 870, kind: "cmd", cmd: "npm test", failed: true, isVerify: true, terminal: true, stepIdx: 5 }
  ];
  const threeOsc = [
    ...twoOsc,
    { ts: 900, kind: "edit", files: ["src/auth.ts"], applied: true, stepIdx: 6 },
    { ts: 920, kind: "cmd", cmd: "npm test", failed: true, isVerify: true, terminal: true, stepIdx: 7 }
  ];
  const planApproveInput =
    "Comments on artifact URI: file:///tmp/implementation_plan.md\nThe user has approved this document.<USER_REQUEST></USER_REQUEST>";
  const threeFileInput = "重构 src/a.mjs、src/b.mjs 和 src/c.mjs 的重试策略并补单测";
  const migrationInput = "请帮我做整个项目的仓库级迁移，从 Vue 2 升到 Vue 3";
  const appTx = "/home/u/.gemini/antigravity/brain/c1/.system_generated/logs/transcript.jsonl";
  const ideTx = "/home/u/.gemini/antigravity-ide/brain/c1/.system_generated/logs/transcript.jsonl";
  const gateCmd = "npm run typecheck && npm test";
  const compactFocus = "保留鉴权排查结论和下一步计划";

  const injectionChecks = [
    {
      label: "inject:approved_plan_boost",
      limit: BUDGETS.maxSingleInjectBytes,
      expectedReason: "approved_plan_boost",
      mustMatch: [/\[agy-cmd → 计划获批，自动 Boost\]/, /TypeName='DeepCoder'/],
      res: evaluatePreInvocation(
        { invocationNum: 0, initialNumSteps: 5, lastUserInput: planApproveInput },
        [],
        null,
        { nowMs: 1000, settings: { planTier: "paid", boostEnabled: true, boostAfterPlanApproval: true } }
      )
    },
    {
      label: "inject:light_executor_auto",
      limit: BUDGETS.maxSingleInjectBytes,
      expectedReason: "light_executor_auto",
      mustMatch: [/\[agy-cmd → 强规划·轻执行\]/, /TypeName='self', Model='flash', and Workspace='inherit'/],
      mustNotMatch: [/TypeName='research'/, /Delivery Test Gate is enabled/],
      res: evaluatePreInvocation(
        { invocationNum: 0, initialNumSteps: 1, lastUserInput: threeFileInput },
        [],
        null,
        {
          nowMs: 1000,
          settings: { lightExecutorMode: "auto", lightExecutorModel: "flash" },
          transcriptTail: { latestUserInputKey: "step:0", latestModel: "Gemini 4 Neon (XHigh)" }
        }
      )
    },
    {
      label: "inject:pre_plan_cold_review",
      limit: BUDGETS.maxSingleInjectBytes,
      expectedReason: "pre_plan_cold_review",
      mustMatch: [/\[agy-cmd → 写码前计划冷审\]/, /TypeName='research' and Workspace='inherit'/],
      res: evaluatePreInvocation(
        { invocationNum: 0, initialNumSteps: 1, lastUserInput: "重构 src/a.mjs、src/b.mjs 和 src/c.mjs 的重试策略" },
        [],
        null,
        { nowMs: 1000, settings: { prePlanReviewEnabled: true }, transcriptTail: { latestUserInputKey: "step:0" } }
      )
    },
    {
      label: "inject:approved_free_plan_review",
      limit: BUDGETS.maxSingleInjectBytes,
      expectedReason: "approved_free_plan_review",
      mustMatch: [
        /TypeName='research' and Workspace='inherit'/,
        /diff excerpts/,
        /mark each clause 已实现 \/ 遗漏 \/ 偏离原方案/,
        /Plan Reconciliation: \(per clause: 已实现 \| 遗漏 \| 偏离原方案 \+ path:line\)/
      ],
      res: evaluatePreInvocation(
        { invocationNum: 1, initialNumSteps: 4, lastUserInput: "继续" },
        [],
        { userTurnCount: 1, lastUserInputHash: "", freePlan: { ...basePlan } },
        { nowMs: 1000, settings: { freePlanReviewEnabled: true }, transcriptTail: { latestUserInputKey: "step:0" } }
      )
    },
    {
      label: "inject:free_plan_review+audit",
      limit: BUDGETS.maxSingleInjectBytes,
      expectedReason: "approved_free_plan_review",
      mustMatch: [/test\/auth\.test\.mjs/, /新增 1 处跳过标记、净删减 1 处断言/],
      res: evaluatePreInvocation(
        { invocationNum: 1, initialNumSteps: 4, lastUserInput: "继续" },
        [failEv, auditEditEv],
        { userTurnCount: 1, lastUserInputHash: "", lastTurnStartTs: 500, freePlan: { ...basePlan } },
        { nowMs: 1000, settings: { freePlanReviewEnabled: true }, transcriptTail: { latestUserInputKey: "step:0" } }
      )
    },
    {
      label: "inject:free_plan_review+light+audit",
      limit: BUDGETS.maxSingleInjectBytes,
      expectedReason: "approved_free_plan_review",
      mustMatch: [/Light-executor implementation finished/, /test\/auth\.test\.mjs/, /新增 1 处跳过标记、净删减 1 处断言/],
      res: evaluatePreInvocation(
        { invocationNum: 1, initialNumSteps: 4, lastUserInput: "继续" },
        [failEv, auditEditEv],
        { userTurnCount: 1, lastUserInputHash: "", lastTurnStartTs: 500, freePlan: { ...basePlan, lightExecutorDispatched: true } },
        { nowMs: 1000, settings: { freePlanReviewEnabled: true }, transcriptTail: { latestUserInputKey: "step:0" } }
      )
    },
    {
      label: "inject:auto_boost",
      limit: BUDGETS.maxSingleInjectBytes,
      expectedReason: "auto_boost",
      mustMatch: [
        /\[agy-cmd → 自动 Boost\]/,
        /src\/auth\.ts/,
        /TypeName='DeepCoder'/,
        /Trust subagent read-only conclusions backed by file:line evidence/
      ],
      res: evaluatePreInvocation(
        { invocationNum: 1, initialNumSteps: 8, lastUserInput: "继续修 auth 竞态问题" },
        threeOsc,
        { userTurnCount: 1, lastUserInputHash: "h", lastTurnStartTs: 500, debugTurnStreak: 2 },
        { nowMs: 1000, settings: { planTier: "paid", boostEnabled: true } }
      )
    },
    {
      label: "inject:free_stuck_fallback",
      limit: BUDGETS.maxSingleInjectBytes,
      expectedReason: "free_stuck_fallback",
      mustMatch: [
        /\[agy-cmd → 自动换视角排查\]/,
        /src\/auth\.ts/,
        /"research"/,
        /Trust subagent read-only conclusions backed by file:line evidence/
      ],
      mustNotMatch: [/\/boost|\/teamwork|\/swarm|\/run-workflow/],
      res: evaluatePreInvocation(
        { invocationNum: 1, initialNumSteps: 6, lastUserInput: "继续修 auth 测试" },
        twoOsc,
        { userTurnCount: 1, lastUserInputHash: "h", lastTurnStartTs: 500, debugTurnStreak: 2 },
        { nowMs: 1000, settings: { planTier: "free", freeFallbackEnabled: true } }
      )
    },
    {
      label: "inject:compact_unknown_bare",
      limit: BUDGETS.maxCompactUnknownBareBytes,
      expectedReason: "suggest_compact",
      mustMatch: [/First verify that "\/compact" is listed/, /\[agy-cmd → 建议 \/compact\]/],
      res: evaluatePreInvocation(
        { invocationNum: 0, initialNumSteps: 20, lastUserInput: "上下文太长了帮我压缩一下对话" },
        [],
        null,
        { nowMs: 1000, settings: {} }
      )
    },
    {
      label: "inject:compact_unknown_focus",
      limit: BUDGETS.maxSingleInjectBytes,
      expectedReason: "suggest_compact",
      mustMatch: [new RegExp(`/compact ${compactFocus}`)],
      res: evaluatePreInvocation(
        { invocationNum: 0, initialNumSteps: 20, lastUserInput: `压缩一下当前对话，${compactFocus}` },
        [],
        null,
        { nowMs: 1000, settings: {} }
      )
    },
    {
      label: "combo:light_auto+cold+gate",
      limit: BUDGETS.maxCombinedInjectBytes,
      expectedReason: "light_executor_auto",
      mustMatch: [
        /TypeName='research' and Workspace='inherit'/,
        /TypeName='self', Model='flash', and Workspace='inherit'/,
        /Delivery Test Gate is enabled/,
        /main thread/,
        /npm run typecheck && npm test/
      ],
      res: evaluatePreInvocation(
        { invocationNum: 0, initialNumSteps: 1, lastUserInput: threeFileInput },
        [],
        null,
        {
          nowMs: 1000,
          settings: {
            lightExecutorMode: "auto",
            lightExecutorModel: "flash",
            prePlanReviewEnabled: true,
            deliveryTestGateEnabled: true,
            deliveryTestCommand: gateCmd
          },
          transcriptTail: { latestUserInputKey: "step:0", latestModel: "Gemini 4 Neon (XHigh)" }
        }
      )
    },
    {
      label: "combo:plan_light+cold+gate",
      limit: BUDGETS.maxCombinedInjectBytes,
      expectedReason: "approved_plan_light_executor",
      mustMatch: [
        /TypeName='research' and Workspace='inherit'/,
        /TypeName='self', Model='flash', and Workspace='inherit'/,
        /Delivery Test Gate is enabled/,
        /main thread/,
        /npm run typecheck && npm test/
      ],
      res: evaluatePreInvocation(
        { invocationNum: 0, initialNumSteps: 5, lastUserInput: planApproveInput },
        [],
        null,
        {
          nowMs: 1000,
          settings: {
            lightExecutorMode: "plan_approved",
            lightExecutorModel: "flash",
            prePlanReviewEnabled: true,
            deliveryTestGateEnabled: true,
            deliveryTestCommand: gateCmd
          },
          transcriptTail: { latestUserInputKey: "step:5", latestModel: "Gemini 4 Neon (XHigh)" }
        }
      )
    },
    {
      label: "combo:plan_mode_fallback+cold",
      limit: BUDGETS.maxCombinedInjectBytes,
      expectedReason: "plan_mode_fallback",
      mustMatch: [/\[agy-cmd → \/plan 审批\]/, /Do NOT call exit_plan_mode/, /TypeName='research' and Workspace='inherit'/],
      res: evaluatePreInvocation(
        { invocationNum: 1, initialNumSteps: 4, lastUserInput: "重构 auth、session 和 router 三个模块" },
        [planBlockEv],
        { userTurnCount: 1, lastUserInputHash: "", lastTurnStartTs: 500 },
        { nowMs: 1000, settings: { planFallbackEnabled: true, prePlanReviewEnabled: true } }
      )
    },
    {
      label: "combo:migration_surface+cold",
      limit: BUDGETS.maxCombinedInjectBytes,
      expectedReason: "migration_surface_fallback",
      mustMatch: [/\[agy-cmd → 分阶段迁移规划\]/, /IDE/, /TypeName='research' and Workspace='inherit'/],
      res: evaluatePreInvocation(
        { invocationNum: 0, initialNumSteps: 1, lastUserInput: migrationInput, transcriptPath: ideTx },
        [],
        null,
        { nowMs: 1000, settings: { planTier: "paid", prePlanReviewEnabled: true } }
      )
    },
    {
      label: "combo:migration_cap+cold",
      limit: BUDGETS.maxCombinedInjectBytes,
      expectedReason: "migration_capability_fallback",
      mustMatch: [/\[agy-cmd → 分阶段迁移规划\]/, /unavailable/, /TypeName='research' and Workspace='inherit'/],
      res: evaluatePreInvocation(
        { invocationNum: 0, initialNumSteps: 1, lastUserInput: migrationInput, transcriptPath: appTx, availableSlashCommands: ["/plan", "/goal"] },
        [],
        null,
        { nowMs: 1000, settings: { planTier: "paid", prePlanReviewEnabled: true } }
      )
    },
    {
      label: "combo:free_migration+cold",
      limit: BUDGETS.maxCombinedInjectBytes,
      expectedReason: "free_migration_fallback",
      mustMatch: [/\[agy-cmd → 分阶段迁移规划\]/, /Free-Tier Safe Mode/, /TypeName='research' and Workspace='inherit'/],
      res: evaluatePreInvocation(
        { invocationNum: 0, initialNumSteps: 1, lastUserInput: migrationInput, transcriptPath: appTx },
        [],
        null,
        { nowMs: 1000, settings: { planTier: "free", prePlanReviewEnabled: true } }
      )
    },
    {
      label: "inject:strict_delivery_review",
      limit: BUDGETS.maxSingleInjectBytes,
      expectedReason: "strict_delivery_review",
      mustMatch: [/\[agy-cmd 严格交付盲审\]/, /TypeName='research'/, /首次盲审 1 次，若未通过修完最多复审 2 次/],
      res: evaluatePreInvocation(
        { invocationNum: 1, initialNumSteps: 4, lastUserInput: "完成以下改动：\n1. 新增超时重试\n2. 补齐状态机校验" },
        [
          { ts: 800, kind: "edit", files: ["src/a.mjs"], editPaths: ["src/a.mjs"], applied: true, stepIdx: 2 },
          { ts: 820, kind: "edit", files: ["src/b.mjs"], editPaths: ["src/b.mjs"], applied: true, stepIdx: 3 }
        ],
        { userTurnCount: 1, lastUserInputHash: "", lastTurnStartTs: 500, turnAuditFloorTs: 500, turnAuditFloorStep: 0 },
        { nowMs: 1000, settings: { strictDeliveryMode: true }, transcriptTail: { latestUserInputKey: "step:0" } }
      )
    },
    {
      label: "inject:todo_comment_soft_audit",
      limit: BUDGETS.maxSingleInjectBytes,
      expectedReason: "todo_comment_soft_audit",
      mustMatch: [/\[agy-cmd 占位注释提醒\]/, /src\/worker\.mjs/, /TODO/],
      res: evaluatePreInvocation(
        { invocationNum: 1, initialNumSteps: 3, lastUserInput: "修复队列超时重试逻辑" },
        [
          {
            ts: 800,
            kind: "edit",
            files: ["src/worker.mjs"],
            editPaths: ["src/worker.mjs"],
            applied: true,
            stepIdx: 2,
            stubAudit: {
              entries: [
                { key: "src/worker.mjs", path: "src/worker.mjs", label: "src/worker.mjs", execStubs: [], todoCount: 2 }
              ]
            }
          }
        ],
        { userTurnCount: 1, lastUserInputHash: "", lastTurnStartTs: 500, turnAuditFloorTs: 500, turnAuditFloorStep: 0 },
        { nowMs: 1000, settings: { integrityGuardEnabled: true }, transcriptTail: { latestUserInputKey: "step:0" } }
      )
    }
  ];

  // Verify clauses vanish when user explicitly skips cold review
  const skipColdRes = evaluatePreInvocation(
    { invocationNum: 0, initialNumSteps: 1, lastUserInput: `${threeFileInput}，这次跳过冷审` },
    [],
    null,
    {
      nowMs: 1000,
      settings: { lightExecutorMode: "auto", lightExecutorModel: "flash", prePlanReviewEnabled: true },
      transcriptTail: { latestUserInputKey: "step:0", latestModel: "Gemini 4 Neon (XHigh)" }
    }
  );
  const skipColdMsg = skipColdRes?.injectStep?.systemMessage?.systemMessage || "";
  if (skipColdRes?.reasonCode !== "light_executor_auto" || /TypeName='research'/.test(skipColdMsg)) {
    failures.push("User-skip cold review must omit TypeName='research' clause from light_executor_auto");
  }

  // Verify Delivery Test Gate clause vanishes when user explicitly skips tests
  const skipTestsRes = evaluatePreInvocation(
    { invocationNum: 0, initialNumSteps: 1, lastUserInput: `${threeFileInput}，这次跳过测试` },
    [],
    null,
    {
      nowMs: 1000,
      settings: {
        lightExecutorMode: "auto",
        lightExecutorModel: "flash",
        deliveryTestGateEnabled: true,
        deliveryTestCommand: gateCmd
      },
      transcriptTail: { latestUserInputKey: "step:0", latestModel: "Gemini 4 Neon (XHigh)" }
    }
  );
  const skipTestsMsg = skipTestsRes?.injectStep?.systemMessage?.systemMessage || "";
  if (
    skipTestsRes?.reasonCode !== "light_executor_auto" ||
    /Delivery Test Gate is enabled/.test(skipTestsMsg) ||
    skipTestsMsg.includes(gateCmd)
  ) {
    failures.push("User-skip tests must omit Delivery Test Gate clause and custom command from light_executor_auto");
  }

  const lightSample = (mode, model, command = "", target = "same_low") => evaluatePreInvocation(
    { invocationNum: 0, initialNumSteps: 5, lastUserInput: mode === "auto" ? threeFileInput : planApproveInput },
    [], null, {
      nowMs: 1000,
      settings: {
        lightExecutorMode: mode, lightExecutorModel: target, prePlanReviewEnabled: Boolean(command),
        deliveryTestGateEnabled: Boolean(command), deliveryTestCommand: command
      },
      transcriptTail: { latestUserInputKey: "step:5", latestModel: model, latestContextTokens: 150000 }
    }
  );
  const model = "Gemini Hydrogen (High)";
  const dispatch = [/same_low/, /Gemini Hydrogen \(Low\)/, /TypeName='self'/, /Workspace='inherit'/, /MAX_RETRIES=2/];
  injectionChecks.push({
    label: "inject:light_executor_same_low", limit: BUDGETS.maxSingleInjectBytes,
    expectedReason: "light_executor_auto", mustMatch: dispatch, res: lightSample("auto", model)
  }, {
    label: "inject:same_low_unsupported_fallback", limit: BUDGETS.maxSingleInjectBytes,
    expectedReason: "light_executor_same_low_unsupported_fallback",
    mustMatch: [/same_low/, /main session/], mustNotMatch: [/轻模型执行|强规划·轻执行|TypeName='self'/],
    res: lightSample("auto", "Claude Opus")
  });
  for (const mode of ["auto", "plan_approved"]) {
    const label = mode === "auto" ? "light_auto" : "plan_light";
    for (const command of [gateCmd, "npm test -- " + "测".repeat(228)]) {
      // Use a full 240-character command with multibyte arguments and require it verbatim.
      const long = command !== gateCmd;
      const res = lightSample(mode, model, command);
      const msg = res.injectStep?.systemMessage?.systemMessage || "";
      if (!msg.includes(command)) failures.push(`${label} lost the custom verification command`);
      if (long) {
        const flash = lightSample(mode, model, command, "flash");
        const baseline = flash.injectStep?.systemMessage?.systemMessage || "";
        if (utf8Bytes(msg) > utf8Bytes(baseline)) failures.push(`${label} same_low exceeds flash with long command`);
      }
      injectionChecks.push({
        label: `combo:${label}_same_low+cold+gate${long ? "+long" : ""}`, limit: BUDGETS.maxCombinedInjectBytes,
        expectedReason: mode === "auto" ? "light_executor_auto" : "approved_plan_light_executor",
        mustMatch: [...dispatch, /TypeName='research'/, /Delivery Test Gate is enabled/], res
      });
    }
  }

  for (const item of injectionChecks) {
    const msg = item.res?.injectStep?.systemMessage?.systemMessage || "";
    const bytes = utf8Bytes(msg);
    rows.push([item.label, bytes, item.limit]);
    if (item.res?.reasonCode !== item.expectedReason) {
      failures.push(`${item.label} expected reasonCode=${item.expectedReason}, got ${item.res?.reasonCode}`);
      continue;
    }
    if (!msg) {
      failures.push(`${item.label} sample did not emit an injection (check test fixture)`);
      continue;
    }
    if (/^> \*\*\[agy-cmd →/.test(msg)) {
      failures.push(`${item.label} must not emit duplicate userMarkdown blockquote banner`);
    }
    for (const re of item.mustMatch || []) {
      if (!re.test(msg)) {
        failures.push(`${item.label} missing required pattern ${re}`);
      }
    }
    for (const re of item.mustNotMatch || []) {
      if (re.test(msg)) {
        failures.push(`${item.label} unexpectedly matched forbidden pattern ${re}`);
      }
    }
    if (bytes > item.limit) {
      failures.push(`${item.label} (${bytes} B) exceeds budget (${item.limit} B)`);
    }
  }

  // Dedicated UTF-8 byte budget for PreToolUse Ground Truth overwrite injection (oversized >6KB prompt)
  const oversizedReq = Array.from({ length: 80 }, (_, idx) => `${idx + 1}. 需求条款 ${idx + 1}：完整实现校验、回退、状态持久化与边界单测，严禁遗漏尾部条款。`).join("\n");
  const gtSample = buildHostGroundTruthBlock({
    originalRequest: oversizedReq,
    planArtifactLabel: "implementation_plan.md",
    hasApprovedPlanSpec: true,
    editedFiles: ["src/a.mjs", "src/b.mjs", "src/c.mjs", "test/a.test.mjs"],
    verificationSummary: "npm test (failed: 1), pkg-b npm test (passed)",
    testWeakeningSummary: "test/a.test.mjs (净删减 1 处断言)",
    stubSummary: "src/c.mjs(throw not-implemented/TODO stub)",
    todoSummary: "src/b.mjs(2)",
    maxBytes: MAX_GROUND_TRUTH_BYTES
  });
  const gtBytes = utf8Bytes(gtSample.text);
  rows.push(["overwrite:research_ground_truth", gtBytes, MAX_GROUND_TRUTH_BYTES]);
  if (gtBytes > MAX_GROUND_TRUTH_BYTES) {
    failures.push(`overwrite:research_ground_truth (${gtBytes} B) exceeds budget (${MAX_GROUND_TRUTH_BYTES} B)`);
  }
  if (!gtSample.truncated || !/(?:已截断|truncated)/i.test(gtSample.text)) {
    failures.push("overwrite:research_ground_truth must explicitly mark truncation when request exceeds budget");
  }
  if (!gtSample.text.includes("implementation_plan.md")) {
    failures.push("overwrite:research_ground_truth must retain approved plan artifact locator when truncated");
  }

  // Worst-case deep-path Ground Truth injection: 20 deep module paths + short request must stay <= 3200 B
  const deepPaths = Array.from(
    { length: 20 },
    (_, idx) => `packages/platform-core-services/src/domains/billing/reconciliation/adapters/module-handler-${String(idx + 1).padStart(2, "0")}.service.ts`
  );
  const gtDeep = buildHostGroundTruthBlock({
    originalRequest: "完成对账模块重构并确保测试全绿",
    planArtifactLabel: "implementation_plan.md",
    hasApprovedPlanSpec: true,
    editedFiles: deepPaths,
    verificationSummary: "packages/platform-core-services npm test (passed), packages/platform-core-services npm run typecheck (passed)",
    testWeakeningSummary: "",
    stubSummary: "",
    todoSummary: "",
    maxBytes: MAX_GROUND_TRUTH_BYTES
  });
  const gtDeepBytes = utf8Bytes(gtDeep.text);
  rows.push(["overwrite:research_gt_20_deep_paths", gtDeepBytes, MAX_GROUND_TRUTH_BYTES]);
  if (gtDeepBytes > MAX_GROUND_TRUTH_BYTES) {
    failures.push(`overwrite:research_gt_20_deep_paths (${gtDeepBytes} B) exceeds budget (${MAX_GROUND_TRUTH_BYTES} B)`);
  }
  if (!/Host-Recorded Edited Files \(20\):/.test(gtDeep.text) || !/\(\+\d+ more omitted\)/.test(gtDeep.text)) {
    failures.push("overwrite:research_gt_20_deep_paths must preserve total file count and explicit omitted count");
  }
  if (!gtDeep.text.includes("Verdict: 通过 | 需修复 | 证据不足")) {
    failures.push("overwrite:research_gt_20_deep_paths must preserve mandatory output format");
  }

  for (const [label, actual, limit] of rows) {
    const pct = ((actual / limit) * 100).toFixed(1);
    const mark = actual <= limit ? "OK" : "FAIL";
    console.log(`[${mark}] ${label.padEnd(40)} ${String(actual).padStart(5)} / ${String(limit).padStart(5)} B (${pct}%)`);
  }

  if (failures.length > 0) {
    for (const msg of failures) console.error(`ERROR: ${msg}`);
    process.exit(1);
  }
}

runBudgetCheck().catch((err) => {
  console.error(err);
  process.exit(1);
});
