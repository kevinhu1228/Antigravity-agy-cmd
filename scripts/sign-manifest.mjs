#!/usr/bin/env node
/**
 * Ed25519 release manifest signing & verification CLI for agy-cmd (`latest.json`).
 *
 * Private keys MUST live strictly outside the repository (default: ~/.agy-keys/<keyId>.ed25519.pem).
 * Never prints private key material to stdout/stderr.
 *
 * Usage:
 *   node scripts/sign-manifest.mjs --init-key [--key-id <id>] [--key-file <path>]
 *   node scripts/sign-manifest.mjs --sign [--manifest <path>] [--key-file <path>] [--key-id <id>]
 *   node scripts/sign-manifest.mjs --verify [--manifest <path>]
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDirectRun } from "../hooks/lib/common.mjs";
import {
  DEFAULT_SIGNING_KEY_ID,
  getDefaultSigningKeyPath,
  loadSigningPrivateKey,
  MANIFEST_SIGNING_PUBLIC_KEYS,
  signReleaseManifest,
  verifyManifestSignature
} from "../sidecars/panel/manifest-signature.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function readFlagValue(args, flag) {
  const idx = args.indexOf(flag);
  if (idx < 0) return "";
  const val = args[idx + 1];
  if (!val || val.startsWith("-")) {
    throw new Error(`Missing value for ${flag}`);
  }
  return val;
}

function isPathInside(candidate, dir) {
  const rel = path.relative(path.resolve(dir), path.resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, filePath);
}

export function initSigningKey({ keyId = DEFAULT_SIGNING_KEY_ID, keyFile = "", repoRoot = REPO_ROOT } = {}) {
  const targetPath = path.resolve(keyFile || getDefaultSigningKeyPath(keyId));
  if (isPathInside(targetPath, repoRoot)) {
    throw new Error(`Refusing to write private signing key inside repository: ${targetPath}`);
  }
  fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
  if (fs.existsSync(targetPath)) {
    const priv = createPrivateKey(fs.readFileSync(targetPath, "utf8"));
    if (priv.asymmetricKeyType !== "ed25519") {
      throw new Error(`Existing key file is not Ed25519: ${targetPath}`);
    }
    const pubPem = createPublicKey(priv).export({ type: "spki", format: "pem" }).toString("utf8");
    return { status: "exists", keyId, keyPath: targetPath, publicKeyPem: pubPem };
  }
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString("utf8");
  const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString("utf8");
  fs.writeFileSync(targetPath, privPem, { encoding: "utf8", mode: 0o600, flag: "wx" });
  return { status: "created", keyId, keyPath: targetPath, publicKeyPem: pubPem };
}

export function signManifestFile({
  manifestPath = path.join(REPO_ROOT, "latest.json"),
  keyFile = "",
  keyId = DEFAULT_SIGNING_KEY_ID,
  verifyPinned = true,
  publicKeys = MANIFEST_SIGNING_PUBLIC_KEYS,
  env = process.env
} = {}) {
  const absManifest = path.resolve(manifestPath);
  const raw = JSON.parse(fs.readFileSync(absManifest, "utf8").replace(/^\uFEFF/, ""));
  const loaded = loadSigningPrivateKey({ keyFile, keyId, env, publicKeys, verifyPinned });
  const signed = signReleaseManifest(raw, loaded.pem, { keyId: loaded.keyId });
  if (verifyPinned) {
    const check = verifyManifestSignature(signed, { publicKeys });
    if (!check.ok) {
      throw new Error(`Signed manifest failed verification (${check.reason}).`);
    }
  }
  writeFileAtomic(absManifest, `${JSON.stringify(signed, null, 2)}\n`);
  return { ok: true, manifestPath: absManifest, keyId: loaded.keyId, source: loaded.source };
}

export function verifyManifestFile({
  manifestPath = path.join(REPO_ROOT, "latest.json"),
  publicKeys = MANIFEST_SIGNING_PUBLIC_KEYS
} = {}) {
  const absManifest = path.resolve(manifestPath);
  const raw = JSON.parse(fs.readFileSync(absManifest, "utf8").replace(/^\uFEFF/, ""));
  const result = verifyManifestSignature(raw, { publicKeys });
  return { ...result, manifestPath: absManifest, version: raw?.version || "" };
}

function main() {
  const args = process.argv.slice(2);
  const keyId = readFlagValue(args, "--key-id") || DEFAULT_SIGNING_KEY_ID;
  const keyFile = readFlagValue(args, "--key-file");
  const manifestPath = readFlagValue(args, "--manifest") || path.join(REPO_ROOT, "latest.json");

  if (args.includes("--init-key")) {
    const res = initSigningKey({ keyId, keyFile });
    console.log(`STATUS: ${res.status}`);
    console.log(`KEY_ID: ${res.keyId}`);
    console.log(`KEY_PATH: ${res.keyPath}`);
    console.log("PUBLIC_KEY_PEM:");
    process.stdout.write(res.publicKeyPem);
    return;
  }

  if (args.includes("--sign")) {
    const verifyPinned = !args.includes("--no-verify-pinned");
    const res = signManifestFile({ manifestPath, keyFile, keyId, verifyPinned });
    console.log(`OK: signed ${res.manifestPath} with keyId=${res.keyId}`);
    return;
  }

  if (args.includes("--verify")) {
    const res = verifyManifestFile({ manifestPath });
    if (!res.ok) {
      console.error(`FAIL: ${res.manifestPath} signature verification failed (${res.reason})`);
      process.exit(1);
    }
    console.log(`OK: verified ${res.manifestPath} (v${res.version}, keyId=${res.keyId})`);
    return;
  }

  console.error(
    "Usage: node scripts/sign-manifest.mjs [--init-key | --sign | --verify] [--manifest <path>] [--key-file <path>] [--key-id <id>]"
  );
  process.exit(2);
}

if (isDirectRun(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(`ERROR: ${err?.message || err}`);
    process.exit(1);
  }
}
