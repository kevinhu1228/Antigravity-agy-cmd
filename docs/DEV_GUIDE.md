# agy-cmd Repository Guide

## Architecture
- One Go executable serves all five hooks, the existing panel, CLI, optional MCP and update recovery. See [design](go-runtime/design.md) and [compatibility](go-runtime/matrix.md).
- The portable ZIP and source checkout use Node.js 20+. Preserve the standalone skill and legacy Python CLI. Native launchers forward to Go.
- Use Go 1.24+ (standard library, `CGO_ENABLED=0`) and Node 24 for replay. [Build and test](go-runtime/verification.md) in disposable directories with an isolated home. Never target a live installation.

## Directory Boundaries
- `cmd/agy-cmd/` dispatches commands. `internal/` holds Go packages and tests. `scripts/native/` covers builds, benchmarks and replay.
- `rules/AGENTS.md`: End-user always-on prefix; must stay byte-identical to `RULE_BODY` in `setup-auto-router.mjs` and within `prefix:budget`. **Never** mix repo dev notes here.
- `skills/agy-cmd/`: On-demand routing advisor, reference cards (`references/`), and CLI scripts. Never add `agents/` (`#1890` 4x quota trap).
- `sidecars/panel/`: Panel UI/API, Ed25519 manifest verifier, and deterministic ZIP updater (`bundle-manifest.json` defines the strict release whitelist).
- `scripts/`: `sync-version.mjs`, `check-prefix-budget.mjs`, `pack-release.mjs` (never bundled into release ZIP).
- `docs/`: Proposals, research, and release guide (excluded from release ZIP).
- `test/`: Pure-Node tests (`node --test`); always use temp dirs + `port 0`, never mutate `~/.gemini/`.

## Hard Constraints
- Keep `install.sh` pure LF and `install.ps1` CRLF; keep `package.json`, `plugin.json`, and `SKILL.md` versions synced (`npm run version:check`).
- The portable builder `pack-release.mjs` packs only `bundle-manifest.json` (`bundleRootFiles` + `bundleDirs`); `docs/` (including this guide) is never packaged, and root `AGENTS.md` is intentionally avoided so `agy plugin validate --strict` stays at 0 warnings.
- Panel UI strictly uses `'Source Han Sans CN', sans-serif`.

## Verification
```powershell
npm test
npm run prefix:budget
npm run version:check
agy plugin validate --strict --json .
```
For runtime and packaging changes, run the native suite above. From the workspace root run `node scripts/release-pipeline.mjs check agy-cmd --stage pre --allow-dirty`.
