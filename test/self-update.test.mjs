import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";

import { getSettingsFilePath, updateSettings } from "../hooks/lib/settings.mjs";
import { packRelease } from "../scripts/pack-release.mjs";
import {
  buildPanelStatePayload,
  getAutoUpdateRuntimeState,
  handlePluginUpdate,
  handleVersionCheck,
  resetUpdateRuntimeFlags,
  runAutoUpdateCycle
} from "../sidecars/panel/api-handler.mjs";
import { recoverInterruptedUpdateBootstrap } from "../sidecars/panel/server.mjs";
import { signReleaseManifest, verifyManifestSignature } from "../sidecars/panel/manifest-signature.mjs";
import {
  computeCrc32,
  readReleaseArchive,
  verifyArchiveSha256
} from "../sidecars/panel/update-archive.mjs";
import {
  buildVersionCheckCandidates,
  compareVersions,
  createVersionChecker,
  parseStaticReleaseManifest,
  parseVersion,
  releaseAssetNameForVersion,
  REPO
} from "../sidecars/panel/version-check.mjs";
import {
  BUNDLE_MANIFEST,
  createPluginUpdater,
  evaluateAutoInstallEligibility,
  prepareReleaseFiles,
  resolveInstalledRoot,
  UPDATE_MARKER_NAME
} from "../sidecars/panel/version-update.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const REPO_VERSION = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")).version;
const [REPO_MAJOR, REPO_MINOR, REPO_PATCH] = REPO_VERSION.split(".").map((n) => Number.parseInt(n, 10));
const NEXT_PATCH_VERSION = `${REPO_MAJOR}.${REPO_MINOR}.${REPO_PATCH + 1}`;
const NEXT_MAJOR_VERSION = `${REPO_MAJOR + 1}.0.0`;

const TEST_KEY_ID = "test-v5-key";
const TEST_KEYS = generateKeyPairSync("ed25519");
const TEST_PUB_PEM = TEST_KEYS.publicKey.export({ type: "spki", format: "pem" }).toString("utf8");
const TEST_PRIV_PEM = TEST_KEYS.privateKey.export({ type: "pkcs8", format: "pem" }).toString("utf8");
const TEST_PUBLIC_KEYS = Object.freeze({ [TEST_KEY_ID]: TEST_PUB_PEM });

function makeTmpDir(prefix = "agy-cmd-v5-upd-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function buildZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.path, "utf8");
    const localNameBytes = entry.localPath ? Buffer.from(entry.localPath, "utf8") : nameBytes;
    const rawData = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content || "", "utf8");
    const method = entry.method ?? (rawData.length > 0 ? 8 : 0);
    const compData = method === 8 ? deflateRawSync(rawData) : rawData;
    const crc = entry.crcOverride ?? computeCrc32(rawData);
    const flags = entry.flags ?? 0;
    const versionMadeBy = entry.versionMadeBy ?? 0x0314;
    const extAttr = entry.extAttr ?? (entry.path.endsWith("/") ? 0o040755 << 16 : 0o100644 << 16);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc >>> 0, 14);
    local.writeUInt32LE(compData.length, 18);
    local.writeUInt32LE(rawData.length, 22);
    local.writeUInt16LE(localNameBytes.length, 26);
    localParts.push(local, localNameBytes, compData);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(versionMadeBy, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc >>> 0, 16);
    cd.writeUInt32LE(compData.length, 20);
    cd.writeUInt32LE(rawData.length, 24);
    cd.writeUInt16LE(nameBytes.length, 28);
    cd.writeUInt32LE(extAttr >>> 0, 38);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBytes);

    offset += local.length + localNameBytes.length + compData.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function collectBundleFiles(versionOverride = null, overrides = {}) {
  const files = new Map();
  for (const rel of BUNDLE_MANIFEST.bundleRootFiles) {
    const abs = path.join(REPO_ROOT, rel);
    if (fs.existsSync(abs)) files.set(rel, fs.readFileSync(abs));
  }
  const walk = (dirRel) => {
    const abs = path.join(REPO_ROOT, dirRel);
    if (!fs.existsSync(abs)) return;
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      const rel = `${dirRel}/${ent.name}`;
      if (ent.isDirectory()) walk(rel);
      else files.set(rel, fs.readFileSync(path.join(REPO_ROOT, rel)));
    }
  };
  for (const d of BUNDLE_MANIFEST.bundleDirs) walk(d);

  if (versionOverride) {
    for (const jf of ["plugin.json", "package.json"]) {
      const obj = JSON.parse(files.get(jf).toString("utf8"));
      obj.version = versionOverride;
      files.set(jf, Buffer.from(JSON.stringify(obj, null, 2) + "\n", "utf8"));
    }
  }
  for (const [rel, val] of Object.entries(overrides)) {
    if (val === null) files.delete(rel);
    else files.set(rel, Buffer.isBuffer(val) ? val : Buffer.from(String(val), "utf8"));
  }
  return files;
}

function writeFilesToDir(dir, filesMap) {
  for (const [rel, bytes] of filesMap) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, bytes);
  }
}

function packZipMap(filesMap, version = "5.0.1") {
  const topDir = `agy-cmd-node-v${version}`;
  const entries = [{ path: `${topDir}/`, content: "", method: 0 }];
  for (const [rel, bytes] of filesMap) {
    entries.push({ path: `${topDir}/${rel}`, content: bytes });
  }
  return buildZip(entries);
}

function makeSignedRelease(version, zipBuf, { currentVersion = "5.0.0" } = {}) {
  const tag = `v${version}`;
  const assetName = releaseAssetNameForVersion(version);
  const assetUrl = `https://github.com/${REPO}/releases/download/${tag}/${assetName}`;
  const assetSha256 = sha256Hex(zipBuf);
  const signed = signReleaseManifest(
    {
      version,
      tag,
      publishedAt: "2026-12-30T00:00:00Z",
      assetName,
      assetUrl,
      assetSha256,
      assetFormat: "zip"
    },
    TEST_PRIV_PEM,
    { keyId: TEST_KEY_ID }
  );
  return {
    ok: true,
    status: "update",
    currentVersion,
    latestVersion: version,
    releaseTag: tag,
    releaseUrl: `https://github.com/${REPO}/releases/tag/${tag}`,
    publishedAt: "2026-12-30T00:00:00Z",
    assetName,
    assetUrl,
    assetSha256,
    assetFormat: "zip",
    signatureKeyId: TEST_KEY_ID,
    signature: signed.signature,
    manifestVerified: true
  };
}

test("pack-release: emits single agy-cmd-node-v<VER>.zip with strict allowlist (ignores stray files in bundleDirs)", async () => {
  const outDir = makeTmpDir("agy-cmd-v5-pack-");
  const fakeRepo = makeTmpDir("agy-cmd-v5-repo-");
  try {
    // Copy repo bundle files into fakeRepo and plant stray legacy files to verify explicit allowlist excludes them
    writeFilesToDir(fakeRepo, collectBundleFiles());
    fs.writeFileSync(path.join(fakeRepo, "hooks", "stop.mjs"), "// stray legacy hook\n");
    fs.writeFileSync(path.join(fakeRepo, "rules", "user.local.md"), "# stray local rule\n");

    const res = await packRelease({ repoRoot: fakeRepo, outDir });
    assert.equal(res.ok, true);
    assert.equal(res.assetName, releaseAssetNameForVersion(REPO_VERSION));
    assert.equal(fs.existsSync(res.zipPath), true);
    assert.equal(fs.existsSync(res.sumsPath), true);

    const zipBuf = fs.readFileSync(res.zipPath);
    verifyArchiveSha256(zipBuf, res.sha256);
    const extracted = await readReleaseArchive(zipBuf);
    const rels = Array.from(extracted.keys());
    assert.ok(rels.includes("hooks/session-start.mjs"));
    assert.ok(rels.includes("hooks/lib/rules.mjs"));
    assert.ok(rels.includes("skills/agy-cmd/references/external-review.md"));
    assert.ok(rels.includes("skills/agy-cmd/references/commands.md"));
    assert.ok(!rels.includes("hooks/stop.mjs"));
    assert.ok(!rels.includes("rules/user.local.md"));
    assert.ok(!rels.some((r) => r.startsWith("test/") || r.startsWith("scripts/") || r.startsWith("docs/") || r.startsWith("mcp/")));
    assert.ok(!rels.some((r) => r.endsWith(".go") || r.endsWith(".py") || r.includes("stop.mjs")));
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.rmSync(fakeRepo, { recursive: true, force: true });
  }
});

test("version-check & archive security: rejects legacy asset name, bad Ed25519 signature, ZIP traversal & symlinks", async () => {
  assert.equal(parseVersion("v5.0.0")?.version, "5.0.0");
  assert.equal(compareVersions("5.0.1", "5.0.0"), 1);

  const sha = "a".repeat(64);
  const validManifest = signReleaseManifest(
    {
      version: "5.0.1",
      tag: "v5.0.1",
      publishedAt: "2026-12-30T00:00:00Z",
      assetName: "agy-cmd-node-v5.0.1.zip",
      assetUrl: `https://github.com/${REPO}/releases/download/v5.0.1/agy-cmd-node-v5.0.1.zip`,
      assetSha256: sha,
      assetFormat: "zip"
    },
    TEST_PRIV_PEM,
    { keyId: TEST_KEY_ID }
  );
  assert.equal(verifyManifestSignature(validManifest, { publicKeys: TEST_PUBLIC_KEYS }).ok, true);
  assert.equal(parseStaticReleaseManifest(validManifest, { publicKeys: TEST_PUBLIC_KEYS })?.latestVersion, "5.0.1");

  // Tampered SHA-256 -> rejected
  assert.equal(parseStaticReleaseManifest({ ...validManifest, assetSha256: "b".repeat(64) }, { publicKeys: TEST_PUBLIC_KEYS }), null);

  // Old v4 asset name `agy-cmd-v5.0.1.zip` -> rejected
  const oldNamed = signReleaseManifest(
    {
      ...validManifest,
      assetName: "agy-cmd-v5.0.1.zip",
      assetUrl: `https://github.com/${REPO}/releases/download/v5.0.1/agy-cmd-v5.0.1.zip`
    },
    TEST_PRIV_PEM,
    { keyId: TEST_KEY_ID }
  );
  assert.equal(parseStaticReleaseManifest(oldNamed, { publicKeys: TEST_PUBLIC_KEYS }), null);

  // ZIP path traversal & Unix symlink rejected
  const traversalZip = buildZip([{ path: "agy-cmd-node-v5.0.1/../evil.txt", content: "x" }]);
  await assert.rejects(() => readReleaseArchive(traversalZip), { reason: "archive" });

  const symlinkZip = buildZip([
    { path: "agy-cmd-node-v5.0.1/link.txt", content: "/etc/passwd", extAttr: 0o120777 << 16 }
  ]);
  await assert.rejects(() => readReleaseArchive(symlinkZip), { reason: "archive" });

  // SHA-256 mismatch rejected
  assert.throws(() => verifyArchiveSha256(Buffer.from("hello"), "0".repeat(64)), { reason: "integrity" });

  // prepareReleaseFiles requires strictly 1 SessionStart handler and rejects extra events (e.g. Stop) or duplicates
  const badFilesEmpty = collectBundleFiles("5.0.1", { "hooks.json": JSON.stringify({ "agy-cmd-router": {} }) });
  assert.throws(() => prepareReleaseFiles(badFilesEmpty, "5.0.1"), { reason: "incomplete" });

  const baseHooks = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "hooks.json"), "utf8"));
  const extraStopHooks = {
    "agy-cmd-router": {
      SessionStart: baseHooks["agy-cmd-router"].SessionStart,
      Stop: [{ type: "command", command: "node x SessionStart session-start.mjs" }]
    }
  };
  assert.throws(
    () => prepareReleaseFiles(collectBundleFiles("5.0.1", { "hooks.json": JSON.stringify(extraStopHooks) }), "5.0.1"),
    { reason: "incomplete" }
  );
  const dupSessionHooks = {
    "agy-cmd-router": {
      SessionStart: [...baseHooks["agy-cmd-router"].SessionStart, ...baseHooks["agy-cmd-router"].SessionStart]
    }
  };
  assert.throws(
    () => prepareReleaseFiles(collectBundleFiles("5.0.1", { "hooks.json": JSON.stringify(dupSessionHooks) }), "5.0.1"),
    { reason: "incomplete" }
  );
  const extraGroupHooks = {
    "agy-cmd-router": baseHooks["agy-cmd-router"],
    "second-group": { SessionStart: baseHooks["agy-cmd-router"].SessionStart }
  };
  assert.throws(
    () => prepareReleaseFiles(collectBundleFiles("5.0.1", { "hooks.json": JSON.stringify(extraGroupHooks) }), "5.0.1"),
    { reason: "incomplete" }
  );
});

test("Self-update 5.0.0 -> 5.0.1: enforces unconditional Ed25519 signature, updates atomically, and rolls back on failure", async () => {
  const base = makeTmpDir("agy-cmd-v5-sim-");
  const pluginsDir = path.join(base, "config", "plugins");
  const pluginDir = path.join(pluginsDir, "agy-cmd");
  try {
    // Install simulated v5.0.0 with custom user rules/*.local.md and obsolete file
    writeFilesToDir(pluginDir, collectBundleFiles("5.0.0"));
    fs.writeFileSync(path.join(pluginDir, "rules", "my.local.md"), "# keep me\n");
    fs.writeFileSync(path.join(pluginDir, "hooks", "old-unused.mjs"), "// obsolete\n");

    const v501Files = collectBundleFiles("5.0.1");
    const v501Zip = packZipMap(v501Files, "5.0.1");
    const signedRelease = makeSignedRelease("5.0.1", v501Zip);
    const unsignedRelease = { ...signedRelease, signature: undefined, manifestVerified: false };

    const mockDownloadFetch = async () => new Response(v501Zip, { status: 200 });

    // 1. Manual update MUST reject unsigned GitHub API / unsigned manifest unconditionally
    const unsignedUpdater = createPluginUpdater({
      sidecarDirectory: path.join(pluginDir, "sidecars", "panel"),
      pluginsDirectory: pluginsDir,
      checkVersion: async () => unsignedRelease,
      downloadOptions: { fetchImpl: mockDownloadFetch },
      manifestPublicKeys: TEST_PUBLIC_KEYS
    });
    const unsignedRes = await unsignedUpdater("5.0.1");
    assert.equal(unsignedRes.ok, false);
    assert.equal(unsignedRes.reason, "unverifiedSignature");

    // 2. Simulated failure mid-replace -> automatic rollback restores v5.0.0 intact
    let moves = 0;
    const failingUpdater = createPluginUpdater({
      sidecarDirectory: path.join(pluginDir, "sidecars", "panel"),
      pluginsDirectory: pluginsDir,
      checkVersion: async () => signedRelease,
      downloadOptions: { fetchImpl: mockDownloadFetch },
      manifestPublicKeys: TEST_PUBLIC_KEYS,
      move: async (from, to) => {
        moves += 1;
        if (moves === 4) {
          const err = new Error("simulated lock");
          err.code = "EPERM";
          throw err;
        }
        return fs.promises.rename(from, to);
      }
    });
    const failRes = await failingUpdater("5.0.1");
    assert.equal(failRes.ok, false);
    assert.equal(failRes.diagnostics?.restored, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8")).version, "5.0.0");
    assert.equal(fs.existsSync(path.join(pluginDir, UPDATE_MARKER_NAME)), false);

    // 2b. Online updater refuses stateDir or configDir overlapping pluginDir BEFORE downloading or deleting configs
    const nestedStateDir = path.join(pluginDir, "nested-state");
    const nestedCfgDir = path.join(pluginDir, "nested-cfg");
    fs.mkdirSync(nestedStateDir, { recursive: true });
    fs.mkdirSync(nestedCfgDir, { recursive: true });
    fs.writeFileSync(path.join(nestedStateDir, "settings.v5.json"), '{"version":5}\n');
    fs.writeFileSync(path.join(nestedCfgDir, "config.json"), '{"plugins":{}}\n');
    let overlapDownloads = 0;
    const overlapUpdater = createPluginUpdater({
      sidecarDirectory: path.join(pluginDir, "sidecars", "panel"),
      pluginsDirectory: pluginsDir,
      checkVersion: async () => signedRelease,
      downloadOptions: {
        fetchImpl: async () => {
          overlapDownloads += 1;
          return new Response(v501Zip, { status: 200 });
        }
      },
      manifestPublicKeys: TEST_PUBLIC_KEYS
    });
    const badStateUpd = await overlapUpdater("5.0.1", { stateDir: nestedStateDir, configDir: path.join(base, "config") });
    assert.equal(badStateUpd.ok, false);
    assert.equal(badStateUpd.reason, "pathConflict");
    const badCfgUpd = await overlapUpdater("5.0.1", { stateDir: path.join(base, "state"), configDir: nestedCfgDir });
    assert.equal(badCfgUpd.ok, false);
    assert.equal(badCfgUpd.reason, "pathConflict");
    assert.equal(overlapDownloads, 0);
    assert.equal(fs.existsSync(path.join(nestedStateDir, "settings.v5.json")), true);
    assert.equal(fs.existsSync(path.join(nestedCfgDir, "config.json")), true);
    fs.rmSync(nestedStateDir, { recursive: true, force: true });
    fs.rmSync(nestedCfgDir, { recursive: true, force: true });

    // 3. Valid signed update 5.0.0 -> 5.0.1 succeeds, pins SessionStart hooks, cleans obsolete file, preserves local.md
    const okUpdater = createPluginUpdater({
      sidecarDirectory: path.join(pluginDir, "sidecars", "panel"),
      pluginsDirectory: pluginsDir,
      checkVersion: async () => signedRelease,
      downloadOptions: { fetchImpl: mockDownloadFetch },
      manifestPublicKeys: TEST_PUBLIC_KEYS
    });
    const okRes = await okUpdater("5.0.1");
    assert.equal(okRes.ok, true);
    assert.equal(okRes.status, "updated");
    assert.equal(okRes.version, "5.0.1");
    assert.equal(JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8")).version, "5.0.1");
    assert.equal(fs.existsSync(path.join(pluginDir, "hooks", "old-unused.mjs")), false);
    assert.equal(fs.readFileSync(path.join(pluginDir, "rules", "my.local.md"), "utf8"), "# keep me\n");
    const pinnedHooks = JSON.parse(fs.readFileSync(path.join(pluginDir, "hooks.json"), "utf8"));
    assert.deepEqual(Object.keys(pinnedHooks["agy-cmd-router"]), ["SessionStart"]);
    assert.match(pinnedHooks["agy-cmd-router"].SessionStart[0].command, /bootstrap\.mjs["']?\s+SessionStart\s+session-start\.mjs$/);

    // 3b. Post-commit marker cleanup EBUSY preserves status="updated", invokes onUpdated, and boot recovery cleans marker
    const v502Files = collectBundleFiles("5.0.2");
    const v502Zip = packZipMap(v502Files, "5.0.2");
    const signed502 = makeSignedRelease("5.0.2", v502Zip, { currentVersion: "5.0.1" });
    const postCommitUpdater = createPluginUpdater({
      sidecarDirectory: path.join(pluginDir, "sidecars", "panel"),
      pluginsDirectory: pluginsDir,
      checkVersion: async () => signed502,
      downloadOptions: { fetchImpl: async () => new Response(v502Zip, { status: 200 }) },
      manifestPublicKeys: TEST_PUBLIC_KEYS,
      markerOptions: {
        beforeCommitCleanup: async () => {
          const err = new Error("EBUSY marker locked");
          err.code = "EBUSY";
          throw err;
        }
      }
    });
    let restartTriggered = 0;
    const pcOut = await handlePluginUpdate(
      { version: "5.0.2" },
      {
        updater: postCommitUpdater,
        onUpdated: () => {
          restartTriggered += 1;
          return true;
        }
      }
    );
    assert.equal(pcOut.status, 200);
    assert.equal(pcOut.body.ok, true);
    assert.equal(pcOut.body.status, "updated");
    assert.equal(pcOut.body.version, "5.0.2");
    assert.match(pcOut.body.cleanupWarning || "", /EBUSY/);
    assert.equal(restartTriggered, 1);
    assert.equal(fs.existsSync(path.join(pluginDir, UPDATE_MARKER_NAME)), true);
    const bootRec = await recoverInterruptedUpdateBootstrap(pluginDir);
    assert.equal(bootRec.status, "cleaned_committed");
    assert.equal(fs.existsSync(path.join(pluginDir, UPDATE_MARKER_NAME)), false);

    // 4. resolveInstalledRoot rejects .git checkout and host-managed installedFrom
    fs.mkdirSync(path.join(pluginDir, ".git"));
    await assert.rejects(
      () => resolveInstalledRoot(path.join(pluginDir, "sidecars", "panel"), { pluginsDirectory: pluginsDir }),
      { reason: "gitCheckout" }
    );
    fs.rmSync(path.join(pluginDir, ".git"), { recursive: true, force: true });
    fs.writeFileSync(
      path.join(base, "config", "config.json"),
      JSON.stringify({ plugins: { "agy-cmd": { enabled: true, installedFrom: "marketplace" } } })
    );
    await assert.rejects(
      () => resolveInstalledRoot(path.join(pluginDir, "sidecars", "panel"), { pluginsDirectory: pluginsDir }),
      { reason: "managedByHost" }
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("Background auto-update: check=true && install=false still checks without installing; memory-only state never pollutes settings.v5.json", async () => {
  resetUpdateRuntimeFlags();
  const stateDir = makeTmpDir("agy-cmd-v5-auto-");
  try {
    const zipBuf = Buffer.from("fake-zip-bytes");
    const relNextPatch = makeSignedRelease(NEXT_PATCH_VERSION, zipBuf, { currentVersion: REPO_VERSION });
    const relNextMajor = makeSignedRelease(NEXT_MAJOR_VERSION, zipBuf, { currentVersion: REPO_VERSION });

    // Default settings: autoUpdateCheck=true, autoUpdateInstall=false
    let checkerCalls = 0;
    let updaterCalls = 0;
    const cycleCheckOnly = await runAutoUpdateCycle({
      stateDir,
      currentVersion: REPO_VERSION,
      manifestPublicKeys: TEST_PUBLIC_KEYS,
      checker: async () => {
        checkerCalls += 1;
        return relNextPatch;
      },
      updater: async () => {
        updaterCalls += 1;
        return { ok: true, status: "updated", version: NEXT_PATCH_VERSION };
      }
    });
    assert.equal(cycleCheckOnly.action, "checked");
    assert.equal(cycleCheckOnly.autoInstallSkipped, "installDisabled");
    assert.equal(checkerCalls, 1);
    assert.equal(updaterCalls, 0);

    // Panel /api/state exposes discovered release for UI banner without touching disk
    const statePayload = buildPanelStatePayload(stateDir, { pluginRoot: REPO_ROOT });
    assert.equal(statePayload.autoCheckRelease?.latestVersion, NEXT_PATCH_VERSION);
    assert.equal(fs.existsSync(getSettingsFilePath(stateDir)), false);
    assert.deepEqual(fs.readdirSync(stateDir), []);

    // Turn on autoUpdateInstall -> cross-major upgrade is skipped
    updateSettings(stateDir, { autoUpdateCheck: true, autoUpdateInstall: true });
    const settingsBefore = fs.readFileSync(getSettingsFilePath(stateDir), "utf8");

    const majorSkip = evaluateAutoInstallEligibility({
      release: relNextMajor,
      currentVersion: REPO_VERSION,
      publicKeys: TEST_PUBLIC_KEYS
    });
    assert.equal(majorSkip.eligible, false);
    assert.equal(majorSkip.skipReason, "majorUpgrade");

    // Failed auto-install opens IN-MEMORY failedVersion circuit breaker without polluting settings.v5.json
    const failCycle = await runAutoUpdateCycle({
      stateDir,
      currentVersion: REPO_VERSION,
      manifestPublicKeys: TEST_PUBLIC_KEYS,
      checker: async () => relNextPatch,
      updater: async () => ({ ok: false, status: "error", reason: "download" })
    });
    assert.equal(failCycle.action, "failed");
    assert.equal(getAutoUpdateRuntimeState().failedVersion, NEXT_PATCH_VERSION);
    assert.equal(fs.readFileSync(getSettingsFilePath(stateDir), "utf8"), settingsBefore);
    assert.deepEqual(
      fs.readdirSync(stateDir).filter((f) => !f.endsWith(".lock")),
      ["settings.v5.json"]
    );

    // Second cycle for same failed version is short-circuited in memory
    let secondUpdaterCalled = false;
    const circuitCycle = await runAutoUpdateCycle({
      stateDir,
      currentVersion: REPO_VERSION,
      manifestPublicKeys: TEST_PUBLIC_KEYS,
      checker: async () => relNextPatch,
      updater: async () => {
        secondUpdaterCalled = true;
        return { ok: true, status: "updated", version: NEXT_PATCH_VERSION };
      }
    });
    assert.equal(circuitCycle.autoInstallSkipped, "failedCircuitOpen");
    assert.equal(secondUpdaterCalled, false);

    // Fresh process (reset memory) -> double-on installs same-major patch silently and invokes onUpdated
    resetUpdateRuntimeFlags();
    let restartCount = 0;
    const okCycle = await runAutoUpdateCycle({
      stateDir,
      currentVersion: REPO_VERSION,
      manifestPublicKeys: TEST_PUBLIC_KEYS,
      checker: async () => relNextPatch,
      updater: async (ver) => ({
        ok: true,
        status: "updated",
        previousVersion: REPO_VERSION,
        version: ver,
        releaseUrl: relNextPatch.releaseUrl,
        verifiedAssetName: relNextPatch.assetName,
        verifiedSha256: relNextPatch.assetSha256
      }),
      onUpdated: () => {
        restartCount += 1;
        return true;
      }
    });
    assert.equal(okCycle.action, "updated");
    assert.equal(restartCount, 1);
    assert.equal(getAutoUpdateRuntimeState().lastAutoUpdateResult?.version, NEXT_PATCH_VERSION);
    assert.equal(fs.readFileSync(getSettingsFilePath(stateDir), "utf8"), settingsBefore);

    // Also verify manual handlePluginUpdate validates asset input strictly
    const badManual = await handlePluginUpdate({ version: "not-semver" }, { stateDir });
    assert.equal(badManual.status, 400);

    // Corrupt settings.v5.json -> /api/version and /api/update return 409 SETTINGS_CORRUPT without calling checker/updater
    fs.writeFileSync(getSettingsFilePath(stateDir), "{ broken", "utf8");
    let called = false;
    const vCorrupt = await handleVersionCheck({ mode: "manual" }, { stateDir, checker: async () => { called = true; return {}; } });
    assert.equal(vCorrupt.status, 409);
    assert.equal(vCorrupt.body.code, "SETTINGS_CORRUPT");
    const uCorrupt = await handlePluginUpdate({ version: NEXT_PATCH_VERSION }, { stateDir, updater: async () => { called = true; return {}; } });
    assert.equal(uCorrupt.status, 409);
    assert.equal(uCorrupt.body.code, "SETTINGS_CORRUPT");
    assert.equal(called, false);
  } finally {
    resetUpdateRuntimeFlags();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("v5 updates use a dedicated signed channel for both sources and reject other majors", async () => {
  for (const source of ["official", "cn"]) {
    const manifests = buildVersionCheckCandidates({ source }).filter((c) => c.kind === "manifest");
    assert.equal(new URL(manifests[0].url).hostname, source === "cn" ? "cdn.jsdelivr.net" : "raw.githubusercontent.com");
    for (const { url } of manifests) assert.match(url, /(?:@|\/)main\/updates\/v5\/latest\.json$/);
  }

  const otherMajor = makeSignedRelease(NEXT_MAJOR_VERSION, Buffer.from("other major"));
  const check = createVersionChecker({
    getCurrentVersion: () => REPO_VERSION,
    useStaticManifest: true,
    manifestPublicKeys: TEST_PUBLIC_KEYS,
    fetchImpl: async (url) => Response.json(url.endsWith("/releases/latest")
      ? { tag_name: otherMajor.releaseTag }
      : { ...otherMajor, version: otherMajor.latestVersion, tag: otherMajor.releaseTag })
  });
  assert.equal((await check("manual")).reason, "invalidRelease");
});

test("version-check: GitHub API fallback returns display-only manifestVerified=false", async () => {
  const checker = createVersionChecker({
    getCurrentVersion: () => "5.0.0",
    useStaticManifest: false,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          tag_name: "v5.0.2",
          published_at: "2026-12-30T00:00:00Z",
          assets: [
            {
              name: "agy-cmd-node-v5.0.2.zip",
              browser_download_url: `https://github.com/${REPO}/releases/download/v5.0.2/agy-cmd-node-v5.0.2.zip`,
              digest: `sha256:${"c".repeat(64)}`
            }
          ]
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
  });
  const res = await checker("manual", { fresh: true });
  assert.equal(res.status, "update");
  assert.equal(res.latestVersion, "5.0.2");
  assert.equal(res.manifestVerified, false);
});
