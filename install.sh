#!/usr/bin/env sh
# Pinned-release, SHA-256-verified POSIX installer for agy-cmd (platform bundle or Node.js 20+ portable).
# Supports:
#   - Pinned remote release install:
#       curl -fsSL https://raw.githubusercontent.com/zou172866/Antigravity-agy-cmd/v4.1.0/install.sh | sh
#   - Local checkout / extracted archive install:
#       sh ./install.sh
#   - Offline SHA-256-verified ZIP install:
#       sh ./install.sh --archive ./agy-cmd-v4.1.0.zip --checksums ./SHA256SUMS.txt
set -eu

DEFAULT_VERSION="v4.1.0"
RELEASE_DOWNLOAD_BASE="https://github.com/zou172866/Antigravity-agy-cmd/releases/download"

SCRIPT_DIR=""
case "${0:-}" in
  */*|*.sh)
    if [ -f "$0" ]; then
      SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
    fi
    ;;
esac

if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/hooks/agy-cmd" ]; then
  if [ -L "$SCRIPT_DIR/hooks" ] || [ -L "$SCRIPT_DIR/hooks/agy-cmd" ] ||
     ! awk '/"hooks\/agy-cmd"/ {found=1} END {exit !found}' "$SCRIPT_DIR/sidecars/panel/bundle-manifest.json"; then
    echo "Unexpected native executable. Use a complete platform package." >&2
    exit 1
  fi
  exec "$SCRIPT_DIR/hooks/agy-cmd" installer "$@"
fi

find_legacy_python() {
  for CAND in python3 python; do
    if command -v "$CAND" >/dev/null 2>&1; then
      if "$CAND" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)' >/dev/null 2>&1; then
        printf '%s' "$CAND"
        return 0
      fi
    fi
  done
  return 1
}

EXPLICIT_VERSION=""
TARGET_VERSION=""
ARCHIVE_PATH=""
CHECKSUMS_PATH=""
EXPLICIT_SHA256=""

# Separate installer-specific options while preserving all remaining arguments for setup-auto-router.mjs
ORIG_COUNT="$#"
IDX=0
while [ "$IDX" -lt "$ORIG_COUNT" ]; do
  ARG="$1"
  shift
  IDX=$((IDX + 1))
  case "$ARG" in
    --version)
      if [ "$IDX" -ge "$ORIG_COUNT" ]; then
        echo "Error: --version requires a SemVer release tag (e.g. $DEFAULT_VERSION)." >&2
        exit 1
      fi
      EXPLICIT_VERSION="$1"
      shift
      IDX=$((IDX + 1))
      ;;
    --archive)
      if [ "$IDX" -ge "$ORIG_COUNT" ]; then
        echo "Error: --archive requires a ZIP file path." >&2
        exit 1
      fi
      ARCHIVE_PATH="$1"
      shift
      IDX=$((IDX + 1))
      ;;
    --checksums)
      if [ "$IDX" -ge "$ORIG_COUNT" ]; then
        echo "Error: --checksums requires a SHA256SUMS.txt file path." >&2
        exit 1
      fi
      CHECKSUMS_PATH="$1"
      shift
      IDX=$((IDX + 1))
      ;;
    --sha256)
      if [ "$IDX" -ge "$ORIG_COUNT" ]; then
        echo "Error: --sha256 requires a 64-character hex digest." >&2
        exit 1
      fi
      EXPLICIT_SHA256="$1"
      shift
      IDX=$((IDX + 1))
      ;;
    *)
      set -- "$@" "$ARG"
      ;;
  esac
done

if [ -n "$EXPLICIT_VERSION" ]; then
  TARGET_VERSION="$EXPLICIT_VERSION"
elif [ -z "$ARCHIVE_PATH" ]; then
  TARGET_VERSION="${AGY_CMD_VERSION:-}"
fi

require_node() {
  if ! command -v node >/dev/null 2>&1; then
    echo "Error: Node.js >= 20 is required. Install Node.js first: https://nodejs.org/" >&2
    exit 1
  fi
  if ! node -e 'process.exit((parseInt(process.versions.node,10)||0)>=20?0:1)' >/dev/null 2>&1; then
    NODE_VER="$(node -v 2>/dev/null || echo unknown)"
    echo "Error: Node.js >= 20 is required (found: $NODE_VER). Please upgrade Node.js: https://nodejs.org/" >&2
    exit 1
  fi
}

if [ -z "$ARCHIVE_PATH" ] && [ -z "$TARGET_VERSION" ] && [ -n "$SCRIPT_DIR" ]; then
  if [ -f "$SCRIPT_DIR/skills/agy-cmd/scripts/setup-auto-router.mjs" ]; then
    require_node
    exec node "$SCRIPT_DIR/skills/agy-cmd/scripts/setup-auto-router.mjs" --install "$@"
  elif [ -f "$SCRIPT_DIR/skills/agy-cmd/scripts/setup_auto_router.py" ]; then
    PY_BIN="$(find_legacy_python || true)"
    if [ -z "$PY_BIN" ]; then
      echo "Error: Installing legacy agy-cmd archive requires Python 3.8+ (current releases only require Node.js 20+)." >&2
      exit 1
    fi
    exec "$PY_BIN" -B "$SCRIPT_DIR/skills/agy-cmd/scripts/setup_auto_router.py" --install "$@"
  fi
fi

# Native artifacts are advertised by the release checksums. An invalid
# or unavailable advertised package must never trigger a portable fallback.
platform_id() {
  case "$(uname -m)" in
    x86_64|amd64) ARCH=amd64 ;;
    arm64|aarch64) ARCH=arm64 ;;
    *) return ;;
  esac
  case "$(uname -s)" in
    Linux) printf 'linux-%s' "$ARCH" ;;
    Darwin) printf 'darwin-%s' "$ARCH" ;;
  esac
}

checksum_for() {
  if [ ! -f "$1" ] || [ "$(wc -c < "$1")" -gt 65536 ]; then
    echo "Missing or oversized checksums file" >&2; exit 1
  fi
  LC_ALL=C awk -v name="$2" '{
    sub(/^\357\273\277/, ""); gsub(/\r/, ""); sub(/^\*/,"",$2); sub(/^.*[\/\\]/,"",$2)
    if ($2==name) {
      if (NF!=2 || length($1)!=64 || $1 !~ /^[0-9A-Fa-f]+$/ || (length(sum) && sum!=tolower($1))) exit 1
      sum=tolower($1)
    }
  } END { print sum }' < "$1"
}

download_file() {
  URL="$1"
  OUT="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --proto '=https' --tlsv1.2 --connect-timeout 10 --max-time 60 "$URL" -o "$OUT"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$OUT" --https-only --timeout=30 --tries=2 "$URL"
  else
    node -e 'const fs=require("node:fs");const max=16*1024*1024;const check=u=>{const x=new URL(u);if(x.protocol!=="https:"||x.username||x.password)process.exit(1);return x;};(async()=>{let u=check(process.argv[1]);const sig=AbortSignal.timeout(60000);for(let i=0;i<=4;i++){const r=await fetch(u,{redirect:"manual",signal:sig});if(r.url)check(r.url);if([301,302,303,307,308].includes(r.status)){const loc=r.headers.get("location");if(!loc)process.exit(1);u=check(new URL(loc,u).href);continue;}if(!r.ok)process.exit(1);const cl=Number(r.headers.get("content-length"));if(Number.isFinite(cl)&&cl>max)process.exit(1);if(!r.body)process.exit(1);const rd=r.body.getReader();const chunks=[];let sz=0;for(;;){const{value,done}=await rd.read();if(done){fs.writeFileSync(process.argv[2],Buffer.concat(chunks,sz));return;}sz+=value.byteLength;if(sz>max){rd.cancel().catch(()=>{});process.exit(1);}chunks.push(Buffer.from(value));}}process.exit(1);})().catch(()=>process.exit(1))' "$URL" "$OUT"
  fi
}

TMP_DIR="$(mktemp -d 2>/dev/null || mktemp -d -t 'agy-cmd-install')"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

PLATFORM="$(platform_id)"
EXPECTED=""
if [ -n "$ARCHIVE_PATH" ]; then
  if [ ! -f "$ARCHIVE_PATH" ]; then
    echo "Error: Archive file not found: $ARCHIVE_PATH" >&2; exit 1
  fi
  if [ -z "$CHECKSUMS_PATH" ] && [ -z "$EXPLICIT_SHA256" ]; then
    echo "Error: Offline archive install requires --checksums <SHA256SUMS.txt> or --sha256 <64-hex>." >&2; exit 1
  fi
  ZIP_FILE="$ARCHIVE_PATH"
  SUMS_FILE="$CHECKSUMS_PATH"
  NAME="${ARCHIVE_PATH##*/}"
else
  RAW_VER="${TARGET_VERSION:-$DEFAULT_VERSION}"
  TAG="$(printf '%s\n' "$RAW_VER" | awk '/^[[:space:]]*v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)[[:space:]]*$/ { gsub(/[[:space:]v]/, ""); tag="v"$0 } END { if (NR==1) print tag }')"
  if [ -z "$TAG" ]; then
    echo "Error: Invalid release version '$RAW_VER'. Expected a SemVer release tag such as '$DEFAULT_VERSION' (mutable branches like 'main' are not allowed)." >&2
    exit 1
  fi
  TARGET_VERSION="$TAG"
  SUMS_FILE="$TMP_DIR/SHA256SUMS.txt"
  download_file "$RELEASE_DOWNLOAD_BASE/$TAG/SHA256SUMS.txt" "$SUMS_FILE"
  if [ -n "$PLATFORM" ]; then
    NAME="agy-cmd-$TAG-$PLATFORM.zip"
    EXPECTED="$(checksum_for "$SUMS_FILE" "$NAME")"
  fi
  if [ -z "$EXPECTED" ]; then
    require_node
    NAME="agy-cmd-$TAG.zip"
  elif [ -n "$EXPLICIT_SHA256" ] && [ "$(printf '%s' "$EXPLICIT_SHA256" | tr A-F a-f)" != "$EXPECTED" ]; then
    echo "SHA-256 pin disagrees with release checksums" >&2; exit 1
  fi
  ZIP_FILE="$TMP_DIR/$NAME"
  download_file "$RELEASE_DOWNLOAD_BASE/$TAG/$NAME" "$ZIP_FILE"
fi

# Read only a fixed entry from a private, digest-checked copy. The executable
# independently validates the complete archive and its architecture.
case "$NAME" in
agy-cmd-v*-linux-*.zip|agy-cmd-v*-darwin-*.zip|agy-cmd-v*-windows-*.zip)
  BASE="${NAME%-$PLATFORM.zip}"
  if [ -z "$PLATFORM" ] || [ "$BASE" = "$NAME" ] || ! printf '%s\n' "$BASE" | awk '/^agy-cmd-v[0-9]+\.[0-9]+\.[0-9]+$/ {ok=1} END {exit !(NR==1 && ok)}'; then
    echo "Expected a matching platform archive" >&2; exit 1
  fi
  if [ "$(wc -c < "$ZIP_FILE")" -gt 16777216 ]; then
    echo "Oversized archive" >&2; exit 1
  fi
  if [ -n "$ARCHIVE_PATH" ]; then
    EXPECTED="$EXPLICIT_SHA256"
    if [ -z "$EXPECTED" ]; then EXPECTED="$(checksum_for "$SUMS_FILE" "$NAME")"; fi
    ZIP="$TMP_DIR/$NAME"
    cat < "$ZIP_FILE" > "$ZIP"
  else
    ZIP="$ZIP_FILE"
  fi
  if command -v sha256sum >/dev/null 2>&1; then
    ACTUAL="$(sha256sum < "$ZIP")"
  else
    ACTUAL="$(shasum -a 256 < "$ZIP")"
  fi
  EXPECTED="$(printf '%s' "$EXPECTED" | tr A-F a-f)"
  if [ "${#EXPECTED}" -ne 64 ] || [ "${ACTUAL%% *}" != "$EXPECTED" ]; then
    echo "SHA-256 verification failed" >&2; exit 1
  fi
  command -v unzip >/dev/null 2>&1 || { echo "Install unzip or use the extracted platform bundle" >&2; exit 1; }
  (ulimit -f 98304 2>/dev/null || :; unzip -p "$ZIP" "$BASE/hooks/agy-cmd" > "$TMP_DIR/agy-cmd")
  chmod 700 "$TMP_DIR/agy-cmd"
  if [ -n "$TARGET_VERSION" ]; then set -- --version "$TARGET_VERSION" "$@"; fi
  "$TMP_DIR/agy-cmd" installer --archive "$ZIP" --sha256 "$EXPECTED" "$@"
  exit $?
  ;;
esac

if [ -n "$ARCHIVE_PATH" ]; then require_node; fi
UNPACK_DIR="$TMP_DIR/unpacked"
mkdir -p "$UNPACK_DIR"
EXTRACT_JS="$TMP_DIR/extract.cjs"
cat <<'NODE_EXTRACT' >"$EXTRACT_JS"
// AGY_CMD_INSTALLER_ZIP_START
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
const fail = (msg) => { process.stderr.write(msg + "\n"); process.exit(1); };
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
  for (const rawLine of fs.readFileSync(sumsPath, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (m && path.posix.basename(m[2].trim().replace(/\\/g, "/")) === assetName) found.add(m[1].toLowerCase());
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
  const norm = rawName.replace(/\\/g, "/");
  const trimmed = norm.replace(/\/+$/, "");
  const segs = trimmed ? trimmed.split("/") : [];
  if (
    !norm || !trimmed || norm.startsWith("/") || /^[A-Za-z]:/.test(norm) || norm.includes("\0") ||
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
  if (fs.existsSync(mjs) && fs.statSync(mjs).isFile()) return "mjs\t" + actualHex + "\t" + mjs;
  const py = path.join(root, "skills", "agy-cmd", "scripts", "setup_auto_router.py");
  if (fs.existsSync(py) && fs.statSync(py).isFile()) return "py\t" + actualHex + "\t" + py;
  return "";
};
let found = findSetup(outDir);
if (!found) {
  const subs = fs.readdirSync(outDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  if (subs.length === 1) found = findSetup(path.join(outDir, subs[0].name));
}
if (!found) fail("Error: Verified archive did not contain skills/agy-cmd/scripts/setup-auto-router.mjs or setup_auto_router.py.");
process.stdout.write(found + "\n");
// AGY_CMD_INSTALLER_ZIP_END
NODE_EXTRACT

SETUP_INFO="$(node "$EXTRACT_JS" "--zip=$ZIP_FILE" "--sums=$SUMS_FILE" "--sha=$EXPLICIT_SHA256" "--out=$UNPACK_DIR")"
SETUP_KIND="$(printf '%s' "$SETUP_INFO" | cut -f1)"
VERIFIED_SHA="$(printf '%s' "$SETUP_INFO" | cut -f2)"
SETUP_SCRIPT="$(printf '%s' "$SETUP_INFO" | cut -f3-)"
echo "[agy-cmd] SHA-256 verified ($VERIFIED_SHA)."

if [ "$SETUP_KIND" = "mjs" ]; then
  node "$SETUP_SCRIPT" --install "$@"
else
  PY_BIN="$(find_legacy_python || true)"
  if [ -z "$PY_BIN" ]; then
    echo "Error: Installing legacy agy-cmd archive requires Python 3.8+ (current releases only require Node.js 20+)." >&2
    exit 1
  fi
  "$PY_BIN" -B "$SETUP_SCRIPT" --install "$@"
fi
