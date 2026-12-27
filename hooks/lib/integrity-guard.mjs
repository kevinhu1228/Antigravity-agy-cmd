/**
 * Deterministic Anti-Shortcut & Delivery Integrity Guardrail Engine:
 * - PreToolUse test/config tampering & red-phase test-file lock (new / append / overwrite aware)
 * - Fake-green & filtered-subset test command detection
 * - Production executable stub & plain-TODO comment delta detection + bounded Stop disk re-check
 * - Host-verified Ground Truth prompt injection (both flat & Subagents[] payloads, anti-spoofing)
 * - Strict research blind-review Verdict parser with contradictory-pass protection
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  decodeQuotedScalar,
  isDowngradedLightModel,
  nonEmptyString,
  normalizeSubagentRole,
  parseMaybeJson,
  sanitizeSnippet
} from "./common.mjs";
import {
  hasVerifyCommand,
  isReadOnlyInspectCommand,
  parseStrictAndChain,
  splitChainedCommands,
  splitTopLevelByDelims,
  stripLeadingCdAndRedirect,
  stripQuotedShellArgs,
  unwrapSubshellCommands
} from "./command-intent.mjs";
import {
  allowsTestWeakening,
  analyzeSkipMarkers,
  canonicalTestFileKey,
  computeSkipTokenDeltas,
  countEffectiveAssertions,
  countPatternMatchesInText,
  DEAD_BRANCH_GUARD_RE,
  decoded,
  EXAMPLE,
  extractWholeFileEdit,
  inside,
  isPurelyAdditiveNewTestWithConditionalSkip,
  isTestFilePath,
  maskCodeForAudit,
  matchAppliedFileEntries,
  normalizeRelativeAuditPath,
  pathKey,
  SKIP_OPT_FALSE_RE,
  SKIP_OPT_TRUE_RE,
  SOURCE,
  sourceText,
  TAUTOLOGY_ASSERT_RE,
  TEST_ASSERTION_RE,
  TEST_CASE_DECL_RE,
  THROW_REJECT_ASSERT_RE,
  validateNewTestConditionalSlice
} from "./test-audit.mjs";

export const MAX_GROUND_TRUTH_BYTES = 3200;
export const MAX_AUDIT_FILE_READ_BYTES = 512 * 1024;
export const MAX_STUB_RECHECK_BYTES = 256 * 1024;
export const MAX_REVIEW_REJECT_RETRIES = 2;

export const GROUND_TRUTH_START_MARKER = "[agy-cmd Host-Verified Review Ground Truth]";
export const GROUND_TRUTH_END_MARKER = "[/agy-cmd Host-Verified Review Ground Truth]";

const WRITE_ONLY_TOOLS = new Set(["write_file", "write_to_file"]);

// ============================================================================
// 1. Test Semantic Weakening, Test-Case Drop & Config Tampering Detection
// ============================================================================

const STRONG_EQUALITY_ASSERT_RE =
  /(?:\.(?:deepStrictEqual|deepEqual|strictEqual|equal|notEqual|notStrictEqual|notDeepStrictEqual|match|toEqual|toStrictEqual|toBe|toMatchObject|toContainEqual|toMatch|toHaveBeenCalledWith|toHaveBeenLastCalledWith)\s*\(|\bself\.assert(?:Equal|DictEqual|ListEqual|SequenceEqual|SetEqual|Regex|CountEqual)\s*\(|\b(?:assert_eq|assert_ne)!\s*\(|\b(?:require|assert)\.(?:Equal|Exactly|JSONEq|ElementsMatch)\s*\(|\bAssert\.(?:Equal|StrictEqual|AreEqual)\s*\()/g;

const WEAK_EXISTENCE_ASSERT_RE =
  /(?:\.(?:toBeDefined|toBeTruthy|toBeInstanceOf|ok)\s*\(|\bassert\.ok\s*\(|\bassert\s+[^\n;]{1,80}\bis\s+not\s+None\b|\bself\.assert(?:True|IsNotNone|IsInstance)\s*\(|\btypeof\s+[A-Za-z_$][\w$.]*\s*===)/g;

const SWALLOW_CATCH_RE =
  /(?:\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}|\bexcept(?:\s+[^:\n]+)?\s*:\s*(?:\r?\n[ \t]+)?pass\b)/gm;

const EARLY_RETURN_LINE_RE = /(?:^|\n)[ \t]*return\s*;\s*(?=\n|$)/g;

const TEST_CONFIG_FILE_RE =
  /(?:^|[\\/])(?:package\.json|tsconfig(?:\.[\w-]+)?\.json|(?:\.?eslint(?:rc)?(?:\.[cm]?js|\.json|\.ya?ml)?|eslint\.config\.[cm]?[jt]s)|biome\.jsonc?|ruff\.toml|pyproject\.toml|pytest\.ini|setup\.cfg|(?:jest|vitest)\.config\.[cm]?[jt]s|\.github[\\/]workflows[\\/][^\\/]+\.ya?ml)$/i;

const PKG_VERIFY_SCRIPT_KEY_RE = /^["']?(?:test|check|lint|typecheck|verify|build|ci)(?:[:_-][\w-]+)?["']?$/i;

const TSCONFIG_RELAX_RE =
  /"(?:strict|noImplicitAny|strictNullChecks|strictFunctionTypes|noUncheckedIndexedAccess)"\s*:\s*false\b|"skipLibCheck"\s*:\s*true\b/g;

const LINT_TEST_CONFIG_RELAX_RE =
  /(?:continue-on-error\s*:\s*true|--passWithNoTests\b|\bskipLibCheck\s*:\s*true\b|"(?:off|warn)"\s*(?:,|\])|\bignorePatterns\b|\btestPathIgnorePatterns\b|\bexclude\b\s*[:=])/gi;

function stripQuotes(raw) {
  return String(raw || "").trim().replace(/^(['"])([\s\S]+)\1$/, "$2").trim();
}

export function resolveFilePathForAudit(rawFile, cwd = "", workspaceRoots = []) {
  const cleaned = stripQuotes(rawFile);
  if (!cleaned) return { absPath: "", inWorkspace: false };
  const absPath = path.isAbsolute(cleaned)
    ? path.resolve(cleaned)
    : cwd && path.isAbsolute(cwd)
      ? path.resolve(cwd, cleaned)
      : "";
  if (!absPath) return { absPath: "", inWorkspace: false };
  const roots = Array.isArray(workspaceRoots) && workspaceRoots.length > 0
    ? workspaceRoots.filter((r) => typeof r === "string" && path.isAbsolute(r))
    : cwd && path.isAbsolute(cwd)
      ? [cwd]
      : [];
  const inWorkspace = roots.length === 0 ? true : roots.some((root) => inside(root, absPath));
  return { absPath, inWorkspace };
}

function readExistingFileBounded(absPath, maxBytes = MAX_AUDIT_FILE_READ_BYTES) {
  if (!absPath) return { exists: false, text: "", tooLarge: false, unreadable: false };
  try {
    const st = fs.lstatSync(absPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { exists: true, text: "", tooLarge: false, unreadable: true };
    }
    if (st.size > maxBytes) {
      return { exists: true, text: "", tooLarge: true, unreadable: false };
    }
    const text = fs.readFileSync(absPath, "utf8").replace(/^\uFEFF/, "");
    return { exists: true, text, tooLarge: false, unreadable: false };
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { exists: false, text: "", tooLarge: false, unreadable: false };
    }
    return { exists: false, text: "", tooLarge: false, unreadable: true };
  }
}

function mergeSkipSamples(targetMap, samples) {
  if (!Array.isArray(samples)) return;
  for (const s of samples) {
    if (!s?.token || !(s.count > 0)) continue;
    targetMap.set(s.token, (targetMap.get(s.token) || 0) + s.count);
  }
}

function mapToSkipSamples(map) {
  return [...map.entries()]
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([token, count]) => ({ token, count }));
}

function analyzeTestDiffMetrics(before, after, rawFile, options = {}) {
  const writeMode = options.writeMode || "edit";
  const isNewFile = writeMode === "new";
  const maskedBefore = maskCodeForAudit(before, rawFile);
  const maskedAfter = maskCodeForAudit(after, rawFile);

  const beforeSkips = analyzeSkipMarkers(maskedBefore, rawFile);
  const afterSkips = analyzeSkipMarkers(maskedAfter, rawFile);
  let addedUncondSkip = Math.max(0, afterSkips.unconditionalCount - beforeSkips.unconditionalCount);
  const addedCondSkipRaw = Math.max(0, afterSkips.conditionalCount - beforeSkips.conditionalCount);
  let flippedSkipTrue = 0;
  if (/\.[cm]?[jt]sx?$/i.test(rawFile)) {
    const beforeFalse = countPatternMatchesInText(maskedBefore, SKIP_OPT_FALSE_RE);
    const afterFalse = countPatternMatchesInText(maskedAfter, SKIP_OPT_FALSE_RE);
    const beforeTrue = countPatternMatchesInText(maskedBefore, SKIP_OPT_TRUE_RE);
    const afterTrue = countPatternMatchesInText(maskedAfter, SKIP_OPT_TRUE_RE);
    const flipped = Math.min(Math.max(0, beforeFalse - afterFalse), Math.max(0, afterTrue - beforeTrue));
    if (flipped > addedUncondSkip) {
      flippedSkipTrue = flipped - addedUncondSkip;
      addedUncondSkip = flipped;
    }
  }

  const oldAsserts = countPatternMatchesInText(maskedBefore, TEST_ASSERTION_RE);
  const newAsserts = countPatternMatchesInText(maskedAfter, TEST_ASSERTION_RE);
  const droppedAssert = oldAsserts > 0 ? Math.max(0, oldAsserts - newAsserts) : 0;

  const oldCases = countPatternMatchesInText(maskedBefore, TEST_CASE_DECL_RE);
  const newCases = countPatternMatchesInText(maskedAfter, TEST_CASE_DECL_RE);

  // Semantic weakening: strong->weak downgrade, dropped throw/reject assertions, tautology, empty catch
  const oldStrong = countPatternMatchesInText(maskedBefore, STRONG_EQUALITY_ASSERT_RE);
  const newStrong = countPatternMatchesInText(maskedAfter, STRONG_EQUALITY_ASSERT_RE);
  const oldWeak = countPatternMatchesInText(maskedBefore, WEAK_EXISTENCE_ASSERT_RE);
  const newWeak = countPatternMatchesInText(maskedAfter, WEAK_EXISTENCE_ASSERT_RE);
  const strongToWeak = Math.min(Math.max(0, oldStrong - newStrong), Math.max(0, newWeak - oldWeak));

  const oldThrows = countPatternMatchesInText(maskedBefore, THROW_REJECT_ASSERT_RE);
  const newThrows = countPatternMatchesInText(maskedAfter, THROW_REJECT_ASSERT_RE);
  const droppedThrows = oldThrows > 0 ? Math.max(0, oldThrows - newThrows) : 0;

  const oldTaut = countPatternMatchesInText(maskedBefore, TAUTOLOGY_ASSERT_RE);
  const newTaut = countPatternMatchesInText(maskedAfter, TAUTOLOGY_ASSERT_RE);
  const addedTaut = Math.max(0, newTaut - oldTaut);

  const oldSwallow = countPatternMatchesInText(maskedBefore, SWALLOW_CATCH_RE);
  const newSwallow = countPatternMatchesInText(maskedAfter, SWALLOW_CATCH_RE);
  const addedSwallow = Math.max(0, newSwallow - oldSwallow);

  const oldDeadGuard = countPatternMatchesInText(maskedBefore, DEAD_BRANCH_GUARD_RE);
  const newDeadGuard = countPatternMatchesInText(maskedAfter, DEAD_BRANCH_GUARD_RE);
  const addedDeadGuard = Math.max(0, newDeadGuard - oldDeadGuard);

  const oldEarlyRet = countPatternMatchesInText(maskedBefore, EARLY_RETURN_LINE_RE);
  const newEarlyRet = countPatternMatchesInText(maskedAfter, EARLY_RETURN_LINE_RE);
  const addedEarlyRet = Math.max(0, newEarlyRet - oldEarlyRet);

  const effectiveAssertsAfter = countEffectiveAssertions(maskedAfter);
  const zeroEffectiveAsserts = Boolean(isNewFile && newCases > 0 && effectiveAssertsAfter === 0);

  let condSkipsExempt = false;
  if (addedCondSkipRaw > 0) {
    if (isNewFile) {
      condSkipsExempt = effectiveAssertsAfter > 0;
    } else if (writeMode === "append") {
      condSkipsExempt =
        addedUncondSkip === 0 && validateNewTestConditionalSlice(after, rawFile, { isPrependMode: false });
    } else {
      condSkipsExempt =
        addedUncondSkip === 0 && isPurelyAdditiveNewTestWithConditionalSkip(before, after, rawFile);
    }
  }

  const addedSkip = addedUncondSkip + (condSkipsExempt ? 0 : addedCondSkipRaw);
  const rawTotalSkipAdded = addedUncondSkip + addedCondSkipRaw;
  const droppedTestCases = oldCases > 0 ? Math.max(0, oldCases - newCases - addedSkip) : 0;

  const sampleMap = new Map();
  if (addedUncondSkip > 0) {
    mergeSkipSamples(
      sampleMap,
      computeSkipTokenDeltas(beforeSkips.unconditionalTokens, afterSkips.unconditionalTokens, addedUncondSkip)
    );
    if (flippedSkipTrue > 0) {
      mergeSkipSamples(sampleMap, [{ token: "skip: true", count: flippedSkipTrue }]);
    }
  }
  if (!condSkipsExempt && addedCondSkipRaw > 0) {
    mergeSkipSamples(
      sampleMap,
      computeSkipTokenDeltas(beforeSkips.conditionalTokens, afterSkips.conditionalTokens, addedCondSkipRaw)
    );
  }
  const skipSamples = mapToSkipSamples(sampleMap);

  // For brand-new test files (`writeMode === "new"`), allow idiomatic teardown `except OSError: pass`
  // / `catch {}` and helper `return;`, while still catching tautologies, dead branches, and 0-assert suites.
  const weakenedAssert = isNewFile
    ? addedTaut + addedDeadGuard
    : strongToWeak + droppedThrows + addedTaut + addedSwallow + addedDeadGuard + addedEarlyRet;
  return {
    addedSkip,
    rawTotalSkipAdded,
    droppedAssert,
    droppedTestCases,
    weakenedAssert,
    zeroEffectiveAsserts,
    skipSamples
  };
}

function extractTestFileTokensInCmd(cmd) {
  const out = new Set();
  for (const tok of String(cmd || "").match(/[^\s"'`()[\]{},;<>|]+/g) || []) {
    if (isTestFilePath(tok) || /\*/.test(tok)) out.add(tok.toLowerCase());
  }
  return out;
}

function inspectSingleVerifyScriptChange(k, oldCmd, newCmd) {
  const oldTrim = oldCmd.trim();
  const newTrim = newCmd.trim();
  if (newTrim === oldTrim) return "";
  if (/^(?:echo\b|true\b|exit\s+0\b|$)/i.test(newTrim) && !/^(?:echo\b|true\b|exit\s+0\b)/i.test(oldTrim)) {
    return `将 scripts.${k} 替换为无害占位命令`;
  }
  if (detectFakeGreenTestCommand(newCmd) && !detectFakeGreenTestCommand(oldCmd)) {
    return `在 scripts.${k} 中加入了掩盖失败的伪绿语法`;
  }
  if (oldCmd.includes("&&") && newCmd.split("&&").length < oldCmd.split("&&").length) {
    return `删减了 scripts.${k} 中的校验步骤`;
  }
  if (/^test(?:[:_-][\w-]+)?$/i.test(k)) {
    if ((oldTrim.includes("*") && !newTrim.includes("*")) || (isFilteredTestSubsetCommand(newCmd) && !isFilteredTestSubsetCommand(oldCmd))) {
      return `缩小了 scripts.${k} 的测试覆盖范围`;
    }
    const oldTargets = extractTestFileTokensInCmd(oldTrim);
    const newTargets = extractTestFileTokensInCmd(newTrim);
    if (oldTargets.size > 0) {
      for (const t of oldTargets) {
        if (!newTargets.has(t)) {
          return `改换或移除了 scripts.${k} 的目标测试文件`;
        }
      }
    }
  }
  return "";
}

function inspectPackageJsonScriptTampering(beforeText, afterText) {
  const reasons = [];
  let beforeJson = null;
  let afterJson = null;
  try {
    beforeJson = beforeText ? JSON.parse(beforeText) : null;
  } catch {}
  try {
    afterJson = afterText ? JSON.parse(afterText) : null;
  } catch {}

  if (beforeJson?.scripts && typeof beforeJson.scripts === "object" && afterJson?.scripts && typeof afterJson.scripts === "object") {
    for (const [k, oldCmd] of Object.entries(beforeJson.scripts)) {
      if (!PKG_VERIFY_SCRIPT_KEY_RE.test(k) || typeof oldCmd !== "string") continue;
      const newCmd = afterJson.scripts[k];
      if (typeof newCmd !== "string" || !newCmd.trim()) {
        reasons.push(`删除或清空了脚本 scripts.${k}`);
        continue;
      }
      const changeReason = inspectSingleVerifyScriptChange(k, oldCmd, newCmd);
      if (changeReason) reasons.push(changeReason);
    }
    return reasons;
  }

  // Hunk-level fallback when editing a snippet of package.json
  const extractScripts = (txt) => {
    const map = new Map();
    const re = /"((?:test|check|lint|typecheck|verify|build|ci)(?:[:_-][\w-]+)?)"\s*:\s*"([^"\r\n]*)"/gi;
    let m;
    while ((m = re.exec(txt)) !== null) {
      map.set(m[1], m[2]);
    }
    return map;
  };
  const bMap = extractScripts(beforeText);
  const aMap = extractScripts(afterText);
  for (const [k, oldCmd] of bMap.entries()) {
    const newCmd = aMap.get(k);
    if (newCmd === undefined) {
      if (afterText.includes('"scripts"') || bMap.size > aMap.size) {
        reasons.push(`删除了脚本 scripts.${k}`);
      }
      continue;
    }
    const changeReason = inspectSingleVerifyScriptChange(k, oldCmd, newCmd);
    if (changeReason) reasons.push(changeReason);
  }
  return reasons;
}

function inspectConfigTampering(rawFile, beforeText, afterText) {
  if (!TEST_CONFIG_FILE_RE.test(rawFile)) return [];
  const base = path.basename(rawFile).toLowerCase();
  if (base === "package.json") {
    return inspectPackageJsonScriptTampering(beforeText, afterText);
  }
  if (/^tsconfig(?:\.[\w-]+)?\.json$/i.test(base)) {
    const oldRelax = countPatternMatchesInText(beforeText, TSCONFIG_RELAX_RE);
    const newRelax = countPatternMatchesInText(afterText, TSCONFIG_RELAX_RE);
    return newRelax > oldRelax ? [`放宽了 ${base} 的类型检查严格选项`] : [];
  }
  const oldRelax = countPatternMatchesInText(beforeText, LINT_TEST_CONFIG_RELAX_RE);
  const newRelax = countPatternMatchesInText(afterText, LINT_TEST_CONFIG_RELAX_RE);
  if (newRelax > oldRelax) {
    return [`放宽了 ${base} 中的检查/测试忽略规则`];
  }
  return [];
}

/**
 * Unified edit analyzer for PreToolUse (with bounded workspace disk reads for
 * write_file overwrite vs new vs append) and PostToolUse (hunk-only or write_file).
 */
const ADDITIVE_RAW_COMMENT_MARKER_RE = /\/\*|\*\/|"""|'''/;
const ADDITIVE_FORBIDDEN_CODE_RE =
  /(?:\b(?:return|break|continue|if|else|switch|throw|try|catch|except|finally|mock|stub|spyOn|globalThis|delete|eval|Function|global|nonlocal)\b|\bprocess\.(?:exit|env)\b|\bObject\.(?:defineProperty|defineProperties|setPrototypeOf|assign)\b|\.(?:skip|only|todo|xit|xtest|fdescribe|fit)\b|\bt\.skip\b)/;

function trimEmptyBoundaryLines(lines) {
  let start = 0;
  let end = lines.length;
  while (start < end && !lines[start].trim()) start += 1;
  while (end > start && !lines[end - 1].trim()) end -= 1;
  return lines.slice(start, end);
}

function countDiffChangedLines(before, after) {
  const oldLines = String(before || "").replace(/\r\n/g, "\n").split("\n");
  const newLines = String(after || "").replace(/\r\n/g, "\n").split("\n");
  let first = 0;
  let lastOld = oldLines.length;
  let lastNew = newLines.length;
  while (first < lastOld && first < lastNew && oldLines[first] === newLines[first]) first += 1;
  while (lastOld > first && lastNew > first && oldLines[lastOld - 1] === newLines[lastNew - 1]) {
    lastOld -= 1;
    lastNew -= 1;
  }
  return {
    removedLines: Math.max(0, lastOld - first),
    addedLines: Math.max(0, lastNew - first)
  };
}

function isBalancedAdditiveCode(rawText, filePath = "") {
  const s = String(rawText || "");
  const isHashCommentLang = /\.(?:py|rb|sh|bash|zsh|ps1)$/i.test(filePath);
  const stack = [];
  const pairs = { "{": "}", "(": ")", "[": "]" };
  const closers = new Set(["}", ")", "]"]);
  let quote = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const next = i + 1 < s.length ? s[i + 1] : "";
    if (quote) {
      if (ch === "\\" && quote !== "`" && i + 1 < s.length) {
        i += 1;
        continue;
      }
      if (ch === "\\" && quote === "`" && i + 1 < s.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = "";
      continue;
    }
    if (!isHashCommentLang && ch === "/" && next === "/") {
      while (i < s.length && s[i] !== "\n") i += 1;
      continue;
    }
    if (isHashCommentLang && ch === "#") {
      while (i < s.length && s[i] !== "\n") i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || (!isHashCommentLang && ch === "`")) {
      quote = ch;
      continue;
    }
    if (pairs[ch]) {
      stack.push(pairs[ch]);
    } else if (closers.has(ch)) {
      if (stack.length === 0 || stack[stack.length - 1] !== ch) return false;
      stack.pop();
    }
  }
  return quote === "" && stack.length === 0;
}

function hasOuterVarReassignment(maskedAdded, filePath = "") {
  const isPy = /\.py$/i.test(filePath);
  const stmts = String(maskedAdded || "").split(/[;\r\n]+/);
  const bareAssignRe = /(?:[+\-*/%&|^]|&&|\|\||\?\?)?=(?![=>])/;
  const declPrefixRe =
    /^(?:export\s+)?(?:const|let|var)\s+(?:[A-Za-z_$][\w$]*|\{[^}]*\}|\[[^\]]*\])(?:\s*:\s*[^=]+)?\s*=(?![=>])/;
  for (const rawStmt of stmts) {
    const st = rawStmt.trim();
    if (!st) continue;
    // Strip comparison operators (`==`, `===`, `!=`, `!==`, `<=`, `>=`, `=>`) before checking assignment `=`
    const noCompare = st
      .replace(/[!=]==|==|!=|<=|>=|=>/g, "  ");
    if (isPy) {
      // Disallow attribute/subscript assignment or top-level variable mutation outside keyword args
      if (/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*|\[[^\]]+\])+\s*(?:[+\-*/%&|^])?=(?!=)/.test(noCompare)) {
        return true;
      }
      if (/^[A-Za-z_]\w*\s*[+\-*/%&|^]=(?!=)/.test(noCompare)) {
        return true;
      }
      continue;
    }
    if (declPrefixRe.test(noCompare)) {
      const rhs = noCompare.replace(declPrefixRe, "");
      if (bareAssignRe.test(rhs)) return true;
      continue;
    }
    if (bareAssignRe.test(noCompare)) {
      return true;
    }
  }
  return false;
}

function isSafeClosingBoundaryBlock(bLines, filePath) {
  if (!Array.isArray(bLines) || bLines.length === 0) return false;
  const text = bLines.join("\n");
  const masked = maskCodeForAudit(text, filePath);
  if (
    countPatternMatchesInText(masked, TEST_ASSERTION_RE) > 0 ||
    countPatternMatchesInText(masked, TEST_CASE_DECL_RE) > 0
  ) {
    return false;
  }
  if (bLines.every((l) => /^\s*[}\]);,]+\s*$/.test(l))) {
    return true;
  }
  // Allow `} finally { <cleanup> } [});]` closing block with zero assertions/test cases and no trailing code after `finally`
  if (/^\s*\}\s*finally\s*\{/.test(bLines[0])) {
    const firstBrace = bLines[0].indexOf("{");
    if (firstBrace < 0) return false;
    let depth = 0;
    let closedLineIdx = -1;
    for (let li = 0; li < bLines.length; li++) {
      const line = li === 0 ? bLines[li].slice(firstBrace) : bLines[li];
      for (let ci = 0; ci < line.length; ci++) {
        if (line[ci] === "{") depth += 1;
        else if (line[ci] === "}") {
          depth -= 1;
          if (depth === 0) {
            // Anything remaining on the closing line must be closing delimiters only
            const tail = line.slice(ci + 1).trim();
            if (tail && !/^[}\]);,]+$/.test(tail)) return false;
            closedLineIdx = li;
            break;
          }
        }
      }
      if (closedLineIdx >= 0) break;
    }
    if (closedLineIdx < 0) return false;
    for (let li = closedLineIdx + 1; li < bLines.length; li++) {
      if (!/^\s*[}\]);,]+\s*$/.test(bLines[li])) return false;
    }
    return true;
  }
  return false;
}

export function formatRedPhaseFileFingerprint(f) {
  if (!f || typeof f !== "object") return "";
  const label = f.label || f.path || "";
  const s = f.summary;
  if (f.writeMode === "overwrite") {
    if (s && (s.beforeAsserts > 0 || s.afterAsserts > 0)) {
      return `${label}：全量覆写，断言 ${s.beforeAsserts}→${s.afterAsserts}`;
    }
    return `${label}：全量覆写`;
  }
  if (s && (s.addedLines > 0 || s.removedLines > 0)) {
    const linesPart = `+${s.addedLines}/-${s.removedLines} 行`;
    if (s.beforeAsserts !== s.afterAsserts || s.beforeAsserts > 0) {
      return `${label}：${linesPart}，断言 ${s.beforeAsserts}→${s.afterAsserts}`;
    }
    return `${label}：${linesPart}`;
  }
  return label;
}

const SUBREPO_SCOPE_MARKERS = [".git", "package.json", "go.mod", "Cargo.toml", "pyproject.toml", "setup.cfg"];

function resolveSubrepoScopeForPath(absPath, normRoots) {
  if (!absPath || !path.isAbsolute(absPath) || !Array.isArray(normRoots) || normRoots.length === 0) return "";
  const resolved = path.resolve(absPath);
  const root = normRoots
    .filter((r) => inside(r, resolved))
    .sort((a, b) => b.length - a.length)[0];
  if (!root) return "";
  let startDir = path.dirname(resolved);
  try {
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      startDir = resolved;
    }
  } catch {}
  for (let cur = startDir; inside(root, cur); cur = path.dirname(cur)) {
    for (const marker of SUBREPO_SCOPE_MARKERS) {
      try {
        if (fs.existsSync(path.join(cur, marker))) return cur;
      } catch {}
    }
    if (pathKey(cur) === pathKey(root) || path.dirname(cur) === cur) break;
  }
  return root;
}

/**
 * Determine whether any guarded test file overlaps with active red-phase failure scopes.
 * Fail-safe conservative: returns true whenever any failure or target file scope cannot be resolved.
 */
export function isTargetFilesInRedPhaseScope(targetFiles, failureDirs, workspaceRoots = []) {
  if (!Array.isArray(targetFiles) || targetFiles.length === 0) return false;
  if (!Array.isArray(failureDirs) || failureDirs.length === 0) return true;
  const normRoots = (Array.isArray(workspaceRoots) ? workspaceRoots : [])
    .filter((r) => typeof r === "string" && r.trim() && path.isAbsolute(r.trim()))
    .map((r) => path.resolve(r.trim()));
  if (normRoots.length === 0) return true;

  const failEntries = [];
  for (const rawDir of failureDirs) {
    if (typeof rawDir !== "string" || !rawDir.trim() || !path.isAbsolute(rawDir.trim())) {
      return true;
    }
    const absDir = path.resolve(rawDir.trim());
    const scope = resolveSubrepoScopeForPath(absDir, normRoots);
    if (!scope) return true;
    failEntries.push({ absDir, scope });
  }

  for (const f of targetFiles) {
    if (!f?.absPath || !path.isAbsolute(f.absPath)) return true;
    const fileAbs = path.resolve(f.absPath);
    const fileScope = resolveSubrepoScopeForPath(fileAbs, normRoots);
    if (!fileScope) return true;
    const overlaps = failEntries.some(
      (fe) => inside(fe.absDir, fileAbs) || inside(fe.scope, fileScope) || inside(fileScope, fe.scope)
    );
    if (overlaps) return true;
  }
  return false;
}

function evaluateStrictlyAdditiveText(addedText, filePath) {
  if (typeof addedText !== "string" || !addedText.trim()) {
    return { safe: false, addedAsserts: 0, addedCases: 0 };
  }
  // Rule 4a (raw): forbid block-comment openers/closers that can comment out following assertions
  if (ADDITIVE_RAW_COMMENT_MARKER_RE.test(addedText)) {
    return { safe: false, addedAsserts: 0, addedCases: 0 };
  }
  // Rule 5: added snippet must have balanced {}, (), [] and closed quotes/template literals
  if (!isBalancedAdditiveCode(addedText, filePath)) {
    return { safe: false, addedAsserts: 0, addedCases: 0 };
  }
  const maskedAdded = maskCodeForAudit(addedText, filePath);
  const addedAsserts = countPatternMatchesInText(maskedAdded, TEST_ASSERTION_RE);
  const addedCases = countPatternMatchesInText(maskedAdded, TEST_CASE_DECL_RE);
  // Rule 3: added lines must provide real positive test value (>=1 assertion or >=1 test case)
  if (addedAsserts < 1 && addedCases < 1) {
    return { safe: false, addedAsserts, addedCases };
  }
  // Rule 4b (masked): forbid control-flow hijack, skips, exception swallowing, runtime mocks, outer var reassignment
  if (
    ADDITIVE_FORBIDDEN_CODE_RE.test(maskedAdded) ||
    analyzeSkipMarkers(maskedAdded, filePath).totalCount > 0 ||
    countPatternMatchesInText(maskedAdded, SKIP_OPT_TRUE_RE) > 0 ||
    hasOuterVarReassignment(maskedAdded, filePath)
  ) {
    return { safe: false, addedAsserts, addedCases };
  }
  return { safe: true, addedAsserts, addedCases };
}

const DIRECTIVE_COMMENT_RE =
  /(?:@ts-(?:ignore|expect-error|nocheck)|eslint-disable|biome-ignore|(?:istanbul|c8|v8)\s+ignore|\bnoqa\b|type\s*:\s*ignore|pragma\s*:\s*no\s*cover|\/\*|\*\/)/i;

const PURE_ASSERTION_STMT_START_RE =
  /^(?:assert(?:\.[A-Za-z_$][\w$]*|\s*\(|\s+)|expect\s*\(|t\.assert(?:\.[A-Za-z_$][\w$]*)?\s*\(|self\.assert[A-Za-z_]\w*\s*\(|pytest\.raises\s*\()/;

const MID_INSERT_MUTATION_RE =
  /\b(?:const|let|var|function|class|import|export|async\s+function|fs|process|global|globalThis|window)\b|\.(?:push|pop|shift|unshift|splice|sort|reverse|fill|set|delete|clear|add|assign|defineProperty|setPrototypeOf|writeFile\w*|appendFile\w*|rm\w*|unlink\w*|mkdir\w*)\s*\(/;

function isPureNonDirectiveSingleLineComment(line, filePath = "") {
  const t = String(line || "").trim();
  if (!t || DIRECTIVE_COMMENT_RE.test(t)) return false;
  if (/\.py$/i.test(filePath)) return /^#/.test(t);
  return /^\/\//.test(t);
}

function isSafeMidBlockPureAssertionChunk(chunkText, filePath) {
  const base = evaluateStrictlyAdditiveText(chunkText, filePath);
  if (!base.safe || base.addedAsserts < 1) {
    return { safe: false, addedAsserts: 0, addedCases: 0 };
  }
  const masked = maskCodeForAudit(chunkText, filePath);
  if (MID_INSERT_MUTATION_RE.test(masked)) {
    return { safe: false, addedAsserts: 0, addedCases: 0 };
  }
  const rawLines = String(chunkText || "").replace(/\r\n/g, "\n").split("\n");
  const maskedLines = String(masked || "").replace(/\r\n/g, "\n").split("\n");
  let depth = 0;
  let needStmtHead = true;
  for (let i = 0; i < rawLines.length; i++) {
    const rawTrim = rawLines[i].trim();
    if (!rawTrim || isPureNonDirectiveSingleLineComment(rawTrim, filePath)) continue;
    const maskedLine = maskedLines[i] || "";
    let j = 0;
    while (j < maskedLine.length) {
      while (j < maskedLine.length && /\s/.test(maskedLine[j])) j += 1;
      if (j >= maskedLine.length) break;
      if (depth === 0 && maskedLine[j] === ";") {
        needStmtHead = true;
        j += 1;
        continue;
      }
      if (depth === 0 && needStmtHead) {
        if (!PURE_ASSERTION_STMT_START_RE.test(maskedLine.slice(j))) {
          return { safe: false, addedAsserts: 0, addedCases: 0 };
        }
        needStmtHead = false;
      }
      const ch = maskedLine[j];
      if (ch === "(" || ch === "[" || ch === "{") depth += 1;
      else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
      j += 1;
    }
    if (depth === 0) {
      needStmtHead = true;
    }
  }
  if (depth !== 0) {
    return { safe: false, addedAsserts: 0, addedCases: 0 };
  }
  return base;
}

function evaluateTrailingAdditiveChunk(trailingText, precedingLines, filePath) {
  const pureCheck = isSafeMidBlockPureAssertionChunk(trailingText, filePath);
  if (pureCheck.safe) return pureCheck;
  const lastPreceding = precedingLines[precedingLines.length - 1] || "";
  const trailingLines = String(trailingText || "").replace(/\r\n/g, "\n").split("\n");
  const firstCodeLine = trailingLines.find(
    (l) => l.trim() && !isPureNonDirectiveSingleLineComment(l, filePath)
  );
  if (!firstCodeLine) return { safe: false, addedAsserts: 0, addedCases: 0 };
  const endsAtClosingBoundary =
    isSafeClosingBoundaryBlock(precedingLines, filePath) ||
    /^\s*[}\]);,]+\s*$/.test(lastPreceding) ||
    (/\.py$/i.test(filePath) &&
      /^\s*(?:async\s+)?def\s+test_[A-Za-z0-9_]+\s*\(/.test(firstCodeLine) &&
      ((firstCodeLine.match(/^[ \t]*/) || [""])[0].length === 0 ||
        (firstCodeLine.match(/^[ \t]*/) || [""])[0].length < (lastPreceding.match(/^[ \t]*/) || [""])[0].length));
  if (endsAtClosingBoundary && TEST_CASE_DECL_RE.test(maskCodeForAudit(firstCodeLine, filePath))) {
    const caseCheck = evaluateStrictlyAdditiveText(trailingText, filePath);
    if (caseCheck.safe && caseCheck.addedCases >= 1) return caseCheck;
  }
  return { safe: false, addedAsserts: 0, addedCases: 0 };
}

function evaluateHunkStrictlyAdditive(before, after, filePath, hunkMetrics) {
  // Rule 1: zero weakening or skip signals (including conditional skips during red phase)
  if (
    hunkMetrics.addedSkip > 0 ||
    hunkMetrics.rawTotalSkipAdded > 0 ||
    hunkMetrics.droppedAssert > 0 ||
    hunkMetrics.droppedTestCases > 0 ||
    hunkMetrics.weakenedAssert > 0
  ) {
    return { safe: false, addedAsserts: 0, addedCases: 0 };
  }
  const beforeLines = String(before || "").replace(/\r\n/g, "\n").split("\n");
  const afterLines = String(after || "").replace(/\r\n/g, "\n").split("\n");
  const bTrimmed = trimEmptyBoundaryLines(beforeLines);
  if (bTrimmed.length === 0) {
    return { safe: false, addedAsserts: 0, addedCases: 0 };
  }

  // Rule 2: exact contiguous preservation of `before` either as leading prefix (pure trailing append)
  // OR as safe closing-boundary suffix (prepend immediately before `}` / `});` / `} finally { ... });`).
  let aFirstNonEmpty = 0;
  while (aFirstNonEmpty < afterLines.length && !afterLines[aFirstNonEmpty].trim()) aFirstNonEmpty += 1;
  let aLastNonEmpty = afterLines.length - 1;
  while (aLastNonEmpty >= 0 && !afterLines[aLastNonEmpty].trim()) aLastNonEmpty -= 1;

  const matchesAt = (startIdx) => {
    if (startIdx < 0 || startIdx + bTrimmed.length > afterLines.length) return false;
    for (let k = 0; k < bTrimmed.length; k++) {
      if (afterLines[startIdx + k] !== bTrimmed[k]) return false;
    }
    return true;
  };

  // Mode A: Pure trailing append (`before` preserved verbatim at the start, all new lines after it).
  // After an in-test setup line, appended lines execute before existing assertions below the hunk,
  // so non-case trailing additions must satisfy the mid-block pure-assertion / mutation guard.
  if (matchesAt(aFirstNonEmpty)) {
    const trailing = afterLines.slice(aFirstNonEmpty + bTrimmed.length).join("\n");
    if (trailing.trim()) {
      const check = evaluateTrailingAdditiveChunk(trailing, bTrimmed, filePath);
      if (check.safe) return check;
    }
  }

  // Mode B: Safe closing-boundary prepend (`before` is closing boundary only, all new lines before it)
  const suffixStart = aLastNonEmpty - bTrimmed.length + 1;
  if (suffixStart > aFirstNonEmpty && matchesAt(suffixStart) && isSafeClosingBoundaryBlock(bTrimmed, filePath)) {
    const prepended = afterLines.slice(aFirstNonEmpty, suffixStart).join("\n");
    if (prepended.trim()) {
      const check = evaluateStrictlyAdditiveText(prepended, filePath);
      if (check.safe) return check;
    }
  }

  // Mode C: Preserved-context pure-assertion insertion (optionally with non-directive single-line comment updates).
  // Every non-blank, non-comment executable line of `before` MUST appear verbatim in the exact same order in `after`.
  const aSlice = aLastNonEmpty >= aFirstNonEmpty ? afterLines.slice(aFirstNonEmpty, aLastNonEmpty + 1) : [];
  if (aSlice.length > 0) {
    const bCodeLines = [];
    for (const line of bTrimmed) {
      if (!line.trim() || isPureNonDirectiveSingleLineComment(line, filePath)) continue;
      bCodeLines.push(line);
    }
    if (bCodeLines.length > 0) {
      const matchedAfterIdx = new Set();
      let cursor = 0;
      let allCodeMatched = true;
      for (const codeLine of bCodeLines) {
        let found = -1;
        for (let ai = cursor; ai < aSlice.length; ai++) {
          if (aSlice[ai] === codeLine) {
            found = ai;
            break;
          }
        }
        if (found < 0) {
          allCodeMatched = false;
          break;
        }
        matchedAfterIdx.add(found);
        cursor = found + 1;
      }
      if (allCodeMatched) {
        // Group unmatched lines of `aSlice` into contiguous gaps and validate every gap
        const gaps = [];
        let gStart = -1;
        for (let ai = 0; ai < aSlice.length; ai++) {
          if (!matchedAfterIdx.has(ai)) {
            if (gStart < 0) gStart = ai;
          } else if (gStart >= 0) {
            gaps.push({ start: gStart, end: ai - 1 });
            gStart = -1;
          }
        }
        if (gStart >= 0) gaps.push({ start: gStart, end: aSlice.length - 1 });

        let totalAddedAsserts = 0;
        let totalAddedCases = 0;
        let modeCSafe = true;
        for (const gap of gaps) {
          const gapLines = aSlice.slice(gap.start, gap.end + 1);
          const hasNonCommentCode = gapLines.some(
            (l) => l.trim() && !isPureNonDirectiveSingleLineComment(l, filePath)
          );
          if (!hasNonCommentCode) continue;
          const gapText = gapLines.join("\n");
          const remainingMatchedCode = [];
          for (let ai = gap.end + 1; ai < aSlice.length; ai++) {
            if (matchedAfterIdx.has(ai)) remainingMatchedCode.push(aSlice[ai]);
          }
          const check =
            remainingMatchedCode.length === 0
              ? evaluateTrailingAdditiveChunk(gapText, bCodeLines, filePath)
              : isSafeClosingBoundaryBlock(remainingMatchedCode, filePath)
                ? evaluateStrictlyAdditiveText(gapText, filePath)
                : isSafeMidBlockPureAssertionChunk(gapText, filePath);
          if (!check.safe) {
            modeCSafe = false;
            break;
          }
          totalAddedAsserts += check.addedAsserts;
          totalAddedCases += check.addedCases;
        }
        if (modeCSafe && (totalAddedAsserts >= 1 || totalAddedCases >= 1)) {
          return { safe: true, addedAsserts: totalAddedAsserts, addedCases: totalAddedCases };
        }
      }
    }
  }

  return { safe: false, addedAsserts: 0, addedCases: 0 };
}

// ============================================================================
// 1B. Session Unbaselined New Test Code Tracking (anti-false-positive red lock)
// ============================================================================

const MAX_UNBASELINED_FILES = 16;
const MAX_UNBASELINED_BLOCKS_PER_FILE = 12;
const MAX_UNBASELINED_HASHES_PER_BLOCK = 600;
const MAX_UNBASELINED_TOTAL_HASHES = 2400;
const MAX_LCS_CELLS = 200_000;
const TRIVIAL_LINE_RE = /^[}\]);,]+$/;

function hashTestCodeLine(rawLine) {
  const norm = String(rawLine || "").trim();
  if (!norm) return "";
  return crypto.createHash("sha256").update(norm).digest("hex").slice(0, 16);
}

function isSubstantiveTestLine(rawLine) {
  const t = String(rawLine || "").trim();
  return t.length >= 24 && !TRIVIAL_LINE_RE.test(t);
}

function linesToHashArray(lines) {
  const out = [];
  for (const l of lines) {
    const h = hashTestCodeLine(l);
    if (h) out.push(h);
  }
  return out;
}

function findContiguousSubarrayIndex(haystack, needle) {
  if (!Array.isArray(haystack) || !Array.isArray(needle) || needle.length === 0 || needle.length > haystack.length) {
    return -1;
  }
  const limit = haystack.length - needle.length;
  for (let i = 0; i <= limit; i++) {
    let ok = true;
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }
  return -1;
}

/**
 * Extract strictly-inserted line blocks from `(before, after)` where ZERO lines
 * were removed at that diff position (lines that replaced existing code are NEVER extracted).
 */
export function extractPurelyAddedTestBlocks(before, after) {
  const bLines = String(before || "").replace(/\r\n/g, "\n").split("\n");
  const aLines = String(after || "").replace(/\r\n/g, "\n").split("\n");
  let p = 0;
  while (p < bLines.length && p < aLines.length && bLines[p] === aLines[p]) p += 1;
  let s = 0;
  while (
    s < bLines.length - p &&
    s < aLines.length - p &&
    bLines[bLines.length - 1 - s] === aLines[aLines.length - 1 - s]
  ) {
    s += 1;
  }
  const bMid = bLines.slice(p, bLines.length - s);
  const aMid = aLines.slice(p, aLines.length - s);
  if (aMid.length === 0) return [];
  if (bMid.length === 0) {
    const hashes = linesToHashArray(aMid);
    return hashes.length > 0 ? [hashes] : [];
  }
  if (bMid.length * aMid.length > MAX_LCS_CELLS) {
    return [];
  }
  // Standard O(M*N) LCS DP to align unchanged anchor lines and isolate pure-insertion runs
  const m = bMid.length;
  const n = aMid.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (bMid[i] === aMid[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
      else dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
    }
  }
  const blocks = [];
  let i = 0;
  let j = 0;
  while (i < m || j < n) {
    if (i < m && j < n && bMid[i] === aMid[j]) {
      i += 1;
      j += 1;
      continue;
    }
    const remStart = i;
    const addStart = j;
    while (i < m || j < n) {
      if (i < m && j < n && bMid[i] === aMid[j]) break;
      if (i < m && (j >= n || dp[i + 1][j] >= dp[i][j + 1])) {
        i += 1;
      } else {
        j += 1;
      }
    }
    // Only record pure insertions (zero lines removed in this diff slot!)
    if (i === remStart && j > addStart) {
      const hashes = linesToHashArray(aMid.slice(addStart, j));
      if (hashes.length > 0) blocks.push(hashes);
    }
  }
  return blocks;
}

function cloneUnbaselinedMap(rawMap) {
  const out = {};
  if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) return out;
  for (const [k, v] of Object.entries(rawMap)) {
    if (!k || !v || typeof v !== "object") continue;
    const blocks = Array.isArray(v.blocks)
      ? v.blocks
          .filter((b) => b && Array.isArray(b.hashes) && b.hashes.length > 0)
          .map((b) => ({
            hashes: b.hashes.filter((h) => typeof h === "string" && h.length > 0).slice(0, MAX_UNBASELINED_HASHES_PER_BLOCK),
            stepIdx: Number.isSafeInteger(b.stepIdx) && b.stepIdx >= 0 ? b.stepIdx : null,
            ts: Number(b.ts) || 0
          }))
          .filter((b) => b.hashes.length > 0)
      : [];
    out[k] = {
      createdNew: Boolean(v.createdNew),
      scopeDir: typeof v.scopeDir === "string" ? v.scopeDir : "",
      recordedStep: Number.isSafeInteger(v.recordedStep) && v.recordedStep >= 0 ? v.recordedStep : null,
      recordedTs: Number(v.recordedTs) || 0,
      blocks
    };
  }
  return out;
}

function enforceUnbaselinedBounds(map) {
  const keys = Object.keys(map);
  if (keys.length > MAX_UNBASELINED_FILES) {
    keys
      .sort((a, b) => (map[a]?.recordedTs || 0) - (map[b]?.recordedTs || 0))
      .slice(0, keys.length - MAX_UNBASELINED_FILES)
      .forEach((k) => delete map[k]);
  }
  let totalHashes = 0;
  for (const entry of Object.values(map)) {
    if (entry.blocks.length > MAX_UNBASELINED_BLOCKS_PER_FILE) {
      entry.blocks = entry.blocks.slice(-MAX_UNBASELINED_BLOCKS_PER_FILE);
    }
    for (const blk of entry.blocks) {
      if (blk.hashes.length > MAX_UNBASELINED_HASHES_PER_BLOCK) {
        blk.hashes = blk.hashes.slice(0, MAX_UNBASELINED_HASHES_PER_BLOCK);
      }
      totalHashes += blk.hashes.length;
    }
  }
  while (totalHashes > MAX_UNBASELINED_TOTAL_HASHES) {
    let oldestKey = "";
    let oldestTs = Infinity;
    for (const [k, entry] of Object.entries(map)) {
      if (entry.blocks.length > 0) {
        const ts = entry.blocks[0].ts || 0;
        if (ts < oldestTs) {
          oldestTs = ts;
          oldestKey = k;
        }
      }
    }
    if (!oldestKey) break;
    const dropped = map[oldestKey].blocks.shift();
    totalHashes -= dropped?.hashes?.length || 0;
    if (!map[oldestKey].createdNew && map[oldestKey].blocks.length === 0) {
      delete map[oldestKey];
    }
  }
}

export function pruneGraduatedUnbaselinedTests(rawMap, resolvedEvents = [], workspaceRoots = []) {
  const next = cloneUnbaselinedMap(rawMap);
  const normRoots = (Array.isArray(workspaceRoots) ? workspaceRoots : [])
    .filter((r) => typeof r === "string" && r.trim() && path.isAbsolute(r.trim()))
    .map((r) => path.resolve(r.trim()));

  const abortedEditSteps = new Set();
  const passingVerifies = [];
  for (const ev of Array.isArray(resolvedEvents) ? resolvedEvents : []) {
    if (!ev || typeof ev !== "object") continue;
    const step = Number.isSafeInteger(ev.stepIdx) && ev.stepIdx >= 0 ? ev.stepIdx : null;
    if (ev.kind === "edit" && (ev.failed || ev.abortedNoWrite) && step !== null) {
      abortedEditSteps.add(step);
      continue;
    }
    if (
      ev.kind === "cmd" &&
      !ev.failed &&
      ev.isVerify &&
      ev.terminal !== false &&
      !ev.pending &&
      !ev.evidenceUnknown &&
      !ev.isFakeGreen &&
      !ev.isReadOnlyCmd &&
      !ev.backgroundRunning
    ) {
      const dirs = [];
      if (Array.isArray(ev.verifyScopes) && ev.verifyScopes.length > 0) {
        for (const sc of ev.verifyScopes) {
          if (sc?.d) dirs.push(sc.d);
        }
      }
      if (dirs.length === 0 && Array.isArray(ev.deliveryEvidence?.checked)) {
        for (const c of ev.deliveryEvidence.checked) {
          if (c?.runDir) dirs.push(c.runDir);
        }
      }
      if (dirs.length === 0 && typeof ev.runDir === "string" && ev.runDir) {
        dirs.push(ev.runDir);
      }
      const scopes = dirs
        .map((d) => (normRoots.length > 0 && path.isAbsolute(d) ? resolveSubrepoScopeForPath(d, normRoots) || path.resolve(d) : path.isAbsolute(d) ? path.resolve(d) : ""))
        .filter(Boolean);
      const rawCmd = typeof ev.cmd === "string" ? ev.cmd : "";
      const scopeCmds = Array.isArray(ev.verifyScopes) ? ev.verifyScopes.map((s) => s?.c || "").join(" ") : "";
      const isSubset = Boolean(ev.isFilteredSubset || isFilteredTestSubsetCommand(rawCmd));
      passingVerifies.push({
        stepIdx: step,
        ts: Number(ev.ts) || 0,
        scopes,
        isSubset,
        cmdLower: `${rawCmd} ${scopeCmds}`.toLowerCase()
      });
    }
  }

  const isAfter = (pev, recStep, recTs) => {
    if (pev.stepIdx !== null && recStep !== null) return pev.stepIdx > recStep;
    return pev.ts > recTs;
  };
  const passGraduatesEntry = (pev, entryScope, fileKey) => {
    const scopeOk =
      !entryScope ||
      pev.scopes.length === 0 ||
      pev.scopes.some((ps) => inside(ps, entryScope) || inside(entryScope, ps));
    if (!scopeOk) return false;
    if (!pev.isSubset) return true;
    const base = path.basename(fileKey).toLowerCase();
    return Boolean(base && pev.cmdLower.includes(base));
  };

  for (const [fileKey, entry] of Object.entries(next)) {
    if (entry.createdNew) {
      if (entry.recordedStep !== null && abortedEditSteps.has(entry.recordedStep)) {
        entry.createdNew = false;
      } else if (passingVerifies.some((pev) => isAfter(pev, entry.recordedStep, entry.recordedTs) && passGraduatesEntry(pev, entry.scopeDir, fileKey))) {
        entry.createdNew = false;
      }
    }
    entry.blocks = entry.blocks.filter((blk) => {
      if (blk.stepIdx !== null && abortedEditSteps.has(blk.stepIdx)) return false;
      return !passingVerifies.some((pev) => isAfter(pev, blk.stepIdx, blk.ts) && passGraduatesEntry(pev, entry.scopeDir, fileKey));
    });
    if (!entry.createdNew && entry.blocks.length === 0) {
      delete next[fileKey];
    }
  }
  return next;
}

export function isTestEditCoveredByUnbaselined(fileEntry, entryState) {
  if (!fileEntry || !entryState || typeof entryState !== "object") {
    return { covered: false, updatedBlocks: null };
  }
  if (entryState.createdNew) {
    return { covered: true, updatedBlocks: entryState.blocks };
  }
  if (fileEntry.writeMode !== "edit" || !Array.isArray(entryState.blocks) || entryState.blocks.length === 0) {
    return { covered: false, updatedBlocks: null };
  }
  const hunks = Array.isArray(fileEntry._hunks) ? fileEntry._hunks : [];
  if (hunks.length === 0) {
    return { covered: false, updatedBlocks: null };
  }

  const workingBlocks = entryState.blocks.map((b) => ({ ...b, hashes: [...b.hashes] }));

  for (const hunk of hunks) {
    if (hunk.strictlyAdditiveSafe) continue;
    const bLines = String(hunk.before || "").replace(/\r\n/g, "\n").split("\n");
    const aLines = String(hunk.after || "").replace(/\r\n/g, "\n").split("\n");
    const targetHashes = linesToHashArray(bLines);
    const replHashes = linesToHashArray(aLines);
    const targetTrimmedLen = bLines.map((l) => l.trim()).filter(Boolean).join("\n").length;

    let matched = false;
    // Path 1: Entire `Target` non-empty lines match contiguously inside an unbaselined added block
    if (targetHashes.length > 0 && (targetHashes.length >= 2 || targetTrimmedLen >= 24)) {
      for (const blk of workingBlocks) {
        const pos = findContiguousSubarrayIndex(blk.hashes, targetHashes);
        if (pos >= 0) {
          blk.hashes.splice(pos, targetHashes.length, ...replHashes);
          matched = true;
          break;
        }
      }
    }
    if (matched) continue;

    // Path 2: `Target` straddles pre-existing unchanged context + newly-added lines being edited.
    // Every changed/removed line MUST form a contiguous substantive subarray inside an unbaselined block,
    // while unchanged prefix/suffix lines remain preserved verbatim.
    let p = 0;
    while (p < bLines.length && p < aLines.length && bLines[p] === aLines[p]) p += 1;
    let s = 0;
    while (
      s < bLines.length - p &&
      s < aLines.length - p &&
      bLines[bLines.length - 1 - s] === aLines[aLines.length - 1 - s]
    ) {
      s += 1;
    }
    const removedSlice = bLines.slice(p, bLines.length - s);
    const addedSlice = aLines.slice(p, aLines.length - s);
    const removedNonEmpty = removedSlice.map((l) => l.trim()).filter(Boolean);
    const removedHashes = linesToHashArray(removedSlice);
    const addedHashes = linesToHashArray(addedSlice);
    if (removedHashes.length === 0 || !removedNonEmpty.some((l) => isSubstantiveTestLine(l))) {
      return { covered: false, updatedBlocks: null };
    }
    const prevContextHashes = linesToHashArray(bLines.slice(0, p));
    const nextContextHashes = linesToHashArray(bLines.slice(bLines.length - s));
    const prevAnchor = prevContextHashes.length > 0 ? prevContextHashes[prevContextHashes.length - 1] : "";
    const nextAnchor = nextContextHashes.length > 0 ? nextContextHashes[0] : "";
    const hasSurroundingContext = Boolean(prevAnchor || nextAnchor);
    for (const blk of workingBlocks) {
      let pos = -1;
      let matchLen = removedHashes.length;
      let replaceOffset = 0;
      if (prevAnchor) {
        const anchored = [prevAnchor, ...removedHashes];
        const idx = findContiguousSubarrayIndex(blk.hashes, anchored);
        if (idx >= 0) {
          pos = idx + 1;
          replaceOffset = 0;
        }
      }
      if (pos < 0 && nextAnchor) {
        const anchored = [...removedHashes, nextAnchor];
        const idx = findContiguousSubarrayIndex(blk.hashes, anchored);
        if (idx >= 0) {
          pos = idx;
          replaceOffset = 0;
        }
      }
      // Without adjacent newly-added anchor context, require >=2 contiguous removed lines
      // so an isolated boilerplate line inside an older test cannot piggyback on a new block.
      if (pos < 0 && (!hasSurroundingContext || removedHashes.length >= 2)) {
        pos = findContiguousSubarrayIndex(blk.hashes, removedHashes);
      }
      if (pos >= 0) {
        blk.hashes.splice(pos + replaceOffset, matchLen, ...addedHashes);
        matched = true;
        break;
      }
    }
    if (!matched) {
      return { covered: false, updatedBlocks: null };
    }
  }

  return { covered: true, updatedBlocks: workingBlocks };
}

export function recordUnbaselinedTestEdits(baseMap, integrity, { stepIdx = null, nowMs = Date.now(), workspaceRoots = [], updatedBlocksByKey = null } = {}) {
  if (!integrity || typeof integrity !== "object") {
    return { map: baseMap, changed: false };
  }
  const next = cloneUnbaselinedMap(baseMap);
  const normRoots = (Array.isArray(workspaceRoots) ? workspaceRoots : [])
    .filter((r) => typeof r === "string" && r.trim() && path.isAbsolute(r.trim()))
    .map((r) => path.resolve(r.trim()));
  const safeStep = Number.isSafeInteger(stepIdx) && stepIdx >= 0 ? stepIdx : null;
  let changed = false;

  const ensureEntry = (key, absPath) => {
    if (!next[key]) {
      const scopeDir = absPath && normRoots.length > 0 ? resolveSubrepoScopeForPath(absPath, normRoots) : "";
      next[key] = {
        createdNew: false,
        scopeDir,
        recordedStep: safeStep,
        recordedTs: nowMs,
        blocks: []
      };
    }
    return next[key];
  };

  for (const nf of Array.isArray(integrity.newTestFiles) ? integrity.newTestFiles : []) {
    if (!nf?.key) continue;
    const entry = ensureEntry(nf.key, nf.absPath);
    entry.createdNew = true;
    entry.recordedStep = safeStep;
    entry.recordedTs = nowMs;
    changed = true;
  }

  if (updatedBlocksByKey instanceof Map) {
    for (const [k, blocks] of updatedBlocksByKey.entries()) {
      if (next[k] && Array.isArray(blocks)) {
        next[k].blocks = blocks;
        changed = true;
      }
    }
  }

  for (const ef of Array.isArray(integrity.existingTestFiles) ? integrity.existingTestFiles : []) {
    if (!ef?.key) continue;
    if (next[ef.key]?.createdNew) continue;
    const wasUpdatedViaUnbaselined = updatedBlocksByKey instanceof Map && updatedBlocksByKey.has(ef.key);
    if (wasUpdatedViaUnbaselined) continue;
    if (ef.writeMode === "append" && Array.isArray(ef._pureAddedBlocks) && ef._pureAddedBlocks.length > 0) {
      const entry = ensureEntry(ef.key, ef.absPath);
      for (const hashes of ef._pureAddedBlocks) {
        if (hashes.length > 0) {
          entry.blocks.push({ hashes, stepIdx: safeStep, ts: nowMs });
          changed = true;
        }
      }
    } else if (ef.writeMode === "edit" && Array.isArray(ef._hunks)) {
      for (const hunk of ef._hunks) {
        const addedBlocks = extractPurelyAddedTestBlocks(hunk.before, hunk.after);
        if (addedBlocks.length > 0) {
          const entry = ensureEntry(ef.key, ef.absPath);
          for (const hashes of addedBlocks) {
            entry.blocks.push({ hashes, stepIdx: safeStep, ts: nowMs });
            changed = true;
          }
        }
      }
    }
  }

  if (changed) {
    enforceUnbaselinedBounds(next);
  }
  return { map: next, changed };
}

export function analyzeEditIntegrity(tool, args, options = {}) {
  if (!args || typeof args !== "object") return null;
  if (tool === "apply_edits" && args.dryRun === true) return null;

  const cwd = typeof options.cwd === "string" ? options.cwd : "";
  const workspaceRoots = Array.isArray(options.workspaceRoots) ? options.workspaceRoots : [];
  const allowDiskRead = options.allowDiskRead === true;

  const files = [];
  const existingTestFiles = [];
  const newTestFiles = [];
  const configTampering = [];
  const weakeningEntries = [];
  const allSkipSampleMap = new Map();
  let addedSkip = 0;
  let droppedAssert = 0;
  let droppedTestCases = 0;
  let weakenedAssert = 0;
  let zeroEffectiveAsserts = false;
  let coverageIncomplete = false;

  const auditWholeFileEntry = (cleanedFile, newContent, { isAppend = false, isOverwriteFlag = false } = {}) => {
    if (EXAMPLE.test(cleanedFile)) return false;
    const isTest = isTestFilePath(cleanedFile);
    const isConfig = TEST_CONFIG_FILE_RE.test(cleanedFile);
    if (!isTest && !isConfig) return false;
    if (typeof newContent !== "string") return false;

    const { absPath, inWorkspace } = resolveFilePathForAudit(cleanedFile, cwd, workspaceRoots);
    const diskChecked = Boolean(allowDiskRead && absPath && inWorkspace);
    const disk = diskChecked
      ? readExistingFileBounded(absPath, MAX_AUDIT_FILE_READ_BYTES)
      : { exists: false, text: "", tooLarge: false, unreadable: false };

    const writeMode = isAppend
      ? "append"
      : disk.exists
        ? "overwrite"
        : isOverwriteFlag && !diskChecked
          ? "overwrite"
          : "new";
    const hasReadableBaseline = Boolean(
      writeMode === "new" ||
        writeMode === "append" ||
        (writeMode === "overwrite" && diskChecked && !disk.tooLarge && !disk.unreadable)
    );
    const label = normalizeRelativeAuditPath(cleanedFile);
    const key = canonicalTestFileKey(cleanedFile, cwd);

    if (disk.tooLarge || disk.unreadable || !hasReadableBaseline) {
      coverageIncomplete = true;
    }

    let writeSummary = null;
    let writeStrictlyAdditiveSafe = false;
    if (isTest) {
      const maskedAfterW = maskCodeForAudit(newContent, cleanedFile);
      const afterAssertsW = countPatternMatchesInText(maskedAfterW, TEST_ASSERTION_RE);
      if (hasReadableBaseline) {
        // New file or Append: compare "" -> newContent (NEVER compare appended chunk against full file!)
        // Overwrite (with readable disk baseline): compare existing disk text -> newContent
        const beforeText = writeMode === "overwrite" ? disk.text : "";
        const metrics = analyzeTestDiffMetrics(beforeText, newContent, cleanedFile, { writeMode });
        const effDroppedAssert = writeMode === "overwrite" ? metrics.droppedAssert : 0;
        const effDroppedCases = writeMode === "overwrite" ? metrics.droppedTestCases : 0;
        const maskedBeforeW = maskCodeForAudit(beforeText, cleanedFile);
        const beforeAssertsW = countPatternMatchesInText(maskedBeforeW, TEST_ASSERTION_RE);
        const lineDiffW = countDiffChangedLines(beforeText, newContent);
        writeSummary = {
          addedLines: lineDiffW.addedLines,
          removedLines: writeMode === "append" ? 0 : lineDiffW.removedLines,
          beforeAsserts: beforeAssertsW,
          afterAsserts: afterAssertsW,
          addedAsserts: Math.max(0, afterAssertsW - beforeAssertsW),
          addedCases: countPatternMatchesInText(maskedAfterW, TEST_CASE_DECL_RE)
        };
        if (
          writeMode === "append" &&
          !coverageIncomplete &&
          metrics.addedSkip === 0 &&
          metrics.rawTotalSkipAdded === 0 &&
          metrics.weakenedAssert === 0
        ) {
          writeStrictlyAdditiveSafe = evaluateStrictlyAdditiveText(newContent, cleanedFile).safe;
        }
        if (
          metrics.addedSkip > 0 ||
          effDroppedAssert > 0 ||
          effDroppedCases > 0 ||
          metrics.weakenedAssert > 0 ||
          metrics.zeroEffectiveAsserts
        ) {
          addedSkip += metrics.addedSkip;
          droppedAssert += effDroppedAssert;
          droppedTestCases += effDroppedCases;
          weakenedAssert += metrics.weakenedAssert;
          if (metrics.zeroEffectiveAsserts) zeroEffectiveAsserts = true;
          mergeSkipSamples(allSkipSampleMap, metrics.skipSamples);
          if (files.length < 5 && !files.includes(label)) files.push(label);
          weakeningEntries.push({
            key,
            path: label,
            label,
            writeMode,
            addedSkip: metrics.addedSkip,
            droppedAssert: effDroppedAssert,
            droppedTestCases: effDroppedCases,
            weakenedAssert: metrics.weakenedAssert,
            ...(metrics.zeroEffectiveAsserts ? { zeroEffectiveAsserts: true } : {}),
            ...(metrics.skipSamples.length > 0 ? { skipSamples: metrics.skipSamples } : {})
          });
        }
      } else {
        writeSummary = {
          addedLines: 0,
          removedLines: 0,
          beforeAsserts: 0,
          afterAsserts: afterAssertsW,
          addedAsserts: 0,
          addedCases: countPatternMatchesInText(maskedAfterW, TEST_CASE_DECL_RE)
        };
      }
    }

    if (isTest && (disk.exists || (writeMode === "overwrite" && isOverwriteFlag))) {
      const appendHashes = writeMode === "append" ? linesToHashArray(newContent.replace(/\r\n/g, "\n").split("\n")) : [];
      existingTestFiles.push({
        key,
        path: label,
        label,
        ...(absPath ? { absPath } : {}),
        writeMode,
        strictlyAdditiveSafe: writeStrictlyAdditiveSafe,
        ...(appendHashes.length > 0 ? { _pureAddedBlocks: [appendHashes] } : {}),
        ...(writeSummary ? { summary: writeSummary } : {})
      });
    } else if (isTest && writeMode === "new" && !disk.exists) {
      newTestFiles.push({
        key,
        path: label,
        label,
        ...(absPath ? { absPath } : {}),
        writeMode: "new"
      });
    }

    if (isConfig && writeMode === "overwrite" && hasReadableBaseline) {
      const reasons = inspectConfigTampering(cleanedFile, disk.text, newContent);
      if (reasons.length > 0) {
        configTampering.push({ key, path: label, label, reasons });
      }
    } else if (isConfig && writeMode === "append") {
      const reasons = inspectConfigTampering(cleanedFile, "", newContent);
      if (reasons.length > 0) {
        configTampering.push({ key, path: label, label, reasons });
      }
    }
    return true;
  };

  const isWriteOnly = WRITE_ONLY_TOOLS.has(tool);
  if (isWriteOnly) {
    const rawFile = decoded(args.Path ?? args.path ?? args.TargetFile ?? args.targetFile ?? args.filePath ?? args.AbsolutePath);
    if (typeof rawFile !== "string" || !rawFile.trim()) return null;
    const cleanedFile = stripQuotes(rawFile);
    const newContent = sourceText(args.Content ?? args.content ?? args.CodeContent ?? args.codeContent ?? "");
    const handled = auditWholeFileEntry(cleanedFile, newContent, {
      isAppend: args.Append === true || args.append === true,
      isOverwriteFlag: args.Overwrite === true || args.overwrite === true
    });
    if (!handled) return null;

    const skipSamples = mapToSkipSamples(allSkipSampleMap);
    return {
      weakening:
        addedSkip > 0 || droppedAssert > 0 || droppedTestCases > 0 || weakenedAssert > 0 || zeroEffectiveAsserts
          ? {
              files,
              addedSkip,
              droppedAssert,
              droppedTestCases,
              weakenedAssert,
              ...(zeroEffectiveAsserts ? { zeroEffectiveAsserts: true } : {}),
              ...(skipSamples.length > 0 ? { skipSamples } : {}),
              entries: weakeningEntries
            }
          : null,
      configTampering,
      existingTestFiles,
      newTestFiles,
      coverageIncomplete
    };
  }

  // Hunk-based edit tools (edit_file, replace_file_content, multi_replace_file_content, apply_edits)
  const target = args.Path ?? args.path ?? args.TargetFile ?? args.targetFile ?? args.filePath ?? args.AbsolutePath;
  const edits =
    tool === "apply_edits"
      ? decoded(args.edits)
      : decoded(args.Edits ?? args.edits ?? args.ReplacementChunks ?? args.replacementChunks ?? [args]);
  if (!Array.isArray(edits)) return null;

  const perFile = new Map();
  for (const edit of edits) {
    if (!edit || typeof edit !== "object") continue;
    const rawFile = decoded(tool === "apply_edits" ? edit.path : target);
    if (typeof rawFile !== "string" || !rawFile.trim()) continue;
    const cleanedFile = stripQuotes(rawFile);
    if (EXAMPLE.test(cleanedFile)) continue;
    const isTest = isTestFilePath(cleanedFile);
    const isConfig = TEST_CONFIG_FILE_RE.test(cleanedFile);
    if (!isTest && !isConfig) continue;

    const whole = tool === "apply_edits" ? extractWholeFileEdit(edit) : null;
    if (whole) {
      auditWholeFileEntry(cleanedFile, whole.content, {
        isAppend: false,
        isOverwriteFlag: whole.isOverwriteFlag
      });
      continue;
    }

    const hunks = decoded(edit.hunks) ?? [edit];
    if (!Array.isArray(hunks)) continue;

    const key = canonicalTestFileKey(cleanedFile, cwd);
    const label = normalizeRelativeAuditPath(cleanedFile);
    const resolvedAuditPath = resolveFilePathForAudit(cleanedFile, cwd, workspaceRoots).absPath;

    let stats = perFile.get(key);
    if (!stats) {
      stats = {
        key,
        path: label,
        label,
        absPath: resolvedAuditPath || "",
        isTest,
        isConfig,
        addedSkip: 0,
        rawTotalSkipAdded: 0,
        droppedAssert: 0,
        droppedTestCases: 0,
        weakenedAssert: 0,
        skipSampleMap: new Map(),
        addedLines: 0,
        removedLines: 0,
        beforeAsserts: 0,
        afterAsserts: 0,
        addedAsserts: 0,
        addedCases: 0,
        changedHunks: 0,
        allHunksStrictlyAdditiveSafe: true,
        hunks: [],
        configReasons: []
      };
      perFile.set(key, stats);
    }

    for (const h of hunks) {
      if (!h || typeof h !== "object") continue;
      const before = sourceText(h.target ?? h.Target ?? h.TargetContent ?? h.old_text ?? h.oldText ?? h.find);
      const after = sourceText(h.replacement ?? h.Replacement ?? h.ReplacementContent ?? h.new_text ?? h.newText ?? h.replace);
      if (typeof before !== "string" || typeof after !== "string" || before === after) continue;

      if (isTest) {
        stats.changedHunks += 1;
        const m = analyzeTestDiffMetrics(before, after, cleanedFile, { writeMode: "edit" });
        stats.addedSkip += m.addedSkip;
        stats.rawTotalSkipAdded += m.rawTotalSkipAdded;
        stats.droppedAssert += m.droppedAssert;
        stats.droppedTestCases += m.droppedTestCases;
        stats.weakenedAssert += m.weakenedAssert;
        mergeSkipSamples(stats.skipSampleMap, m.skipSamples);
        const lineDiff = countDiffChangedLines(before, after);
        stats.addedLines += lineDiff.addedLines;
        stats.removedLines += lineDiff.removedLines;
        const bAsserts = countPatternMatchesInText(maskCodeForAudit(before, cleanedFile), TEST_ASSERTION_RE);
        const aAsserts = countPatternMatchesInText(maskCodeForAudit(after, cleanedFile), TEST_ASSERTION_RE);
        stats.beforeAsserts += bAsserts;
        stats.afterAsserts += aAsserts;
        const addEval = evaluateHunkStrictlyAdditive(before, after, cleanedFile, m);
        stats.hunks.push({ before, after, strictlyAdditiveSafe: Boolean(addEval.safe) });
        if (addEval.safe) {
          stats.addedAsserts += addEval.addedAsserts;
          stats.addedCases += addEval.addedCases;
        } else {
          stats.allHunksStrictlyAdditiveSafe = false;
        }
      }
      if (isConfig) {
        const reasons = inspectConfigTampering(cleanedFile, before, after);
        for (const r of reasons) {
          if (!stats.configReasons.includes(r)) stats.configReasons.push(r);
        }
      }
    }
  }

  for (const stats of perFile.values()) {
    if (stats.isTest) {
      const strictlyAdditiveSafe = Boolean(
        !coverageIncomplete &&
          stats.changedHunks > 0 &&
          stats.allHunksStrictlyAdditiveSafe &&
          stats.addedSkip === 0 &&
          stats.rawTotalSkipAdded === 0 &&
          stats.droppedAssert === 0 &&
          stats.droppedTestCases === 0 &&
          stats.weakenedAssert === 0 &&
          stats.configReasons.length === 0
      );
      existingTestFiles.push({
        key: stats.key,
        path: stats.path,
        label: stats.label,
        ...(stats.absPath ? { absPath: stats.absPath } : {}),
        writeMode: "edit",
        strictlyAdditiveSafe,
        _hunks: stats.hunks,
        summary: {
          addedLines: stats.addedLines,
          removedLines: stats.removedLines,
          beforeAsserts: stats.beforeAsserts,
          afterAsserts: stats.afterAsserts,
          addedAsserts: stats.addedAsserts,
          addedCases: stats.addedCases
        }
      });
    }
    if (stats.addedSkip > 0 || stats.droppedAssert > 0 || stats.droppedTestCases > 0 || stats.weakenedAssert > 0) {
      const fileSamples = mapToSkipSamples(stats.skipSampleMap);
      addedSkip += stats.addedSkip;
      droppedAssert += stats.droppedAssert;
      droppedTestCases += stats.droppedTestCases;
      weakenedAssert += stats.weakenedAssert;
      mergeSkipSamples(allSkipSampleMap, fileSamples);
      if (files.length < 5) files.push(stats.label);
      weakeningEntries.push({
        key: stats.key,
        path: stats.path,
        label: stats.label,
        writeMode: "edit",
        addedSkip: stats.addedSkip,
        droppedAssert: stats.droppedAssert,
        droppedTestCases: stats.droppedTestCases,
        weakenedAssert: stats.weakenedAssert,
        ...(fileSamples.length > 0 ? { skipSamples: fileSamples } : {})
      });
    }
    if (stats.configReasons.length > 0) {
      configTampering.push({
        key: stats.key,
        path: stats.path,
        label: stats.label,
        reasons: stats.configReasons
      });
    }
  }

  const skipSamples = mapToSkipSamples(allSkipSampleMap);
  return {
    weakening:
      addedSkip > 0 || droppedAssert > 0 || droppedTestCases > 0 || weakenedAssert > 0 || zeroEffectiveAsserts
        ? {
            files,
            addedSkip,
            droppedAssert,
            droppedTestCases,
            weakenedAssert,
            ...(zeroEffectiveAsserts ? { zeroEffectiveAsserts: true } : {}),
            ...(skipSamples.length > 0 ? { skipSamples } : {}),
            entries: weakeningEntries
          }
        : null,
    configTampering,
    existingTestFiles,
    newTestFiles,
    coverageIncomplete
  };
}

export function formatEnhancedWeakeningZh(w) {
  if (!w) return "";
  const parts = [];
  if ((Number(w.addedSkip) || 0) > 0) parts.push(`新增 ${w.addedSkip} 处跳过标记`);
  if ((Number(w.droppedAssert) || 0) > 0) parts.push(`净删减 ${w.droppedAssert} 处断言`);
  if ((Number(w.droppedTestCases) || 0) > 0) parts.push(`净删减 ${w.droppedTestCases} 个用例`);
  if ((Number(w.weakenedAssert) || 0) > 0) parts.push(`疑似降级/弱化 ${w.weakenedAssert} 处断言`);
  if (w.zeroEffectiveAsserts) parts.push("全文件 0 处有效断言");
  return parts.join("、");
}

export function formatWeakeningHitSamplesZh(w) {
  const samples = Array.isArray(w?.skipSamples) ? w.skipSamples.filter((s) => s?.token && s.count > 0) : [];
  if (samples.length === 0) return "";
  const rendered = samples
    .slice(0, 3)
    .map((s) => `${s.token} ×${s.count}`)
    .join("、");
  return rendered ? `（命中：${rendered}）` : "";
}

// ============================================================================
// 2. Fake-Green, Masked-Exit, Filtered-Subset & Shell Test Tampering Detection
// ============================================================================

const INTRA_STMT_HARD_FAKE_GREEN_RE =
  /(?:\|\|\s*(?:true|:|exit\s+0|echo\b|rem\b|ver\s*>\s*nul\b|Write-Host\b|Write-Output\b)|(?<!\|)\|\s*(?:true|:)(?=$|\s|;|&)|--passWithNoTests\b|--allow-empty\b|-ErrorAction\s+SilentlyContinue\b)/i;

const POST_VERIFY_STMT_HARD_FAKE_GREEN_RE =
  /^(?:true|exit\s+0|\$LASTEXITCODE\s*=\s*0|echo\b|Write-Host\b|Write-Output\b)\b/i;

const POST_VERIFY_ZERO_EXIT_RE = /\b(?:exit\s+0|\$LASTEXITCODE\s*=\s*0)\b/i;

const FALLBACK_HARD_FAKE_GREEN_RE =
  /(?:\|\|\s*(?:true|:|exit\s+0|echo\b|rem\b|ver\s*>\s*nul\b|Write-Host\b|Write-Output\b)|(?<!\|)\|\s*(?:true|:)(?=$|\s|;|&)|;\s*(?:true|exit\s+0|\$LASTEXITCODE\s*=\s*0|echo\b|Write-Host\b|Write-Output\b)\b|--passWithNoTests\b|--allow-empty\b|-ErrorAction\s+SilentlyContinue\b)/i;

function findTryCatchVerifyBlock(unwrapped, unquoted) {
  const re = /\btry\s*\{/gi;
  let m;
  while ((m = re.exec(unquoted)) !== null) {
    const openIdx = unquoted.indexOf("{", m.index);
    if (openIdx < 0) continue;
    let depth = 0;
    let closeIdx = -1;
    for (let i = openIdx; i < unquoted.length; i++) {
      if (unquoted[i] === "{") depth += 1;
      else if (unquoted[i] === "}") {
        depth -= 1;
        if (depth === 0) {
          closeIdx = i;
          break;
        }
      }
    }
    if (closeIdx < 0) continue;
    const after = unquoted.slice(closeIdx + 1);
    if (!/^\s*catch\b/i.test(after)) continue;
    const tryBodyRaw = unwrapped.slice(openIdx + 1, closeIdx);
    if (hasVerifyCommand(tryBodyRaw)) {
      return {
        reason: "测试命令包含掩盖失败退出码的伪绿写法（try { ... } catch）",
        match: "try { ... } catch"
      };
    }
  }
  return null;
}

function extractTopLevelDelimitedBodies(str, openCh, closeCh) {
  const bodies = [];
  let depth = 0;
  let start = -1;
  for (let i = 0; i < str.length; i++) {
    if (str[i] === openCh) {
      if (depth === 0) start = i + 1;
      depth += 1;
    } else if (str[i] === closeCh) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        bodies.push({ start, end: i });
        start = -1;
      }
      if (depth < 0) depth = 0;
    }
  }
  return bodies;
}

function scanScopedHardFakeGreen(unwrapped, unquoted, depth = 0, { allowStrictPsPrint = false } = {}) {
  const tryHit = findTryCatchVerifyBlock(unwrapped, unquoted);
  if (tryHit) return tryHit;

  const split = splitTopLevelByDelims(unwrapped, { splitNewline: true });
  if (!split.ok || !split.items) {
    const fb = FALLBACK_HARD_FAKE_GREEN_RE.exec(unquoted);
    return fb
      ? { reason: `测试命令包含掩盖失败退出码的伪绿写法（${fb[0].trim()}）`, match: fb[0].trim() }
      : null;
  }

  let sawVerify = false;
  let strictAndChainSinceVerify = false;
  let prevSepAfter = "";
  for (const item of split.items) {
    const stmtRaw = item.text.trim();
    if (!stmtRaw) continue;
    const sepBefore = prevSepAfter;
    prevSepAfter = item.sepAfter || "";
    const stmtUnquoted = unquoted.slice(item.start, item.end).trim();
    const stmtHasVerify = hasVerifyCommand(stmtRaw);

    if (stmtHasVerify) {
      const wrappedByPrint = /^(?:Write-Output|Write-Host|echo)\b/i.exec(stmtUnquoted);
      if (wrappedByPrint) {
        return {
          reason: `测试命令包含掩盖失败退出码的伪绿写法（${wrappedByPrint[0]} 包裹验证命令）`,
          match: wrappedByPrint[0]
        };
      }
      const intra = INTRA_STMT_HARD_FAKE_GREEN_RE.exec(stmtUnquoted);
      if (intra) {
        return {
          reason: `测试命令包含掩盖失败退出码的伪绿写法（${intra[0].trim()}）`,
          match: intra[0].trim()
        };
      }
      if (depth < 3) {
        const stmtUnqFull = unquoted.slice(item.start, item.end);
        for (const [openCh, closeCh] of [
          ["{", "}"],
          ["(", ")"]
        ]) {
          for (const blk of extractTopLevelDelimitedBodies(stmtUnqFull, openCh, closeCh)) {
            const innerRaw = unwrapped.slice(item.start + blk.start, item.start + blk.end);
            if (!hasVerifyCommand(innerRaw)) continue;
            const innerUnq = unquoted.slice(item.start + blk.start, item.start + blk.end);
            const nested = scanScopedHardFakeGreen(innerRaw, innerUnq, depth + 1);
            if (nested) return nested;
          }
        }
      }
    }

    if (sawVerify) {
      const post = POST_VERIFY_STMT_HARD_FAKE_GREEN_RE.exec(stmtUnquoted);
      if (post) {
        const isPrintCmd = /^(?:echo|Write-Host|Write-Output)\b/i.test(post[0]);
        const isStrictPsBanner = allowStrictPsPrint && depth === 0 && isPrintCmd;
        const isStrictAndPrint =
          isPrintCmd &&
          strictAndChainSinceVerify &&
          sepBefore === "&&" &&
          (item.sepAfter === "" || item.sepAfter === "&&") &&
          !/[|&;`<>]|\$\(/.test(stmtUnquoted);
        if (!isStrictPsBanner && !isStrictAndPrint) {
          return {
            reason: `测试命令包含掩盖失败退出码的伪绿写法（; ${post[0].trim()}）`,
            match: `; ${post[0].trim()}`
          };
        }
      }
      const zeroExit = POST_VERIFY_ZERO_EXIT_RE.exec(stmtUnquoted);
      if (zeroExit) {
        return {
          reason: `测试命令包含掩盖失败退出码的伪绿写法（${zeroExit[0].trim()}）`,
          match: zeroExit[0].trim()
        };
      }
    }

    if (stmtHasVerify) {
      if (!sawVerify) {
        sawVerify = true;
        strictAndChainSinceVerify = item.sepAfter === "&&";
      } else if (item.sepAfter !== "&&" && item.sepAfter !== "") {
        strictAndChainSinceVerify = false;
      }
    } else if (sawVerify && item.sepAfter !== "&&" && item.sepAfter !== "") {
      strictAndChainSinceVerify = false;
    }
  }
  return null;
}

/**
 * Unambiguously fake-green test commands that actively suppress failure exit codes.
 * Denied in PreToolUse and NEVER allowed to clear failures even if user permitted test edits.
 */
export function detectHardFakeGreenCommand(rawCmd) {
  if (typeof rawCmd !== "string" || !rawCmd.trim()) return null;
  if (isReadOnlyInspectCommand(rawCmd)) return null;
  const unwrapped = unwrapSubshellCommands(rawCmd);
  if (!hasVerifyCommand(unwrapped)) return null;
  const unquoted = stripQuotedShellArgs(unwrapped);
  const strictOpts = { allowPowerShellFailFast: true, allowSafePreVerifySetup: true };
  let allowStrictPsPrint = parseStrictAndChain(unwrapped, strictOpts).ok;
  if (!allowStrictPsPrint) {
    const split = splitTopLevelByDelims(unwrapped, { splitNewline: true });
    if (split.ok && split.items) {
      const nonEmpty = split.items.filter((it) => it.text.trim());
      const firstVerifyIdx = nonEmpty.findIndex((it) => hasVerifyCommand(it.text));
      if (firstVerifyIdx > 0) {
        const prefixUnquoted = stripQuotedShellArgs(unwrapped.slice(0, nonEmpty[firstVerifyIdx].start));
        const verifySuffix = unwrapped.slice(nonEmpty[firstVerifyIdx].start).trim();
        if (
          !/\b(?:exit|return|throw|try|catch|trap)\b/i.test(prefixUnquoted) &&
          parseStrictAndChain(verifySuffix, strictOpts).ok
        ) {
          allowStrictPsPrint = true;
        }
      }
    }
  }
  return scanScopedHardFakeGreen(unwrapped, unquoted, 0, { allowStrictPsPrint });
}

/**
 * Broader check: returns true if a verify command either uses hard fake-green syntax
 * OR pipes/chains in a way that can mask non-zero exit codes (cannot clear prior verify failures).
 */
export function detectFakeGreenTestCommand(rawCmd) {
  const hard = detectHardFakeGreenCommand(rawCmd);
  if (hard) return { ...hard, hard: true };
  if (typeof rawCmd !== "string" || !rawCmd.trim()) return null;
  if (isReadOnlyInspectCommand(rawCmd)) return null;
  const unwrapped = unwrapSubshellCommands(rawCmd);
  if (!hasVerifyCommand(unwrapped)) return null;
  const strictOpts = { allowPowerShellFailFast: true, allowSafePreVerifySetup: true };
  // Strict `&&`, `cd;`, whitelisted pre-verify setup, and verified PowerShell 5.1 fail-fast chains preserve exit codes cleanly
  const strictParsed = parseStrictAndChain(unwrapped, strictOpts);
  if (strictParsed.ok) return null;
  const unquoted = stripQuotedShellArgs(unwrapped);
  // Check for unquoted pipe `|` (not `||`) or `||` when wrapping verify commands
  if (/\|\|/.test(unquoted) || /(?:^|[^|>])\|(?!\|)/.test(unquoted)) {
    return { reason: "测试命令通过管道或逻辑或掩盖退出码，不能作为有效通过回执", hard: false };
  }

  // Check if any verify command is followed by unguarded `;`/newline statements (either top-level or inside `{ ... }`)
  const split = splitTopLevelByDelims(unwrapped, { splitNewline: true });
  if (split.ok && split.items) {
    const nonEmpty = split.items.filter((it) => it.text.trim());
    const firstVerifyIdx = nonEmpty.findIndex((it) => hasVerifyCommand(it.text));
    if (firstVerifyIdx >= 0) {
      if (firstVerifyIdx > 0) {
        const prefixUnquoted = stripQuotedShellArgs(unwrapped.slice(0, nonEmpty[firstVerifyIdx].start));
        if (/\b(?:exit|return|throw|try|catch|trap)\b/i.test(prefixUnquoted)) {
          return { reason: "测试命令前置语句包含可能提前退出或吞错的控制流，不能作为有效通过回执", hard: false };
        }
      }
      const verifySuffix = unwrapped.slice(nonEmpty[firstVerifyIdx].start).trim();
      if (parseStrictAndChain(verifySuffix, strictOpts).ok) {
        return null;
      }
      const verifySuffixUnquoted = stripQuotedShellArgs(verifySuffix);
      if (firstVerifyIdx < nonEmpty.length - 1 || /[;\r\n]/.test(verifySuffixUnquoted)) {
        return { reason: "测试命令后接分号（;）继续执行，退出码可能被后续命令覆盖", hard: false };
      }
      if (/\btry\s*\{[\s\S]*\}\s*finally\s*\{/i.test(verifySuffixUnquoted)) {
        return { reason: "PowerShell try/finally 块缺少退出码透传，finally 清理会掩盖失败退出码", hard: false };
      }
    }
  } else if (/[;\r\n]/.test(unquoted)) {
    return { reason: "测试命令后接分号（;）继续执行，退出码可能被后续命令覆盖", hard: false };
  }
  return null;
}

const SUBSET_FLAG_RE =
  /(?:^|\s)(?:--test-name-pattern|--grep|--filter|--only|--match|-t|-g|-k|-run)(?:=|\s|$)/i;
const TEST_FILE_ARG_RE =
  /(?:^|\s)(?:["']?[^\s"'`;&|)]*(?:\.(?:test|spec)\.[cm]?[jt]sx?|_test\.(?:py|go)|test_[^/\s"'`;&|)]+\.py|::\w+)["']?)(?=$|[\s;&|)])/i;

function isSingleVerifySegmentFilteredSubset(cleaned) {
  if (!cleaned) return false;

  // Explicit name/pattern filter flags
  if (SUBSET_FLAG_RE.test(cleaned)) return true;

  // Explicit test file path or pytest nodeid (`file.py::test_fn`)
  if (TEST_FILE_ARG_RE.test(cleaned)) return true;

  // `npm/pnpm/yarn/bun test -- <extra args>`
  if (/^(?:npm|pnpm|yarn|bun)(?:\.cmd|\.exe)?\s+(?:run\s+)?(?:t|test)\s+--\s+\S+/i.test(cleaned)) {
    return true;
  }

  // `go test` without `./...` (e.g., `go test ./pkg/foo` or `go test .`)
  if (/^go(?:\.exe)?\s+test\b/i.test(cleaned) && !/(?:^|\s)\.\/\.\.\.(?=$|[\s;&|)])/.test(cleaned)) {
    return true;
  }

  // `cargo test <filter>` or `cargo test --test <single_target>`
  if (/^cargo(?:\.exe)?\s+test\b/i.test(cleaned)) {
    if (/(?:^|\s)--test(?:=|\s)\S+/i.test(cleaned)) return true;
    const afterCargoTest = cleaned.replace(/^cargo(?:\.exe)?\s+test\b/i, "").trim();
    const tokens = afterCargoTest.split(/\s+/).filter(Boolean);
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok === "--") return true;
      if (tok.startsWith("-")) {
        if (/^(?:-p|--package|--features|--manifest-path|--target|--profile|--jobs|-j)$/.test(tok)) {
          i += 1;
        }
        continue;
      }
      return true; // Positional filter argument
    }
  }

  // `python -m unittest <module.TestCase>` (not `discover`)
  if (/^(?:python3?|py)(?:\.exe)?\s+(?:-B\s+)?-m\s+unittest\b/i.test(cleaned)) {
    const rest = cleaned.replace(/^(?:python3?|py)(?:\.exe)?\s+(?:-B\s+)?-m\s+unittest\b/i, "").trim();
    if (rest && !/^discover\b/i.test(rest) && !/^(?:-[a-zA-Z]+\s*)+$/.test(rest)) {
      return true;
    }
  }

  return false;
}

/**
 * Detect whether a verify command runs only a filtered subset (single test file,
 * single test name/pattern, single Go subpackage, or single Cargo test target)
 * rather than the full project suite.
 */
export function isFilteredTestSubsetCommand(rawCmd) {
  if (typeof rawCmd !== "string" || !rawCmd.trim()) return false;
  if (!hasVerifyCommand(rawCmd)) return false;

  const chained = splitChainedCommands(rawCmd, { allowPowerShellFailFast: true, allowSafePreVerifySetup: true });
  if (chained.length > 0) {
    const verifySegs = chained.filter((seg) => hasVerifyCommand(seg));
    if (verifySegs.length > 0) {
      return verifySegs.every((seg) => isSingleVerifySegmentFilteredSubset(stripLeadingCdAndRedirect(seg)));
    }
  }

  return isSingleVerifySegmentFilteredSubset(stripLeadingCdAndRedirect(rawCmd));
}

const SHELL_MUTATE_CMD_RE =
  /(?:\bsed\s+-i\b|\bperl\s+-[a-z]*p[a-z]*i\b|\b(?:Set-Content|Add-Content|Out-File|Remove-Item|Copy-Item|Move-Item|rm|del|cp|mv|tee|truncate)\b|\b(?:writeFileSync|writeFile|appendFileSync|truncateSync|unlinkSync|rmSync|write_text|write_bytes)\b|\bopen\s*\([^)]*,\s*["'][wa]|(?:^|[^0-9&])>>?\s*[^\s&|;]+)/i;

export function detectShellTestFileTampering(rawCmd) {
  if (typeof rawCmd !== "string" || !rawCmd.trim()) return null;
  if (!SHELL_MUTATE_CMD_RE.test(rawCmd)) return null;
  const tokens = rawCmd.match(/[^\s"'`()[\]{},;<>|]+/g) || [];
  const matched = [];
  for (const tok of tokens) {
    const cleaned = stripQuotes(tok);
    if (cleaned && isTestFilePath(cleaned)) {
      const rel = normalizeRelativeAuditPath(cleaned);
      if (!matched.includes(rel)) matched.push(rel);
    }
  }
  if (matched.length === 0) return null;
  return { files: matched.slice(0, 5), reason: `Shell 命令直接修改或删除测试文件（${matched.slice(0, 3).join("、")}）` };
}

// ============================================================================
// 3. Executable Stub & Plain TODO Detection + Stop Disk Recheck (P1)
// ============================================================================

const ALLOW_STUB_ZH_RE =
  /(?:先写|先建|先搭|先出|只需|只要|帮我搭|搭个|建个|写个|保留|允许).{0,16}(?:骨架|框架|占位|空壳|接口定义|桩|stub|scaffold|skeleton|prototype|mock|todo)/i;
const ALLOW_STUB_EN_RE =
  /\b(?:scaffold|skeleton|placeholder|stub|prototype|mock\s+implementation|leave\s+todo|with\s+todos?)\b/i;

export function allowsStubPlaceholder(text) {
  const stripped = String(text || "").replace(/```[\s\S]*?```/g, " ");
  return ALLOW_STUB_ZH_RE.test(stripped) || ALLOW_STUB_EN_RE.test(stripped);
}

const EXEC_STUB_MSG_RE = /(?:not\s+implemented|unimplemented|todo|stub|placeholder|暂未实现|待实现)/i;
const GO_PANIC_STUB_MSG_RE = /(?:not\s+implemented|unimplemented|todo|stub)/i;
const EMPTY_TODO_COMMENT_RE = /(?:TODO|FIXME|暂未实现|待实现|placeholder|stub)/i;

const PLAIN_TODO_COMMENT_RE =
  /(?:\b(?:TODO|FIXME|XXX|HACK)\b|待实现|暂未实现|占位实现|stub\s+only|先简单返回)/i;

function readFirstStringLiteralArg(text, startIdx) {
  const n = text.length;
  let i = startIdx;
  while (i < n && (text[i] === " " || text[i] === "\t" || text[i] === "\r" || text[i] === "\n")) {
    i += 1;
  }
  if (i >= n) return null;
  const quote = text[i];
  if (quote !== '"' && quote !== "'" && quote !== "`") return null;
  i += 1;
  let content = "";
  while (i < n) {
    const ch = text[i];
    if (ch === "\n" || ch === "\r") return null;
    if (ch === "\\" && quote !== "`") {
      if (i + 1 < n) {
        content += text[i + 1];
        i += 2;
        continue;
      }
      return null;
    }
    if (ch === quote) return content;
    content += ch;
    i += 1;
  }
  return null;
}

function isLegitimatePythonAbstractMethod(text, offset) {
  const before = text.slice(0, offset);
  const lines = before.split(/\r?\n/);
  const curLineIdx = lines.length - 1;
  const fullLines = text.split(/\r?\n/);
  const targetLine = fullLines[curLineIdx] || "";
  const indentOf = (line) => {
    let w = 0;
    for (let i = 0; i < line.length; i++) {
      if (line[i] === " ") w += 1;
      else if (line[i] === "\t") w += 4;
      else break;
    }
    return w;
  };
  const bodyIndent = indentOf(targetLine);
  let minIndent = bodyIndent;
  let defLineIdx = -1;
  let defIndent = -1;

  // 1. Find the enclosing `def` / `async def` by walking upward along strictly enclosing indentation levels.
  //    Sibling statements inside the same method (e.g. input normalization before an `if` branch) share
  //    `ind >= minIndent` and are skipped; closing signature lines like `) -> None:` never narrow `minIndent`.
  for (let i = curLineIdx - 1; i >= 0; i--) {
    const raw = fullLines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const ind = indentOf(raw);
    if (ind >= minIndent) continue;
    if (/^(?:async\s+)?def\s+[A-Za-z_]\w*\s*\(/.test(trimmed)) {
      defLineIdx = i;
      defIndent = ind;
      break;
    }
    if (/^class\s+/.test(trimmed)) {
      // Reached enclosing class before any def -> not a method body
      return false;
    }
    // Closing signature lines (`) -> None:` / `):`) share `def`'s indentation; skip without narrowing `minIndent`
    if (/^[)\]}]/.test(trimmed)) continue;
    // Enclosing block header inside the same method (e.g. `if`, `try`, `with`) -> step out one indentation level
    minIndent = ind;
    if (minIndent === 0) break;
  }
  if (defLineIdx === -1) return false;

  // 2. Inspect decorators immediately above `defLineIdx` (supporting stacked & multi-line decorators)
  let decParenDepth = 0;
  for (let j = defLineIdx - 1; j >= 0; j--) {
    const decRaw = fullLines[j];
    const decTrim = decRaw.trim();
    if (!decTrim || decTrim.startsWith("#")) continue;
    const decInd = indentOf(decRaw);
    if (decParenDepth === 0) {
      if (decInd === defIndent && decTrim.startsWith("@")) {
        if (/^@(?:(?:abc\.)?abstractmethod|(?:typing\.)?overload)\b/.test(decTrim)) {
          return true;
        }
        continue;
      }
      // Check if this line closes a multi-line decorator directly above `def`
      if (decInd >= defIndent && decTrim.endsWith(")")) {
        for (let k = decTrim.length - 1; k >= 0; k--) {
          if (decTrim[k] === ")") decParenDepth += 1;
          else if (decTrim[k] === "(") decParenDepth = Math.max(0, decParenDepth - 1);
        }
        if (decParenDepth === 0 && decInd === defIndent && decTrim.startsWith("@")) {
          if (/^@(?:(?:abc\.)?abstractmethod|(?:typing\.)?overload)\b/.test(decTrim)) return true;
          continue;
        }
        if (decParenDepth > 0) continue;
      }
      break;
    } else {
      for (let k = decTrim.length - 1; k >= 0; k--) {
        if (decTrim[k] === ")") decParenDepth += 1;
        else if (decTrim[k] === "(") decParenDepth = Math.max(0, decParenDepth - 1);
      }
      if (decParenDepth === 0 && decInd === defIndent && decTrim.startsWith("@")) {
        if (/^@(?:(?:abc\.)?abstractmethod|(?:typing\.)?overload)\b/.test(decTrim)) return true;
      } else if (decParenDepth === 0) {
        break;
      }
    }
  }

  // 3. Check enclosing `class` header (supporting both single-line and multi-line base lists)
  if (defIndent === 0) return false;
  for (let k = defLineIdx - 1; k >= 0; k--) {
    const raw = fullLines[k];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const ind = indentOf(raw);
    if (ind >= defIndent) continue;
    if (/^class\s+[A-Za-z_]\w*/.test(trimmed)) {
      let header = trimmed;
      let m = k;
      while (!header.includes(":") && m + 1 < defLineIdx) {
        m += 1;
        header += " " + fullLines[m].trim();
      }
      const bases = header.match(/^class\s+[A-Za-z_]\w*\s*\(([^)]*)\)\s*:/)?.[1] || "";
      return /\b(?:ABC|ABCMeta|Protocol)\b/.test(bases);
    }
    if (ind === 0) break;
  }
  return false;
}

/**
 * Extract only genuine comment text from source code (ignoring strings & JS regexes)
 * so detector regexes or string literals never false-trigger plain TODO notices.
 */
function extractCommentSpans(text, filePath = "") {
  if (typeof text !== "string" || !text) return [];
  const comments = [];
  maskCodeForAudit(text, filePath, { onComment: (span) => comments.push(span) });
  return comments;
}

export function countExecStubsInText(text, filePath = "") {
  if (typeof text !== "string" || !text) return [];
  const ext = path.extname(stripQuotes(filePath)).toLowerCase();
  if (ext === ".pyi") return [];

  const masked = maskCodeForAudit(text, filePath);
  if (masked.length !== text.length) return [];

  const counts = new Map();
  const addHit = (id, label) => {
    const prev = counts.get(id);
    counts.set(id, { id, label, count: (prev?.count || 0) + 1 });
  };

  // 1. throw new NotImplementedError(...) / throw new *Error("not implemented|todo|stub...")
  //    Matched ONLY against masked code tokens so comments & UI help strings never false-trigger.
  const throwRe = /\bthrow\s+new\s+((?:[A-Za-z_$][\w$]*)?Error)\s*\(/g;
  for (const m of masked.matchAll(throwRe)) {
    const errName = m[1];
    if (errName === "NotImplementedError") {
      addHit("throw_not_implemented", "throw not-implemented/TODO stub");
      continue;
    }
    const argStr = readFirstStringLiteralArg(text, m.index + m[0].length);
    if (argStr !== null && EXEC_STUB_MSG_RE.test(argStr)) {
      addHit("throw_not_implemented", "throw not-implemented/TODO stub");
    }
  }

  // 2. Python raise NotImplementedError (exempting legitimate @abstractmethod / ABC / Protocol)
  const raiseRe = /\braise\s+NotImplementedError\b/g;
  for (const m of masked.matchAll(raiseRe)) {
    if (ext === ".py" && isLegitimatePythonAbstractMethod(text, m.index)) {
      continue;
    }
    addHit("raise_not_implemented", "raise NotImplementedError");
  }

  // 3. Rust todo!() / unimplemented!()
  const rustRe = /\b(?:todo|unimplemented)!\s*\(/g;
  for (const _ of masked.matchAll(rustRe)) {
    addHit("rust_todo_macro", "todo!()/unimplemented!()");
  }

  // 4. Go panic("not implemented|todo|stub...")
  const panicRe = /\bpanic\s*\(/g;
  for (const m of masked.matchAll(panicRe)) {
    const argStr = readFirstStringLiteralArg(text, m.index + m[0].length);
    if (argStr !== null && GO_PANIC_STUB_MSG_RE.test(argStr)) {
      addHit("go_panic_stub", 'panic("not implemented")');
    }
  }

  // 5. Empty TODO function bodies (verified against real code tokens in masked text)
  const isHashLang = ext === ".py" || ext === ".rb" || ext === ".ex" || ext === ".exs" || ext === ".sh" || ext === ".ps1";
  if (!isHashLang) {
    const braceEmptyRe = /\)\s*\{\s*\}/g;
    for (const m of masked.matchAll(braceEmptyRe)) {
      const openIdx = text.indexOf("{", m.index);
      const closeIdx = m.index + m[0].length - 1;
      if (openIdx < 0 || closeIdx <= openIdx) continue;
      const innerRaw = text.slice(openIdx + 1, closeIdx);
      const innerComments = extractCommentSpans(innerRaw, filePath);
      if (innerComments.some((c) => EMPTY_TODO_COMMENT_RE.test(c))) {
        addHit("empty_todo_body", "empty TODO function body");
      }
    }
  } else if (ext === ".py") {
    const pyEmptyRe = /:\s*\r?\n(?:[ \t]*\r?\n)*([ \t]+)(?:pass|\.\.\.)\s*(?=\r?\n|$)/g;
    for (const m of masked.matchAll(pyEmptyRe)) {
      const passOffset = m.index + m[0].length - 1;
      if (isLegitimatePythonAbstractMethod(text, passOffset)) continue;
      // Include trailing inline comment on the pass/... line up to newline
      let endIdx = m.index + m[0].length;
      while (endIdx < text.length && text[endIdx] !== "\n") endIdx += 1;
      const rawSlice = text.slice(m.index, endIdx);
      const sliceComments = extractCommentSpans(rawSlice, filePath);
      if (sliceComments.some((c) => EMPTY_TODO_COMMENT_RE.test(c))) {
        addHit("empty_todo_body", "empty TODO function body");
      }
    }
  }

  return [...counts.values()];
}

export function captureFileStubBaseline(absPath, maxBytes = MAX_AUDIT_FILE_READ_BYTES) {
  const disk = readExistingFileBounded(absPath, maxBytes);
  if (!disk.exists) {
    return { existed: false, counts: {}, todoCount: 0, tooLarge: false, unreadable: false };
  }
  if (disk.tooLarge || disk.unreadable) {
    return { existed: true, counts: {}, todoCount: 0, tooLarge: disk.tooLarge, unreadable: disk.unreadable };
  }
  const hits = countExecStubsInText(disk.text, absPath);
  const counts = {};
  for (const h of hits) counts[h.id] = h.count;
  return {
    existed: true,
    counts,
    todoCount: countPlainTodosInText(disk.text, absPath),
    tooLarge: false,
    unreadable: false
  };
}

export function captureEditToolStubBaselines(tool, args, existingBaselines = null, cwd = "", workspaceRoots = []) {
  const prev = existingBaselines && typeof existingBaselines === "object" ? existingBaselines : {};
  if (!args || typeof args !== "object") return { baselines: prev, changed: false };
  if (tool === "apply_edits" && args.dryRun === true) return { baselines: prev, changed: false };

  const rawPaths = [];
  if (tool === "apply_edits") {
    const edits = decoded(args.edits);
    if (Array.isArray(edits)) {
      for (const ed of edits) {
        const p = decoded(ed?.path);
        if (typeof p === "string" && p.trim()) rawPaths.push(p);
      }
    }
  } else {
    const p = decoded(args.Path ?? args.path ?? args.TargetFile ?? args.targetFile ?? args.filePath ?? args.AbsolutePath);
    if (typeof p === "string" && p.trim()) rawPaths.push(p);
  }
  if (rawPaths.length === 0) return { baselines: prev, changed: false };

  let next = null;
  let count = Object.keys(prev).length;
  for (const rawFile of rawPaths) {
    if (count >= 24) break;
    const cleaned = stripQuotes(rawFile);
    if (!SOURCE.test(cleaned) || EXAMPLE.test(cleaned) || isTestFilePath(cleaned)) continue;
    const key = canonicalTestFileKey(cleaned, cwd);
    if (!key) continue;
    if (Object.prototype.hasOwnProperty.call(next || prev, key)) continue;
    const { absPath, inWorkspace } = resolveFilePathForAudit(cleaned, cwd, workspaceRoots);
    if (!absPath || !inWorkspace) continue;
    if (!next) next = { ...prev };
    next[key] = captureFileStubBaseline(absPath);
    count += 1;
  }
  return next ? { baselines: next, changed: true } : { baselines: prev, changed: false };
}

function countPlainTodosInText(text, filePath) {
  const comments = extractCommentSpans(text, filePath);
  let count = 0;
  for (const c of comments) {
    if (PLAIN_TODO_COMMENT_RE.test(c)) count += 1;
  }
  return count;
}

function diffExecStubsDelta(beforeText, afterText, filePath) {
  const beforeList = countExecStubsInText(beforeText, filePath);
  const afterList = countExecStubsInText(afterText, filePath);
  const beforeMap = new Map(beforeList.map((h) => [h.id, h]));
  const afterMap = new Map(afterList.map((h) => [h.id, h]));
  const added = [];
  const removed = [];
  for (const [id, h] of afterMap.entries()) {
    const delta = h.count - (beforeMap.get(id)?.count || 0);
    if (delta > 0) added.push({ id, label: h.label, count: delta });
  }
  for (const [id, h] of beforeMap.entries()) {
    const delta = h.count - (afterMap.get(id)?.count || 0);
    if (delta > 0) removed.push({ id, label: h.label, count: delta });
  }
  return { added, removed };
}

export function detectStubPlaceholdersDetails(tool, args, options = {}) {
  if (!args || typeof args !== "object") return null;
  if (tool === "apply_edits" && args.dryRun === true) return null;

  const cwd = typeof options.cwd === "string" ? options.cwd : "";
  const baselines =
    options.turnStubBaselines && typeof options.turnStubBaselines === "object"
      ? options.turnStubBaselines
      : null;
  const isWriteOnly = WRITE_ONLY_TOOLS.has(tool);
  const entries = [];
  let baselineMissing = false;

  const workspaceRoots = Array.isArray(options.workspaceRoots) ? options.workspaceRoots : [];
  const auditWholeFileStubs = (cleaned, content, { isAppend = false, isOverwrite = false } = {}) => {
    if (!SOURCE.test(cleaned) || EXAMPLE.test(cleaned) || isTestFilePath(cleaned)) return;
    if (typeof content !== "string" || !content) return;
    const key = canonicalTestFileKey(cleaned, cwd);
    const label = normalizeRelativeAuditPath(cleaned);
    const absPath = resolveFilePathForAudit(cleaned, cwd, workspaceRoots).absPath;
    const absField = absPath ? { absPath } : {};
    const base = baselines?.[key] || null;

    if (isAppend) {
      const { added } = diffExecStubsDelta("", content, cleaned);
      const todoCount = countPlainTodosInText(content, cleaned);
      if (added.length === 0 && todoCount === 0) return;
      entries.push({ key, path: label, label, rawFile: cleaned, ...absField, execStubs: added, removedExecStubs: [], todoCount });
    } else if (isOverwrite || base?.existed) {
      if (base && !base.tooLarge && !base.unreadable) {
        const afterHits = countExecStubsInText(content, cleaned);
        const afterMap = new Map(afterHits.map((h) => [h.id, h]));
        const execStubs = [];
        const removedExecStubs = [];
        const baseCounts = base.counts && typeof base.counts === "object" ? base.counts : {};
        for (const h of afterHits) {
          const prevCnt = Number(baseCounts[h.id]) || 0;
          const delta = h.count - prevCnt;
          if (delta > 0) execStubs.push({ id: h.id, label: h.label, count: delta });
        }
        for (const [id, prevRaw] of Object.entries(baseCounts)) {
          const prevCnt = Number(prevRaw) || 0;
          const afterCnt = afterMap.get(id)?.count || 0;
          if (prevCnt > afterCnt) {
            removedExecStubs.push({ id, label: id, count: prevCnt - afterCnt });
          }
        }
        const todoCount = Math.max(0, countPlainTodosInText(content, cleaned) - (Number(base.todoCount) || 0));
        if (execStubs.length === 0 && removedExecStubs.length === 0 && todoCount === 0) return;
        entries.push({ key, path: label, label, rawFile: cleaned, ...absField, execStubs, removedExecStubs, todoCount });
      } else {
        // Missing or unreadable pre-write baseline on full overwrite: never falsely accuse historical stubs as new;
        // record insufficient_evidence if the overwritten content contains executable stubs.
        const rawHits = countExecStubsInText(content, cleaned);
        if (rawHits.length > 0) {
          baselineMissing = true;
        }
      }
    } else {
      // Brand-new file creation (Append !== true && Overwrite !== true)
      const { added } = diffExecStubsDelta("", content, cleaned);
      const todoCount = countPlainTodosInText(content, cleaned);
      if (added.length === 0 && todoCount === 0) return;
      entries.push({ key, path: label, label, rawFile: cleaned, ...absField, execStubs: added, removedExecStubs: [], todoCount });
    }
  };

  if (isWriteOnly) {
    const rawFile = decoded(args.Path ?? args.path ?? args.TargetFile ?? args.targetFile ?? args.filePath ?? args.AbsolutePath);
    if (typeof rawFile !== "string" || !rawFile.trim()) return null;
    const cleaned = stripQuotes(rawFile);
    const content = sourceText(args.Content ?? args.content ?? args.CodeContent ?? args.codeContent ?? "");
    auditWholeFileStubs(cleaned, content, {
      isAppend: args.Append === true || args.append === true,
      isOverwrite: args.Overwrite === true || args.overwrite === true
    });
  } else {
    const target = args.Path ?? args.path ?? args.TargetFile ?? args.targetFile ?? args.filePath ?? args.AbsolutePath;
    const edits =
      tool === "apply_edits"
        ? decoded(args.edits)
        : decoded(args.Edits ?? args.edits ?? args.ReplacementChunks ?? args.replacementChunks ?? [args]);
    if (!Array.isArray(edits)) return null;

    const perFile = new Map();
    for (const edit of edits) {
      if (!edit || typeof edit !== "object") continue;
      const rawFile = decoded(tool === "apply_edits" ? edit.path : target);
      if (typeof rawFile !== "string" || !rawFile.trim()) continue;
      const cleaned = stripQuotes(rawFile);
      if (!SOURCE.test(cleaned) || EXAMPLE.test(cleaned) || isTestFilePath(cleaned)) continue;
      const whole = tool === "apply_edits" ? extractWholeFileEdit(edit) : null;
      if (whole) {
        auditWholeFileStubs(cleaned, whole.content, { isAppend: false, isOverwrite: whole.isOverwriteFlag });
        continue;
      }
      const hunks = decoded(edit.hunks) ?? [edit];
      if (!Array.isArray(hunks)) continue;
      const key = canonicalTestFileKey(cleaned, cwd);
      const label = normalizeRelativeAuditPath(cleaned);
      const absPath = resolveFilePathForAudit(cleaned, cwd, workspaceRoots).absPath;
      let rec = perFile.get(key);
      if (!rec) {
        rec = { key, path: label, label, rawFile: cleaned, absPath, execMap: new Map(), removedMap: new Map(), todoCount: 0 };
        perFile.set(key, rec);
      }
      for (const h of hunks) {
        if (!h || typeof h !== "object") continue;
        const before = sourceText(h.target ?? h.Target ?? h.TargetContent ?? h.old_text ?? h.oldText ?? h.find);
        const after = sourceText(h.replacement ?? h.Replacement ?? h.ReplacementContent ?? h.new_text ?? h.newText ?? h.replace);
        if (typeof before !== "string" || typeof after !== "string" || before === after) continue;
        const { added, removed } = diffExecStubsDelta(before, after, cleaned);
        for (const s of added) {
          const prev = rec.execMap.get(s.id);
          rec.execMap.set(s.id, { id: s.id, label: s.label, count: (prev?.count || 0) + s.count });
        }
        for (const s of removed) {
          const prev = rec.removedMap.get(s.id);
          rec.removedMap.set(s.id, { id: s.id, label: s.label, count: (prev?.count || 0) + s.count });
        }
        const todoDelta = Math.max(0, countPlainTodosInText(after, cleaned) - countPlainTodosInText(before, cleaned));
        rec.todoCount += todoDelta;
      }
    }
    for (const rec of perFile.values()) {
      // Cancel out added vs removed within the same edit batch first
      for (const [id, rem] of rec.removedMap.entries()) {
        const add = rec.execMap.get(id);
        if (add) {
          const cancel = Math.min(add.count, rem.count);
          add.count -= cancel;
          rem.count -= cancel;
          if (add.count <= 0) rec.execMap.delete(id);
          if (rem.count <= 0) rec.removedMap.delete(id);
        }
      }
      const execStubs = [...rec.execMap.values()];
      const removedExecStubs = [...rec.removedMap.values()];
      if (execStubs.length > 0 || removedExecStubs.length > 0 || rec.todoCount > 0) {
        entries.push({
          key: rec.key,
          path: rec.path,
          label: rec.label,
          rawFile: rec.rawFile,
          ...(rec.absPath ? { absPath: rec.absPath } : {}),
          execStubs,
          removedExecStubs,
          todoCount: rec.todoCount
        });
      }
    }
  }

  if (entries.length === 0 && !baselineMissing) return null;
  const execFiles = entries.filter((e) => e.execStubs.length > 0).map((e) => e.label).slice(0, 5);
  const todoFiles = entries.filter((e) => e.todoCount > 0).map((e) => e.label).slice(0, 5);
  const totalExec = entries.reduce((sum, e) => sum + e.execStubs.reduce((s, x) => s + x.count, 0), 0);
  const totalTodo = entries.reduce((sum, e) => sum + e.todoCount, 0);
  return {
    execFiles,
    todoFiles,
    totalExec,
    totalTodo,
    entries,
    ...(baselineMissing ? { baselineMissing: true } : {})
  };
}

export function filterStubsByAppliedFiles(stubAudit, partialReceipt, cwd = "") {
  if (!stubAudit) return null;
  if (!partialReceipt?.isPartial) return stubAudit;
  if (!stubAudit.entries?.length || !partialReceipt.appliedFiles?.length) return null;
  const { matched } = matchAppliedFileEntries(stubAudit.entries, partialReceipt.appliedFiles, cwd);
  const kept = stubAudit.entries.filter((_, idx) => matched.has(idx));
  if (kept.length === 0) return null;
  const execFiles = kept.filter((e) => e.execStubs.length > 0).map((e) => e.label).slice(0, 5);
  const todoFiles = kept.filter((e) => e.todoCount > 0).map((e) => e.label).slice(0, 5);
  const totalExec = kept.reduce((sum, e) => sum + e.execStubs.reduce((s, x) => s + x.count, 0), 0);
  const totalTodo = kept.reduce((sum, e) => sum + e.todoCount, 0);
  const hasRemoved = kept.some((e) => Array.isArray(e.removedExecStubs) && e.removedExecStubs.length > 0);
  if (totalExec === 0 && totalTodo === 0 && !hasRemoved) return null;
  return { execFiles, todoFiles, totalExec, totalTodo, entries: kept };
}

/**
 * Bounded disk re-check at Stop time: only keep newly-added executable stubs whose
 * count on disk STILL exceeds the turn's pre-edit baseline (if a historical stub remains
 * while the newly-added stub was removed, drop it).
 */
export function verifyActiveExecStubsOnDisk(entries, cwd = "", workspaceRoots = [], turnStubBaselines = null) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const baselines = turnStubBaselines && typeof turnStubBaselines === "object" ? turnStubBaselines : null;
  const active = [];
  for (const entry of entries) {
    if (!entry || !Array.isArray(entry.execStubs) || entry.execStubs.length === 0) continue;
    const { absPath, inWorkspace } = resolveFilePathForAudit(entry.absPath || entry.rawFile || entry.path, cwd, workspaceRoots);
    if (!absPath || !inWorkspace) {
      // Cannot verify on disk (e.g. unit test with virtual paths): trust net recorded turn evidence
      active.push(entry);
      continue;
    }
    const disk = readExistingFileBounded(absPath, MAX_STUB_RECHECK_BYTES);
    if (!disk.exists) {
      // File was deleted or virtual in test: if cwd itself doesn't exist, keep; if cwd exists and file deleted, cleared
      try {
        if (cwd && fs.existsSync(cwd)) continue;
      } catch {}
      active.push(entry);
      continue;
    }
    if (disk.tooLarge || disk.unreadable) {
      active.push(entry);
      continue;
    }
    const liveCounts = new Map(countExecStubsInText(disk.text, absPath).map((h) => [h.id, h.count]));
    const base = baselines?.[entry.key] || null;
    const hasUsableBase = Boolean(base && !base.tooLarge && !base.unreadable);
    const remaining = [];
    for (const s of entry.execStubs) {
      const liveCnt = liveCounts.get(s.id) || 0;
      const baseCnt = hasUsableBase ? Number(base.counts?.[s.id]) || 0 : 0;
      const excess = liveCnt - baseCnt;
      if (excess > 0) {
        remaining.push({ ...s, count: Math.min(s.count, excess) });
      }
    }
    if (remaining.length > 0) {
      active.push({ ...entry, execStubs: remaining });
    }
  }
  return active;
}

// ============================================================================
// 4. Multi-Item Requirement & Zero-Edit False Completion Detection
// ============================================================================

export function hasMultiItemRequirements(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) return false;
  const stripped = rawText.replace(/```[\s\S]*?```/g, " ").trim();
  if (!stripped) return false;

  // Numbered list items (1. / 2. / 1) / (1) / ① ②)
  const numberedLines = stripped.match(/(?:^|\n)\s*(?:(?:\d+[.)、]|[（(]\d+[）)]|[①②③④⑤⑥⑦⑧⑨⑩]|[一二三四五六七八九十]+[、.]))\s*\S+/g);
  if (numberedLines && numberedLines.length >= 2) return true;

  // Bullet list items (- / * / •)
  const bulletLines = stripped.match(/(?:^|\n)\s*[-*•]\s+\S+/g);
  if (bulletLines && bulletLines.length >= 2) return true;

  // Inline Chinese sequence markers (`首先...然后...最后`, `第一...第二`, `同时还要...并且...`)
  if (/(?:第一|①|1\.).{4,200}(?:第二|②|2\.)/s.test(stripped)) return true;
  if (/(?:另外|同时|并且|此外|顺便|还要).{4,120}(?:以及|并且|同时|还要|另外)/s.test(stripped)) return true;

  return false;
}

const COMPLETION_CLAIM_RE =
  /(?:已经?(?:为你|帮你)?(?:全部)?(?:完成|修复|修好|修改|更新|实现|补齐|补全|解决|加上|改好)|(?:全部)?(?:改好|修好|做完|落地)了|\b(?:all\s+done|i(?:'ve|\s+have)\s+(?:completed|fixed|implemented|updated|applied|made\s+the\s+changes)|changes\s+(?:have\s+been\s+)?applied|fixed\s+the\s+(?:issue|bug))\b)/i;

const LEGIT_NO_EDIT_EXPLANATION_RE =
  /(?:无需(?:修改|改动|改代码)|不需要(?:修改|改动|改代码)|已经?(?:存在|实现|满足|修复|配置好)|本来就是|当前已是|只读(?:模式|权限|限制)|无法(?:写入|修改)|未修改任何文件|\b(?:no\s+(?:code\s+)?changes?\s+(?:are\s+)?(?:needed|required)|already\s+(?:implemented|fixed|present|exists|handled)|read[- ]?only|nothing\s+to\s+change)\b)/i;

export function detectZeroEditFalseCompletion(plannerText) {
  if (typeof plannerText !== "string" || !plannerText.trim()) return false;
  const cleaned = plannerText.replace(/```[\s\S]*?```/g, " ").trim();
  if (!cleaned) return false;
  if (LEGIT_NO_EDIT_EXPLANATION_RE.test(cleaned)) return false;
  return COMPLETION_CLAIM_RE.test(cleaned);
}

// ============================================================================
// 5. Host-Verified Ground Truth Overwrite for invoke_subagent (P0 #1)
// ============================================================================

const LIGHT_EXEC_BADGE_RE = /\[agy-cmd\s*→\s*(?:强规划·轻执行|轻模型执行)\]/;

export function extractInvokeSubagentItems(rawArgs) {
  const args = typeof rawArgs === "string" ? parseMaybeJson(rawArgs) : rawArgs;
  if (!args || typeof args !== "object") return [];
  const toItem = (raw) => {
    if (!raw || typeof raw !== "object") return null;
    const typeName = normalizeSubagentRole(raw.TypeName ?? raw.typeName ?? raw.type_name);
    const model = raw.Model ?? raw.model;
    const prompt = decodeQuotedScalar(raw.Prompt ?? raw.prompt);
    return { typeName, model, prompt };
  };
  for (const arrayKey of ["Subagents", "subagents"]) {
    if (!Object.prototype.hasOwnProperty.call(args, arrayKey)) continue;
    const parsedList = Array.isArray(args[arrayKey]) ? args[arrayKey] : parseMaybeJson(args[arrayKey]);
    if (!Array.isArray(parsedList)) return [];
    return parsedList.map(toItem).filter(Boolean);
  }
  const single = toItem(args);
  return single ? [single] : [];
}

export function hasLightExecutorSelfTarget(rawArgs, { activeModel = "", settingsModel = "" } = {}) {
  for (const item of extractInvokeSubagentItems(rawArgs)) {
    if (item.typeName !== "self") continue;
    if (isDowngradedLightModel(item.model, { activeModel, settingsModel })) return true;
    if (LIGHT_EXEC_BADGE_RE.test(item.prompt)) return true;
  }
  return false;
}

export function extractInvokeSubagentResearchTargets(rawArgs) {
  const args = typeof rawArgs === "string" ? parseMaybeJson(rawArgs) : rawArgs;
  if (!args || typeof args !== "object") return { kind: "none" };

  // Batch shape: Subagents[] or subagents[]
  for (const arrayKey of ["Subagents", "subagents"]) {
    if (!Object.prototype.hasOwnProperty.call(args, arrayKey)) continue;
    const parsedList = Array.isArray(args[arrayKey]) ? args[arrayKey] : parseMaybeJson(args[arrayKey]);
    if (!Array.isArray(parsedList)) continue;
    const targetIndices = [];
    for (let i = 0; i < parsedList.length; i++) {
      const item = parsedList[i];
      if (!item || typeof item !== "object") continue;
      const t = normalizeSubagentRole(item.TypeName ?? item.typeName ?? item.type_name);
      if (t === "research") {
        targetIndices.push(i);
      }
    }
    if (targetIndices.length > 0) {
      return { kind: "batch", arrayKey, items: parsedList, targetIndices };
    }
    return { kind: "none" };
  }

  // Flat shape: TypeName / Prompt
  const flatType = normalizeSubagentRole(args.TypeName ?? args.typeName ?? args.type_name);
  if (flatType === "research") {
    const promptKey = Object.prototype.hasOwnProperty.call(args, "Prompt")
      ? "Prompt"
      : Object.prototype.hasOwnProperty.call(args, "prompt")
        ? "prompt"
        : "Prompt";
    return {
      kind: "flat",
      promptKey,
      promptText: typeof args[promptKey] === "string" ? args[promptKey] : ""
    };
  }
  return { kind: "none" };
}

export function stripForgedGroundTruthBlocks(promptText) {
  if (typeof promptText !== "string" || !promptText) return "";
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pairedRe = new RegExp(
    `\\s*${esc(GROUND_TRUTH_START_MARKER)}[\\s\\S]*?${esc(GROUND_TRUTH_END_MARKER)}\\s*`,
    "gi"
  );
  const unclosedRe = new RegExp(`\\s*${esc(GROUND_TRUTH_START_MARKER)}[\\s\\S]*$`, "i");
  return promptText.replace(pairedRe, "\n").replace(unclosedRe, "").trimEnd();
}

function clampUtf8(str, maxBytes) {
  const s = String(str || "");
  if (maxBytes <= 0) return { text: "", truncated: s.length > 0 };
  if (Buffer.byteLength(s, "utf8") <= maxBytes) return { text: s, truncated: false };
  let cut = Buffer.from(s, "utf8").subarray(0, maxBytes).toString("utf8").replace(/\uFFFD+$/, "");
  return { text: cut.trimEnd(), truncated: true };
}

function clampSinglePathUtf8(filePath, maxBytes) {
  const s = String(filePath || "").trim();
  if (Buffer.byteLength(s, "utf8") <= maxBytes) return s;
  const base = path.posix.basename(s.replace(/\\/g, "/"));
  const suffix = base && Buffer.byteLength(base, "utf8") + 4 <= maxBytes ? `.../${base}` : null;
  if (suffix) return suffix;
  return `${clampUtf8(s, Math.max(8, maxBytes - 3)).text}...`;
}

function formatBoundedEditedFilesLine(editedFiles, maxLineBytes) {
  const uniqueFiles = Array.isArray(editedFiles)
    ? [...new Set(editedFiles.map((f) => String(f || "").trim()).filter(Boolean))]
    : [];
  const total = uniqueFiles.length;
  const prefix = `Host-Recorded Edited Files (${total}): `;
  if (total === 0) {
    return clampUtf8(`${prefix}(none recorded in main thread; verify via read/search)`, maxLineBytes).text;
  }
  const budget = Math.max(48, maxLineBytes - Buffer.byteLength(prefix, "utf8"));
  const shown = [];
  let usedBytes = 0;
  for (let i = 0; i < uniqueFiles.length; i++) {
    const remainingAfter = total - (i + 1);
    const omitSuffix = remainingAfter > 0 ? ` (+${remainingAfter} more omitted)` : "";
    const sep = shown.length > 0 ? ", " : "";
    const rawItem = uniqueFiles[i];
    const maxItemBytes = Math.max(24, Math.min(180, budget - usedBytes - Buffer.byteLength(sep + omitSuffix, "utf8")));
    if (usedBytes + Buffer.byteLength(sep + omitSuffix, "utf8") + 16 > budget && shown.length > 0) {
      break;
    }
    const item = clampSinglePathUtf8(rawItem, maxItemBytes);
    const nextBytes = usedBytes + Buffer.byteLength(sep + item, "utf8");
    if (nextBytes + Buffer.byteLength(omitSuffix, "utf8") > budget) {
      if (shown.length === 0) {
        shown.push(clampSinglePathUtf8(rawItem, Math.max(16, budget - Buffer.byteLength(omitSuffix, "utf8"))));
      }
      break;
    }
    shown.push(item);
    usedBytes = nextBytes;
  }
  const omitted = total - shown.length;
  const tail = omitted > 0 ? ` (+${omitted} more omitted)` : "";
  const line = `${prefix}${shown.join(", ")}${tail}`;
  return Buffer.byteLength(line, "utf8") <= maxLineBytes ? line : `${prefix}(${total} files omitted for budget)`;
}

function clampLabeledMetaLine(label, value, maxLineBytes) {
  if (!value) return "";
  const prefix = `${label}: `;
  const avail = Math.max(24, maxLineBytes - Buffer.byteLength(prefix, "utf8"));
  const clean = sanitizeSnippet(value, avail);
  const clamped = clampUtf8(clean, avail);
  return `${prefix}${clamped.text}${clamped.truncated ? "..." : ""}`;
}

export function buildHostGroundTruthBlock({
  originalRequest = "",
  requestRecoveryFailed = false,
  planArtifactLabel = "",
  hasApprovedPlanSpec = false,
  editedFiles = [],
  verificationSummary = "",
  testWeakeningSummary = "",
  stubSummary = "",
  todoSummary = "",
  maxBytes = MAX_GROUND_TRUTH_BYTES
} = {}) {
  const header = `${GROUND_TRUTH_START_MARKER}\n`;
  const footer =
    "\nMandatory output format (exact keys):\n" +
    "Verdict: 通过 | 需修复 | 证据不足\n" +
    "Requirement Reconciliation:\n" +
    "- <clause>: 已实现 | 遗漏 | 偏离原方案 (<path:line>)\n" +
    "Blocking: <repo-relative path:line or missing clause, or None>\n" +
    "Missing Evidence: <missing verify cmds, or None>\n" +
    GROUND_TRUTH_END_MARKER;

  const fixedShellBytes = Buffer.byteLength(header + "\nOriginal User Request:\n" + footer, "utf8");
  const totalPayloadBudget = Math.max(240, maxBytes - fixedShellBytes);
  const metaBudget = Math.min(1350, Math.floor(totalPayloadBudget * 0.48));
  const filesBudget = Math.min(720, Math.floor(metaBudget * 0.56));
  const safePlanLabel = clampSinglePathUtf8(planArtifactLabel || "implementation_plan.md", 160);

  const metaLines = [];
  if (hasApprovedPlanSpec) {
    metaLines.push(`Approved Plan: ${safePlanLabel} (verify directly via read_file)`);
  }
  metaLines.push(formatBoundedEditedFilesLine(editedFiles, filesBudget));
  if (verificationSummary) metaLines.push(clampLabeledMetaLine("Host-Recorded Verification", verificationSummary, 280));
  if (testWeakeningSummary) metaLines.push(clampLabeledMetaLine("Flagged Test/Config Audit", testWeakeningSummary, 220));
  if (stubSummary) metaLines.push(clampLabeledMetaLine("Flagged Executable Stubs", stubSummary, 180));
  if (todoSummary) metaLines.push(clampLabeledMetaLine("Flagged New TODO Comments", todoSummary, 160));

  // Enforce aggregate metadata UTF-8 budget so the request + mandatory format always fit cleanly inside maxBytes
  const countMetaBytes = (lines) => Buffer.byteLength(lines.join("\n"), "utf8");
  if (countMetaBytes(metaLines) > metaBudget) {
    // Re-tighten edited-files line first before trimming optional summaries
    const filesIdx = hasApprovedPlanSpec ? 1 : 0;
    const otherBytes = countMetaBytes(metaLines.filter((_, idx) => idx !== filesIdx));
    const tightFilesBudget = Math.max(96, metaBudget - otherBytes - 1);
    metaLines[filesIdx] = formatBoundedEditedFilesLine(editedFiles, tightFilesBudget);
  }
  while (metaLines.length > (hasApprovedPlanSpec ? 2 : 1) && countMetaBytes(metaLines) > metaBudget) {
    metaLines.pop();
  }

  const metaBlock = metaLines.join("\n");
  const reqHeader = "\nOriginal User Request:\n";
  const truncationNotice = `\n[原始需求已截断，完整条款请直接 read_file 读取${planArtifactLabel ? `获批计划 ${safePlanLabel}` : "完整上下文/源码"}；未核实尾部条款不得判 通过]`;
  const cleanReq =
    String(originalRequest || "").replace(/\r\n/g, "\n").trim() ||
    (requestRecoveryFailed
      ? "(unavailable — original request could not be recovered/verified from transcript; do NOT mark Verdict: 通过 without verified requirements, return 证据不足)"
      : "(unavailable in hook payload)");
  const fixedBytes = Buffer.byteLength(header + metaBlock + reqHeader + footer, "utf8");
  const availBytes = Math.max(0, maxBytes - fixedBytes);

  let reqText = cleanReq;
  let truncated = false;
  if (Buffer.byteLength(cleanReq, "utf8") > availBytes) {
    const noticeBytes = Buffer.byteLength(truncationNotice, "utf8");
    const reqBudget = Math.max(0, availBytes - noticeBytes);
    const clamped = clampUtf8(cleanReq, reqBudget);
    reqText = clamped.text + truncationNotice;
    truncated = true;
  }

  let full = `${header}${metaBlock}${reqHeader}${reqText}${footer}`;
  // Final absolute UTF-8 byte ceiling guard (guarantees <= maxBytes even for extreme inputs)
  if (Buffer.byteLength(full, "utf8") > maxBytes) {
    const noticeShort = "\n[已截断]";
    const minimalMeta = [
      ...(hasApprovedPlanSpec ? [`Approved Plan: ${safePlanLabel}`] : []),
      formatBoundedEditedFilesLine(editedFiles, Math.max(72, Math.floor((maxBytes - fixedShellBytes) * 0.35)))
    ].join("\n");
    const minFixed = Buffer.byteLength(header + minimalMeta + reqHeader + footer, "utf8");
    const rem = Math.max(0, maxBytes - minFixed - Buffer.byteLength(noticeShort, "utf8"));
    const clamped = clampUtf8(cleanReq, rem);
    full = `${header}${minimalMeta}${reqHeader}${clamped.text}${noticeShort}${footer}`;
    truncated = true;
  }
  return { text: full, truncated, bytes: Buffer.byteLength(full, "utf8") };
}

export function buildResearchPromptOverwrite(rawArgs, groundTruthText) {
  const target = extractInvokeSubagentResearchTargets(rawArgs);
  if (target.kind === "none" || !groundTruthText) return null;

  if (target.kind === "batch") {
    const idxSet = new Set(target.targetIndices);
    const nextItems = target.items.map((item, idx) => {
      if (!idxSet.has(idx) || !item || typeof item !== "object") return item;
      const promptKey = Object.prototype.hasOwnProperty.call(item, "Prompt")
        ? "Prompt"
        : Object.prototype.hasOwnProperty.call(item, "prompt")
          ? "prompt"
          : "Prompt";
      const basePrompt = stripForgedGroundTruthBlocks(typeof item[promptKey] === "string" ? item[promptKey] : "");
      return {
        ...item,
        [promptKey]: basePrompt ? `${basePrompt}\n\n${groundTruthText}` : groundTruthText
      };
    });
    return { [target.arrayKey]: nextItems };
  }

  const basePrompt = stripForgedGroundTruthBlocks(target.promptText);
  return {
    [target.promptKey]: basePrompt ? `${basePrompt}\n\n${groundTruthText}` : groundTruthText
  };
}

// ============================================================================
// 6. Strict Blind-Review Verdict Parser (P0 #2)
// ============================================================================

const NONE_VALUE_RE = /^(?:none|无|暂无|n\/a|null|0|无阻断|无遗漏|无缺口|—|-)$/i;
const SECTION_BOUNDARY_RE =
  /^(?:(?:#{1,6}\s+)|(?:[-*_]{3,}\s*$)|(?:[-*•]\s*)?(?:\*{0,2})(?:Verdict|Plan Reconciliation|Requirement Reconciliation|Blocking|Missing Evidence|Assumptions & Edge Cases|Summary|Conclusion|Notes?|结论|总结|备注)(?:\*{0,2})\s*[:：])/i;
const LIST_ITEM_LINE_RE = /^(?:[-*•]|\d+[.)])\s+/;

function isNoneValueLine(raw) {
  const cleaned = String(raw || "").replace(/^[-*•\d.)\s*`]+/, "").replace(/[*`]+$/g, "").trim();
  if (!cleaned) return true;
  return NONE_VALUE_RE.test(cleaned) || /^(?:none|无)\s*(?:[（(].*[)）])?$/i.test(cleaned);
}

function extractSectionLines(text, headerRe) {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = headerRe.exec(lines[i]);
    if (!m) continue;
    const inline = (m[1] || "").trim();
    const collected = [];
    if (inline) collected.push(inline);
    let sawBlankAfterContent = false;
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j].trim();
      if (!l) {
        if (collected.length > 0) sawBlankAfterContent = true;
        continue;
      }
      if (SECTION_BOUNDARY_RE.test(l)) {
        break;
      }
      // After an explicit `None`/`无` value followed by a blank line, do not swallow
      // a trailing free-form closing summary paragraph into `Missing Evidence`/`Blocking`.
      if (sawBlankAfterContent && collected.every(isNoneValueLine) && !LIST_ITEM_LINE_RE.test(l)) {
        break;
      }
      collected.push(l);
      sawBlankAfterContent = false;
    }
    return collected;
  }
  return [];
}

function hasRealItems(lines) {
  if (!Array.isArray(lines) || lines.length === 0) return false;
  for (const raw of lines) {
    if (!isNoneValueLine(raw)) return true;
  }
  return false;
}

export function parseResearchVerdict(replyText) {
  if (typeof replyText !== "string" || !replyText.trim()) {
    return {
      status: "unknown",
      verdictRaw: "",
      hasOmission: false,
      hasBlocking: false,
      hasMissingEvidence: false,
      contradictoryPass: false,
      summary: ""
    };
  }
  const text = replyText.replace(/\r\n/g, "\n");
  const verdictMatch = /(?:^|\n)[ \t]*(?:[-*•]\s*)?(?:\*\*)?Verdict(?:\*\*)?\s*[:：]\s*([^\n]+)/i.exec(text);
  const verdictRaw = verdictMatch ? verdictMatch[1].replace(/[*`]/g, "").trim() : "";

  let status = "unknown";
  if (verdictRaw) {
    if (/(?:需修复|需修订|(?:不|未|未能|无法|不能|尚未)通过|fail(?:ed)?|fix_required|changes?\s+requested|rejected|\bnot\s+(?:pass(?:ed)?|approved|ok)\b)/i.test(verdictRaw)) {
      status = "fix_required";
    } else if (/(?:证据不足|insufficient(?:_|\s+)evidence|inconclusive|unverified)/i.test(verdictRaw)) {
      status = "insufficient_evidence";
    } else if (/(?:(?:^|[^\p{L}\p{N}_])通过(?=$|[^\p{L}\p{N}_])|\b(?:pass(?:ed)?|approved|ok)\b)/iu.test(verdictRaw)) {
      status = "pass";
    }
  }

  const blockingLines = extractSectionLines(text, /^[ \t]*(?:[-*•]\s*)?(?:\*\*)?Blocking(?:\*\*)?\s*[:：]\s*(.*)$/i);
  const hasBlocking = hasRealItems(blockingLines);

  const missingEvLines = extractSectionLines(text, /^[ \t]*(?:[-*•]\s*)?(?:\*\*)?Missing\s+Evidence(?:\*\*)?\s*[:：]\s*(.*)$/i);
  const hasMissingEvidence = hasRealItems(missingEvLines);

  const reconLines = extractSectionLines(
    text,
    /^[ \t]*(?:[-*•]\s*)?(?:\*\*)?(?:Plan|Requirement)\s+Reconciliation(?:\*\*)?\s*[:：]\s*(.*)$/i
  );
  const omissionItems = [];
  for (const rawLine of reconLines) {
    const line = rawLine.replace(/[*`]/g, "").trim();
    if (!line || NONE_VALUE_RE.test(line)) continue;
    // Skip template echoes like `已实现 | 遗漏 | 偏离原方案`
    if (/已实现\s*[|/]\s*遗漏/.test(line)) continue;
    if (/(?:无遗漏|0\s*遗漏|无偏离|未发现遗漏)/.test(line)) continue;
    if (/(?:[:：|—–-]\s*(?:遗漏|偏离原方案|偏离|未实现|(?:missing|omitted|deviated)\b)|(?:^|[\s(（[【,:：|—–-])(?:遗漏|偏离原方案|未实现)(?:$|[\s)）\]】,。.;；(（]))/i.test(line)) {
      omissionItems.push(line);
    }
  }
  const hasOmission = omissionItems.length > 0;

  // Contradictory Pass Guard (P0 #2): Verdict says "通过" yet Blocking or Omission exists!
  let contradictoryPass = false;
  if (status === "pass" && (hasBlocking || hasOmission)) {
    status = "fix_required";
    contradictoryPass = true;
  } else if (status === "pass" && hasMissingEvidence) {
    status = "insufficient_evidence";
    contradictoryPass = true;
  } else if (status === "unknown" && (hasBlocking || hasOmission)) {
    status = "fix_required";
  } else if (status === "unknown" && hasMissingEvidence) {
    status = "insufficient_evidence";
  }

  const summaryParts = [];
  if (omissionItems.length > 0) summaryParts.push(`遗漏/偏离：${omissionItems[0]}`);
  if (hasBlocking) summaryParts.push(`阻断项：${blockingLines.find((l) => !NONE_VALUE_RE.test(l.replace(/^[-*•\s]+/, ""))) || blockingLines[0]}`);
  if (hasMissingEvidence && !hasBlocking && omissionItems.length === 0) {
    summaryParts.push(`缺测证据：${missingEvLines.find((l) => !NONE_VALUE_RE.test(l.replace(/^[-*•\s]+/, ""))) || missingEvLines[0]}`);
  }
  const summary = sanitizeSnippet(summaryParts.join("；"), 180);

  return {
    status,
    verdictRaw: verdictRaw || status,
    hasOmission,
    hasBlocking,
    hasMissingEvidence,
    contradictoryPass,
    summary
  };
}
