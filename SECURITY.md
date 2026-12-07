# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :---: |
| `2.15.x` | Yes |
| `< 2.15.0` | Upgrade recommended |

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately through [GitHub Security Advisories](https://github.com/zou172866/Antigravity-agy-cmd/security/advisories/new). Include reproduction steps, affected operating system / Antigravity host version, and impact assessment. You can expect an initial response within 72 hours.

## Enforced Security Boundaries

1. **Zero Runtime Dependencies**: `agy-cmd` runs exclusively on built-in Node.js (`>=20.0.0`) ESM modules with no third-party npm dependencies.
2. **Ed25519 + SHA-256 Verified Self-Update**: Online self-updates require a valid Ed25519 signature (`ed25519/agy-cmd-release-2026-01`) for silent installs, pin release archive SHA-256 digests against `SHA256SUMS.txt`, enforce HTTPS redirect host allowlists, reject symlinks / path traversal / zip-bomb payloads, and maintain an atomic rollback journal across interrupted updates.
3. **Loopback Sidecar Hardening**: The local panel server binds strictly to `127.0.0.1` on safe ephemeral ports, validates `Host`, `Origin`, and `Sec-Fetch-Site` headers against DNS rebinding and cross-port CSRF, requires per-process CSRF tokens (`X-Agy-Cmd-Csrf`), emits per-request script-nonce CSP headers, and rejects prototype-smuggled JSON payloads.
4. **Command-Intent & State Isolation**: Custom delivery verification commands are validated via strict AST/segment parsing without shell expansion, and local settings/session mutations use PID-checked atomic file locks outside user workspaces.
