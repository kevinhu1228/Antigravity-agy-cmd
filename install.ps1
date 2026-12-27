<#
.SYNOPSIS
  Pinned-release, SHA-256-verified Windows installer for agy-cmd (platform bundle or Node.js 20+ portable).
  Supports:
    - Pinned remote release install:
        irm https://raw.githubusercontent.com/zou172866/Antigravity-agy-cmd/v3.1.0/install.ps1 | iex
    - Local checkout / extracted archive install:
        .\install.ps1
    - Offline SHA-256-verified ZIP install:
        .\install.ps1 --archive .\agy-cmd-v3.1.0.zip --checksums .\SHA256SUMS.txt
#>
$ErrorActionPreference = "Stop"
$ScriptPath = $MyInvocation.MyCommand.Path
$DefaultVersion = "v3.1.0"
$ReleaseDownloadBase = "https://github.com/zou172866/Antigravity-agy-cmd/releases/download"

function Fail-Install([string]$Message, [int]$Code = 1) {
  if ($ScriptPath) {
    Write-Error $Message
    exit $Code
  }
  throw $Message
}

function Find-LegacyPython {
  foreach ($Cand in @("python", "python3")) {
    if (Get-Command $Cand -ErrorAction SilentlyContinue) {
      $PyExit = 1
      $prevEap = $ErrorActionPreference
      try {
        $ErrorActionPreference = "Continue"
        & $Cand -c "import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)" 2>$null
        $PyExit = $LASTEXITCODE
      } finally {
        $ErrorActionPreference = $prevEap
      }
      if ($PyExit -eq 0) { return $Cand }
    }
  }
  return ""
}

function Normalize-ReleaseTag([string]$Raw) {
  if ([string]::IsNullOrWhiteSpace($Raw)) { return $DefaultVersion }
  $trimmed = $Raw.Trim()
  if ($trimmed -notmatch '^v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$') {
    Fail-Install "Invalid release version '$Raw'. Expected a SemVer release tag such as '$DefaultVersion' (mutable branches like 'main' are not allowed)."
  }
  if ($trimmed.StartsWith("v")) { return $trimmed }
  return "v$trimmed"
}

function Download-HttpsFile([string]$Url, [string]$OutFile, [int]$TimeoutSec = 60, [long]$MaxBytes = 16777216) {
  $currentUri = [System.Uri]$Url
  for ($hop = 0; $hop -le 4; $hop++) {
    if ($currentUri.Scheme -cne "https" -or -not [string]::IsNullOrEmpty($currentUri.UserInfo)) {
      Fail-Install "Refusing non-HTTPS or credentialed URL: $($currentUri.AbsoluteUri)"
    }
    $req = [System.Net.HttpWebRequest]::Create($currentUri)
    $req.Method = "GET"
    $req.AllowAutoRedirect = $false
    $req.Timeout = $TimeoutSec * 1000
    $req.ReadWriteTimeout = $TimeoutSec * 1000
    $req.UserAgent = "agy-cmd-installer"
    $resp = $null
    try {
      $resp = [System.Net.HttpWebResponse]$req.GetResponse()
    } catch [System.Net.WebException] {
      if ($_.Exception.Response) { $resp = [System.Net.HttpWebResponse]$_.Exception.Response } else { throw }
    }
    try {
      $code = [int]$resp.StatusCode
      if ($code -in 301, 302, 303, 307, 308) {
        $loc = $resp.Headers["Location"]
        if ([string]::IsNullOrWhiteSpace($loc)) { Fail-Install "Redirect missing Location header for $($currentUri.AbsoluteUri)" }
        $currentUri = New-Object System.Uri($currentUri, $loc)
        continue
      }
      if ($code -lt 200 -or $code -ge 300) { Fail-Install "Download failed (HTTP $code): $($currentUri.AbsoluteUri)" }
      if ($resp.ContentLength -gt $MaxBytes) { Fail-Install "Remote file exceeds safety size limit ($MaxBytes bytes): $($currentUri.AbsoluteUri)" }
      $inStream = $resp.GetResponseStream()
      $outStream = [System.IO.File]::Open($OutFile, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
      try {
        $buf = New-Object byte[] 65536
        [long]$total = 0
        while (($read = $inStream.Read($buf, 0, $buf.Length)) -gt 0) {
          $total += $read
          if ($total -gt $MaxBytes) { Fail-Install "Downloaded payload exceeds safety size limit ($MaxBytes bytes): $($currentUri.AbsoluteUri)" }
          $outStream.Write($buf, 0, $read)
        }
      } finally {
        $outStream.Dispose()
        $inStream.Dispose()
      }
      return
    } finally {
      $resp.Dispose()
    }
  }
  Fail-Install "Too many redirects downloading $Url"
}

function Format-Win32Arg([string]$Arg) {
  if ($null -eq $Arg -or $Arg.Length -eq 0) { return '""' }
  if ($Arg -notmatch '[\s"]') { return $Arg }
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append('"')
  $bsCount = 0
  for ($k = 0; $k -lt $Arg.Length; $k++) {
    $ch = $Arg[$k]
    if ($ch -eq '\') {
      $bsCount++
    } elseif ($ch -eq '"') {
      [void]$sb.Append('\', ($bsCount * 2) + 1)
      [void]$sb.Append('"')
      $bsCount = 0
    } else {
      if ($bsCount -gt 0) { [void]$sb.Append('\', $bsCount); $bsCount = 0 }
      [void]$sb.Append($ch)
    }
  }
  if ($bsCount -gt 0) { [void]$sb.Append('\', $bsCount * 2) }
  [void]$sb.Append('"')
  return $sb.ToString()
}

function Invoke-ExternalProcess([string]$FilePath, [object[]]$ArgumentList) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $FilePath
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = New-Object System.Text.UTF8Encoding($false)
  $psi.StandardErrorEncoding = New-Object System.Text.UTF8Encoding($false)
  $formatted = @()
  foreach ($a in $ArgumentList) { $formatted += (Format-Win32Arg ([string]$a)) }
  $psi.Arguments = ($formatted -join " ")
  $proc = [System.Diagnostics.Process]::Start($psi)
  try {
    $errTask = $proc.StandardError.ReadToEndAsync()
    $out = $proc.StandardOutput.ReadToEnd()
    $proc.WaitForExit()
    $err = $errTask.GetAwaiter().GetResult()
    if ($out.Length -gt 0) {
      [Console]::Out.Write($out)
    }
    if ($err.Length -gt 0) {
      [Console]::Error.Write($err)
    }
    return [int]$proc.ExitCode
  } finally {
    $proc.Dispose()
  }
}

# Local platform bundles always use their own executable. The portable
# installer below is reserved for checkouts and the existing universal ZIP.
if ($ScriptPath) {
  $NativeDir = Split-Path -Parent $ScriptPath
  $Native = Join-Path $NativeDir "hooks\agy-cmd.exe"
  if (Test-Path -LiteralPath $Native -PathType Leaf) {
    $ManifestPath = Join-Path $NativeDir "sidecars\panel\bundle-manifest.json"
    $Payload = Get-Content -Raw -LiteralPath $ManifestPath -Encoding UTF8 | ConvertFrom-Json
    if ($Payload.requiredFiles -cnotcontains "hooks/agy-cmd.exe" -or
        ((Get-Item -LiteralPath $Native).Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        ((Get-Item -LiteralPath (Split-Path -Parent $Native)).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      Fail-Install "Unexpected native executable. Use a complete platform package."
    }
    $NativeExit = Invoke-ExternalProcess -FilePath $Native -ArgumentList (@("installer") + $args)
    exit $NativeExit
  }
}

$ExplicitVersion = ""
$ArchivePath = ""
$ChecksumsPath = ""
$ExplicitSha256 = ""
$ForwardArgs = @()

for ($i = 0; $i -lt $args.Count; $i++) {
  $tok = [string]$args[$i]
  if (($tok -eq "--version" -or $tok -eq "-Version") -and ($i + 1 -lt $args.Count)) {
    $ExplicitVersion = [string]$args[++$i]
  } elseif (($tok -eq "--archive" -or $tok -eq "-Archive") -and ($i + 1 -lt $args.Count)) {
    $ArchivePath = [string]$args[++$i]
  } elseif (($tok -eq "--checksums" -or $tok -eq "-Checksums") -and ($i + 1 -lt $args.Count)) {
    $ChecksumsPath = [string]$args[++$i]
  } elseif (($tok -eq "--sha256" -or $tok -eq "-Sha256") -and ($i + 1 -lt $args.Count)) {
    $ExplicitSha256 = [string]$args[++$i]
  } else {
    $ForwardArgs += $tok
  }
}
$TargetVersion = if ($ExplicitVersion) { $ExplicitVersion } elseif (-not $ArchivePath -and $env:AGY_CMD_VERSION) { $env:AGY_CMD_VERSION } else { "" }

function Get-NativePlatform {
  try { $arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString() }
  catch { $arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE } }
  if ($arch -in "X64", "AMD64") { return "windows-amd64" }
  if ($arch -eq "Arm64") { return "windows-arm64" }
  return ""
}

function Get-NativeDigest([string]$Sums, [string]$Name) {
  if (-not $Sums -or (Get-Item -LiteralPath $Sums).Length -gt 65536) { Fail-Install "Missing or oversized checksums file" }
  $hash = ""
  foreach ($line in [IO.File]::ReadLines((Resolve-Path -LiteralPath $Sums).Path)) {
    if ($line.TrimStart([char]0xFEFF).Trim() -match '^(\S+)\s+\*?(.+)$' -and [IO.Path]::GetFileName($Matches[2]) -ceq $Name) {
      $item = $Matches[1]
      if ($item -notmatch '^[a-f0-9]{64}$' -or ($hash -and $hash -ne $item)) { Fail-Install "Invalid or conflicting SHA-256 digests" }
      $hash = $item
    }
  }
  return $hash
}

function Require-Node {
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Fail-Install "Node.js >= 20 is required. Install Node.js first: https://nodejs.org/"
  }
  $NodeMajorRaw = ""
  $NodeExit = 1
  $prevEap = $ErrorActionPreference
  try {
    $ErrorActionPreference = "Continue"
    $NodeMajorRaw = (& node -e "process.stdout.write(String(parseInt(process.versions.node,10)||0))" 2>$null)
    $NodeExit = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevEap
  }
  $NodeMajor = 0
  [void][int]::TryParse([string]$NodeMajorRaw, [ref]$NodeMajor)
  if ($NodeExit -ne 0 -or $NodeMajor -lt 20) {
    $NodeVerStr = ""
    $prevEap = $ErrorActionPreference
    try {
      $ErrorActionPreference = "Continue"
      $NodeVerStr = (& node -v 2>$null | Out-String).Trim()
    } finally {
      $ErrorActionPreference = $prevEap
    }
    Fail-Install "Node.js >= 20 is required (found: $NodeVerStr). Please upgrade Node.js: https://nodejs.org/"
  }
}

$ScriptDir = if ($ScriptPath) { Split-Path -Parent $ScriptPath } else { "" }
$LocalMjs = if ($ScriptDir) { Join-Path $ScriptDir "skills\agy-cmd\scripts\setup-auto-router.mjs" } else { "" }
$LocalPy = if ($ScriptDir) { Join-Path $ScriptDir "skills\agy-cmd\scripts\setup_auto_router.py" } else { "" }
$SetupKind = ""
$SetupScript = ""
$TempWorkDir = ""

try {
  if ((-not $ArchivePath) -and (-not $TargetVersion) -and $LocalMjs -and (Test-Path -LiteralPath $LocalMjs -PathType Leaf)) {
    Require-Node
    $SetupKind = "mjs"
    $SetupScript = $LocalMjs
  } elseif ((-not $ArchivePath) -and (-not $TargetVersion) -and $LocalPy -and (Test-Path -LiteralPath $LocalPy -PathType Leaf)) {
    $SetupKind = "py"
    $SetupScript = $LocalPy
  } else {
    $TempWorkDir = Join-Path ([System.IO.Path]::GetTempPath()) ("agy-cmd-bootstrap-" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Force -Path $TempWorkDir | Out-Null

    $SumsArg = ""
    $Platform = Get-NativePlatform
    $Expected = ""
    if ($ArchivePath) {
      if (-not (Test-Path -LiteralPath $ArchivePath -PathType Leaf)) { Fail-Install "Archive file not found: $ArchivePath" }
      if ((-not $ChecksumsPath) -and (-not $ExplicitSha256)) {
        Fail-Install "Offline archive install requires --checksums <SHA256SUMS.txt> or --sha256 <64-hex>."
      }
      $ZipFile = (Resolve-Path -LiteralPath $ArchivePath).Path
      $SumsArg = $ChecksumsPath
    } else {
      $Tag = Normalize-ReleaseTag $TargetVersion
      $SumsUrl = "$ReleaseDownloadBase/$Tag/SHA256SUMS.txt"
      $SumsFile = Join-Path $TempWorkDir "SHA256SUMS.txt"

      try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
      } catch {}

      Download-HttpsFile -Url $SumsUrl -OutFile $SumsFile -TimeoutSec 30 -MaxBytes 65536
      $TargetVersion = $Tag
      $AssetName = "agy-cmd-$Tag-$Platform.zip"
      if ($Platform) { $Expected = Get-NativeDigest $SumsFile $AssetName }
      if (-not $Expected) {
        Require-Node
        $AssetName = "agy-cmd-$Tag.zip"
      } elseif ($ExplicitSha256 -and $Expected -ne $ExplicitSha256.Trim()) {
        Fail-Install "SHA-256 pin disagrees with release checksums"
      }
      $ZipFile = Join-Path $TempWorkDir $AssetName
      Download-HttpsFile -Url "$ReleaseDownloadBase/$Tag/$AssetName" -OutFile $ZipFile -TimeoutSec 60 -MaxBytes (16 * 1024 * 1024)
      $SumsArg = $SumsFile
    }

    # Only the fixed executable entry is extracted. It checks the whole
    # package, digest and image architecture before starting the chosen CLI.
    $FileName = [IO.Path]::GetFileName($ZipFile)
    if ($FileName -cmatch '^(agy-cmd-v[0-9]+\.[0-9]+\.[0-9]+)-((?:windows|darwin|linux)-[a-z0-9]+)\.zip$') {
      $BaseName = $Matches[1]
      if ($Matches[2] -cne $Platform) { Fail-Install "Expected a matching platform archive" }
      if ($ArchivePath) {
        $Expected = $ExplicitSha256.Trim()
        if (-not $Expected) { $Expected = Get-NativeDigest $SumsArg $FileName }
      }
      if ($Expected -notmatch '^[a-f0-9]{64}$' -or (Get-Item -LiteralPath $ZipFile).Length -gt 16777216) {
        Fail-Install "Invalid SHA-256 or oversized archive"
      }
      $Snapshot = Join-Path $TempWorkDir $FileName
      $CLI = Join-Path $TempWorkDir "agy-cmd.exe"
      if ($ArchivePath) { [IO.File]::Copy($ZipFile, $Snapshot) }
      if ((Get-FileHash -LiteralPath $Snapshot -Algorithm SHA256).Hash -ne $Expected) { Fail-Install "SHA-256 verification failed" }
      Add-Type -AssemblyName System.IO.Compression.FileSystem
      $Archive = [IO.Compression.ZipFile]::OpenRead($Snapshot)
      try {
        $Entry = $Archive.GetEntry("$BaseName/hooks/agy-cmd.exe")
        if (-not $Entry -or $Entry.Length -le 0 -or $Entry.Length -gt 50331648) { Fail-Install "Missing or invalid native executable" }
        [IO.Compression.ZipFileExtensions]::ExtractToFile($Entry, $CLI)
      } finally { $Archive.Dispose() }
      if ($TargetVersion) { $ForwardArgs += @("--version", $TargetVersion) }
      $CliExit = Invoke-ExternalProcess -FilePath $CLI -ArgumentList (@("installer", "--archive", $Snapshot, "--sha256", $Expected) + $ForwardArgs)
      if ($CliExit -ne 0) { Fail-Install "Native installation failed" $CliExit }
      return
    }

    if ($ArchivePath) { Require-Node }
    $UnpackDir = Join-Path $TempWorkDir "unpacked"
    New-Item -ItemType Directory -Force -Path $UnpackDir | Out-Null

    $ExtractCode = @'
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
'@
    $ExtractScript = Join-Path $TempWorkDir "extract.cjs"
    [System.IO.File]::WriteAllText($ExtractScript, $ExtractCode, (New-Object System.Text.UTF8Encoding($false)))

    $ExtractOut = ""
    $ExtractExit = 1
    $prevEap = $ErrorActionPreference
    try {
      $ErrorActionPreference = "Continue"
      $ExtractOut = (& node $ExtractScript "--zip=$ZipFile" "--sums=$SumsArg" "--sha=$ExplicitSha256" "--out=$UnpackDir" | Out-String).Trim()
      $ExtractExit = $LASTEXITCODE
    } finally {
      $ErrorActionPreference = $prevEap
    }
    if ($ExtractExit -ne 0 -or -not $ExtractOut) {
      Fail-Install "Failed to verify or safely extract archive." $(if ($ExtractExit -ne 0) { $ExtractExit } else { 1 })
    }
    $Parts = $ExtractOut -split "`t", 3
    if ($Parts.Count -ne 3 -or -not $Parts[2]) {
      Fail-Install "Unexpected archive entrypoint output: $ExtractOut"
    }
    $SetupKind = $Parts[0].Trim()
    $VerifiedSha = $Parts[1].Trim()
    $SetupScript = $Parts[2].Trim()
    Write-Host "[agy-cmd] SHA-256 verified ($VerifiedSha)."
  }

  $RunExit = 1
  if ($SetupKind -eq "mjs") {
    $NodeBin = (Get-Command node -ErrorAction Stop).Source
    $RunExit = Invoke-ExternalProcess -FilePath $NodeBin -ArgumentList (@($SetupScript, "--install") + $ForwardArgs)
  } else {
    $PythonBin = Find-LegacyPython
    if (-not $PythonBin) {
      Fail-Install "Installing legacy agy-cmd archive requires Python 3.8+ (current releases only require Node.js 20+)."
    }
    $PythonExe = (Get-Command $PythonBin -ErrorAction Stop).Source
    $RunExit = Invoke-ExternalProcess -FilePath $PythonExe -ArgumentList (@("-B", $SetupScript, "--install") + $ForwardArgs)
  }
  if ($RunExit -ne 0) {
    Fail-Install "agy-cmd installer failed with exit code $RunExit" $RunExit
  }
} finally {
  if ($TempWorkDir -and (Test-Path -LiteralPath $TempWorkDir)) {
    Remove-Item -LiteralPath $TempWorkDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
