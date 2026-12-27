/**
 * Layer 2 (Ledger): Reconcile pending tool receipts against transcript steps,
 * track per-turn verification metrics, and audit test-assertion weakening.
 */
import path from "node:path";
import { nonEmptyString, shortFileLabel } from "./common.mjs";
import { stripLeadingCdAndRedirect } from "./command-intent.mjs";
import { stripTranscriptStepHeaders } from "./transcript.mjs";
import { canonicalTestFileKey } from "./test-audit.mjs";
import {
  applyEditReceipt,
  autoCheckCanonicalKey,
  filterTestWeakeningByAppliedFiles,
  isTestFilePath,
  matchAppliedFileEntries,
  normalizeRunChecksLabel,
  pathKey,
  resolveVerifyFamily,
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
  const plannerKeyByStepIdx =
    transcriptTail?.plannerKeyByStepIdx instanceof Map ? transcriptTail.plannerKeyByStepIdx : null;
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
    const txPlannerKey =
      (stepIdx !== null && plannerKeyByStepIdx ? plannerKeyByStepIdx.get(stepIdx) : "") ||
      cached?.plannerStepKey ||
      ev.plannerStepKey ||
      "";
    const plannerField = txPlannerKey ? { plannerStepKey: txPlannerKey } : {};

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
          ev.isVerify,
          ev.cmd || ""
        );
        const isVerify = outcome.failedIsVerify !== undefined ? outcome.failedIsVerify : Boolean(ev.isVerify);
        nextCache[key] = {
          kind: "cmd",
          failed: outcome.failed,
          errSig: outcome.errSig,
          ...(outcome.failurePhase ? { failurePhase: outcome.failurePhase } : {}),
          ...(outcome.missingTargetError ? { missingTargetError: true } : {}),
          ...plannerField,
          ...(outcome.failedIsVerify !== undefined ? { isVerify } : {}),
          ...(outcome.failedLabels ? { failedLabels: outcome.failedLabels } : {}),
          terminal: Boolean(outcome.terminal)
        };
        resolvedEvents.push({
          ...ev,
          ...plannerField,
          failed: outcome.failed,
          isVerify,
          ...(outcome.failurePhase ? { failurePhase: outcome.failurePhase } : {}),
          ...(outcome.missingTargetError ? { missingTargetError: true } : {}),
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
          ev.isVerify,
          ev.cmd || ""
        );
        const receipt = outcome.terminal ? outcome : !txExplicitErr && (ev.terminal ? ev : cached?.terminal ? cached : null);
        const terminal = Boolean(receipt);
        const failed = terminal ? receipt.failed : outcome.failed;
        const isVerify = outcome.failedIsVerify !== undefined ? outcome.failedIsVerify : Boolean(ev.isVerify);
        const failurePhase = failed ? outcome.failurePhase || cached?.failurePhase || ev.failurePhase || "" : "";
        const missingTargetError = Boolean(
          failed && (outcome.missingTargetError || cached?.missingTargetError || ev.missingTargetError)
        );
        nextCache[key] = {
          kind: "cmd",
          failed,
          errSig: outcome.errSig,
          ...(failurePhase ? { failurePhase } : {}),
          ...(missingTargetError ? { missingTargetError: true } : {}),
          ...plannerField,
          ...(outcome.failedIsVerify !== undefined ? { isVerify } : {}),
          ...(outcome.passedLabels ? { passedLabels: outcome.passedLabels } : {}),
          ...(outcome.failedLabels ? { failedLabels: outcome.failedLabels } : {}),
          terminal
        };
        resolvedEvents.push({
          ...ev,
          ...plannerField,
          failed,
          isVerify,
          ...(failurePhase ? { failurePhase } : {}),
          ...(missingTargetError ? { missingTargetError: true } : {}),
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
        nextCache[key] = { ...cached, ...plannerField };
        resolvedEvents.push({
          ...ev,
          ...plannerField,
          failed: Boolean(cached.failed),
          ...(cached.failurePhase ? { failurePhase: cached.failurePhase } : {}),
          ...(cached.missingTargetError ? { missingTargetError: true } : {}),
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
        resolvedEvents.push({ ...ev, ...plannerField, terminal: false, evidenceUnknown: true });
        continue;
      }

      resolvedEvents.push(txPlannerKey ? { ...ev, ...plannerField } : ev);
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
          ...plannerField,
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
          ...plannerField,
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
            ...plannerField,
            kind: "cmd",
            tool: "apply_edits:verify",
            ...(ev.planEvidence ? { planEvidence: ev.planEvidence } : {}),
            ...(ev.deliveryEvidence ? { deliveryEvidence: ev.deliveryEvidence } : {}),
            terminal: true,
            failed: editOut.verifyResult.failed,
            ...(editOut.verifyResult.failurePhase ? { failurePhase: editOut.verifyResult.failurePhase } : {}),
            isVerify: true,
            ...(ev.verifyFakeGreen ? { isFakeGreen: true } : {}),
            ...(ev.verifySubset ? { isFilteredSubset: true } : {}),
            ...(ev.verifyScopes ? { verifyScopes: ev.verifyScopes } : {}),
            ...(ev.verifyIsChain ? { isVerifyChain: true } : {}),
            ...(ev.verifyRunDir || ev.editCwd ? { runDir: ev.verifyRunDir || ev.editCwd } : {}),
            cmd: ev.verifyCmd || "verify",
            errSig: editOut.verifyResult.errSig
          });
        }
        continue;
      }

      if (cached && cached.kind === "edit") {
        nextCache[key] = { ...cached, ...plannerField };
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
          ...plannerField,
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
            ...plannerField,
            kind: "cmd",
            tool: "apply_edits:verify",
            ...(ev.planEvidence ? { planEvidence: ev.planEvidence } : {}),
            ...(ev.deliveryEvidence ? { deliveryEvidence: ev.deliveryEvidence } : {}),
            terminal: true,
            failed: Boolean(cached.verifyResult.failed),
            ...(cached.verifyResult.failurePhase ? { failurePhase: cached.verifyResult.failurePhase } : {}),
            isVerify: true,
            ...(ev.verifyFakeGreen ? { isFakeGreen: true } : {}),
            ...(ev.verifySubset ? { isFilteredSubset: true } : {}),
            ...(ev.verifyScopes ? { verifyScopes: ev.verifyScopes } : {}),
            ...(ev.verifyIsChain ? { isVerifyChain: true } : {}),
            ...(ev.verifyRunDir || ev.editCwd ? { runDir: ev.verifyRunDir || ev.editCwd } : {}),
            cmd: ev.verifyCmd || "verify",
            errSig: cached.verifyResult.errSig || ""
          });
        }
        continue;
      }

      if (ev.pending && (receiptsAdapterUnknown || (tailTruncated && stepIdx !== null))) {
        if (receiptsAdapterUnknown) unknownReceipts += 1;
        else pendingOutOfWindow += 1;
        resolvedEvents.push({ ...ev, ...plannerField, applied: false, evidenceUnknown: true });
        continue;
      }

      resolvedEvents.push(txPlannerKey ? { ...ev, ...plannerField } : ev);
      continue;
    }

    resolvedEvents.push(txPlannerKey ? { ...ev, ...plannerField } : ev);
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

function normalizeCmdKey(cmd, dir = "") {
  const cleaned = stripLeadingCdAndRedirect(typeof cmd === "string" ? cmd : "").trim();
  if (!cleaned) return "";
  const hasAbsDir = typeof dir === "string" && dir.trim() && path.isAbsolute(dir.trim());
  const baseDir = hasAbsDir ? path.resolve(dir.trim()) : "";
  const tokens = [];
  const tokenRe = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = tokenRe.exec(cleaned)) !== null) {
    let tok = m[1] ?? m[2] ?? m[3] ?? "";
    if (!tok) continue;
    if (tokens.length === 0) {
      tok = tok.replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();
      tokens.push(tok);
      continue;
    }
    const isFlag = tok.startsWith("-");
    const looksLikePath =
      !isFlag &&
      (/[\\/]/.test(tok) || /\.(?:[cm]?[jt]sx?|py|go|rs|sh|ps1)$/i.test(tok) || /::/.test(tok));
    if (looksLikePath) {
      const nodeIdx = tok.indexOf("::");
      const pathPart = nodeIdx >= 0 ? tok.slice(0, nodeIdx) : tok;
      const suffix = nodeIdx >= 0 ? tok.slice(nodeIdx) : "";
      let resolved = pathPart;
      if (baseDir && pathPart && !path.isAbsolute(pathPart) && !/^[A-Za-z]:/.test(pathPart)) {
        resolved = path.resolve(baseDir, pathPart);
      } else if (pathPart && (path.isAbsolute(pathPart) || /^[A-Za-z]:/.test(pathPart))) {
        resolved = path.normalize(pathPart);
      }
      tok = `${resolved.replace(/[\\/]+/g, "/")}${suffix}`;
    }
    tokens.push(tok.toLowerCase());
  }
  return tokens.join(" ");
}

function normalizeDirKey(dir) {
  if (typeof dir !== "string" || !dir.trim()) return "";
  const cleaned = dir.trim().replace(/[\\/]+/g, "/").replace(/\/+$/, "");
  return pathKey(cleaned);
}

function isSubPathKey(parentKey, childKey) {
  if (!parentKey || !childKey || parentKey === childKey) return false;
  const prefix = parentKey.endsWith("/") ? parentKey : `${parentKey}/`;
  return childKey.startsWith(prefix);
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
        cmdKey: normalizeCmdKey(itemCmd, itemDir),
        rawCmdKey: normalizeCmdKey(itemCmd, ""),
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
      const coveredFamilies =
        !ev.failed && Array.isArray(c?.coveredFamilies) && c.coveredFamilies.length > 0
          ? c.coveredFamilies
          : null;
      if (autoKeys.length > 0) {
        for (const ak of autoKeys) {
          out.push({
            dir,
            dirKey: normalizeDirKey(dir),
            cmd: baseCmd || ak,
            cmdKey: normalizeCmdKey(baseCmd || ak, dir),
            rawCmdKey: normalizeCmdKey(baseCmd || ak, ""),
            canonical: ak,
            family: resolveVerifyFamily(baseCmd, ak),
            isFullSuite: !baseSubset,
            isFakeGreen: baseFakeGreen,
            ...(coveredFamilies ? { coveredFamilies } : {})
          });
        }
      } else {
        const canonical = !baseSubset ? autoCheckCanonicalKey(baseCmd) : "";
        out.push({
          dir,
          dirKey: normalizeDirKey(dir),
          cmd: baseCmd,
          cmdKey: normalizeCmdKey(baseCmd, dir),
          rawCmdKey: normalizeCmdKey(baseCmd, ""),
          canonical,
          family: resolveVerifyFamily(baseCmd, canonical),
          isFullSuite: !baseSubset,
          isFakeGreen: baseFakeGreen,
          ...(coveredFamilies ? { coveredFamilies } : {})
        });
      }
    }
    if (out.length > 0) return out;
    if (ev.failed && checked.every((c) => c?.isChain)) return [];
  }

  // Delivery-gate-off multi-segment & composite-script scope parity (untruncated verify segments)
  if (Array.isArray(ev?.verifyScopes) && ev.verifyScopes.length > 0) {
    if (ev.failed && ev.isVerifyChain) return [];
    const out = [];
    for (const sc of ev.verifyScopes) {
      if (!sc || typeof sc !== "object") continue;
      const scCmd = nonEmptyString(sc.c) || baseCmd;
      const scDir = nonEmptyString(sc.d) || baseRunDir;
      const scSubset = Boolean(sc.sub || isFilteredTestSubsetCommand(scCmd));
      const canonical = !scSubset ? autoCheckCanonicalKey(scCmd) : "";
      const family = resolveVerifyFamily(scCmd, canonical);
      const coveredFamilies =
        !ev.failed && Array.isArray(sc.cov) && sc.cov.length > 0 ? sc.cov : null;
      out.push({
        dir: scDir,
        dirKey: normalizeDirKey(scDir),
        cmd: scCmd,
        cmdKey: normalizeCmdKey(scCmd, scDir),
        rawCmdKey: normalizeCmdKey(scCmd, ""),
        canonical,
        family,
        isFullSuite: !scSubset,
        isFakeGreen: Boolean(sc.fg || baseFakeGreen),
        ...(coveredFamilies ? { coveredFamilies } : {})
      });
    }
    if (out.length > 0) return out;
  }

  const canonical = !baseSubset ? autoCheckCanonicalKey(baseCmd) : "";
  return [
    {
      dir: baseRunDir,
      dirKey: normalizeDirKey(baseRunDir),
      cmd: baseCmd,
      cmdKey: normalizeCmdKey(baseCmd, baseRunDir),
      rawCmdKey: normalizeCmdKey(baseCmd, ""),
      canonical,
      family: resolveVerifyFamily(baseCmd, canonical),
      isFullSuite: !baseSubset,
      isFakeGreen: baseFakeGreen
    }
  ];
}

function cmdScopeCoversFailure(passScope, failEntry, passStep, passTs, latestEditByDir) {
  if (passScope.isFakeGreen) return false;
  // Different package directories cannot clear each other's real test failures.
  // Exception: an unambiguous wrong-cwd missing-target invocation error (zero tests ran)
  // may be cleared once the exact same relative command passes in the target directory
  // or a child package passes the full suite for the same verify family.
  let wrongCwdCrossDirMatch = false;
  if (failEntry.dirKey && passScope.dirKey && failEntry.dirKey !== passScope.dirKey) {
    if (!failEntry.missingTargetError) {
      return false;
    }
    const passInsideFailDir = isSubPathKey(failEntry.dirKey, passScope.dirKey);
    const sameRawRelCmd = Boolean(
      failEntry.rawCmdKey && passScope.rawCmdKey && failEntry.rawCmdKey === passScope.rawCmdKey
    );
    if (!sameRawRelCmd && !(passInsideFailDir && passScope.isFullSuite)) {
      return false;
    }
    wrongCwdCrossDirMatch = true;
  }
  if (failEntry.dirKey && !passScope.dirKey) {
    return false;
  }
  // Filtered subset pass NEVER clears a full-suite failure
  if (failEntry.isFullSuite && !passScope.isFullSuite) {
    return false;
  }
  // Stale pass dispatched strictly before the latest edit in that directory cannot clear it
  const pickNewerWatermark = (a, b) => {
    if (!a) return b || null;
    if (!b) return a;
    if (a.step !== null && b.step !== null) return a.step >= b.step ? a : b;
    return a.ts >= b.ts ? a : b;
  };
  let editWatermark = pickNewerWatermark(
    latestEditByDir.get(failEntry.dirKey || ""),
    latestEditByDir.get("")
  );
  if (wrongCwdCrossDirMatch && passScope.dirKey) {
    editWatermark = pickNewerWatermark(editWatermark, latestEditByDir.get(passScope.dirKey));
  }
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
  // named script `npm run test:all` = "script:test:all"). Passing composite scripts (e.g.
  // `npm run verify`) may clear their statically expanded sub-script families on PASS side.
  const failFam = failEntry.family || failEntry.canonical || "";
  const passFam = passScope.family || passScope.canonical || "";
  const coveredByComposite = Boolean(
    failFam &&
      Array.isArray(passScope.coveredFamilies) &&
      passScope.coveredFamilies.includes(failFam)
  );
  if ((failFam || passFam) && failFam !== passFam && !coveredByComposite) {
    return false;
  }
  // A filtered subset pass may only clear the exact same subset command, never a different test file.
  if (!passScope.isFullSuite && failEntry.cmdKey && passScope.cmdKey && failEntry.cmdKey !== passScope.cmdKey) {
    if (!(wrongCwdCrossDirMatch && failEntry.rawCmdKey && passScope.rawCmdKey && failEntry.rawCmdKey === passScope.rawCmdKey)) {
      return false;
    }
  }
  // When neither command maps to a recognized test family, require matching normalized command key.
  if (!failFam && !passFam && failEntry.cmdKey && passScope.cmdKey && failEntry.cmdKey !== passScope.cmdKey) {
    if (!(wrongCwdCrossDirMatch && failEntry.rawCmdKey && passScope.rawCmdKey && failEntry.rawCmdKey === passScope.rawCmdKey)) {
      return false;
    }
  }
  return true;
}

function isEventInTurn(evStep, evTs, turnFloorTs = 0, turnFloorStep = -1) {
  if (turnFloorStep >= 0 && evStep !== null) {
    return evStep > turnFloorStep;
  }
  return turnFloorTs > 0 ? evTs >= turnFloorTs : true;
}

function analyzeEventMetrics(events, turnFloorTs = 0, turnFloorStep = -1) {
  let consecutiveCmdFailures = 0;
  let editFailOscillations = 0;
  let latestPassTs = 0;
  let latestVerifyPassTs = 0;
  let latestVerifyPassStep = null;
  let latestFailureTs = 0;
  let latestFailureStep = null;
  let latestEventTs = 0;
  let latestPlanModeBlock = null;
  let lastFailureCmd = "";
  let lastFailurePlannerKey = "";
  let lastFailurePhase = "";
  let hasTurnEdit = false;
  let lastFailureIsVerify = false;
  let hasMutatingShellCmd = false;
  let turnHadPriorVerifyFailure = false;
  const pendingEditedPaths = new Map();
  const oscillatingFiles = new Map();
  const failedCmds = new Set();
  const unresolvedVerifyMap = new Map();
  const latestEditByDir = new Map();

  const getTurnUnresolved = () =>
    [...unresolvedVerifyMap.values()].filter((e) =>
      isEventInTurn(e.stepIdx, e.ts, turnFloorTs, turnFloorStep)
    );

  // Pre-scan planner turns whose edits all aborted with 0 writes so parallel old-code commands
  // dispatched in the exact same planner step don't inflate failure/oscillation escalation streaks.
  const abortedEditPlannerKeys = new Set();
  const succeededEditPlannerKeys = new Set();
  for (const ev of events) {
    if (!ev || ev.kind !== "edit" || !ev.plannerStepKey) continue;
    const isArtifactOrPlanEdit = Boolean(ev.hasArtifactMeta || ev.looksLikePlanPath);
    const isZeroWritePartial = Boolean(ev.partialReceipt?.isPartial && ev.partialReceipt.writtenCount === 0);
    if (ev.failed || ev.abortedNoWrite || isZeroWritePartial) {
      abortedEditPlannerKeys.add(ev.plannerStepKey);
    } else if (!isArtifactOrPlanEdit) {
      succeededEditPlannerKeys.add(ev.plannerStepKey);
    }
  }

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
    const inTurn = isEventInTurn(evStep, evTs, turnFloorTs, turnFloorStep);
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
        const delivEdited = Array.isArray(ev.deliveryEvidence?.edited) ? ev.deliveryEvidence.edited : [];
        if (delivEdited.length > 0) {
          for (const ed of delivEdited) {
            if (ed?.scope) recordEditDir(ed.scope, evStep, evTs);
          }
        } else if (ev.editCwd) {
          recordEditDir(ev.editCwd, evStep, evTs);
        }
        if (inTurn) {
          hasTurnEdit = true;
          const rawPaths =
            Array.isArray(ev.editPaths) && ev.editPaths.length > 0
              ? ev.editPaths
              : Array.isArray(ev.files)
                ? ev.files
                : [];
          const editBaseDir = ev.editCwd || delivEdited[0]?.scope || "";
          for (const p of rawPaths) {
            if (!isSubstantiveSourcePath(p)) continue;
            const label = shortFileLabel(p) || p;
            const dir = path.isAbsolute(p)
              ? path.dirname(p)
              : editBaseDir && path.isAbsolute(editBaseDir)
                ? path.dirname(path.resolve(editBaseDir, p))
                : editBaseDir;
            pendingEditedPaths.set(pathKey(p), { path: p, label, dirKey: normalizeDirKey(dir) });
          }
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
      if (ev.isMutatingShell && inTurn) {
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
        if (cmdKey) failedCmds.add(cmdKey);
        if (ev.isVerify) {
          for (const sc of resolveCmdVerifyScopes(ev)) {
            const uKey = `${sc.dirKey}\0${sc.isFullSuite ? sc.family || sc.canonical || sc.cmdKey : `sub:${sc.cmdKey}`}`;
            unresolvedVerifyMap.set(uKey, {
              dir: sc.dir,
              dirKey: sc.dirKey,
              cmd: sc.cmd,
              cmdKey: sc.cmdKey,
              rawCmdKey: sc.rawCmdKey,
              canonical: sc.canonical,
              family: sc.family,
              isFullSuite: sc.isFullSuite,
              missingTargetError: Boolean(ev.missingTargetError),
              ts: evTs,
              stepIdx: evStep
            });
          }
        }
        if (!inTurn) {
          continue;
        }
        const evPlannerKey = typeof ev.plannerStepKey === "string" ? ev.plannerStepKey : "";
        const abortedOnlyEditTurn = Boolean(
          evPlannerKey &&
            abortedEditPlannerKeys.has(evPlannerKey) &&
            !succeededEditPlannerKeys.has(evPlannerKey)
        );
        const sameFailurePlannerTurn = Boolean(evPlannerKey && evPlannerKey === lastFailurePlannerKey);
        if (!abortedOnlyEditTurn && !sameFailurePlannerTurn) {
          consecutiveCmdFailures += 1;
        }
        if (!abortedOnlyEditTurn) {
          lastFailurePlannerKey = evPlannerKey;
        }
        const runDirKey = normalizeDirKey(ev.runDir || "");
        const isTddFirstRed = Boolean(
          !abortedOnlyEditTurn &&
            editFailOscillations === 0 &&
            !turnHadPriorVerifyFailure &&
            ev.isVerify &&
            pendingEditedPaths.size > 0 &&
            [...pendingEditedPaths.values()].every(
              (x) =>
                isTestFilePath(x.path) &&
                (!runDirKey ||
                  !x.dirKey ||
                  runDirKey === x.dirKey ||
                  isSubPathKey(runDirKey, x.dirKey) ||
                  isSubPathKey(x.dirKey, runDirKey))
            )
        );
        if (evTs >= latestFailureTs) {
          latestFailureTs = evTs;
          latestFailureStep = evStep;
          lastFailureIsVerify = Boolean(ev.isVerify);
        }
        if (ev.cmd) lastFailureCmd = ev.cmd;
        if (ev.isVerify) turnHadPriorVerifyFailure = true;
        const curPhase = ev.failurePhase || "unknown";
        if (isTddFirstRed) {
          pendingEditedPaths.clear();
        } else if (!abortedOnlyEditTurn && pendingEditedPaths.size > 0) {
          if (lastFailurePhase === "compile" && curPhase === "runtime" && editFailOscillations >= 1) {
            // Compile/typecheck errors were fixed and execution graduated to runtime assertions:
            // count as the 1st failure of the new phase rather than oscillating in the old one.
            editFailOscillations = 1;
            oscillatingFiles.clear();
            for (const x of pendingEditedPaths.values()) {
              oscillatingFiles.set(x.label, 1);
            }
          } else {
            editFailOscillations += 1;
            for (const x of pendingEditedPaths.values()) {
              oscillatingFiles.set(x.label, (oscillatingFiles.get(x.label) || 0) + 1);
            }
          }
          pendingEditedPaths.clear();
        }
        if (!abortedOnlyEditTurn && !(sameFailurePlannerTurn && lastFailurePhase === "compile")) {
          lastFailurePhase = curPhase;
        }
      } else {
        // Only definitive, non-fake-green terminal passes may clear prior failures or advance latestPassTs.
        if (ev.pending || ev.evidenceUnknown || ev.terminal === false || ev.isFakeGreen) {
          continue;
        }
        const matchesPriorFailedCmd = Boolean(cmdKey && failedCmds.has(cmdKey));
        if (ev.isVerify || matchesPriorFailedCmd) {
          if (ev.isVerify) {
            const passScopes = resolveCmdVerifyScopes(ev);
            for (const [uKey, failEntry] of [...unresolvedVerifyMap.entries()]) {
              if (passScopes.some((ps) => cmdScopeCoversFailure(ps, failEntry, evStep, evTs, latestEditByDir))) {
                unresolvedVerifyMap.delete(uKey);
              }
            }
          }
          if (inTurn) {
            const turnUnresolved = getTurnUnresolved();
            if (turnUnresolved.length === 0) {
              if (evTs > latestPassTs) latestPassTs = evTs;
              if (
                ev.isVerify &&
                (evTs > latestVerifyPassTs ||
                  (evTs === latestVerifyPassTs &&
                    evStep !== null &&
                    (latestVerifyPassStep === null || evStep > latestVerifyPassStep)))
              ) {
                latestVerifyPassTs = evTs;
                latestVerifyPassStep = evStep;
              }
              consecutiveCmdFailures = 0;
              lastFailureIsVerify = false;
              lastFailurePlannerKey = "";
              lastFailurePhase = "";
              editFailOscillations = 0;
              pendingEditedPaths.clear();
              oscillatingFiles.clear();
              failedCmds.clear();
            } else {
              // Unresolved verify failure(s) from THIS turn still remain in another scope or broader suite
              const latestTurnUnresolved = turnUnresolved.sort((a, b) => b.ts - a.ts)[0];
              if (latestTurnUnresolved) {
                lastFailureCmd = latestTurnUnresolved.cmd || lastFailureCmd;
                lastFailureIsVerify = true;
                if (consecutiveCmdFailures === 0) consecutiveCmdFailures = 1;
              }
            }
          } else if (unresolvedVerifyMap.size === 0) {
            if (evTs > latestPassTs) latestPassTs = evTs;
            failedCmds.clear();
          }
        } else if (inTurn && getTurnUnresolved().length === 0) {
          consecutiveCmdFailures = 0;
          lastFailureIsVerify = false;
          lastFailurePlannerKey = "";
          lastFailurePhase = "";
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
  const turnUnresolvedVerifyFailures = unresolvedVerifyFailures.filter((e) =>
    isEventInTurn(e.stepIdx, e.ts, turnFloorTs, turnFloorStep)
  );

  return {
    consecutiveCmdFailures,
    editFailOscillations,
    hasUntestedEditAfterFailure: latestFailureTs > 0 && pendingEditedPaths.size > 0,
    latestPassTs,
    latestVerifyPassTs,
    latestVerifyPassStep,
    latestFailureTs,
    latestFailureStep,
    latestEventTs,
    latestPlanModeBlock,
    lastFailureCmd,
    hasTurnEdit,
    lastFailureIsVerify,
    topOscillatingFiles,
    unresolvedVerifyFailures,
    turnUnresolvedVerifyFailures,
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
              execStubMap.set(entry.key, {
                ...(prev || entry),
                ...(entry.absPath && !prev?.absPath ? { absPath: entry.absPath } : {}),
                execStubs: nextList
              });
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
  let zeroEffectiveAsserts = false;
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
      const za = Boolean(w.zeroEffectiveAsserts);
      if (sk <= 0 && dr <= 0 && dc <= 0 && wk <= 0 && !za) continue;
      addedSkip += sk;
      droppedAssert += dr;
      droppedTestCases += dc;
      weakenedAssert += wk;
      if (za) zeroEffectiveAsserts = true;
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
    ...(zeroEffectiveAsserts ? { zeroEffectiveAsserts: true } : {}),
    sig: `${matchCount}:${latestTs}:${addedSkip}:${droppedAssert}:${droppedTestCases}:${weakenedAssert}:${zeroEffectiveAsserts ? 1 : 0}:${fileList.join(",")}`
  };
}

function formatTestWeakeningDetailZh(audit) {
  return formatEnhancedWeakeningZh(audit);
}

export {
  analyzeEventMetrics,
  collectActiveTestWeakening,
  collectTurnIntegrityFacts,
  formatTestWeakeningDetailZh,
  isEventInTurn
};
