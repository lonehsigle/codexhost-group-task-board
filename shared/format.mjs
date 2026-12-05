import { isChineseLocale } from "./i18n.mjs";

export function escapeHtml(input) {
  return String(input ?? "")
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&#39;");
}

export function formatRelativeTime(iso, t) {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return t("time.justNow");
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return t("time.minAgo", { n: diffMin });
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return t("time.hourAgo", { n: diffHour });
  return t("time.dayAgo", { n: Math.floor(diffHour / 24) });
}

export async function copyToClipboard(text) {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback.
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    area.style.pointerEvents = "none";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

function renderInlineMarkdown(escapedLine) {
  let out = escapedLine;
  // Inline code
  out = out.replace(/`([^`]+)`/gu, "<code>$1</code>");
  // Bold
  out = out.replace(/\*\*([^*]+)\*\*/gu, "<strong>$1</strong>");
  // Safe http(s) links: [label](https://...)
  out = out.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/gu,
    '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>',
  );
  return out;
}

/** Strict XSS-safe Markdown subset renderer for task detail preview. */
export function renderSafeMarkdown(markdown) {
  const raw = String(markdown ?? "").replace(/\r\n?/gu, "\n").trim();
  if (!raw) return "";
  const lines = raw.split("\n");
  const html = [];
  let inCode = false;
  let codeLines = [];
  let inList = false;

  const closeList = () => {
    if (inList) {
      html.push("</ul>");
      inList = false;
    }
  };

  for (const line of lines) {
    if (line.trim().startsWith("```")) {
      closeList();
      if (!inCode) {
        inCode = true;
        codeLines = [];
      } else {
        html.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
        inCode = false;
        codeLines = [];
      }
      continue;
    }
    if (inCode) {
      codeLines.push(line);
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) {
      closeList();
      continue;
    }
    const heading = /^(#{1,4})\s+(.+)$/u.exec(trimmed);
    if (heading) {
      closeList();
      const level = Math.min(4, heading[1].length + 2);
      html.push(`<h${level}>${renderInlineMarkdown(escapeHtml(heading[2]))}</h${level}>`);
      continue;
    }
    const bullet = /^[-*+]\s+(.+)$/u.exec(trimmed);
    if (bullet) {
      if (!inList) {
        html.push("<ul>");
        inList = true;
      }
      html.push(`<li>${renderInlineMarkdown(escapeHtml(bullet[1]))}</li>`);
      continue;
    }
    closeList();
    html.push(`<p>${renderInlineMarkdown(escapeHtml(trimmed))}</p>`);
  }
  if (inCode) {
    html.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
  }
  closeList();
  return html.join("");
}

export function buildMcpSnippets({ url, sseUrl, stdioBridgePath, hasToken }) {
  const endpoint = url || "http://127.0.0.1:39741/mcp";
  const tokenHeaderLine = hasToken
    ? '\nhttp_headers = { Authorization = "Bearer <YOUR_MCP_TOKEN>" }'
    : "";
  const codex = `[mcp_servers.group-task-board]\nurl = "${endpoint}"${tokenHeaderLine}`;

  const claudeTokenFlag = hasToken ? ' --header "Authorization: Bearer <YOUR_MCP_TOKEN>"' : "";
  const claude = `claude mcp add --transport http group-task-board "${endpoint}"${claudeTokenFlag}`;

  const jsonObj = {
    mcpServers: {
      "group-task-board": {
        url: endpoint,
        ...(hasToken ? { headers: { Authorization: "Bearer <YOUR_MCP_TOKEN>" } } : {}),
      },
    },
  };
  const json = JSON.stringify(jsonObj, null, 2);

  const stdioObj = {
    mcpServers: {
      "group-task-board": {
        command: "node",
        args: [stdioBridgePath || "~/.codexhost/host-extension-data/group-task-board/mcp-stdio-bridge.mjs"],
        ...(hasToken ? { env: { GROUP_TASK_BOARD_MCP_TOKEN: "<YOUR_MCP_TOKEN>" } } : {}),
      },
    },
  };
  const stdio = JSON.stringify(stdioObj, null, 2);

  return {
    codex,
    claude,
    json,
    stdio,
    sseUrl: sseUrl || "http://127.0.0.1:39741/sse",
  };
}

export function buildGroupMemoryProtocol({ roomId, roomTitle, locale }) {
  const idHint = roomId || "<roomId>";
  const titlePart = roomTitle ? `（${roomTitle}）` : "";
  if (isChineseLocale(locale)) {
    return [
      `## 群任务协同规范${titlePart}`,
      `- 本群启用 \`group-task-board\` MCP 工具协同（\`roomId\`: \`${idHint}\`）。`,
      `- 认领任务、切换进展、发现阻塞/需人类拍板或产出文件时，优先调用 \`group_task_list\` / \`group_task_create\` / \`group_task_update\` 同步状态，不要把长进度刷屏在群消息中。`,
      `- 需要人类决策或验收时将 \`needsHuman\` 设为 \`true\`，并把关键交付文件路径写入 \`addArtifacts\`，方便人类在右侧任务看板一屏审阅。`,
    ].join("\n");
  }
  return [
    `## Group Task Board Protocol${roomTitle ? ` (${roomTitle})` : ""}`,
    `- This room uses the \`group-task-board\` MCP server (\`roomId\`: \`${idHint}\`).`,
    `- Call \`group_task_list\` before claiming work, and update ownership, progress notes, blockers, and deliverable paths via \`group_task_create\` / \`group_task_update\` instead of spamming long status logs in chat.`,
    `- Set \`needsHuman: true\` whenever human approval or input is required, and attach deliverable paths via \`addArtifacts\`.`,
  ].join("\n");
}

export function buildFollowUpPrompt({ task, locale }) {
  const target = task.assignee ? `${task.assignee} ` : "";
  if (isChineseLocale(locale)) {
    return `${target}请跟进任务 #${task.shortId}「${task.title}」，完成后同步更新任务看板状态。`;
  }
  return `${target}Please follow up on task #${task.shortId} "${task.title}" and update the task board when done.`;
}
