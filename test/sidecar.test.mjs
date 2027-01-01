import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { getSettingsFilePath } from "../hooks/lib/settings.mjs";
import { buildExternalReviewRule, buildSessionStartRules } from "../hooks/lib/rules.mjs";
import { dispatchPanelApi, resetUpdateRuntimeFlags } from "../sidecars/panel/api-handler.mjs";
import {
  createHostLivenessGuard,
  HOST_LIVENESS_VERSION,
  parseLoopbackPort
} from "../sidecars/panel/host-liveness.mjs";
import {
  createCleanShutdown,
  createSafeSidecarAgentHandlers,
  installSafeSidecarAgentRoutes,
  recoverInterruptedUpdateBootstrap,
  registerSidecarRoutes,
  renderPanelHtml,
  runSidecarAgentApi
} from "../sidecars/panel/server.mjs";
import {
  SIDECAR_METADATA_ROUTE,
  SIDECAR_NEW_CONVERSATION_ROUTE,
  SIDECAR_SEND_MESSAGE_ROUTE
} from "../sidecars/panel/server-runtime.mjs";
import { UPDATE_JOURNAL_NAME, UPDATE_MARKER_NAME } from "../sidecars/panel/version-update.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const REPO_VERSION = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")).version;

function makeTmpDir(prefix = "agy-cmd-v5-sc-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("Sidecar SDK route registration, 7 switches API, invalid 400 & corrupt 409", async () => {
  resetUpdateRuntimeFlags();
  const dir = makeTmpDir();
  try {
    const pages = new Map();
    const apis = new Map();
    const fakeApp = {
      page(p, fn) {
        pages.set(p, fn);
      },
      api(p, fn, method) {
        apis.set(`${method} ${p}`, fn);
      }
    };

    let autoTriggered = 0;
    registerSidecarRoutes(fakeApp, {
      stateDir: dir,
      pluginRoot: REPO_ROOT,
      onAutoInstallEnabled: () => {
        autoTriggered += 1;
      }
    });

    assert.equal(pages.has("/"), true);
    assert.deepEqual(
      Array.from(apis.keys()).sort(),
      ["POST /api/settings", "POST /api/state", "POST /api/update", "POST /api/version"]
    );

    const html = pages.get("/")();
    assert.ok(html.includes(`<span class="ver-pill">v${REPO_VERSION}</span>`));

    const initial = apis.get("POST /api/state")({});
    assert.equal(initial.ok, true);
    assert.equal(initial.settings.version, 5);
    assert.equal(initial.settings.reproBeforeFixEnabled, false);

    const rows = [...html.matchAll(/<b>([^<]+)<\/b>\s*<small data-rule="(\w+)">/g)];
    assert.deepEqual(
      rows.map(([, , key]) => key),
      [
        "reproBeforeFixEnabled",
        "antiBloatGuardEnabled",
        "confirmRequirementsEnabled",
        "devWorktreeEnabled",
        "externalReviewEnabled",
        "lightExecutorEnabled",
        "plainExplainReminderEnabled"
      ]
    );
    const allOn = Object.fromEntries(rows.map(([, , key]) => [key, true]));
    function checkPreviews(state) {
      const prompts = buildSessionStartRules({ ...state.settings, ...allOn });
      assert.equal(prompts.length, rows.length);
      rows.forEach(([, title, key], i) => {
        assert.ok(prompts[i].startsWith(`[agy-cmd ${title}] `));
        assert.equal(state.rulePreviews[key], prompts[i]);
      });
    }
    checkPreviews(initial);

    const updated = apis.get("POST /api/settings")({
      reproBeforeFixEnabled: true,
      devWorktreeEnabled: true,
      externalReviewEnabled: true,
      externalReviewer: "custom",
      externalReviewerCustom: "用本地异构模型审边界并在隔离目录跑测",
      lightExecutorModel: "same_low",
      autoUpdateInstall: true
    });
    assert.equal(updated.ok, true);
    assert.equal(updated.settings.reproBeforeFixEnabled, true);
    assert.equal(updated.settings.devWorktreeEnabled, true);
    assert.equal(updated.settings.externalReviewer, "custom");
    assert.equal(updated.settings.externalReviewerCustom, "用本地异构模型审边界并在隔离目录跑测");
    checkPreviews(updated);
    assert.equal(autoTriggered, 1);

    // Invalid params -> 400
    assert.equal(dispatchPanelApi("/api/settings", { unknownField: true }, { stateDir: dir }).status, 400);
    assert.equal(dispatchPanelApi("/api/settings", { reproBeforeFixEnabled: "yes" }, { stateDir: dir }).status, 400);
    assert.equal(
      dispatchPanelApi("/api/settings", { externalReviewer: "custom", externalReviewerCustom: "bad\nline" }, { stateDir: dir }).status,
      400
    );
    assert.equal(dispatchPanelApi("/api/not-found", {}, { stateDir: dir }).status, 404);

    // Corrupt settings.v5.json -> 409 SETTINGS_CORRUPT
    fs.writeFileSync(getSettingsFilePath(dir), "{ corrupt", "utf8");
    const corruptRes = dispatchPanelApi("/api/state", {}, { stateDir: dir });
    assert.equal(corruptRes.status, 409);
    assert.equal(corruptRes.body.code, "SETTINGS_CORRUPT");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Panel index.html: strict Source Han Sans CN font compliance, valid script, preload.js & no auto conversationId", () => {
  const htmlPath = path.join(REPO_ROOT, "sidecars", "panel", "index.html");
  const raw = fs.readFileSync(htmlPath, "utf8");

  assert.match(raw, /<script src="\/preload\.js"><\/script>/);
  assert.match(raw, /window\.sidecar\?\.fetch/);
  assert.doesNotMatch(raw, /conversationId/);
  assert.match(raw, /'Source Han Sans CN', sans-serif/);
  assert.match(raw, /data-palette="macaron"/);
  assert.match(raw, /:root\[data-palette="sakura"\]/);
  assert.match(raw, /id="palette-toggle-btn"/);

  const forbiddenFonts =
    /Microsoft YaHei|微软雅黑|PingFang SC|Hiragino Sans GB|STSong|SimSun|SimHei|FangSong|KaiTi|DengXian|Bahnschrift|Consolas|Segoe UI|Arial|Helvetica|Times New Roman|Cambria|Georgia|SF Pro|SF Mono|Menlo|Monaco/i;
  assert.doesNotMatch(raw, forbiddenFonts, "Panel UI must not reference any commercial/system fonts");

  const scriptMatch = raw.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, "index.html must contain inline script");
  assert.doesNotThrow(() => new vm.Script(scriptMatch[1]));

  const rendered = renderPanelHtml();
  assert.ok(rendered.includes(`<span class="ver-pill">v${REPO_VERSION}</span>`));
  const renderedReviewers = [...rendered.matchAll(/data-reviewer="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(renderedReviewers, ["codex", "auto", "orca", "custom"]);
  assert.doesNotMatch(rendered, /seg-btn-wide/, "unused wide reviewer button style must be removed");
  assert.match(rendered, /id="chk-dev-worktree"/);
  assert.match(rendered, /id="ext-legacy-hint"/);
  assert.match(rendered, /<details id="rule-preview-fold" class="update-source-fold">/);
  assert.doesNotMatch(rendered, /\.row-text small\[data-rule\]/, "stale rule-preview selector must be removed");
  assert.match(rendered, /\.rule-raw-item small \{[\s\S]*?white-space: pre-wrap;[\s\S]*?overflow-wrap: anywhere;/);
  assert.match(rendered, /role="radio" aria-checked="false" class="seg-btn" data-reviewer="codex"/);
  assert.match(rendered, /<div class="gate-sub-hint"[^>]*>[^<]*不会拼进命令行[^<]*不允许改你主目录和本机配置[^<]*<\/div>/);
  assert.doesNotMatch(
    rendered,
    /只读 CLI 或 Orca|只读工具集或 Orca|异构只读审查员|纯文本只读审查偏好|自定义只读审查偏好|自定义只读偏好/,
    "panel HTML must not retain stale read-only-locked reviewer wording"
  );
});

test("Panel index.html runtime: serializes rapid toggles, recovers from fetch throws, resets updated state on recheck, and preserves custom draft", async () => {
  const html = fs.readFileSync(path.join(REPO_ROOT, "sidecars", "panel", "index.html"), "utf8");
  const scriptCode = html.match(/<script>([\s\S]*?)<\/script>/)[1];

  // Minimal DOM harness for index.html inline script
  const elements = new Map();
  const makeEl = (id, attrs = {}) => {
    const listeners = new Map();
    const classSet = new Set();
    const el = {
      id,
      hidden: false,
      disabled: false,
      checked: false,
      value: "",
      textContent: "",
      href: "",
      className: "",
      dataset: { ...(attrs.dataset || {}) },
      style: { getPropertyValue: () => "" },
      classList: {
        add: (c) => classSet.add(c),
        remove: (c) => classSet.delete(c),
        toggle: (c, force) => (force === undefined ? (classSet.has(c) ? classSet.delete(c) : classSet.add(c)) : force ? classSet.add(c) : classSet.delete(c)),
        contains: (c) => classSet.has(c)
      },
      focus: () => {},
      addEventListener: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      async trigger(ev, evObj = {}) {
        const fns = listeners.get(ev) || [];
        let last;
        for (const fn of fns) last = fn(evObj);
        return last;
      }
    };
    if (id) elements.set(id, el);
    return el;
  };

  for (const id of [
    "recovery-banner", "corrupt-banner", "corrupt-detail",
    "version-banner", "version-status-text", "version-detail-text",
    "version-update-btn", "version-release-link", "version-dismiss-btn",
    "version-check-btn", "version-check-dot", "version-check-label",
    "chk-repro", "chk-antibloat", "chk-confirm", "chk-dev-worktree", "chk-ext-review",
    "ext-review-box", "ext-legacy-hint", "ext-effort-wrap", "ext-custom-wrap",
    "inp-ext-custom", "btn-save-ext-custom",
    "chk-light-exec", "light-exec-box", "chk-plain",
    "chk-auto-check", "chk-auto-install", "lbl-summary", "toast"
  ]) {
    makeEl(id);
  }
  const verPill = makeEl("ver-pill");
  const reviewPreview = makeEl("", { dataset: { rule: "externalReviewEnabled" } });
  const reviewerBtns = ["codex", "auto", "orca", "custom"].map((v) => makeEl("", { dataset: { reviewer: v } }));
  const effortBtns = ["max", "default", "codex_63_ultra"].map((v) => makeEl("", { dataset: { effort: v } }));
  const lightModelBtns = ["flash", "flash_lite", "same_low"].map((v) => makeEl("", { dataset: { lightModel: v } }));
  const updateSourceBtns = ["auto", "official", "cn"].map((v) => makeEl("", { dataset: { updateSource: v } }));

  let backendSettings = {
    version: 5,
    reproBeforeFixEnabled: false,
    antiBloatGuardEnabled: false,
    confirmRequirementsEnabled: false,
    devWorktreeEnabled: false,
    externalReviewEnabled: true,
    externalReviewer: "custom",
    externalReviewEffort: "max",
    externalReviewerCustom: "旧偏好",
    lightExecutorEnabled: false,
    lightExecutorModel: "flash",
    plainExplainReminderEnabled: false,
    autoUpdateCheck: true,
    autoUpdateInstall: false,
    updateSource: "auto"
  };

  const settingsOrder = [];
  let mode = "queue";
  let failNextRepro = false;
  let failNextCustomReviewer = false;
  let failNextSettings409 = false;
  let delayNextSettingsMs = 0;
  let delayNextStateMs = 0;
  let stateAutoCheckRelease = undefined;
  let updateCallCount = 0;
  let pollFn = null;
  let colorScheme = "";
  let hostThemeVars = { "--surface-bg": "#1e1e1e" };
  let versionResp = { ok: true, status: "update", currentVersion: "5.0.0", latestVersion: "5.0.1", assetName: "agy-cmd-node-v5.0.1.zip", assetUrl: "https://github.com/zou172866/Antigravity-agy-cmd/releases/download/v5.0.1/agy-cmd-node-v5.0.1.zip", assetSha256: "a".repeat(64), manifestVerified: true };
  let updateResp = { ok: true, status: "updated", version: "5.0.1" };
  let firstSlowSettings = true;

  const settingsResponse = (autoCheckRelease) => ({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      version: "5.0.0",
      settings: { ...backendSettings },
      rulePreviews: { externalReviewEnabled: buildExternalReviewRule(backendSettings) },
      autoUpdateCheckEffective: backendSettings.autoUpdateCheck,
      autoUpdateInstallEffective: backendSettings.autoUpdateInstall,
      ...(autoCheckRelease !== undefined ? { autoCheckRelease } : {})
    })
  });

  const sidecarFetch = async (pathname, opts) => {
    const body = JSON.parse(opts?.body || "{}");
    if (mode === "throw" && pathname === "/api/version") {
      throw new Error("SDK disconnected");
    }
    if (mode === "truncated-json") {
      return { ok: true, status: 200, json: async () => { throw new SyntaxError("Unexpected end of JSON"); } };
    }
    if (mode === "corrupt-409" && (pathname === "/api/version" || pathname === "/api/update")) {
      return { ok: false, status: 409, json: async () => ({ ok: false, code: "SETTINGS_CORRUPT", error: "JSON syntax broken" }) };
    }
    if (pathname === "/api/state") {
      const snapshotRelease = stateAutoCheckRelease;
      if (delayNextStateMs > 0) {
        const ms = delayNextStateMs;
        delayNextStateMs = 0;
        await new Promise((r) => setTimeout(r, ms));
      }
      return settingsResponse(snapshotRelease);
    }
    if (pathname === "/api/settings") {
      if (firstSlowSettings && Object.hasOwn(body, "autoUpdateInstall")) {
        firstSlowSettings = false;
        await new Promise((r) => setTimeout(r, 45));
      } else if (delayNextSettingsMs > 0) {
        const ms = delayNextSettingsMs;
        delayNextSettingsMs = 0;
        await new Promise((r) => setTimeout(r, ms));
      }
      if (failNextSettings409) {
        failNextSettings409 = false;
        return { ok: false, status: 409, json: async () => ({ ok: false, code: "SETTINGS_CORRUPT", error: "settings broken" }) };
      }
      if (failNextCustomReviewer && body.externalReviewer === "custom" && !Object.hasOwn(body, "externalReviewerCustom")) {
        failNextCustomReviewer = false;
        return { ok: false, status: 503, json: async () => ({ ok: false, error: "settings lock timeout" }) };
      }
      if (typeof body.externalReviewerCustom === "string" && /[\t\r\n]/.test(body.externalReviewerCustom)) {
        return { ok: false, status: 400, json: async () => ({ ok: false, error: "自定义外审偏好不能包含换行或控制字符。" }) };
      }
      if (failNextRepro && Object.hasOwn(body, "reproBeforeFixEnabled")) {
        failNextRepro = false;
        return { ok: false, status: 500, json: async () => ({ ok: false, error: "disk error" }) };
      }
      settingsOrder.push({ ...body });
      backendSettings = { ...backendSettings, ...body };
      return settingsResponse();
    }
    if (pathname === "/api/version") {
      return { ok: true, status: 200, json: async () => versionResp };
    }
    if (pathname === "/api/update") {
      updateCallCount += 1;
      return { ok: true, status: 200, json: async () => updateResp };
    }
    return { ok: false, status: 404, json: async () => ({ ok: false }) };
  };

  const sandbox = {
    window: {
      sidecar: { fetch: sidecarFetch },
      addEventListener: () => {}
    },
    document: {
      hidden: false,
      activeElement: null,
      documentElement: {
        lang: "zh-CN",
        setAttribute: (k, v) => {
          if (k === "data-color-scheme") colorScheme = v;
        },
        style: { getPropertyValue: (k) => hostThemeVars[k] || "" }
      },
      getElementById: (id) => elements.get(id) || null,
      querySelector: (sel) => (sel === ".ver-pill" ? verPill : null),
      querySelectorAll: (sel) => {
        if (sel === "[data-rule]") return [reviewPreview];
        if (sel === "[data-reviewer]") return reviewerBtns;
        if (sel === "[data-effort]") return effortBtns;
        if (sel === "[data-light-model]") return lightModelBtns;
        if (sel === "[data-update-source]") return updateSourceBtns;
        return [];
      }
    },
    navigator: { language: "zh-CN" },
    getComputedStyle: () => ({ getPropertyValue: (k) => hostThemeVars[k] || "" }),
    requestAnimationFrame: (fn) => fn(),
    setTimeout,
    clearTimeout,
    setInterval: (fn) => {
      pollFn = fn;
      return 1;
    }
  };
  vm.runInNewContext(scriptCode, sandbox);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(colorScheme, "dark", "legacy --surface-bg dark host variable must activate dark theme");
  assert.equal(`[agy-cmd 外部跨模型协作与复核] ${reviewPreview.textContent}`, buildExternalReviewRule(backendSettings));
  assert.match(elements.get("lbl-summary").textContent, /已开启 1 \/ 7 个开关/);

  // 0. Toggling devWorktreeEnabled updates backend and 7-switch summary counter cleanly
  const chkDevWorktree = elements.get("chk-dev-worktree");
  chkDevWorktree.checked = true;
  await chkDevWorktree.trigger("change");
  assert.equal(backendSettings.devWorktreeEnabled, true);
  assert.match(elements.get("lbl-summary").textContent, /已开启 2 \/ 7 个开关/);
  chkDevWorktree.checked = false;
  await chkDevWorktree.trigger("change");
  assert.equal(backendSettings.devWorktreeEnabled, false);

  // 0b. Legacy claude channel shows compatibility hint & effort buttons; clicking empty custom hides hint in draft mode
  // Also verifies entering empty custom draft while an earlier reviewer save is in flight stays in draft mode
  backendSettings.externalReviewer = "claude";
  backendSettings.externalReviewerCustom = "";
  pollFn();
  await new Promise((r) => setTimeout(r, 10));
  const legacyHint = elements.get("ext-legacy-hint");
  assert.equal(legacyHint.hidden, false);
  assert.match(legacyHint.textContent, /Claude/);
  assert.equal(elements.get("ext-effort-wrap").hidden, false);
  delayNextSettingsMs = 25;
  const pSlowOrca = reviewerBtns.find((b) => b.dataset.reviewer === "orca").trigger("click");
  const customBtnInitial = reviewerBtns.find((b) => b.dataset.reviewer === "custom");
  const pDraftCheck = customBtnInitial.trigger("click");
  assert.equal(legacyHint.hidden, true, "custom draft mode must hide legacy reviewer hint");
  assert.equal(elements.get("ext-custom-wrap").hidden, false);
  assert.equal(elements.get("ext-effort-wrap").hidden, true);
  await Promise.all([pSlowOrca, pDraftCheck]);
  assert.equal(elements.get("ext-custom-wrap").hidden, false, "in-flight reviewer save must not kick user out of custom draft");
  assert.equal(legacyHint.hidden, true);
  // Restore custom saved state and clear settingsOrder before test 1
  backendSettings.externalReviewer = "custom";
  backendSettings.externalReviewerCustom = "旧偏好";
  pollFn();
  await new Promise((r) => setTimeout(r, 10));
  await customBtnInitial.trigger("click");
  settingsOrder.length = 0;

  // 1. Rapid ON -> OFF on autoUpdateInstall: serialized queue ensures backend ends FALSE
  const chkInstall = elements.get("chk-auto-install");
  chkInstall.checked = true;
  const p1 = chkInstall.trigger("change");
  chkInstall.checked = false;
  const p2 = chkInstall.trigger("change");
  await Promise.all([p1, p2]);
  assert.deepEqual(settingsOrder.map((x) => x.autoUpdateInstall), [true, false]);
  assert.equal(backendSettings.autoUpdateInstall, false);
  assert.equal(chkInstall.checked, false);
  assert.equal(chkInstall.disabled, false);

  // 1b. Interleaved save: autoUpdateInstall ON succeeds while queued reproBeforeFix fails -> UI retains ON
  // Also clicking unconfigured custom reviewer mid-save MUST NOT unlock chkInstall prematurely
  backendSettings.externalReviewerCustom = "";
  pollFn();
  await new Promise((r) => setTimeout(r, 10));
  delayNextSettingsMs = 30;
  failNextRepro = true;
  chkInstall.checked = true;
  const pInstallOk = chkInstall.trigger("change");
  const customBtn = reviewerBtns.find((b) => b.dataset.reviewer === "custom");
  const pCustomDraft = customBtn.trigger("click");
  assert.equal(chkInstall.disabled, true, "clicking custom reviewer mid-save must keep chkInstall disabled");
  const chkRepro = elements.get("chk-repro");
  chkRepro.checked = true;
  const pReproFail = chkRepro.trigger("change");
  await Promise.all([pInstallOk, pCustomDraft, pReproFail]);
  assert.equal(backendSettings.autoUpdateInstall, true);
  assert.equal(chkInstall.checked, true);
  assert.equal(chkRepro.checked, false);
  assert.equal(chkInstall.disabled, false);

  // 2. Unsaved custom input survives toggling another switch — including typing new draft while prior save is in flight
  const inpCustom = elements.get("inp-ext-custom");
  const btnSaveCustom = elements.get("btn-save-ext-custom");
  inpCustom.value = "正在提交的旧草稿";
  await inpCustom.trigger("input");
  delayNextSettingsMs = 25;
  const pSaveOld = btnSaveCustom.trigger("click");
  inpCustom.value = "提交期间继续输入的新草稿";
  await inpCustom.trigger("input");
  await pSaveOld;
  chkRepro.checked = true;
  await chkRepro.trigger("change");
  assert.equal(inpCustom.value, "提交期间继续输入的新草稿");
  assert.match(reviewPreview.textContent, /正在提交的旧草稿/);

  // 2b. Rapid B -> Orca -> Custom switch (both existing preference A and first-time empty preference) keeps Custom + B
  const orcaBtn = reviewerBtns.find((b) => b.dataset.reviewer === "orca");
  for (const [initReviewer, initCustom] of [["custom", "偏好A"], ["auto", ""]]) {
    backendSettings.externalReviewer = initReviewer;
    backendSettings.externalReviewerCustom = initCustom;
    pollFn();
    await new Promise((r) => setTimeout(r, 10));
    if (!initCustom) await customBtn.trigger("click");
    inpCustom.value = "偏好B";
    await inpCustom.trigger("input");
    delayNextSettingsMs = 30;
    const pSaveB = btnSaveCustom.trigger("click");
    const pOrca = orcaBtn.trigger("click");
    const pCustomBack = customBtn.trigger("click");
    await Promise.all([pSaveB, pOrca, pCustomBack]);
    assert.equal(backendSettings.externalReviewer, "custom", `init=${initReviewer} must land on custom`);
    assert.equal(backendSettings.externalReviewerCustom, "偏好B");
    assert.equal(inpCustom.value, "偏好B");
  }

  // 2c. Failed follow-up rolls UI back to saved Orca; queued new save cancels stale follow-up so failure toast survives
  backendSettings.externalReviewer = "auto";
  backendSettings.externalReviewerCustom = "";
  pollFn();
  await new Promise((r) => setTimeout(r, 10));
  await customBtn.trigger("click");
  inpCustom.value = "偏好B";
  await inpCustom.trigger("input");
  delayNextSettingsMs = 25;
  failNextCustomReviewer = true;
  const pFailFollowSave = btnSaveCustom.trigger("click");
  const pFailFollowOrca = orcaBtn.trigger("click");
  const pFailFollowCustom = customBtn.trigger("click");
  await Promise.all([pFailFollowSave, pFailFollowOrca, pFailFollowCustom]);
  assert.equal(backendSettings.externalReviewer, "orca");
  assert.equal(orcaBtn.classList.contains("active"), true, "failed follow-up must roll UI back to orca");
  assert.equal(customBtn.classList.contains("active"), false);

  backendSettings.externalReviewer = "auto";
  backendSettings.externalReviewerCustom = "";
  pollFn();
  await new Promise((r) => setTimeout(r, 10));
  await customBtn.trigger("click");
  inpCustom.value = "偏好B";
  await inpCustom.trigger("input");
  delayNextSettingsMs = 25;
  const pCancelB = btnSaveCustom.trigger("click");
  const pCancelOrca = orcaBtn.trigger("click");
  const pCancelCustom = customBtn.trigger("click");
  inpCustom.value = "bad\tval";
  await inpCustom.trigger("input");
  const pCancelC = btnSaveCustom.trigger("click");
  await Promise.all([pCancelB, pCancelOrca, pCancelCustom, pCancelC]);
  assert.equal(backendSettings.externalReviewer, "orca", "cancelled follow-up must not overwrite failed save");
  assert.equal(backendSettings.externalReviewerCustom, "偏好B");
  assert.match(elements.get("toast").textContent, /保存失败/);

  // 3. After update to 5.0.1, checking again for 5.0.2 resets updated state (no false "已安全更新至 v5.0.2")
  const btnCheck = elements.get("version-check-btn");
  const btnUpdate = elements.get("version-update-btn");
  await btnCheck.trigger("click");
  await btnUpdate.trigger("click");
  assert.match(elements.get("version-status-text").textContent, /已安全更新至 v5\.0\.1/);
  versionResp = { ...versionResp, latestVersion: "5.0.2", assetName: "agy-cmd-node-v5.0.2.zip", assetUrl: "https://github.com/zou172866/Antigravity-agy-cmd/releases/download/v5.0.2/agy-cmd-node-v5.0.2.zip" };
  await btnCheck.trigger("click");
  assert.match(elements.get("version-status-text").textContent, /发现新版本.*v5\.0\.2/);

  // 3b. Manual check found 5.0.2, then backend /api/state confirms current (autoCheckRelease: null) -> clears stale banner/button
  stateAutoCheckRelease = null;
  pollFn();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(elements.get("version-banner").hidden, true);
  const updatesBefore = updateCallCount;
  versionResp = { ok: true, status: "current", currentVersion: "5.0.0" };
  await btnUpdate.trigger("click");
  assert.equal(updateCallCount, updatesBefore, "stale update button must re-check instead of posting old version");
  stateAutoCheckRelease = undefined;

  // 3c. Stale in-flight poll or failed 409 settings save MUST NOT revive old update banner OR hide corruptBanner
  const staleRel = { ok: true, status: "update", currentVersion: "5.0.0", latestVersion: "5.0.1", assetName: "agy-cmd-node-v5.0.1.zip", assetUrl: "https://github.com/zou172866/Antigravity-agy-cmd/releases/download/v5.0.1/agy-cmd-node-v5.0.1.zip", assetSha256: "a".repeat(64), manifestVerified: true };
  stateAutoCheckRelease = staleRel;
  pollFn();
  await new Promise((r) => setTimeout(r, 10));
  assert.match(elements.get("version-status-text").textContent, /v5\.0\.1/);
  // Start slow poll carrying stale 5.0.1, then run manual check confirming current before slow poll resolves
  delayNextStateMs = 35;
  pollFn();
  versionResp = { ok: true, status: "current", currentVersion: "5.0.0" };
  await btnCheck.trigger("click");
  await new Promise((r) => setTimeout(r, 45));
  assert.match(elements.get("version-status-text").textContent, /当前已是最新版本/);
  // Now fail settings save with 409 -> corruptBanner stays visible AND stale 5.0.1 does NOT reappear
  failNextSettings409 = true;
  chkRepro.checked = false;
  await chkRepro.trigger("change");
  assert.equal(elements.get("corrupt-banner").hidden, false);
  assert.doesNotMatch(elements.get("version-status-text").textContent, /发现新版本.*v5\.0\.1/);
  stateAutoCheckRelease = undefined;

  // 4. Truncated HTTP 200 JSON surfaces errors cleanly for settings, version check, and update
  versionResp = { ok: true, status: "update", currentVersion: "5.0.0", latestVersion: "5.0.2", assetName: "agy-cmd-node-v5.0.2.zip", assetUrl: "https://github.com/zou172866/Antigravity-agy-cmd/releases/download/v5.0.2/agy-cmd-node-v5.0.2.zip", assetSha256: "a".repeat(64), manifestVerified: true };
  await btnCheck.trigger("click");
  mode = "truncated-json";
  chkRepro.checked = false;
  await chkRepro.trigger("change");
  assert.match(elements.get("toast").textContent, /保存失败/);
  assert.doesNotMatch(elements.get("toast").textContent, /设置已保存/);
  await btnUpdate.trigger("click");
  assert.match(elements.get("version-status-text").textContent, /更新失败/);
  await btnCheck.trigger("click");
  assert.match(elements.get("version-status-text").textContent, /检查更新失败/);

  // 5. HTTP 409 SETTINGS_CORRUPT shows corruptBanner without falsely reporting a GitHub network error
  mode = "corrupt-409";
  await btnCheck.trigger("click");
  assert.equal(elements.get("corrupt-banner").hidden, false);
  assert.doesNotMatch(elements.get("version-detail-text").textContent, /GitHub/);
  assert.match(elements.get("version-detail-text").textContent, /settings\.v5\.json/);

  // 6. Fetch exception recovers button disabled state cleanly via finally
  mode = "throw";
  await btnCheck.trigger("click");
  assert.equal(btnCheck.disabled, false);
  assert.match(elements.get("version-status-text").textContent, /检查更新失败/);
});

test("Windows windowsHide compat routes: passes windowsHide: true, validates args, caches metadata", async () => {
  const calls = [];
  const execFileStub = (file, args, opts, cb) => {
    calls.push({ file, args, opts });
    cb(null, JSON.stringify({ ok: true, id: args[args.length - 1] }));
  };

  const out = await runSidecarAgentApi(["get-conversation-metadata", "conv-1"], {
    env: { ANTIGRAVITY_AGENTAPI_EXE: "C:\\antigravity\\agy.exe" },
    execFileFn: execFileStub
  });
  assert.equal(out.ok, true);
  assert.equal(calls[0].opts.windowsHide, true);
  assert.deepEqual(calls[0].args, ["agentapi", "get-conversation-metadata", "conv-1"]);

  const registered = new Map();
  const fakeApp = { api: (p, fn) => registered.set(p, fn) };
  const handlers = installSafeSidecarAgentRoutes(fakeApp, { execFileFn: execFileStub });
  assert.equal(registered.has(SIDECAR_METADATA_ROUTE), true);
  assert.equal(registered.has(SIDECAR_SEND_MESSAGE_ROUTE), true);
  assert.equal(registered.has(SIDECAR_NEW_CONVERSATION_ROUTE), true);

  // Rejects bad conversationId / message / model with 400
  const badMeta = await handlers.getConversationMetadata({ conversationId: "-bad" });
  assert.equal(badMeta.status, 400);
  const badSend = await handlers.sendMessage({ conversationId: "c1", message: "   " });
  assert.equal(badSend.status, 400);
  const badNew = await handlers.newConversation({ message: "hi", model: "--inject" });
  assert.equal(badNew.status, 400);

  // Metadata caching deduplicates repeat lookups
  let execCount = 0;
  const cachedHandlers = createSafeSidecarAgentHandlers({
    execFn: async () => {
      execCount += 1;
      return { title: "Demo" };
    }
  });
  const m1 = await cachedHandlers.getConversationMetadata({ conversationId: "conv-cache" });
  const m2 = await cachedHandlers.getConversationMetadata({ conversationId: "conv-cache" });
  assert.deepEqual(m1, { title: "Demo" });
  assert.deepEqual(m2, { title: "Demo" });
  assert.equal(execCount, 1);
});

test("host-liveness guard & clean shutdown: grace window, prior alive, confirm count, and busy wait", async () => {
  assert.equal(HOST_LIVENESS_VERSION, 2);
  assert.deepEqual(parseLoopbackPort("127.0.0.1:43210"), { host: "127.0.0.1", port: 43210 });
  assert.equal(parseLoopbackPort("192.168.1.5:43210"), null);

  let nowMs = 1000;
  let ppidAlive = true;
  let portFree = false;
  let triggeredReason = "";
  const intervalFns = [];

  const guard = createHostLivenessGuard({
    ppid: 99999,
    lsAddress: "127.0.0.1:45678",
    graceMs: 1000,
    confirmCount: 2,
    isPidAlive: () => ppidAlive,
    probePortFree: () => portFree,
    onHostGone: (r) => {
      triggeredReason = r;
    },
    now: () => nowMs,
    setIntervalFn: (fn) => {
      intervalFns.push(fn);
      return intervalFns.length;
    },
    clearIntervalFn: () => {}
  });

  guard.start();
  assert.equal(guard.state().seenAlive, true);
  // During grace window, dead PPID does not fire
  ppidAlive = false;
  nowMs = 1500;
  intervalFns[0]();
  intervalFns[0]();
  assert.equal(triggeredReason, "");

  // Past grace window, 2 consecutive dead confirmations fire onHostGone once
  nowMs = 2500;
  intervalFns[0]();
  assert.equal(triggeredReason, "");
  intervalFns[0]();
  assert.match(triggeredReason, /^ppid_gone:/);

  // createCleanShutdown waits until isBusy flips false
  let busy = true;
  let closed = false;
  let exitCode = null;
  const shutdown = createCleanShutdown({
    isBusy: () => busy,
    onClose: async () => {
      closed = true;
    },
    exit: (c) => {
      exitCode = c;
    },
    pollIntervalMs: 5,
    maxWaitMs: 500
  });
  setTimeout(() => {
    busy = false;
  }, 15);
  await shutdown(0);
  assert.equal(closed, true);
  assert.equal(exitCode, 0);
});

test("Boot recovery (server.mjs): restores interrupted update from sibling journal before runtime load", async () => {
  const parent = makeTmpDir("agy-cmd-v5-boot-");
  const root = path.join(parent, "agy-cmd");
  const workDirName = ".agy-cmd-update-bootcheck";
  const workDir = path.join(parent, workDirName);
  try {
    fs.mkdirSync(path.join(root, "sidecars", "panel"), { recursive: true });
    fs.mkdirSync(path.join(workDir, "next", "sidecars", "panel"), { recursive: true });
    fs.mkdirSync(path.join(workDir, "backup", "prev", "sidecars", "panel"), { recursive: true });

    fs.writeFileSync(path.join(root, "plugin.json"), JSON.stringify({ name: "agy-cmd", version: "5.0.1" }) + "\n");
    fs.writeFileSync(path.join(root, "sidecars", "panel", "server.mjs"), "// new\n");
    fs.writeFileSync(path.join(workDir, "backup", "prev", "plugin.json"), JSON.stringify({ name: "agy-cmd", version: "5.0.0" }) + "\n");
    fs.writeFileSync(path.join(workDir, "backup", "prev", "sidecars", "panel", "server.mjs"), "// old\n");

    const token = "deadbeef12345678";
    fs.writeFileSync(
      path.join(workDir, UPDATE_JOURNAL_NAME),
      JSON.stringify({
        schemaVersion: 2,
        token,
        previousVersion: "5.0.0",
        targetVersion: "5.0.1",
        freshInstall: false,
        orderedInstall: ["sidecars/panel/server.mjs", "plugin.json"],
        preexistingPaths: ["sidecars/panel/server.mjs", "plugin.json"],
        obsoleteFiles: []
      }) + "\n"
    );
    fs.writeFileSync(
      path.join(root, UPDATE_MARKER_NAME),
      JSON.stringify({
        schemaVersion: 2,
        pid: 999999,
        token,
        phase: "replacing",
        startedAt: Date.now() - 1000,
        workDirName,
        journalFile: UPDATE_JOURNAL_NAME
      }) + "\n"
    );

    const rec = await recoverInterruptedUpdateBootstrap(root, { pidAlive: () => false });
    assert.equal(rec.status, "recovered");
    assert.equal(rec.restoredVersion, "5.0.0");
    assert.equal(rec.serverEntryChanged, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, "plugin.json"), "utf8")).version, "5.0.0");
    assert.equal(fs.existsSync(path.join(root, UPDATE_MARKER_NAME)), false);
    assert.equal(fs.existsSync(workDir), false);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
