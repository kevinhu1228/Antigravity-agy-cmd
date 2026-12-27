#!/usr/bin/env node
/**
 * Single-source pure-Node ZIP SHA-256 verifier & safe extractor shared by
 * `install.ps1` and `install.sh` (embedded verbatim so piped installs stay standalone).
 *
 * Security invariants (parity with legacy installer):
 *   - Unique SHA-256 lookup in SHA256SUMS.txt or explicit 64-hex --sha256 with timingSafeEqual
 *   - <= 2,000 archive entries, <= 64 MiB declared AND actual uncompressed size
 *   - Stored (0) + Deflate (8) with EOCD / Central Directory / Local Header + CRC-32 checks
 *   - Rejects path traversal, absolute/drive paths, encrypted entries, ZIP64 sentinels,
 *     and Unix symlinks / FIFOs / device nodes / sockets
 *   - Supports both flat and single top-level directory archives
 *   - Resolves `setup-auto-router.mjs` first, falling back to `setup_auto_router.py` for legacy ZIPs
 */

export const INSTALLER_ZIP_MARKER_START = "// AGY_CMD_INSTALLER_ZIP_START";
export const INSTALLER_ZIP_MARKER_END = "// AGY_CMD_INSTALLER_ZIP_END";

export const INSTALLER_ZIP_NODE_SCRIPT = `${INSTALLER_ZIP_MARKER_START}
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const rawArgs = process.argv.slice(2);
const opt = (prefix, idx) => {
  const hit = rawArgs.find((a) => a.startsWith(prefix));
  return hit !== undefined ? hit.slice(prefix.length) : (rawArgs[idx] || "");
};
const zipPath = opt("--zip=", 0);
const sumsPath = opt("--sums=", 1);
const explicitShaRaw = opt("--sha=", 2);
const outDirRaw = opt("--out=", 3);
const fail = (msg) => { process.stderr.write(msg + "\\n"); process.exit(1); };
const outDir = path.resolve(outDirRaw || "");
const assetName = path.basename(zipPath || "");
const explicitSha = String(explicitShaRaw || "").trim().toLowerCase();

let expectedHex = "";
if (explicitSha) {
  if (!/^[0-9a-f]{64}$/.test(explicitSha)) fail("Error: Invalid --sha256 digest: expected 64 hex characters.");
  expectedHex = explicitSha;
} else {
  if (!sumsPath || !fs.existsSync(sumsPath) || !fs.statSync(sumsPath).isFile()) {
    fail("Error: Checksums file not found: " + sumsPath);
  }
  const found = new Set();
  for (const rawLine of fs.readFileSync(sumsPath, "utf8").replace(/^\\uFEFF/, "").split(/\\r?\\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^([0-9a-fA-F]{64})\\s+\\*?(.+)$/.exec(line);
    if (m && path.posix.basename(m[2].trim().replace(/\\\\/g, "/")) === assetName) found.add(m[1].toLowerCase());
  }
  if (found.size !== 1) fail("Error: Could not find a unique SHA-256 entry for '" + assetName + "' in " + sumsPath + ".");
  expectedHex = [...found][0];
}

const buf = fs.readFileSync(zipPath);
const actualBuf = crypto.createHash("sha256").update(buf).digest();
const actualHex = actualBuf.toString("hex");
const expectedBuf = Buffer.from(expectedHex, "hex");
if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
  fail("Error: SHA-256 verification failed for " + assetName + "! Expected " + expectedHex + ", got " + actualHex + ". Aborting without unpacking.");
}

const crcTable = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  crcTable[i] = c >>> 0;
}
const crc32 = (b) => {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

if (buf.length < 22) fail("Error: Invalid ZIP archive.");
let eocd = -1;
for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
  if (buf.readUInt32LE(i) === 0x06054b50 && i + 22 + buf.readUInt16LE(i + 20) === buf.length) { eocd = i; break; }
}
if (eocd < 0) fail("Error: Invalid ZIP archive (missing EOCD).");
const diskNum = buf.readUInt16LE(eocd + 4);
const cdDisk = buf.readUInt16LE(eocd + 6);
const diskEntries = buf.readUInt16LE(eocd + 8);
const totalEntries = buf.readUInt16LE(eocd + 10);
const cdSize = buf.readUInt32LE(eocd + 12);
const cdOffset = buf.readUInt32LE(eocd + 16);
if (diskNum !== 0 || cdDisk !== 0 || diskEntries !== totalEntries || totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff || cdOffset + cdSize !== eocd) {
  fail("Error: Unsupported or corrupted ZIP archive.");
}
if (totalEntries > 2000) fail("Error: Too many entries in archive.");

const MAX_UNCOMPRESSED = 64 * 1024 * 1024;
const entries = [];
let pos = cdOffset;
let declaredTotal = 0;
const isInsideOut = (target) => {
  const rel = path.relative(outDir, target);
  return rel === "" || (!path.isAbsolute(rel) && rel.split(path.sep)[0] !== "..");
};

for (let i = 0; i < totalEntries; i++) {
  if (pos + 46 > eocd || buf.readUInt32LE(pos) !== 0x02014b50) fail("Error: Corrupted ZIP central directory.");
  const flags = buf.readUInt16LE(pos + 8);
  const method = buf.readUInt16LE(pos + 10);
  const expectedCrc = buf.readUInt32LE(pos + 16);
  const compSize = buf.readUInt32LE(pos + 20);
  const uncompSize = buf.readUInt32LE(pos + 24);
  const nameLen = buf.readUInt16LE(pos + 28);
  const extraLen = buf.readUInt16LE(pos + 30);
  const commentLen = buf.readUInt16LE(pos + 32);
  const entryDisk = buf.readUInt16LE(pos + 34);
  const extAttr = buf.readUInt32LE(pos + 38);
  const localOff = buf.readUInt32LE(pos + 42);
  const nextPos = pos + 46 + nameLen + extraLen + commentLen;
  if (nextPos > eocd || entryDisk !== 0) fail("Error: Corrupted ZIP entry.");
  if ((flags & 0x0041) !== 0 || (method !== 0 && method !== 8) || compSize === 0xffffffff || uncompSize === 0xffffffff || localOff === 0xffffffff) {
    fail("Error: Unsupported ZIP entry flags or compression.");
  }
  const rawName = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
  const norm = rawName.replace(/\\\\/g, "/");
  const trimmed = norm.replace(/\\/+$/, "");
  const segs = trimmed ? trimmed.split("/") : [];
  if (
    !norm || !trimmed || norm.startsWith("/") || /^[A-Za-z]:/.test(norm) || norm.includes("\\0") ||
    segs.some((seg) => !seg || seg === "." || seg === "..")
  ) {
    fail("Error: Unsafe archive path: " + rawName);
  }
  const unixMode = (extAttr >>> 16) & 0o170000;
  if (unixMode === 0o120000 || unixMode === 0o010000 || unixMode === 0o020000 || unixMode === 0o060000 || unixMode === 0o140000) {
    fail("Error: Unsafe special entry not allowed: " + rawName);
  }
  declaredTotal += uncompSize;
  if (declaredTotal > MAX_UNCOMPRESSED) fail("Error: Archive uncompressed size exceeds safety limit.");
  const target = path.resolve(outDir, norm);
  if (!isInsideOut(target)) fail("Error: Path traversal blocked: " + rawName);
  entries.push({ rawName, norm, target, method, expectedCrc, compSize, uncompSize, extAttr, localOff });
  pos = nextPos;
}

let actualTotal = 0;
for (const e of entries) {
  const isDirEntry = e.norm.endsWith("/") || (((e.extAttr >>> 16) & 0o170000) === 0o040000);
  if (isDirEntry) { fs.mkdirSync(e.target, { recursive: true }); continue; }
  if (e.localOff + 30 > cdOffset || buf.readUInt32LE(e.localOff) !== 0x04034b50) fail("Error: Corrupted ZIP local header.");
  const lNameLen = buf.readUInt16LE(e.localOff + 26);
  const lExtraLen = buf.readUInt16LE(e.localOff + 28);
  const dataStart = e.localOff + 30 + lNameLen + lExtraLen;
  const dataEnd = dataStart + e.compSize;
  if (dataEnd > cdOffset) fail("Error: Corrupted ZIP data bounds.");
  const compSlice = buf.subarray(dataStart, dataEnd);
  const remaining = MAX_UNCOMPRESSED - actualTotal;
  if (remaining < 0) fail("Error: Archive actual uncompressed size exceeds safety limit.");
  let data;
  try {
    data = e.method === 0 ? compSlice : zlib.inflateRawSync(compSlice, { maxOutputLength: Math.max(1, remaining) });
  } catch {
    fail("Error: Archive actual uncompressed size exceeds safety limit or invalid deflate stream.");
  }
  if (data.length > remaining) fail("Error: Archive actual uncompressed size exceeds safety limit.");
  actualTotal += data.length;
  if (actualTotal > MAX_UNCOMPRESSED || data.length !== e.uncompSize || crc32(data) !== e.expectedCrc) {
    fail("Error: Archive integrity or size verification failed for: " + e.rawName);
  }
  if (e.target === outDir) fail("Error: Unsafe archive path: " + e.rawName);
  fs.mkdirSync(path.dirname(e.target), { recursive: true });
  fs.writeFileSync(e.target, data);
  if (process.platform !== "win32" && (((e.extAttr >>> 16) & 0o111) !== 0)) {
    try { fs.chmodSync(e.target, 0o755); } catch {}
  }
}

const findSetup = (root) => {
  const mjs = path.join(root, "skills", "agy-cmd", "scripts", "setup-auto-router.mjs");
  if (fs.existsSync(mjs) && fs.statSync(mjs).isFile()) return "mjs\\t" + actualHex + "\\t" + mjs;
  const py = path.join(root, "skills", "agy-cmd", "scripts", "setup_auto_router.py");
  if (fs.existsSync(py) && fs.statSync(py).isFile()) return "py\\t" + actualHex + "\\t" + py;
  return "";
};
let found = findSetup(outDir);
if (!found) {
  const subs = fs.readdirSync(outDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  if (subs.length === 1) found = findSetup(path.join(outDir, subs[0].name));
}
if (!found) fail("Error: Verified archive did not contain skills/agy-cmd/scripts/setup-auto-router.mjs or setup_auto_router.py.");
process.stdout.write(found + "\\n");
${INSTALLER_ZIP_MARKER_END}`;

export function extractInstallerZipBlock(scriptText) {
  const norm = String(scriptText || "").replace(/\r\n/g, "\n");
  const start = norm.indexOf(INSTALLER_ZIP_MARKER_START);
  const end = norm.indexOf(INSTALLER_ZIP_MARKER_END);
  if (start < 0 || end < start) return "";
  return norm.slice(start, end + INSTALLER_ZIP_MARKER_END.length);
}

export function syncInstallers(repoRoot) {
  const targets = [
    { rel: "install.ps1", eol: "\r\n" },
    { rel: "install.sh", eol: "\n" }
  ];
  for (const { rel, eol } of targets) {
    const fp = path.join(repoRoot, rel);
    const raw = fs.readFileSync(fp, "utf8").replace(/\r\n/g, "\n");
    const s = raw.indexOf(INSTALLER_ZIP_MARKER_START);
    const e = raw.indexOf(INSTALLER_ZIP_MARKER_END);
    if (s < 0 || e < s) throw new Error(`Missing installer ZIP markers in ${rel}`);
    const next = raw.slice(0, s) + INSTALLER_ZIP_NODE_SCRIPT + raw.slice(e + INSTALLER_ZIP_MARKER_END.length);
    fs.writeFileSync(fp, eol === "\r\n" ? next.replace(/\n/g, "\r\n") : next, "utf8");
  }
}

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (process.argv.includes("--sync")) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  syncInstallers(root);
  console.log("Synced INSTALLER_ZIP_NODE_SCRIPT into install.ps1 (CRLF) and install.sh (LF).");
}
