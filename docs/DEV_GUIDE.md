# agy-cmd Repository Guide

## Architecture
- Zero-dependency pure Node.js ESM (`>=20`) Antigravity plugin providing command/multi-agent routing (`rules/AGENTS.md`), zero-steady-state lifecycle hooks (`hooks/` + `hooks/lib/`), live Aux Pane / standalone panel with Ed25519 self-update (`sidecars/panel/`), and single-source CLI (`skills/agy-cmd/scripts/setup-auto-router.mjs`, plus thin `setup_auto_router.py` shim for `v2.14.x` upgrade compatibility).

## Directory Boundaries
- `rules/AGENTS.md`: End-user always-on prefix; must stay byte-identical to `RULE_BODY` in `setup-auto-router.mjs` and within `prefix:budget`. **Never** mix repo dev notes here.
- `skills/agy-cmd/`: On-demand routing advisor, reference cards (`references/`), and CLI scripts. Never add `agents/` (`#1890` 4x quota trap).
- `sidecars/panel/`: Panel UI/API, Ed25519 manifest verifier, and deterministic ZIP updater (`bundle-manifest.json` defines the strict release whitelist).
- `scripts/`: `sync-version.mjs`, `check-prefix-budget.mjs`, `pack-release.mjs` (never bundled into release ZIP).
- `docs/`: Proposals, research, and release guide (excluded from release ZIP).
- `test/`: Pure-Node tests (`node --test`); always use temp dirs + `port 0`, never mutate `~/.gemini/`.

## Hard Constraints
- Keep `install.sh` pure LF and `install.ps1` CRLF; keep `package.json`, `plugin.json`, and `SKILL.md` versions synced (`npm run version:check`).
- Packaging isolation: `pack-release.mjs` packs only `bundle-manifest.json` (`bundleRootFiles` + `bundleDirs`); `docs/` (including this guide) is never packaged, and root `AGENTS.md` is intentionally avoided so `agy plugin validate --strict` stays at 0 warnings.
- Panel UI strictly uses `'Source Han Sans CN', sans-serif`.

## Verification
```powershell
npm test
npm run prefix:budget
npm run version:check
agy plugin validate --strict --json .
```
Release pre-check from `e:\work`: `node scripts/release-pipeline.mjs check agy-cmd --stage pre --allow-dirty`.
