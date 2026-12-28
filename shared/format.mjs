import { isChineseLocale } from "./i18n.mjs";

const ROLE_ACCENT_PALETTE = {
  stone: "#78716c",
  rose: "#e11d48",
  mist: "#64748b",
  sage: "#10b981",
  amber: "#d97706",
  aqua: "#0ea5e9",
};

export function resolveMemberAccentColor(accentColor, fallbackSeed = "") {
  if (accentColor && ROLE_ACCENT_PALETTE[accentColor]) {
    return ROLE_ACCENT_PALETTE[accentColor];
  }
  const palette = ["#3b82f6", "#10b981", "#f59e0b", "#8b5cf6", "#ec4899", "#06b6d4"];
  let hash = 0;
  const text = String(fallbackSeed || "");
  for (let i = 0; i < text.length; i += 1) {
    hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  }
  return palette[hash % palette.length];
}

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
  out = out.replace(/`([^`]+)`/gu, "<code>$1</code>");
  out = out.replace(/\*\*([^*]+)\*\*/gu, "<strong>$1</strong>");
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

export function buildGroupMemoryProtocol({
  room = null,
  roomId,
  roomTitle,
  locale,
  autoCollabEnabled = false,
  backgroundEnabled = false,
}) {
  const idHint = room?.roomId || roomId || "<roomId>";
  const title = room?.title || roomTitle || "";
  const isZh = isChineseLocale(locale);
  const titlePart = title ? (isZh ? `（${title}）` : ` (${title})`) : "";
  const leaderName = room?.leaderDisplayName || null;
  const lightweightLine = room?.lightweightActive
    ? isZh
      ? "- **轻量协作模式已开启**：非领队成员默认仅接收定向路由给自己的消息；领队建单或派发时请在任务详情写清上下文与验收要求，成员需要全局态势时优先调用 `group_task_list` / `group_board_brief`。"
      : "- **Lightweight Mode is active**: non-leader members only receive messages routed to them; leaders should capture key context in task details, and members should consult `group_task_list` / `group_board_brief` for room-wide progress."
    : null;
  const backgroundLine = backgroundEnabled
    ? isZh
      ? "- **后台委派已开启**：过程不需要出现在群里的独立任务，由派活者建好任务卡后调用 `group_task_delegate`，然后结束本轮；全部结束后看板会唤醒领队一次。需要讨论的工作仍用 `@`。"
      : "- **Background delegation is on**: for independent work whose process need not appear in the group, create the task and call `group_task_delegate`, then end the turn; the board wakes the leader once when everything has finished. Keep using `@` for work that needs discussion."
    : null;

  const appendExtras = (lines) => {
    if (lightweightLine) lines.push(lightweightLine);
    if (backgroundLine) lines.push(backgroundLine);
    return lines.join("\n");
  };

  if (!autoCollabEnabled) {
    if (isZh) {
      const lines = [
        `## 群任务协同规范${titlePart}`,
        `- 本群已启用 \`group-task-board\` 本地 MCP 任务看板（\`roomId\`: \`${idHint}\`，当前为人工协作模式）。`,
        `- 开始行动前优先调用 \`group_room_context\` / \`group_task_list\` 确认任务分工与队友忙闲态；更新进展、优先级、前置依赖（\`blockedBy\`）、阻塞卡点与交付产物路径（\`addArtifacts\`）请写入看板，避免在群消息刷屏。`,
        `- 在状态汇报或引用看板时**禁止**在队友名字前加 \`@\`，仅在需要下一步行动时才 \`@Name\`；若只需更新看板而无需发言，直接输出 \`[[NO_REPLY]]\`。`,
        `- 需要人类拍板或验收时设置 \`needsHuman: true\`。`,
      ];
      if (leaderName) {
        lines.push(
          `- 当前为 **领队模式**（领队：${leaderName}）：由领队统一拆解与 \`@\` 调度成员，其余成员完成后更新看板并仅向领队 ${leaderName} 汇报，勿私自 \`@\` 其他队友。`,
        );
      }
      return appendExtras(lines);
    }

    const lines = [
      `## Group Task Board Protocol${titlePart}`,
      `- This room uses the local \`group-task-board\` MCP server (\`roomId\`: \`${idHint}\`, manual collaboration mode).`,
      `- Call \`group_room_context\` / \`group_task_list\` before claiming work; keep ownership, priority, \`blockedBy\` dependencies, blockers, and deliverable paths (\`addArtifacts\`) on the board instead of posting long logs in chat.`,
      `- Omit leading \`@\` before teammate names in status summaries or board quotes; write \`@Name\` only when waking the next actor, and output \`[[NO_REPLY]]\` when a board update needs no chat reply.`,
      `- Set \`needsHuman: true\` whenever human approval or decision is needed.`,
    ];
    if (leaderName) {
      lines.push(
        `- **Leader Mode** is active (Leader: ${leaderName}): the leader breaks down and assigns work; non-leader members update the board and only @mention ${leaderName} for handoff.`,
      );
    }
    return appendExtras(lines);
  }

  if (isZh) {
    const lines = [
      `## 群任务协同规范${titlePart}`,
      `- 本群已启用 \`group-task-board\` 本地 MCP 任务看板（\`roomId\`: \`${idHint}\`，已开启自动派发协作模式）。`,
      `- 行动前先调 \`group_room_context\` 确认分工、队友忙闲态与名下待认领任务；开工用 \`group_task_claim\` 原子认领，进展/依赖（\`blockedBy\`）/产物（\`addArtifacts\`）写入看板。`,
      `- 若目标成员正在运行中无法立即认领，**不要硬 \`@\` 打断**：用 \`group_task_create(..., dispatch: "queue")\` 或 \`group_task_dispatch(mode: "auto")\` 挂入看板排队，成员空闲后将自动 \`@\` 派发认领（或改派空闲队友）。`,
      `- 完成任务调 \`group_task_update(status: "done")\` 后，请留意返回的 \`nextClaimableForActor\` 挂起任务，可顺手认领或向领队确认。`,
      `- 状态汇报或引用看板时**禁止**在队友名前加 \`@\`，仅在需唤醒下一步行动时才 \`@Name\`；仅更新看板无需发言时输出 \`[[NO_REPLY]]\`；需人类拍板设 \`needsHuman: true\`。`,
    ];
    if (leaderName) {
      lines.push(
        `- **领队模式**（领队：${leaderName}）：由领队统一拆解与调度（忙则挂看板排队，闲则派发）；非领队成员完成后更新看板并仅向领队 ${leaderName} 汇报，勿私自 \`@\` 其他队友。`,
      );
    }
    return appendExtras(lines);
  }

  const lines = [
    `## Group Task Board Protocol${titlePart}`,
    `- This room uses the local \`group-task-board\` MCP server (\`roomId\`: \`${idHint}\`, auto-dispatch collaboration mode ON).`,
    `- Call \`group_room_context\` before acting to inspect workload and your ready tasks; use \`group_task_claim\` to atomically claim work, and track \`blockedBy\` dependencies, blockers, and \`addArtifacts\` on the board.`,
    `- When a teammate is currently working/waiting and cannot claim immediately, do **not** interrupt them with blind \`@\`: use \`group_task_create(..., dispatch: "queue")\` or \`group_task_dispatch(mode: "auto")\` to park the task on the board for automatic \`@\` dispatch once idle (or reassign to an idle teammate).`,
    `- After marking a task done via \`group_task_update(status: "done")\`, check \`nextClaimableForActor\` for queued follow-up tasks assigned to you.`,
    `- Never add leading \`@\` before teammate names in summaries or quotes; write \`@Name\` only when waking the next actor, emit \`[[NO_REPLY]]\` when no chat reply is needed, and set \`needsHuman: true\` when human input is required.`,
  ];
  if (leaderName) {
    lines.push(
      `- **Leader Mode** (Leader: ${leaderName}): the leader breaks down and dispatches/queues work; non-leader members update the board and only @mention ${leaderName} for handoff.`,
    );
  }
  return appendExtras(lines);
}

/**
 * Build a paste-ready follow-up prompt using CH Web Group Chat's name-first `@displayName` format
 * (falling back to the room's Leader if the task is unassigned in Leader Mode).
 */
export function buildFollowUpPrompt({ task, room = null, targetMember = null, locale }) {
  const leaderName = room?.leaderDisplayName || null;
  let targetLabel = "";
  if (targetMember?.displayName) {
    targetLabel = targetMember.displayName;
  } else if (room && task.assigneeMemberId) {
    const found = (room.members ?? []).find((m) => m.memberId === task.assigneeMemberId);
    if (found?.displayName) targetLabel = found.displayName;
  }
  if (!targetLabel && task.assignee) {
    targetLabel = String(task.assignee).replace(/^@+/u, "").trim();
  }
  if (!targetLabel && leaderName) {
    targetLabel = leaderName;
  }

  const prefix = targetLabel ? `@${targetLabel} ` : "";
  if (isChineseLocale(locale)) {
    const tail =
      leaderName && targetLabel && targetLabel !== leaderName
        ? `完成后请更新任务看板并向领队 ${leaderName} 汇报。`
        : leaderName && targetLabel === leaderName
          ? "请统筹拆解/推进，并在任务看板同步最新状态。"
          : "完成后同步更新任务看板状态。";
    return `${prefix}请跟进任务 #${task.shortId}「${task.title}」，${tail}`;
  }
  const tail =
    leaderName && targetLabel && targetLabel !== leaderName
      ? `update the task board, and report back to leader ${leaderName} when done.`
      : leaderName && targetLabel === leaderName
        ? "please coordinate/dispatch as room leader and update the task board."
        : "and update the task board when done.";
  return `${prefix}Please follow up on task #${task.shortId} "${task.title}", ${tail}`;
}
