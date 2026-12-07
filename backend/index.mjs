import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { HostGroupBridge } from "./host-bridge.mjs";
import { McpTaskServer, MCP_TOOL_DEFINITIONS } from "./mcp-server.mjs";
import {
  findGroupRoomByThreadId,
  formatMemberLabel,
  formatMemberMentionLink,
  getGroupRoom,
  getRoomLeader,
  listGroupRooms,
  readGroupMemoryInfo,
  readGroupMessages,
  resolveHostDataDir,
  resolveMemberRef,
} from "./rooms.mjs";
import {
  formatBoardMarkdownBrief,
  stripLeadingAt,
  summarizeBoardCounts,
  TaskBoardStore,
  toJsonSafe,
} from "./store.mjs";
import { buildStdioBridgeScript } from "./stdio-bridge-template.mjs";

const DEFAULT_SETTINGS = {
  mcpEnabled: true,
  mcpPort: 39741,
  mcpToken: "",
  pollIntervalSec: 2,
  defaultAssignLeader: true,
};

function normalizeSettings(raw) {
  const input = raw && typeof raw === "object" ? raw : {};
  const mcpEnabled = typeof input.mcpEnabled === "boolean" ? input.mcpEnabled : DEFAULT_SETTINGS.mcpEnabled;
  const rawPort = Number(input.mcpPort);
  const mcpPort =
    Number.isInteger(rawPort) && rawPort >= 1024 && rawPort <= 65535
      ? rawPort
      : DEFAULT_SETTINGS.mcpPort;
  const mcpToken = typeof input.mcpToken === "string" ? input.mcpToken.trim() : "";
  const rawPoll = Number(input.pollIntervalSec);
  const pollIntervalSec =
    Number.isInteger(rawPoll) && rawPoll >= 1 && rawPoll <= 30
      ? rawPoll
      : DEFAULT_SETTINGS.pollIntervalSec;
  const defaultAssignLeader =
    typeof input.defaultAssignLeader === "boolean"
      ? input.defaultAssignLeader
      : DEFAULT_SETTINGS.defaultAssignLeader;
  return { mcpEnabled, mcpPort, mcpToken, pollIntervalSec, defaultAssignLeader };
}

function settingsEqual(a, b) {
  return (
    a.mcpEnabled === b.mcpEnabled &&
    a.mcpPort === b.mcpPort &&
    a.mcpToken === b.mcpToken &&
    a.pollIntervalSec === b.pollIntervalSec &&
    a.defaultAssignLeader === b.defaultAssignLeader
  );
}

function mcpSettingsChanged(a, b) {
  return a.mcpEnabled !== b.mcpEnabled || a.mcpPort !== b.mcpPort || a.mcpToken !== b.mcpToken;
}

function buildProtocolBlock({ room, locale }) {
  const isZh = typeof locale === "string" && locale.toLowerCase().startsWith("zh");
  const roomId = room?.roomId || "<roomId>";
  const leader = room ? getRoomLeader(room) : null;
  const leaderName = leader ? formatMemberLabel(leader) : null;

  if (isZh) {
    const lines = [
      `## 群任务协同规范${room?.title ? `（${room.title}）` : ""}`,
      `- 本群已启用 \`group-task-board\` 本地 MCP 任务看板（\`roomId\`: \`${roomId}\`）。`,
      `- 开始行动前优先调用 \`group_room_context\` / \`group_task_list\` 确认任务分工与队友忙闲态；更新进展、优先级、前置依赖（\`blockedBy\`）、阻塞卡点与交付产物路径（\`addArtifacts\`）请写入看板，避免在群消息刷屏。`,
      `- 在状态汇报或引用看板时**禁止**在队友名字前加 \`@\`，仅在需要下一步行动时才 \`@Name\`；若只需更新看板而无需发言，直接输出 \`[[NO_REPLY]]\`。`,
      `- 需要人类拍板或验收时设置 \`needsHuman: true\`。`,
    ];
    if (leaderName) {
      lines.push(
        `- 当前为 **领队模式**（领队：${leaderName}）：由领队统一拆解与 \`@\` 调度成员，其余成员完成后更新看板并仅向领队 ${leaderName} 汇报，勿私自 \`@\` 其他队友。`,
      );
    }
    return lines.join("\n");
  }

  const lines = [
    `## Group Task Board Protocol${room?.title ? ` (${room.title})` : ""}`,
    `- This room uses the local \`group-task-board\` MCP server (\`roomId\`: \`${roomId}\`).`,
    `- Call \`group_room_context\` / \`group_task_list\` before claiming work; keep ownership, priority, \`blockedBy\` dependencies, blockers, and deliverable paths (\`addArtifacts\`) on the board instead of posting long logs in chat.`,
    `- Omit leading \`@\` before teammate names in status summaries or board quotes; write \`@Name\` only when waking the next actor, and output \`[[NO_REPLY]]\` when a board update needs no chat reply.`,
    `- Set \`needsHuman: true\` whenever human approval or decision is needed.`,
  ];
  if (leaderName) {
    lines.push(
      `- **Leader Mode** is active (Leader: ${leaderName}): the leader breaks down and assigns work; non-leader members update the board and only @mention ${leaderName} for handoff.`,
    );
  }
  return lines.join("\n");
}

function buildDirectFollowUpMessage({ task, targetMember, room, locale, customMessage }) {
  const isZh = typeof locale === "string" && locale.toLowerCase().startsWith("zh");
  const mentionPrefix = targetMember ? `${formatMemberMentionLink(targetMember)} ` : "";
  if (typeof customMessage === "string" && customMessage.trim()) {
    return `${mentionPrefix}${customMessage.trim()}`;
  }
  const leader = room ? getRoomLeader(room) : null;
  const noteHint = task.progressNote ? (isZh ? `（当前备注：${task.progressNote}）` : ` (Note: ${task.progressNote})`) : "";
  if (isZh) {
    const tail =
      leader && targetMember && targetMember.memberId !== leader.memberId
        ? `完成后请更新任务看板并向领队 ${leader.displayName} 汇报。`
        : leader && targetMember && targetMember.memberId === leader.memberId
          ? "请统筹拆解/推进，并在任务看板同步最新状态。"
          : "完成后请同步更新任务看板状态。";
    return `${mentionPrefix}请跟进任务 #${task.shortId}「${task.title}」${noteHint}，${tail}`;
  }
  const tail =
    leader && targetMember && targetMember.memberId !== leader.memberId
      ? `Please update the task board and report back to leader ${leader.displayName} when done.`
      : leader && targetMember && targetMember.memberId === leader.memberId
        ? "Please coordinate/dispatch as room leader and update the task board."
        : "Please update the task board when done.";
  return `${mentionPrefix}Please follow up on task #${task.shortId} "${task.title}"${noteHint}. ${tail}`;
}

export async function activate(ctx) {
  const hostDataDir = resolveHostDataDir(ctx.dataDir);
  const store = new TaskBoardStore(ctx.dataDir);
  const bridge = new HostGroupBridge({ hostDataDir, ctx });
  const mcp = new McpTaskServer({ store, hostDataDir, bridge });
  const stdioBridgePath = path.join(ctx.dataDir, "mcp-stdio-bridge.mjs");
  const runtimeInfoPath = path.join(ctx.dataDir, "mcp-runtime.json");

  let settings = DEFAULT_SETTINGS;

  async function writeRuntimeArtifacts() {
    try {
      await mkdir(ctx.dataDir, { recursive: true });
      await writeFile(stdioBridgePath, buildStdioBridgeScript(), { encoding: "utf8", mode: 0o755 });
      const status = mcp.getStatus();
      await writeFile(
        runtimeInfoPath,
        `${JSON.stringify(
          toJsonSafe({
            running: status.running,
            url: status.url,
            sseUrl: status.sseUrl,
            port: status.port,
            pid: process.pid,
            updatedAt: new Date().toISOString(),
          }),
          null,
          2,
        )}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
    } catch {
      // Non-fatal: HTTP MCP server still functions even if helper file write fails.
    }
  }

  async function applyMcpConfig(nextSettings, { force = false } = {}) {
    const prev = settings;
    const next = normalizeSettings(nextSettings);
    settings = next;
    const statusBefore = mcp.getStatus();
    const needsMcpRestart =
      force ||
      mcpSettingsChanged(prev, next) ||
      (next.mcpEnabled && !statusBefore.running) ||
      (!next.mcpEnabled && statusBefore.running);
    if (!needsMcpRestart) {
      return;
    }
    if (next.mcpEnabled) {
      await mcp.start({ port: next.mcpPort, token: next.mcpToken });
    } else {
      await mcp.stop();
    }
    await writeRuntimeArtifacts();
  }

  try {
    const stored = await ctx.readSettings();
    await applyMcpConfig(stored, { force: true });
  } catch {
    await applyMcpConfig(DEFAULT_SETTINGS, { force: true });
  }

  async function buildRoomSummaries() {
    const rooms = await listGroupRooms(hostDataDir);
    const runtimeMap = await bridge.getThreadRuntimeMap();
    return Promise.all(
      rooms.map(async (rawRoom) => {
        const [room, board, memoryInfo] = await Promise.all([
          bridge.enrichRoom(rawRoom, runtimeMap),
          store.getBoard(rawRoom.roomId),
          readGroupMemoryInfo(hostDataDir, rawRoom.roomId, rawRoom),
        ]);
        return {
          ...room,
          boardVersion: board.boardVersion,
          counts: summarizeBoardCounts(board.tasks),
          memoryInfo: {
            exists: memoryInfo.exists,
            version: memoryInfo.version,
            bytes: memoryInfo.bytes,
            maxBytes: memoryInfo.maxBytes,
            hasBoardProtocol: memoryInfo.hasBoardProtocol,
          },
        };
      }),
    );
  }

  async function loadSourceMessagesMap(room, tasks) {
    if (!room || !Array.isArray(tasks) || tasks.length === 0) return {};
    const seqs = [...new Set(tasks.map((t) => t.sourceMessageSeq).filter((s) => Number.isInteger(s) && s > 0))];
    if (seqs.length === 0) return {};
    const { messages } = await readGroupMessages(hostDataDir, room.roomId, {
      seqs,
      maxExcerptLength: 320,
    });
    const out = {};
    for (const msg of messages) {
      out[String(msg.seq)] = msg;
    }
    return out;
  }

  ctx.handle("status", async () => {
    const [rooms, bridgeStatus] = await Promise.all([buildRoomSummaries(), bridge.getBridgeStatus()]);
    let totalOpen = 0;
    let totalNeedsHuman = 0;
    for (const r of rooms) {
      totalOpen += r.counts.open;
      totalNeedsHuman += r.counts.needsHuman;
    }
    return toJsonSafe({
      extensionId: ctx.extensionId,
      pid: process.pid,
      dataDir: ctx.dataDir,
      hostDataDir,
      stdioBridgePath,
      bridge: bridgeStatus,
      settings: {
        mcpEnabled: settings.mcpEnabled,
        mcpPort: settings.mcpPort,
        hasToken: Boolean(settings.mcpToken),
        pollIntervalSec: settings.pollIntervalSec,
        defaultAssignLeader: settings.defaultAssignLeader,
      },
      mcp: mcp.getStatus(),
      tools: MCP_TOOL_DEFINITIONS.map((t) => ({ name: t.name, description: t.description })),
      totals: {
        rooms: rooms.length,
        open: totalOpen,
        needsHuman: totalNeedsHuman,
      },
    });
  });

  ctx.handle("rooms.list", async () => {
    const [rooms, bridgeStatus] = await Promise.all([buildRoomSummaries(), bridge.getBridgeStatus()]);
    return toJsonSafe({ rooms, mcp: mcp.getStatus(), bridge: bridgeStatus });
  });

  /** Lightweight helper letting the right-sidebar view map a sessionId -> owning group scope without reloading everything. */
  ctx.handle("session.scope", async (rawParams) => {
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    const sessionId = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
    if (!sessionId) {
      return toJsonSafe({ mode: "none", scopeId: null, roomId: null, memberId: null });
    }
    const found = await findGroupRoomByThreadId(hostDataDir, sessionId);
    if (found) {
      return toJsonSafe({
        mode: "group",
        scopeId: found.room.roomId,
        roomId: found.room.roomId,
        memberId: found.member.memberId,
      });
    }
    return toJsonSafe({
      mode: "session",
      scopeId: `session:${sessionId}`,
      roomId: null,
      memberId: null,
    });
  });

  ctx.handle("context.resolve", async (rawParams) => {
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    const sessionId = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
    const explicitScopeId = typeof params.scopeId === "string" ? params.scopeId.trim() : "";
    const [rooms, bridgeStatus] = await Promise.all([buildRoomSummaries(), bridge.getBridgeStatus()]);

    let sessionRoomId = null;
    let sessionMember = null;
    if (sessionId) {
      const found = await findGroupRoomByThreadId(hostDataDir, sessionId);
      if (found) {
        sessionRoomId = found.room.roomId;
        sessionMember = found.member;
      }
    }

    let mode = "session";
    let scopeId = explicitScopeId;
    let room = null;
    let member = null;

    if (explicitScopeId) {
      room =
        rooms.find((r) => r.roomId === explicitScopeId) ??
        (await bridge.enrichRoom(await getGroupRoom(hostDataDir, explicitScopeId)));
      mode = room ? "group" : "session";
      if (room && sessionRoomId === room.roomId) member = sessionMember;
    } else if (sessionId) {
      if (sessionRoomId) {
        mode = "group";
        scopeId = sessionRoomId;
        room = rooms.find((r) => r.roomId === sessionRoomId) ?? null;
        member = sessionMember;
      } else {
        mode = "session";
        scopeId = `session:${sessionId}`;
      }
    } else if (rooms.length > 0) {
      mode = "group";
      scopeId = rooms[0].roomId;
      room = rooms[0];
    } else {
      mode = "session";
      scopeId = "workspace:default";
    }

    const board = await store.getBoard(scopeId);
    const [sourceMessages, memoryInfo] = await Promise.all([
      loadSourceMessagesMap(room, board.tasks),
      room ? readGroupMemoryInfo(hostDataDir, room.roomId, room) : Promise.resolve(null),
    ]);

    return toJsonSafe({
      mode,
      scopeId,
      boundSessionScopeId: sessionRoomId ?? (sessionId ? `session:${sessionId}` : null),
      room,
      member,
      board,
      counts: summarizeBoardCounts(board.tasks),
      brief: formatBoardMarkdownBrief(board, room),
      compactBrief: formatBoardMarkdownBrief(board, room, { compact: true }),
      sourceMessages,
      memoryInfo: memoryInfo
        ? {
            exists: memoryInfo.exists,
            version: memoryInfo.version,
            bytes: memoryInfo.bytes,
            maxBytes: memoryInfo.maxBytes,
            hasBoardProtocol: memoryInfo.hasBoardProtocol,
          }
        : null,
      rooms,
      mcp: mcp.getStatus(),
      bridge: bridgeStatus,
      pollIntervalSec: settings.pollIntervalSec,
      defaultAssignLeader: settings.defaultAssignLeader,
      stdioBridgePath,
    });
  });

  ctx.handle("board.get", async (rawParams) => {
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    const scopeId = typeof params.scopeId === "string" ? params.scopeId.trim() : "";
    if (!scopeId) throw new Error("scopeId is required");
    const rawRoom = await getGroupRoom(hostDataDir, scopeId);
    const room = await bridge.enrichRoom(rawRoom);
    const board = await store.getBoard(scopeId);
    const sourceMessages = await loadSourceMessagesMap(room, board.tasks);
    return toJsonSafe({
      scopeId,
      room,
      board,
      counts: summarizeBoardCounts(board.tasks),
      brief: formatBoardMarkdownBrief(board, room),
      sourceMessages,
      mcp: mcp.getStatus(),
    });
  });

  ctx.handle("room.messages", async (rawParams) => {
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    const roomId = typeof params.roomId === "string" ? params.roomId.trim() : "";
    const limit = Number.isInteger(params.limit) && params.limit > 0 ? Math.min(params.limit, 30) : 12;
    if (!roomId) throw new Error("roomId is required");
    const result = await readGroupMessages(hostDataDir, roomId, { limit, maxExcerptLength: 260 });
    return toJsonSafe({ roomId, ...result });
  });

  ctx.handle("board.overview", async () => {
    const [rooms, bridgeStatus] = await Promise.all([buildRoomSummaries(), bridge.getBridgeStatus()]);
    const roomById = new Map(rooms.map((r) => [r.roomId, r]));
    const allBoards = await store.listAllBoards();
    const needsHumanTasks = [];
    const activeTasks = [];

    for (const board of allBoards) {
      const room = roomById.get(board.scopeId) ?? null;
      const roomTitle = room ? room.title : board.scopeId;
      for (const task of board.tasks) {
        if (task.status === "done" || task.status === "cancelled") continue;
        const member =
          room && task.assigneeMemberId
            ? room.members.find((m) => m.memberId === task.assigneeMemberId) ?? null
            : room && task.assignee
              ? resolveMemberRef(room, task.assignee)
              : null;
        const enriched = {
          ...task,
          scopeId: board.scopeId,
          roomTitle,
          isGroup: room !== null,
          roomMode: room?.mode ?? "session",
          roomRelayPaused: room?.relayPaused ?? false,
          assigneeDisplayName: member ? member.displayName : stripLeadingAt(task.assignee ?? "") || null,
          assigneeRuntimeState: member?.runtimeState ?? "idle",
          assigneeThreadId: member?.threadId ?? null,
        };
        if (task.needsHuman) needsHumanTasks.push(enriched);
        if (task.status === "in_progress" || task.status === "blocked") {
          activeTasks.push(enriched);
        }
      }
    }

    needsHumanTasks.sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
    activeTasks.sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));

    return toJsonSafe({
      rooms,
      needsHumanTasks,
      activeTasks,
      mcp: mcp.getStatus(),
      bridge: bridgeStatus,
      settings: {
        mcpEnabled: settings.mcpEnabled,
        mcpPort: settings.mcpPort,
        hasToken: Boolean(settings.mcpToken),
        pollIntervalSec: settings.pollIntervalSec,
        defaultAssignLeader: settings.defaultAssignLeader,
      },
      stdioBridgePath,
      tools: MCP_TOOL_DEFINITIONS.map((t) => ({ name: t.name, description: t.description })),
    });
  });

  ctx.handle("task.create", async (rawParams) => {
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    const scopeId = typeof params.scopeId === "string" ? params.scopeId.trim() : "";
    if (!scopeId) throw new Error("scopeId is required");
    const room = await bridge.enrichRoom(await getGroupRoom(hostDataDir, scopeId));
    const resolvedMember =
      typeof params.assignee === "string" ? resolveMemberRef(room, params.assignee) : null;
    const assignee = resolvedMember
      ? formatMemberLabel(resolvedMember)
      : typeof params.assignee === "string" && stripLeadingAt(params.assignee)
        ? stripLeadingAt(params.assignee)
        : null;
    const { board, task } = await store.createTask(scopeId, {
      title: params.title,
      status: params.status,
      priority: params.priority,
      blockedBy: params.blockedBy,
      assignee,
      assigneeMemberId: resolvedMember?.memberId ?? null,
      actor: typeof params.actor === "string" && params.actor.trim() ? params.actor.trim() : "human",
      needsHuman: params.needsHuman === true,
      progressNote: params.progressNote,
      detail: params.detail,
      artifacts: params.artifacts,
      sourceMessageSeq: params.sourceMessageSeq,
    });
    let dispatchResult = null;
    if (params.notifyGroup === true && room) {
      const dispatchTarget =
        (resolvedMember && resolvedMember.status !== "removed" ? resolvedMember : null) ??
        getRoomLeader(room);
      try {
        const content = buildDirectFollowUpMessage({
          task,
          targetMember: dispatchTarget,
          room,
          locale: params.locale,
        });
        const posted = await bridge.postGroupMessage({
          roomId: room.roomId,
          content,
          targetMemberIds: dispatchTarget ? [dispatchTarget.memberId] : undefined,
          replyToSeq: task.sourceMessageSeq ?? undefined,
          notice: false,
        });
        dispatchResult = {
          sent: true,
          seq: posted?.message?.seq ?? null,
          targetName: dispatchTarget ? dispatchTarget.displayName : null,
          targetMuted: dispatchTarget ? dispatchTarget.status === "muted" : false,
        };
      } catch (error) {
        dispatchResult = {
          sent: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    const sourceMessages = await loadSourceMessagesMap(room, board.tasks);
    return toJsonSafe({
      scopeId,
      board,
      task,
      dispatch: dispatchResult,
      counts: summarizeBoardCounts(board.tasks),
      brief: formatBoardMarkdownBrief(board, room),
      sourceMessages,
    });
  });

  ctx.handle("task.update", async (rawParams) => {
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    const scopeId = typeof params.scopeId === "string" ? params.scopeId.trim() : "";
    if (!scopeId) throw new Error("scopeId is required");
    const room = await bridge.enrichRoom(await getGroupRoom(hostDataDir, scopeId));
    const patch = { ...(params.patch && typeof params.patch === "object" ? params.patch : params) };
    if (patch.assignee !== undefined && patch.assignee !== null) {
      const trimmed = stripLeadingAt(String(patch.assignee));
      if (trimmed === "" || trimmed.toLowerCase() === "none") {
        patch.assignee = null;
        patch.assigneeMemberId = null;
      } else {
        const resolvedMember = resolveMemberRef(room, String(patch.assignee));
        patch.assignee = resolvedMember ? formatMemberLabel(resolvedMember) : trimmed;
        patch.assigneeMemberId = resolvedMember?.memberId ?? null;
      }
    }
    const { board, task, changed, newlyUnblocked } = await store.updateTask(
      scopeId,
      params.taskId ?? params.task,
      patch,
    );
    const sourceMessages = await loadSourceMessagesMap(room, board.tasks);
    return toJsonSafe({
      scopeId,
      board,
      task,
      changed,
      newlyUnblocked,
      counts: summarizeBoardCounts(board.tasks),
      brief: formatBoardMarkdownBrief(board, room),
      sourceMessages,
    });
  });

  ctx.handle("task.delete", async (rawParams) => {
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    const scopeId = typeof params.scopeId === "string" ? params.scopeId.trim() : "";
    if (!scopeId) throw new Error("scopeId is required");
    const room = await bridge.enrichRoom(await getGroupRoom(hostDataDir, scopeId));
    const { board, deleted } = await store.deleteTask(scopeId, params.taskId ?? params.task);
    const sourceMessages = await loadSourceMessagesMap(room, board.tasks);
    return toJsonSafe({
      scopeId,
      board,
      deleted,
      counts: summarizeBoardCounts(board.tasks),
      brief: formatBoardMarkdownBrief(board, room),
      sourceMessages,
    });
  });

  ctx.handle("tasks.clearCompleted", async (rawParams) => {
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    const scopeId = typeof params.scopeId === "string" ? params.scopeId.trim() : "";
    if (!scopeId) throw new Error("scopeId is required");
    const room = await bridge.enrichRoom(await getGroupRoom(hostDataDir, scopeId));
    const { board, removedCount } = await store.clearCompleted(scopeId);
    const sourceMessages = await loadSourceMessagesMap(room, board.tasks);
    return toJsonSafe({
      scopeId,
      board,
      removedCount,
      counts: summarizeBoardCounts(board.tasks),
      brief: formatBoardMarkdownBrief(board, room),
      sourceMessages,
    });
  });

  /** Post a direct @follow-up message to the Group Chat via CodexHost's local External Client API. */
  ctx.handle("group.postFollowUp", async (rawParams) => {
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    const scopeId = typeof params.scopeId === "string" ? params.scopeId.trim() : "";
    if (!scopeId) throw new Error("scopeId is required");
    const room = await getGroupRoom(hostDataDir, scopeId);
    if (!room) throw new Error("Direct follow-up is only available for local Group Chat rooms.");
    const found = await store.getTask(scopeId, params.taskId ?? params.task);
    if (!found) throw new Error("Task not found");

    let targetMember = null;
    if (params.targetMode === "leader") {
      targetMember = getRoomLeader(room);
    }
    if (!targetMember && typeof params.targetMemberId === "string" && params.targetMemberId.trim()) {
      targetMember = room.members.find(
        (m) => m.memberId === params.targetMemberId.trim() && m.status !== "removed",
      ) ?? null;
    }
    if (!targetMember && found.task.assigneeMemberId) {
      targetMember =
        room.members.find((m) => m.memberId === found.task.assigneeMemberId && m.status !== "removed") ??
        null;
    }
    if (!targetMember && found.task.assignee) {
      const resolved = resolveMemberRef(room, found.task.assignee);
      if (resolved && resolved.status !== "removed") {
        targetMember = resolved;
      }
    }
    if (!targetMember) {
      targetMember = getRoomLeader(room);
    }

    const content = buildDirectFollowUpMessage({
      task: found.task,
      targetMember,
      room,
      locale: params.locale,
      customMessage: params.message,
    });
    const result = await bridge.postGroupMessage({
      roomId: room.roomId,
      content,
      targetMemberIds: targetMember ? [targetMember.memberId] : undefined,
      replyToSeq: found.task.sourceMessageSeq ?? undefined,
      notice: false,
    });
    return toJsonSafe({
      roomId: room.roomId,
      seq: result?.message?.seq ?? null,
      targetName: targetMember ? targetMember.displayName : null,
      targetMuted: targetMember ? targetMember.status === "muted" : false,
      awakenedCount: Array.isArray(result?.awakenedMemberIds) ? result.awakenedMemberIds.length : 0,
    });
  });

  /** Post a 0-token non-waking system notice (`notice: true`) with the compact @-free task brief. */
  ctx.handle("group.postNotice", async (rawParams) => {
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    const scopeId = typeof params.scopeId === "string" ? params.scopeId.trim() : "";
    if (!scopeId) throw new Error("scopeId is required");
    const room = await getGroupRoom(hostDataDir, scopeId);
    if (!room) throw new Error("System notices are only available for local Group Chat rooms.");
    const board = await store.getBoard(scopeId);
    const content =
      typeof params.content === "string" && params.content.trim()
        ? params.content.trim()
        : formatBoardMarkdownBrief(board, room, { compact: true });
    // CodexHost enforces GROUP_NOTICE_MAX_LENGTH = 2000 characters.
    const clipped = content.length > 1950 ? `${content.slice(0, 1949)}…` : content;
    const result = await bridge.postGroupMessage({
      roomId: room.roomId,
      content: clipped,
      notice: true,
    });
    return toJsonSafe({
      roomId: room.roomId,
      seq: result?.message?.seq ?? null,
    });
  });

  /** Idempotently sync this room's task-board collaboration protocol into `<roomId>.memory.md`. */
  ctx.handle("group.syncMemoryProtocol", async (rawParams) => {
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    const scopeId = typeof params.scopeId === "string" ? params.scopeId.trim() : "";
    if (!scopeId) throw new Error("scopeId is required");
    const room = await getGroupRoom(hostDataDir, scopeId);
    if (!room) throw new Error("Shared room memory sync is only available for local Group Chat rooms.");
    const protocolBlock = buildProtocolBlock({ room, locale: params.locale });
    const result = await bridge.syncMemoryProtocol({
      roomId: room.roomId,
      protocolBlock,
      maxBytes: room.memoryMaxBytes,
    });
    return toJsonSafe({
      roomId: room.roomId,
      ...result,
    });
  });

  function buildSettingsResponse() {
    return toJsonSafe({
      settings: {
        mcpEnabled: settings.mcpEnabled,
        mcpPort: settings.mcpPort,
        hasToken: Boolean(settings.mcpToken),
        pollIntervalSec: settings.pollIntervalSec,
        defaultAssignLeader: settings.defaultAssignLeader,
      },
      mcp: mcp.getStatus(),
      stdioBridgePath,
    });
  }

  /**
   * Non-persisting hot sync invoked by frontend `api.storage.onChange`.
   * CRITICAL: Never calls `ctx.writeSettings()` here—otherwise Host bumps `settingsRevision`,
   * emits `extensions-changed`, re-fires `storage.onChange`, and causes an infinite restart loop.
   */
  ctx.handle("settings.sync", async (rawParams) => {
    const input = rawParams && typeof rawParams === "object" ? rawParams : {};
    const currentStored = await ctx.readSettings().catch(() => settings);
    const merged = normalizeSettings({ ...currentStored, ...input });
    await applyMcpConfig(merged);
    return buildSettingsResponse();
  });

  /** Persist explicit user setting edits (only writes to Host when normalized values actually changed). */
  ctx.handle("settings.apply", async (rawParams) => {
    const input = rawParams && typeof rawParams === "object" ? rawParams : {};
    const { persist = true, ...settingPatch } = input;
    const currentStoredRaw = await ctx.readSettings().catch(() => ({}));
    const currentStored = normalizeSettings(currentStoredRaw);
    const merged = normalizeSettings({ ...currentStored, ...settingPatch });
    if (persist !== false && !settingsEqual(currentStored, merged)) {
      await ctx.writeSettings(merged);
    }
    await applyMcpConfig(merged);
    return buildSettingsResponse();
  });

  return async () => {
    await mcp.stop();
  };
}
