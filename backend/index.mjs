import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { McpTaskServer, MCP_TOOL_DEFINITIONS } from "./mcp-server.mjs";
import {
  findGroupRoomByThreadId,
  formatMemberTag,
  getGroupRoom,
  listGroupRooms,
  resolveHostDataDir,
  resolveMemberRef,
} from "./rooms.mjs";
import {
  formatBoardMarkdownBrief,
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
  return { mcpEnabled, mcpPort, mcpToken, pollIntervalSec };
}

export async function activate(ctx) {
  const hostDataDir = resolveHostDataDir(ctx.dataDir);
  const store = new TaskBoardStore(ctx.dataDir);
  const mcp = new McpTaskServer({ store, hostDataDir });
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

  async function applyMcpConfig(nextSettings) {
    settings = normalizeSettings(nextSettings);
    if (settings.mcpEnabled) {
      await mcp.start({ port: settings.mcpPort, token: settings.mcpToken });
    } else {
      await mcp.stop();
    }
    await writeRuntimeArtifacts();
  }

  try {
    const stored = await ctx.readSettings();
    await applyMcpConfig(stored);
  } catch {
    await applyMcpConfig(DEFAULT_SETTINGS);
  }

  async function buildRoomSummaries() {
    const rooms = await listGroupRooms(hostDataDir);
    return Promise.all(
      rooms.map(async (room) => {
        const board = await store.getBoard(room.roomId);
        return {
          ...room,
          boardVersion: board.boardVersion,
          counts: summarizeBoardCounts(board.tasks),
        };
      }),
    );
  }

  ctx.handle("status", async () => {
    const rooms = await buildRoomSummaries();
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
      settings: {
        mcpEnabled: settings.mcpEnabled,
        mcpPort: settings.mcpPort,
        hasToken: Boolean(settings.mcpToken),
        pollIntervalSec: settings.pollIntervalSec,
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
    const rooms = await buildRoomSummaries();
    return toJsonSafe({ rooms, mcp: mcp.getStatus() });
  });

  ctx.handle("context.resolve", async (rawParams) => {
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    const sessionId = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
    const explicitScopeId = typeof params.scopeId === "string" ? params.scopeId.trim() : "";
    const rooms = await buildRoomSummaries();

    let mode = "session";
    let scopeId = explicitScopeId;
    let room = null;
    let member = null;

    if (explicitScopeId) {
      room = rooms.find((r) => r.roomId === explicitScopeId) ?? (await getGroupRoom(hostDataDir, explicitScopeId));
      mode = room ? "group" : "session";
    } else if (sessionId) {
      const found = await findGroupRoomByThreadId(hostDataDir, sessionId);
      if (found) {
        mode = "group";
        scopeId = found.room.roomId;
        room = rooms.find((r) => r.roomId === found.room.roomId) ?? found.room;
        member = found.member;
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
    return toJsonSafe({
      mode,
      scopeId,
      room,
      member,
      board,
      counts: summarizeBoardCounts(board.tasks),
      brief: formatBoardMarkdownBrief(board, room),
      rooms,
      mcp: mcp.getStatus(),
      pollIntervalSec: settings.pollIntervalSec,
      stdioBridgePath,
    });
  });

  ctx.handle("board.get", async (rawParams) => {
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    const scopeId = typeof params.scopeId === "string" ? params.scopeId.trim() : "";
    if (!scopeId) throw new Error("scopeId is required");
    const room = await getGroupRoom(hostDataDir, scopeId);
    const board = await store.getBoard(scopeId);
    return toJsonSafe({
      scopeId,
      room,
      board,
      counts: summarizeBoardCounts(board.tasks),
      brief: formatBoardMarkdownBrief(board, room),
      mcp: mcp.getStatus(),
    });
  });

  ctx.handle("board.overview", async () => {
    const rooms = await buildRoomSummaries();
    const roomById = new Map(rooms.map((r) => [r.roomId, r]));
    const allBoards = await store.listAllBoards();
    const needsHumanTasks = [];
    const activeTasks = [];

    for (const board of allBoards) {
      const room = roomById.get(board.scopeId) ?? null;
      const roomTitle = room ? room.title : board.scopeId;
      for (const task of board.tasks) {
        if (task.status === "done" || task.status === "cancelled") continue;
        const enriched = {
          ...task,
          scopeId: board.scopeId,
          roomTitle,
          isGroup: room !== null,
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
      settings: {
        mcpEnabled: settings.mcpEnabled,
        mcpPort: settings.mcpPort,
        hasToken: Boolean(settings.mcpToken),
        pollIntervalSec: settings.pollIntervalSec,
      },
      stdioBridgePath,
      tools: MCP_TOOL_DEFINITIONS.map((t) => ({ name: t.name, description: t.description })),
    });
  });

  ctx.handle("task.create", async (rawParams) => {
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    const scopeId = typeof params.scopeId === "string" ? params.scopeId.trim() : "";
    if (!scopeId) throw new Error("scopeId is required");
    const room = await getGroupRoom(hostDataDir, scopeId);
    const resolvedMember =
      typeof params.assignee === "string" ? resolveMemberRef(room, params.assignee) : null;
    const assignee = resolvedMember
      ? formatMemberTag(resolvedMember)
      : typeof params.assignee === "string" && params.assignee.trim()
        ? params.assignee.trim()
        : null;
    const { board, task } = await store.createTask(scopeId, {
      title: params.title,
      status: params.status,
      assignee,
      assigneeMemberId: resolvedMember?.memberId ?? null,
      actor: typeof params.actor === "string" && params.actor.trim() ? params.actor.trim() : "human",
      needsHuman: params.needsHuman === true,
      progressNote: params.progressNote,
      detail: params.detail,
      artifacts: params.artifacts,
      sourceMessageSeq: params.sourceMessageSeq,
    });
    return toJsonSafe({
      scopeId,
      board,
      task,
      counts: summarizeBoardCounts(board.tasks),
    });
  });

  ctx.handle("task.update", async (rawParams) => {
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    const scopeId = typeof params.scopeId === "string" ? params.scopeId.trim() : "";
    if (!scopeId) throw new Error("scopeId is required");
    const room = await getGroupRoom(hostDataDir, scopeId);
    const patch = { ...(params.patch && typeof params.patch === "object" ? params.patch : params) };
    if (patch.assignee !== undefined && patch.assignee !== null) {
      const trimmed = String(patch.assignee).trim();
      if (trimmed === "" || trimmed.toLowerCase() === "none") {
        patch.assignee = null;
        patch.assigneeMemberId = null;
      } else {
        const resolvedMember = resolveMemberRef(room, trimmed);
        patch.assignee = resolvedMember ? formatMemberTag(resolvedMember) : trimmed;
        patch.assigneeMemberId = resolvedMember?.memberId ?? null;
      }
    }
    const { board, task, changed } = await store.updateTask(
      scopeId,
      params.taskId ?? params.task,
      patch,
    );
    return toJsonSafe({
      scopeId,
      board,
      task,
      changed,
      counts: summarizeBoardCounts(board.tasks),
    });
  });

  ctx.handle("task.delete", async (rawParams) => {
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    const scopeId = typeof params.scopeId === "string" ? params.scopeId.trim() : "";
    if (!scopeId) throw new Error("scopeId is required");
    const { board, deleted } = await store.deleteTask(scopeId, params.taskId ?? params.task);
    return toJsonSafe({
      scopeId,
      board,
      deleted,
      counts: summarizeBoardCounts(board.tasks),
    });
  });

  ctx.handle("settings.apply", async (rawParams) => {
    const input = rawParams && typeof rawParams === "object" ? rawParams : {};
    const currentStored = await ctx.readSettings().catch(() => ({}));
    const merged = normalizeSettings({ ...currentStored, ...input });
    await ctx.writeSettings(merged);
    await applyMcpConfig(merged);
    return toJsonSafe({
      settings: {
        mcpEnabled: settings.mcpEnabled,
        mcpPort: settings.mcpPort,
        hasToken: Boolean(settings.mcpToken),
        pollIntervalSec: settings.pollIntervalSec,
      },
      mcp: mcp.getStatus(),
      stdioBridgePath,
    });
  });

  return async () => {
    await mcp.stop();
  };
}
