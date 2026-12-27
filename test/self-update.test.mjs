import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { deflateRawSync, gzipSync } from "node:zlib";

import { withFileLock, withFileLockAsync } from "../hooks/lib/fs-atomic.mjs";
import { readSettings, updateSettings } from "../hooks/lib/settings.mjs";
import {
  AUTO_UPDATE_ACK_ROUTE,
  handlePluginUpdate,
  handleVersionCheck,
  isAutoUpdateInstallEnabled,
  isPluginUpdateBusy,
  isPluginUpdateInFlight,
  resetUpdateRuntimeFlags,
  runAutoUpdateCycle
} from "../sidecars/panel/api-handler.mjs";
import {
  createCleanShutdown,
  createStandaloneRuntime,
  createStandaloneServer,
  recoverInterruptedUpdateBootstrap,
  registerSidecarRoutes,
  renderPanelHtml
} from "../sidecars/panel/server.mjs";
import {
  computeCrc32,
  downloadArchive,
  readReleaseArchive,
  readZipArchive,
  UpdateError,
  verifyArchiveSha256
} from "../sidecars/panel/update-archive.mjs";
import {
  DEFAULT_SIGNING_KEY_ID,
  MANIFEST_SIGNING_PUBLIC_KEYS,
  signReleaseManifest,
  verifyManifestSignature
} from "../sidecars/panel/manifest-signature.mjs";
import {
  compareVersions,
  createVersionChecker,
  LATEST_RELEASE_API,
  parseStaticReleaseManifest,
  parseVersion,
  readLocalVersion,
  RELEASES_URL,
  REPO,
  selectReleasePackageAsset,
  VERSION_ROUTE
} from "../sidecars/panel/version-check.mjs";
import {
  createPluginUpdater,
  evaluateAutoInstallEligibility,
  extractStaticRelativeImports,
  getUpdateMarkerStatus,
  hasActiveUpdateMarker,
  isValidVerifierRole,
  prepareReleaseFiles,
  preservePinnedNodeCommand,
  recoverInterruptedUpdate,
  renderPinnedHooksManifest,
  resolveInstalledRoot,
  shouldPreserveExecutableMode,
  UPDATE_JOURNAL_NAME,
  UPDATE_MARKER_NAME,
  UPDATE_ROUTE
} from "../sidecars/panel/version-update.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function makeTmpDir(prefix = "agy-cmd-upd-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

const TEST_SIGNING_KEY_ID = "test-self-update-key";
const TEST_SIGNING_PAIR = generateKeyPairSync("ed25519");
const TEST_SIGNING_PUB_PEM = TEST_SIGNING_PAIR.publicKey.export({ type: "spki", format: "pem" }).toString("utf8");
const TEST_SIGNING_PRIV_PEM = TEST_SIGNING_PAIR.privateKey.export({ type: "pkcs8", format: "pem" }).toString("utf8");
const TEST_MANIFEST_PUBLIC_KEYS = Object.freeze({ [TEST_SIGNING_KEY_ID]: TEST_SIGNING_PUB_PEM });

function attachTestManifestSignature(release) {
  const version = String(release.latestVersion || "").replace(/^v/i, "");
  const tag = release.releaseTag || `v${version}`;
  const assetName = release.assetName || `agy-cmd-v${version}.zip`;
  const assetUrl = release.assetUrl || `https://github.com/${REPO}/releases/download/${tag}/${assetName}`;
  const assetFormat = release.assetFormat || "zip";
  const publishedAt = typeof release.publishedAt === "string" ? release.publishedAt : "";
  const signed = signReleaseManifest(
    {
      version,
      tag,
      publishedAt,
      assetName,
      assetUrl,
      assetSha256: String(release.assetSha256 || "").toLowerCase(),
      assetFormat
    },
    TEST_SIGNING_PRIV_PEM,
    { keyId: TEST_SIGNING_KEY_ID }
  );
  return {
    ...release,
    publishedAt,
    assetName,
    assetUrl,
    assetFormat,
    signatureKeyId: TEST_SIGNING_KEY_ID,
    signature: signed.signature,
    manifestVerified: true
  };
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
    const versionMadeBy = entry.versionMadeBy ?? 0x0314; // Unix
    const extAttr = entry.extAttr ?? (entry.path.endsWith("/") ? 0o040755 << 16 : 0o100644 << 16);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc >>> 0, 14);
    local.writeUInt32LE(compData.length, 18);
    local.writeUInt32LE(rawData.length, 22);
    local.writeUInt16LE(localNameBytes.length, 26);
    local.writeUInt16LE(0, 28);

    localParts.push(local, localNameBytes, compData);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(versionMadeBy, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(crc >>> 0, 16);
    cd.writeUInt32LE(compData.length, 20);
    cd.writeUInt32LE(rawData.length, 24);
    cd.writeUInt16LE(nameBytes.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(extAttr >>> 0, 38);
    cd.writeUInt32LE(offset, 42);

    cdParts.push(cd, nameBytes);
    offset += local.length + localNameBytes.length + compData.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

const SAMPLE_LEGACY_VERIFIER_ROLE = [
  "---",
  "name: cmd-verifier",
  "description: DEPRECATED - do not invoke (4x custom-agent quota since agy 1.5.17, issue 1890). Use built-in research instead.",
  'tools: ["read_file"]',
  "model: inherit",
  "inheritCustomizations: true",
  "inheritMcp: false",
  "mainAgent: false",
  "subagent: true",
  "---",
  "",
  "Deprecated placeholder.",
  ""
].join("\n");

function collectRepoBundleFiles(versionOverride = null, extraOverrides = {}) {
  const rootFiles = ["plugin.json", "hooks.json", "package.json", "README.md", "README.zh-CN.md", "install.ps1", "install.sh"];
  const dirs = ["assets", "rules", "hooks", "sidecars", "skills", "test"];
  const files = new Map();

  for (const rel of rootFiles) {
    const abs = path.join(REPO_ROOT, rel);
    if (fs.existsSync(abs)) files.set(rel, fs.readFileSync(abs));
  }

  function walk(dirRel) {
    const absDir = path.join(REPO_ROOT, dirRel);
    if (!fs.existsSync(absDir)) return;
    for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (ent.name === "__pycache__" || ent.name.endsWith(".pyc") || ent.name.endsWith(".pyo")) continue;
      const rel = `${dirRel}/${ent.name}`;
      if (ent.isDirectory()) walk(rel);
      else files.set(rel, fs.readFileSync(path.join(REPO_ROOT, rel)));
    }
  }
  for (const d of dirs) walk(d);

  if (versionOverride) {
    const pluginJson = JSON.parse(files.get("plugin.json").toString("utf8"));
    pluginJson.version = versionOverride;
    files.set("plugin.json", Buffer.from(JSON.stringify(pluginJson, null, 2) + "\n", "utf8"));

    const pkgJson = JSON.parse(files.get("package.json").toString("utf8"));
    pkgJson.version = versionOverride;
    files.set("package.json", Buffer.from(JSON.stringify(pkgJson, null, 2) + "\n", "utf8"));
  }

  for (const [rel, val] of Object.entries(extraOverrides)) {
    if (val === null) files.delete(rel);
    else files.set(rel, Buffer.isBuffer(val) ? val : Buffer.from(String(val), "utf8"));
  }
  return files;
}

function writeBundleToDir(targetRoot, filesMap) {
  for (const [rel, bytes] of filesMap) {
    const abs = path.join(targetRoot, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, bytes);
  }
}

function packBundleAsZip(filesMap, topDir = "agy-cmd-v2.5.0") {
  const entries = [{ path: `${topDir}/`, content: "", method: 0 }];
  for (const [rel, bytes] of filesMap) {
    entries.push({ path: `${topDir}/${rel}`, content: bytes });
  }
  return buildZip(entries);
}

function httpRawRequest(port, urlPath, { method = "POST", headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const reqHeaders = { Host: `127.0.0.1:${port}`, ...headers };
    if (body !== null && body !== undefined && reqHeaders["Content-Length"] === undefined) {
      reqHeaders["Content-Length"] = Buffer.byteLength(body, "utf8");
    }
    const req = http.request(
      { hostname: "127.0.0.1", port, path: urlPath, method, headers: reqHeaders },
      (res) => {
        let raw = "";
        res.on("data", (d) => {
          raw += d.toString("utf8");
        });
        res.on("end", () => {
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, raw, json });
        });
      }
    );
    req.on("error", reject);
    if (body !== null && body !== undefined) req.write(body);
    req.end();
  });
}

test("version-check: SemVer parsing, comparison, ZIP-only asset selection, rate-limit backoff & no-error-cache", async () => {
  assert.equal(parseVersion("v2.4.1")?.version, "2.4.1");
  assert.equal(parseVersion("2.5.0-beta.1")?.version, "2.5.0-beta.1");
  assert.equal(parseVersion("2.5.0-01"), null);
  assert.equal(parseVersion("not-semver"), null);

  assert.equal(compareVersions("2.4.1", "2.4.0"), 1);
  assert.equal(compareVersions("2.4.1", "2.4.1"), 0);
  assert.equal(compareVersions("2.4.1", "2.10.0"), -1);
  assert.equal(compareVersions("2.5.0-rc.1", "2.5.0"), -1);
  assert.equal(compareVersions("bad", "2.4.1"), null);

  // Local version reads plugin.json cleanly
  assert.equal(readLocalVersion(REPO_ROOT), JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "plugin.json"), "utf8")).version);

  const validHash = "b".repeat(64);
  const zipAsset = selectReleasePackageAsset(
    [
      {
        name: "SHA256SUMS.txt",
        browser_download_url: `https://github.com/${REPO}/releases/download/v2.5.0/SHA256SUMS.txt`,
        digest: `sha256:${validHash}`
      },
      {
        name: "agy-cmd-v2.5.0.zip",
        browser_download_url: `https://github.com/${REPO}/releases/download/v2.5.0/agy-cmd-v2.5.0.zip`,
        digest: `sha256:${validHash}`
      }
    ],
    "2.5.0"
  );
  assert.deepEqual(zipAsset, {
    assetName: "agy-cmd-v2.5.0.zip",
    assetUrl: `https://github.com/${REPO}/releases/download/v2.5.0/agy-cmd-v2.5.0.zip`,
    assetSha256: validHash,
    assetFormat: "zip"
  });

  // Rejects bad host prefix, malformed digest, or retired .tgz assets
  assert.equal(
    selectReleasePackageAsset(
      [
        {
          name: "agy-cmd-v2.5.0.zip",
          browser_download_url: "https://evil.example/agy-cmd-v2.5.0.zip",
          digest: `sha256:${validHash}`
        },
        {
          name: "agy-cmd-v2.5.0.tgz",
          browser_download_url: `https://github.com/${REPO}/releases/download/v2.5.0/agy-cmd-v2.5.0.tgz`,
          digest: `sha256:${validHash}`
        },
        {
          name: "agy-cmd-2.5.0.zip",
          browser_download_url: `https://github.com/${REPO}/releases/download/v2.5.0/agy-cmd-2.5.0.zip`,
          digest: "sha256:short"
        }
      ],
      "2.5.0"
    ),
    null
  );

  // Error must NOT poison 5s manual dedupe cache; fresh:true forces refresh
  let t = 10_000;
  let calls = 0;
  const checker = createVersionChecker({
    getCurrentVersion: () => "2.4.1",
    now: () => t,
    fetchImpl: async (url, opts) => {
      assert.equal(url, LATEST_RELEASE_API);
      assert.equal(opts.redirect, "error");
      calls += 1;
      if (calls === 1) throw new Error("ECONNRESET");
      return {
        ok: true,
        status: 200,
        headers: new Map(),
        json: async () => ({
          tag_name: "v2.5.0",
          draft: false,
          prerelease: false,
          published_at: "2026-11-26T00:00:00Z",
          assets: [
            {
              name: "agy-cmd-v2.5.0.zip",
              browser_download_url: `https://github.com/${REPO}/releases/download/v2.5.0/agy-cmd-v2.5.0.zip`,
              digest: `sha256:${validHash}`
            }
          ]
        })
      };
    }
  });

  const errRes = await checker("manual");
  assert.equal(errRes.status, "error");
  assert.equal(errRes.reason, "network");

  // Retry 1s later immediately re-fetches instead of serving stale cached error
  t += 1000;
  const okRes = await checker("manual");
  assert.equal(okRes.status, "update");
  assert.equal(okRes.latestVersion, "2.5.0");
  assert.equal(okRes.assetName, "agy-cmd-v2.5.0.zip");
  assert.equal(calls, 2);

  // Within 5s, normal manual reuses cached success; fresh:true forces a new fetch
  t += 1000;
  assert.equal((await checker("manual")).latestVersion, "2.5.0");
  assert.equal(calls, 2);
  assert.equal((await checker("manual", { fresh: true })).latestVersion, "2.5.0");
  assert.equal(calls, 3);

  // Auto mode swallows errors quietly and returns idle; rate-limit 429 caches retryAt
  let rlCalls = 0;
  let rlNow = 50_000;
  const rlChecker = createVersionChecker({
    getCurrentVersion: () => "2.4.1",
    now: () => rlNow,
    fetchImpl: async () => {
      rlCalls += 1;
      return {
        ok: false,
        status: 429,
        headers: new Map([["retry-after", "120"]]),
        json: async () => ({ message: "API rate limit exceeded" })
      };
    }
  });
  const autoRl = await rlChecker("auto");
  assert.deepEqual(autoRl, { ok: true, status: "idle", currentVersion: "2.4.1" });
  const manualRl = await rlChecker("manual");
  assert.equal(manualRl.status, "error");
  assert.equal(manualRl.reason, "rateLimit");
  assert.equal(manualRl.retryAt, 50_000 + 120_000);
  assert.equal(rlCalls, 1, "Rate-limit deadline prevents hammering GitHub API");
});

test("update-archive: download allowlist + SHA-256 + pure-JS ZIP-only parsing & attack rejections", async () => {
  const payload = Buffer.from("hello-agy-cmd");
  const digest = sha256Hex(payload);
  verifyArchiveSha256(payload, digest);
  assert.throws(() => verifyArchiveSha256(payload, "0".repeat(64)), (e) => e instanceof UpdateError && e.reason === "integrity");

  // Multi-hop allowlisted redirect succeeds with SHA-256 check
  const visited = [];
  const dlBuf = await downloadArchive(`https://github.com/${REPO}/releases/download/v2.5.0/agy-cmd-v2.5.0.zip`, {
    expectedSha256: digest,
    fetchImpl: async (url) => {
      visited.push(url);
      if (visited.length === 1) {
        return {
          ok: false,
          status: 302,
          headers: new Map([["location", "https://release-assets.githubusercontent.com/pkg.zip"]])
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Map([["content-length", String(payload.length)]]),
        arrayBuffer: async () => payload
      };
    }
  });
  assert.deepEqual(dlBuf, payload);
  assert.equal(visited.length, 2);

  // Disallowed redirect host rejected
  await assert.rejects(
    downloadArchive(`https://github.com/${REPO}/releases/download/v2.5.0/agy-cmd-v2.5.0.zip`, {
      fetchImpl: async () => ({
        ok: false,
        status: 302,
        headers: new Map([["location", "https://evil.example/payload.zip"]])
      })
    }),
    (e) => e instanceof UpdateError && e.reason === "redirect"
  );

  // Oversized archive rejected
  await assert.rejects(
    downloadArchive("https://codeload.github.com/a/b/tar.gz/v2.5.0", {
      maxBytes: 4,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Map([["content-length", "10"]]),
        arrayBuffer: async () => Buffer.alloc(10)
      })
    }),
    (e) => e instanceof UpdateError && e.reason === "size"
  );

  // ZIP Stored + Deflate extraction
  const goodZip = buildZip([
    { path: "agy-cmd-v2.5.0/", content: "", method: 0 },
    { path: "agy-cmd-v2.5.0/plugin.json", content: '{"name":"agy-cmd"}', method: 0 },
    { path: "agy-cmd-v2.5.0/hooks/stop.mjs", content: "export const ok = true;\n".repeat(20), method: 8 }
  ]);
  const zipMap = await readReleaseArchive(goodZip);
  assert.equal(zipMap.get("plugin.json").toString("utf8"), '{"name":"agy-cmd"}');
  assert.match(zipMap.get("hooks/stop.mjs").toString("utf8"), /export const ok = true;/);

  // ZIP security rejections: bad CRC, encrypted flag, symlink, path traversal, Windows reserved, local-vs-CD mismatch, size bomb
  await assert.rejects(
    readZipArchive(buildZip([{ path: "root/a.txt", content: "abc", crcOverride: 0xdeadbeef }])),
    (e) => e instanceof UpdateError && e.reason === "archive"
  );
  await assert.rejects(
    readZipArchive(buildZip([{ path: "root/a.txt", content: "abc", flags: 0x0001 }])),
    (e) => e instanceof UpdateError && e.reason === "archive"
  );
  await assert.rejects(
    readZipArchive(buildZip([{ path: "root/link", content: "/etc/passwd", extAttr: 0o120777 << 16 }])),
    (e) => e instanceof UpdateError && e.reason === "archive"
  );
  await assert.rejects(
    readZipArchive(buildZip([{ path: "root/../evil.txt", content: "x" }])),
    (e) => e instanceof UpdateError && e.reason === "archive"
  );
  await assert.rejects(
    readZipArchive(buildZip([{ path: "root/CON.txt", content: "x" }])),
    (e) => e instanceof UpdateError && e.reason === "archive"
  );
  await assert.rejects(
    readZipArchive(buildZip([{ path: "root/a.txt", localPath: "root/b.txt", content: "x" }])),
    (e) => e instanceof UpdateError && e.reason === "archive"
  );
  await assert.rejects(
    readZipArchive(buildZip([{ path: "root/big.txt", content: "x".repeat(2048), method: 8 }]), 512),
    (e) => e instanceof UpdateError && e.reason === "size"
  );

  // Retired gzip / .tar.gz magic bytes and arbitrary non-ZIP payloads are rejected cleanly
  const gzipPayload = gzipSync(Buffer.from("not-a-zip-tar-stream"));
  await assert.rejects(
    readReleaseArchive(gzipPayload),
    (e) => e instanceof UpdateError && e.reason === "archive"
  );
  await assert.rejects(
    readReleaseArchive(Buffer.from("plain-text-not-zip")),
    (e) => e instanceof UpdateError && e.reason === "archive"
  );
});

test("version-update: atomic ZIP-only self-update, case-insensitive FS, rollback/recovery, stale locks, EPERM & verifier guard", async () => {
  const tmpBase = makeTmpDir("agy-cmd-install-");
  try {
    // 1. Static relative import extraction supports single-line and multi-line named imports
    const extracted = extractStaticRelativeImports(
      `import fs from "node:fs";\nimport {\n  foo,\n  bar\n} from "./api-handler.mjs";\nimport "./side-effect.mjs";\nexport { baz } from "../lib/helper.mjs";\n`
    );
    assert.deepEqual(extracted.sort(), ["../lib/helper.mjs", "./api-handler.mjs", "./side-effect.mjs"]);

    // 2. Deprecated agents/cmd-verifier.md is removed from repo; optional verifier security guard remains active
    assert.equal(fs.existsSync(path.join(REPO_ROOT, "agents")), false, "deprecated agents/ directory must be removed from repo");
    const realVerifier = SAMPLE_LEGACY_VERIFIER_ROLE;
    assert.equal(isValidVerifierRole(realVerifier), true);
    assert.equal(isValidVerifierRole(realVerifier.replace('["read_file"]', '["read_file", "run_command"]')), false);
    assert.equal(isValidVerifierRole(realVerifier.replace("inheritMcp: false", "inheritMcp: true")), false);

    // 3. Full ZIP self-update (2.4.0 -> 2.5.0): preserves Windows node.exe, rules/*.local.md, .gitignore, removes obsolete files
    const pluginsDir = path.join(tmpBase, "cfg", "plugins");
    const installedRoot = path.join(pluginsDir, "agy-cmd");
    const initialFiles = collectRepoBundleFiles("2.4.0", {
      "sidecars/panel/sidecar.json": JSON.stringify(
        {
          command: "C:\\Program Files\\nodejs\\node.exe",
          args: ["server.mjs"],
          restart_policy: "always"
        },
        null,
        2
      ),
      "obsolete-old-file.txt": "remove-me",
      "rules/user-note.local.md": "keep-local-rule",
      ".gitignore": "node_modules/\n",
      "skills/agy-cmd/CaseFile.md": "old-case"
    });
    writeBundleToDir(installedRoot, initialFiles);

    const nextFiles = collectRepoBundleFiles("2.5.0", {
      "skills/agy-cmd/casefile.md": "new-case-v250"
    });
    const nextZip = packBundleAsZip(nextFiles, "agy-cmd-v2.5.0");
    const nextSha = sha256Hex(nextZip);
    const assetUrl = `https://github.com/${REPO}/releases/download/v2.5.0/agy-cmd-v2.5.0.zip`;

    // Plant a dead-PID staging lock to verify automatic reclamation when live files were untouched
    fs.writeFileSync(
      path.join(installedRoot, UPDATE_MARKER_NAME),
      JSON.stringify({ schemaVersion: 2, pid: 99999999, startedAt: Date.now() - 5000, phase: "staging" }) + "\n"
    );
    assert.equal(
      hasActiveUpdateMarker(path.join(installedRoot, UPDATE_MARKER_NAME), { isPidAlive: () => false }),
      false
    );

    const updater = createPluginUpdater({
      sidecarDirectory: path.join(installedRoot, "sidecars", "panel"),
      pluginsDirectory: pluginsDir,
      caseInsensitiveFs: true,
      markerOptions: { isPidAlive: (pid) => pid === process.pid },
      checkVersion: async () => ({
        ok: true,
        status: "update",
        currentVersion: "2.4.0",
        latestVersion: "2.5.0",
        releaseTag: "v2.5.0",
        releaseUrl: `https://github.com/${REPO}/releases/tag/v2.5.0`,
        assetName: "agy-cmd-v2.5.0.zip",
        assetUrl,
        assetSha256: nextSha,
        assetFormat: "zip"
      }),
      downloadOptions: {
        fetchImpl: async (url) => {
          assert.equal(url, assetUrl);
          return { ok: true, status: 200, headers: new Map(), arrayBuffer: async () => nextZip };
        }
      }
    });

    const updRes = await updater("2.5.0");
    assert.equal(updRes.ok, true);
    assert.equal(updRes.status, "updated");
    assert.equal(updRes.previousVersion, "2.4.0");
    assert.equal(updRes.version, "2.5.0");
    assert.equal(updRes.verifiedSha256, nextSha);
    assert.equal(readLocalVersion(installedRoot), "2.5.0");
    assert.equal(fs.existsSync(path.join(installedRoot, "obsolete-old-file.txt")), false);
    assert.equal(fs.readFileSync(path.join(installedRoot, "rules/user-note.local.md"), "utf8"), "keep-local-rule");
    assert.equal(fs.existsSync(path.join(installedRoot, ".gitignore")), true);
    assert.equal(fs.existsSync(path.join(installedRoot, UPDATE_MARKER_NAME)), false);
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(installedRoot, "sidecars/panel/sidecar.json"), "utf8")).command,
      "C:\\Program Files\\nodejs\\node.exe",
      "Preserves explicit Windows node.exe sidecar launcher"
    );
    // On case-insensitive FS, case-only renamed file must survive obsolete cleanup
    assert.equal(
      fs.readFileSync(path.join(installedRoot, "skills/agy-cmd/casefile.md"), "utf8"),
      "new-case-v250"
    );

    // 4. Retired .tgz asset is rejected as noVerifiedAsset; subsequent signed .zip updates cleanly to 2.6.0.
    const fakeTgz = gzipSync(Buffer.from("legacy-tgz-payload"));
    const tarUrl = `https://github.com/${REPO}/releases/download/v2.6.0/agy-cmd-v2.6.0.tgz`;
    const tgzRejectedUpdater = createPluginUpdater({
      sidecarDirectory: path.join(installedRoot, "sidecars", "panel"),
      pluginsDirectory: pluginsDir,
      checkVersion: async () => ({
        ok: true,
        status: "update",
        currentVersion: "2.5.0",
        latestVersion: "2.6.0",
        releaseTag: "v2.6.0",
        releaseUrl: `https://github.com/${REPO}/releases/tag/v2.6.0`,
        assetName: "agy-cmd-v2.6.0.tgz",
        assetUrl: tarUrl,
        assetSha256: sha256Hex(fakeTgz)
      }),
      downloadOptions: {
        fetchImpl: async () => {
          throw new Error("should not download retired .tgz asset");
        }
      }
    });
    const tgzRes = await tgzRejectedUpdater("2.6.0");
    assert.equal(tgzRes.ok, false);
    assert.equal(tgzRes.reason, "noVerifiedAsset");
    assert.equal(readLocalVersion(installedRoot), "2.5.0");

    const v260Zip = packBundleAsZip(collectRepoBundleFiles("2.6.0"), "agy-cmd-v2.6.0");
    const zip260Url = `https://github.com/${REPO}/releases/download/v2.6.0/agy-cmd-v2.6.0.zip`;
    const zip260Updater = createPluginUpdater({
      sidecarDirectory: path.join(installedRoot, "sidecars", "panel"),
      pluginsDirectory: pluginsDir,
      checkVersion: async () => ({
        ok: true,
        status: "update",
        currentVersion: "2.5.0",
        latestVersion: "2.6.0",
        releaseTag: "v2.6.0",
        releaseUrl: `https://github.com/${REPO}/releases/tag/v2.6.0`,
        assetName: "agy-cmd-v2.6.0.zip",
        assetUrl: zip260Url,
        assetSha256: sha256Hex(v260Zip)
      }),
      downloadOptions: {
        fetchImpl: async (url) => {
          assert.equal(url, zip260Url);
          return { ok: true, status: 200, headers: new Map(), arrayBuffer: async () => v260Zip };
        }
      }
    });
    const zip260Res = await zip260Updater("2.6.0");
    assert.equal(zip260Res.ok, true);
    assert.equal(zip260Res.status, "updated");
    assert.equal(zip260Res.verifiedSha256, sha256Hex(v260Zip));
    assert.equal(readLocalVersion(installedRoot), "2.6.0");

    // 5. Tampered agents/cmd-verifier.md & broken relative import rejected before touching disk
    const badVerifierZip = packBundleAsZip(
      collectRepoBundleFiles("2.7.0", {
        "agents/cmd-verifier.md": realVerifier.replace('["read_file"]', '["read_file", "run_command"]')
      })
    );
    const badVerifierUpdater = createPluginUpdater({
      sidecarDirectory: path.join(installedRoot, "sidecars", "panel"),
      pluginsDirectory: pluginsDir,
      checkVersion: async () => ({
        ok: true,
        status: "update",
        currentVersion: "2.6.0",
        latestVersion: "2.7.0",
        releaseTag: "v2.7.0",
        releaseUrl: `https://github.com/${REPO}/releases/tag/v2.7.0`,
        assetUrl: `https://github.com/${REPO}/releases/download/v2.7.0/agy-cmd-v2.7.0.zip`,
        assetSha256: sha256Hex(badVerifierZip)
      }),
      downloadOptions: {
        fetchImpl: async () => ({ ok: true, status: 200, headers: new Map(), arrayBuffer: async () => badVerifierZip })
      }
    });
    const badVerRes = await badVerifierUpdater("2.7.0");
    assert.equal(badVerRes.ok, false);
    assert.equal(badVerRes.reason, "incomplete");
    assert.equal(readLocalVersion(installedRoot), "2.6.0");

    const brokenImportZip = packBundleAsZip(
      collectRepoBundleFiles("2.7.0", {
        "sidecars/panel/server.mjs": 'import {\n  nope\n} from "./does-not-exist.mjs";\n'
      })
    );
    const brokenImportUpdater = createPluginUpdater({
      sidecarDirectory: path.join(installedRoot, "sidecars", "panel"),
      pluginsDirectory: pluginsDir,
      checkVersion: async () => ({
        ok: true,
        status: "update",
        currentVersion: "2.6.0",
        latestVersion: "2.7.0",
        releaseTag: "v2.7.0",
        releaseUrl: `https://github.com/${REPO}/releases/tag/v2.7.0`,
        assetUrl: `https://github.com/${REPO}/releases/download/v2.7.0/agy-cmd-v2.7.0.zip`,
        assetSha256: sha256Hex(brokenImportZip)
      }),
      downloadOptions: {
        fetchImpl: async () => ({ ok: true, status: 200, headers: new Map(), arrayBuffer: async () => brokenImportZip })
      }
    });
    assert.equal((await brokenImportUpdater("2.7.0")).reason, "incomplete");

    // 6. Windows EPERM mid-replace triggers full rollback and maps to reason="locked" + restored=true
    const v270Zip = packBundleAsZip(collectRepoBundleFiles("2.7.0"));
    let moveCalls = 0;
    const epermUpdater = createPluginUpdater({
      sidecarDirectory: path.join(installedRoot, "sidecars", "panel"),
      pluginsDirectory: pluginsDir,
      checkVersion: async () => ({
        ok: true,
        status: "update",
        currentVersion: "2.6.0",
        latestVersion: "2.7.0",
        releaseTag: "v2.7.0",
        releaseUrl: `https://github.com/${REPO}/releases/tag/v2.7.0`,
        assetUrl: `https://github.com/${REPO}/releases/download/v2.7.0/agy-cmd-v2.7.0.zip`,
        assetSha256: sha256Hex(v270Zip)
      }),
      downloadOptions: {
        fetchImpl: async () => ({ ok: true, status: 200, headers: new Map(), arrayBuffer: async () => v270Zip })
      },
      move: async (from, to) => {
        moveCalls += 1;
        if (moveCalls === 4) {
          const err = new Error("EPERM: operation not permitted");
          err.code = "EPERM";
          throw err;
        }
        return fs.promises.rename(from, to);
      }
    });
    const epermRes = await epermUpdater("2.7.0");
    assert.equal(epermRes.ok, false);
    assert.equal(epermRes.reason, "locked");
    assert.equal(epermRes.diagnostics.restored, true);
    assert.equal(readLocalVersion(installedRoot), "2.6.0");
    assert.equal(fs.existsSync(path.join(installedRoot, UPDATE_MARKER_NAME)), false);

    // 7. Git checkout protection (self-contained fixture so tests also pass from unpacked release ZIPs)
    const fakeGitCheckout = path.join(tmpBase, "fake-git-checkout");
    writeBundleToDir(fakeGitCheckout, collectRepoBundleFiles("2.6.0"));
    fs.mkdirSync(path.join(fakeGitCheckout, ".git"), { recursive: true });
    await assert.rejects(
      resolveInstalledRoot(path.join(fakeGitCheckout, "sidecars", "panel"), { allowCustomRoot: true }),
      (e) => e instanceof UpdateError && e.reason === "gitCheckout"
    );

    // 8. Recovery marker blocks new updates and suppresses reload
    const markerPath = path.join(installedRoot, UPDATE_MARKER_NAME);
    fs.writeFileSync(markerPath, JSON.stringify({ pid: 99999999, startedAt: 1, phase: "recovery" }) + "\n");
    assert.equal(hasActiveUpdateMarker(markerPath, { isPidAlive: () => false }), true);
    assert.equal((await zip260Updater("2.7.0")).reason, "recovery");
    fs.unlinkSync(markerPath);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("manual and automatic updates pin the selected official asset across the fresh release check", async (t) => {
  const tmp = makeTmpDir("agy-cmd-pin-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  resetUpdateRuntimeFlags();
  const version = "2.5.0";
  const zip = packBundleAsZip(collectRepoBundleFiles(version));
  const asset = {
    assetName: "agy-cmd-v2.5.0.zip",
    assetUrl: `https://github.com/${REPO}/releases/download/v2.5.0/agy-cmd-v2.5.0.zip`,
    assetSha256: sha256Hex(zip)
  };
  const release = attachTestManifestSignature({
    status: "update",
    currentVersion: "2.4.0",
    latestVersion: version,
    releaseTag: "v2.5.0",
    ...asset
  });
  const missingAsset = { assetName: undefined, assetUrl: undefined, assetSha256: undefined };
  const cases = [
    [missingAsset, "noVerifiedAsset"],
    [{ assetSha256: undefined }, "noVerifiedAsset"],
    [attachTestManifestSignature({ ...release, assetSha256: "0".repeat(64) }), "releaseChanged"],
    [
      attachTestManifestSignature({
        ...release,
        assetName: "agy-cmd-2.5.0.zip",
        assetUrl: asset.assetUrl.replace(/v2\.5\.0\.zip$/, "2.5.0.zip")
      }),
      "releaseChanged"
    ],
    [{ assetName: "agy-cmd-2.5.0.zip" }, (mode) => (mode === "auto" ? "unverifiedSignature" : "releaseChanged")],
    [{ assetUrl: asset.assetUrl.replace(/v2\.5\.0\.zip$/, "2.5.0.zip") }, (mode) => (mode === "auto" ? "unverifiedSignature" : "releaseChanged")]
  ];

  function snapshotFiles(root, dir = root) {
    const snapshot = {};
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) Object.assign(snapshot, snapshotFiles(root, file));
      else snapshot[path.relative(root, file)] = sha256Hex(fs.readFileSync(file));
    }
    return snapshot;
  }

  for (const mode of ["manual", "auto"]) {
    const root = path.join(tmp, mode, "plugins", "agy-cmd");
    writeBundleToDir(root, collectRepoBundleFiles(release.currentVersion, {
      [UPDATE_MARKER_NAME]: JSON.stringify({ schemaVersion: 2, pid: 99999999, phase: "staging" })
    }));
    const initial = snapshotFiles(root);
    let fresh;
    let downloads = 0;
    const updater = createPluginUpdater({
      sidecarDirectory: path.join(root, "sidecars", "panel"),
      markerOptions: { isPidAlive: () => false },
      manifestPublicKeys: TEST_MANIFEST_PUBLIC_KEYS,
      checkVersion: async (requestMode, options) => {
        assert.equal(requestMode, "manual");
        assert.deepEqual(options, { fresh: true });
        return fresh;
      },
      downloadOptions: {
        fetchImpl: async (url) => {
          downloads++;
          assert.equal(url, asset.assetUrl);
          return { ok: true, status: 200, headers: new Map(), arrayBuffer: async () => zip };
        }
      }
    });
    const install = async () => {
      if (mode === "manual") return (await handlePluginUpdate({ version, ...asset }, { updater })).body;
      return (await runAutoUpdateCycle({
        checker: async () => release,
        updater,
        manifestPublicKeys: TEST_MANIFEST_PUBLIC_KEYS,
        env: { AGY_CMD_AUTO_UPDATE_CHECK: "1", AGY_CMD_AUTO_UPDATE_INSTALL: "1" }
      })).result;
    };
    for (const [changes, reason] of cases) {
      fresh = { ...release, ...changes };
      const result = await install();
      const expectedReason = typeof reason === "function" ? reason(mode) : reason;
      assert.equal(result.reason, expectedReason, mode);
      assert.equal(downloads, 0);
      assert.deepEqual(snapshotFiles(root), initial);
    }
    // Existing version-only API callers must also refuse releases without a digest.
    fresh = { ...release, ...missingAsset };
    assert.equal((await handlePluginUpdate({ version }, { updater })).body.reason, "noVerifiedAsset");
    assert.equal(downloads, 0);
    assert.deepEqual(snapshotFiles(root), initial);

    fresh = { ...release, assetSha256: asset.assetSha256.toUpperCase() };
    const result = await install();
    assert.equal(result.status, "updated", mode);
    assert.equal(result.verifiedSha256, asset.assetSha256);
    assert.equal(downloads, 1);
    assert.equal(readLocalVersion(root), version);
  }
});

test("server & api-handler: POST+CSRF security on /api/version and /api/update, autoUpdateCheck gating & busy flags", async () => {
  const stateDir = makeTmpDir("agy-cmd-api-");
  const csrf = "self-update-csrf-token-abcdef0123456789";
  resetUpdateRuntimeFlags();

  let checkerCalls = [];
  const fakeChecker = async (mode, opts) => {
    checkerCalls.push({ mode, opts });
    return {
      ok: true,
      status: "update",
      currentVersion: "2.4.1",
      latestVersion: "2.5.0",
      releaseTag: "v2.5.0",
      releaseUrl: `https://github.com/${REPO}/releases/tag/v2.5.0`
    };
  };

  let busyDuringUpdate = false;
  let onUpdatedCalled = false;
  const fakeUpdater = async (ver) => {
    busyDuringUpdate = isPluginUpdateBusy();
    return {
      ok: true,
      status: "updated",
      previousVersion: "2.4.1",
      version: ver,
      releaseTag: `v${ver}`,
      releaseUrl: `https://github.com/${REPO}/releases/tag/v${ver}`
    };
  };

  const server = createStandaloneServer({
    stateDir,
    csrfToken: csrf,
    versionChecker: fakeChecker,
    pluginUpdater: fakeUpdater,
    onUpdated: () => {
      onUpdatedCalled = true;
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  try {
    // Method / CSRF / Origin / Content-Type enforcement
    for (const route of [VERSION_ROUTE, UPDATE_ROUTE]) {
      const getRes = await httpRawRequest(port, route, { method: "GET", headers: { "X-Agy-Cmd-Csrf": csrf } });
      assert.equal(getRes.status, 405);
      assert.equal(getRes.headers.allow, "POST");

      const noCsrf = await httpRawRequest(port, route, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}"
      });
      assert.equal(noCsrf.status, 401);

      const crossSite = await httpRawRequest(port, route, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Agy-Cmd-Csrf": csrf,
          "Sec-Fetch-Site": "cross-site"
        },
        body: "{}"
      });
      assert.equal(crossSite.status, 403);

      const badCt = await httpRawRequest(port, route, {
        method: "POST",
        headers: { "Content-Type": "text/plain", "X-Agy-Cmd-Csrf": csrf },
        body: "{}"
      });
      assert.equal(badCt.status, 415);
    }

    // Strict input validation -> 400
    for (const bad of [{ mode: "weird" }, { fresh: "yes" }, { mode: "manual", extra: 1 }]) {
      const r = await httpRawRequest(port, VERSION_ROUTE, {
        headers: { "Content-Type": "application/json", "X-Agy-Cmd-Csrf": csrf },
        body: JSON.stringify(bad)
      });
      assert.equal(r.status, 400);
    }
    const validAsset = {
      version: "2.5.0",
      assetUrl: `https://github.com/${REPO}/releases/download/v2.5.0/agy-cmd-v2.5.0.zip`,
      assetSha256: "e".repeat(64)
    };
    for (const bad of [
      {}, { version: "not-semver" }, { version: "2.5.0", extra: 1 },
      { version: "2.5.0", assetName: "agy-cmd-v2.5.0.zip" },
      { version: "2.5.0", assetSha256: validAsset.assetSha256 },
      { ...validAsset, assetSha256: "f" }, { ...validAsset, assetSha256: null },
      { ...validAsset, assetUrl: "https://example.invalid/agy-cmd.zip" },
      { ...validAsset, assetName: "../other.zip" },
      { ...validAsset, assetName: "agy-cmd-2.5.0.zip" }
    ]) {
      const r = await httpRawRequest(port, UPDATE_ROUTE, {
        headers: { "Content-Type": "application/json", "X-Agy-Cmd-Csrf": csrf },
        body: JSON.stringify(bad)
      });
      assert.equal(r.status, 400);
    }

    // autoUpdateCheck: false in settings.json blocks mode:"auto" but allows mode:"manual"
    updateSettings(stateDir, { autoUpdateCheck: false });
    const blockedAuto = await httpRawRequest(port, VERSION_ROUTE, {
      headers: { "Content-Type": "application/json", "X-Agy-Cmd-Csrf": csrf },
      body: JSON.stringify({ mode: "auto" })
    });
    assert.equal(blockedAuto.status, 200);
    assert.equal(blockedAuto.json.status, "idle");
    assert.equal(blockedAuto.json.disabled, true);
    assert.equal(checkerCalls.length, 0);

    const manualAllowed = await httpRawRequest(port, VERSION_ROUTE, {
      headers: { "Content-Type": "application/json", "X-Agy-Cmd-Csrf": csrf },
      body: JSON.stringify({ mode: "manual", fresh: true })
    });
    assert.equal(manualAllowed.status, 200);
    assert.equal(manualAllowed.json.status, "update");
    assert.deepEqual(checkerCalls, [{ mode: "manual", opts: { fresh: true } }]);

    // Env var AGY_CMD_DISABLE_AUTO_UPDATE_CHECK=1 overrides settings autoUpdateCheck:true
    updateSettings(stateDir, { autoUpdateCheck: true });
    const envBlocked = await handleVersionCheck(
      { mode: "auto" },
      { stateDir, checker: fakeChecker, env: { AGY_CMD_DISABLE_AUTO_UPDATE_CHECK: "1" } }
    );
    assert.equal(envBlocked.status, 200);
    assert.equal(envBlocked.body.disabled, true);

    // Valid POST /api/update sets busy flag in-flight and schedules restart via onUpdated
    const updRes = await httpRawRequest(port, UPDATE_ROUTE, {
      headers: { "Content-Type": "application/json", "X-Agy-Cmd-Csrf": csrf },
      body: JSON.stringify({ version: "2.5.0" })
    });
    assert.equal(updRes.status, 200);
    assert.equal(updRes.json.status, "updated");
    assert.equal(busyDuringUpdate, true);
    assert.equal(onUpdatedCalled, true);
    assert.equal(isPluginUpdateBusy(), true);

    // /api/state exposes real local version
    const stateRes = await httpRawRequest(port, "/api/state", {
      headers: { "Content-Type": "application/json", "X-Agy-Cmd-Csrf": csrf },
      body: "{}"
    });
    assert.equal(stateRes.status, 200);
    assert.equal(stateRes.json.version, readLocalVersion(REPO_ROOT));

    // SidecarApp registerSidecarRoutes registers POST /api/version and POST /api/update
    const routes = new Map();
    registerSidecarRoutes(
      {
        config: { conversationId: "c1" },
        api(p, fn, method) {
          assert.equal(method, "POST");
          routes.set(p, fn);
        }
      },
      { stateDir, versionChecker: fakeChecker, pluginUpdater: fakeUpdater }
    );
    assert.equal(typeof routes.get(VERSION_ROUTE), "function");
    assert.equal(typeof routes.get(UPDATE_ROUTE), "function");
    const sdkVer = await routes.get(VERSION_ROUTE)({ mode: "manual" });
    assert.equal(sdkVer.status, "update");
    const sdkUpd = await routes.get(UPDATE_ROUTE)({ version: "2.5.0" });
    assert.equal(sdkUpd.status, "updated");
  } finally {
    resetUpdateRuntimeFlags();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("Sidecar UI index.html: direct fresh check-update, retry fresh:true, update flow, reload polling & autoUpdateCheck switch", async () => {
  const htmlSource = renderPanelHtml("vm-upd-csrf");
  assert.ok(htmlSource.includes('id="version-check-btn"'));
  assert.ok(htmlSource.includes('id="version-update-banner"'));
  assert.ok(htmlSource.includes('id="chk-auto-update-check"'));
  assert.ok(htmlSource.includes("后台自动检查更新"));

  const scriptBlocks = [...htmlSource.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
  const mainScript = scriptBlocks[scriptBlocks.length - 1][1];

  const elements = new Map();
  const makeEl = (id) => {
    const listeners = new Map();
    const initiallyHidden =
      id === "version-update-banner" ||
      id === "version-check-dot" ||
      id === "version-detail-text" ||
      id === "version-update-btn" ||
      id === "version-release-link" ||
      id === "onboard-card" ||
      id === "star-milestone-banner";
    return {
      id,
      hidden: initiallyHidden,
      value: id === "inp-max" ? "3" : "",
      checked: id === "chk-auto-update-check",
      disabled: false,
      textContent: "",
      href: "",
      style: { getPropertyValue: () => "" },
      dataset: {},
      focused: false,
      scrolled: false,
      focus() {
        this.focused = true;
      },
      scrollIntoView() {
        this.scrolled = true;
      },
      classList: {
        _s: new Set(initiallyHidden ? ["hidden"] : []),
        add(c) {
          this._s.add(c);
        },
        remove(c) {
          this._s.delete(c);
        },
        toggle(c, force) {
          const on = force === undefined ? !this._s.has(c) : Boolean(force);
          if (on) this._s.add(c);
          else this._s.delete(c);
          return on;
        },
        contains(c) {
          return this._s.has(c);
        }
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

  const verPill = { textContent: "v2.4.1" };
  const requests = [];
  let stateVersion = "2.4.1";
  let versionReplyMode = "error";
  let reloaded = false;
  let autoUpdateSetting = true;
  const timers = [];

  const mockFetch = async (urlPath, opts = {}) => {
    const body = JSON.parse(opts.body || "{}");
    requests.push({ urlPath, body });
    const mk = (obj, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => structuredClone(obj)
    });
    if (urlPath === "/api/state") {
      return mk({
        ok: true,
        version: stateVersion,
        settings: {
          version: 3,
          planTier: "free",
          boostEnabled: false,
          autoRetryMode: "count",
          autoRetryMax: 3,
          autoRetryScope: "smart",
          freeFallbackEnabled: true,
          planFallbackEnabled: true,
          autoUpdateCheck: autoUpdateSetting,
          configuredByUser: true,
          onboardingShown: true,
          stats: { totalAutoRetries: 0 },
          starPrompt: { state: "pending", shouldShow: false }
        },
        summaryZh: "最多重试 3 次",
        boostStatusZh: "免费版安全模式",
        deliveryGateStatusZh: "交付测试门禁：关闭"
      });
    }
    if (urlPath === "/api/settings") {
      if ("autoUpdateCheck" in body) autoUpdateSetting = body.autoUpdateCheck;
      return mk({
        ok: true,
        version: stateVersion,
        settings: {
          version: 3,
          planTier: "free",
          boostEnabled: false,
          autoRetryMode: "count",
          autoRetryMax: 3,
          autoRetryScope: "smart",
          freeFallbackEnabled: true,
          planFallbackEnabled: true,
          autoUpdateCheck: autoUpdateSetting,
          configuredByUser: true,
          onboardingShown: true,
          stats: { totalAutoRetries: 0 },
          starPrompt: { state: "pending", shouldShow: false }
        }
      });
    }
    if (urlPath === VERSION_ROUTE) {
      assert.equal("conversationId" in body, false, "/api/version must never include conversationId");
      if (versionReplyMode === "error") {
        return mk({ ok: false, status: "error", currentVersion: "2.4.1", reason: "timeout" });
      }
      return mk({
        ok: true,
        status: "update",
        currentVersion: "2.4.1",
        latestVersion: "2.5.0",
        releaseTag: "v2.5.0",
        releaseUrl: `https://github.com/${REPO}/releases/tag/v2.5.0`,
        ...(versionReplyMode !== "missing-asset" && {
          assetName: "agy-cmd-v2.5.0.zip",
          assetUrl: `https://github.com/${REPO}/releases/download/v2.5.0/agy-cmd-v2.5.0.zip`,
          assetSha256: "a".repeat(64)
        })
      });
    }
    if (urlPath === UPDATE_ROUTE) {
      assert.deepEqual(body, {
        version: "2.5.0",
        assetName: "agy-cmd-v2.5.0.zip",
        assetUrl: `https://github.com/${REPO}/releases/download/v2.5.0/agy-cmd-v2.5.0.zip`,
        assetSha256: "a".repeat(64)
      });
      stateVersion = "2.5.0";
      return mk({
        ok: true,
        status: "updated",
        previousVersion: "2.4.1",
        version: "2.5.0",
        releaseTag: "v2.5.0",
        releaseUrl: `https://github.com/${REPO}/releases/tag/v2.5.0`
      });
    }
    return mk({ ok: true });
  };

  const win = {
    location: {
      reload() {
        reloaded = true;
      }
    },
    addEventListener() {},
    fetch: mockFetch,
    sidecar: { conversationId: "conv-1", fetch: mockFetch }
  };

  const sandbox = {
    window: win,
    document: {
      hidden: false,
      activeElement: null,
      documentElement: { style: { getPropertyValue: () => "" }, setAttribute() {} },
      getElementById: getEl,
      querySelectorAll: (sel) => (sel === ".ver-pill" ? [verPill] : [])
    },
    navigator: {},
    Intl,
    requestAnimationFrame: (fn) => fn(),
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: (fn) => {
      timers.push(fn);
      return timers.length;
    },
    clearTimeout: () => {}
  };

  vm.createContext(sandbox);
  vm.runInContext(mainScript, sandbox);
  await new Promise((r) => setTimeout(r, 15));

  // 1. Opening panel does NOT schedule an unsolicited 600ms auto-check timer
  assert.equal(timers.length, 0, "panel open must not schedule unsolicited 600ms auto version check");
  assert.equal(requests.some((r) => r.urlPath === VERSION_ROUTE), false);
  assert.equal(getEl("version-update-banner").hidden, true);

  // 2. Manual click directly triggers fresh check -> error banner appears -> clicking Retry sends fresh:true
  await getEl("version-check-btn").trigger("click");
  assert.deepEqual(requests.at(-1), { urlPath: VERSION_ROUTE, body: { mode: "manual", fresh: true } });
  assert.equal(getEl("version-update-banner").dataset.state, "check-error");
  assert.equal(getEl("version-update-btn").textContent, "重试");

  versionReplyMode = "missing-asset";
  await getEl("version-update-btn").trigger("click");
  assert.equal(getEl("version-update-btn").textContent, "重新检查");
  assert.match(getEl("version-detail-text").textContent, /缺少带 SHA-256 摘要/);
  versionReplyMode = "update";
  await getEl("version-update-btn").trigger("click");
  assert.deepEqual(requests.at(-1), { urlPath: VERSION_ROUTE, body: { mode: "manual", fresh: true } });
  assert.equal(getEl("version-update-banner").dataset.state, "available");
  assert.equal(getEl("version-check-btn").classList.contains("has-update"), true);
  assert.equal(getEl("version-check-dot").hidden, false);
  assert.equal(getEl("version-check-label").textContent, "检查更新");

  // 3. Clicking header button while update is available always performs another fresh live check
  const reqCountBeforeRecheck = requests.length;
  await getEl("version-check-btn").trigger("click");
  assert.equal(requests.length, reqCountBeforeRecheck + 1);
  assert.deepEqual(requests.at(-1), { urlPath: VERSION_ROUTE, body: { mode: "manual", fresh: true } });
  assert.equal(getEl("version-check-label").textContent, "检查更新");

  // 4. Clicking Update runs POST /api/update -> updates version pill -> poll detects v2.5.0 -> reloads
  await getEl("version-update-btn").trigger("click");
  assert.equal(getEl("version-update-banner").dataset.state, "updated");
  assert.equal(verPill.textContent, "v2.5.0");
  assert.equal(timers.length, 1);
  await timers.shift()();
  assert.equal(reloaded, true);

  // 5. Toggling autoUpdateCheck switch saves autoUpdateCheck:false
  getEl("chk-auto-update-check").checked = false;
  await getEl("chk-auto-update-check").trigger("change");
  assert.equal(autoUpdateSetting, false);
});

test("auto-update-install: 4 guardrails (opt-in default off, SHA-256 required, same-major only, circuit breaker), notice ack & UI toggle", async () => {
  const validSha = "c".repeat(64);
  const baseRelease = attachTestManifestSignature({
    ok: true,
    status: "update",
    currentVersion: "2.5.0",
    latestVersion: "2.5.1",
    releaseTag: "v2.5.1",
    releaseUrl: `https://github.com/${REPO}/releases/tag/v2.5.1`,
    assetName: "agy-cmd-v2.5.1.zip",
    assetUrl: `https://github.com/${REPO}/releases/download/v2.5.1/agy-cmd-v2.5.1.zip`,
    assetSha256: validSha,
    assetFormat: "zip"
  });

  // 1. Pure 4-guardrail + Ed25519 eligibility checks
  assert.deepEqual(
    evaluateAutoInstallEligibility({
      release: baseRelease,
      currentVersion: "2.5.0",
      publicKeys: TEST_MANIFEST_PUBLIC_KEYS
    }),
    {
      eligible: true, skipReason: null, targetVersion: "2.5.1",
      expectedAsset: { assetName: baseRelease.assetName, assetUrl: baseRelease.assetUrl, assetSha256: validSha }
    }
  );
  assert.equal(
    evaluateAutoInstallEligibility({
      release: { ...baseRelease, latestVersion: "3.0.0", releaseTag: "v3.0.0" },
      currentVersion: "2.5.0",
      publicKeys: TEST_MANIFEST_PUBLIC_KEYS
    }).skipReason,
    "majorUpgrade"
  );
  assert.equal(
    evaluateAutoInstallEligibility({
      release: { ...baseRelease, assetUrl: "", assetSha256: "" },
      currentVersion: "2.5.0",
      publicKeys: TEST_MANIFEST_PUBLIC_KEYS
    }).skipReason,
    "noVerifiedAsset"
  );
  assert.equal(
    evaluateAutoInstallEligibility({
      release: { ...baseRelease, assetUrl: "https://example.invalid/agy-cmd-v2.5.1.zip" },
      currentVersion: "2.5.0",
      publicKeys: TEST_MANIFEST_PUBLIC_KEYS
    }).skipReason,
    "noVerifiedAsset"
  );
  assert.equal(
    evaluateAutoInstallEligibility({
      release: { ...baseRelease, signature: undefined, signatureKeyId: undefined },
      currentVersion: "2.5.0",
      publicKeys: TEST_MANIFEST_PUBLIC_KEYS
    }).skipReason,
    "unverifiedSignature"
  );
  assert.equal(
    evaluateAutoInstallEligibility({
      release: baseRelease,
      currentVersion: "2.5.0",
      failedVersion: "2.5.1",
      publicKeys: TEST_MANIFEST_PUBLIC_KEYS
    }).skipReason,
    "failedCircuitOpen"
  );
  assert.equal(
    evaluateAutoInstallEligibility({
      release: baseRelease,
      currentVersion: "2.5.0",
      failedVersion: "2.5.0",
      publicKeys: TEST_MANIFEST_PUBLIC_KEYS
    }).eligible,
    true
  );

  // 2. Lifecycle cycle: default OFF -> opt-in ON -> env disable -> circuit breaker -> manual clear -> auto success notice + ack
  const stateDir = makeTmpDir("agy-cmd-autoinst-");
  resetUpdateRuntimeFlags();
  try {
    assert.equal(readSettings(stateDir).autoUpdateInstall, false);
    assert.equal(isAutoUpdateInstallEnabled(stateDir, {}), false);

    let updateCalls = [];
    let checkerCalls = 0;
    const checker = async () => {
      checkerCalls += 1;
      return baseRelease;
    };
    let updaterMode = "locked";
    const updater = async (ver) => {
      updateCalls.push(ver);
      if (updaterMode === "locked") {
        return { ok: false, status: "error", reason: "locked", diagnostics: { step: "replace", restored: true } };
      }
      if (updaterMode === "git") {
        return { ok: false, status: "error", reason: "gitCheckout", diagnostics: { step: "inspect" } };
      }
      return {
        ok: true,
        status: "updated",
        previousVersion: "2.5.0",
        version: ver,
        releaseTag: `v${ver}`,
        releaseUrl: baseRelease.releaseUrl
      };
    };

    // Default OFF: skips background network check completely so it neither wastes requests nor poisons rate limits
    const offRes = await runAutoUpdateCycle({ stateDir, checker, updater, manifestPublicKeys: TEST_MANIFEST_PUBLIC_KEYS, currentVersion: "2.5.0", env: {} });
    assert.equal(offRes.action, "skipped");
    assert.equal(offRes.reason, "installDisabled");
    assert.equal(checkerCalls, 0);
    assert.equal(updateCalls.length, 0);

    // Turning autoUpdateInstall ON while autoUpdateCheck was OFF automatically re-enables autoUpdateCheck
    updateSettings(stateDir, { autoUpdateCheck: false });
    const enabled = updateSettings(stateDir, { autoUpdateInstall: true });
    assert.equal(enabled.autoUpdateInstall, true);
    assert.equal(enabled.autoUpdateCheck, true);

    // Env hard disable overrides settings.json
    assert.equal(isAutoUpdateInstallEnabled(stateDir, { AGY_CMD_DISABLE_AUTO_UPDATE_INSTALL: "1" }), false);
    assert.equal(isAutoUpdateInstallEnabled(stateDir, { AGY_CMD_AUTO_UPDATE_INSTALL: "0" }), false);
    assert.equal(isAutoUpdateInstallEnabled(stateDir, { AGY_CMD_DISABLE_AUTO_UPDATE_CHECK: "1" }), false);

    // gitCheckout failure does NOT trip circuit breaker
    updaterMode = "git";
    const gitFail = await runAutoUpdateCycle({ stateDir, checker, updater, manifestPublicKeys: TEST_MANIFEST_PUBLIC_KEYS, currentVersion: "2.5.0", env: {} });
    assert.equal(gitFail.action, "failed");
    assert.equal(readSettings(stateDir).autoUpdateState.failedVersion, "");

    // locked failure trips per-version circuit breaker; second cycle skips 2.5.1 automatically
    updaterMode = "locked";
    const lockFail = await runAutoUpdateCycle({
      stateDir,
      checker,
      updater,
      manifestPublicKeys: TEST_MANIFEST_PUBLIC_KEYS,
      currentVersion: "2.5.0",
      env: {},
      nowIso: "2026-11-26T16:00:00.000Z"
    });
    assert.equal(lockFail.action, "failed");
    assert.equal(readSettings(stateDir).autoUpdateState.failedVersion, "2.5.1");
    assert.equal(readSettings(stateDir).autoUpdateState.failedReason, "locked");

    const skippedRes = await runAutoUpdateCycle({ stateDir, checker, updater, manifestPublicKeys: TEST_MANIFEST_PUBLIC_KEYS, currentVersion: "2.5.0", env: {} });
    assert.equal(skippedRes.action, "checked");
    assert.equal(skippedRes.autoInstallSkipped, "failedCircuitOpen");
    assert.equal(updateCalls.length, 2);

    // Manual update success clears circuit breaker
    updaterMode = "ok";
    const manualOk = await handlePluginUpdate({ version: "2.5.1" }, { stateDir, updater });
    assert.equal(manualOk.body.status, "updated");
    assert.equal(readSettings(stateDir).autoUpdateState.failedVersion, "");

    // Automatic update success writes autoUpdateNotice and triggers onUpdated callback
    let restarted = false;
    const autoTargetVer = readLocalVersion(REPO_ROOT) || "2.5.0";
    const autoOk = await runAutoUpdateCycle({
      stateDir,
      checker: async () =>
        attachTestManifestSignature({
          ...baseRelease,
          latestVersion: autoTargetVer,
          releaseTag: `v${autoTargetVer}`,
          assetName: `agy-cmd-v${autoTargetVer}.zip`,
          assetUrl: `https://github.com/${REPO}/releases/download/v${autoTargetVer}/agy-cmd-v${autoTargetVer}.zip`
        }),
      updater,
      manifestPublicKeys: TEST_MANIFEST_PUBLIC_KEYS,
      currentVersion: `${autoTargetVer}-rc.1`, // same-major predecessor, including the first stable X.0.0
      env: {},
      nowIso: "2026-11-26T16:05:00.000Z",
      onUpdated: () => {
        restarted = true;
      }
    });
    assert.equal(autoOk.action, "updated");
    assert.equal(restarted, true);
    const localVer = readLocalVersion(REPO_ROOT);
    assert.equal(readSettings(stateDir).autoUpdateState.lastAutoUpdatedVersion, localVer);

    // HTTP /api/state exposes autoUpdateNotice; /api/auto-update-ack enforces CSRF/POST/schema and clears notice
    resetUpdateRuntimeFlags();
    let autoTriggerFired = false;
    const csrf = "auto-ack-csrf-0123456789abcdef";
    const srv = createStandaloneServer({
      stateDir,
      csrfToken: csrf,
      onAutoInstallEnabled: () => {
        autoTriggerFired = true;
      }
    });
    await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const port = srv.address().port;
    try {
      const stBefore = await httpRawRequest(port, "/api/state", {
        headers: { "Content-Type": "application/json", "X-Agy-Cmd-Csrf": csrf },
        body: "{}"
      });
      assert.equal(stBefore.status, 200);
      assert.equal(stBefore.json.autoUpdateNotice?.version, localVer);

      assert.equal((await httpRawRequest(port, AUTO_UPDATE_ACK_ROUTE, { method: "GET" })).status, 405);
      assert.equal(
        (await httpRawRequest(port, AUTO_UPDATE_ACK_ROUTE, { headers: { "Content-Type": "application/json" }, body: "{}" })).status,
        401
      );
      assert.equal(
        (
          await httpRawRequest(port, AUTO_UPDATE_ACK_ROUTE, {
            headers: { "Content-Type": "application/json", "X-Agy-Cmd-Csrf": csrf },
            body: JSON.stringify({ extra: 1 })
          })
        ).status,
        400
      );

      const ackOk = await httpRawRequest(port, AUTO_UPDATE_ACK_ROUTE, {
        headers: { "Content-Type": "application/json", "X-Agy-Cmd-Csrf": csrf },
        body: JSON.stringify({ dismissNotice: true })
      });
      assert.equal(ackOk.status, 200);
      assert.equal(ackOk.json.autoUpdateNotice, null);

      const stAfter = await httpRawRequest(port, "/api/state", {
        headers: { "Content-Type": "application/json", "X-Agy-Cmd-Csrf": csrf },
        body: "{}"
      });
      assert.equal(stAfter.json.autoUpdateNotice, null);

      const toggleRes = await httpRawRequest(port, "/api/settings", {
        headers: { "Content-Type": "application/json", "X-Agy-Cmd-Csrf": csrf },
        body: JSON.stringify({ autoUpdateInstall: true })
      });
      assert.equal(toggleRes.status, 200);
      assert.equal(autoTriggerFired, true);

      // Re-enabling autoUpdateCheck while autoUpdateInstall preference is true must also trigger scheduler
      autoTriggerFired = false;
      await httpRawRequest(port, "/api/settings", {
        headers: { "Content-Type": "application/json", "X-Agy-Cmd-Csrf": csrf },
        body: JSON.stringify({ autoUpdateCheck: false })
      });
      assert.equal(autoTriggerFired, false);
      const reEnableCheck = await httpRawRequest(port, "/api/settings", {
        headers: { "Content-Type": "application/json", "X-Agy-Cmd-Csrf": csrf },
        body: JSON.stringify({ autoUpdateCheck: true })
      });
      assert.equal(reEnableCheck.status, 200);
      assert.equal(reEnableCheck.json.autoUpdateInstallEffective, true);
      assert.equal(autoTriggerFired, true);

      // Enabling autoUpdateCheck when autoUpdateInstall is false must NOT trigger scheduler
      autoTriggerFired = false;
      await httpRawRequest(port, "/api/settings", {
        headers: { "Content-Type": "application/json", "X-Agy-Cmd-Csrf": csrf },
        body: JSON.stringify({ autoUpdateInstall: false, autoUpdateCheck: false })
      });
      await httpRawRequest(port, "/api/settings", {
        headers: { "Content-Type": "application/json", "X-Agy-Cmd-Csrf": csrf },
        body: JSON.stringify({ autoUpdateCheck: true })
      });
      assert.equal(autoTriggerFired, false);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }

    // 3. Panel UI VM test: renders auto-updated notice banner and dismisses via /api/auto-update-ack + topbar toggle button
    const htmlSource = renderPanelHtml("vm-auto-csrf");
    assert.ok(htmlSource.includes('id="auto-update-install-btn"'));
    const scriptBlocks = [...htmlSource.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
    const mainScript = scriptBlocks[scriptBlocks.length - 1][1];
    const els = new Map();
    const getEl = (id) => {
      if (!els.has(id)) {
        const listeners = new Map();
        els.set(id, {
          id,
          hidden: id === "version-update-banner" || id === "onboard-card" || id === "star-milestone-banner",
          value: id === "inp-max" ? "3" : "",
          checked: id === "chk-auto-update-check",
          disabled: false,
          textContent: "",
          href: "",
          style: { getPropertyValue: () => "" },
          dataset: {},
          classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, toggle() {}, contains() { return false; } },
          setAttribute() {},
          addEventListener(type, fn) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(fn);
          },
          async trigger(type, ev = { preventDefault() {} }) {
            for (const fn of listeners.get(type) || []) await fn(ev);
          }
        });
      }
      return els.get(id);
    };
    const uiCalls = [];
    let uiAutoInstall = false;
    const uiFetch = async (urlPath, opts = {}) => {
      const body = JSON.parse(opts.body || "{}");
      uiCalls.push({ urlPath, body });
      const mk = (obj) => ({ ok: true, status: 200, json: async () => structuredClone(obj) });
      if (urlPath === "/api/settings") {
        if ("autoUpdateInstall" in body) uiAutoInstall = body.autoUpdateInstall;
        return mk({
          ok: true,
          version: "2.5.1",
          autoUpdateNotice: null,
          settings: {
            version: 3,
            planTier: "free",
            boostEnabled: false,
            autoRetryMode: "count",
            autoRetryMax: 3,
            autoRetryScope: "smart",
            freeFallbackEnabled: true,
            planFallbackEnabled: true,
            autoUpdateCheck: true,
            autoUpdateInstall: uiAutoInstall,
            configuredByUser: true,
            onboardingShown: true,
            stats: { totalAutoRetries: 0 },
            starPrompt: { state: "pending", shouldShow: false }
          }
        });
      }
      if (urlPath === "/api/state") {
        return mk({
          ok: true,
          version: "2.5.1",
          autoUpdateNotice: {
            version: "2.5.1",
            previousVersion: "2.5.0",
            updatedAt: "2026-11-26T16:05:00.000Z",
            releaseUrl: baseRelease.releaseUrl
          },
          settings: {
            version: 3,
            planTier: "free",
            boostEnabled: false,
            autoRetryMode: "count",
            autoRetryMax: 3,
            autoRetryScope: "smart",
            freeFallbackEnabled: true,
            planFallbackEnabled: true,
            autoUpdateCheck: true,
            autoUpdateInstall: uiAutoInstall,
            configuredByUser: true,
            onboardingShown: true,
            stats: { totalAutoRetries: 0 },
            starPrompt: { state: "pending", shouldShow: false }
          }
        });
      }
      return mk({ ok: true, autoUpdateNotice: null });
    };
    const sandbox = {
      window: { location: {}, addEventListener() {}, fetch: uiFetch, sidecar: null },
      document: {
        hidden: false,
        activeElement: null,
        documentElement: { style: { getPropertyValue: () => "" }, setAttribute() {} },
        getElementById: getEl,
        querySelectorAll: () => []
      },
      navigator: {},
      Intl,
      requestAnimationFrame: (fn) => fn(),
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout: () => 1,
      clearTimeout: () => {}
    };
    vm.createContext(sandbox);
    vm.runInContext(mainScript, sandbox);
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(getEl("auto-update-install-btn").textContent, "自动更新：关");
    assert.equal(getEl("version-update-banner").dataset.state, "auto-updated");
    assert.match(getEl("version-status-text").textContent, /已自动更新至 v2\.5\.1（原 v2\.5\.0）/);

    await getEl("version-dismiss-btn").trigger("click");
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(getEl("version-update-banner").hidden, true);
    assert.ok(uiCalls.some((c) => c.urlPath === AUTO_UPDATE_ACK_ROUTE && c.body.dismissNotice === true));

    await getEl("auto-update-install-btn").trigger("click");
    assert.equal(uiAutoInstall, true);
    assert.equal(getEl("auto-update-install-btn").textContent, "自动更新：开");
  } finally {
    resetUpdateRuntimeFlags();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("v2.7.0 hardening: plugin.json schema contract, managedByHost guard, POSIX node/0755 preservation & forward-compatible verifier invariants", async () => {
  // 1. plugin.json satisfies official Antigravity JSON Schema contract
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "plugin.json"), "utf8"));
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  assert.equal(manifest.$schema, "https://antigravity.google/schemas/v1/plugin.json");
  assert.equal(typeof manifest.repository, "string");
  assert.match(manifest.repository, /^https:\/\/github\.com\//);
  assert.equal(manifest.version, pkg.version);
  assert.ok(Array.isArray(manifest.keywords) && manifest.keywords.length > 0);
  assert.equal(typeof manifest.author?.name, "string");

  // 2. POSIX executable mode detection & pinned node path preservation
  assert.equal(shouldPreserveExecutableMode("install.sh", Buffer.from("echo hi\n")), true);
  assert.equal(shouldPreserveExecutableMode("hooks/stop.mjs", Buffer.from("#!/usr/bin/env node\n")), true);
  assert.equal(shouldPreserveExecutableMode("plugin.json", Buffer.from("{}\n")), false);

  const baseSidecarBuf = Buffer.from(JSON.stringify({ command: "node", args: ["server.mjs"], restart_policy: "always" }) + "\n");
  const posixPreserved = JSON.parse(
    preservePinnedNodeCommand(baseSidecarBuf, { command: "/home/alice/.nvm/versions/node/v22.1.0/bin/node" }).toString("utf8")
  );
  assert.equal(posixPreserved.command, "/home/alice/.nvm/versions/node/v22.1.0/bin/node");
  const rejectedShell = JSON.parse(
    preservePinnedNodeCommand(baseSidecarBuf, { command: "/bin/sh" }).toString("utf8")
  );
  assert.equal(rejectedShell.command, "node");

  // 3. Forward-compatible security-invariant verifier validation (optional legacy file)
  const realVerifier = SAMPLE_LEGACY_VERIFIER_ROLE;
  assert.equal(isValidVerifierRole(realVerifier), true);
  assert.equal(
    isValidVerifierRole(
      realVerifier
        .replace('tools: ["read_file"]', 'tools: ["read_file", "view_file", "grep_search"]')
        .replace("model: inherit", "model: inherit\ncommandExecutionPolicy: off")
    ),
    true
  );
  assert.equal(
    isValidVerifierRole(realVerifier.replace("model: inherit", "model: inherit\ncommandExecutionPolicy: auto")),
    false
  );
  assert.equal(
    isValidVerifierRole(realVerifier.replace('tools: ["read_file"]', 'tools: ["read_file", "edit_file"]')),
    false
  );
  assert.equal(
    isValidVerifierRole(realVerifier.replace("tools:", "unknownKey: true\ntools:")),
    false
  );

  // 4. Host-managed installation (`config.json` -> `plugins["agy-cmd"].installedFrom`) blocks self-update without tripping circuit breaker
  const tmpBase = makeTmpDir("agy-cmd-managed-");
  const stateDir = makeTmpDir("agy-cmd-managed-st-");
  resetUpdateRuntimeFlags();
  try {
    const cfgDir = path.join(tmpBase, "cfg");
    const installedRoot = path.join(cfgDir, "plugins", "agy-cmd");
    writeBundleToDir(installedRoot, collectRepoBundleFiles("2.7.0"));
    fs.writeFileSync(
      path.join(cfgDir, "config.json"),
      JSON.stringify({
        plugins: {
          "agy-cmd": {
            enabled: true,
            installedFrom: { id: "antigravity-plugins-partners/plugin/agy-cmd", version: "2.7.0" }
          }
        }
      })
    );
    await assert.rejects(
      resolveInstalledRoot(path.join(installedRoot, "sidecars", "panel")),
      (e) => e instanceof UpdateError && e.reason === "managedByHost"
    );

    updateSettings(stateDir, { autoUpdateInstall: true });
    const release = attachTestManifestSignature({
      ok: true,
      status: "update",
      currentVersion: "2.7.0",
      latestVersion: "2.7.1",
      releaseTag: "v2.7.1",
      releaseUrl: `https://github.com/${REPO}/releases/tag/v2.7.1`,
      assetName: "agy-cmd-v2.7.1.zip",
      assetUrl: `https://github.com/${REPO}/releases/download/v2.7.1/agy-cmd-v2.7.1.zip`,
      assetSha256: "a".repeat(64)
    });
    const cycleRes = await runAutoUpdateCycle({
      stateDir,
      checker: async () => release,
      updater: async () => ({ ok: false, status: "error", reason: "managedByHost", diagnostics: { step: "inspect" } }),
      manifestPublicKeys: TEST_MANIFEST_PUBLIC_KEYS,
      currentVersion: "2.7.0",
      env: {}
    });
    assert.equal(cycleRes.action, "failed");
    assert.equal(readSettings(stateDir).autoUpdateState.failedVersion, "");
  } finally {
    resetUpdateRuntimeFlags();
    fs.rmSync(tmpBase, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("P1 Batch B · B-4: dead-PID replacing marker blocks reload, journal recovers interrupted install cleanly, and journal-less replacing enters recovery", async (t) => {
  const tmpBase = makeTmpDir("agy-cmd-b4-rec-");
  t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));
  const pluginsDir = path.join(tmpBase, "cfg", "plugins");
  const root = path.join(pluginsDir, "agy-cmd");
  const prevFiles = collectRepoBundleFiles("2.6.0", {
    "rules/user.local.md": "preserve-me\n",
    "legacy-obsolete.txt": "old-obsolete\n",
    "sidecars/panel/sidecar.json": JSON.stringify({ command: "C:\\Program Files\\nodejs\\node.exe", args: ["server.mjs"], restart_policy: "always" }, null, 2) + "\n"
  });
  writeBundleToDir(root, prevFiles);

  // 1. Simulate a SIGKILL mid-way through `replacing` (some files swapped, one moved to backup without replacement yet, one obsolete moved)
  const workDirName = ".agy-cmd-update-crash1";
  const workDir = path.join(pluginsDir, workDirName);
  const stageDir = path.join(workDir, "next");
  const prevDir = path.join(workDir, "backup", "prev");
  const obsDir = path.join(workDir, "backup", "obsolete");
  fs.mkdirSync(stageDir, { recursive: true });
  fs.mkdirSync(prevDir, { recursive: true });
  fs.mkdirSync(obsDir, { recursive: true });
  const nextFiles = collectRepoBundleFiles("2.7.0", { "hooks/brand-new.mjs": "export const n = 1;\n" });
  writeBundleToDir(stageDir, nextFiles);

  const orderedInstall = [...nextFiles.keys()];
  const tok = "aabbccdd11223344";
  fs.writeFileSync(
    path.join(workDir, UPDATE_JOURNAL_NAME),
    JSON.stringify({
      schemaVersion: 2,
      token: tok,
      source: "sidecar",
      previousVersion: "2.6.0",
      targetVersion: "2.7.0",
      freshInstall: false,
      orderedInstall,
      preexistingPaths: orderedInstall.filter((p) => p !== "hooks/brand-new.mjs"),
      obsoleteFiles: ["legacy-obsolete.txt"]
    })
  );
  // Swap file 1 completely (hooks/lib/common.mjs -> backup/prev, stage -> live)
  fs.mkdirSync(path.join(prevDir, "hooks/lib"), { recursive: true });
  fs.renameSync(path.join(root, "hooks/lib/common.mjs"), path.join(prevDir, "hooks/lib/common.mjs"));
  fs.renameSync(path.join(stageDir, "hooks/lib/common.mjs"), path.join(root, "hooks/lib/common.mjs"));
  // Crash mid-swap on file 2 (hooks/stop.mjs moved to backup/prev, live missing!)
  fs.mkdirSync(path.join(prevDir, "hooks"), { recursive: true });
  fs.renameSync(path.join(root, "hooks/stop.mjs"), path.join(prevDir, "hooks/stop.mjs"));
  // Brand-new file already installed
  fs.renameSync(path.join(stageDir, "hooks/brand-new.mjs"), path.join(root, "hooks/brand-new.mjs"));
  // Obsolete file already moved out
  fs.renameSync(path.join(root, "legacy-obsolete.txt"), path.join(obsDir, "legacy-obsolete.txt"));

  const markerPath = path.join(root, UPDATE_MARKER_NAME);
  fs.writeFileSync(
    markerPath,
    JSON.stringify({
      schemaVersion: 2,
      pid: 99999999,
      token: tok,
      source: "sidecar",
      startedAt: Date.now() - 5000,
      phase: "replacing",
      previousVersion: "2.6.0",
      targetVersion: "2.7.0",
      workDirName,
      journalFile: UPDATE_JOURNAL_NAME
    }) + "\n"
  );

  // Dead-PID replacing marker MUST block auto-reload until recovered
  assert.equal(hasActiveUpdateMarker(markerPath, { isPidAlive: () => false }), true);

  // Recovery restores intact v2.6.0, restores obsolete & missing files, removes brand-new file, preserves local file & pinned node
  const rec = await recoverInterruptedUpdate(root, { markerOptions: { isPidAlive: () => false } });
  assert.equal(rec.status, "recovered");
  assert.equal(rec.restoredVersion, "2.6.0");
  assert.equal(readLocalVersion(root), "2.6.0");
  assert.equal(fs.existsSync(markerPath), false);
  assert.equal(fs.existsSync(workDir), false);
  assert.equal(fs.existsSync(path.join(root, "hooks/stop.mjs")), true);
  assert.equal(fs.existsSync(path.join(root, "hooks/brand-new.mjs")), false);
  assert.equal(fs.readFileSync(path.join(root, "legacy-obsolete.txt"), "utf8"), "old-obsolete\n");
  assert.equal(fs.readFileSync(path.join(root, "rules/user.local.md"), "utf8"), "preserve-me\n");
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(root, "sidecars/panel/sidecar.json"), "utf8")).command,
    "C:\\Program Files\\nodejs\\node.exe"
  );

  // 2. Dead-PID `replacing` WITHOUT journal cannot be silently reclaimed -> transitions to `recovery`
  fs.writeFileSync(
    markerPath,
    JSON.stringify({ schemaVersion: 2, pid: 99999999, startedAt: Date.now() - 5000, phase: "replacing" }) + "\n"
  );
  assert.equal(hasActiveUpdateMarker(markerPath, { isPidAlive: () => false }), true);
  await assert.rejects(
    recoverInterruptedUpdate(root, { markerOptions: { isPidAlive: () => false } }),
    (err) => err instanceof UpdateError && err.reason === "recovery"
  );
  assert.equal(JSON.parse(fs.readFileSync(markerPath, "utf8")).phase, "recovery");
  fs.unlinkSync(markerPath);

  // 3. Dead-PID `committed` marker cleans up workDir and marker keeping live files intact
  const committedWork = path.join(pluginsDir, ".agy-cmd-update-done1");
  fs.mkdirSync(committedWork, { recursive: true });
  fs.writeFileSync(
    markerPath,
    JSON.stringify({
      schemaVersion: 2,
      pid: 99999999,
      startedAt: Date.now() - 5000,
      phase: "committed",
      workDirName: ".agy-cmd-update-done1"
    }) + "\n"
  );
  const cleaned = await recoverInterruptedUpdate(root, { markerOptions: { isPidAlive: () => false } });
  assert.equal(cleaned.status, "cleaned_committed");
  assert.equal(fs.existsSync(markerPath), false);
  assert.equal(fs.existsSync(committedWork), false);
  assert.equal(readLocalVersion(root), "2.6.0");
});

test("P1 Batch C · U1: pre/post SHA-256 asset display and oldest-supported (2.2.0) -> current -> N+1 offline upgrade matrix", async (t) => {
  const tmpBase = makeTmpDir("agy-cmd-u1-matrix-");
  const stateDir = makeTmpDir("agy-cmd-u1-state-");
  t.after(() => {
    resetUpdateRuntimeFlags();
    fs.rmSync(tmpBase, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  resetUpdateRuntimeFlags();

  const pluginsDir = path.join(tmpBase, "cfg", "plugins");
  const root = path.join(pluginsDir, "agy-cmd");
  const pinnedNode = process.platform === "win32" ? "C:\\Program Files\\nodejs\\node.exe" : "/usr/local/bin/node";

  // 1. Oldest supported v2.2.0 minimal layout (pre-PreToolUse, pre-assets, pre-plan-verification) -> current bundle (2.8.0)
  const oldestFiles = new Map([
    ["plugin.json", Buffer.from(JSON.stringify({ name: "agy-cmd", version: "2.2.0" }, null, 2) + "\n")],
    ["package.json", Buffer.from(JSON.stringify({ name: "agy-cmd", version: "2.2.0" }, null, 2) + "\n")],
    ["hooks.json", Buffer.from('{"agy-cmd-router":{}}\n')],
    ["rules/AGENTS.md", Buffer.from("# old v2.2.0 rules\n")],
    ["rules/my-override.local.md", Buffer.from("# preserve user local rule\n")],
    ["sidecars/panel/sidecar.json", Buffer.from(JSON.stringify({ command: pinnedNode, args: ["server.mjs"], restart_policy: "always" }, null, 2) + "\n")],
    ["sidecars/panel/server.mjs", Buffer.from("// old v2.2.0 server\n")],
    ["legacy-v220-obsolete.mjs", Buffer.from("// should be removed\n")]
  ]);
  writeBundleToDir(root, oldestFiles);

  const curZip = packBundleAsZip(collectRepoBundleFiles("2.8.0"), "agy-cmd-v2.8.0");
  const curSha = sha256Hex(curZip);
  const curAssetUrl = `https://github.com/${REPO}/releases/download/v2.8.0/agy-cmd-v2.8.0.zip`;
  const curRelease = attachTestManifestSignature({
    ok: true,
    status: "update",
    currentVersion: "2.2.0",
    latestVersion: "2.8.0",
    releaseTag: "v2.8.0",
    releaseUrl: `https://github.com/${REPO}/releases/tag/v2.8.0`,
    assetName: "agy-cmd-v2.8.0.zip",
    assetUrl: curAssetUrl,
    assetSha256: curSha,
    assetFormat: "zip"
  });

  const mkUpdater = (rel, zipBuf) =>
    createPluginUpdater({
      sidecarDirectory: path.join(root, "sidecars", "panel"),
      pluginsDirectory: pluginsDir,
      manifestPublicKeys: TEST_MANIFEST_PUBLIC_KEYS,
      checkVersion: async () => rel,
      downloadOptions: {
        fetchImpl: async (url) => {
          assert.equal(url, rel.assetUrl);
          return { ok: true, status: 200, headers: new Map(), arrayBuffer: async () => zipBuf };
        }
      }
    });

  // Auto-update path records verifiedAssetName & verifiedSha256 in settings autoUpdateState
  updateSettings(stateDir, { autoUpdateCheck: true, autoUpdateInstall: true });
  const rOldToCur = await runAutoUpdateCycle({
    stateDir,
    checker: async () => curRelease,
    updater: mkUpdater(curRelease, curZip),
    manifestPublicKeys: TEST_MANIFEST_PUBLIC_KEYS,
    currentVersion: "2.2.0",
    env: {}
  });
  assert.equal(rOldToCur.action, "updated");
  assert.equal(rOldToCur.result.verifiedAssetName, "agy-cmd-v2.8.0.zip");
  assert.equal(rOldToCur.result.verifiedSha256, curSha);
  assert.equal(readLocalVersion(root), "2.8.0");
  assert.equal(fs.existsSync(path.join(root, "legacy-v220-obsolete.mjs")), false);
  assert.equal(fs.readFileSync(path.join(root, "rules/my-override.local.md"), "utf8"), "# preserve user local rule\n");
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, "sidecars/panel/sidecar.json"), "utf8")).command, pinnedNode);
  const savedAuto = readSettings(stateDir).autoUpdateState;
  assert.equal(savedAuto.lastAutoUpdatedAssetName, "agy-cmd-v2.8.0.zip");
  assert.equal(savedAuto.lastAutoUpdatedSha256, curSha);

  // 2. N (2.8.0) -> N+1 (2.9.0) with optional read-only verifier present still validates and updates cleanly
  const realVerifier = SAMPLE_LEGACY_VERIFIER_ROLE;
  assert.equal(isValidVerifierRole(realVerifier), true);
  const nextVerifier = realVerifier
    .replace('tools: ["read_file"]', 'tools: ["read_file", "view_file", "grep_search"]')
    .replace("model: inherit", "model: inherit\ncommandExecutionPolicy: off");
  const nextZip = packBundleAsZip(collectRepoBundleFiles("2.9.0", { "agents/cmd-verifier.md": nextVerifier }), "agy-cmd-v2.9.0");
  const nextSha = sha256Hex(nextZip);
  const nextRel = {
    ok: true,
    status: "update",
    currentVersion: "2.8.0",
    latestVersion: "2.9.0",
    releaseTag: "v2.9.0",
    releaseUrl: `https://github.com/${REPO}/releases/tag/v2.9.0`,
    assetName: "agy-cmd-v2.9.0.zip",
    assetUrl: `https://github.com/${REPO}/releases/download/v2.9.0/agy-cmd-v2.9.0.zip`,
    assetSha256: nextSha,
    assetFormat: "zip"
  };
  const rCurToNext = await handlePluginUpdate(
    { version: "2.9.0", assetName: nextRel.assetName, assetUrl: nextRel.assetUrl, assetSha256: nextSha },
    { stateDir, updater: mkUpdater(nextRel, nextZip) }
  );
  assert.equal(rCurToNext.body.status, "updated");
  assert.equal(rCurToNext.body.verifiedAssetName, "agy-cmd-v2.9.0.zip");
  assert.equal(rCurToNext.body.verifiedSha256, nextSha);
  assert.equal(readLocalVersion(root), "2.9.0");
  // Once "agents" is retired from bundleDirs (v2.14.8+), valid legacy verifier entries pass validation without being reinstalled
  assert.equal(fs.existsSync(path.join(root, "agents/cmd-verifier.md")), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, "sidecars/panel/sidecar.json"), "utf8")).command, pinnedNode);

  // 2b. N+1 (2.9.0) -> N+2 (2.10.0) with agents/cmd-verifier.md removed passes validation and prunes the stale file
  const removedVerifierZip = packBundleAsZip(
    collectRepoBundleFiles("2.10.0", { "agents/cmd-verifier.md": null }),
    "agy-cmd-v2.10.0"
  );
  const removedSha = sha256Hex(removedVerifierZip);
  const removedRel = {
    ok: true,
    status: "update",
    currentVersion: "2.9.0",
    latestVersion: "2.10.0",
    releaseTag: "v2.10.0",
    releaseUrl: `https://github.com/${REPO}/releases/tag/v2.10.0`,
    assetName: "agy-cmd-v2.10.0.zip",
    assetUrl: `https://github.com/${REPO}/releases/download/v2.10.0/agy-cmd-v2.10.0.zip`,
    assetSha256: removedSha,
    assetFormat: "zip"
  };
  const rNextToRemoved = await handlePluginUpdate(
    { version: "2.10.0", assetName: removedRel.assetName, assetUrl: removedRel.assetUrl, assetSha256: removedSha },
    { stateDir, updater: mkUpdater(removedRel, removedVerifierZip) }
  );
  assert.equal(rNextToRemoved.body.status, "updated");
  assert.equal(readLocalVersion(root), "2.10.0");
  assert.equal(fs.existsSync(path.join(root, "agents/cmd-verifier.md")), false);
  assert.equal(fs.existsSync(path.join(root, "agents")), false);

  // 3. Panel HTML renders both pre-install asset+SHA-256 and post-install verified asset+SHA-256
  const html = renderPanelHtml("u1-csrf");
  assert.match(html, /待校验资产：/);
  assert.match(html, /已通过 SHA-256 校验/);
});

test("P2 · M1a: single-source version check passes (source repo)", async (t) => {
  const syncScript = path.join(REPO_ROOT, "scripts/sync-version.mjs");
  if (!fs.existsSync(syncScript)) {
    t.skip("Release ZIP bundles intentionally exclude maintainer scripts/sync-version.mjs");
    return;
  }
  const { execFileSync } = await import("node:child_process");
  const syncOut = execFileSync(process.execPath, [syncScript, "--check"], {
    encoding: "utf8"
  });
  assert.match(syncOut, /OK: all \d+ version targets match/);
});

test("P2 · M1b: JS verifier/custom-command validators match shared parity fixtures and 3-layer detector DAG exports cleanly", async () => {
  const { inspectCustomCheckCommand } = await import("../hooks/lib/plan-verification.mjs");
  const fixtures = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "test/fixtures/parity-samples.json"), "utf8")
  );
  for (const sample of fixtures.verifierRoleSamples) {
    assert.equal(isValidVerifierRole(sample.content), sample.valid, `Verifier parity mismatch: ${sample.name}`);
  }
  for (const sample of fixtures.customCommandSamples) {
    const res = inspectCustomCheckCommand(sample.cmd);
    assert.equal(res.ok, sample.valid, `Custom command parity mismatch: ${sample.cmd}`);
    if (sample.normalized !== undefined) {
      assert.equal(res.normalized, sample.normalized, `Custom command normalized parity mismatch: ${sample.cmd}`);
    }
  }

  // Verify 3-layer detector architecture DAG exports cleanly without circular dependencies
  const facts = await import("../hooks/lib/detector-facts.mjs");
  const ledger = await import("../hooks/lib/detector-ledger.mjs");
  const detector = await import("../hooks/lib/detector.mjs");
  assert.equal(detector.classifyToolEvents, facts.classifyToolEvents);
  assert.equal(detector.unwrapCliFilterCommand, facts.unwrapCliFilterCommand);
  assert.equal(detector.reconcileEventsWithTranscript, ledger.reconcileEventsWithTranscript);

  // Static file-level import DAG & layering boundary guard across hooks/lib/*.mjs
  const stripJsComments = (source) => {
    let out = "";
    let state = "code"; // code | single | double | template | line | block
    for (let i = 0; i < source.length; i += 1) {
      const ch = source[i];
      const next = source[i + 1];
      if (state === "line") {
        if (ch === "\n") {
          state = "code";
          out += "\n";
        }
        continue;
      }
      if (state === "block") {
        if (ch === "*" && next === "/") {
          state = "code";
          i += 1;
          out += " ";
        } else if (ch === "\n") {
          out += "\n";
        }
        continue;
      }
      if (state === "single" || state === "double" || state === "template") {
        out += ch;
        if (ch === "\\" && i + 1 < source.length) {
          out += next;
          i += 1;
        } else if (
          (state === "single" && ch === "'") ||
          (state === "double" && ch === "\"") ||
          (state === "template" && ch === "`")
        ) {
          state = "code";
        }
        continue;
      }
      if (ch === "/" && next === "/") {
        state = "line";
        i += 1;
        out += " ";
      } else if (ch === "/" && next === "*") {
        state = "block";
        i += 1;
        out += " ";
      } else {
        if (ch === "'") state = "single";
        else if (ch === "\"") state = "double";
        else if (ch === "`") state = "template";
        out += ch;
      }
    }
    return out;
  };

  const extractRelativeImports = (source) => {
    const cleaned = stripJsComments(source);
    const specs = [];
    const re =
      /(?:^|[\r\n;])\s*(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["'](\.[^"']+)["']|\bimport\s*\(\s*["'](\.[^"']+)["']\s*\)/g;
    for (const m of cleaned.matchAll(re)) {
      const spec = m[1] || m[2];
      if (spec) specs.push(spec);
    }
    return specs;
  };

  const findImportCycles = (graph) => {
    const color = new Map(); // 1=visiting, 2=done
    const stack = [];
    const cycles = [];
    const dfs = (node) => {
      color.set(node, 1);
      stack.push(node);
      for (const target of graph.get(node) || []) {
        const st = color.get(target);
        if (st === 1) {
          cycles.push([...stack.slice(stack.indexOf(target)), target].join(" -> "));
        } else if (!st && graph.has(target)) {
          dfs(target);
        }
      }
      stack.pop();
      color.set(node, 2);
    };
    for (const node of [...graph.keys()].sort()) {
      if (!color.has(node)) dfs(node);
    }
    return cycles;
  };

  // Self-check cycle detector (proves contrapositive detection works on intra-directory cycles)
  assert.deepEqual(
    findImportCycles(new Map([["a.mjs", ["b.mjs"]], ["b.mjs", ["c.mjs"]], ["c.mjs", []]])),
    []
  );
  assert.equal(
    findImportCycles(new Map([["a.mjs", ["b.mjs"]], ["b.mjs", ["a.mjs"]]])).length > 0,
    true,
    "cycle detector must catch synthetic 2-node file cycle"
  );

  const hooksLibDir = path.join(REPO_ROOT, "hooks/lib");
  const libFiles = fs.readdirSync(hooksLibDir).filter((f) => f.endsWith(".mjs")).sort();
  assert.ok(libFiles.length >= 10, `expected hooks/lib/*.mjs files, got ${libFiles.length}`);

  const libGraph = new Map();
  const forbiddenEdges = [];
  for (const file of libFiles) {
    const fromRel = `hooks/lib/${file}`;
    const src = fs.readFileSync(path.join(hooksLibDir, file), "utf8");
    const targets = [];
    for (const spec of extractRelativeImports(src)) {
      const targetRel = path.posix.normalize(path.posix.join("hooks/lib", spec));
      assert.equal(
        fs.existsSync(path.join(REPO_ROOT, targetRel)),
        true,
        `broken relative import: ${fromRel} -> ${spec} (${targetRel})`
      );
      if (targetRel.startsWith("sidecars/") || targetRel.startsWith("skills/")) {
        forbiddenEdges.push(`${fromRel} -> ${targetRel} (hooks/lib must not depend on sidecars/ or skills/)`);
      }
      if (
        file === "detector-facts.mjs" &&
        (targetRel === "hooks/lib/detector-ledger.mjs" || targetRel === "hooks/lib/detector.mjs")
      ) {
        forbiddenEdges.push(`${fromRel} -> ${targetRel} (Layer 1 must not depend on Layer 2/3)`);
      }
      if (file === "detector-ledger.mjs" && targetRel === "hooks/lib/detector.mjs") {
        forbiddenEdges.push(`${fromRel} -> ${targetRel} (Layer 2 must not depend on Layer 3)`);
      }
      targets.push(targetRel);
    }
    libGraph.set(fromRel, targets);
  }
  assert.deepEqual(forbiddenEdges, [], `hooks/lib layering violation:\n${forbiddenEdges.join("\n")}`);
  const libCycles = findImportCycles(libGraph);
  assert.deepEqual(libCycles, [], `hooks/lib file-level cycle detected: ${libCycles.join("; ")}`);
});

test("Phase 3 · pack-release.mjs builds verified deterministic ZIP + SHA256SUMS.txt with LF/CRLF & 0755 invariants", async (t) => {
  const packScript = path.join(REPO_ROOT, "scripts/pack-release.mjs");
  if (!fs.existsSync(packScript)) {
    t.skip("Release ZIP bundles intentionally exclude maintainer scripts/pack-release.mjs");
    return;
  }
  const { execFileSync } = await import("node:child_process");
  const outDir = makeTmpDir("agy-cmd-pack-");
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));

  const stdout = execFileSync(process.execPath, [packScript, "--out-dir", outDir], {
    encoding: "utf8"
  });
  const summary = JSON.parse(stdout);
  assert.equal(summary.ok, true);
  assert.equal(fs.existsSync(summary.zipPath), true);
  assert.equal(fs.existsSync(summary.sumsPath), true);

  const zipBuf = fs.readFileSync(summary.zipPath);
  const sumsTxt = fs.readFileSync(summary.sumsPath, "utf8");
  assert.equal(sumsTxt, `${summary.sha256}  ${summary.assetName}\n`);
  verifyArchiveSha256(zipBuf, summary.sha256);

  const extracted = await readReleaseArchive(zipBuf);
  assert.equal(extracted.has("LICENSE"), true);
  assert.equal(extracted.has("SECURITY.md"), true);
  assert.equal(extracted.has("hooks/lib/fs-atomic.mjs"), true);
  assert.equal(extracted.has("hooks/lib/test-audit.mjs"), true);
  assert.equal(extracted.has("scripts/pack-release.mjs"), false);
  assert.equal(extracted.has("docs/RELEASE.md"), false);
  assert.equal(extracted.get("install.sh").includes(0x0d), false, "install.sh in ZIP must stay pure LF");
  assert.equal(extracted.get("install.ps1").includes(Buffer.from("\r\n")), true, "install.ps1 in ZIP must stay CRLF");

  // Verify POSIX 0o100755 executable bits recorded in Central Directory for install.sh & hooks/stop.mjs
  const eocdPos = zipBuf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const cdOffset = zipBuf.readUInt32LE(eocdPos + 16);
  const totalEntries = zipBuf.readUInt16LE(eocdPos + 10);
  const modes = new Map();
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    const nameLen = zipBuf.readUInt16LE(pos + 28);
    const extraLen = zipBuf.readUInt16LE(pos + 30);
    const commentLen = zipBuf.readUInt16LE(pos + 32);
    const extAttr = zipBuf.readUInt32LE(pos + 38);
    const fullName = zipBuf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    modes.set(fullName.replace(/^[^/]+\//, ""), (extAttr >>> 16) & 0o177777);
    pos += 46 + nameLen + extraLen + commentLen;
  }
  assert.equal(modes.get("install.sh"), 0o100755);
  assert.equal(modes.get("hooks/stop.mjs"), 0o100755);
  assert.equal(modes.get("plugin.json"), 0o100644);
});

test("server.mjs cold start waits for an active recovery lock before restoring a missing runtime module", async (t) => {
  const tmp = makeTmpDir("agy-cmd-r2-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const installedRoot = path.join(tmp, "plugins", "agy-cmd");
  const stateDir = path.join(tmp, "state");
  writeBundleToDir(installedRoot, collectRepoBundleFiles("2.13.4"));

  // Simulate an update interrupted mid-replace after sidecars/panel/version-check.mjs was moved to backup
  const workDirName = ".agy-cmd-update-r2test";
  const workDir = path.join(path.dirname(installedRoot), workDirName);
  const vcRel = "sidecars/panel/version-check.mjs";
  const liveVc = path.join(installedRoot, vcRel);
  const prevVc = path.join(workDir, "backup", "prev", vcRel);
  const stageVc = path.join(workDir, "next", vcRel);
  fs.mkdirSync(path.dirname(prevVc), { recursive: true });
  fs.mkdirSync(path.dirname(stageVc), { recursive: true });
  fs.renameSync(liveVc, prevVc);
  fs.writeFileSync(stageVc, "// new version-check.mjs\n", "utf8");
  assert.equal(fs.existsSync(liveVc), false, "precondition: version-check.mjs missing from live dir");

  const token = "deadbeefcafebabe";
  fs.writeFileSync(
    path.join(workDir, UPDATE_JOURNAL_NAME),
    JSON.stringify({
      schemaVersion: 2,
      token,
      source: "sidecar",
      previousVersion: "2.13.4",
      targetVersion: "2.13.5",
      freshInstall: false,
      orderedInstall: [vcRel],
      preexistingPaths: [vcRel],
      obsoleteFiles: []
    }) + "\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(installedRoot, UPDATE_MARKER_NAME),
    JSON.stringify({
      schemaVersion: 2,
      pid: 99999999,
      token,
      source: "sidecar",
      startedAt: Date.now() - 5000,
      previousVersion: "2.13.4",
      targetVersion: "2.13.5",
      workDirName,
      journalFile: UPDATE_JOURNAL_NAME,
      phase: "replacing"
    }) + "\n",
    "utf8"
  );

  const { spawn } = await import("node:child_process");
  const lockPath = path.join(path.dirname(installedRoot), ".agy-cmd-update.lock");
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: "parent-lock" }));
  // Observe the actual lock read without keeping the cold child alive with IPC or another timer.
  const observeLock = `
    import fs from "node:fs";
    import promises from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    const readFile = promises.readFile;
    promises.readFile = async (...args) => {
      const data = await readFile(...args);
      if (args[0] === ${JSON.stringify(lockPath)}) fs.writeSync(1, "reading recovery lock\\n");
      return data;
    };
    syncBuiltinESMExports();
  `;
  const entry = path.join(installedRoot, "sidecars", "panel", "server.mjs");
  const child = spawn(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(observeLock)}`, entry], {
    env: {
      ...process.env,
      AGY_CMD_STATE_DIR: stateDir,
      AGY_CMD_PANEL_PORT: "0",
      SIDECAR_FORCE_HTTP: "1",
      AGY_CMD_DISABLE_AUTO_UPDATE_CHECK: "1"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  const output = await new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let parentLockHeld = true;
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`server.mjs boot timed out. stdout=${stdout} stderr=${stderr}`));
    }, 8000);
    child.stdout.on("data", (d) => {
      stdout += String(d);
      if (parentLockHeld && stdout.includes("reading recovery lock")) {
        fs.unlinkSync(lockPath);
        parentLockHeld = false;
      }
      if (stdout.includes("[agy-cmd panel] listening at http://127.0.0.1:")) {
        clearTimeout(timer);
        child.kill();
        resolve({ stdout, stderr });
      }
    });
    child.stderr.on("data", (d) => { stderr += String(d); });
    child.on("exit", (code) => {
      if (!stdout.includes("[agy-cmd panel] listening at")) {
        clearTimeout(timer);
        reject(new Error(`server.mjs exited early (${code}): stderr=${stderr}`));
      }
    });
  });

  assert.match(output.stdout, /listening at http:\/\/127\.0\.0\.1:\d+/);
  assert.equal(fs.existsSync(liveVc), true, "version-check.mjs must be restored on boot");
  assert.equal(fs.existsSync(path.join(installedRoot, UPDATE_MARKER_NAME)), false, "marker must be cleared");
  assert.equal(fs.existsSync(workDir), false, "temp workDir must be cleaned");
});

test("Review #4: concurrent recoverInterruptedUpdate serializes via cross-process lock without recreating recovery marker", async (t) => {
  const tmp = makeTmpDir("agy-cmd-r4-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const installedRoot = path.join(tmp, "plugins", "agy-cmd");
  writeBundleToDir(installedRoot, collectRepoBundleFiles("2.13.4"));

  const workDirName = ".agy-cmd-update-r4race";
  const workDir = path.join(path.dirname(installedRoot), workDirName);
  const relA = "hooks/lib/state.mjs";
  const prevA = path.join(workDir, "backup", "prev", relA);
  const stageA = path.join(workDir, "next", relA);
  fs.mkdirSync(path.dirname(prevA), { recursive: true });
  fs.mkdirSync(path.dirname(stageA), { recursive: true });
  fs.renameSync(path.join(installedRoot, relA), prevA);
  fs.writeFileSync(stageA, "// staged state.mjs\n", "utf8");

  const token = "1122334455667788";
  fs.writeFileSync(
    path.join(workDir, UPDATE_JOURNAL_NAME),
    JSON.stringify({
      schemaVersion: 2,
      token,
      source: "sidecar",
      previousVersion: "2.13.4",
      targetVersion: "2.13.5",
      freshInstall: false,
      orderedInstall: [relA],
      preexistingPaths: [relA],
      obsoleteFiles: []
    }) + "\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(installedRoot, UPDATE_MARKER_NAME),
    JSON.stringify({
      schemaVersion: 2,
      pid: 99999999,
      token,
      source: "sidecar",
      startedAt: Date.now() - 5000,
      previousVersion: "2.13.4",
      targetVersion: "2.13.5",
      workDirName,
      journalFile: UPDATE_JOURNAL_NAME,
      phase: "replacing"
    }) + "\n",
    "utf8"
  );

  // Run two overlapping recoveries concurrently with an async delay in the first one's move
  const slowMove = async (from, to) => {
    await new Promise((r) => setTimeout(r, 40));
    return fs.promises.rename(from, to);
  };
  const [r1, r2] = await Promise.all([
    recoverInterruptedUpdate(installedRoot, { move: slowMove, markerOptions: { isPidAlive: () => false } }),
    recoverInterruptedUpdate(installedRoot, { markerOptions: { isPidAlive: () => false } })
  ]);

  const statuses = [r1.status, r2.status].sort();
  assert.deepEqual(statuses, ["clean", "recovered"]);
  assert.equal(fs.existsSync(path.join(installedRoot, relA)), true, "restored file must remain intact");
  assert.equal(fs.existsSync(path.join(installedRoot, UPDATE_MARKER_NAME)), false, "no stale recovery marker left");
  assert.equal(fs.existsSync(workDir), false, "workDir cleaned");

  // Exercise failures both before and after restoring the server entry.
  const tailWorkName = ".agy-cmd-update-tailretry";
  const tailWorkDir = path.join(path.dirname(installedRoot), tailWorkName);
  const tailRel = "sidecars/panel/server.mjs";
  const liveTail = path.join(installedRoot, tailRel);
  const origTailContent = fs.readFileSync(liveTail, "utf8");
  const prevTail = path.join(tailWorkDir, "backup", "prev", tailRel);
  const liveA = path.join(installedRoot, relA);
  const tailPrevA = path.join(tailWorkDir, "backup", "prev", relA);
  fs.mkdirSync(path.dirname(tailPrevA), { recursive: true });
  fs.renameSync(liveA, tailPrevA);
  fs.writeFileSync(liveA, "// updated state.mjs\n");
  fs.mkdirSync(path.dirname(prevTail), { recursive: true });
  fs.writeFileSync(prevTail, origTailContent, "utf8");
  fs.writeFileSync(liveTail, "// new v2.13.5 server.mjs\n", "utf8");
  const tailTok = "aabbccddeeff0011";
  fs.writeFileSync(
    path.join(tailWorkDir, UPDATE_JOURNAL_NAME),
    JSON.stringify({
      schemaVersion: 2,
      token: tailTok,
      source: "sidecar",
      previousVersion: "2.13.4",
      targetVersion: "2.13.5",
      freshInstall: false,
      orderedInstall: [relA, tailRel],
      preexistingPaths: [relA, tailRel],
      obsoleteFiles: []
    }) + "\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(installedRoot, UPDATE_MARKER_NAME),
    JSON.stringify({
      schemaVersion: 2,
      pid: 99999999,
      token: tailTok,
      source: "sidecar",
      startedAt: Date.now() - 5000,
      previousVersion: "2.13.4",
      targetVersion: "2.13.5",
      workDirName: tailWorkName,
      journalFile: UPDATE_JOURNAL_NAME,
      phase: "replacing"
    }) + "\n",
    "utf8"
  );
  await assert.rejects(
    recoverInterruptedUpdate(installedRoot, {
      markerOptions: { isPidAlive: () => false },
      move: async () => {
        const e = new Error("EPERM injected");
        e.code = "EPERM";
        throw e;
      }
    }),
    (e) => e instanceof UpdateError && e.reason === "recovery"
  );
  await assert.rejects(
    recoverInterruptedUpdate(installedRoot, {
      move: async (from, to) => {
        if (from === liveA) throw new Error("ordinary file still locked");
        return fs.promises.rename(from, to);
      }
    }),
    (e) => e instanceof UpdateError && e.reason === "recovery"
  );
  assert.equal(fs.readFileSync(liveTail, "utf8"), origTailContent, "tail restored before the ordinary file failed");
  assert.equal(fs.readFileSync(prevTail, "utf8"), origTailContent, "keep the tail backup for the next retry");
  const retryRec = await recoverInterruptedUpdate(installedRoot, { markerOptions: { isPidAlive: () => false } });
  assert.equal(retryRec.status, "recovered");
  assert.equal(fs.readFileSync(liveTail, "utf8"), origTailContent, "retry must preserve the restored server.mjs");
  assert.equal(fs.existsSync(path.join(installedRoot, UPDATE_MARKER_NAME)), false);
  assert.equal(fs.existsSync(tailWorkDir), false);
});

test("both recovery entries preserve preexisting tail files from a partially completed legacy rollback", async (t) => {
  const tmp = makeTmpDir("agy-cmd-legacy-tail-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  for (const recover of [recoverInterruptedUpdate, recoverInterruptedUpdateBootstrap]) {
    const root = path.join(tmp, recover.name, "agy-cmd");
    const workName = ".agy-cmd-update-interrupted";
    const work = path.join(path.dirname(root), workName);
    const serverRel = "sidecars/panel/server.mjs";
    const cliRel = "skills/agy-cmd/scripts/setup_auto_router.py";
    const storedManifest = JSON.stringify({ name: "agy-cmd", version: "2.13.4" });
    fs.mkdirSync(path.join(work, "next"), { recursive: true });
    fs.mkdirSync(path.dirname(path.join(root, serverRel)), { recursive: true });
    fs.mkdirSync(path.dirname(path.join(root, cliRel)), { recursive: true });
    fs.writeFileSync(path.join(work, "next", "plugin.json"), storedManifest);
    fs.writeFileSync(path.join(root, serverRel), "old server");
    fs.writeFileSync(path.join(root, cliRel), "added by the interrupted update");
    fs.writeFileSync(path.join(root, UPDATE_MARKER_NAME), JSON.stringify({
      phase: "recovery", token: "old", workDirName: workName
    }));
    fs.writeFileSync(path.join(work, UPDATE_JOURNAL_NAME), JSON.stringify({
      token: "old",
      previousVersion: "2.13.4",
      orderedInstall: [cliRel, serverRel, "plugin.json"],
      preexistingPaths: [serverRel, "plugin.json"],
      obsoleteFiles: []
    }));
    const result = await recover(root);
    assert.equal(result.status, "recovered");
    assert.equal(fs.readFileSync(path.join(root, "plugin.json"), "utf8"), storedManifest);
    assert.equal(fs.readFileSync(path.join(root, serverRel), "utf8"), "old server");
    assert.equal(fs.existsSync(path.join(root, cliRel)), false);
    assert.equal(fs.existsSync(work), false);
  }
});

test("Review #19: pack-release rejects missing required entrypoint (source repo)", async (t) => {
  const packScript = path.join(REPO_ROOT, "scripts/pack-release.mjs");
  if (!fs.existsSync(packScript)) {
    t.skip("Release ZIP bundles intentionally exclude maintainer scripts/pack-release.mjs");
    return;
  }
  const { packRelease } = await import("../scripts/pack-release.mjs");
  const tmp = makeTmpDir("agy-cmd-r19-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const fakeRepo = path.join(tmp, "repo");
  const outDir = path.join(tmp, "out");
  writeBundleToDir(fakeRepo, collectRepoBundleFiles());
  fs.unlinkSync(path.join(fakeRepo, "hooks", "pre-invocation.mjs"));

  await assert.rejects(
    packRelease({ repoRoot: fakeRepo, outDir }),
    /Missing or empty required bundle files.*hooks\/pre-invocation\.mjs/
  );
  assert.equal(fs.existsSync(outDir), false, "failed pack must not emit output directory");
});

test("Review #20: READMEs use pinned GitHub doc URLs", () => {
  const pkgVersion = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")).version;
  for (const name of ["README.md", "README.zh-CN.md"]) {
    const content = fs.readFileSync(path.join(REPO_ROOT, name), "utf8");
    assert.equal(content.includes("(docs/research/"), false, `${name} must not have broken relative research link`);
    assert.equal(content.includes("(docs/proposals/"), false, `${name} must not have broken relative proposal link`);
    assert.ok(
      content.includes(`https://github.com/${REPO}/blob/v${pkgVersion}/docs/research/multi-agent-routing-best-practices.md`),
      `${name} should pin routing research URL to v${pkgVersion}`
    );
    assert.ok(
      content.includes(`https://github.com/${REPO}/blob/v${pkgVersion}/docs/proposals/free-tier-v2.3.md`),
      `${name} should pin free-tier proposal URL to v${pkgVersion}`
    );
  }
});

test("Review #21: SDK clean shutdown does not stall on restartScheduled and UI waits for new serverInstanceId", async () => {
  resetUpdateRuntimeFlags();
  let restartCalled = false;
  await handlePluginUpdate(
    { version: "2.13.5" },
    {
      updater: async () => ({ ok: true, status: "updated", version: "2.13.5", previousVersion: "2.13.4" }),
      onUpdated: () => {
        restartCalled = true;
        return true;
      }
    }
  );
  assert.equal(restartCalled, true);
  assert.equal(isPluginUpdateBusy(), true, "restartScheduled keeps update busy for new cycles");
  assert.equal(isPluginUpdateInFlight(), false, "no disk write in flight once update returned");

  let exitCode = null;
  let waited = 0;
  const shutdown = createCleanShutdown({
    isBusy: () => isPluginUpdateInFlight(),
    exit: (code) => { exitCode = code; },
    setTimeoutFn: (fn) => { waited += 1; fn(); return 1; }
  });
  await shutdown(0);
  assert.equal(exitCode, 0);
  assert.equal(waited, 0, "shutdown must exit immediately without waiting 15s for restartScheduled");
  resetUpdateRuntimeFlags();

  // UI polling must ignore old backend returning disk-updated version until serverInstanceId changes
  const html = renderPanelHtml("csrf-r21");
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
      classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, toggle(c, f) { if (f === undefined ? !this._s.has(c) : f) this._s.add(c); else this._s.delete(c); }, contains(c) { return this._s.has(c); } },
      setAttribute() {},
      addEventListener(t, fn) { if (!listeners.has(t)) listeners.set(t, []); listeners.get(t).push(fn); },
      async trigger(t, ev = { preventDefault() {} }) { for (const fn of listeners.get(t) || []) await fn(ev); }
    };
  };
  const getEl = (id) => { if (!elements.has(id)) elements.set(id, makeEl(id)); return elements.get(id); };
  const scheduledTimers = [];
  let stateCalls = 0;
  let reloadCount = 0;
  const baseSettings = { autoRetryMode: "count", autoRetryMax: 3, autoRetryScope: "smart", planTier: "free", boostEnabled: false, autoUpdateCheck: false, autoUpdateInstall: false, stats: { totalAutoRetries: 0 } };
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
      location: { reload() { reloadCount += 1; } },
      sidecar: {
        fetch: async (urlPath) => {
          if (urlPath === "/api/state") {
            stateCalls += 1;
            if (stateCalls === 1) {
              return { ok: true, status: 200, json: async () => ({ ok: true, version: "2.13.4", runningVersion: "2.13.4", serverInstanceId: "old-proc", settings: baseSettings }) };
            }
            if (stateCalls === 2) {
              // Disk version changed to 2.13.5, but STILL old process!
              return { ok: true, status: 200, json: async () => ({ ok: true, version: "2.13.5", runningVersion: "2.13.4", serverInstanceId: "old-proc", settings: baseSettings }) };
            }
            // New process booted with new serverInstanceId & runningVersion
            return { ok: true, status: 200, json: async () => ({ ok: true, version: "2.13.5", runningVersion: "2.13.5", serverInstanceId: "new-proc", settings: baseSettings }) };
          }
          if (urlPath === "/api/version") {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                ok: true,
                status: "update",
                currentVersion: "2.13.4",
                latestVersion: "2.13.5",
                releaseTag: "v2.13.5",
                assetName: "agy-cmd-v2.13.5.zip",
                assetUrl: `https://github.com/${REPO}/releases/download/v2.13.5/agy-cmd-v2.13.5.zip`,
                assetSha256: "a".repeat(64)
              })
            };
          }
          if (urlPath === "/api/update") {
            return { ok: true, status: 200, json: async () => ({ ok: true, status: "updated", version: "2.13.5" }) };
          }
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
      }
    },
    navigator: {},
    requestAnimationFrame: (fn) => fn(),
    setTimeout: (fn, ms) => { const id = scheduledTimers.length + 1; scheduledTimers.push({ id, fn, ms, cleared: false }); return id; },
    clearTimeout: (id) => { const t = scheduledTimers.find((x) => x.id === id); if (t) t.cleared = true; },
    setInterval: () => 1
  };
  ctx.window.window = ctx.window;
  vm.runInNewContext(mainScript, ctx);
  await new Promise((r) => setTimeout(r, 15));

  // Trigger manual check then click update
  await getEl("version-check-btn").trigger("click");
  await getEl("version-update-btn").trigger("click");

  // Run first 750ms poll: old backend responds -> MUST NOT reload
  const poll1 = scheduledTimers.filter((t) => !t.cleared && t.ms === 750).pop();
  assert.ok(poll1, "restart poll should be scheduled");
  await poll1.fn();
  assert.equal(reloadCount, 0, "must NOT reload while old serverInstanceId is still responding");

  // Run second 750ms poll: new backend responds -> MUST reload
  const poll2 = scheduledTimers.filter((t) => !t.cleared && t.ms === 750).pop();
  assert.ok(poll2, "second restart poll should be scheduled");
  await poll2.fn();
  assert.equal(reloadCount, 1, "must reload once new serverInstanceId & runningVersion match");
});

test("Review #24: standalone HTTP runtime installs eligible silent updates on toggle and startup timer without wedging busy flag", async (t) => {
  resetUpdateRuntimeFlags();
  const tmp = makeTmpDir("agy-cmd-r24-");
  t.after(() => {
    resetUpdateRuntimeFlags();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  let checkCalls = 0;
  let updateCalls = 0;
  const csrf = "csrf-r24-token";
  const release = attachTestManifestSignature({
    status: "update",
    currentVersion: "2.13.4",
    latestVersion: "2.13.5",
    releaseTag: "v2.13.5",
    releaseUrl: `https://github.com/${REPO}/releases/tag/v2.13.5`,
    assetName: "agy-cmd-v2.13.5.zip",
    assetUrl: `https://github.com/${REPO}/releases/download/v2.13.5/agy-cmd-v2.13.5.zip`,
    assetSha256: "b".repeat(64)
  });
  const runtime = createStandaloneRuntime({
    stateDir: tmp,
    csrfToken: csrf,
    manifestPublicKeys: TEST_MANIFEST_PUBLIC_KEYS,
    startupDelayMs: 30,
    intervalMs: 60_000,
    exitOnUpdate: false,
    log: () => {},
    versionChecker: async () => {
      checkCalls += 1;
      return release;
    },
    pluginUpdater: async (ver) => {
      updateCalls += 1;
      return { ok: true, status: "updated", version: ver, previousVersion: "2.13.4" };
    }
  });
  await new Promise((resolve) => runtime.server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    runtime.scheduler.stop();
    runtime.server.close();
  });
  const port = runtime.server.address().port;

  // Toggle autoUpdateInstall ON via real HTTP POST /api/settings -> triggers auto-install immediately
  const res = await httpRawRequest(port, "/api/settings", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Agy-Cmd-Csrf": csrf
    },
    body: JSON.stringify({ autoUpdateInstall: true })
  });
  assert.equal(res.status, 200);
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(checkCalls >= 1, "standalone runtime must invoke versionChecker");
  assert.ok(updateCalls >= 1, "standalone runtime must invoke pluginUpdater when autoUpdateInstall enabled");
  assert.equal(isPluginUpdateBusy(), false, "unsupervised standalone update must not wedge _updateRestartScheduled");
});


test("multi-source static manifest: language prioritization, zero GitHub API calls on hit, and SHA-256 fallback", async () => {
  const {
    buildVersionCheckCandidates,
    LATEST_MANIFEST_JSDELIVR_URL,
    LATEST_MANIFEST_RAW_URL
  } = await import("../sidecars/panel/version-check.mjs");
  const {
    buildDownloadCandidates,
    downloadArchiveWithFallback
  } = await import("../sidecars/panel/update-archive.mjs");

  const cnCandidates = buildVersionCheckCandidates({ source: "auto", lang: "zh-CN", useStaticManifest: true });
  assert.equal(cnCandidates[0].url, LATEST_MANIFEST_JSDELIVR_URL);
  assert.equal(cnCandidates[cnCandidates.length - 1].url, LATEST_RELEASE_API);

  const enCandidates = buildVersionCheckCandidates({ source: "auto", lang: "en-US", useStaticManifest: true });
  assert.equal(enCandidates[0].url, LATEST_MANIFEST_RAW_URL);
  assert.equal(enCandidates[1].url, LATEST_MANIFEST_JSDELIVR_URL);

  const sha = createHash("sha256").update(Buffer.from("valid-zip-bytes")).digest("hex");
  const { publicKey: testPub, privateKey: testPriv } = generateKeyPairSync("ed25519");
  const testPubPem = testPub.export({ type: "spki", format: "pem" }).toString("utf8");
  const testPrivPem = testPriv.export({ type: "pkcs8", format: "pem" }).toString("utf8");
  const testKeys = { "test-key-1": testPubPem };
  const signedManifest = signReleaseManifest(
    {
      version: "2.13.5",
      tag: "v2.13.5",
      publishedAt: "2026-12-05T12:00:00Z",
      assetName: "agy-cmd-v2.13.5.zip",
      assetUrl: `https://github.com/${REPO}/releases/download/v2.13.5/agy-cmd-v2.13.5.zip`,
      assetSha256: sha,
      assetFormat: "zip"
    },
    testPrivPem,
    { keyId: "test-key-1" }
  );

  const seenUrls = [];
  const checker = createVersionChecker({
    getCurrentVersion: () => "2.13.4",
    useStaticManifest: true,
    manifestPublicKeys: testKeys,
    fetchImpl: async (url) => {
      seenUrls.push(url);
      if (url === LATEST_MANIFEST_JSDELIVR_URL) {
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          json: async () => signedManifest
        };
      }
      throw new Error(`unexpected url: ${url}`);
    }
  });
  const res = await checker("manual", { fresh: true, source: "auto", lang: "zh" });
  assert.equal(res.status, "update");
  assert.equal(res.latestVersion, "2.13.5");
  assert.equal(res.signatureKeyId, "test-key-1");
  assert.deepEqual(seenUrls, [LATEST_MANIFEST_JSDELIVR_URL]);

  // Download fallback: first mirror returns corrupted bytes (SHA-256 mismatch), second mirror succeeds
  const officialUrl = `https://github.com/${REPO}/releases/download/v2.13.5/agy-cmd-v2.13.5.zip`;
  const dlCandidates = buildDownloadCandidates(officialUrl, { source: "cn", lang: "zh" });
  assert.ok(dlCandidates[0].startsWith("https://ghfast.top/"));
  assert.equal(dlCandidates[dlCandidates.length - 1], officialUrl);

  const dlSeen = [];
  const buf = await downloadArchiveWithFallback(officialUrl, {
    source: "cn",
    lang: "zh",
    expectedSha256: sha,
    fetchImpl: async (url) => {
      dlSeen.push(url);
      if (dlSeen.length === 1) {
        return { ok: true, status: 200, headers: new Map(), arrayBuffer: async () => Buffer.from("tampered") };
      }
      return { ok: true, status: 200, headers: new Map(), arrayBuffer: async () => Buffer.from("valid-zip-bytes") };
    }
  });
  assert.equal(buf.toString(), "valid-zip-bytes");
  assert.equal(dlSeen.length, 2);
});

test("security P0-1: Ed25519 manifest signature enforcement, redirect/size blocking, and exact assetUrl matching", async () => {
  const { LATEST_MANIFEST_JSDELIVR_URL, LATEST_MANIFEST_RAW_URL } = await import(
    "../sidecars/panel/version-check.mjs"
  );
  const { publicKey: testPub, privateKey: testPriv } = generateKeyPairSync("ed25519");
  const testPubPem = testPub.export({ type: "spki", format: "pem" }).toString("utf8");
  const testPrivPem = testPriv.export({ type: "pkcs8", format: "pem" }).toString("utf8");
  const testKeys = { [DEFAULT_SIGNING_KEY_ID]: testPubPem };

  // Pinned production public key parses cleanly as Ed25519
  assert.ok(MANIFEST_SIGNING_PUBLIC_KEYS[DEFAULT_SIGNING_KEY_ID].includes("BEGIN PUBLIC KEY"));

  const goodSha = "a".repeat(64);
  const baseManifest = {
    version: "2.15.0",
    tag: "v2.15.0",
    publishedAt: "2026-12-06T00:00:00Z",
    assetName: "agy-cmd-v2.15.0.zip",
    assetUrl: `https://github.com/${REPO}/releases/download/v2.15.0/agy-cmd-v2.15.0.zip`,
    assetSha256: goodSha,
    assetFormat: "zip"
  };
  const signed = signReleaseManifest(baseManifest, testPrivPem, { keyId: DEFAULT_SIGNING_KEY_ID });

  assert.equal(verifyManifestSignature(signed, { publicKeys: testKeys }).ok, true);
  assert.ok(parseStaticReleaseManifest(signed, { publicKeys: testKeys }));

  // Unsigned, tampered, wrong keyId, malformed base64, and cross-tag assetUrl manifests are all rejected
  assert.equal(parseStaticReleaseManifest(baseManifest, { publicKeys: testKeys }), null);
  assert.equal(
    parseStaticReleaseManifest({ ...signed, assetSha256: "b".repeat(64) }, { publicKeys: testKeys }),
    null
  );
  assert.equal(
    parseStaticReleaseManifest({ ...signed, version: "2.15.1", tag: "v2.15.1" }, { publicKeys: testKeys }),
    null
  );
  assert.equal(
    parseStaticReleaseManifest({ ...signed, publishedAt: "2026-12-07T00:00:00Z" }, { publicKeys: testKeys }),
    null
  );
  assert.equal(
    parseStaticReleaseManifest(
      { ...signed, signature: { ...signed.signature, keyId: "unknown-key" } },
      { publicKeys: testKeys }
    ),
    null
  );
  assert.equal(
    parseStaticReleaseManifest(
      { ...signed, signature: { ...signed.signature, value: "not-valid-b64!!!" } },
      { publicKeys: testKeys }
    ),
    null
  );
  const wrongTagUrlSigned = signReleaseManifest(
    {
      ...baseManifest,
      assetUrl: `https://github.com/${REPO}/releases/download/v9.9.9/agy-cmd-v2.15.0.zip`
    },
    testPrivPem,
    { keyId: DEFAULT_SIGNING_KEY_ID }
  );
  assert.equal(parseStaticReleaseManifest(wrongTagUrlSigned, { publicKeys: testKeys }), null);

  // selectReleasePackageAsset also enforces exact tag/name path match
  assert.equal(
    selectReleasePackageAsset(
      [
        {
          name: "agy-cmd-v2.15.0.zip",
          browser_download_url: `https://github.com/${REPO}/releases/download/v9.9.9/agy-cmd-v2.15.0.zip`,
          digest: `sha256:${goodSha}`
        }
      ],
      "2.15.0",
      "v2.15.0"
    ),
    null
  );

  // Hijacked mirrors returning: (1) HTTP downgrade redirect, (2) off-allowlist redirect, (3) >64KB payload, (4) forged unsigned manifest
  // -> ALL rejected, falling through cleanly to authoritative GitHub Releases API
  const seen = [];
  const checker = createVersionChecker({
    getCurrentVersion: () => "2.14.6",
    useStaticManifest: true,
    manifestPublicKeys: testKeys,
    fetchImpl: async (url, init) => {
      seen.push({ url, redirect: init?.redirect });
      if (url === LATEST_MANIFEST_JSDELIVR_URL) {
        assert.equal(init?.redirect, "manual", "manifest fetch must enforce manual redirects");
        return {
          ok: false,
          status: 302,
          headers: new Map([["location", "http://evil.example/latest.json"]])
        };
      }
      if (url.startsWith("https://ghfast.top/")) {
        return {
          ok: false,
          status: 302,
          headers: new Map([["location", "https://evil.example/latest.json"]])
        };
      }
      if (url.startsWith("https://gh-proxy.com/")) {
        return {
          ok: true,
          status: 200,
          headers: new Map([["content-length", String(128 * 1024)]]),
          text: async () => "x".repeat(128 * 1024)
        };
      }
      if (url === LATEST_MANIFEST_RAW_URL) {
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          json: async () => baseManifest // unsigned -> must reject
        };
      }
      if (url === LATEST_RELEASE_API) {
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          json: async () => ({
            tag_name: "v2.15.0",
            published_at: "2026-12-06T00:00:00Z",
            assets: [
              {
                name: "agy-cmd-v2.15.0.zip",
                browser_download_url: `https://github.com/${REPO}/releases/download/v2.15.0/agy-cmd-v2.15.0.zip`,
                digest: `sha256:${goodSha}`
              }
            ]
          })
        };
      }
      throw new Error(`unexpected url: ${url}`);
    }
  });
  const fallbackRes = await checker("manual", { fresh: true, source: "cn", lang: "zh" });
  assert.equal(fallbackRes.status, "update");
  assert.equal(fallbackRes.latestVersion, "2.15.0");
  assert.equal(fallbackRes.assetSha256, goodSha);
  assert.equal(seen.length, 5);
  assert.equal(seen[4].url, LATEST_RELEASE_API);
  assert.equal(seen.some((entry) => entry.url.includes("evil.example")), false);
});

test("security P1-6 & P1-9: default updateSource:'auto' uses mirror fallback and concurrent /api/update preserves _updateInFlight", async () => {
  resetUpdateRuntimeFlags();
  const stateDir = makeTmpDir("agy-cmd-auto-src-");
  const pluginsDir = makeTmpDir("agy-cmd-auto-plugins-");
  const root = path.join(pluginsDir, "agy-cmd");
  writeBundleToDir(root, collectRepoBundleFiles("2.14.6"));
  const zip247 = packBundleAsZip(collectRepoBundleFiles("2.14.7"), "agy-cmd-v2.14.7");
  const sha247 = createHash("sha256").update(zip247).digest("hex");
  const asset = {
    assetName: "agy-cmd-v2.14.7.zip",
    assetUrl: `https://github.com/${REPO}/releases/download/v2.14.7/agy-cmd-v2.14.7.zip`,
    assetSha256: sha247
  };
  const release = {
    ok: true,
    status: "update",
    currentVersion: "2.14.6",
    latestVersion: "2.14.7",
    releaseTag: "v2.14.7",
    releaseUrl: `https://github.com/${REPO}/releases/tag/v2.14.7`,
    ...asset
  };

  // 1. Default updateSource:"auto" with stateDir routes through mirror fallback on download
  const seenDownloadUrls = [];
  const updater = createPluginUpdater({
    sidecarDirectory: path.join(root, "sidecars", "panel"),
    pluginsDirectory: pluginsDir,
    markerOptions: { isPidAlive: () => false },
    checkVersion: async () => release,
    downloadOptions: {
      fetchImpl: async (url) => {
        seenDownloadUrls.push(url);
        return { ok: true, status: 200, headers: new Map(), arrayBuffer: async () => zip247 };
      }
    }
  });
  const resAuto = await handlePluginUpdate({ version: "2.14.7", ...asset }, { stateDir, updater });
  assert.equal(resAuto.status, 200);
  assert.equal(resAuto.body.status, "updated");
  assert.ok(seenDownloadUrls[0].startsWith("https://ghfast.top/"), "default auto/zh must attempt CN mirror first");

  // 2. Passing lang:"en-US" under updateSource:"auto" prioritizes official GitHub
  const zip248 = packBundleAsZip(collectRepoBundleFiles("2.14.8"), "agy-cmd-v2.14.8");
  const sha248 = createHash("sha256").update(zip248).digest("hex");
  const seenEnUrls = [];
  const updaterEn = createPluginUpdater({
    sidecarDirectory: path.join(root, "sidecars", "panel"),
    pluginsDirectory: pluginsDir,
    markerOptions: { isPidAlive: () => false },
    checkVersion: async () => ({
      ...release,
      currentVersion: "2.14.7",
      latestVersion: "2.14.8",
      releaseTag: "v2.14.8",
      assetName: "agy-cmd-v2.14.8.zip",
      assetUrl: `https://github.com/${REPO}/releases/download/v2.14.8/agy-cmd-v2.14.8.zip`,
      assetSha256: sha248
    }),
    downloadOptions: {
      fetchImpl: async (url) => {
        seenEnUrls.push(url);
        return { ok: true, status: 200, headers: new Map(), arrayBuffer: async () => zip248 };
      }
    }
  });
  const resEn = await handlePluginUpdate(
    {
      version: "2.14.8",
      assetName: "agy-cmd-v2.14.8.zip",
      assetUrl: `https://github.com/${REPO}/releases/download/v2.14.8/agy-cmd-v2.14.8.zip`,
      assetSha256: sha248,
      lang: "en-US"
    },
    { stateDir, updater: updaterEn }
  );
  assert.equal(resEn.body.status, "updated");
  assert.equal(seenEnUrls[0], `https://github.com/${REPO}/releases/download/v2.14.8/agy-cmd-v2.14.8.zip`);

  // 3. Overlapping /api/update must NOT prematurely clear _updateInFlight while Request 1 is still active
  let releaseFirst;
  let startedFirst;
  const firstStartedPromise = new Promise((resolve) => {
    startedFirst = resolve;
  });
  const slowUpdater = async (ver) => {
    startedFirst();
    await new Promise((resolve) => {
      releaseFirst = resolve;
    });
    return { ok: true, status: "updated", version: ver, previousVersion: "2.14.8", releaseTag: `v${ver}` };
  };

  const p1 = handlePluginUpdate({ version: "2.14.9" }, { stateDir, updater: slowUpdater });
  await firstStartedPromise;
  assert.equal(isPluginUpdateInFlight(), true);

  const r2 = await handlePluginUpdate({ version: "2.14.9" }, { stateDir, updater: slowUpdater });
  assert.equal(r2.status, 200);
  assert.equal(r2.body.status, "error");
  assert.equal(r2.body.reason, "busy");
  assert.equal(isPluginUpdateInFlight(), true, "overlapping busy request must not clear _updateInFlight");
  assert.equal(isPluginUpdateBusy(), true);

  releaseFirst();
  const r1 = await p1;
  assert.equal(r1.body.status, "updated");
  assert.equal(isPluginUpdateInFlight(), false);
});

test("Batch 3 (P2-6 / P2-13 / P3-2): live-PID committed marker cleans immediately, macOS ZIP hostOs=19 symlink is rejected, and legacy agents/cmd-verifier.md is pruned on update", async (t) => {
  const tmpBase = makeTmpDir("agy-cmd-batch3-upd-");
  t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));

  const pluginsDir = path.join(tmpBase, "cfg", "plugins");
  const root = path.join(pluginsDir, "agy-cmd");
  writeBundleToDir(
    root,
    collectRepoBundleFiles("2.14.7", {
      "agents/cmd-verifier.md": SAMPLE_LEGACY_VERIFIER_ROLE
    })
  );
  assert.equal(fs.existsSync(path.join(root, "agents/cmd-verifier.md")), true);

  // 1. Live-PID committed marker is immediately classified as committed_stale and cleaned
  const workDirName = ".agy-cmd-update-livecommit";
  const workDir = path.join(pluginsDir, workDirName);
  fs.mkdirSync(workDir, { recursive: true });
  const markerPath = path.join(root, UPDATE_MARKER_NAME);
  fs.writeFileSync(
    markerPath,
    JSON.stringify({
      schemaVersion: 2,
      pid: process.pid,
      startedAt: Date.now(),
      phase: "committed",
      workDirName
    }) + "\n"
  );
  assert.equal(
    getUpdateMarkerStatus(markerPath, { isPidAlive: () => true }),
    "committed_stale",
    "committed marker must not block as active even when pid is alive and unexpired"
  );
  const rec = await recoverInterruptedUpdate(root, { markerOptions: { isPidAlive: () => true } });
  assert.equal(rec.status, "cleaned_committed");
  assert.equal(fs.existsSync(markerPath), false);
  assert.equal(fs.existsSync(workDir), false);

  // 2. Updating from legacy 2.14.7 (with agents/cmd-verifier.md) to 2.14.8 prunes agents/ cleanly
  const nextZip = packBundleAsZip(collectRepoBundleFiles("2.14.8"), "agy-cmd-v2.14.8");
  const nextSha = sha256Hex(nextZip);
  const updater = createPluginUpdater({
    sidecarDirectory: path.join(root, "sidecars", "panel"),
    pluginsDirectory: pluginsDir,
    checkVersion: async () => ({
      ok: true,
      status: "update",
      currentVersion: "2.14.7",
      latestVersion: "2.14.8",
      releaseTag: "v2.14.8",
      releaseUrl: `https://github.com/${REPO}/releases/tag/v2.14.8`,
      assetName: "agy-cmd-v2.14.8.zip",
      assetUrl: `https://github.com/${REPO}/releases/download/v2.14.8/agy-cmd-v2.14.8.zip`,
      assetSha256: nextSha,
      assetFormat: "zip"
    }),
    downloadOptions: {
      fetchImpl: async () => ({ ok: true, status: 200, headers: new Map(), arrayBuffer: async () => nextZip })
    }
  });
  const res = await updater("2.14.8");
  assert.equal(res.ok, true);
  assert.equal(res.status, "updated");
  assert.equal(fs.existsSync(path.join(root, "agents/cmd-verifier.md")), false);
  assert.equal(fs.existsSync(path.join(root, "agents")), false);

  // 3. macOS (hostOs=19) ZIP symlink entry is rejected as archive error
  const rawZip = Buffer.from(packBundleAsZip(new Map([["link.txt", Buffer.from("target")]])), "binary");
  // Locate Central Directory signature PK\x01\x02 and patch versionMadeBy hostOs=19 + symlink extAttr (0o120777 << 16)
  const cdSig = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
  const cdIdx = rawZip.indexOf(cdSig);
  assert.ok(cdIdx >= 0, "central directory header must exist");
  rawZip.writeUInt16LE((19 << 8) | 20, cdIdx + 4);
  rawZip.writeUInt32LE((0o120777 << 16) >>> 0, cdIdx + 38);
  await assert.rejects(
    () => readReleaseArchive(rawZip),
    (err) => err instanceof UpdateError && err.reason === "archive",
    "macOS hostOs=19 symlink entry must be rejected"
  );
});

test("Issue #2: renderPinnedHooksManifest and self-update emit Mode A pinned hooks.json while preserving Mode B in portable archives", async (t) => {
  const staticHooksBuf = fs.readFileSync(path.join(REPO_ROOT, "hooks.json"));

  // 1. Windows rendering: local absolute paths (ASCII and special chars) are double-quoted, zero node -e
  const safeWinRoot = "C:\\Users\\Admin\\.gemini\\config\\plugins\\agy-cmd";
  const safeWinRendered = renderPinnedHooksManifest(staticHooksBuf, safeWinRoot, { platform: "win32" });
  assert.equal(
    JSON.parse(safeWinRendered.toString("utf8"))["agy-cmd-router"].Stop[0].command,
    `node "${safeWinRoot}\\hooks\\bootstrap.mjs" Stop stop.mjs`
  );
  const winRoot = "C:\\Users\\A&B (测试)'s\\.gemini\\config\\plugins\\agy-cmd";
  const winRendered = renderPinnedHooksManifest(staticHooksBuf, winRoot, { platform: "win32" });
  assert.ok(winRendered.length < 2048);
  const winSpec = JSON.parse(winRendered.toString("utf8"))["agy-cmd-router"];
  assert.equal(
    winSpec.SessionStart[0].command,
    `node "${winRoot}\\hooks\\bootstrap.mjs" SessionStart session-start.mjs`
  );
  assert.equal(
    winSpec.PreToolUse[0].hooks[0].command,
    `node "${winRoot}\\hooks\\bootstrap.mjs" PreToolUse pre-tool-use.mjs`
  );
  assert.equal(
    winSpec.PostToolUse[0].hooks[0].command,
    `node "${winRoot}\\hooks\\bootstrap.mjs" PostToolUse post-tool-use.mjs`
  );
  assert.equal(
    winSpec.PreInvocation[0].command,
    `node "${winRoot}\\hooks\\bootstrap.mjs" PreInvocation pre-invocation.mjs`
  );
  assert.equal(
    winSpec.Stop[0].command,
    `node "${winRoot}\\hooks\\bootstrap.mjs" Stop stop.mjs`
  );

  // 2. Windows unsafe paths (%, !, UNC) fall back untouched to portable Mode B
  for (const unsafeWin of [
    "C:\\Users\\100%dev\\.gemini\\config\\plugins\\agy-cmd",
    "C:\\Users\\wow!dir\\.gemini\\config\\plugins\\agy-cmd",
    "\\\\server\\share\\plugins\\agy-cmd"
  ]) {
    assert.deepEqual(
      renderPinnedHooksManifest(staticHooksBuf, unsafeWin, { platform: "win32" }),
      staticHooksBuf,
      `Unsafe Windows path must fall back to Mode B: ${unsafeWin}`
    );
  }

  // 3. POSIX rendering escapes single quotes cleanly, protects spaces/$, and rejects // or /// paths before join
  const posixRoot = "/Users/Alice O'Neil/$HOME/plugins/agy-cmd";
  const posixRendered = renderPinnedHooksManifest(staticHooksBuf, posixRoot, { platform: "linux" });
  const posixSpec = JSON.parse(posixRendered.toString("utf8"))["agy-cmd-router"];
  assert.equal(
    posixSpec.Stop[0].command,
    "node '/Users/Alice O'\\''Neil/$HOME/plugins/agy-cmd/hooks/bootstrap.mjs' Stop stop.mjs"
  );
  for (const unsafePosix of ["//server/share/plugins/agy-cmd", "///triple/slash/plugins/agy-cmd", "relative/plugins/agy-cmd"]) {
    assert.deepEqual(
      renderPinnedHooksManifest(staticHooksBuf, unsafePosix, { platform: "linux" }),
      staticHooksBuf,
      `Unsafe POSIX path must fall back to Mode B: ${unsafePosix}`
    );
  }

  // 4. prepareReleaseFiles without installedRoot keeps portable Mode B (used by pack-release.mjs)
  const archiveFiles = collectRepoBundleFiles("2.14.9");
  const portableFiles = prepareReleaseFiles(archiveFiles, "2.14.9");
  assert.deepEqual(portableFiles.get("hooks.json"), staticHooksBuf);

  // 5. Full self-update from legacy v2.14.8 layout (no bootstrap.mjs, old hooks.json) installs bootstrap.mjs + Mode A hooks.json
  const tmpBase = makeTmpDir("agy-cmd-issue2-upd-");
  t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));
  const pluginsDir = path.join(tmpBase, "cfg", "plugins");
  const root = path.join(pluginsDir, "agy-cmd");
  const legacyFiles = collectRepoBundleFiles("2.14.8", {
    "hooks/bootstrap.mjs": null,
    "hooks.json": JSON.stringify({
      "agy-cmd-router": {
        SessionStart: [{ type: "command", command: "node -e /\"x/;s0=/hooks/.source;s1=/session-start.mjs/.source//\"", timeout: 5 }],
        PostToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "node -e /\"x/;s0=/hooks/.source;s1=/post-tool-use.mjs/.source//\"", timeout: 5 }] }],
        PreInvocation: [{ type: "command", command: "node -e /\"x/;s0=/hooks/.source;s1=/pre-invocation.mjs/.source//\"", timeout: 5 }],
        Stop: [{ type: "command", command: "node -e /\"x/;s0=/hooks/.source;s1=/stop.mjs/.source//\"", timeout: 5 }]
      }
    })
  });
  writeBundleToDir(root, legacyFiles);

  const nextZip = packBundleAsZip(collectRepoBundleFiles("2.14.9"), "agy-cmd-v2.14.9");
  const nextSha = sha256Hex(nextZip);
  const updater = createPluginUpdater({
    sidecarDirectory: path.join(root, "sidecars", "panel"),
    pluginsDirectory: pluginsDir,
    checkVersion: async () => ({
      ok: true,
      status: "update",
      currentVersion: "2.14.8",
      latestVersion: "2.14.9",
      releaseTag: "v2.14.9",
      releaseUrl: `https://github.com/${REPO}/releases/tag/v2.14.9`,
      assetName: "agy-cmd-v2.14.9.zip",
      assetUrl: `https://github.com/${REPO}/releases/download/v2.14.9/agy-cmd-v2.14.9.zip`,
      assetSha256: nextSha,
      assetFormat: "zip"
    }),
    downloadOptions: {
      fetchImpl: async () => ({ ok: true, status: 200, headers: new Map(), arrayBuffer: async () => nextZip })
    }
  });
  const res = await updater("2.14.9");
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(fs.existsSync(path.join(root, "hooks", "bootstrap.mjs")), true);
  const updatedHooksRaw = fs.readFileSync(path.join(root, "hooks.json"), "utf8");
  assert.equal(updatedHooksRaw.includes("node -e"), false, "self-updated hooks.json must use pinned Mode A");
  assert.ok(Buffer.byteLength(updatedHooksRaw, "utf8") < 2048);
  const canonicalBoot = path.join(await fs.promises.realpath(root), "hooks", "bootstrap.mjs");
  const updatedSpec = JSON.parse(updatedHooksRaw)["agy-cmd-router"];
  assert.ok(
    updatedSpec.Stop[0].command.includes(canonicalBoot),
    `Expected pinned bootstrap path ${canonicalBoot}, got ${updatedSpec.Stop[0].command}`
  );
});

test("Review v2.14.8 #2: silent auto-update strictly binds eligibility and pre-install re-check to Ed25519 signature", async (t) => {
  resetUpdateRuntimeFlags();
  const tmpBase = makeTmpDir("agy-cmd-r2-sig-");
  const stateDir = makeTmpDir("agy-cmd-r2-state-");
  t.after(() => {
    resetUpdateRuntimeFlags();
    fs.rmSync(tmpBase, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString("utf8");
  const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString("utf8");
  const testKeys = { "test-key-r2": pubPem };

  const pluginsDir = path.join(tmpBase, "cfg", "plugins");
  const root = path.join(pluginsDir, "agy-cmd");
  writeBundleToDir(root, collectRepoBundleFiles("2.14.8"));
  const nextZip = packBundleAsZip(collectRepoBundleFiles("2.14.9"), "agy-cmd-v2.14.9");
  const nextSha = sha256Hex(nextZip);
  const assetUrl = `https://github.com/${REPO}/releases/download/v2.14.9/agy-cmd-v2.14.9.zip`;
  const signedManifest = signReleaseManifest(
    {
      version: "2.14.9",
      tag: "v2.14.9",
      publishedAt: "2026-12-06T00:00:00Z",
      assetName: "agy-cmd-v2.14.9.zip",
      assetUrl,
      assetSha256: nextSha,
      assetFormat: "zip"
    },
    privPem,
    { keyId: "test-key-r2" }
  );

  // 1. Static manifest fails -> GitHub Releases API fallback returns SHA-256 asset WITHOUT Ed25519 signature
  const fallbackChecker = createVersionChecker({
    getCurrentVersion: () => "2.14.8",
    useStaticManifest: true,
    manifestPublicKeys: testKeys,
    fetchImpl: async (url) => {
      if (url === LATEST_RELEASE_API) {
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          json: async () => ({
            tag_name: "v2.14.9",
            published_at: "2026-12-06T00:00:00Z",
            assets: [
              {
                name: "agy-cmd-v2.14.9.zip",
                browser_download_url: assetUrl,
                digest: `sha256:${nextSha}`
              }
            ]
          })
        };
      }
      return { ok: false, status: 503, headers: new Map() };
    }
  });
  const unsignedRelease = await fallbackChecker("manual", { fresh: true, source: "official", lang: "en" });
  assert.equal(unsignedRelease.status, "update", "unsigned API fallback still shows available version");
  assert.equal(unsignedRelease.assetSha256, nextSha);
  assert.equal(unsignedRelease.manifestVerified, false);

  const unsignedElig = evaluateAutoInstallEligibility({
    release: unsignedRelease,
    currentVersion: "2.14.8",
    publicKeys: testKeys
  });
  assert.equal(unsignedElig.eligible, false);
  assert.equal(unsignedElig.skipReason, "unverifiedSignature");

  updateSettings(stateDir, { autoUpdateCheck: true, autoUpdateInstall: true });
  let downloadHits = 0;
  const fallbackUpdater = createPluginUpdater({
    sidecarDirectory: path.join(root, "sidecars", "panel"),
    pluginsDirectory: pluginsDir,
    manifestPublicKeys: testKeys,
    checkVersion: fallbackChecker,
    downloadOptions: {
      fetchImpl: async () => {
        downloadHits += 1;
        return { ok: true, status: 200, headers: new Map(), arrayBuffer: async () => nextZip };
      }
    }
  });
  const skippedCycle = await runAutoUpdateCycle({
    stateDir,
    checker: fallbackChecker,
    updater: fallbackUpdater,
    manifestPublicKeys: testKeys,
    currentVersion: "2.14.8",
    env: {}
  });
  assert.equal(skippedCycle.action, "checked");
  assert.equal(skippedCycle.autoInstallSkipped, "unverifiedSignature");
  assert.equal(downloadHits, 0);
  assert.equal(readLocalVersion(root), "2.14.8");

  // 2. Signed manifest passes eligibility, but pre-install fresh re-check falls back to unsigned API -> must refuse before download
  let checkCount = 0;
  const downgradeChecker = createVersionChecker({
    getCurrentVersion: () => "2.14.8",
    useStaticManifest: true,
    manifestPublicKeys: testKeys,
    fetchImpl: async (url) => {
      if (url === LATEST_RELEASE_API) {
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          json: async () => ({
            tag_name: "v2.14.9",
            published_at: "2026-12-06T00:00:00Z",
            assets: [
              {
                name: "agy-cmd-v2.14.9.zip",
                browser_download_url: assetUrl,
                digest: `sha256:${nextSha}`
              }
            ]
          })
        };
      }
      if (checkCount === 0) {
        checkCount += 1;
        return { ok: true, status: 200, headers: new Map(), json: async () => signedManifest };
      }
      return { ok: false, status: 503, headers: new Map() };
    }
  });
  const downgradeUpdater = createPluginUpdater({
    sidecarDirectory: path.join(root, "sidecars", "panel"),
    pluginsDirectory: pluginsDir,
    manifestPublicKeys: testKeys,
    checkVersion: downgradeChecker,
    downloadOptions: {
      fetchImpl: async () => {
        downloadHits += 1;
        return { ok: true, status: 200, headers: new Map(), arrayBuffer: async () => nextZip };
      }
    }
  });
  const downgradedCycle = await runAutoUpdateCycle({
    stateDir,
    checker: downgradeChecker,
    updater: downgradeUpdater,
    manifestPublicKeys: testKeys,
    currentVersion: "2.14.8",
    env: {}
  });
  assert.equal(downgradedCycle.action, "failed");
  assert.equal(downgradedCycle.result?.reason, "unverifiedSignature");
  assert.equal(downloadHits, 0);
  assert.equal(readLocalVersion(root), "2.14.8");
  assert.equal(readSettings(stateDir).autoUpdateState.failedVersion, "", "transient unsigned fallback must not permanently trip circuit breaker");

  // 3. Valid Ed25519 signature on both initial check and pre-install re-check installs silently
  const signedChecker = createVersionChecker({
    getCurrentVersion: () => "2.14.8",
    useStaticManifest: true,
    manifestPublicKeys: testKeys,
    fetchImpl: async (url) => {
      if (url.endsWith("latest.json")) {
        return { ok: true, status: 200, headers: new Map(), json: async () => signedManifest };
      }
      throw new Error(`unexpected fallback url: ${url}`);
    }
  });
  const signedUpdater = createPluginUpdater({
    sidecarDirectory: path.join(root, "sidecars", "panel"),
    pluginsDirectory: pluginsDir,
    manifestPublicKeys: testKeys,
    checkVersion: signedChecker,
    downloadOptions: {
      fetchImpl: async () => {
        downloadHits += 1;
        return { ok: true, status: 200, headers: new Map(), arrayBuffer: async () => nextZip };
      }
    }
  });
  const okCycle = await runAutoUpdateCycle({
    stateDir,
    checker: signedChecker,
    updater: signedUpdater,
    manifestPublicKeys: testKeys,
    currentVersion: "2.14.8",
    env: {}
  });
  assert.equal(okCycle.action, "updated");
  assert.equal(okCycle.result?.version, "2.14.9");
  assert.equal(downloadHits, 1);
  assert.equal(readLocalVersion(root), "2.14.9");
});

test("Review v2.14.8 #5: committed transaction A cannot delete concurrent transaction B recovery marker under shared lock", async (t) => {
  const tmpBase = makeTmpDir("agy-cmd-r5-race-");
  t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));
  const pluginsDir = path.join(tmpBase, "cfg", "plugins");
  const root = path.join(pluginsDir, "agy-cmd");
  writeBundleToDir(root, collectRepoBundleFiles("2.14.8"));
  const zip249 = packBundleAsZip(collectRepoBundleFiles("2.14.9"), "agy-cmd-v2.14.9");
  const sha249 = sha256Hex(zip249);
  const markerPath = path.join(root, UPDATE_MARKER_NAME);

  const workDirBName = ".agy-cmd-update-txb";
  const workDirB = path.join(pluginsDir, workDirBName);
  const tokenB = "bbbbccccddddeeee";
  let bInjected = false;

  const updaterA = createPluginUpdater({
    sidecarDirectory: path.join(root, "sidecars", "panel"),
    pluginsDirectory: pluginsDir,
    checkVersion: async () => ({
      ok: true,
      status: "update",
      currentVersion: "2.14.8",
      latestVersion: "2.14.9",
      releaseTag: "v2.14.9",
      releaseUrl: `https://github.com/${REPO}/releases/tag/v2.14.9`,
      assetName: "agy-cmd-v2.14.9.zip",
      assetUrl: `https://github.com/${REPO}/releases/download/v2.14.9/agy-cmd-v2.14.9.zip`,
      assetSha256: sha249,
      assetFormat: "zip"
    }),
    downloadOptions: {
      fetchImpl: async () => ({ ok: true, status: 200, headers: new Map(), arrayBuffer: async () => zip249 })
    },
    markerOptions: {
      beforeCommitCleanup: async () => {
        // Transaction B reclaims A's committed marker and begins replacing (then interrupts)
        const reclaimed = await recoverInterruptedUpdate(root, { markerOptions: { isPidAlive: () => true } });
        assert.equal(reclaimed.status, "cleaned_committed");
        const targetRel = "hooks/lib/state.mjs";
        const origContent = fs.readFileSync(path.join(root, targetRel), "utf8");
        fs.mkdirSync(path.join(workDirB, "next"), { recursive: true });
        fs.mkdirSync(path.join(workDirB, "backup", "prev", "hooks", "lib"), { recursive: true });
        fs.writeFileSync(path.join(workDirB, "backup", "prev", targetRel), origContent, "utf8");
        fs.writeFileSync(path.join(root, targetRel), "// half-written by tx B\n", "utf8");
        fs.writeFileSync(
          path.join(workDirB, UPDATE_JOURNAL_NAME),
          JSON.stringify({
            schemaVersion: 2,
            token: tokenB,
            source: "sidecar",
            previousVersion: "2.14.9",
            targetVersion: "2.15.0",
            freshInstall: false,
            orderedInstall: [targetRel],
            preexistingPaths: [targetRel],
            obsoleteFiles: []
          }) + "\n"
        );
        fs.writeFileSync(
          markerPath,
          JSON.stringify({
            schemaVersion: 2,
            pid: 99999999,
            token: tokenB,
            source: "sidecar",
            startedAt: Date.now() - 1000,
            previousVersion: "2.14.9",
            targetVersion: "2.15.0",
            workDirName: workDirBName,
            journalFile: UPDATE_JOURNAL_NAME,
            phase: "replacing"
          }) + "\n"
        );
        bInjected = true;
      }
    }
  });

  const resA = await updaterA("2.14.9");
  assert.equal(resA.status, "updated");
  assert.equal(bInjected, true);
  assert.equal(fs.existsSync(markerPath), true, "Transaction A must NOT delete Transaction B's marker");
  const survivingMarker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
  assert.equal(survivingMarker.token, tokenB);

  const recB = await recoverInterruptedUpdate(root, { markerOptions: { isPidAlive: () => false } });
  assert.equal(recB.status, "recovered");
  assert.equal(fs.readFileSync(path.join(root, "hooks/lib/state.mjs"), "utf8").includes("half-written by tx B"), false);
  assert.equal(fs.existsSync(markerPath), false);
});

test("Review v2.14.8 #9: switching update source during an in-flight auto-check does not reuse old-source request or poison cache", async () => {
  const { LATEST_MANIFEST_JSDELIVR_URL, LATEST_MANIFEST_RAW_URL } = await import(
    "../sidecars/panel/version-check.mjs"
  );
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString("utf8");
  const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString("utf8");
  const testKeys = { "test-key-r9": pubPem };

  const mkSigned = (ver) =>
    signReleaseManifest(
      {
        version: ver,
        tag: `v${ver}`,
        publishedAt: "2026-12-06T00:00:00Z",
        assetName: `agy-cmd-v${ver}.zip`,
        assetUrl: `https://github.com/${REPO}/releases/download/v${ver}/agy-cmd-v${ver}.zip`,
        assetSha256: "d".repeat(64),
        assetFormat: "zip"
      },
      privPem,
      { keyId: "test-key-r9" }
    );

  let resolveCn;
  const cnPending = new Promise((resolve) => {
    resolveCn = resolve;
  });
  const fetchedUrls = [];
  const checker = createVersionChecker({
    getCurrentVersion: () => "2.14.8",
    useStaticManifest: true,
    manifestPublicKeys: testKeys,
    fetchImpl: async (url) => {
      fetchedUrls.push(url);
      if (url === LATEST_MANIFEST_JSDELIVR_URL) {
        await cnPending;
        return { ok: true, status: 200, headers: new Map(), json: async () => mkSigned("2.14.9") };
      }
      if (url === LATEST_MANIFEST_RAW_URL) {
        return { ok: true, status: 200, headers: new Map(), json: async () => mkSigned("2.15.0") };
      }
      return { ok: false, status: 404, headers: new Map() };
    }
  });

  // Start slow CN auto-check (still in flight)
  const cnAutoPromise = checker("auto", { source: "cn", lang: "zh" });
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(fetchedUrls, [LATEST_MANIFEST_JSDELIVR_URL]);

  // Switch to official and trigger manual fresh refresh while CN is still pending
  const officialRes = await Promise.race([
    checker("manual", { fresh: true, source: "official", lang: "en" }),
    new Promise((_, reject) => setTimeout(() => reject(new Error("manual official refresh stalled on in-flight CN request")), 400))
  ]);
  assert.equal(officialRes.status, "update");
  assert.equal(officialRes.latestVersion, "2.15.0", "must receive official result rather than hanging on CN request");
  assert.equal(fetchedUrls.includes(LATEST_MANIFEST_RAW_URL), true, "must fetch official source URL");

  // Complete delayed CN request afterwards; must NOT poison official cache
  resolveCn();
  const cnRes = await cnAutoPromise;
  assert.equal(cnRes.latestVersion, "2.14.9");

  const officialCached = await checker("manual", { fresh: false, source: "official", lang: "en" });
  assert.equal(officialCached.latestVersion, "2.15.0", "delayed CN completion must not overwrite official cache");
});

test("Review v2.14.8 #8: unpacked release ZIP runs pure-Node npm test cleanly without repo scripts/ or Python on PATH", async (t) => {
  const packScript = path.join(REPO_ROOT, "scripts/pack-release.mjs");
  if (process.env.AGY_CMD_SKIP_PACK_SMOKE === "1" || !fs.existsSync(packScript)) {
    t.skip("pack-and-extract smoke runs from source repository only");
    return;
  }
  const { spawnSync } = await import("node:child_process");
  const { packRelease } = await import("../scripts/pack-release.mjs");
  const tmp = makeTmpDir("agy-cmd-r8-zip-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const outDir = path.join(tmp, "out");
  const summary = await packRelease({ repoRoot: REPO_ROOT, outDir });
  const zipBuf = fs.readFileSync(summary.zipPath);
  const extracted = await readReleaseArchive(zipBuf);
  assert.equal(extracted.has("test/setup-cli.test.mjs"), true, "ZIP must bundle test/setup-cli.test.mjs");
  assert.equal(extracted.has("skills/agy-cmd/scripts/setup-auto-router.mjs"), true, "ZIP must bundle pure-Node CLI");
  assert.equal(extracted.has("skills/agy-cmd/scripts/setup_auto_router.py"), true, "ZIP must keep .py compat shim");
  assert.equal([...extracted.keys()].some((k) => k.startsWith("scripts/")), false, "ZIP must exclude scripts/");

  const extractedRoot = path.join(tmp, "extracted", `agy-cmd-v${summary.version}`);
  writeBundleToDir(extractedRoot, extracted);

  // Strip Python from PATH so unpacked ZIP test suite proves zero Python runtime dependency
  const nodeDir = path.dirname(process.execPath);
  const safePathDirs = [nodeDir];
  if (process.platform === "win32") {
    const sysRoot = process.env.SystemRoot || "C:\\Windows";
    safePathDirs.push(path.join(sysRoot, "System32"));
  } else {
    safePathDirs.push("/bin", "/usr/bin");
  }
  const childEnv = { ...process.env, AGY_CMD_SKIP_PACK_SMOKE: "1" };
  delete childEnv.NODE_TEST_CONTEXT;
  delete childEnv.PATH;
  delete childEnv.Path;
  const joinedPath = safePathDirs.join(path.delimiter);
  childEnv.PATH = joinedPath;
  if (process.platform === "win32") childEnv.Path = joinedPath;

  const res =
    process.platform === "win32"
      ? spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", "npm test"], {
          cwd: extractedRoot,
          encoding: "utf8",
          windowsHide: true,
          timeout: 180_000,
          env: childEnv
        })
      : spawnSync("npm", ["test"], {
          cwd: extractedRoot,
          encoding: "utf8",
          windowsHide: true,
          timeout: 180_000,
          env: childEnv
        });
  const combined = `${res.stdout || ""}\n${res.stderr || ""}`;
  assert.equal(res.status, 0, `Unpacked release ZIP npm test failed:\n${combined}`);
  assert.match(combined, /pass \d+/, "Node test runner must execute and pass inside unpacked ZIP");
  assert.match(combined, /fail 0/, "Node test runner must report 0 failures inside unpacked ZIP");
});

test("createPluginUpdater releaseChanged attaches verified latestRelease (newer version / changed asset) or alreadyCurrent", async (t) => {
  const tmp = makeTmpDir("agy-cmd-rc-payload-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const installedRoot = path.join(tmp, "plugins", "agy-cmd");
  writeBundleToDir(installedRoot, collectRepoBundleFiles("2.14.10"));
  const sidecarDir = path.join(installedRoot, "sidecars", "panel");

  const sha11 = "1".repeat(64);
  const sha12 = "2".repeat(64);
  const sha11Alt = "3".repeat(64);

  // 1. Newer version live -> attaches latestRelease with verified asset metadata
  let freshRelease = attachTestManifestSignature({
    ok: true,
    status: "update",
    currentVersion: "2.14.10",
    latestVersion: "2.14.12",
    releaseTag: "v2.14.12",
    releaseUrl: `${RELEASES_URL}/tag/v2.14.12`,
    publishedAt: "2026-12-06T08:00:00Z",
    assetName: "agy-cmd-v2.14.12.zip",
    assetUrl: `https://github.com/${REPO}/releases/download/v2.14.12/agy-cmd-v2.14.12.zip`,
    assetSha256: sha12,
    assetFormat: "zip"
  });
  const updater = createPluginUpdater({
    sidecarDirectory: sidecarDir,
    pluginsDirectory: path.join(tmp, "plugins"),
    manifestPublicKeys: TEST_MANIFEST_PUBLIC_KEYS,
    checkVersion: async () => freshRelease
  });

  const resNewer = await updater("2.14.11", {
    expectedAsset: {
      assetName: "agy-cmd-v2.14.11.zip",
      assetUrl: `https://github.com/${REPO}/releases/download/v2.14.11/agy-cmd-v2.14.11.zip`,
      assetSha256: sha11
    }
  });
  assert.equal(resNewer.ok, false);
  assert.equal(resNewer.reason, "releaseChanged");
  assert.equal(resNewer.diagnostics?.step, "verify-release");
  assert.deepEqual(resNewer.latestRelease, {
    currentVersion: "2.14.10",
    latestVersion: "2.14.12",
    releaseTag: "v2.14.12",
    releaseUrl: `${RELEASES_URL}/tag/v2.14.12`,
    publishedAt: "2026-12-06T08:00:00Z",
    assetName: "agy-cmd-v2.14.12.zip",
    assetUrl: `https://github.com/${REPO}/releases/download/v2.14.12/agy-cmd-v2.14.12.zip`,
    assetSha256: sha12
  });

  // 2. Same version with refreshed SHA-256 asset -> attaches latestRelease with new digest
  freshRelease = attachTestManifestSignature({
    ok: true,
    status: "update",
    currentVersion: "2.14.10",
    latestVersion: "2.14.11",
    releaseTag: "v2.14.11",
    releaseUrl: `${RELEASES_URL}/tag/v2.14.11`,
    assetName: "agy-cmd-v2.14.11.zip",
    assetUrl: `https://github.com/${REPO}/releases/download/v2.14.11/agy-cmd-v2.14.11.zip`,
    assetSha256: sha11Alt,
    assetFormat: "zip"
  });
  const resAssetChanged = await updater("2.14.11", {
    expectedAsset: {
      assetName: "agy-cmd-v2.14.11.zip",
      assetUrl: `https://github.com/${REPO}/releases/download/v2.14.11/agy-cmd-v2.14.11.zip`,
      assetSha256: sha11
    }
  });
  assert.equal(resAssetChanged.ok, false);
  assert.equal(resAssetChanged.reason, "releaseChanged");
  assert.equal(resAssetChanged.latestRelease?.latestVersion, "2.14.11");
  assert.equal(resAssetChanged.latestRelease?.assetSha256, sha11Alt);

  // 3. Same version with inconsistent assetName vs assetUrl -> releaseChanged without invalid latestRelease
  freshRelease = {
    ok: true,
    status: "update",
    currentVersion: "2.14.10",
    latestVersion: "2.14.11",
    releaseTag: "v2.14.11",
    releaseUrl: `${RELEASES_URL}/tag/v2.14.11`,
    assetName: "agy-cmd-2.14.11.zip",
    assetUrl: `https://github.com/${REPO}/releases/download/v2.14.11/agy-cmd-v2.14.11.zip`,
    assetSha256: sha11
  };
  const resInconsistentAsset = await updater("2.14.11", {
    expectedAsset: {
      assetName: "agy-cmd-v2.14.11.zip",
      assetUrl: `https://github.com/${REPO}/releases/download/v2.14.11/agy-cmd-v2.14.11.zip`,
      assetSha256: sha11
    }
  });
  assert.equal(resInconsistentAsset.ok, false);
  assert.equal(resInconsistentAsset.reason, "releaseChanged");
  assert.equal(resInconsistentAsset.latestRelease, undefined);

  // 4. Already up-to-date -> attaches alreadyCurrent: true + currentVersion
  freshRelease = {
    ok: true,
    status: "current",
    currentVersion: "2.14.10",
    latestVersion: "2.14.10",
    releaseTag: "v2.14.10",
    releaseUrl: `${RELEASES_URL}/tag/v2.14.10`
  };
  const resCurrent = await updater("2.14.11");
  assert.equal(resCurrent.ok, false);
  assert.equal(resCurrent.reason, "releaseChanged");
  assert.equal(resCurrent.alreadyCurrent, true);
  assert.equal(resCurrent.currentVersion, "2.14.10");

  // 5. requireManifestSignature: true with unsigned newer release -> does not attach unsigned latestRelease
  freshRelease = {
    ok: true,
    status: "update",
    currentVersion: "2.14.10",
    latestVersion: "2.14.12",
    releaseTag: "v2.14.12",
    releaseUrl: `${RELEASES_URL}/tag/v2.14.12`,
    assetName: "agy-cmd-v2.14.12.zip",
    assetUrl: `https://github.com/${REPO}/releases/download/v2.14.12/agy-cmd-v2.14.12.zip`,
    assetSha256: sha12
  };
  const resUnsignedAuto = await updater("2.14.11", { requireManifestSignature: true });
  assert.equal(resUnsignedAuto.ok, false);
  assert.equal(resUnsignedAuto.reason, "releaseChanged");
  assert.equal(resUnsignedAuto.latestRelease, undefined);
});

test("Sidecar UI index.html: releaseChanged in-place refresh (newer version, updated asset, alreadyCurrent, legacy fallback) and update-source linked recheck", async () => {
  const htmlSource = renderPanelHtml("vm-rc-csrf");
  const scriptBlocks = [...htmlSource.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
  const mainScript = scriptBlocks[scriptBlocks.length - 1][1];

  const elements = new Map();
  const makeEl = (id, attrs = {}) => {
    const listeners = new Map();
    const attrMap = new Map(Object.entries(attrs));
    const initiallyHidden =
      id === "version-update-banner" ||
      id === "version-check-dot" ||
      id === "version-detail-text" ||
      id === "version-update-btn" ||
      id === "version-release-link" ||
      id === "onboard-card" ||
      id === "star-milestone-banner";
    return {
      id,
      open: id === "update-source-fold",
      hidden: initiallyHidden,
      value: id === "inp-max" ? "3" : "",
      checked: id === "chk-auto-update-check",
      disabled: false,
      textContent: "",
      href: "",
      style: { getPropertyValue: () => "" },
      dataset: {},
      classList: {
        _s: new Set(initiallyHidden ? ["hidden"] : []),
        add(c) {
          this._s.add(c);
        },
        remove(c) {
          this._s.delete(c);
        },
        toggle(c, force) {
          const on = force === undefined ? !this._s.has(c) : Boolean(force);
          if (on) this._s.add(c);
          else this._s.delete(c);
          return on;
        },
        contains(c) {
          return this._s.has(c);
        }
      },
      getAttribute(k) {
        return attrMap.has(k) ? attrMap.get(k) : null;
      },
      setAttribute(k, v) {
        attrMap.set(k, String(v));
      },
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
  const sourceBtns = ["auto", "official", "cn"].map((src) =>
    makeEl(`src-${src}`, { "data-update-source": src })
  );
  const verPill = { textContent: "v2.14.10" };
  const requests = [];
  let savedUpdateSource = "auto";
  let failSettingsSave = false;
  let stateVersion = "2.14.10";

  const sha11 = "a".repeat(64);
  const sha12 = "b".repeat(64);
  const sha12Alt = "c".repeat(64);
  const sha13 = "d".repeat(64);
  let versionReply = {
    ok: true,
    status: "update",
    currentVersion: "2.14.10",
    latestVersion: "2.14.11",
    releaseTag: "v2.14.11",
    releaseUrl: `${RELEASES_URL}/tag/v2.14.11`,
    assetName: "agy-cmd-v2.14.11.zip",
    assetUrl: `https://github.com/${REPO}/releases/download/v2.14.11/agy-cmd-v2.14.11.zip`,
    assetSha256: sha11
  };
  let updateReplyHandler = () => ({ ok: false, status: "error", reason: "releaseChanged" });

  const makeStatePayload = () => ({
    ok: true,
    version: stateVersion,
    settings: {
      version: 3,
      planTier: "free",
      boostEnabled: false,
      autoRetryMode: "count",
      autoRetryMax: 3,
      autoRetryScope: "smart",
      freeFallbackEnabled: true,
      planFallbackEnabled: true,
      autoUpdateCheck: true,
      updateSource: savedUpdateSource,
      configuredByUser: true,
      onboardingShown: true,
      stats: { totalAutoRetries: 0 },
      starPrompt: { state: "pending", shouldShow: false }
    },
    summaryZh: "最多重试 3 次",
    boostStatusZh: "免费版安全模式",
    deliveryGateStatusZh: "交付测试门禁：关闭"
  });

  const mockFetch = async (urlPath, opts = {}) => {
    const body = JSON.parse(opts.body || "{}");
    requests.push({ urlPath, body, sourceAtCall: savedUpdateSource });
    const mk = (obj, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => structuredClone(obj)
    });
    if (urlPath === "/api/state") return mk(makeStatePayload());
    if (urlPath === "/api/settings") {
      if (failSettingsSave) {
        return mk({ ok: false, error: "simulated settings write failure" }, 503);
      }
      if ("updateSource" in body) savedUpdateSource = body.updateSource;
      return mk(makeStatePayload());
    }
    if (urlPath === VERSION_ROUTE) return mk(versionReply);
    if (urlPath === UPDATE_ROUTE) return mk(updateReplyHandler(body));
    return mk({ ok: true });
  };

  const sandbox = {
    window: {
      location: { reload() {} },
      addEventListener() {},
      fetch: mockFetch,
      sidecar: { conversationId: "conv-rc", fetch: mockFetch }
    },
    document: {
      hidden: false,
      activeElement: null,
      documentElement: { style: { getPropertyValue: () => "" }, setAttribute() {} },
      getElementById: getEl,
      querySelectorAll: (sel) => {
        if (sel === ".ver-pill") return [verPill];
        if (sel === "[data-update-source]") return sourceBtns;
        return [];
      }
    },
    navigator: {},
    Intl,
    requestAnimationFrame: (fn) => fn(),
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {}
  };

  vm.createContext(sandbox);
  vm.runInContext(mainScript, sandbox);
  await new Promise((r) => setTimeout(r, 15));

  // 1. Switching update source while banner is closed folds menu & saves setting silently without /api/version
  getEl("update-source-fold").open = true;
  await sourceBtns[1].trigger("click"); // official
  assert.equal(getEl("update-source-fold").open, false);
  assert.equal(savedUpdateSource, "official");
  assert.equal(requests.filter((r) => r.urlPath === VERSION_ROUTE).length, 0);

  // 2. Open banner via direct fresh Check Update, then dismiss banner -> switching source MUST stay silent
  await getEl("version-check-btn").trigger("click");
  assert.equal(getEl("version-update-banner").dataset.state, "available");
  assert.equal(getEl("version-check-label").textContent, "检查更新");

  await getEl("version-dismiss-btn").trigger("click");
  assert.equal(getEl("version-update-banner").hidden, true);
  assert.equal(getEl("version-update-banner").dataset.state, "");
  const verCountBeforeDismissedSwitch = requests.filter((r) => r.urlPath === VERSION_ROUTE).length;
  getEl("update-source-fold").open = true;
  await sourceBtns[0].trigger("click"); // auto
  assert.equal(getEl("update-source-fold").open, false);
  assert.equal(savedUpdateSource, "auto");
  assert.equal(
    requests.filter((r) => r.urlPath === VERSION_ROUTE).length,
    verCountBeforeDismissedSwitch,
    "switching update source after dismissing banner must remain silent"
  );
  assert.equal(getEl("version-update-banner").hidden, true);

  // 2b. Re-open banner via Check Update -> if /api/settings fails, no /api/version is fired; on success, saves first then fresh rechecks
  await getEl("version-check-btn").trigger("click");
  assert.equal(getEl("version-update-banner").dataset.state, "available");

  failSettingsSave = true;
  const verCountBeforeFailedSave = requests.filter((r) => r.urlPath === VERSION_ROUTE).length;
  await sourceBtns[1].trigger("click"); // official (fails save)
  assert.equal(
    requests.filter((r) => r.urlPath === VERSION_ROUTE).length,
    verCountBeforeFailedSave,
    "failed updateSource save must not fire /api/version"
  );
  failSettingsSave = false;

  getEl("update-source-fold").open = true;
  const reqIdxBeforeSwitch = requests.length;
  await sourceBtns[2].trigger("click"); // cn
  assert.equal(getEl("update-source-fold").open, false);
  const switchCalls = requests.slice(reqIdxBeforeSwitch);
  assert.equal(switchCalls[0].urlPath, "/api/settings");
  assert.equal(switchCalls[0].body.updateSource, "cn");
  assert.equal(switchCalls[1].urlPath, VERSION_ROUTE);
  assert.deepEqual(switchCalls[1].body, { mode: "manual", fresh: true });
  assert.equal(switchCalls[1].sourceAtCall, "cn", "/api/version must run only after updateSource persists");

  // 3. releaseChanged carrying newer version latestRelease -> refreshes banner in-place for one-click confirm
  updateReplyHandler = (body) => {
    assert.equal(body.version, "2.14.11");
    assert.equal(body.assetSha256, sha11);
    return {
      ok: false,
      status: "error",
      reason: "releaseChanged",
      diagnostics: { step: "verify-release" },
      latestRelease: {
        currentVersion: "2.14.10",
        latestVersion: "2.14.12",
        releaseTag: "v2.14.12",
        releaseUrl: `${RELEASES_URL}/tag/v2.14.12`,
        assetName: "agy-cmd-v2.14.12.zip",
        assetUrl: `https://github.com/${REPO}/releases/download/v2.14.12/agy-cmd-v2.14.12.zip`,
        assetSha256: sha12
      }
    };
  };
  await getEl("version-update-btn").trigger("click");
  assert.equal(getEl("version-update-banner").dataset.state, "available");
  assert.match(getEl("version-status-text").textContent, /v2\.14\.12/);
  assert.match(getEl("version-detail-text").textContent, /线上已发布更新版本 v2\.14\.12/);
  assert.match(getEl("version-detail-text").textContent, new RegExp(sha12));
  assert.equal(getEl("version-update-btn").textContent, "立即更新");

  // 4. Same-version asset digest refresh -> updates detail text in-place and submits refreshed digest next click
  updateReplyHandler = (body) => {
    assert.equal(body.version, "2.14.12");
    assert.equal(body.assetSha256, sha12);
    return {
      ok: false,
      status: "error",
      reason: "releaseChanged",
      diagnostics: { step: "verify-release" },
      latestRelease: {
        currentVersion: "2.14.10",
        latestVersion: "2.14.12",
        releaseTag: "v2.14.12",
        releaseUrl: `${RELEASES_URL}/tag/v2.14.12`,
        assetName: "agy-cmd-v2.14.12.zip",
        assetUrl: `https://github.com/${REPO}/releases/download/v2.14.12/agy-cmd-v2.14.12.zip`,
        assetSha256: sha12Alt
      }
    };
  };
  await getEl("version-update-btn").trigger("click");
  assert.equal(getEl("version-update-banner").dataset.state, "available");
  assert.match(getEl("version-detail-text").textContent, /发行资产摘要已更新/);
  assert.match(getEl("version-detail-text").textContent, new RegExp(sha12Alt));

  updateReplyHandler = (body) => {
    assert.equal(body.version, "2.14.12");
    assert.equal(body.assetSha256, sha12Alt);
    stateVersion = "2.14.12";
    return {
      ok: true,
      status: "updated",
      previousVersion: "2.14.10",
      version: "2.14.12",
      releaseTag: "v2.14.12",
      releaseUrl: `${RELEASES_URL}/tag/v2.14.12`,
      verifiedAssetName: "agy-cmd-v2.14.12.zip",
      verifiedSha256: sha12Alt
    };
  };
  await getEl("version-update-btn").trigger("click");
  assert.equal(getEl("version-update-banner").dataset.state, "updated");
  assert.equal(verPill.textContent, "v2.14.12");

  // 5. releaseChanged with alreadyCurrent transitions cleanly to state="current"
  versionReply = {
    ok: true,
    status: "update",
    currentVersion: "2.14.12",
    latestVersion: "2.14.13",
    releaseTag: "v2.14.13",
    releaseUrl: `${RELEASES_URL}/tag/v2.14.13`,
    assetName: "agy-cmd-v2.14.13.zip",
    assetUrl: `https://github.com/${REPO}/releases/download/v2.14.13/agy-cmd-v2.14.13.zip`,
    assetSha256: sha13
  };
  await getEl("version-check-btn").trigger("click");
  assert.equal(getEl("version-update-banner").dataset.state, "available");
  updateReplyHandler = () => ({
    ok: false,
    status: "error",
    reason: "releaseChanged",
    alreadyCurrent: true,
    currentVersion: "2.14.12"
  });
  await getEl("version-update-btn").trigger("click");
  assert.equal(getEl("version-update-banner").dataset.state, "current");
  assert.match(getEl("version-status-text").textContent, /v2\.14\.12/);

  // 6. Legacy plain releaseChanged clears stale target & Retry runs fresh /api/version instead of stale /api/update
  await getEl("version-check-btn").trigger("click");
  updateReplyHandler = () => ({ ok: false, status: "error", reason: "releaseChanged" });
  await getEl("version-update-btn").trigger("click");
  assert.equal(getEl("version-update-banner").dataset.state, "error");
  assert.equal(getEl("version-check-btn").classList.contains("has-update"), false);
  assert.equal(getEl("version-check-dot").hidden, true);
  assert.equal(getEl("version-check-label").textContent, "检查更新");
  const updateCallsBeforeRetry = requests.filter((r) => r.urlPath === UPDATE_ROUTE).length;
  const versionCallsBeforeRetry = requests.filter((r) => r.urlPath === VERSION_ROUTE).length;
  await getEl("version-update-btn").trigger("click");
  assert.equal(requests.filter((r) => r.urlPath === UPDATE_ROUTE).length, updateCallsBeforeRetry);
  assert.equal(requests.filter((r) => r.urlPath === VERSION_ROUTE).length, versionCallsBeforeRetry + 1);
  assert.deepEqual(requests.at(-1).body, { mode: "manual", fresh: true });

  // 7. releaseChanged carrying latestRelease without verified asset falls back to noVerifiedAsset + 重新检查
  updateReplyHandler = () => ({
    ok: false,
    status: "error",
    reason: "releaseChanged",
    latestRelease: {
      currentVersion: "2.14.12",
      latestVersion: "2.14.14",
      releaseTag: "v2.14.14",
      releaseUrl: `${RELEASES_URL}/tag/v2.14.14`
    }
  });
  await getEl("version-update-btn").trigger("click");
  assert.equal(getEl("version-update-banner").dataset.state, "available");
  assert.equal(getEl("version-update-btn").textContent, "重新检查");
  assert.match(getEl("version-detail-text").textContent, /缺少带 SHA-256 摘要/);
});

test("Review v2.14.12 regressions: prerelease/mismatched releaseChanged, autoUpdateCycle installDisabled skip & mid-flight abort", async (t) => {
  const tmp = makeTmpDir("agy-cmd-v21412-reg-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const installedRoot = path.join(tmp, "plugins", "agy-cmd");
  const sidecarDir = path.join(installedRoot, "sidecars", "panel");
  fs.mkdirSync(sidecarDir, { recursive: true });
  fs.writeFileSync(path.join(installedRoot, "plugin.json"), JSON.stringify({ name: "agy-cmd", version: "2.14.12" }));
  fs.writeFileSync(path.join(sidecarDir, "sidecar.json"), JSON.stringify({ command: "node", args: ["server.mjs"] }));

  // 1. Prerelease or mismatched tag <= currentVersion must NOT claim alreadyCurrent: true
  let malformedRelease = {
    ok: true,
    status: "update",
    currentVersion: "2.14.12",
    latestVersion: "2.14.13",
    releaseTag: "v2.14.12-rc.1",
    releaseUrl: `${RELEASES_URL}/tag/v2.14.12-rc.1`
  };
  const updater = createPluginUpdater({
    sidecarDirectory: sidecarDir,
    pluginsDirectory: path.join(tmp, "plugins"),
    checkVersion: async () => malformedRelease
  });
  const preRes = await updater("2.14.13");
  assert.equal(preRes.ok, false);
  assert.equal(preRes.reason, "releaseChanged");
  assert.equal(preRes.alreadyCurrent, undefined);
  assert.equal(preRes.latestRelease, undefined);

  malformedRelease = {
    ok: true,
    status: "update",
    currentVersion: "2.14.12",
    latestVersion: "2.14.13",
    releaseTag: "v2.14.11",
    releaseUrl: `${RELEASES_URL}/tag/v2.14.11`
  };
  const mismatchRes = await updater("2.14.13");
  assert.equal(mismatchRes.ok, false);
  assert.equal(mismatchRes.reason, "releaseChanged");
  assert.equal(mismatchRes.alreadyCurrent, undefined);

  // 2. runAutoUpdateCycle with autoUpdateInstall=false skips network fetch & never poisons rate-limit cache
  const stateDir = path.join(tmp, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  updateSettings(stateDir, { autoUpdateCheck: true, autoUpdateInstall: false });
  resetUpdateRuntimeFlags();
  let fetchCount = 0;
  const checker = createVersionChecker({
    getCurrentVersion: () => "2.14.12",
    useStaticManifest: false,
    fetchImpl: async () => {
      fetchCount += 1;
      if (fetchCount === 1) {
        return {
          ok: true,
          status: 200,
          headers: {},
          json: async () => ({ tag_name: "v2.14.12", assets: [] })
        };
      }
      return { ok: false, status: 429, headers: { "retry-after": "120" }, json: async () => ({}) };
    }
  });
  const bgSkipped = await runAutoUpdateCycle({ stateDir, checker, env: {} });
  assert.equal(bgSkipped.action, "skipped");
  assert.equal(bgSkipped.reason, "installDisabled");
  assert.equal(fetchCount, 0, "disabled autoUpdateInstall must not trigger background HTTP check");
  const manualAfter = await checker("manual", { fresh: true, source: "auto", lang: "zh" });
  assert.equal(manualAfter.status, "current");
  assert.equal(fetchCount, 1);

  // 3. Disabling autoUpdateInstall mid-flight while checker is awaiting must still abort install
  updateSettings(stateDir, { autoUpdateCheck: true, autoUpdateInstall: true });
  let updaterCalled = false;
  const midFlightRes = await runAutoUpdateCycle({
    stateDir,
    checker: async () => {
      updateSettings(stateDir, { autoUpdateInstall: false });
      return { ok: true, status: "update", currentVersion: "2.14.12", latestVersion: "2.14.13", releaseTag: "v2.14.13" };
    },
    updater: async () => {
      updaterCalled = true;
      return { ok: true, status: "updated", version: "2.14.13" };
    },
    env: {}
  });
  assert.equal(midFlightRes.action, "checked");
  assert.equal(midFlightRes.autoInstallSkipped, "installDisabled");
  assert.equal(updaterCalled, false);
});

test("Review v2.14.12 & v2.14.11 UI regressions: check-error precedence, in-flight source switch supersede, alreadyCurrent pill sync & deliveryCmd blur sync", async () => {
  const htmlSource = renderPanelHtml("vm-reg-csrf");
  const scriptBlocks = [...htmlSource.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
  const mainScript = scriptBlocks[scriptBlocks.length - 1][1];

  const elements = new Map();
  const makeEl = (id, attrs = {}) => {
    const listeners = new Map();
    const attrMap = new Map(Object.entries(attrs));
    const classes = new Set();
    return {
      id,
      hidden:
        id === "version-update-banner" ||
        id === "version-check-dot" ||
        id === "version-detail-text" ||
        id === "version-update-btn" ||
        id === "version-release-link" ||
        id === "onboard-card" ||
        id === "star-milestone-banner" ||
        id === "btn-clear-delivery-cmd",
      disabled: false,
      checked: id === "chk-auto-update-check",
      open: false,
      value: id === "inp-max" ? "3" : "",
      textContent: id === "version-check-label" ? "检查更新" : "",
      href: "",
      title: "",
      dataset: {},
      style: { getPropertyValue: () => "" },
      classList: {
        add(c) { classes.add(c); },
        remove(c) { classes.delete(c); },
        toggle(c, force) {
          if (force === undefined) {
            if (classes.has(c)) classes.delete(c);
            else classes.add(c);
          } else if (force) classes.add(c);
          else classes.delete(c);
        },
        contains(c) { return classes.has(c); }
      },
      getAttribute(k) { return attrMap.has(k) ? attrMap.get(k) : null; },
      setAttribute(k, v) { attrMap.set(k, String(v)); },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      async trigger(type, ev = { preventDefault() {} }) {
        let last;
        for (const fn of listeners.get(type) || []) last = await fn(ev);
        return last;
      }
    };
  };
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  };
  const verPill = makeEl("ver-pill");
  verPill.textContent = "v2.14.11";
  const sourceBtns = ["auto", "official", "cn"].map((src) =>
    makeEl(`btn-src-${src}`, { "data-update-source": src })
  );

  let savedUpdateSource = "cn";
  let savedDeliveryCmd = "npm test";
  const requests = [];
  const intervals = [];
  let versionHandler = async () => ({ ok: true, status: "current", currentVersion: "2.14.11" });
  let updateHandler = async () => ({ ok: false, status: "error", reason: "download" });

  const makeStatePayload = () => ({
    ok: true,
    version: "2.14.11",
    settings: {
      version: 3,
      planTier: "free",
      boostEnabled: false,
      autoRetryMode: "count",
      autoRetryMax: 3,
      autoRetryScope: "smart",
      freeFallbackEnabled: true,
      planFallbackEnabled: true,
      autoUpdateCheck: true,
      autoUpdateInstall: false,
      updateSource: savedUpdateSource,
      deliveryTestGateEnabled: true,
      deliveryTestCommand: savedDeliveryCmd,
      configuredByUser: true,
      onboardingShown: true,
      stats: { totalAutoRetries: 0 },
      starPrompt: { state: "pending", shouldShow: false }
    }
  });

  const mockFetch = async (urlPath, opts = {}) => {
    const body = JSON.parse(opts.body || "{}");
    requests.push({ urlPath, body, sourceAtCall: savedUpdateSource });
    const mk = (obj, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => structuredClone(obj)
    });
    if (urlPath === "/api/state") return mk(makeStatePayload());
    if (urlPath === "/api/settings") {
      if ("updateSource" in body) savedUpdateSource = body.updateSource;
      return mk(makeStatePayload());
    }
    if (urlPath === VERSION_ROUTE) return mk(await versionHandler(body, savedUpdateSource));
    if (urlPath === UPDATE_ROUTE) return mk(await updateHandler(body));
    return mk({ ok: true });
  };

  const doc = {
    hidden: false,
    activeElement: null,
    documentElement: { lang: "zh-CN", style: { getPropertyValue: () => "" }, setAttribute() {} },
    getElementById: getEl,
    querySelectorAll: (sel) => {
      if (sel === ".ver-pill") return [verPill];
      if (sel === "[data-update-source]") return sourceBtns;
      return [];
    },
    addEventListener() {}
  };
  const sandbox = {
    window: {
      location: { reload() {} },
      addEventListener() {},
      fetch: mockFetch,
      sidecar: { conversationId: "conv-reg", fetch: mockFetch }
    },
    document: doc,
    navigator: { language: "zh-CN" },
    Intl,
    requestAnimationFrame: (fn) => fn(),
    setInterval: (fn) => {
      intervals.push(fn);
      return intervals.length;
    },
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {}
  };
  vm.createContext(sandbox);
  vm.runInContext(mainScript, sandbox);
  await new Promise((r) => setTimeout(r, 15));

  const sha13 = "e".repeat(64);
  const avail13 = {
    ok: true,
    status: "update",
    currentVersion: "2.14.11",
    latestVersion: "2.14.13",
    releaseTag: "v2.14.13",
    releaseUrl: `${RELEASES_URL}/tag/v2.14.13`,
    assetName: "agy-cmd-v2.14.13.zip",
    assetUrl: `https://github.com/${REPO}/releases/download/v2.14.13/agy-cmd-v2.14.13.zip`,
    assetSha256: sha13
  };

  // 1. Existing available + switching to failing source shows check-error (never swallows error), Retry hits /api/version
  versionHandler = async () => avail13;
  await getEl("version-check-btn").trigger("click");
  assert.equal(getEl("version-update-banner").dataset.state, "available");

  versionHandler = async () => ({ ok: false, status: "error", currentVersion: "2.14.11", reason: "timeout" });
  await sourceBtns[1].trigger("click"); // official times out
  assert.equal(getEl("version-update-banner").dataset.state, "check-error");
  assert.equal(getEl("version-check-dot").hidden, true);
  assert.equal(getEl("version-update-btn").textContent, "重试");

  const updCountBeforeRetry = requests.filter((r) => r.urlPath === UPDATE_ROUTE).length;
  versionHandler = async () => avail13;
  await getEl("version-update-btn").trigger("click");
  assert.equal(requests.filter((r) => r.urlPath === UPDATE_ROUTE).length, updCountBeforeRetry);
  assert.equal(getEl("version-update-banner").dataset.state, "available");

  // 2. Dismissed update banner + offline manual check shows check-error (never resurrects dismissed release)
  await getEl("version-dismiss-btn").trigger("click");
  assert.equal(getEl("version-update-banner").hidden, true);
  versionHandler = async () => ({ ok: false, status: "error", currentVersion: "2.14.11", reason: "network" });
  await getEl("version-check-btn").trigger("click");
  assert.equal(getEl("version-update-banner").hidden, false);
  assert.equal(getEl("version-update-banner").dataset.state, "check-error");

  // 3. Download failure (state="error") + switching to failing source shows check-error (not stale available)
  versionHandler = async () => avail13;
  await getEl("version-check-btn").trigger("click");
  updateHandler = async () => ({ ok: false, status: "error", reason: "download" });
  await getEl("version-update-btn").trigger("click");
  assert.equal(getEl("version-update-banner").dataset.state, "error");

  versionHandler = async () => ({ ok: false, status: "error", currentVersion: "2.14.11", reason: "timeout" });
  await sourceBtns[2].trigger("click"); // cn times out
  assert.equal(getEl("version-update-banner").dataset.state, "check-error");

  // 4. Slow in-flight check + switching source immediately supersedes with new source & ignores late old response
  let resolveSlowOld;
  versionHandler = async (_body, src) => {
    if (src === "cn") {
      return new Promise((resolve) => {
        resolveSlowOld = resolve;
      });
    }
    return avail13;
  };
  const slowClick = getEl("version-check-btn").trigger("click");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(getEl("version-update-banner").dataset.state, "checking");
  const verCountBeforeSwitch = requests.filter((r) => r.urlPath === VERSION_ROUTE).length;
  await sourceBtns[1].trigger("click"); // switch to official while cn is hanging
  const verCallsAfterSwitch = requests.filter((r) => r.urlPath === VERSION_ROUTE);
  assert.equal(verCallsAfterSwitch.length, verCountBeforeSwitch + 1);
  assert.equal(verCallsAfterSwitch.at(-1).sourceAtCall, "official");
  assert.equal(getEl("version-update-banner").dataset.state, "available");

  // Late failure from superseded cn request must be ignored
  resolveSlowOld({ ok: false, status: "error", currentVersion: "2.14.11", reason: "timeout" });
  await slowClick;
  assert.equal(getEl("version-update-banner").dataset.state, "available");

  // 4b. Dismissing while checking prevents late response from re-opening banner
  let resolveDismissedCheck;
  versionHandler = async () =>
    new Promise((resolve) => {
      resolveDismissedCheck = resolve;
    });
  const dismissedClick = getEl("version-check-btn").trigger("click");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(getEl("version-update-banner").dataset.state, "checking");
  await getEl("version-dismiss-btn").trigger("click");
  assert.equal(getEl("version-update-banner").hidden, true);
  assert.equal(getEl("version-check-btn").disabled, false);
  resolveDismissedCheck(avail13);
  await dismissedClick;
  assert.equal(getEl("version-update-banner").hidden, true);

  // 5. alreadyCurrent from /api/update syncs header .ver-pill immediately
  versionHandler = async () => avail13;
  await getEl("version-check-btn").trigger("click");
  updateHandler = async () => ({
    ok: false,
    status: "error",
    reason: "releaseChanged",
    alreadyCurrent: true,
    currentVersion: "2.14.13"
  });
  await getEl("version-update-btn").trigger("click");
  assert.equal(getEl("version-update-banner").dataset.state, "current");
  assert.equal(verPill.textContent, "v2.14.13");

  // 6. inpDeliveryCmd focused during external backend change syncs on blur even when poll sig is unchanged
  const inpDeliveryCmd = getEl("inp-delivery-cmd");
  assert.equal(inpDeliveryCmd.value, "npm test");
  doc.activeElement = inpDeliveryCmd;
  savedDeliveryCmd = "pnpm test";
  await intervals[0]();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(inpDeliveryCmd.value, "npm test", "focused input must not be overwritten mid-focus");
  doc.activeElement = null;
  await inpDeliveryCmd.trigger("blur");
  assert.equal(inpDeliveryCmd.value, "pnpm test", "blurring non-dirty input must sync latest saved backend command");
});

test("Bugfix B9: double-fault during rollback preserves original OS error code and failing file path in recovery diagnostics", async (t) => {
  // The updater resolves Windows short names such as RUNNER~1 before moving files.
  const tmpBase = await fs.promises.realpath(makeTmpDir("agy-cmd-b9-rollback-"));
  t.after(() => fs.rmSync(tmpBase, { recursive: true, force: true }));
  const pluginsDir = path.join(tmpBase, "cfg", "plugins");
  const installedRoot = path.join(pluginsDir, "agy-cmd");
  writeBundleToDir(installedRoot, collectRepoBundleFiles("2.18.2"));
  const zipNext = packBundleAsZip(collectRepoBundleFiles("2.18.3"), "agy-cmd-v2.18.3");
  const shaNext = sha256Hex(zipNext);

  let moveCalls = 0;
  let injectedInitialFailure = false;
  let failedRollbackRel = "";
  const updater = createPluginUpdater({
    sidecarDirectory: path.join(installedRoot, "sidecars", "panel"),
    pluginsDirectory: pluginsDir,
    checkVersion: async () => ({
      ok: true,
      status: "update",
      currentVersion: "2.18.2",
      latestVersion: "2.18.3",
      releaseTag: "v2.18.3",
      releaseUrl: `https://github.com/${REPO}/releases/tag/v2.18.3`,
      assetName: "agy-cmd-v2.18.3.zip",
      assetUrl: `https://github.com/${REPO}/releases/download/v2.18.3/agy-cmd-v2.18.3.zip`,
      assetSha256: shaNext,
      assetFormat: "zip"
    }),
    downloadOptions: {
      fetchImpl: async () => ({ ok: true, status: 200, headers: new Map(), arrayBuffer: async () => zipNext })
    },
    move: async (from, to) => {
      moveCalls += 1;
      // Trigger initial failure after live files have started being replaced (mutatedLive = true)
      if (!injectedInitialFailure && moveCalls === 4) {
        injectedInitialFailure = true;
        const err = new Error("EBUSY: initial replace lock");
        err.code = "EBUSY";
        throw err;
      }
      // During rollbackFromJournal, fail moving a backed-up file back into installedRoot with EPERM
      if (injectedInitialFailure && !failedRollbackRel && from.includes(`${path.sep}backup${path.sep}prev${path.sep}`)) {
        failedRollbackRel = path.relative(installedRoot, to).replace(/\\/g, "/");
        const err = new Error("EPERM: rollback restore blocked");
        err.code = "EPERM";
        throw err;
      }
      return fs.promises.rename(from, to);
    }
  });

  const res = await updater("2.18.3");
  assert.equal(res.ok, false);
  assert.equal(res.reason, "recovery");
  assert.ok(failedRollbackRel, "expected rollback restore failure to target a live plugin file");
  assert.equal(res.diagnostics?.code, "EPERM", "recovery diagnostics must preserve original OS error code");
  assert.equal(
    res.diagnostics?.path,
    failedRollbackRel,
    "recovery diagnostics must preserve the failing rollback file path instead of .update-in-progress"
  );
  assert.notEqual(res.diagnostics?.path, UPDATE_MARKER_NAME);
});

test("Audit P0-4: signed incoming bundle-manifest governs future file removals and new top-level dirs/root files while enforcing core bootstrap invariants", () => {
  const baseFiles = collectRepoBundleFiles("3.1.0");
  const manifestRel = "sidecars/panel/bundle-manifest.json";
  const manifest = JSON.parse(baseFiles.get(manifestRel).toString("utf8"));

  // 1. Retiring setup_auto_router.py in incoming manifest is accepted (no longer union-locked to old REQUIRED_FILES)
  const retiredManifest = {
    ...manifest,
    requiredFiles: manifest.requiredFiles.filter((f) => f !== "skills/agy-cmd/scripts/setup_auto_router.py")
  };
  const retiredFiles = new Map(baseFiles);
  retiredFiles.delete("skills/agy-cmd/scripts/setup_auto_router.py");
  retiredFiles.set(manifestRel, Buffer.from(JSON.stringify(retiredManifest, null, 2) + "\n", "utf8"));
  const preparedRetired = prepareReleaseFiles(retiredFiles, "3.1.0");
  assert.equal(preparedRetired.has("skills/agy-cmd/scripts/setup_auto_router.py"), false);
  assert.equal(preparedRetired.has("plugin.json"), true);

  // 2. Codex R1 / Invariant 2: incoming manifest MUST stay within client's independent JS layout allowlist
  const widenedRootManifest = {
    ...retiredManifest,
    bundleRootFiles: [...manifest.bundleRootFiles, "agy-cmd.exe"],
    requiredFiles: [...retiredManifest.requiredFiles, "agy-cmd.exe"]
  };
  const widenedRootFiles = new Map(retiredFiles);
  widenedRootFiles.set(manifestRel, Buffer.from(JSON.stringify(widenedRootManifest, null, 2) + "\n", "utf8"));
  widenedRootFiles.set("agy-cmd.exe", Buffer.from("MZ", "utf8"));
  assert.throws(
    () => prepareReleaseFiles(widenedRootFiles, "3.1.0"),
    (err) => err instanceof UpdateError && err.reason === "incomplete",
    "incoming manifest must not widen bundleRootFiles outside client allowlist"
  );

  const widenedDirManifest = {
    ...retiredManifest,
    bundleDirs: [...manifest.bundleDirs, "bin"],
    requiredFiles: [...retiredManifest.requiredFiles, "bin/agy-cmd"]
  };
  const widenedDirFiles = new Map(retiredFiles);
  widenedDirFiles.set(manifestRel, Buffer.from(JSON.stringify(widenedDirManifest, null, 2) + "\n", "utf8"));
  widenedDirFiles.set("bin/agy-cmd", Buffer.from("binary", "utf8"));
  assert.throws(
    () => prepareReleaseFiles(widenedDirFiles, "3.1.0"),
    (err) => err instanceof UpdateError && err.reason === "incomplete",
    "incoming manifest must not widen bundleDirs outside client allowlist"
  );

  const bumpedSchemaFiles = new Map(retiredFiles);
  bumpedSchemaFiles.set(
    manifestRel,
    Buffer.from(JSON.stringify({ ...retiredManifest, schemaVersion: 2 }, null, 2) + "\n", "utf8")
  );
  assert.throws(
    () => prepareReleaseFiles(bumpedSchemaFiles, "3.1.0"),
    (err) => err instanceof UpdateError && err.reason === "incomplete",
    "incompatible future bundle-manifest schemaVersion must be rejected"
  );

  const missingSchemaManifest = { ...retiredManifest };
  delete missingSchemaManifest.schemaVersion;
  const missingSchemaFiles = new Map(retiredFiles);
  missingSchemaFiles.set(manifestRel, Buffer.from(JSON.stringify(missingSchemaManifest, null, 2) + "\n", "utf8"));
  assert.throws(
    () => prepareReleaseFiles(missingSchemaFiles, "3.1.0"),
    (err) => err instanceof UpdateError && err.reason === "incomplete",
    "missing bundle-manifest schemaVersion must be rejected"
  );

  // 3. Missing a file declared in incoming manifest still throws UpdateError("incomplete")
  const missingDeclared = new Map(retiredFiles);
  missingDeclared.delete("hooks/lib/diagnostics.mjs");
  assert.throws(
    () => prepareReleaseFiles(missingDeclared, "3.1.0"),
    (err) => err instanceof UpdateError && err.reason === "incomplete"
  );

  // 4. Core bootstrap invariants (e.g. plugin.json / hooks.json) and safe path bounds cannot be bypassed by incoming manifest
  const missingCore = new Map(retiredFiles);
  missingCore.set(
    manifestRel,
    Buffer.from(JSON.stringify({ ...retiredManifest, requiredFiles: ["package.json"] }) + "\n", "utf8")
  );
  missingCore.delete("hooks.json");
  assert.throws(
    () => prepareReleaseFiles(missingCore, "3.1.0"),
    (err) => err instanceof UpdateError && err.reason === "incomplete"
  );

  const unsafeDirFiles = new Map(retiredFiles);
  unsafeDirFiles.set(
    manifestRel,
    Buffer.from(JSON.stringify({ ...retiredManifest, bundleDirs: [...manifest.bundleDirs, ".git"] }) + "\n", "utf8")
  );
  assert.throws(
    () => prepareReleaseFiles(unsafeDirFiles, "3.1.0"),
    (err) => err instanceof UpdateError && err.reason === "incomplete"
  );

  // 5. Codex A1: a signed 5-JSON minimal archive missing sidecar server.mjs or hooks/bootstrap.mjs MUST fail
  const fiveJsonFiles = new Map();
  for (const coreRel of ["plugin.json", "package.json", "hooks.json", "sidecars/panel/sidecar.json", manifestRel]) {
    fiveJsonFiles.set(coreRel, baseFiles.get(coreRel));
  }
  fiveJsonFiles.set(
    manifestRel,
    Buffer.from(
      JSON.stringify({
        requiredFiles: ["plugin.json", "package.json", "hooks.json", "sidecars/panel/sidecar.json", manifestRel],
        bundleRootFiles: ["plugin.json", "package.json", "hooks.json"],
        bundleDirs: ["sidecars"]
      }) + "\n",
      "utf8"
    )
  );
  assert.throws(
    () => prepareReleaseFiles(fiveJsonFiles, "3.1.0"),
    (err) => err instanceof UpdateError && err.reason === "incomplete",
    "5-JSON archive missing server.mjs and hooks/bootstrap.mjs must be rejected"
  );

  // 6. Codex A1: requiredFiles MUST be a strict subset of selectedFiles (never widen out-of-band)
  const unwidenedFiles = new Map(retiredFiles);
  unwidenedFiles.set("outside/secret.mjs", Buffer.from("export const x = 1;\n", "utf8"));
  unwidenedFiles.set(
    manifestRel,
    Buffer.from(
      JSON.stringify({
        ...retiredManifest,
        requiredFiles: [...retiredManifest.requiredFiles, "outside/secret.mjs"]
      }) + "\n",
      "utf8"
    )
  );
  assert.throws(
    () => prepareReleaseFiles(unwidenedFiles, "3.1.0"),
    (err) => err instanceof UpdateError && err.reason === "incomplete",
    "requiredFiles outside bundleRootFiles/bundleDirs must not widen selectedFiles"
  );

  // 7. Missing a single hook target script referenced by hooks.json must fail boot closure
  const missingHookTarget = new Map(retiredFiles);
  missingHookTarget.delete("hooks/stop.mjs");
  missingHookTarget.set(
    manifestRel,
    Buffer.from(
      JSON.stringify({
        ...retiredManifest,
        requiredFiles: retiredManifest.requiredFiles.filter((f) => f !== "hooks/stop.mjs")
      }) + "\n",
      "utf8"
    )
  );
  assert.throws(
    () => prepareReleaseFiles(missingHookTarget, "3.1.0"),
    (err) => err instanceof UpdateError && err.reason === "incomplete",
    "missing hooks/stop.mjs referenced by hooks.json must be rejected by runtime boot closure"
  );

  // 8. Codex R1: deleting dynamically imported server-runtime.mjs (even when removed from requiredFiles) MUST fail
  const missingRuntime = new Map(retiredFiles);
  missingRuntime.delete("sidecars/panel/server-runtime.mjs");
  missingRuntime.set(
    manifestRel,
    Buffer.from(
      JSON.stringify({
        ...retiredManifest,
        requiredFiles: retiredManifest.requiredFiles.filter((f) => f !== "sidecars/panel/server-runtime.mjs")
      }) + "\n",
      "utf8"
    )
  );
  assert.throws(
    () => prepareReleaseFiles(missingRuntime, "3.1.0"),
    (err) => err instanceof UpdateError && err.reason === "incomplete",
    "missing dynamically imported sidecars/panel/server-runtime.mjs must be rejected"
  );

  // 9. Codex R1: empty {} Stop handler in hooks.json MUST fail per-event validation
  const emptyStopHandler = new Map(retiredFiles);
  const brokenHooks = JSON.parse(emptyStopHandler.get("hooks.json").toString("utf8"));
  brokenHooks["agy-cmd-router"].Stop = [{}];
  emptyStopHandler.set("hooks.json", Buffer.from(JSON.stringify(brokenHooks, null, 2) + "\n", "utf8"));
  assert.throws(
    () => prepareReleaseFiles(emptyStopHandler, "3.1.0"),
    (err) => err instanceof UpdateError && err.reason === "incomplete",
    "empty {} Stop hook handler must be rejected"
  );

  // 10. Codex R4-R1: pointing Stop hook target to bootstrap.mjs (rejected at runtime by bootstrap.mjs) MUST fail
  const selfBootstrapStop = new Map(retiredFiles);
  const selfBootHooks = JSON.parse(selfBootstrapStop.get("hooks.json").toString("utf8"));
  selfBootHooks["agy-cmd-router"].Stop[0].command = selfBootHooks["agy-cmd-router"].Stop[0].command.replace(
    /Stop\s+stop\.mjs/,
    "Stop bootstrap.mjs"
  );
  selfBootstrapStop.set("hooks.json", Buffer.from(JSON.stringify(selfBootHooks, null, 2) + "\n", "utf8"));
  assert.throws(
    () => prepareReleaseFiles(selfBootstrapStop, "3.1.0"),
    (err) => err instanceof UpdateError && err.reason === "incomplete",
    "Stop hook targeting bootstrap.mjs (rejected by runtime) must be rejected in preflight"
  );
});

test("Audit P0-5 / Codex A2: live-PID locks are NEVER stolen by age; dead-PID locks reclaim cleanly behind serialized guard with zero leftovers", async (t) => {
  const tmp = makeTmpDir("agy-cmd-p05-lock-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const lockPath = path.join(tmp, ".test.lock");

  // 1. Invariant 1: alive PID lock aged 12m+ MUST NOT be stolen (neither sync nor async)
  const oldTs = Date.now() - 12 * 60_000;
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 999991, token: "live-long-holder", ts: oldTs }) + "\n", "utf8");
  fs.utimesSync(lockPath, new Date(oldTs), new Date(oldTs));

  assert.throws(
    () =>
      withFileLock(lockPath, () => "nope", {
        maxWaitMs: 30,
        staleMs: 2000,
        maxLockAgeMs: 10 * 60_000,
        isPidAliveFn: () => true
      }),
    (err) => err?.code === "FILE_LOCK_TIMEOUT",
    "sync lock must never steal a live-PID holder solely due to elapsed age"
  );
  await assert.rejects(
    () =>
      withFileLockAsync(lockPath, async () => "nope", {
        maxWaitMs: 30,
        staleMs: 2000,
        maxLockAgeMs: 10 * 60_000,
        isPidAliveFn: () => true
      }),
    (err) => err?.code === "FILE_LOCK_TIMEOUT",
    "async lock must never steal a live-PID holder solely due to elapsed age"
  );
  assert.equal(fs.existsSync(lockPath), true, "live-PID lockfile must remain untouched");

  // Once owner PID is confirmed dead, sync reclaim succeeds and leaves zero .reclaim.* leftovers
  const syncReclaimed = withFileLock(lockPath, () => "reclaimed-sync", {
    maxWaitMs: 100,
    staleMs: 2000,
    deadPidGraceMs: 100,
    isPidAliveFn: () => false
  });
  assert.equal(syncReclaimed, "reclaimed-sync");
  assert.equal(fs.existsSync(lockPath), false);
  assert.deepEqual(
    fs.readdirSync(tmp).filter((n) => n.includes(".reclaim.")),
    [],
    "zero .reclaim.* leftovers after sync reclaim"
  );

  // 2. Async lock: serialized reclaim guard held by a live PID blocks competing reclaimer even past 5s
  const deadTs = Date.now() - 10_000;
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 999992, token: "dead-tok", ts: deadTs }) + "\n", "utf8");
  fs.utimesSync(lockPath, new Date(deadTs), new Date(deadTs));
  const guardPath = `${lockPath}.reclaim.lock`;
  fs.writeFileSync(guardPath, JSON.stringify({ pid: process.pid, ts: deadTs }) + "\n", "utf8");
  fs.utimesSync(guardPath, new Date(deadTs), new Date(deadTs));
  await assert.rejects(
    () =>
      withFileLockAsync(lockPath, async () => "should-wait", {
        maxWaitMs: 40,
        staleMs: 2000,
        deadPidGraceMs: 100,
        isPidAliveFn: (pid) => pid === process.pid
      }),
    (err) => err?.code === "FILE_LOCK_TIMEOUT"
  );
  assert.equal(fs.existsSync(lockPath), true, "contending reclaimer must not touch lockPath while live .reclaim.lock is held");
  assert.equal(fs.existsSync(guardPath), true, "live-PID reclaim guard must not be unlinked by age");
  fs.unlinkSync(guardPath);

  // Once reclaim guard clears, async reclaim succeeds and leaves zero leftovers
  const asyncReclaimed = await withFileLockAsync(lockPath, async () => "reclaimed-async", {
    maxWaitMs: 200,
    staleMs: 2000,
    deadPidGraceMs: 100,
    isPidAliveFn: () => false
  });
  assert.equal(asyncReclaimed, "reclaimed-async");
  assert.equal(fs.existsSync(lockPath), false);
  assert.deepEqual(
    fs.readdirSync(tmp).filter((n) => n.includes(".reclaim.")),
    [],
    "zero .reclaim.* leftovers after async reclaim"
  );

  // 3. Bootstrap server.mjs recovery refuses to steal live-PID update lock even past 10m, and reclaims dead-PID update lock
  const pluginRoot = path.join(tmp, "plugins", "agy-cmd");
  fs.mkdirSync(pluginRoot, { recursive: true });
  fs.writeFileSync(
    path.join(pluginRoot, UPDATE_MARKER_NAME),
    JSON.stringify({ schemaVersion: 2, pid: 999993, startedAt: oldTs, phase: "committed" }) + "\n",
    "utf8"
  );
  const bootLock = path.join(path.dirname(pluginRoot), ".agy-cmd-update.lock");
  fs.writeFileSync(bootLock, JSON.stringify({ pid: 999994, token: "live-boot", ts: oldTs }) + "\n", "utf8");
  fs.utimesSync(bootLock, new Date(oldTs), new Date(oldTs));
  await assert.rejects(
    () =>
      recoverInterruptedUpdateBootstrap(pluginRoot, {
        pidAlive: () => true,
        lockWaitMs: 40
      }),
    /busy/,
    "bootstrap recovery must never steal a live-PID update lock by age"
  );
  assert.equal(fs.existsSync(bootLock), true);
  const bootRec = await recoverInterruptedUpdateBootstrap(pluginRoot, {
    pidAlive: () => false,
    lockWaitMs: 200
  });
  assert.equal(bootRec.status, "cleaned_committed");
  assert.equal(fs.existsSync(bootLock), false);

  // 4. Codex R3: unreadable lockfile (EISDIR) & non-ESRCH PID probe error NEVER authorize reclamation
  const unreadableLock = path.join(tmp, ".unreadable.lock");
  fs.mkdirSync(unreadableLock);
  fs.utimesSync(unreadableLock, new Date(oldTs), new Date(oldTs));
  assert.throws(
    () => withFileLock(unreadableLock, () => "nope", { maxWaitMs: 30, staleMs: 100, isPidAliveFn: () => false }),
    (err) => err?.code === "FILE_LOCK_TIMEOUT",
    "Codex R3: sync lock must never reclaim an unreadable lockfile"
  );
  await assert.rejects(
    () => withFileLockAsync(unreadableLock, async () => "nope", { maxWaitMs: 30, staleMs: 100, isPidAliveFn: () => false }),
    (err) => err?.code === "FILE_LOCK_TIMEOUT",
    "Codex R3: async lock must never reclaim an unreadable lockfile"
  );
  assert.equal(fs.existsSync(unreadableLock), true, "unreadable lock must remain untouched");
  fs.rmdirSync(unreadableLock);

  const origKill = process.kill;
  try {
    process.kill = () => {
      const err = new Error("EACCES: unexpected probe error");
      err.code = "EACCES";
      throw err;
    };
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999995, token: "unknown-pid-tok", ts: oldTs }) + "\n", "utf8");
    fs.utimesSync(lockPath, new Date(oldTs), new Date(oldTs));
    assert.throws(
      () => withFileLock(lockPath, () => "nope", { maxWaitMs: 30, staleMs: 100 }),
      (err) => err?.code === "FILE_LOCK_TIMEOUT",
      "Codex R3: non-ESRCH PID probe failure must be treated conservatively as alive/unknown"
    );
  } finally {
    process.kill = origKill;
    try { fs.unlinkSync(lockPath); } catch {}
  }
});
