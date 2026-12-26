# agy-cmd Repository Guide

## Architecture
- Platform installers bind all five hooks and the existing side panel to one Go executable. The same binary provides management, optional MCP and update recovery. See [runtime boundaries](go-runtime/design.md), [compatibility matrix](go-runtime/matrix.md) and [reproduction instructions](go-runtime/verification.md).
- The portable ZIP and the raw checkout retain Node.js ESM (>=20). Keep the JS reference, the standalone skill, and the legacy Python invocation working. Installed launchers forward to Go when bound to the native package.
- Build with Go 1.24+ and the standard library. In an isolated checkout with a disposable home and temp directory, set `CGO_ENABLED=0` and run `go build -trimpath -buildvcs=false -ldflags="-s -w" -o <temporary-executable> ./cmd/agy-cmd`. Use Node 24 for the replay harness. Never run installation tests against a live plugin directory.

## Directory Boundaries
- `cmd/agy-cmd/` dispatches subcommands. `internal/` owns implementation and package tests. `scripts/native/` contains release candidate builders, measurement scripts and differential verification tools.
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
Run the [native verification suite](go-runtime/verification.md) for changes to native code or platform packaging. Release pre-check from `e:\work`: `node scripts/release-pipeline.mjs check agy-cmd --stage pre --allow-dirty`.
