import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { previewArtifact } from "./artifacts.mjs";
import {
  buildDispatchChatMessage,
  GroupTaskDispatcher,
  listIdleCandidates,
} from "./dispatcher.mjs";
import { BackgroundDelegator } from "./delegator.mjs";
import { HostGroupBridge } from "./host-bridge.mjs";
import { getMcpToolDefinitions, McpTaskServer } from "./mcp-server.mjs";
import {
  extractRoomCandidateCwds,
  extractRoomIdFromRef,
  findGroupRoomBySessionRef,
  formatMemberLabel,
  getGroupRoom,
  getRoomLeader,
  listGroupRooms,
  readGroupMemoryInfo,
  readGroupMessages,
  resolveHostDataDir,
  resolveMemberRef,
} from "./rooms.mjs";
import { ReportStore } from "./reports.mjs";
import {
  formatBoardMarkdownBrief,
  stripLeadingAt,
  summarizeBoardCounts,
  TaskBoardStore,
  toJsonSafe,
} from "./store.mjs";
import { buildStdioBridgeScript } from "./stdio-bridge-template.mjs";

// CodexHost v0.45–v0.49+ backend subprocess IPC frame ceiling is 2 MiB (2,097,152 bytes); reserve envelope headroom.
export const IPC_SAFE_MAX_BYTES = 1_850_000;

function jsonByteLength(value) {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function trimTaskForIpc(task, { maxDetail = 1200, maxNote = 300 } = {}) {
  if (!task || typeof task !== "object") return task;
  const out = { ...task };
  if (typeof out.detail === "string" && out.detail.length > maxDetail) {
    out.detail = `${out.detail.slice(0, maxDetail)}…`;
  }
  if (typeof out.progressNote === "string" && out.progressNote.length > maxNote) {
    out.progressNote = `${out.progressNote.slice(0, maxNote)}…`;
  }
  return out;
}

/**
 * Guarantee every backend RPC response obeys CodexHost strict JSON IPC serialization
 * (no undefined/NaN/Infinity/function/symbol/bigint) and never breaches the 2 MiB IPC frame ceiling.
 */
export function guardIpcResponse(method, rawValue, maxBytes = IPC_SAFE_MAX_BYTES) {
  const safe = toJsonSafe(rawValue);
  if (jsonByteLength(safe) <= maxBytes) return safe;

  if (safe && typeof safe === "object" && !Array.isArray(safe)) {
    const trimmed = { ...safe, ipcTruncated: true };

    // 1. Artifact media preview exceeding IPC ceiling degrades cleanly to `too_large`
    if (
      typeof trimmed.dataUrl === "string" &&
      (trimmed.previewType === "image" ||
        trimmed.previewType === "audio" ||
        trimmed.previewType === "video")
    ) {
      const mediaCategory = trimmed.previewType;
      delete trimmed.dataUrl;
      trimmed.previewType = "too_large";
      trimmed.mediaCategory = mediaCategory;
      trimmed.maxBytes = Math.floor((maxBytes * 3) / 4);
      if (jsonByteLength(trimmed) <= maxBytes) return trimmed;
    }

    // 2. Large text preview or markdown brief trimming
    const maxTextChars = Math.min(120_000, Math.max(1_024, Math.floor(maxBytes * 0.45)));
    if (typeof trimmed.text === "string" && trimmed.text.length > maxTextChars) {
      trimmed.text = `${trimmed.text.slice(0, maxTextChars)}\n\n[Truncated to fit CodexHost 2 MiB IPC limit]`;
      trimmed.truncated = true;
      if (jsonByteLength(trimmed) <= maxBytes) return trimmed;
    }
    const maxBriefChars = Math.min(24_000, Math.max(512, Math.floor(maxBytes * 0.25)));
    if (typeof trimmed.brief === "string" && trimmed.brief.length > maxBriefChars) {
      trimmed.brief = `${trimmed.brief.slice(0, maxBriefChars)}\n…`;
      if (jsonByteLength(trimmed) <= maxBytes) return trimmed;
    }

    // 3. Large board task lists / overview queues
    if (trimmed.board && typeof trimmed.board === "object" && Array.isArray(trimmed.board.tasks)) {
      trimmed.board = {
        ...trimmed.board,
        tasks: trimmed.board.tasks.map((t) => trimTaskForIpc(t, { maxDetail: 800, maxNote: 240 })),
      };
      if (jsonByteLength(trimmed) <= maxBytes) return trimmed;
      trimmed.board = {
        ...trimmed.board,
        tasks: trimmed.board.tasks.map((t) => trimTaskForIpc(t, { maxDetail: 160, maxNote: 120 })),
      };
      if (jsonByteLength(trimmed) <= maxBytes) return trimmed;
    }
    for (const listKey of ["needsHumanTasks", "activeTasks", "queuedTasks"]) {
      if (Array.isArray(trimmed[listKey])) {
        trimmed[listKey] = trimmed[listKey]
          .slice(0, 120)
          .map((t) => trimTaskForIpc(t, { maxDetail: 240, maxNote: 160 }));
      }
    }
    if (trimmed.sourceMessages && typeof trimmed.sourceMessages === "object") {
      trimmed.sourceMessages = {};
    }
    if (jsonByteLength(trimmed) <= maxBytes) return trimmed;
  }

  const actualBytes = jsonByteLength(safe);
  throw new Error(
    `IPC response for "${method}" (${actualBytes} bytes) exceeds CodexHost 2 MiB transport limit. Narrow the filter or archive completed tasks.`,
  );
}

const DEFAULT_SETTINGS = {
  mcpEnabled: true,
  mcpPort: 39741,
  mcpToken: "",
  hostClientToken: "",
  pollIntervalSec: 2,
  defaultAssignLeader: true,
  autoDispatchOnIdle: false,
  backgroundDelegation: false,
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
  const hostClientToken = typeof input.hostClientToken === "string" ? input.hostClientToken.trim() : "";
  const rawPoll = Number(input.pollIntervalSec);
  const pollIntervalSec =
    Number.isInteger(rawPoll) && rawPoll >= 1 && rawPoll <= 30
      ? rawPoll
      : DEFAULT_SETTINGS.pollIntervalSec;
  const defaultAssignLeader =
    typeof input.defaultAssignLeader === "boolean"
      ? input.defaultAssignLeader
      : DEFAULT_SETTINGS.defaultAssignLeader;
  const backgroundDelegation = input.backgroundDelegation === true;
  // Both modes hand out the same tasks, so only one may be on; background delegation wins.
  const autoDispatchOnIdle =
    !backgroundDelegation &&
    (typeof input.autoDispatchOnIdle === "boolean"
      ? input.autoDispatchOnIdle
      : DEFAULT_SETTINGS.autoDispatchOnIdle);
  return {
    mcpEnabled,
    mcpPort,
    mcpToken,
    hostClientToken,
    pollIntervalSec,
    defaultAssignLeader,
    autoDispatchOnIdle,
    backgroundDelegation,
  };
}

function settingsEqual(a, b) {
  return (
    a.mcpEnabled === b.mcpEnabled &&
    a.mcpPort === b.mcpPort &&
    a.mcpToken === b.mcpToken &&
    a.hostClientToken === b.hostClientToken &&
    a.pollIntervalSec === b.pollIntervalSec &&
    a.defaultAssignLeader === b.defaultAssignLeader &&
    a.autoDispatchOnIdle === b.autoDispatchOnIdle &&
    a.backgroundDelegation === b.backgroundDelegation
  );
}

function mcpSettingsChanged(a, b) {
  return a.mcpEnabled !== b.mcpEnabled || a.mcpPort !== b.mcpPort || a.mcpToken !== b.mcpToken;
}

function buildProtocolBlock({ room, locale, autoCollabEnabled = false, backgroundEnabled = false }) {
  const isZh = typeof locale === "string" && locale.toLowerCase().startsWith("zh");
  const extras = [];
  if (room?.lightweightActive) {
    extras.push(
      isZh
        ? "- **轻量协作模式已开启**：非领队成员默认仅接收定向路由给自己的消息；领队建单或派发时请在任务详情写清上下文与验收要求，成员需要全局态势时优先调用 `group_task_list` / `group_board_brief`。"
        : "- **Lightweight Mode is active**: non-leader members only receive messages routed to them; leaders should capture key context in task details, and members should consult `group_task_list` / `group_board_brief` for room-wide progress.",
    );
  }
  if (backgroundEnabled) {
    extras.push(
      isZh
        ? "- **后台委派已开启**：过程不需要出现在群里的独立任务，由派活者建好任务卡后调用 `group_task_delegate`，然后结束本轮；全部结束后看板会唤醒领队一次。需要讨论的工作仍用 `@`。"
        : "- **Background delegation is on**: for independent work whose process need not appear in the group, create the task and call `group_task_delegate`, then end the turn; the board wakes the leader once when everything has finished. Keep using `@` for work that needs discussion.",
    );
  }
  const block = buildModeProtocolBlock({ room, locale, autoCollabEnabled });
  return extras.length > 0 ? `${block}\n${extras.join("\n")}` : block;
}

function buildModeProtocolBlock({ room, locale, autoCollabEnabled = false }) {
  const isZh = typeof locale === "string" && locale.toLowerCase().startsWith("zh");
  const roomId = room?.roomId || "<roomId>";
  const leader = room ? getRoomLeader(room) : null;
  const leaderName = leader ? formatMemberLabel(leader) : null;

  if (!autoCollabEnabled) {
    if (isZh) {
      const lines = [
        `## 群任务协同规范${room?.title ? `（${room.title}）` : ""}`,
        `- 本群已启用 \`group-task-board\` 本地 MCP 任务看板（\`roomId\`: \`${roomId}\`，当前为人工协作模式）。`,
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
      `- This room uses the local \`group-task-board\` MCP server (\`roomId\`: \`${roomId}\`, manual collaboration mode).`,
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

  if (isZh) {
    const lines = [
      `## 群任务协同规范${room?.title ? `（${room.title}）` : ""}`,
      `- 本群已启用 \`group-task-board\` 本地 MCP 任务看板（\`roomId\`: \`${roomId}\`，已开启自动派发协作模式）。`,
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
    return lines.join("\n");
  }

  const lines = [
    `## Group Task Board Protocol${room?.title ? ` (${room.title})` : ""}`,
    `- This room uses the local \`group-task-board\` MCP server (\`roomId\`: \`${roomId}\`, auto-dispatch collaboration mode ON).`,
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
  return lines.join("\n");
}

export async function activate(ctx) {
  const hostDataDir = resolveHostDataDir(ctx.dataDir);
  const store = new TaskBoardStore(ctx.dataDir);
  let settings = DEFAULT_SETTINGS;
  let lastUiLocale = "zh-CN";
  const bridge = new HostGroupBridge({
    hostDataDir,
    ctx,
    getClientToken: () => settings.hostClientToken,
  });
  const stdioBridgePath = path.join(ctx.dataDir, "mcp-stdio-bridge.mjs");
  const runtimeInfoPath = path.join(ctx.dataDir, "mcp-runtime.json");

  const dispatcher = new GroupTaskDispatcher({
    store,
    hostDataDir,
    bridge,
    getAutoDispatchEnabled: () => settings.autoDispatchOnIdle,
    getDefaultLocale: () => lastUiLocale,
    ...(ctx.__dispatcherOptions && typeof ctx.__dispatcherOptions === "object"
      ? ctx.__dispatcherOptions
      : {}),
  });
  const delegator = new BackgroundDelegator({
    store,
    hostDataDir,
    bridge,
    reports: new ReportStore({ hostDataDir, dataDir: ctx.dataDir }),
    isEnabled: () => settings.backgroundDelegation,
    getLocale: () => lastUiLocale,
  });
  const mcp = new McpTaskServer({
    store,
    hostDataDir,
    bridge,
    dispatcher,
    delegator,
    isAutoCollabEnabled: () => settings.autoDispatchOnIdle === true,
  });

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
    const modeChanged =
      prev.autoDispatchOnIdle !== next.autoDispatchOnIdle ||
      prev.backgroundDelegation !== next.backgroundDelegation;
    const hostClientTokenChanged = prev.hostClientToken !== next.hostClientToken;
    settings = next;
    if (hostClientTokenChanged) {
      bridge.resetGroupPostBlock();
      delegator.clearWakeBackoff();
      if (next.hostClientToken) {
        void delegator.sweepOnce().catch(() => undefined);
        if (next.autoDispatchOnIdle) void dispatcher.sweepOnce().catch(() => undefined);
      }
    }
    void dispatcher.syncWatcher().catch(() => undefined);
    // Runs started before a restart or before the mode was turned off are still tracked.
    void delegator.syncWatcher().catch(() => undefined);
    const statusBefore = mcp.getStatus();
    const needsMcpRestart =
      force ||
      mcpSettingsChanged(prev, next) ||
      (next.mcpEnabled && !statusBefore.running) ||
      (!next.mcpEnabled && statusBefore.running);
    if (!needsMcpRestart) {
      if (modeChanged && statusBefore.running) {
        mcp.notifyToolsChanged();
      }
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
        const [room, summary, memoryInfo] = await Promise.all([
          bridge.enrichRoom(rawRoom, runtimeMap),
          store.getRoomSummary(rawRoom.roomId),
          readGroupMemoryInfo(hostDataDir, rawRoom.roomId, rawRoom),
        ]);
        return {
          ...room,
          ...summary,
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

  function registerHandler(method, fn) {
    ctx.handle(method, async (rawParams) => {
      const result = await fn(rawParams);
      return guardIpcResponse(method, result);
    });
  }

  registerHandler("status", async () => {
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
      dispatcher: dispatcher.getStatus(),
      delegator: delegator.getStatus(),
      settings: {
        mcpEnabled: settings.mcpEnabled,
        mcpPort: settings.mcpPort,
        hasToken: Boolean(settings.mcpToken),
        hasHostClientToken: Boolean(settings.hostClientToken),
        pollIntervalSec: settings.pollIntervalSec,
        defaultAssignLeader: settings.defaultAssignLeader,
        autoDispatchOnIdle: settings.autoDispatchOnIdle,
        backgroundDelegation: settings.backgroundDelegation,
      },
      mcp: mcp.getStatus(),
      tools: getMcpToolDefinitions(settings.autoDispatchOnIdle, settings.backgroundDelegation).map((t) => ({
        name: t.name,
        description: t.description,
      })),
      totals: {
        rooms: rooms.length,
        open: totalOpen,
        needsHuman: totalNeedsHuman,
      },
    });
  });

  registerHandler("rooms.list", async () => {
    const [rooms, bridgeStatus] = await Promise.all([buildRoomSummaries(), bridge.getBridgeStatus()]);
    return toJsonSafe({ rooms, mcp: mcp.getStatus(), bridge: bridgeStatus });
  });

  /** Lightweight helper letting the right-sidebar view map a sessionId/roomRef -> owning group scope without reloading everything. */
  registerHandler("session.scope", async (rawParams) => {
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    const sessionId = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
    if (!sessionId) {
      return toJsonSafe({ mode: "none", scopeId: null, roomId: null, memberId: null });
    }
    const found = await findGroupRoomBySessionRef(hostDataDir, sessionId);
    if (found) {
      return toJsonSafe({
        mode: "group",
        scopeId: found.room.roomId,
        roomId: found.room.roomId,
        memberId: found.member?.memberId ?? null,
        matchedFormerThread: Boolean(found.matchedFormerThread),
      });
    }
    return toJsonSafe({
      mode: "session",
      scopeId: `session:${sessionId}`,
      roomId: null,
      memberId: null,
    });
  });

  registerHandler("context.resolve", async (rawParams) => {
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    const sessionId = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
    const rawExplicitScopeId = typeof params.scopeId === "string" ? params.scopeId.trim() : "";
    const explicitScopeId = rawExplicitScopeId
      ? extractRoomIdFromRef(rawExplicitScopeId) ?? rawExplicitScopeId
      : "";
    if (typeof params.locale === "string" && params.locale.trim()) {
      lastUiLocale = params.locale.trim();
    }
    const [rooms, bridgeStatus] = await Promise.all([buildRoomSummaries(), bridge.getBridgeStatus()]);

    let sessionRoomId = null;
    let sessionMember = null;
    if (sessionId) {
      const found = await findGroupRoomBySessionRef(hostDataDir, sessionId);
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
      dispatcher: dispatcher.getStatus(),
      delegator: delegator.getStatus(),
      pollIntervalSec: settings.pollIntervalSec,
      defaultAssignLeader: settings.defaultAssignLeader,
      autoDispatchOnIdle: settings.autoDispatchOnIdle,
      backgroundDelegation: settings.backgroundDelegation,
      hasHostClientToken: Boolean(settings.hostClientToken),
      stdioBridgePath,
    });
  });

  registerHandler("board.get", async (rawParams) => {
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

  registerHandler("room.messages", async (rawParams) => {
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    const roomId = typeof params.roomId === "string" ? params.roomId.trim() : "";
    const limit = Number.isInteger(params.limit) && params.limit > 0 ? Math.min(params.limit, 30) : 12;
    if (!roomId) throw new Error("roomId is required");
    const result = await readGroupMessages(hostDataDir, roomId, { limit, maxExcerptLength: 260 });
    return toJsonSafe({ roomId, ...result });
  });

  registerHandler("board.overview", async () => {
    const [rooms, bridgeStatus] = await Promise.all([buildRoomSummaries(), bridge.getBridgeStatus()]);
    const roomById = new Map(rooms.map((r) => [r.roomId, r]));
    const allBoards = await store.listAllBoards();
    const needsHumanTasks = [];
    const activeTasks = [];
    const queuedTasks = [];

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
          assigneeStatus: member?.status ?? null,
          assigneeThreadId: member?.threadId ?? null,
        };
        if (task.needsHuman) needsHumanTasks.push(enriched);
        if (task.status === "in_progress" || task.status === "blocked") {
          activeTasks.push(enriched);
        }
        if (
          task.status === "todo" &&
          (task.dispatchState === "queued" || task.dispatchState === "dispatched")
        ) {
          queuedTasks.push(enriched);
        }
      }
    }

    needsHumanTasks.sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
    activeTasks.sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
    queuedTasks.sort((a, b) => {
      const qa = a.dispatchState === "queued" ? 0 : 1;
      const qb = b.dispatchState === "queued" ? 0 : 1;
      if (qa !== qb) return qa - qb;
      return (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0);
    });

    return toJsonSafe({
      rooms,
      needsHumanTasks,
      activeTasks,
      queuedTasks,
      mcp: mcp.getStatus(),
      bridge: bridgeStatus,
      dispatcher: dispatcher.getStatus(),
      delegator: delegator.getStatus(),
      settings: {
        mcpEnabled: settings.mcpEnabled,
        mcpPort: settings.mcpPort,
        hasToken: Boolean(settings.mcpToken),
        hasHostClientToken: Boolean(settings.hostClientToken),
        pollIntervalSec: settings.pollIntervalSec,
        defaultAssignLeader: settings.defaultAssignLeader,
        autoDispatchOnIdle: settings.autoDispatchOnIdle,
        backgroundDelegation: settings.backgroundDelegation,
      },
      stdioBridgePath,
      tools: getMcpToolDefinitions(settings.autoDispatchOnIdle, settings.backgroundDelegation).map((t) => ({
        name: t.name,
        description: t.description,
      })),
    });
  });

  registerHandler("task.create", async (rawParams) => {
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    const scopeId = typeof params.scopeId === "string" ? params.scopeId.trim() : "";
    if (!scopeId) throw new Error("scopeId is required");
    if (typeof params.locale === "string" && params.locale.trim()) {
      lastUiLocale = params.locale.trim();
    }
    const room = await bridge.enrichRoom(await getGroupRoom(hostDataDir, scopeId));
    const resolvedMember =
      typeof params.assignee === "string" ? resolveMemberRef(room, params.assignee) : null;
    const assignee = resolvedMember
      ? formatMemberLabel(resolvedMember)
      : typeof params.assignee === "string" && stripLeadingAt(params.assignee)
        ? stripLeadingAt(params.assignee)
        : null;
    const actor = typeof params.actor === "string" && params.actor.trim() ? params.actor.trim() : "human";
    const created = await store.createTask(scopeId, {
      title: params.title,
      status: params.status,
      priority: params.priority,
      blockedBy: params.blockedBy,
      assignee,
      assigneeMemberId: resolvedMember?.memberId ?? null,
      actor,
      needsHuman: params.needsHuman === true,
      progressNote: params.progressNote,
      detail: params.detail,
      artifacts: params.artifacts,
      sourceMessageSeq: params.sourceMessageSeq,
      dispatchMessage: params.dispatchMessage,
    });
    let board = created.board;
    let task = created.task;
    let dispatchResult = null;
    const requestedDispatchMode =
      params.dispatchMode === "auto" ||
      params.dispatchMode === "queue" ||
      params.dispatchMode === "now"
        ? params.dispatchMode
        : params.notifyGroup === true
          ? "auto"
          : "none";

    if (settings.autoDispatchOnIdle && requestedDispatchMode !== "none" && room) {
      try {
        const res = await dispatcher.dispatchTask({
          scopeId,
          taskSelector: task.id,
          mode: requestedDispatchMode,
          message: params.dispatchMessage,
          actor,
          locale: params.locale,
          allowLeaderFallback: true,
        });
        board = res.board;
        task = res.task;
        dispatchResult = {
          action: res.action,
          sent: res.sent,
          queued: res.queued,
          queueReason: res.queueReason,
          seq: res.seq,
          targetName: res.targetName,
          targetMuted: res.targetMuted,
          targetBusy: res.targetBusy,
          idleCandidates: res.idleCandidates,
        };
      } catch (error) {
        dispatchResult = {
          action: "error",
          sent: false,
          queued: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    } else if (!settings.autoDispatchOnIdle && requestedDispatchMode !== "none") {
      dispatchResult = {
        action: "disabled",
        sent: false,
        queued: false,
        disabled: true,
      };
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

  registerHandler("task.update", async (rawParams) => {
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
    if (changed && settings.autoDispatchOnIdle) {
      void dispatcher.syncWatcher().catch(() => undefined);
      if (newlyUnblocked.some((u) => u.dispatchState === "queued")) {
        void dispatcher.sweepOnce().catch(() => undefined);
      }
    }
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

  /** Smart dispatch / queue / cancel-queue RPC for UI cards, detail view, and cross-room overview. */
  registerHandler("task.dispatch", async (rawParams) => {
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    const scopeId = typeof params.scopeId === "string" ? params.scopeId.trim() : "";
    if (!scopeId) throw new Error("scopeId is required");
    if (typeof params.locale === "string" && params.locale.trim()) {
      lastUiLocale = params.locale.trim();
    }
    const mode =
      params.mode === "queue" || params.mode === "now" || params.mode === "cancel"
        ? params.mode
        : "auto";
    if (!settings.autoDispatchOnIdle && mode !== "cancel") {
      throw new Error(
        "Auto-dispatch collaboration mode is currently off (manual collaboration mode). Enable it from the task board toggle first.",
      );
    }
    const res = await dispatcher.dispatchTask({
      scopeId,
      taskSelector: params.taskId ?? params.task,
      assignee: params.assignee,
      mode,
      message: params.message,
      actor: typeof params.actor === "string" && params.actor.trim() ? params.actor.trim() : "human",
      locale: params.locale,
      targetMode: params.targetMode ?? null,
      targetMemberId: params.targetMemberId ?? null,
      allowLeaderFallback: mode !== "queue",
    });
    const sourceMessages = await loadSourceMessagesMap(res.room, res.board.tasks);
    return toJsonSafe({
      scopeId,
      action: res.action,
      sent: res.sent,
      queued: res.queued,
      queueReason: res.queueReason,
      seq: res.seq,
      targetName: res.targetName,
      targetMemberId: res.targetMemberId,
      targetBusy: res.targetBusy,
      targetMuted: res.targetMuted,
      idleCandidates: res.idleCandidates,
      board: res.board,
      task: res.task,
      counts: summarizeBoardCounts(res.board.tasks),
      brief: formatBoardMarkdownBrief(res.board, res.room),
      sourceMessages,
    });
  });

  /** Run a task in a child session outside the group, or stop such a run. */
  registerHandler("task.delegate", async (rawParams) => {
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    const scopeId = typeof params.scopeId === "string" ? params.scopeId.trim() : "";
    if (!scopeId) throw new Error("scopeId is required");
    if (typeof params.locale === "string" && params.locale.trim()) {
      lastUiLocale = params.locale.trim();
    }
    const selector = params.taskId ?? params.task;
    let board;
    let task;
    if (params.action === "cancel") {
      ({ board, task } = await delegator.cancel({ scopeId, task: selector }));
    } else {
      const res = await delegator.start({
        scopeId,
        tasks: [selector],
        readOnly: params.readOnly === true,
      });
      board = res.board;
      task = res.tasks[0];
    }
    const room = await bridge.enrichRoom(await getGroupRoom(hostDataDir, scopeId));
    return toJsonSafe({
      scopeId,
      board,
      task,
      counts: summarizeBoardCounts(board.tasks),
      brief: formatBoardMarkdownBrief(board, room),
      sourceMessages: await loadSourceMessagesMap(room, board.tasks),
    });
  });

  /** Atomic task claim RPC (can also be triggered from UI quick-claim). */
  registerHandler("task.claim", async (rawParams) => {
    if (!settings.autoDispatchOnIdle) {
      throw new Error(
        "Auto-dispatch collaboration mode is currently off (manual collaboration mode). Enable it from the task board toggle first.",
      );
    }
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    const scopeId = typeof params.scopeId === "string" ? params.scopeId.trim() : "";
    if (!scopeId) throw new Error("scopeId is required");
    const room = await bridge.enrichRoom(await getGroupRoom(hostDataDir, scopeId));
    const claimerRef =
      typeof params.claimer === "string" && params.claimer.trim()
        ? params.claimer.trim()
        : typeof params.actor === "string" && params.actor.trim()
          ? params.actor.trim()
          : "human";
    const claimerMember = room ? resolveMemberRef(room, claimerRef) : null;
    const result = await store.claimTask(scopeId, {
      selector: params.taskId ?? params.task,
      claimerName: claimerMember ? formatMemberLabel(claimerMember) : claimerRef,
      claimerMemberId: claimerMember?.memberId ?? null,
      claimerMember,
      room,
      allowUnassigned: params.allowUnassigned === true,
      force: params.force === true,
      progressNote: params.progressNote,
    });
    void dispatcher.syncWatcher().catch(() => undefined);
    const sourceMessages = await loadSourceMessagesMap(room, result.board.tasks);
    return toJsonSafe({
      scopeId,
      claimed: result.claimed,
      alreadyClaimed: result.alreadyClaimed,
      board: result.board,
      task: result.task,
      counts: summarizeBoardCounts(result.board.tasks),
      brief: formatBoardMarkdownBrief(result.board, room),
      sourceMessages,
    });
  });

  /** Trigger an immediate auto-dispatch sweep (useful for UI button or testing). */
  registerHandler("dispatcher.sweep", async () => {
    if (!settings.autoDispatchOnIdle) {
      return toJsonSafe({
        dispatched: [],
        scannedBoards: 0,
        disabled: true,
        dispatcher: dispatcher.getStatus(),
      });
    }
    const res = await dispatcher.sweepOnce();
    return toJsonSafe({
      ...res,
      dispatcher: dispatcher.getStatus(),
    });
  });

  registerHandler("task.delete", async (rawParams) => {
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    const scopeId = typeof params.scopeId === "string" ? params.scopeId.trim() : "";
    if (!scopeId) throw new Error("scopeId is required");
    const room = await bridge.enrichRoom(await getGroupRoom(hostDataDir, scopeId));
    const { board, deleted } = await store.deleteTask(scopeId, params.taskId ?? params.task, params.expectedRevision);
    void dispatcher.syncWatcher().catch(() => undefined);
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

  registerHandler("tasks.clearCompleted", async (rawParams) => {
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    const scopeId = typeof params.scopeId === "string" ? params.scopeId.trim() : "";
    if (!scopeId) throw new Error("scopeId is required");
    const room = await bridge.enrichRoom(await getGroupRoom(hostDataDir, scopeId));
    const { board, removedCount } = await store.clearCompleted(scopeId, params);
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
  registerHandler("group.postFollowUp", async (rawParams) => {
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    const scopeId = typeof params.scopeId === "string" ? params.scopeId.trim() : "";
    if (!scopeId) throw new Error("scopeId is required");
    if (typeof params.locale === "string" && params.locale.trim()) {
      lastUiLocale = params.locale.trim();
    }
    const rawRoom = await getGroupRoom(hostDataDir, scopeId);
    if (!rawRoom) throw new Error("Direct follow-up is only available for local Group Chat rooms.");
    const room = await bridge.enrichRoom(rawRoom);
    const found = await store.getTask(scopeId, params.taskId ?? params.task);
    if (!found) throw new Error("Task not found");

    const mode = params.mode === "auto" || params.mode === "queue" ? params.mode : "now";
    if (mode !== "now") {
      if (!settings.autoDispatchOnIdle) {
        throw new Error(
          "Auto-dispatch collaboration mode is currently off (manual collaboration mode). Enable it from the task board toggle first.",
        );
      }
      const res = await dispatcher.dispatchTask({
        scopeId,
        taskSelector: found.task.id,
        mode,
        message: params.message,
        actor: "human",
        locale: params.locale,
        targetMode: params.targetMode ?? null,
        targetMemberId: params.targetMemberId ?? null,
        allowLeaderFallback: true,
      });
      return toJsonSafe({
        roomId: room.roomId,
        action: res.action,
        queued: res.queued,
        queueReason: res.queueReason,
        seq: res.seq,
        targetName: res.targetName,
        targetMuted: res.targetMuted,
        targetBusy: res.targetBusy,
        awakenedCount: res.awakenedCount ?? 0,
        board: res.board,
        task: res.task,
        counts: summarizeBoardCounts(res.board.tasks),
        brief: formatBoardMarkdownBrief(res.board, room),
        idleCandidates: res.idleCandidates,
      });
    }

    let targetMember = null;
    if (params.targetMode === "leader") {
      targetMember = getRoomLeader(room);
    }
    if (!targetMember && typeof params.targetMemberId === "string" && params.targetMemberId.trim()) {
      targetMember =
        room.members.find(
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

    const content = buildDispatchChatMessage({
      task: found.task,
      targetMember,
      room,
      locale: params.locale,
      customMessage: params.message,
      isAutoDispatch: false,
      includeClaimInstruction: settings.autoDispatchOnIdle === true,
    });
    try {
      const result = await bridge.postGroupMessage({
        roomId: room.roomId,
        content,
        targetMemberIds: targetMember ? [targetMember.memberId] : undefined,
        replyToSeq: found.task.sourceMessageSeq ?? undefined,
        notice: false,
      });
      const seq = result?.message?.seq ?? null;
      let updatedBoard = found.board;
      if (
        settings.autoDispatchOnIdle &&
        found.task.status === "todo" &&
        params.targetMode !== "leader"
      ) {
        const recorded = await store.updateTask(scopeId, found.task.id, {
          dispatchState: "dispatched",
          recordDispatch: true,
          dispatchMessageSeq: seq ?? undefined,
          actor: "human",
        });
        updatedBoard = recorded.board;
        void dispatcher.syncWatcher().catch(() => undefined);
      }
      return toJsonSafe({
        roomId: room.roomId,
        action: "dispatched",
        queued: false,
        seq,
        targetName: targetMember ? targetMember.displayName : null,
        targetMuted: targetMember ? targetMember.status === "muted" : false,
        targetBusy:
          targetMember?.runtimeState === "running" || targetMember?.runtimeState === "waiting",
        awakenedCount: Array.isArray(result?.awakenedMemberIds) ? result.awakenedMemberIds.length : 0,
        board: updatedBoard,
        counts: summarizeBoardCounts(updatedBoard.tasks),
        brief: formatBoardMarkdownBrief(updatedBoard, room),
        idleCandidates: listIdleCandidates(room, targetMember?.memberId ?? null),
      });
    } catch (error) {
      if (error?.code === "LOCAL_CLI_GROUP_POST_FORBIDDEN") {
        return toJsonSafe({
          roomId: room.roomId,
          action: "blocked_local_cli",
          blockedByLocalCli: true,
          errorCode: error.code,
          error: error.message,
          bridge: await bridge.getBridgeStatus(),
        });
      }
      throw error;
    }
  });

  /** Read-only artifact preview RPC (supports http(s) URLs, images, audio/video, Markdown, text/code, and directories). */
  registerHandler("artifact.preview", async (rawParams) => {
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    const rawPath = typeof params.path === "string" ? params.path.trim() : "";
    if (!rawPath) throw new Error("path is required");
    const scopeId = typeof params.scopeId === "string" ? params.scopeId.trim() : "";
    const taskId = typeof params.taskId === "string" ? params.taskId.trim() : "";
    let defaultCwd = null;
    const fallbackCwds = [];
    if (scopeId) {
      const room = await getGroupRoom(hostDataDir, scopeId).catch(() => null);
      if (room?.defaultCwd) defaultCwd = room.defaultCwd;
      if (room && taskId) {
        const board = await store.getBoard(scopeId).catch(() => null);
        const task = board?.tasks?.find((t) => t.id === taskId) ?? null;
        if (task?.assigneeMemberId) {
          const assigneeMember = room.members.find(
            (m) => m.memberId === task.assigneeMemberId && m.status !== "removed" && !m.isRemote,
          );
          if (assigneeMember?.cwd) fallbackCwds.push(assigneeMember.cwd);
        }
      }
      for (const candidate of extractRoomCandidateCwds(room)) {
        if (candidate !== defaultCwd && !fallbackCwds.includes(candidate)) {
          fallbackCwds.push(candidate);
        }
      }
    }
    const preview = await previewArtifact({
      rawPath,
      kind: typeof params.kind === "string" ? params.kind.trim() : null,
      label: typeof params.label === "string" ? params.label.trim() : null,
      defaultCwd,
      fallbackCwds,
    });
    return toJsonSafe(preview);
  });

  /**
   * Focus and navigate the standalone CodexHost Desktop Shell window in-place via
   * CodexHost v0.55+ `ctx.windows.showHost("/?session=..." | "/?room=...")`.
   */
  registerHandler("host.navigate", async (rawParams) => {
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    const res = await bridge.openHostRoute({
      threadId: typeof params.threadId === "string" ? params.threadId : null,
      roomId: typeof params.roomId === "string" ? params.roomId : null,
    });
    return toJsonSafe(res);
  });

  /** Post a 0-token non-waking system notice (`notice: true`) with the compact @-free task brief. */
  registerHandler("group.postNotice", async (rawParams) => {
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
    try {
      const result = await bridge.postGroupMessage({
        roomId: room.roomId,
        content: clipped,
        notice: true,
      });
      return toJsonSafe({
        roomId: room.roomId,
        seq: result?.message?.seq ?? null,
      });
    } catch (error) {
      if (error?.code === "LOCAL_CLI_GROUP_POST_FORBIDDEN") {
        return toJsonSafe({
          roomId: room.roomId,
          blockedByLocalCli: true,
          errorCode: error.code,
          error: error.message,
          bridge: await bridge.getBridgeStatus(),
        });
      }
      throw error;
    }
  });

  /** Idempotently sync this room's task-board collaboration protocol into `<roomId>.memory.md`. */
  registerHandler("group.syncMemoryProtocol", async (rawParams) => {
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    const scopeId = typeof params.scopeId === "string" ? params.scopeId.trim() : "";
    if (!scopeId) throw new Error("scopeId is required");
    const room = await getGroupRoom(hostDataDir, scopeId);
    if (!room) throw new Error("Shared room memory sync is only available for local Group Chat rooms.");
    const protocolBlock = buildProtocolBlock({
      room,
      locale: params.locale,
      autoCollabEnabled: settings.autoDispatchOnIdle === true,
      backgroundEnabled: settings.backgroundDelegation,
    });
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
        hasHostClientToken: Boolean(settings.hostClientToken),
        pollIntervalSec: settings.pollIntervalSec,
        defaultAssignLeader: settings.defaultAssignLeader,
        autoDispatchOnIdle: settings.autoDispatchOnIdle,
        backgroundDelegation: settings.backgroundDelegation,
      },
      dispatcher: dispatcher.getStatus(),
      delegator: delegator.getStatus(),
      mcp: mcp.getStatus(),
      stdioBridgePath,
    });
  }

  /**
   * Non-persisting hot sync invoked by frontend `api.storage.onChange`.
   * CRITICAL: Never calls `ctx.writeSettings()` here—otherwise Host bumps `settingsRevision`,
   * emits `extensions-changed`, re-fires `storage.onChange`, and causes an infinite restart loop.
   */
  registerHandler("settings.sync", async (rawParams) => {
    const input = rawParams && typeof rawParams === "object" ? rawParams : {};
    const currentStored = await ctx.readSettings().catch(() => settings);
    const merged = normalizeSettings({ ...currentStored, ...input });
    await applyMcpConfig(merged);
    return buildSettingsResponse();
  });

  /** Persist explicit user setting edits (only writes to Host when normalized values actually changed). */
  registerHandler("settings.apply", async (rawParams) => {
    const input = rawParams && typeof rawParams === "object" ? rawParams : {};
    const { persist = true, ...settingPatch } = input;
    const currentStoredRaw = await ctx.readSettings().catch(() => ({}));
    const currentStored = normalizeSettings(currentStoredRaw);
    // Turning one mode on turns the other off, whichever was on before.
    if (settingPatch.autoDispatchOnIdle === true && settingPatch.backgroundDelegation === undefined) {
      settingPatch.backgroundDelegation = false;
    }
    const merged = normalizeSettings({ ...currentStored, ...settingPatch });
    if (persist !== false && !settingsEqual(currentStored, merged)) {
      await ctx.writeSettings(merged);
    }
    await applyMcpConfig(merged);
    return buildSettingsResponse();
  });

  return async () => {
    dispatcher.stop();
    delegator.stop();
    await mcp.stop();
  };
}
