// Package assets holds the canonical public text used by the CLI and MCP.
package assets

import "embed"

//go:embed rules/AGENTS.md
var Rules string

//go:embed rules/AGENTS.md skills/agy-cmd/SKILL.md skills/agy-cmd/references/* plugin.json sidecars/panel/sidecar.json
//go:embed skills/agy-cmd/scripts/setup-auto-router.mjs skills/agy-cmd/scripts/setup_auto_router.py
var Files embed.FS

//go:embed sidecars/panel/index.html
var PanelHTML string
