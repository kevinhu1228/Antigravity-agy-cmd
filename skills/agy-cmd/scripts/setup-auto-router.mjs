#!/usr/bin/env node
/**
 * agy-cmd v5 thin pure-Node CLI:
 *   --install  Install/upgrade plugin bundle with 4 safety guards & .bak rollback
 *   --remove   Disable plugin in config.json (never deletes settings files)
 *   --status   Show plugin install state and current settings.v5.json
 *   opt-in switches & update preferences (single-source via hooks/lib/settings.mjs)
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeFileAtomic } from "../../../hooks/lib/fs-atomic.mjs";
import {
  isDirectRun,
  isPathInsideOrEqual,
  isSameFilePath,
  PLUGIN_NAME,
  resolveConfigDir,
  resolvePluginRootDir,
  resolveStateDir
} from "../../../hooks/lib/paths.mjs";
import {
  readSettings,
  updateSettings,
  validateAndApplySettingsPatch
} from "../../../hooks/lib/settings.mjs";
import {
  BUNDLE_MANIFEST,
  isValidHooksManifest,
  preservePinnedNodeCommand,
  renderPinnedHooksManifest
} from "../../../sidecars/panel/version-update.mjs";

const SELF_SOURCE_ROOT = resolvePluginRootDir();
const MIN_NODE_MAJOR = 20;
const EXPLICIT_BUNDLE_FILES = Object.freeze(
  Array.from(new Set([...BUNDLE_MANIFEST.bundleRootFiles, ...BUNDLE_MANIFEST.requiredFiles])).sort()
);

export class InstallSafetyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "InstallSafetyError";
    this.code = code;
  }
}

function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

function readJsonOrNull(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

/**
 * Shared config.json safety preflight: refuse overwriting symlinked, non-regular,
 * or corrupted config.json files so existing user settings/plugins are never lost.
 */
function readConfigForMutation(configDir) {
  const cfgPath = path.join(configDir, "config.json");
  const st = lstatOrNull(cfgPath);
  if (!st) {
    return { cfgPath, data: {} };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new InstallSafetyError(
      "UNSAFE_CONFIG_FILE",
      `配置文件 ${cfgPath} 是符号链接或非普通文件，为避免丢失原有配置已中止操作。`
    );
  }
  let data;
  try {
    data = JSON.parse(fs.readFileSync(cfgPath, "utf8").replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new InstallSafetyError(
      "CORRUPT_CONFIG_FILE",
      `无法解析 ${cfgPath}（已中止以防损坏配置）：${err.message}`
    );
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new InstallSafetyError("CORRUPT_CONFIG_FILE", `${cfgPath} 根节点必须是 JSON 对象。`);
  }
  return { cfgPath, data };
}

/**
 * 4 mandatory high-risk install safety guards (zero mutation before all 4 pass):
 *   1. Target directory must not exist, be empty, or contain `plugin.json` with `name === "agy-cmd"`.
 *   2. `stateDir` must NOT reside inside `targetDir`.
 *   3. Refuse `.git` source checkouts and host-managed (`installedFrom`) plugin slots (plus unsafe `config.json`).
 *   4. Require local Node.js >= 20.
 */
export function assertInstallSafety({
  targetDir,
  configDir,
  stateDir,
  nodeVersion = process.versions.node,
  homeDir = os.homedir()
}) {
  const major = Number.parseInt(String(nodeVersion || "").split(".")[0], 10);
  if (!Number.isInteger(major) || major < MIN_NODE_MAJOR) {
    throw new InstallSafetyError(
      "NODE_TOO_OLD",
      `需要 Node.js >= ${MIN_NODE_MAJOR}（当前检测到 ${nodeVersion || "unknown"}）。`
    );
  }

  const resolvedTarget = path.resolve(targetDir);
  const fsRoot = path.parse(resolvedTarget).root;
  if (isSameFilePath(resolvedTarget, fsRoot) || (homeDir && isSameFilePath(resolvedTarget, homeDir))) {
    throw new InstallSafetyError("UNSAFE_TARGET", `拒绝操作根目录或用户主目录：${resolvedTarget}`);
  }

  if (stateDir && isPathInsideOrEqual(resolvedTarget, stateDir)) {
    throw new InstallSafetyError(
      "STATE_INSIDE_PLUGIN",
      `状态目录 (${path.resolve(stateDir)}) 位于插件目录 (${resolvedTarget}) 内，已拒绝覆盖以保护用户配置。`
    );
  }

  if (configDir && isPathInsideOrEqual(resolvedTarget, configDir)) {
    throw new InstallSafetyError(
      "CONFIG_INSIDE_PLUGIN",
      `配置目录 (${path.resolve(configDir)}) 位于插件目录 (${resolvedTarget}) 内或重合，已拒绝覆盖以保护宿主配置。`
    );
  }

  const { data: cfgObj } = readConfigForMutation(configDir);
  if (cfgObj?.plugins?.[PLUGIN_NAME]?.installedFrom) {
    throw new InstallSafetyError(
      "MANAGED_BY_HOST",
      `检测到 ${PLUGIN_NAME} 由插件管理器托管（installedFrom），请直接通过 Antigravity 插件管理器更新。`
    );
  }

  const targetSt = lstatOrNull(resolvedTarget);
  if (targetSt) {
    if (targetSt.isSymbolicLink() || !targetSt.isDirectory()) {
      throw new InstallSafetyError("UNSAFE_TARGET", `目标路径不是普通目录：${resolvedTarget}`);
    }
    if (lstatOrNull(path.join(resolvedTarget, ".git"))) {
      throw new InstallSafetyError("GIT_CHECKOUT", `目标目录包含 .git，拒绝覆盖源码仓库：${resolvedTarget}`);
    }
    const entries = fs.readdirSync(resolvedTarget);
    if (entries.length > 0) {
      const mPath = path.join(resolvedTarget, "plugin.json");
      const mSt = lstatOrNull(mPath);
      const manifest = mSt?.isFile() && !mSt.isSymbolicLink() ? readJsonOrNull(mPath) : null;
      if (manifest?.name !== PLUGIN_NAME) {
        throw new InstallSafetyError(
          "FOREIGN_NON_EMPTY_DIR",
          `目标目录非空且不是 ${PLUGIN_NAME} 插件目录（缺少 name="${PLUGIN_NAME}" 的 plugin.json）：${resolvedTarget}`
        );
      }
    }
  }

  const isStandardSlot =
    path.basename(resolvedTarget).toLowerCase() === PLUGIN_NAME &&
    path.basename(path.dirname(resolvedTarget)).toLowerCase() === "plugins";
  if (!isStandardSlot) {
    for (let dir = path.dirname(resolvedTarget); ; dir = path.dirname(dir)) {
      if ((homeDir && isSameFilePath(dir, homeDir)) || isSameFilePath(dir, fsRoot)) break;
      if (lstatOrNull(path.join(dir, ".git"))) {
        throw new InstallSafetyError("GIT_CHECKOUT", `目标目录位于 Git 仓库 (${dir}) 内，已中止覆盖安装。`);
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
    }
  }
}

function setPluginEnabled(configDir, enabled, { preserveExisting = false } = {}) {
  const { cfgPath, data } = readConfigForMutation(configDir);
  if (!data.plugins || typeof data.plugins !== "object" || Array.isArray(data.plugins)) {
    data.plugins = {};
  }
  const existing =
    data.plugins[PLUGIN_NAME] && typeof data.plugins[PLUGIN_NAME] === "object" && !Array.isArray(data.plugins[PLUGIN_NAME])
      ? { ...data.plugins[PLUGIN_NAME] }
      : {};
  if (!preserveExisting || typeof existing.enabled !== "boolean") {
    existing.enabled = Boolean(enabled);
  }
  data.plugins[PLUGIN_NAME] = existing;
  writeFileAtomic(cfgPath, JSON.stringify(data, null, 2) + "\n", { label: "config.json" });
  return { configPath: cfgPath, enabled: existing.enabled };
}

function copyAndVerifyStage(sourceRoot, stageDir, targetDir, { existingSidecar = null, platform = process.platform } = {}) {
  fs.mkdirSync(stageDir, { recursive: true });

  for (const rel of EXPLICIT_BUNDLE_FILES) {
    const src = path.join(sourceRoot, rel);
    const st = lstatOrNull(src);
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size === 0) {
      if (BUNDLE_MANIFEST.requiredFiles.includes(rel)) {
        throw new InstallSafetyError("INCOMPLETE_SOURCE", `安装源缺少或损坏必需文件：${rel}`);
      }
      continue;
    }
    let bytes = fs.readFileSync(src);
    if (rel === "hooks.json") {
      let parsedHooks = null;
      try {
        parsedHooks = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));
      } catch {}
      if (!isValidHooksManifest(parsedHooks)) {
        throw new InstallSafetyError("INCOMPLETE_SOURCE", "安装源 hooks.json 无效或包含多余钩子。");
      }
      bytes = renderPinnedHooksManifest(bytes, path.resolve(targetDir), { platform });
    } else if (rel === "sidecars/panel/sidecar.json" && existingSidecar) {
      bytes = preservePinnedNodeCommand(bytes, existingSidecar);
    }
    const dst = path.join(stageDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, bytes);
    if (process.platform !== "win32" && (rel.endsWith(".sh") || (bytes[0] === 0x23 && bytes[1] === 0x21))) {
      try {
        fs.chmodSync(dst, 0o755);
      } catch {}
    }
  }

  // Final pre-swap completeness check on staged directory before mutating targetDir
  const stagedManifest = readJsonOrNull(path.join(stageDir, "plugin.json"));
  if (stagedManifest?.name !== PLUGIN_NAME) {
    throw new InstallSafetyError("INCOMPLETE_SOURCE", `安装源 plugin.json 无效或 name 不是 ${PLUGIN_NAME}。`);
  }
  for (const rel of BUNDLE_MANIFEST.requiredFiles) {
    const st = lstatOrNull(path.join(stageDir, rel));
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size === 0) {
      throw new InstallSafetyError("INCOMPLETE_SOURCE", `暂存目录缺少必需运行文件：${rel}`);
    }
  }

  // Preserve user-authored rules/*.local.md from existing target directory if present.
  const oldRulesDir = path.join(targetDir, "rules");
  if (lstatOrNull(oldRulesDir)?.isDirectory()) {
    for (const name of fs.readdirSync(oldRulesDir)) {
      if (!name.toLowerCase().endsWith(".local.md")) continue;
      const srcLocal = path.join(oldRulesDir, name);
      if (lstatOrNull(srcLocal)?.isFile()) {
        const dstLocal = path.join(stageDir, "rules", name);
        fs.mkdirSync(path.dirname(dstLocal), { recursive: true });
        fs.copyFileSync(srcLocal, dstLocal);
      }
    }
  }
}

export function installPlugin({
  sourceRoot = SELF_SOURCE_ROOT,
  configDir = resolveConfigDir(process.env),
  targetDir = path.join(configDir, "plugins", PLUGIN_NAME),
  stateDir = resolveStateDir(process.env),
  nodeVersion = process.versions.node,
  homeDir = os.homedir(),
  renameFn = fs.renameSync,
  removeBackupFn = (dir) => fs.rmSync(dir, { recursive: true, force: true }),
  platform = process.platform
} = {}) {
  const resolvedSource = path.resolve(sourceRoot);
  const resolvedTarget = path.resolve(targetDir);
  const resolvedConfig = path.resolve(configDir);

  if (!lstatOrNull(path.join(resolvedSource, "plugin.json"))?.isFile()) {
    throw new InstallSafetyError("INCOMPLETE_SOURCE", `源目录缺少 plugin.json：${resolvedSource}`);
  }

  assertInstallSafety({
    targetDir: resolvedTarget,
    configDir: resolvedConfig,
    stateDir,
    nodeVersion,
    homeDir
  });

  const sameDir = isSameFilePath(resolvedSource, resolvedTarget);
  if (sameDir) {
    const reg = setPluginEnabled(resolvedConfig, true, { preserveExisting: true });
    return {
      ok: true,
      targetDir: resolvedTarget,
      configPath: reg.configPath,
      enabled: reg.enabled,
      version: readJsonOrNull(path.join(resolvedTarget, "plugin.json"))?.version || ""
    };
  }

  const parentDir = path.dirname(resolvedTarget);
  fs.mkdirSync(parentDir, { recursive: true });
  const suffix = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const stageDir = path.join(parentDir, `.${PLUGIN_NAME}-stage-${suffix}`);
  const backupDir = path.join(parentDir, `.${PLUGIN_NAME}-${suffix}.bak`);
  const existingSidecar = readJsonOrNull(path.join(resolvedTarget, "sidecars", "panel", "sidecar.json"));

  let movedOldToBackup = false;
  let movedStageToTarget = false;
  let reg;
  try {
    copyAndVerifyStage(resolvedSource, stageDir, resolvedTarget, { existingSidecar, platform });
    if (lstatOrNull(resolvedTarget)) {
      renameFn(resolvedTarget, backupDir);
      movedOldToBackup = true;
    }
    renameFn(stageDir, resolvedTarget);
    movedStageToTarget = true;

    reg = setPluginEnabled(resolvedConfig, true, { preserveExisting: true });
  } catch (err) {
    if (movedStageToTarget) {
      try {
        fs.rmSync(resolvedTarget, { recursive: true, force: true });
      } catch {}
    }
    if (movedOldToBackup && !lstatOrNull(resolvedTarget) && lstatOrNull(backupDir)) {
      try {
        fs.renameSync(backupDir, resolvedTarget);
      } catch {}
    }
    fs.rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }

  // Post-commit backup cleanup MUST live outside the rollback try/catch so a transient
  // cleanup failure (e.g. EBUSY) never destroys the already-committed new installation.
  let backupCleanupWarning = "";
  if (movedOldToBackup) {
    try {
      removeBackupFn(backupDir);
    } catch (err) {
      backupCleanupWarning = `新版已安装生效，但旧备份目录清理失败（可手动删除 ${backupDir}）：${err?.message || err}`;
    }
  }

  return {
    ok: true,
    targetDir: resolvedTarget,
    configPath: reg.configPath,
    enabled: reg.enabled,
    version: readJsonOrNull(path.join(resolvedTarget, "plugin.json"))?.version || "",
    ...(backupCleanupWarning ? { backupCleanupWarning } : {})
  };
}

export function removePlugin({ configDir = resolveConfigDir(process.env) } = {}) {
  const reg = setPluginEnabled(path.resolve(configDir), false, { preserveExisting: false });
  return { ok: true, configPath: reg.configPath, enabled: reg.enabled };
}

export function getPluginStatus({
  configDir = resolveConfigDir(process.env),
  targetDir = path.join(configDir, "plugins", PLUGIN_NAME),
  stateDir = resolveStateDir(process.env)
} = {}) {
  const resolvedTarget = path.resolve(targetDir);
  const manifest = readJsonOrNull(path.join(resolvedTarget, "plugin.json"));
  const cfg = readJsonOrNull(path.join(configDir, "config.json"));
  const entry = cfg?.plugins?.[PLUGIN_NAME];
  const enabled = typeof entry?.enabled === "boolean" ? entry.enabled : true;
  const rulesPath = path.join(resolvedTarget, "rules", "AGENTS.md");
  const settings = readSettings(stateDir, { strict: true });
  return {
    ok: true,
    installed: manifest?.name === PLUGIN_NAME,
    version: manifest?.version || "",
    enabled,
    targetDir: resolvedTarget,
    stateDir: path.resolve(stateDir),
    hasRules: Boolean(lstatOrNull(rulesPath)?.isFile()),
    hasHooks: Boolean(lstatOrNull(path.join(resolvedTarget, "hooks.json"))?.isFile()),
    hasSidecar: Boolean(lstatOrNull(path.join(resolvedTarget, "sidecars", "panel", "sidecar.json"))?.isFile()),
    settings
  };
}

const ON_OFF_FLAGS = new Map([
  ["--repro-before-fix", "reproBeforeFixEnabled"],
  ["--anti-bloat-guard", "antiBloatGuardEnabled"],
  ["--confirm-requirements", "confirmRequirementsEnabled"],
  ["--dev-worktree", "devWorktreeEnabled"],
  ["--external-review", "externalReviewEnabled"],
  ["--light-executor", "lightExecutorEnabled"],
  ["--plain-explain", "plainExplainReminderEnabled"],
  ["--auto-update-check", "autoUpdateCheck"],
  ["--auto-update-install", "autoUpdateInstall"]
]);

const VALUE_FLAGS = new Map([
  ["--external-reviewer", "externalReviewer"],
  ["--external-review-effort", "externalReviewEffort"],
  ["--external-reviewer-custom", "externalReviewerCustom"],
  ["--light-executor-model", "lightExecutorModel"],
  ["--update-source", "updateSource"]
]);

function parseOnOff(flag, raw) {
  const v = String(raw || "").trim().toLowerCase();
  if (v === "on" || v === "true" || v === "1") return true;
  if (v === "off" || v === "false" || v === "0") return false;
  throw new Error(`参数 ${flag} 仅支持 on 或 off（收到：${raw}）`);
}

function printHelp() {
  console.log(`agy-cmd v5 CLI (Node.js >= 20)

用法:
  node skills/agy-cmd/scripts/setup-auto-router.mjs [选项]

主要动作（互斥）:
  --install                          安装或升级插件并注册到 config.json（保留原 enabled 状态）
  --status                           查看插件状态与当前 settings.v5.json 配置
  --remove                           在 config.json 停用插件（不删除用户配置文件）
  --json                             以 JSON 格式输出结果

7 个开关与更新选项:
  --repro-before-fix <on|off>        缺陷先复现
  --anti-bloat-guard <on|off>        反过度设计
  --confirm-requirements <on|off>    动工前先复述需求
  --dev-worktree <on|off>            开发自动建工作树（纯 Git worktree）
  --external-review <on|off>         外部跨模型协作与复核
  --external-reviewer <codex|auto|orca|custom>  （兼容旧值 claude）
  --external-review-effort <max|default|codex_63_ultra>
  --external-reviewer-custom <文本>  自定义外审偏好（≤160字，无控制字符）
  --light-executor <on|off>          强规划 · 轻执行
  --light-executor-model <flash|flash_lite|same_low>
  --plain-explain <on|off>           最终回复用大白话
  --auto-update-check <on|off>       后台定时检查更新
  --auto-update-install <on|off>     同主版静默自动安装
  --update-source <auto|official|cn> 更新源

路径覆盖（可选）:
  --config-dir <目录>  --plugin-dir <目录>  --state-dir <目录>`);
}

export function runCli(argv = process.argv.slice(2), env = process.env) {
  let action = "";
  let asJson = false;
  let configDir = resolveConfigDir(env);
  let targetDir = "";
  let stateDir = resolveStateDir(env);
  const patch = {};

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === "--help" || tok === "-h") {
      printHelp();
      return { ok: true, help: true };
    }
    if (tok === "--json") {
      asJson = true;
      continue;
    }
    if (tok === "--install" || tok === "--remove" || tok === "--status") {
      if (action && action !== tok) {
        throw new Error(`动作参数冲突：不能同时指定 ${action} 与 ${tok}。`);
      }
      action = tok;
      continue;
    }
    if (tok === "--config-dir" || tok === "--plugin-dir" || tok === "--state-dir") {
      const val = argv[++i];
      if (!val || val.startsWith("--")) throw new Error(`参数 ${tok} 缺少目录值。`);
      if (tok === "--config-dir") configDir = path.resolve(val);
      else if (tok === "--plugin-dir") targetDir = path.resolve(val);
      else stateDir = path.resolve(val);
      continue;
    }
    if (ON_OFF_FLAGS.has(tok)) {
      const val = argv[++i];
      if (val === undefined) throw new Error(`参数 ${tok} 缺少 on|off 值。`);
      patch[ON_OFF_FLAGS.get(tok)] = parseOnOff(tok, val);
      continue;
    }
    if (VALUE_FLAGS.has(tok)) {
      const val = argv[++i];
      if (val === undefined) throw new Error(`参数 ${tok} 缺少参数值。`);
      patch[VALUE_FLAGS.get(tok)] = val;
      continue;
    }
    throw new Error(`不支持的参数：${tok}（v5 已移除旧版重型参数，请运行 --help 查看支持项）`);
  }

  const effectiveTarget = targetDir || path.join(configDir, "plugins", PLUGIN_NAME);
  const hasPatch = Object.keys(patch).length > 0;
  if (!action && !hasPatch) {
    action = "--status";
  }

  // Validate settings patch BEFORE mutating plugin files on --install.
  if (hasPatch) {
    const current = readSettings(stateDir, { strict: true });
    validateAndApplySettingsPatch(current, patch);
  }

  let result;
  if (action === "--install") {
    result = installPlugin({ configDir, targetDir: effectiveTarget, stateDir });
    if (hasPatch) {
      result.settings = updateSettings(stateDir, patch);
    }
  } else if (action === "--remove") {
    result = removePlugin({ configDir });
  } else if (hasPatch) {
    const settings = updateSettings(stateDir, patch);
    result = { ok: true, stateDir: path.resolve(stateDir), settings };
  } else {
    result = getPluginStatus({ configDir, targetDir: effectiveTarget, stateDir });
  }

  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else if (action === "--install") {
    console.log(`[agy-cmd] 已安装 v${result.version} 至 ${result.targetDir}（enabled=${result.enabled}）。`);
    if (result.backupCleanupWarning) {
      console.warn(`[agy-cmd] 注意：${result.backupCleanupWarning}`);
    }
    console.log("[agy-cmd] 请重启 Antigravity 生效，右侧【agy-cmd 自动路由】面板可按需开启工程规则开关。");
  } else if (action === "--remove") {
    console.log(`[agy-cmd] 已在 ${result.configPath} 停用插件（原有配置未删除）。`);
  } else if (hasPatch) {
    console.log(`[agy-cmd] 已更新配置：${path.join(result.stateDir, "settings.v5.json")}`);
  } else {
    console.log(`[agy-cmd] installed=${result.installed} version=${result.version || "-"} enabled=${result.enabled}`);
    console.log(`[agy-cmd] pluginDir=${result.targetDir}`);
    console.log(`[agy-cmd] stateDir=${result.stateDir}`);
    console.log(JSON.stringify(result.settings, null, 2));
  }
  return result;
}

if (isDirectRun(import.meta.url)) {
  try {
    runCli();
  } catch (err) {
    console.error(`ERROR: ${err?.message || err}`);
    process.exit(1);
  }
}
