# agy-cmd Repository Guide (v5)

## Architecture
- Pure Node.js 20+ ESM, zero third-party npm dependencies.
- Single lifecycle hook (`SessionStart` via `hooks/bootstrap.mjs` -> `hooks/session-start.mjs`) reading `plugin_data/agy-cmd/settings.v5.json` (read-only whitelist fallback from legacy `settings.json` when `settings.v5.json` does not exist).
- Sidecar panel (`sidecars/panel/`) serves opt-in core switches, version check, and unconditional Ed25519 + SHA-256 verified self-update with atomic rollback.
- Single universal release archive: `agy-cmd-node-v<VER>.zip`.

## Signed update channels

Starting with v5.0.4 the panel checks `updates/v5/latest.json` on the
main branch, including through mirrors. It accepts only stable 5.x releases.
The GitHub API fallback can display a same-major release but cannot authorize installation.
Keep `latest.json` at the root for v5.0.0 through v5.0.3. Publish both files
in one commit with the same signed Node ZIP metadata and refresh both CDN paths.
For a future major version, use a separate path and keep both v5 feeds available.

## v4.1.0 panel upgrades

Keep the Node ZIP and `SHA256SUMS.txt` dedicated to v5.
Legacy panels also need seven v4-shaped ZIPs on the same stable GitHub Release.
When `main/latest.json` changes, the [compatibility workflow](../.github/workflows/v4-bridge.yml)
verifies the signature and archive, exports the pinned v4 bridge source, tests
migration and uploads only missing archives. It uses no signing key. Packages
supplied with the original release stay in place. Check the workflow and
`SHA256SUMS-bridge.txt` before announcing the upgrade to v4 users.

## Directory Boundaries
- `hooks/`: `bootstrap.mjs`, `session-start.mjs`, and `hooks/lib/{paths,fs-atomic,settings,rules}.mjs`.
- `rules/AGENTS.md`: End-user always-on routing prefix; must stay within `prefix:budget`. Never put repo dev notes here.
- `skills/agy-cmd/`: On-demand advisor (`SKILL.md`), reference cards (`references/`), and thin CLI (`scripts/setup-auto-router.mjs`). Never add `agents/` (`#1890` 4× quota trap).
- `sidecars/panel/`: Sidecar SDK runtime, switch panel HTML UI, Ed25519 signature verifier, safe ZIP extractor, and rollback updater (`bundle-manifest.json` defines the strict release whitelist; `test/` is excluded).
- `scripts/`: `sync-version.mjs`, `check-prefix-budget.mjs`, `pack-release.mjs`, `sign-manifest.mjs`, `installer-zip-helper.mjs` (never bundled into release ZIP).
- `test/`: Pure-Node tests (`node --test`); always run in isolated temp directories and never touch `~/.gemini/config/`.

## Hard Constraints
- Keep `install.sh` pure LF and `install.ps1` CRLF; keep `INSTALLER_ZIP_NODE_SCRIPT` synced via `node scripts/installer-zip-helper.mjs --sync`.
- Panel UI (`sidecars/panel/index.html`) strictly uses `'Source Han Sans CN', sans-serif`.
- Root `AGENTS.md` is intentionally avoided so `agy plugin validate --strict` stays at 0 warnings.

## Verification
```powershell
npm test
npm run prefix:budget
npm run version:check
node scripts/pack-release.mjs --out-dir <tmp>
agy plugin validate --strict --json .
```
