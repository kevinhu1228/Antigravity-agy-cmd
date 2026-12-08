/**
 * Layer 2 (Ledger): Reconcile pending tool receipts against transcript steps,
 * track per-turn verification metrics, and audit test-assertion weakening.
 */
import { nonEmptyString, shortFileLabel } from "./common.mjs";
import { stripTranscriptStepHeaders } from "./transcript.mjs";
import { canonicalTestFileKey } from "./test-audit.mjs";
import {
  applyEditReceipt,
  autoCheckCanonicalKey,
  filterTestWeakeningByAppliedFiles,
  matchAppliedFileEntries,
  normalizeRunChecksLabel,
  pathKey,
  RUNTIME_CONFIG,
  SOURCE
} from "./plan-verification.mjs";
import {
  filterStubsByAppliedFiles,
  formatEnhancedWeakeningZh,
  isFilteredTestSubsetCommand
} from "./integrity-guard.mjs";
import {
  BG_RUNNING_RE,
  classifyCommandOutcome,
  classifyEditOutcome,
  parseNonNegInt
} from "./detector-facts.mjs";

/**
 * Reconcile PostToolUse events with the real Antigravity transcript tail (and cached
 * `state.resolvedSteps`) so command exit codes, `run_checks` failures, `apply_edits`
 * inline verify results, and background task completions are resolved accurately even
 * when Antigravity omits `toolResponse` and `error` from `PostToolUse`.
 */
function filterEditPathsByPartialReceipt(paths, partial, cwd = "") {
  if (!Array.isArray(paths) || !partial?.isPartial) return paths;
  if (partial.writtenCount === 0) return [];
  if (!Array.isArray(partial.appliedFiles) || partial.appliedFiles.length === 0) return [];
  const entries = paths.map((p) => ({ path: p, label: shortFileLabel(p) }));
  const { matched } = matchAppliedFileEntries(entries, partial.appliedFiles, cwd);
  return paths.filter((_, idx) => matched.has(idx));
}

function resolvePartialFiles(filteredPaths, partial) {
  if (partial.writtenCount === 0) return [];
  if (Array.isArray(partial.appliedFiles)) {
    const labels = [...new Set((filteredPaths || []).map((p) => shortFileLabel(p)).filter(Boolean))];
    return labels.length > 0 ? labels : ["(edited file)"];
  }
  return ["(edited file)"];
}

export function reconcileEventsWithTranscript(events, transcriptTail = null, prevResolvedSteps = {}) {
  const safeEvents = Array.isArray(events) ? events : [];
  const prevCache = prevResolvedSteps && typeof prevResolvedSteps === "object" ? prevResolvedSteps : {};
  const nextCache = {};
  const resolvedEvents = [];

  const stepsByIndex = transcriptTail?.stepsByIndex instanceof Map ? transcriptTail.stepsByIndex : null;
  const taskResults = transcriptTail?.taskResultsByStepIdx instanceof Map ? transcriptTail.taskResultsByStepIdx : null;
  const receiptsAdapterUnknown = transcriptTail?.adapter?.states?.toolReceipts === "unknown";
  const tailTruncated = Boolean(transcriptTail?.truncated);
  let unknownReceipts = 0;
  let pendingOutOfWindow = 0;

  const activeStepKeys = new Set();

  for (const ev of safeEvents) {
    if (!ev || typeof ev !== "object") continue;
    const hasStepIdx = parseNonNegInt(ev.stepIdx) !== null;
    const stepIdx = hasStepIdx ? Math.floor(Number(ev.stepIdx)) : null;
    const key = stepIdx !== null ? String(stepIdx) : "";
    if (key) activeStepKeys.add(key);

    // Non-pending events that aren't missing transcript lookup pass through directly,
    // UNLESS a matching step exists in transcriptTail with richer error/verify info.
    const cached = key && prevCache[key] ? prevCache[key] : null;
    const txStep = stepIdx !== null && stepsByIndex ? stepsByIndex.get(stepIdx) : null;
    const bgTask = stepIdx !== null && taskResults ? taskResults.get(stepIdx) : null;

    const hasEv = Boolean(ev.planEvidence || ev.deliveryEvidence);

    if (ev.kind === "cmd" && ev.tool !== "apply_edits:verify") {
      if (bgTask) {
        const outcome = classifyCommandOutcome(
          ev.tool,
          Boolean(ev.isBenignSearchCmd),
          "",
          bgTask.text,
          false,
          ev.checkMeta,
          ev.isVerify
        );
        const isVerify = outcome.failedIsVerify !== undefined ? outcome.failedIsVerify : Boolean(ev.isVerify);
        nextCache[key] = {
          kind: "cmd",
          failed: outcome.failed,
          errSig: outcome.errSig,
          ...(outcome.failedIsVerify !== undefined ? { isVerify } : {}),
          ...(outcome.failedLabels ? { failedLabels: outcome.failedLabels } : {}),
          terminal: Boolean(outcome.terminal)
        };
        resolvedEvents.push({
          ...ev,
          failed: outcome.failed,
          isVerify,
          ...(outcome.passedLabels ? { passedLabels: outcome.passedLabels } : {}),
          ...(outcome.failedLabels ? { failedLabels: outcome.failedLabels } : {}),
          terminal: Boolean(outcome.terminal),
          errSig: outcome.errSig,
          pending: false,
          backgroundRunning: false
        });
        continue;
      }

      if (txStep) {
        const txBody = stripTranscriptStepHeaders(txStep.content || "");
        const txRunning = txStep.status === "RUNNING" || BG_RUNNING_RE.test(txBody);
        if (txRunning) {
          // Background task still running: drop from effective metrics until completion SYSTEM_MESSAGE arrives
          continue;
        }
        const txErr = nonEmptyString(txStep.error);
        const txExplicitErr = txStep.status === "ERROR" || Boolean(txErr);
        const outcome = classifyCommandOutcome(
          ev.tool,
          Boolean(ev.isBenignSearchCmd),
          txErr,
          txStep.content || "",
          txExplicitErr,
          ev.checkMeta,
          ev.isVerify
        );
        const receipt = outcome.terminal ? outcome : !txExplicitErr && (ev.terminal ? ev : cached?.terminal ? cached : null);
        const terminal = Boolean(receipt);
        const failed = terminal ? receipt.failed : outcome.failed;
        const isVerify = outcome.failedIsVerify !== undefined ? outcome.failedIsVerify : Boolean(ev.isVerify);
        nextCache[key] = {
          kind: "cmd",
          failed,
          errSig: outcome.errSig,
          ...(outcome.failedIsVerify !== undefined ? { isVerify } : {}),
          ...(outcome.passedLabels ? { passedLabels: outcome.passedLabels } : {}),
          ...(outcome.failedLabels ? { failedLabels: outcome.failedLabels } : {}),
          terminal
        };
        resolvedEvents.push({
          ...ev,
          failed,
          isVerify,
          ...(outcome.passedLabels ? { passedLabels: outcome.passedLabels } : {}),
          ...(outcome.failedLabels ? { failedLabels: outcome.failedLabels } : {}),
          terminal,
          errSig: outcome.errSig,
          pending: false,
          backgroundRunning: false
        });
        continue;
      }

      if (cached && cached.kind === "cmd") {
        nextCache[key] = cached;
        resolvedEvents.push({
          ...ev,
          failed: Boolean(cached.failed),
          ...(cached.isVerify !== undefined ? { isVerify: Boolean(cached.isVerify) } : {}),
          ...(cached.terminal !== undefined ? { terminal: Boolean(cached.terminal) } : {}),
          ...(cached.passedLabels ? { passedLabels: cached.passedLabels } : {}),
          ...(cached.failedLabels ? { failedLabels: cached.failedLabels } : {}),
          errSig: cached.errSig || "",
          pending: false,
          backgroundRunning: false
        });
        continue;
      }

      if (ev.backgroundRunning) {
        // Still waiting for background task completion
        if (receiptsAdapterUnknown) {
          unknownReceipts += 1;
        }
        continue;
      }

      if (ev.pending && (receiptsAdapterUnknown || (tailTruncated && stepIdx !== null))) {
        if (receiptsAdapterUnknown) unknownReceipts += 1;
        else pendingOutOfWindow += 1;
        resolvedEvents.push({ ...ev, terminal: false, evidenceUnknown: true });
        continue;
      }

      resolvedEvents.push(ev);
      continue;
    }

    if (ev.kind === "edit") {
      if (txStep) {
        if (txStep.status === "RUNNING") continue;
        const txErr = nonEmptyString(txStep.error);
        const txExplicitErr = txStep.status === "ERROR" || Boolean(txErr);
        const editOut = classifyEditOutcome(
          ev.tool,
          Boolean(ev.hasArtifactMeta),
          Boolean(ev.looksLikePlanPath),
          txErr,
          txStep.content || "",
          txExplicitErr
        );
        const partial = editOut.partialReceipt?.isPartial ? editOut.partialReceipt
          : (!editOut.editFailed && !editOut.applied ? ev.partialReceipt : null);
        const resolvedWeakening = editOut.editFailed
          ? null
          : partial
            ? filterTestWeakeningByAppliedFiles(
                ev.testWeakening,
                ev.testWeakeningDetails,
                partial,
                ev.editCwd || ""
              )
            : ev.testWeakening || null;
        const resolvedStubAudit = editOut.editFailed
          ? null
          : partial
            ? filterStubsByAppliedFiles(
                ev.stubAuditDetails || ev.stubAudit,
                partial,
                ev.editCwd || ""
              )
            : ev.stubAudit || null;
        const applied = !partial && !editOut.editFailed && (editOut.applied || Boolean(ev.applied));
        nextCache[key] = {
          kind: "edit",
          ...(applied ? { applied: true } : hasEv ? { applied: false } : {}),
          failed: editOut.editFailed,
          ...(partial ? { partialReceipt: partial } : {}),
          planModeWriteBlocked: editOut.planModeWriteBlocked,
          verifyResult: editOut.verifyResult
        };
        const candidatePaths =
          Array.isArray(ev.attemptedEditPaths) && ev.attemptedEditPaths.length > 0
            ? ev.attemptedEditPaths
            : ev.editPaths;
        const resolvedEditPaths =
          !editOut.editFailed && partial?.isPartial
            ? Array.isArray(candidatePaths)
              ? filterEditPathsByPartialReceipt(candidatePaths, partial, ev.editCwd || "")
              : []
            : !editOut.editFailed && applied && !partial?.isPartial && Array.isArray(candidatePaths)
              ? candidatePaths
              : ev.editPaths;
        const resolvedFiles =
          !editOut.editFailed && partial?.isPartial
            ? resolvePartialFiles(resolvedEditPaths, partial)
            : !editOut.editFailed && applied && !partial?.isPartial && Array.isArray(candidatePaths)
              ? [...new Set(candidatePaths.map((p) => shortFileLabel(p)).filter(Boolean))]
              : ev.files;
        resolvedEvents.push({
          ...ev,
          failed: editOut.editFailed,
          ...applyEditReceipt({ planEvidence: ev.planEvidence, deliveryEvidence: ev.deliveryEvidence },
            partial, applied, ev.editCwd, ev),
          ...(partial?.isPartial
            ? {
                partialReceipt: partial,
                ...(Array.isArray(candidatePaths) && candidatePaths.length > 0
                  ? { attemptedEditPaths: candidatePaths }
                  : {})
              }
            : { partialReceipt: null }),
          ...(resolvedFiles !== undefined ? { files: resolvedFiles } : {}),
          ...(resolvedEditPaths !== undefined ? { editPaths: resolvedEditPaths } : {}),
          testWeakening: resolvedWeakening,
          ...(resolvedStubAudit ? { stubAudit: resolvedStubAudit } : { stubAudit: null }),
          abortedNoWrite: editOut.editFailed,
          planModeWriteBlocked: ev.planModeWriteBlocked || editOut.planModeWriteBlocked,
          pending: false
        });
        if (ev.hasVerify && !ev.verifyEmitted && editOut.verifyResult) {
          resolvedEvents.push({
            ts: ev.ts,
            stepIdx,
            kind: "cmd",
            tool: "apply_edits:verify",
            ...(ev.planEvidence ? { planEvidence: ev.planEvidence } : {}),
            ...(ev.deliveryEvidence ? { deliveryEvidence: ev.deliveryEvidence } : {}),
            terminal: true,
            failed: editOut.verifyResult.failed,
            isVerify: true,
            ...(ev.verifyFakeGreen ? { isFakeGreen: true } : {}),
            ...(ev.verifySubset ? { isFilteredSubset: true } : {}),
            ...(ev.editCwd ? { runDir: ev.editCwd } : {}),
            cmd: ev.verifyCmd || "verify",
            errSig: editOut.verifyResult.errSig
          });
        }
        continue;
      }

      if (cached && cached.kind === "edit") {
        nextCache[key] = cached;
        const resolvedWeakening = cached.failed
          ? null
          : cached.partialReceipt?.isPartial
            ? filterTestWeakeningByAppliedFiles(
                ev.testWeakening,
                ev.testWeakeningDetails,
                cached.partialReceipt,
                ev.editCwd || ""
              )
            : ev.testWeakening || null;
        const resolvedStubAudit = cached.failed
          ? null
          : cached.partialReceipt?.isPartial
            ? filterStubsByAppliedFiles(
                ev.stubAuditDetails || ev.stubAudit,
                cached.partialReceipt,
                ev.editCwd || ""
              )
            : ev.stubAudit || null;
        const cachedCandidatePaths =
          Array.isArray(ev.attemptedEditPaths) && ev.attemptedEditPaths.length > 0
            ? ev.attemptedEditPaths
            : ev.editPaths;
        const cachedEditPaths =
          !cached.failed && cached.partialReceipt?.isPartial
            ? Array.isArray(cachedCandidatePaths)
              ? filterEditPathsByPartialReceipt(cachedCandidatePaths, cached.partialReceipt, ev.editCwd || "")
              : []
            : !cached.failed && cached.applied && !cached.partialReceipt?.isPartial && Array.isArray(cachedCandidatePaths)
              ? cachedCandidatePaths
              : ev.editPaths;
        const cachedFiles =
          !cached.failed && cached.partialReceipt?.isPartial
            ? resolvePartialFiles(cachedEditPaths, cached.partialReceipt)
            : !cached.failed && cached.applied && !cached.partialReceipt?.isPartial && Array.isArray(cachedCandidatePaths)
              ? [...new Set(cachedCandidatePaths.map((p) => shortFileLabel(p)).filter(Boolean))]
              : ev.files;
        resolvedEvents.push({
          ...ev,
          failed: Boolean(cached.failed),
          abortedNoWrite: Boolean(cached.failed),
          ...applyEditReceipt({ planEvidence: ev.planEvidence, deliveryEvidence: ev.deliveryEvidence },
            cached.partialReceipt, cached.applied, ev.editCwd, ev),
          ...(cached.partialReceipt?.isPartial
            ? {
                partialReceipt: cached.partialReceipt,
                ...(Array.isArray(cachedCandidatePaths) && cachedCandidatePaths.length > 0
                  ? { attemptedEditPaths: cachedCandidatePaths }
                  : {})
              }
            : { partialReceipt: null }),
          ...(cachedFiles !== undefined ? { files: cachedFiles } : {}),
          ...(cachedEditPaths !== undefined ? { editPaths: cachedEditPaths } : {}),
          testWeakening: resolvedWeakening,
          ...(resolvedStubAudit ? { stubAudit: resolvedStubAudit } : { stubAudit: null }),
          planModeWriteBlocked: Boolean(ev.planModeWriteBlocked || cached.planModeWriteBlocked),
          pending: false
        });
        if (ev.hasVerify && !ev.verifyEmitted && cached.verifyResult) {
          resolvedEvents.push({
            ts: ev.ts,
            stepIdx,
            kind: "cmd",
            tool: "apply_edits:verify",
            ...(ev.planEvidence ? { planEvidence: ev.planEvidence } : {}),
            ...(ev.deliveryEvidence ? { deliveryEvidence: ev.deliveryEvidence } : {}),
            terminal: true,
            failed: Boolean(cached.verifyResult.failed),
            isVerify: true,
            ...(ev.verifyFakeGreen ? { isFakeGreen: true } : {}),
            ...(ev.verifySubset ? { isFilteredSubset: true } : {}),
            ...(ev.editCwd ? { runDir: ev.editCwd } : {}),
            cmd: ev.verifyCmd || "verify",
            errSig: cached.verifyResult.errSig || ""
          });
        }
        continue;
      }

      if (ev.pending && (receiptsAdapterUnknown || (tailTruncated && stepIdx !== null))) {
        if (receiptsAdapterUnknown) unknownReceipts += 1;
        else pendingOutOfWindow += 1;
        resolvedEvents.push({ ...ev, applied: false, evidenceUnknown: true });
        continue;
      }

      resolvedEvents.push(ev);
      continue;
    }

    resolvedEvents.push(ev);
  }

  // Keep only resolvedSteps entries that belong to active events (bounded <=120)
  const prunedCache = {};
  for (const k of activeStepKeys) {
    if (nextCache[k]) prunedCache[k] = nextCache[k];
  }

  const cacheChanged = JSON.stringify(prevCache) !== JSON.stringify(prunedCache);
  return {
    resolvedEvents,
    nextResolvedSteps: prunedCache,
    cacheChanged,
    unknownReceipts,
    pendingOutOfWindow
  };
}

function normalizeCmdKey(cmd) {
  return typeof cmd === "string" ? cmd.trim().toLowerCase().replace(/\s+/g, " ") : "";
}

function normalizeDirKey(dir) {
  if (typeof dir !== "string" || !dir.trim()) return "";
  const cleaned = dir.trim().replace(/[\\/]+/g, "/").replace(/\/+$/, "");
  return pathKey(cleaned);
}

/**
 * Separate verification test family (e.g. `node:test`, `script:test:all`, `python:pytest`,
 * `go:test`, `rust:test`) from coverage (`isFullSuite`), so:
 * - Full-suite `npm test` / `node --test` DOES clear failed single-file `node --test test/a.test.mjs`
 * - Smoke `npm test` (`node:test`) NEVER clears failed named script `npm run test:all` (`script:test:all`)
 * - Filtered subset pass NEVER clears full-suite failure or a different subset file
 */
function normalizeCanonicalToFamily(key) {
  if (!key) return "";
  if (key === "node:--test") return "node:test";
  const staticNpm = key.match(/^static:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([A-Za-z0-9:_-]+)$/i);
  if (staticNpm) {
    const sc = staticNpm[1].toLowerCase();
    return sc === "t" || sc === "test" ? "node:test" : `script:${sc}`;
  }
  return key;
}

function resolveVerifyFamily(rawCmd, canonicalHint = "") {
  if (canonicalHint) return normalizeCanonicalToFamily(canonicalHint);
  const cmd = String(rawCmd || "").trim();
  if (!cmd) return "";
  const canonical = autoCheckCanonicalKey(cmd);
  if (canonical) return normalizeCanonicalToFamily(canonical);
  const stripped = cmd
    .replace(/^(?:cd(?:\s+\/d)?\s+(?:"[^"]+"|'[^']+'|[^\s&;]+)\s*(?:&&|;)\s*)+/i, "")
    .replace(/^(?:(?:[A-Za-z_]\w*=\S+)\s+)+/, "")
    .replace(/^(?:npx|pnpx|bunx|uv\s+run|pnpm\s+exec|yarn\s+exec)(?:\.cmd|\.exe)?\s+/i, "")
    .trim();
  const npmScript = stripped.match(
    /^(?:npm|pnpm|yarn|bun)(?:\.cmd|\.exe)?(?:\s+(?:--prefix|--cwd|--dir|-C)(?:=|\s+)(?:"[^"]+"|'[^']+'|\S+))*\s+(?:run\s+)?([A-Za-z0-9:_-]+)(?:\s|$)/i
  );
  if (npmScript) {
    const scriptName = npmScript[1].toLowerCase();
    if (scriptName === "t" || scriptName === "test") return "node:test";
    if (!["exec", "dlx", "x", "install", "i", "add", "remove", "ci"].includes(scriptName)) {
      return `script:${scriptName}`;
    }
  }
  if (/^node(?:\.exe)?\s+(?:.*\s)?--test(?:\s|$)/i.test(stripped)) return "node:test";
  if (/^(?:vitest|jest|mocha|ava|tap|tsx\s+--test)(?:\.cmd|\.exe)?(?:\s|$)/i.test(stripped)) return "node:test";
  if (/^(?:(?:python3?|py)(?:\.exe)?\s+(?:-B\s+)?-m\s+pytest|pytest(?:\.exe)?)(?:\s|$)/i.test(stripped)) {
    return "python:pytest";
  }
  if (/^(?:python3?|py)(?:\.exe)?\s+(?:-B\s+)?-m\s+unittest(?:\s|$)/i.test(stripped)) {
    return "python:unittest";
  }
  if (/^go(?:\.exe)?\s+test(?:\s|$)/i.test(stripped)) return "go:test";
  if (/^go(?:\.exe)?\s+vet(?:\s|$)/i.test(stripped)) return "static:go vet";
  if (/^cargo(?:\.exe)?\s+test(?:\s|$)/i.test(stripped)) return "rust:test";
  if (/^cargo(?:\.exe)?\s+(check|clippy)(?:\s|$)/i.test(stripped)) {
    return `static:cargo ${stripped.match(/^cargo(?:\.exe)?\s+(check|clippy)/i)[1].toLowerCase()}`;
  }
  if (/^tsc(?:\.cmd|\.exe)?(?:\s|$)/i.test(stripped)) return "static:tsc";
  return "";
}

function resolveCmdVerifyScopes(ev, { onlyLabels = null } = {}) {
  const checked = Array.isArray(ev?.deliveryEvidence?.checked) ? ev.deliveryEvidence.checked : [];
  const baseCmd = typeof ev?.cmd === "string" ? ev.cmd : "";
  const baseRunDir = nonEmptyString(ev?.runDir);
  const baseSubset = Boolean(ev?.isFilteredSubset || isFilteredTestSubsetCommand(baseCmd));
  const baseFakeGreen = Boolean(ev?.isFakeGreen);

  // Batch run_checks items with per-item cwd/cmd metadata
  if (ev?.tool === "run_checks" && Array.isArray(ev?.checkMeta) && ev.checkMeta.length > 0) {
    const labelFilter = Array.isArray(onlyLabels)
      ? new Set(onlyLabels.map((s) => normalizeRunChecksLabel(s)))
      : ev.failed && Array.isArray(ev.failedLabels) && ev.failedLabels.length > 0
        ? new Set(ev.failedLabels.map((s) => normalizeRunChecksLabel(s)))
        : null;
    const out = [];
    for (const item of ev.checkMeta) {
      if (!item || item.ro === 1 || !item.v) continue;
      const itemLabelNorm = normalizeRunChecksLabel(item.l);
      if (labelFilter && !labelFilter.has(itemLabelNorm)) {
        continue;
      }
      const itemCmd = nonEmptyString(item.c) || nonEmptyString(item.l) || baseCmd;
      const itemDir = nonEmptyString(item.d) || baseRunDir;
      const isFullSuite = !item.sub;
      const canonical = isFullSuite ? autoCheckCanonicalKey(itemCmd) : "";
      const family = resolveVerifyFamily(itemCmd, canonical);
      out.push({
        dir: itemDir,
        dirKey: normalizeDirKey(itemDir),
        cmd: itemCmd,
        cmdKey: normalizeCmdKey(itemCmd),
        canonical,
        family,
        isFullSuite,
        isFakeGreen: Boolean(item.fg || baseFakeGreen)
      });
    }
    if (out.length > 0 || labelFilter) return out;
  }

  if (checked.length > 0) {
    const out = [];
    for (const c of checked) {
      // Failed multi-segment && chains short-circuit; cannot attribute failure to individual segments
      if (ev.failed && c?.isChain) continue;
      const dir = nonEmptyString(c?.runDir) || baseRunDir;
      const autoKeys = Array.isArray(c?.autoKeys) && c.autoKeys.length > 0 ? c.autoKeys : c?.autoKey ? [c.autoKey] : [];
      if (autoKeys.length > 0) {
        for (const ak of autoKeys) {
          out.push({
            dir,
            dirKey: normalizeDirKey(dir),
            cmd: baseCmd || ak,
            cmdKey: normalizeCmdKey(baseCmd || ak),
            canonical: ak,
            family: resolveVerifyFamily(baseCmd, ak),
            isFullSuite: !baseSubset,
            isFakeGreen: baseFakeGreen
          });
        }
      } else {
        const canonical = !baseSubset ? autoCheckCanonicalKey(baseCmd) : "";
        out.push({
          dir,
          dirKey: normalizeDirKey(dir),
          cmd: baseCmd,
          cmdKey: normalizeCmdKey(baseCmd),
          canonical,
          family: resolveVerifyFamily(baseCmd, canonical),
          isFullSuite: !baseSubset,
          isFakeGreen: baseFakeGreen
        });
      }
    }
    if (out.length > 0) return out;
    if (ev.failed && checked.every((c) => c?.isChain)) return [];
  }

  const canonical = !baseSubset ? autoCheckCanonicalKey(baseCmd) : "";
  return [
    {
      dir: baseRunDir,
      dirKey: normalizeDirKey(baseRunDir),
      cmd: baseCmd,
      cmdKey: normalizeCmdKey(baseCmd),
      canonical,
      family: resolveVerifyFamily(baseCmd, canonical),
      isFullSuite: !baseSubset,
      isFakeGreen: baseFakeGreen
    }
  ];
}

function cmdScopeCoversFailure(passScope, failEntry, passStep, passTs, latestEditByDir) {
  if (passScope.isFakeGreen) return false;
  // Different package directories cannot clear each other's failures
  if (failEntry.dirKey && passScope.dirKey && failEntry.dirKey !== passScope.dirKey) {
    return false;
  }
  if (failEntry.dirKey && !passScope.dirKey) {
    return false;
  }
  // Filtered subset pass NEVER clears a full-suite failure
  if (failEntry.isFullSuite && !passScope.isFullSuite) {
    return false;
  }
  // Stale pass dispatched strictly before the latest edit in that directory cannot clear it
  const editWatermark = latestEditByDir.get(failEntry.dirKey || "") || latestEditByDir.get("") || null;
  if (editWatermark) {
    if (passStep !== null && editWatermark.step !== null && passStep < editWatermark.step) {
      return false;
    }
    if ((passStep === null || editWatermark.step === null) && passTs < editWatermark.ts) {
      return false;
    }
  }
  // Test families must match (e.g. full-suite `npm test` = "node:test" covers failed subset
  // `node --test test/a.test.mjs` = "node:test", while smoke `npm test` NEVER clears failed
  // named script `npm run test:all` = "script:test:all").
  const failFam = failEntry.family || failEntry.canonical || "";
  const passFam = passScope.family || passScope.canonical || "";
  if ((failFam || passFam) && failFam !== passFam) {
    return false;
  }
  // A filtered subset pass may only clear the exact same subset command, never a different test file.
  if (!passScope.isFullSuite && failEntry.cmdKey && passScope.cmdKey && failEntry.cmdKey !== passScope.cmdKey) {
    return false;
  }
  // When neither command maps to a recognized test family, require matching normalized command key.
  if (!failFam && !passFam && failEntry.cmdKey && passScope.cmdKey && failEntry.cmdKey !== passScope.cmdKey) {
    return false;
  }
  return true;
}

function analyzeEventMetrics(events, turnFloorTs = 0) {
  let consecutiveCmdFailures = 0;
  let editFailOscillations = 0;
  let latestPassTs = 0;
  let latestFailureTs = 0;
  let latestEventTs = 0;
  let latestPlanModeBlock = null;
  let lastFailureCmd = "";
  let hasTurnEdit = false;
  let lastFailureIsVerify = false;
  let hasMutatingShellCmd = false;
  const pendingEditedFiles = new Set();
  const oscillatingFiles = new Map();
  const failedCmds = new Set();
  const unresolvedVerifyMap = new Map();
  const latestEditByDir = new Map();

  const recordEditDir = (dir, step, ts) => {
    const dk = normalizeDirKey(dir || "");
    const prev = latestEditByDir.get(dk);
    if (!prev || (step !== null && prev.step !== null ? step >= prev.step : ts >= prev.ts)) {
      latestEditByDir.set(dk, { step, ts });
    }
  };

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (!ev || typeof ev !== "object") continue;
    const evTs = Number(ev.ts) || i + 1;
    const evStep = parseNonNegInt(ev.stepIdx);
    if (evTs > latestEventTs) latestEventTs = evTs;

    if (ev.planModeWriteBlocked) {
      latestPlanModeBlock = {
        idx: i,
        ts: evTs,
        stepIdx: ev.stepIdx ?? null,
        key: `${evTs}:${ev.stepIdx ?? i}`
      };
      continue;
    }

    if (ev.kind === "edit") {
      const isArtifactOrPlanEdit = Boolean(ev.hasArtifactMeta || ev.looksLikePlanPath);
      const isZeroWritePartial = Boolean(ev.partialReceipt?.isPartial && ev.partialReceipt.writtenCount === 0);
      if (!ev.failed && !ev.abortedNoWrite && !isArtifactOrPlanEdit && !isZeroWritePartial) {
        if (evTs >= turnFloorTs) {
          hasTurnEdit = true;
        }
        const files = Array.isArray(ev.files) && ev.files.length > 0 ? ev.files : ["(edited file)"];
        for (const f of files) pendingEditedFiles.add(f);
        const delivEdited = Array.isArray(ev.deliveryEvidence?.edited) ? ev.deliveryEvidence.edited : [];
        if (delivEdited.length > 0) {
          for (const ed of delivEdited) {
            if (ed?.scope) recordEditDir(ed.scope, evStep, evTs);
          }
        } else if (ev.editCwd) {
          recordEditDir(ev.editCwd, evStep, evTs);
        }
      }
      continue;
    }

    if (ev.kind === "cmd") {
      // Pure read-only inspection commands (git status/diff/log/rev-parse, ls, rg, grep, which)
      // are environmental probes, never build/test verifications: neither passing nor failing them
      // should trigger Stop auto-retry, bump failure/oscillation streaks, or reset real test failures.
      if (ev.isReadOnlyCmd || ev.backgroundRunning) {
        continue;
      }
      if (ev.isMutatingShell && evTs >= turnFloorTs) {
        hasMutatingShellCmd = true;
      }
      const cmdKey = normalizeCmdKey(ev.cmd);
      if (ev.failed) {
        // Mixed run_checks batch: settle passed items first (if unambiguous) before recording failed items.
        if (
          ev.tool === "run_checks" &&
          !ev.pending &&
          !ev.evidenceUnknown &&
          ev.terminal !== false &&
          Array.isArray(ev.passedLabels) &&
          ev.passedLabels.length > 0
        ) {
          const failedSet = new Set((Array.isArray(ev.failedLabels) ? ev.failedLabels : []).map((s) => normalizeRunChecksLabel(s)));
          const cleanPassed = ev.passedLabels.filter((lbl) => !failedSet.has(normalizeRunChecksLabel(lbl)));
          if (cleanPassed.length > 0) {
            const batchPassScopes = resolveCmdVerifyScopes(ev, { onlyLabels: cleanPassed });
            for (const [uKey, failEntry] of [...unresolvedVerifyMap.entries()]) {
              if (batchPassScopes.some((ps) => cmdScopeCoversFailure(ps, failEntry, evStep, evTs, latestEditByDir))) {
                unresolvedVerifyMap.delete(uKey);
              }
            }
          }
        }
        consecutiveCmdFailures += 1;
        if (evTs >= latestFailureTs) {
          latestFailureTs = evTs;
          lastFailureIsVerify = Boolean(ev.isVerify);
        }
        if (ev.cmd) lastFailureCmd = ev.cmd;
        if (cmdKey) failedCmds.add(cmdKey);
        if (ev.isVerify) {
          for (const sc of resolveCmdVerifyScopes(ev)) {
            const uKey = `${sc.dirKey}\0${sc.isFullSuite ? sc.family || sc.canonical || sc.cmdKey : `sub:${sc.cmdKey}`}`;
            unresolvedVerifyMap.set(uKey, {
              dir: sc.dir,
              dirKey: sc.dirKey,
              cmd: sc.cmd,
              cmdKey: sc.cmdKey,
              canonical: sc.canonical,
              family: sc.family,
              isFullSuite: sc.isFullSuite,
              ts: evTs,
              stepIdx: evStep
            });
          }
        }
        if (pendingEditedFiles.size > 0) {
          editFailOscillations += 1;
          for (const f of pendingEditedFiles) {
            oscillatingFiles.set(f, (oscillatingFiles.get(f) || 0) + 1);
          }
          pendingEditedFiles.clear();
        }
      } else {
        // Only definitive, non-fake-green terminal passes may clear prior failures or advance latestPassTs.
        if (ev.pending || ev.evidenceUnknown || ev.terminal === false || ev.isFakeGreen) {
          continue;
        }
        const matchesPriorFailedCmd = Boolean(cmdKey && failedCmds.has(cmdKey));
        if (ev.isVerify || matchesPriorFailedCmd) {
          const passScopes = resolveCmdVerifyScopes(ev);
          for (const [uKey, failEntry] of [...unresolvedVerifyMap.entries()]) {
            if (passScopes.some((ps) => cmdScopeCoversFailure(ps, failEntry, evStep, evTs, latestEditByDir))) {
              unresolvedVerifyMap.delete(uKey);
            }
          }
          if (unresolvedVerifyMap.size === 0) {
            if (evTs > latestPassTs) latestPassTs = evTs;
            consecutiveCmdFailures = 0;
            lastFailureIsVerify = false;
            editFailOscillations = 0;
            pendingEditedFiles.clear();
            oscillatingFiles.clear();
            failedCmds.clear();
          } else {
            // Unresolved verify failure(s) still remain in another scope or broader suite
            const latestUnresolved = [...unresolvedVerifyMap.values()].sort((a, b) => b.ts - a.ts)[0];
            if (latestUnresolved) {
              lastFailureCmd = latestUnresolved.cmd || lastFailureCmd;
              lastFailureIsVerify = true;
              if (consecutiveCmdFailures === 0) consecutiveCmdFailures = 1;
            }
          }
        } else if (unresolvedVerifyMap.size === 0) {
          consecutiveCmdFailures = 0;
          lastFailureIsVerify = false;
        }
      }
    }
  }

  const topOscillatingFiles = [...oscillatingFiles.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([file]) => file)
    .filter((f) => f !== "(edited file)")
    .slice(0, 2);

  const unresolvedVerifyFailures = [...unresolvedVerifyMap.values()].sort((a, b) => b.ts - a.ts);

  return {
    consecutiveCmdFailures,
    editFailOscillations,
    latestPassTs,
    latestFailureTs,
    latestEventTs,
    latestPlanModeBlock,
    lastFailureCmd,
    hasTurnEdit,
    lastFailureIsVerify,
    topOscillatingFiles,
    unresolvedVerifyFailures,
    hasMutatingShellCmd
  };
}

function isSubstantiveSourcePath(p) {
  if (typeof p !== "string" || !p || p === "(edited file)") return false;
  return SOURCE.test(p) || RUNTIME_CONFIG.test(p);
}

function recordCanonicalFile(map, rawPath, cwd) {
  if (!rawPath || rawPath === "(edited file)") return;
  const key = canonicalTestFileKey(rawPath, cwd) || rawPath;
  const prev = map.get(key);
  if (!prev) {
    map.set(key, rawPath);
    return;
  }
  // Prefer the cleaner repo-relative display path when both relative and absolute refer to the same file
  const prevAbs = /^[A-Za-z]:[\\/]|^\//.test(prev);
  const curAbs = /^[A-Za-z]:[\\/]|^\//.test(rawPath);
  if (prevAbs && !curAbs) {
    map.set(key, rawPath);
  }
}

function collectTurnIntegrityFacts(events, turnFloorTs = 0, turnFloorStep = -1, defaultCwd = "") {
  const editedFileMap = new Map();
  const sourceEditedFileMap = new Map();
  const execStubMap = new Map();
  const todoMap = new Map();
  const configTampering = [];
  let latestSourceEditStep = null;
  let latestSourceEditTs = 0;
  let latestSteppedSourceEdit = null;
  let latestUnsteppedSourceEditTs = 0;
  let hasMutatingShellCmd = false;
  let sawFakeGreenCmd = false;
  let hasMissingStubBaseline = false;
  let hasUnattributedPartialWrite = false;

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (!ev || typeof ev !== "object" || ev.pending || ev.backgroundRunning) continue;
    const evTs = Number(ev.ts) || i + 1;
    const evStep = parseNonNegInt(ev.stepIdx);
    const inCurrentTurn =
      turnFloorStep >= 0 && evStep !== null
        ? evStep > turnFloorStep && evTs >= turnFloorTs
        : evTs >= turnFloorTs;
    if (!inCurrentTurn) continue;

    if (ev.kind === "cmd") {
      if (ev.isMutatingShell) hasMutatingShellCmd = true;
      if (ev.isFakeGreen) sawFakeGreenCmd = true;
      continue;
    }

    if (ev.kind === "edit" && !ev.failed && !ev.abortedNoWrite && !ev.hasArtifactMeta && !ev.looksLikePlanPath) {
      if (ev.partialReceipt?.isPartial && ev.partialReceipt.writtenCount === 0) {
        continue;
      }
      const evCwd = nonEmptyString(ev.editCwd) || defaultCwd;
      const rawPaths = Array.isArray(ev.editPaths) && ev.editPaths.length > 0
        ? ev.editPaths
        : Array.isArray(ev.files)
          ? ev.files
          : [];
      const paths = ev.partialReceipt?.isPartial
        ? filterEditPathsByPartialReceipt(rawPaths, ev.partialReceipt, evCwd)
        : rawPaths;
      const candidatePaths = Array.isArray(ev.attemptedEditPaths) && ev.attemptedEditPaths.length > 0
        ? ev.attemptedEditPaths
        : rawPaths;
      const isUnattributedPartial = Boolean(
        ev.partialReceipt?.isPartial &&
          ev.partialReceipt.writtenCount !== 0 &&
          (!Array.isArray(ev.partialReceipt.appliedFiles) ||
            (Number.isInteger(ev.partialReceipt.writtenCount) && ev.partialReceipt.writtenCount > paths.length))
      );
      let touchedSourceOrConfig = Boolean(ev.deliveryEvidence?.wroteSource || ev.planEvidence?.wroteSource);
      for (const p of paths) {
        if (p && p !== "(edited file)") {
          recordCanonicalFile(editedFileMap, p, evCwd);
          if (isSubstantiveSourcePath(p)) {
            recordCanonicalFile(sourceEditedFileMap, p, evCwd);
            touchedSourceOrConfig = true;
          }
        }
      }
      if (isUnattributedPartial) {
        const candidateHasSource =
          candidatePaths.length === 0 ||
          candidatePaths.every((p) => p === "(edited file)") ||
          candidatePaths.some((p) => isSubstantiveSourcePath(p));
        if (candidateHasSource) {
          hasUnattributedPartialWrite = true;
          touchedSourceOrConfig = true;
        }
      } else if (rawPaths.length === 0) {
        touchedSourceOrConfig = true;
      }
      if (touchedSourceOrConfig) {
        if (evStep !== null) {
          if (latestSourceEditStep === null || evStep > latestSourceEditStep) {
            latestSourceEditStep = evStep;
          }
          if (
            !latestSteppedSourceEdit ||
            evStep > latestSteppedSourceEdit.stepIdx ||
            (evStep === latestSteppedSourceEdit.stepIdx && evTs > latestSteppedSourceEdit.ts)
          ) {
            latestSteppedSourceEdit = { stepIdx: evStep, ts: evTs };
          }
        } else if (evTs > latestUnsteppedSourceEditTs) {
          latestUnsteppedSourceEditTs = evTs;
        }
        if (evTs > latestSourceEditTs) latestSourceEditTs = evTs;
      }

      if (Array.isArray(ev.configTampering)) {
        for (const c of ev.configTampering) {
          if (c?.label) configTampering.push(c);
        }
      }

      if (ev.stubAudit?.baselineMissing) {
        hasMissingStubBaseline = true;
      }
      if (ev.stubAudit && Array.isArray(ev.stubAudit.entries)) {
        for (const entry of ev.stubAudit.entries) {
          if (!entry?.key) continue;
          const hasAdded = Array.isArray(entry.execStubs) && entry.execStubs.length > 0;
          const hasRemoved = Array.isArray(entry.removedExecStubs) && entry.removedExecStubs.length > 0;
          if (hasAdded || hasRemoved) {
            const prev = execStubMap.get(entry.key);
            const merged = new Map((prev?.execStubs || []).map((s) => [s.id, { ...s }]));
            if (hasAdded) {
              for (const s of entry.execStubs) {
                const cur = merged.get(s.id);
                merged.set(s.id, { id: s.id, label: s.label, count: (cur?.count || 0) + s.count });
              }
            }
            if (hasRemoved) {
              for (const s of entry.removedExecStubs) {
                const cur = merged.get(s.id);
                if (!cur) continue;
                const nextCount = cur.count - s.count;
                if (nextCount > 0) {
                  merged.set(s.id, { ...cur, count: nextCount });
                } else {
                  merged.delete(s.id);
                }
              }
            }
            const nextList = [...merged.values()];
            if (nextList.length > 0) {
              execStubMap.set(entry.key, { ...(prev || entry), execStubs: nextList });
            } else {
              execStubMap.delete(entry.key);
            }
          }
          if ((Number(entry.todoCount) || 0) > 0) {
            const prevTodo = todoMap.get(entry.key);
            todoMap.set(entry.key, {
              key: entry.key,
              label: entry.label,
              count: (prevTodo?.count || 0) + Number(entry.todoCount)
            });
          }
        }
      }
    }
  }

  const todoEntries = [...todoMap.values()];
  const todoSig = todoEntries.length > 0
    ? todoEntries.map((t) => `${t.label}:${t.count}`).sort().join(",")
    : "";

  return {
    editedFiles: [...editedFileMap.values()],
    sourceEditedFiles: [...sourceEditedFileMap.values()],
    latestSourceEditStep,
    latestSourceEditTs,
    sourceEditWatermarks: {
      stepped: latestSteppedSourceEdit,
      unsteppedTs: latestUnsteppedSourceEditTs
    },
    execStubEntries: [...execStubMap.values()],
    todoEntries,
    todoSig,
    configTampering,
    hasMutatingShellCmd,
    sawFakeGreenCmd,
    hasMissingStubBaseline,
    hasUnattributedPartialWrite
  };
}

function collectActiveTestWeakening(events, turnFloorTs = 0, deliveryGateEnabled = false, turnFloorStep = -1) {
  let sawActiveFailure = false;
  const files = new Set();
  let addedSkip = 0;
  let droppedAssert = 0;
  let droppedTestCases = 0;
  let weakenedAssert = 0;
  let matchCount = 0;
  let latestTs = 0;

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (!ev || typeof ev !== "object" || ev.pending || ev.backgroundRunning) continue;
    const evTs = Number(ev.ts) || i + 1;
    const evStep = parseNonNegInt(ev.stepIdx);
    const inCurrentTurn =
      turnFloorStep >= 0 && evStep !== null
        ? evStep > turnFloorStep && evTs >= turnFloorTs
        : evTs >= turnFloorTs;

    if (ev.kind === "cmd") {
      if (ev.isReadOnlyCmd || ev.isBenignSearchCmd) continue;
      if (ev.failed && ev.isVerify) {
        sawActiveFailure = true;
      } else if (!ev.failed && !ev.isFakeGreen && !inCurrentTurn && ev.isVerify && ev.terminal !== false && !ev.evidenceUnknown) {
        // A clean passing terminal verification before the current turn started clears stale prior failure context.
        sawActiveFailure = false;
      }
      continue;
    }

    if (ev.kind === "edit" && !ev.failed && ev.testWeakening && inCurrentTurn) {
      if (!deliveryGateEnabled && !sawActiveFailure) continue;
      const w = ev.testWeakening;
      const sk = Number(w.addedSkip) || 0;
      const dr = Number(w.droppedAssert) || 0;
      const dc = Number(w.droppedTestCases) || 0;
      const wk = Number(w.weakenedAssert) || 0;
      if (sk <= 0 && dr <= 0 && dc <= 0 && wk <= 0) continue;
      addedSkip += sk;
      droppedAssert += dr;
      droppedTestCases += dc;
      weakenedAssert += wk;
      matchCount += 1;
      if (evTs > latestTs) latestTs = evTs;
      for (const f of Array.isArray(w.files) ? w.files : []) {
        if (f && files.size < 5) files.add(f);
      }
    }
  }

  if (matchCount === 0) return null;
  const fileList = [...files];
  return {
    files: fileList,
    addedSkip,
    droppedAssert,
    ...(droppedTestCases > 0 ? { droppedTestCases } : {}),
    ...(weakenedAssert > 0 ? { weakenedAssert } : {}),
    sig: `${matchCount}:${latestTs}:${addedSkip}:${droppedAssert}:${droppedTestCases}:${weakenedAssert}:${fileList.join(",")}`
  };
}

function formatTestWeakeningDetailZh(audit) {
  return formatEnhancedWeakeningZh(audit);
}

export {
  analyzeEventMetrics,
  collectActiveTestWeakening,
  collectTurnIntegrityFacts,
  formatTestWeakeningDetailZh
};
