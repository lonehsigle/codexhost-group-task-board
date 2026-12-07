/**
 * Generates a self-contained zero-dependency Node stdio -> Streamable HTTP MCP bridge
 * written to `$CODEXHOST_DATA_DIR/host-extension-data/group-task-board/mcp-stdio-bridge.mjs`
 * so stdio-only MCP clients can also talk to the single-instance Host extension backend.
 */
export function buildStdioBridgeScript() {
  return `#!/usr/bin/env node
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const runtimePath = path.join(__dirname, "mcp-runtime.json");

function resolveEndpoint() {
  const envUrl = process.env.GROUP_TASK_BOARD_MCP_URL;
  const envToken = process.env.GROUP_TASK_BOARD_MCP_TOKEN || "";
  if (envUrl) return { url: envUrl, token: envToken };
  try {
    const runtime = JSON.parse(readFileSync(runtimePath, "utf8"));
    if (runtime && typeof runtime.url === "string" && runtime.url) {
      return { url: runtime.url, token: envToken };
    }
  } catch {
    // Fall back to default loopback port.
  }
  return { url: "http://127.0.0.1:39741/mcp", token: envToken };
}

let sessionId = null;
let buffer = "";

async function forwardMessage(rawLine) {
  const trimmed = rawLine.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  const { url, token } = resolveEndpoint();
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  if (token) headers.authorization = \`Bearer \${token}\`;

  try {
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(parsed),
    });
    const nextSession = response.headers.get("mcp-session-id");
    if (nextSession) sessionId = nextSession;
    if (response.status === 202 || response.status === 204) return;
    const text = await response.text();
    if (!response.ok) {
      const snippet = text.trim().slice(0, 300);
      throw new Error(
        \`HTTP \${response.status}\${response.statusText ? \` \${response.statusText}\` : ""}\${snippet ? \`: \${snippet}\` : ""}\`,
      );
    }
    if (!text.trim()) return;
    process.stdout.write(\`\${text.trim()}\\n\`);
  } catch (error) {
    if (parsed && Object.prototype.hasOwnProperty.call(parsed, "id")) {
      const errReply = {
        jsonrpc: "2.0",
        id: parsed.id,
        error: {
          code: -32000,
          message: \`Group Task Board MCP error (\${url}): \${error instanceof Error ? error.message : String(error)}\`,
        },
      };
      process.stdout.write(\`\${JSON.stringify(errReply)}\\n\`);
    }
  }
}

process.stdin.setEncoding("utf8");
let chain = Promise.resolve();
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf("\\n")) !== -1) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    chain = chain.then(() => forwardMessage(line));
  }
});
process.stdin.on("end", () => {
  if (buffer.trim()) {
    chain = chain.then(() => forwardMessage(buffer));
  }
});
`;
}
