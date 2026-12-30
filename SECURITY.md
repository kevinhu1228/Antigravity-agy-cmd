# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :---: |
| `5.0.x` | Yes |
| `< 5.0.0` | Upgrade recommended |

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately through [GitHub Security Advisories](https://github.com/zou172866/Antigravity-agy-cmd/security/advisories/new). Include reproduction steps, affected operating system / Antigravity host version, and impact assessment. You can expect an initial response within 72 hours.

## Enforced Security Boundaries

1. **Zero Runtime Dependencies**: `agy-cmd` v5 runs exclusively on built-in Node.js (`>=20.0.0`) ESM modules with zero third-party npm dependencies.
2. **Unconditional Ed25519 + SHA-256 Verified Self-Update**: Both manual and silent background self-updates enforce Ed25519 manifest signature verification (`ed25519/agy-cmd-release-2026-01`) and SHA-256 digest pinning for `agy-cmd-node-v<VER>.zip`, enforce HTTPS host allowlists, reject symlinks / path traversal / zip-bomb payloads, and maintain an atomic rollback journal across interrupted updates. Unsigned GitHub API fallbacks are display-only.
3. **Sidecar SDK Isolation & Host Liveness**: The right-hand panel runs exclusively inside Antigravity's Sidecar SDK (no standalone HTTP port binding), enforces `windowsHide: true` on Windows compat routes, and monitors host liveness for clean shutdown.
4. **Install & Config Integrity Guards**: Installation refuses foreign non-empty directories, `stateDir` nested inside the plugin directory, `.git` source checkouts, host-managed (`installedFrom`) slots, symlinked `config.json`, and Node.js < 20, while preserving legacy `settings.json` read-only and rejecting control characters in custom prompts.
