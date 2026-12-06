import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const MANIFEST_SIGNATURE_DOMAIN = "agy-cmd-release-manifest-v1";
export const MANIFEST_SIGNATURE_REPO = "zou172866/Antigravity-agy-cmd";
export const MANIFEST_SIGNATURE_ALG = "ed25519";
export const DEFAULT_SIGNING_KEY_ID = "agy-cmd-release-2026-01";
export const SIGNING_KEY_FILE_ENV = "AGY_CMD_MANIFEST_SIGNING_KEY_FILE";
export const SIGNING_KEY_PEM_ENV = "AGY_CMD_MANIFEST_SIGNING_KEY_PEM";

/**
 * Pinned Ed25519 public keys trusted to authenticate static release manifests (`latest.json`).
 * Multiple keys can coexist during rotation; private keys live strictly outside the repository.
 */
export const MANIFEST_SIGNING_PUBLIC_KEYS = Object.freeze({
  "agy-cmd-release-2026-01": `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEACVx9rOiRW6Ub46VnWjAM3bodOMviaRfi4Up3zwmHNFM=
-----END PUBLIC KEY-----
`
});

const CONTROL_CHAR_RE = /[\r\n\x00]/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function cleanRequiredField(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;
  return trimmed;
}

function cleanOptionalField(value) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (CONTROL_CHAR_RE.test(trimmed)) return null;
  return trimmed;
}

export function getDefaultSigningKeyPath(keyId = DEFAULT_SIGNING_KEY_ID, homeDir = os.homedir()) {
  const safeKeyId = String(keyId || DEFAULT_SIGNING_KEY_ID).replace(/[^A-Za-z0-9._-]/g, "");
  return path.join(homeDir, ".agy-keys", `${safeKeyId || DEFAULT_SIGNING_KEY_ID}.ed25519.pem`);
}

/**
 * Build the deterministic, domain-separated canonical byte payload covered by `latest.json` signatures.
 * Returns null if any required release-integrity field is missing or malformed.
 */
export function buildCanonicalManifestPayload(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const version = cleanRequiredField(data.version);
  const tag = cleanRequiredField(data.tag);
  const publishedAt = cleanOptionalField(data.publishedAt);
  const assetName = cleanRequiredField(data.assetName);
  const assetUrl = cleanRequiredField(data.assetUrl);
  const rawSha = cleanRequiredField(data.assetSha256);
  const assetSha256 = rawSha ? rawSha.toLowerCase() : null;
  const assetFormat = cleanRequiredField(data.assetFormat);

  if (
    !version ||
    !tag ||
    publishedAt === null ||
    !assetName ||
    !assetUrl ||
    !assetSha256 ||
    !SHA256_HEX_RE.test(assetSha256) ||
    !assetFormat
  ) {
    return null;
  }

  return `${[
    MANIFEST_SIGNATURE_DOMAIN,
    `repo=${MANIFEST_SIGNATURE_REPO}`,
    `version=${version}`,
    `tag=${tag}`,
    `publishedAt=${publishedAt}`,
    `assetName=${assetName}`,
    `assetUrl=${assetUrl}`,
    `assetSha256=${assetSha256}`,
    `assetFormat=${assetFormat}`
  ].join("\n")}\n`;
}

/**
 * Verify a static release manifest's Ed25519 signature against pinned public keys.
 */
export function verifyManifestSignature(data, { publicKeys = MANIFEST_SIGNING_PUBLIC_KEYS } = {}) {
  const sig = data?.signature;
  if (!sig || typeof sig !== "object" || Array.isArray(sig)) {
    return { ok: false, reason: "missingSignature" };
  }
  const alg = typeof sig.alg === "string" ? sig.alg.trim().toLowerCase() : "";
  if (alg !== MANIFEST_SIGNATURE_ALG) {
    return { ok: false, reason: "unsupportedAlgorithm" };
  }
  const keyId = typeof sig.keyId === "string" ? sig.keyId.trim() : "";
  if (
    !keyId ||
    !publicKeys ||
    typeof publicKeys !== "object" ||
    !Object.prototype.hasOwnProperty.call(publicKeys, keyId)
  ) {
    return { ok: false, reason: "unknownKeyId" };
  }
  const rawValue = typeof sig.value === "string" ? sig.value.trim() : "";
  if (!rawValue || rawValue.length % 4 !== 0 || !STRICT_BASE64_RE.test(rawValue)) {
    return { ok: false, reason: "invalidSignatureFormat" };
  }
  const sigBytes = Buffer.from(rawValue, "base64");
  if (sigBytes.length !== 64 || sigBytes.toString("base64") !== rawValue) {
    return { ok: false, reason: "invalidSignatureFormat" };
  }
  const canonical = buildCanonicalManifestPayload(data);
  if (!canonical) {
    return { ok: false, reason: "invalidPayload" };
  }
  try {
    const pubKey = createPublicKey(publicKeys[keyId]);
    if (pubKey.asymmetricKeyType !== "ed25519") {
      return { ok: false, reason: "invalidPublicKey" };
    }
    const verified = verify(null, Buffer.from(canonical, "utf8"), pubKey, sigBytes);
    return verified ? { ok: true, keyId } : { ok: false, reason: "signatureMismatch" };
  } catch {
    return { ok: false, reason: "verificationError" };
  }
}

/**
 * Sign a release manifest object with an Ed25519 private key PEM and return a new manifest object.
 */
export function signReleaseManifest(data, privateKeyPem, { keyId = DEFAULT_SIGNING_KEY_ID } = {}) {
  const canonical = buildCanonicalManifestPayload(data);
  if (!canonical) {
    throw new Error("Cannot sign manifest: missing or invalid required manifest fields.");
  }
  const cleanKeyId = cleanRequiredField(keyId);
  if (!cleanKeyId) {
    throw new Error("Cannot sign manifest: invalid keyId.");
  }
  const privKey = createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== "ed25519") {
    throw new Error(`Expected an Ed25519 private key, got '${privKey.asymmetricKeyType || "unknown"}'.`);
  }
  const sigBytes = sign(null, Buffer.from(canonical, "utf8"), privKey);
  const { signature: _oldSig, ...unsigned } = data;
  return {
    ...unsigned,
    signature: {
      alg: MANIFEST_SIGNATURE_ALG,
      keyId: cleanKeyId,
      value: sigBytes.toString("base64")
    }
  };
}

/**
 * Resolve an Ed25519 private key PEM from explicit file, env var, or default outside-repo path,
 * optionally verifying it matches the pinned public key for `keyId`.
 */
export function loadSigningPrivateKey({
  keyFile = "",
  keyId = DEFAULT_SIGNING_KEY_ID,
  env = process.env,
  homeDir = os.homedir(),
  publicKeys = MANIFEST_SIGNING_PUBLIC_KEYS,
  verifyPinned = true
} = {}) {
  let source = "";
  let pem = "";

  const explicitFile = typeof keyFile === "string" ? keyFile.trim() : "";
  const envPem = typeof env?.[SIGNING_KEY_PEM_ENV] === "string" ? env[SIGNING_KEY_PEM_ENV].trim() : "";
  const envFile = typeof env?.[SIGNING_KEY_FILE_ENV] === "string" ? env[SIGNING_KEY_FILE_ENV].trim() : "";

  if (explicitFile) {
    source = path.resolve(explicitFile);
    if (!fs.existsSync(source)) {
      throw new Error(`Signing key file not found: ${source}`);
    }
    pem = fs.readFileSync(source, "utf8");
  } else if (envPem) {
    source = `env:${SIGNING_KEY_PEM_ENV}`;
    pem = envPem.includes("\\n") && !envPem.includes("\n") ? envPem.replace(/\\n/g, "\n") : envPem;
  } else if (envFile) {
    source = path.resolve(envFile);
    if (!fs.existsSync(source)) {
      throw new Error(`Signing key file from ${SIGNING_KEY_FILE_ENV} not found: ${source}`);
    }
    pem = fs.readFileSync(source, "utf8");
  } else {
    source = getDefaultSigningKeyPath(keyId, homeDir);
    if (!fs.existsSync(source)) {
      throw new Error(
        `Release signing key not found at ${source}. Set ${SIGNING_KEY_FILE_ENV} / ${SIGNING_KEY_PEM_ENV} or run scripts/sign-manifest.mjs --init-key.`
      );
    }
    pem = fs.readFileSync(source, "utf8");
  }

  const privKey = createPrivateKey(pem);
  if (privKey.asymmetricKeyType !== "ed25519") {
    throw new Error(`Signing key (${source}) is not an Ed25519 key.`);
  }
  const derivedPubPem = createPublicKey(privKey).export({ type: "spki", format: "pem" }).toString("utf8").trim();

  if (verifyPinned) {
    if (!publicKeys || !Object.prototype.hasOwnProperty.call(publicKeys, keyId)) {
      throw new Error(`No pinned public key configured for keyId '${keyId}'.`);
    }
    const pinnedPubPem = createPublicKey(publicKeys[keyId]).export({ type: "spki", format: "pem" }).toString("utf8").trim();
    if (derivedPubPem !== pinnedPubPem) {
      throw new Error(
        `Signing private key (${source}) does not match pinned public key for keyId '${keyId}'.`
      );
    }
  }

  return { pem, source, keyId, publicKeyPem: derivedPubPem };
}
