// Build-time metadata only. Keep the optional native server and the existing
// Node entrypoint on the same public descriptions and JSON schemas.
import fs from "node:fs";
import { SERVER_INSTRUCTIONS, TOOL_DEFINITIONS } from "../../mcp/server.mjs";

const catalog = { instructions: SERVER_INSTRUCTIONS, tools: TOOL_DEFINITIONS };
fs.writeFileSync(new URL("./catalog.json", import.meta.url), JSON.stringify(catalog, null, 2) + "\n");
