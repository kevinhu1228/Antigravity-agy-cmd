# Minimal non-root container for MCP directory introspection & execution (Glama / mcp-proxy)
FROM node:22-alpine

WORKDIR /app

COPY --chown=node:node package.json plugin.json LICENSE SECURITY.md ./
COPY --chown=node:node mcp/server.mjs ./mcp/server.mjs
COPY --chown=node:node hooks/lib/command-intent.mjs hooks/lib/common.mjs hooks/lib/diagnostics.mjs hooks/lib/fs-atomic.mjs hooks/lib/settings.mjs hooks/lib/state.mjs ./hooks/lib/
COPY --chown=node:node sidecars/panel/api-handler.mjs sidecars/panel/manifest-signature.mjs sidecars/panel/version-check.mjs ./sidecars/panel/
COPY --chown=node:node skills/agy-cmd/SKILL.md ./skills/agy-cmd/SKILL.md
COPY --chown=node:node skills/agy-cmd/references ./skills/agy-cmd/references

RUN mkdir -p /workspace /tmp/agy-cmd-state && chown -R node:node /workspace /tmp/agy-cmd-state

ENV HOME=/tmp \
    ANTIGRAVITY_WORKSPACE_ROOT=/workspace \
    AGY_CMD_STATE_DIR=/tmp/agy-cmd-state \
    AGY_CMD_DISABLE_AUTO_UPDATE_CHECK=1 \
    AGY_CMD_DISABLE_AUTO_UPDATE_INSTALL=1

USER node
WORKDIR /workspace

ENTRYPOINT ["node", "/app/mcp/server.mjs", "--sandbox-tmp"]
