#!/usr/bin/env node
/**
 * Single-source version synchronization & verification for agy-cmd.
 * Source of truth: `package.json` -> `version` (or explicit `--set X.Y.Z`).
 *
 * Usage:
 *   node scripts/sync-version.mjs --check
 *   node scripts/sync-version.mjs --set 2.8.0
 *   node scripts/sync-version.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyManifestSignature } from "../sidecars/panel/manifest-signature.mjs";
import { REPO } from "../sidecars/panel/version-check.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

function readUtf8(relPath) {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function writeUtf8(relPath, content) {
  fs.writeFileSync(path.join(REPO_ROOT, relPath), content, "utf8");
}

function buildTargets(version) {
  const tag = `v${version}`;
  return [
    {
      relPath: "package.json",
      check: (txt) => JSON.parse(txt).version === version,
      update: (txt) => txt.replace(/"version":\s*"[^"]+"/, `"version": "${version}"`)
    },
    {
      relPath: "plugin.json",
      check: (txt) => {
        const obj = JSON.parse(txt);
        return obj.version === version && typeof obj.description === "string" && obj.description.includes(`（${tag}）`);
      },
      update: (txt) =>
        txt
          .replace(/"version":\s*"[^"]+"/, `"version": "${version}"`)
          .replace(/（v\d+\.\d+\.\d+）/, `（${tag}）`)
    },
    {
      relPath: "sidecars/panel/index.html",
      check: (txt) => txt.includes(`<span class="ver-pill">${tag}</span>`),
      update: (txt) => txt.replace(/<span class="ver-pill">v[^<]*<\/span>/, `<span class="ver-pill">${tag}</span>`)
    },
    {
      relPath: "skills/agy-cmd/SKILL.md",
      check: (txt) => txt.includes(`# agy-cmd：高阶能力自动路由与指令参谋（${tag}）`),
      update: (txt) =>
        txt.replace(
          /# agy-cmd：高阶能力自动路由与指令参谋（v\d+\.\d+\.\d+）/,
          `# agy-cmd：高阶能力自动路由与指令参谋（${tag}）`
        )
    },
    {
      relPath: "install.ps1",
      check: (txt) =>
        txt.includes(`$DefaultVersion = "${tag}"`) &&
        txt.includes(`Antigravity-agy-cmd/${tag}/install.ps1`) &&
        txt.includes(`agy-cmd-${tag}.zip`),
      update: (txt) =>
        txt
          .replace(/\$DefaultVersion = "v\d+\.\d+\.\d+"/, `$DefaultVersion = "${tag}"`)
          .replace(/Antigravity-agy-cmd\/v\d+\.\d+\.\d+\/install\.ps1/g, `Antigravity-agy-cmd/${tag}/install.ps1`)
          .replace(/agy-cmd-v\d+\.\d+\.\d+\.zip/g, `agy-cmd-${tag}.zip`)
    },
    {
      relPath: "install.sh",
      check: (txt) =>
        txt.includes(`DEFAULT_VERSION="${tag}"`) &&
        txt.includes(`Antigravity-agy-cmd/${tag}/install.sh`) &&
        txt.includes(`agy-cmd-${tag}.zip`),
      update: (txt) =>
        txt
          .replace(/DEFAULT_VERSION="v\d+\.\d+\.\d+"/, `DEFAULT_VERSION="${tag}"`)
          .replace(/Antigravity-agy-cmd\/v\d+\.\d+\.\d+\/install\.sh/g, `Antigravity-agy-cmd/${tag}/install.sh`)
          .replace(/agy-cmd-v\d+\.\d+\.\d+\.zip/g, `agy-cmd-${tag}.zip`)
    },
    {
      relPath: "README.md",
      check: (txt) =>
        txt.includes(`Antigravity-agy-cmd/${tag}/install.ps1`) &&
        txt.includes(`Antigravity-agy-cmd/${tag}/install.sh`) &&
        txt.includes(`agy-cmd-${tag}.zip`) &&
        txt.includes(`Antigravity-agy-cmd/blob/${tag}/docs/research/multi-agent-routing-best-practices.md`) &&
        txt.includes(`Antigravity-agy-cmd/blob/${tag}/docs/proposals/free-tier-v2.3.md`),
      update: (txt) =>
        txt
          .replace(/Antigravity-agy-cmd\/v\d+\.\d+\.\d+\/install\.(ps1|sh)/g, `Antigravity-agy-cmd/${tag}/install.$1`)
          .replace(/Antigravity-agy-cmd\/blob\/v\d+\.\d+\.\d+\/docs\//g, `Antigravity-agy-cmd/blob/${tag}/docs/`)
          .replace(/agy-cmd-v\d+\.\d+\.\d+\.zip/g, `agy-cmd-${tag}.zip`)
    },
    {
      relPath: "README.zh-CN.md",
      check: (txt) =>
        txt.includes(`Antigravity-agy-cmd/${tag}/install.ps1`) &&
        txt.includes(`Antigravity-agy-cmd/${tag}/install.sh`) &&
        txt.includes(`agy-cmd-${tag}.zip`) &&
        txt.includes(`Antigravity-agy-cmd/blob/${tag}/docs/research/multi-agent-routing-best-practices.md`) &&
        txt.includes(`Antigravity-agy-cmd/blob/${tag}/docs/proposals/free-tier-v2.3.md`),
      update: (txt) =>
        txt
          .replace(/Antigravity-agy-cmd\/v\d+\.\d+\.\d+\/install\.(ps1|sh)/g, `Antigravity-agy-cmd/${tag}/install.$1`)
          .replace(/Antigravity-agy-cmd\/blob\/v\d+\.\d+\.\d+\/docs\//g, `Antigravity-agy-cmd/blob/${tag}/docs/`)
          .replace(/agy-cmd-v\d+\.\d+\.\d+\.zip/g, `agy-cmd-${tag}.zip`)
    }
  ];
}

function validateLatestManifest(expectedVersion, { requireVersionMatch = false, requireSignature = false } = {}) {
  const latestPath = path.join(REPO_ROOT, "latest.json");
  if (!fs.existsSync(latestPath)) {
    return ["Missing latest.json"];
  }
  let data;
  try {
    data = JSON.parse(fs.readFileSync(latestPath, "utf8").replace(/^\uFEFF/, ""));
  } catch (err) {
    return [`Invalid JSON in latest.json: ${err.message}`];
  }
  const issues = [];
  const manifestVer = typeof data?.version === "string" ? data.version.trim() : "";
  if (!SEMVER_RE.test(manifestVer)) {
    issues.push(`latest.json version '${manifestVer}' is not valid SemVer`);
  } else {
    const tag = `v${manifestVer}`;
    const expectedAsset = `agy-cmd-${tag}.zip`;
    const expectedUrl = `https://github.com/${REPO}/releases/download/${tag}/${expectedAsset}`;
    if (data.tag !== tag) issues.push(`latest.json tag '${data.tag}' !== '${tag}'`);
    if (data.assetName !== expectedAsset) issues.push(`latest.json assetName '${data.assetName}' !== '${expectedAsset}'`);
    if (data.assetUrl !== expectedUrl) issues.push(`latest.json assetUrl '${data.assetUrl}' !== '${expectedUrl}'`);
    if (!SHA256_RE.test(String(data.assetSha256 || ""))) issues.push("latest.json assetSha256 is invalid");
    if (data.assetFormat !== "zip") issues.push(`latest.json assetFormat '${data.assetFormat}' !== 'zip'`);
    if (requireVersionMatch && manifestVer !== expectedVersion) {
      issues.push(`latest.json version '${manifestVer}' !== expected '${expectedVersion}'`);
    }
    if (data.signature !== undefined || requireSignature) {
      const sigRes = verifyManifestSignature(data);
      if (!sigRes.ok) {
        issues.push(`latest.json signature verification failed (${sigRes.reason})`);
      }
    }
  }
  return issues;
}

function main() {
  const args = process.argv.slice(2);
  const checkOnly = args.includes("--check");
  const requireManifestVersion = args.includes("--check-manifest-version");
  const requireSignedManifest = args.includes("--require-signed-manifest");
  const setIdx = args.indexOf("--set");
  let rawSet = "";
  if (setIdx >= 0) {
    const nextArg = args[setIdx + 1];
    if (!nextArg || nextArg.startsWith("-")) {
      console.error("Missing SemVer value after --set (example: --set 2.14.7)");
      process.exit(1);
    }
    rawSet = String(nextArg).trim().replace(/^v/, "");
  }
  const pkgVersion = JSON.parse(readUtf8("package.json")).version;
  const version = rawSet || pkgVersion;

  if (!SEMVER_RE.test(version)) {
    console.error(`Invalid SemVer version: '${version}'`);
    process.exit(1);
  }

  const targets = buildTargets(version);
  if (checkOnly) {
    const drifted = [];
    for (const t of targets) {
      if (!t.check(readUtf8(t.relPath))) {
        drifted.push(t.relPath);
      }
    }
    const manifestIssues = validateLatestManifest(version, {
      requireVersionMatch: requireManifestVersion,
      requireSignature: requireSignedManifest
    });
    if (drifted.length > 0 || manifestIssues.length > 0) {
      if (drifted.length > 0) {
        console.error(`Version drift detected (expected ${version}): ${drifted.join(", ")}`);
      }
      for (const issue of manifestIssues) {
        console.error(`Manifest check failed: ${issue}`);
      }
      process.exit(2);
    }
    console.log(`OK: all ${targets.length} version targets match ${version}`);
    return;
  }

  for (const t of targets) {
    const before = readUtf8(t.relPath);
    const after = t.update(before);
    if (!t.check(after)) {
      console.error(`Failed to sync version ${version} into ${t.relPath}`);
      process.exit(1);
    }
    if (after !== before) {
      writeUtf8(t.relPath, after);
    }
  }
  console.log(`Synced version ${version} across ${targets.length} files.`);
}

main();
