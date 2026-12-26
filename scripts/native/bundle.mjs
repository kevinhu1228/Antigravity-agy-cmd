#!/usr/bin/env node
// Development only. Builds unsigned candidates outside the checkout. There is
// no signing, publishing, installation or change to either update channel.
// node scripts/native/bundle.mjs --out-dir <new absolute directory> [--target linux-amd64]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { isDirectRun } from "../../hooks/lib/common.mjs";
import { readReleaseArchive, verifyArchiveSha256 } from "../../sidecars/panel/update-archive.mjs";
import { prepareReleaseFiles } from "../../sidecars/panel/version-update.mjs";
import { packRelease } from "../pack-release.mjs";

const repo = fs.realpathSync(fileURLToPath(new URL("../../", import.meta.url)));
const manifest = "sidecars/panel/bundle-manifest.json";
export const targets = Object.freeze([
  "windows-amd64", "windows-arm64", "darwin-amd64", "darwin-arm64", "linux-amd64", "linux-arm64"
]);

function outputPath(outDir) {
  if (!outDir || !path.isAbsolute(outDir)) throw new Error("Specify a new absolute --out-dir");
  const destination = path.resolve(outDir);
  const parent = fs.realpathSync(path.dirname(destination));
  const resolved = path.join(parent, path.basename(destination));
  if (fs.existsSync(resolved)) throw new Error("Output directory already exists");
  const relative = path.relative(repo, resolved);
  if (!path.isAbsolute(relative) && !/^\.\.(?:[\\/]|$)/.test(relative)) {
    throw new Error("Use an output directory outside the checkout");
  }
  return resolved;
}

function compile(source, output, target) {
  const env = { ...process.env, GOENV: "off", GOWORK: "off", GOPROXY: "off", GOTOOLCHAIN: "local",
    GOTELEMETRY: "off", CGO_ENABLED: "0", GOFLAGS: "", GOAMD64: "v1", GOARM64: "v8.0" };
  delete env.GOOS;
  delete env.GOARCH;
  if (target) [env.GOOS, env.GOARCH] = target.split("-");
  execFileSync("go", ["build", "-trimpath", "-buildvcs=false", "-ldflags=-s -w", "-o", output, source], {
    cwd: repo, env, windowsHide: true, stdio: ["ignore", "ignore", "inherit"]
  });
}

async function candidate(target, dir, helper, portable, originals) {
  const windows = target.startsWith("windows-");
  const rel = "hooks/agy-cmd" + (windows ? ".exe" : "");
  const binary = path.join(dir, target + (windows ? ".exe" : ""));
  const assetName = "agy-cmd-v" + portable.version + "-" + target + ".zip";
  const zipPath = path.join(dir, assetName);
  const config = JSON.parse(originals.get(manifest).toString("utf8").replace(/^\uFEFF/, ""));
  config.requiredFiles.push(rel);
  const updated = Buffer.from(JSON.stringify(config, null, 2) + "\n");
  compile("./cmd/agy-cmd", binary, target);
  execFileSync(helper, [portable.zipPath, binary, target, zipPath], { input: updated, windowsHide: true });
  const bytes = fs.readFileSync(zipPath);
  if (bytes.length > 16 << 20) throw new Error("Candidate exceeds the update download limit");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  verifyArchiveSha256(bytes, sha256);
  const files = await readReleaseArchive(bytes);
  if (files.size !== originals.size + 1 || !files.get(rel)?.equals(fs.readFileSync(binary))) {
    throw new Error("Missing or inconsistent native entrypoint for " + target);
  }
  for (const [name, data] of originals) {
    if (name === "skills/agy-cmd/SKILL.md" || name === "skills/agy-cmd/references/cli-config.md") {
      const changed = files.get(name);
      const card = changed?.toString("utf8") || "";
      // Only the label, location instructions and CLI prefix may change.
      const stableLines = s => s.split("\n").filter(line => !line.includes("纯 Node CLI") && !line.includes("原生 CLI"));
      if (!card.includes("./" + rel + " --tier --json") || changed.length > data.length ||
          JSON.stringify(stableLines(card.replaceAll("./" + rel + " ", "node scripts/setup-auto-router.mjs "))) !==
          JSON.stringify(stableLines(data.toString("utf8")))) throw new Error("Unexpected native skill changes in " + name);
      continue;
    }
    if (!files.get(name)?.equals(name === manifest ? updated : data)) throw new Error("Changed portable entry " + name);
  }
  prepareReleaseFiles(files, portable.version);
  const unpackedBytes = [...files.values()].reduce((sum, item) => sum + item.length, 0);
  return { target, assetName, sha256, bytes: bytes.length, unpackedBytes, binaryBytes: files.get(rel).length, entries: files.size };
}

export async function buildCandidates({ outDir, platforms = targets } = {}) {
  const dest = outputPath(outDir);
  if (!Array.isArray(platforms) || !platforms.length || platforms.some(p => !targets.includes(p)) ||
      new Set(platforms).size !== platforms.length) throw new Error("Use distinct supported --target values");
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-native-build-"));
  try {
    const portable = await packRelease({ repoRoot: repo, outDir: temp });
    const originals = await readReleaseArchive(fs.readFileSync(portable.zipPath));
    const helper = path.join(temp, process.platform === "win32" ? "bundle.exe" : "bundle");
    compile("./scripts/native/bundle.go", helper);
    const assets = [];
    for (const target of platforms) assets.push(await candidate(target, temp, helper, portable, originals));
    // Reserve the destination exclusively only after every target validates.
    fs.mkdirSync(dest, { mode: 0o700 });
    for (const { assetName } of assets) {
      fs.copyFileSync(path.join(temp, assetName), path.join(dest, assetName), fs.constants.COPYFILE_EXCL);
    }
    const sums = assets.map(a => a.sha256 + "  " + a.assetName + "\n").join("");
    fs.writeFileSync(path.join(dest, "SHA256SUMS.txt"), sums, { flag: "wx", mode: 0o600 });
    return { version: portable.version, unsigned: true, portableBytes: portable.bytes, assets };
  } finally {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (isDirectRun(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: {
      "out-dir": { type: "string" }, target: { type: "string", multiple: true }
    } });
    const report = await buildCandidates({ outDir: values["out-dir"], platforms: values.target });
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
