import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import {
  formatMemberLabel,
  getRoomLeader,
  listGroupRooms,
  readGroupMemoryInfo,
  readGroupMessages,
  resolveGroupRoomRef,
  resolveMemberRef,
} from "./rooms.mjs";
import {
  computeTaskDependencyState,
  formatBoardMarkdownBrief,
  resolveActorDisplay,
  resolveTaskAssigneeDisplay,
  stripLeadingAt,
  summarizeBoardCounts,
  TASK_PRIORITIES,
  TASK_STATUSES,
  toJsonSafe,
} from "./store.mjs";

const SERVER_INFO = {
  name: "codexhost-group-task-board",
  version: "1.1.1",
};
const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-03-26", "2024-11-05", "2025-06-18"]);
const MAX_BODY_BYTES = 1024 * 1024;

const ROOM_LOCATOR_PROPERTIES = {
  roomId: {
    type: "string",
    description: "Group room UUID (or custom scopeId). Room titles passed here are also matched automatically.",
  },
  roomTitle: {
    type: "string",
    description: 'Group room title from <codexhost_group room="..."> if roomId is not known.',
  },
  room: {
    type: "string",
    description: "Alias for roomTitle.",
  },
  threadId: {
    type: "string",
    description: "Optional native Thread ID (or codex://threads/<id>) used to auto-discover the owning group room and caller identity.",
  },
  cwd: {
    type: "string",
    description: "Optional workspace directory path used to auto-match a room's defaultCwd when roomId is omitted.",
  },
  you: {
    type: "string",
    description: 'Optional caller display name from <codexhost_group you="..."> to disambiguate room and record actor.',
  },
};

const ARTIFACT_ITEMS_SCHEMA = {
  oneOf: [
    { type: "string" },
    {
      type: "object",
      properties: {
        path: { type: "string" },
        label: { type: "string" },
      },
      required: ["path"],
    },
  ],
};

export const MCP_TOOL_DEFINITIONS = [
  {
    name: "group_rooms_list",
    description:
      "List local CodexHost Group Chat rooms with mode (leader vs peer), leader info, relayPaused state, member roster (displayName, role, note, status, live runtimeState), and live task board counts. Output omits leading '@' to prevent accidental mentions.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "group_room_context",
    description:
      "Get a single-call collaboration snapshot for a CodexHost Group Chat room: Leader Mode rules tailored to the caller, member roster with live working/waiting/muted states, relay status, compact @-free task board brief, optional shared room memory, and optional recent public messages.",
    inputSchema: {
      type: "object",
      properties: {
        ...ROOM_LOCATOR_PROPERTIES,
        actor: {
          type: "string",
          description: "Optional caller displayName/handle to tailor Leader Mode guidance.",
        },
        includeMemory: {
          type: "boolean",
          description: "Include shared room memory (<roomId>.memory.md) excerpt (default false).",
        },
        recentMessagesLimit: {
          type: "integer",
          minimum: 0,
          maximum: 20,
          description: "Optional number of recent public group messages to include (default 0, max 20).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "group_task_list",
    description:
      "List tasks on a group chat room's shared task board and return a compact @-free Markdown brief plus structured tasks. Identify the room via roomId, roomTitle (from <codexhost_group room='...'>), threadId, or cwd.",
    inputSchema: {
      type: "object",
      properties: {
        ...ROOM_LOCATOR_PROPERTIES,
        status: {
          type: "string",
          enum: TASK_STATUSES,
          description: "Optional filter by task status.",
        },
        priority: {
          type: "string",
          enum: TASK_PRIORITIES,
          description: "Optional filter by task priority (high, normal, low).",
        },
        assignee: {
          type: "string",
          description: "Optional filter by assignee displayName, handle, or memberId.",
        },
        needsHuman: {
          type: "boolean",
          description: "If true, only return open tasks flagged as needing human decision/help.",
        },
        includeDone: {
          type: "boolean",
          description: "Include done/cancelled tasks (default true).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "group_task_get",
    description:
      "Get full details of a single task on a room's task board, including priority, blockedBy dependencies & readiness, long Markdown detail, progress note, handoff lineage, originating group message excerpt (if sourceMessageSeq is set), and attached artifacts.",
    inputSchema: {
      type: "object",
      properties: {
        ...ROOM_LOCATOR_PROPERTIES,
        task: {
          type: "string",
          description: "Task selector: task UUID, '#1', or '1' (shortId).",
        },
      },
      required: ["task"],
      additionalProperties: false,
    },
  },
  {
    name: "group_task_create",
    description:
      "Create a new task on a group chat room's shared task board. Use this when claiming work, breaking down deliverables (especially in Leader Mode), setting ordered blockedBy dependencies, or handing off a subtask.",
    inputSchema: {
      type: "object",
      properties: {
        ...ROOM_LOCATOR_PROPERTIES,
        title: { type: "string", description: "Short imperative task title (<= 200 chars)." },
        status: { type: "string", enum: TASK_STATUSES, description: "Initial status (default todo)." },
        priority: {
          type: "string",
          enum: TASK_PRIORITIES,
          description: "Task priority: high, normal (default), or low.",
        },
        blockedBy: {
          type: "array",
          description:
            "Optional list of prerequisite task shortIds (e.g. [1, '#2']) or text prerequisites for ordered steps.",
          items: { oneOf: [{ type: "integer", minimum: 1 }, { type: "string" }] },
        },
        assignee: {
          type: "string",
          description: "Optional assignee displayName, handle, memberId, or 'leader' to assign the room leader.",
        },
        actor: {
          type: "string",
          description: "Optional caller identity (plain displayName, e.g. 'Architect' or 'human').",
        },
        needsHuman: {
          type: "boolean",
          description: "Set true when human input, approval, or decision is needed.",
        },
        progressNote: {
          type: "string",
          description: "Optional brief current progress or blocker note (<= 500 chars).",
        },
        detail: {
          type: "string",
          description: "Optional detailed Markdown summary / acceptance criteria (<= 8000 chars).",
        },
        artifacts: {
          type: "array",
          description:
            "Optional file/image/video/audio paths (either string 'Label|path' / 'path' or { path, label? }).",
          items: ARTIFACT_ITEMS_SCHEMA,
        },
        sourceMessageSeq: {
          type: "integer",
          minimum: 1,
          description: "Optional originating group chat message #seq.",
        },
      },
      required: ["title"],
      additionalProperties: false,
    },
  },
  {
    name: "group_task_update",
    description:
      "Update an existing task on a room's shared task board: change status, priority, blockedBy dependencies, reassign owner, flag/clear needsHuman, update progressNote/detail, or atomically add/remove artifacts. Completing a task automatically reports newly unblocked downstream tasks and Leader Mode handoff hints.",
    inputSchema: {
      type: "object",
      properties: {
        ...ROOM_LOCATOR_PROPERTIES,
        task: { type: "string", description: "Task UUID, '#1', or '1'." },
        title: { type: "string" },
        status: { type: "string", enum: TASK_STATUSES },
        priority: { type: "string", enum: TASK_PRIORITIES },
        blockedBy: {
          type: ["array", "null"],
          description: "Replace prerequisite task shortIds or text prerequisites, or pass null/[] to clear.",
          items: { oneOf: [{ type: "integer", minimum: 1 }, { type: "string" }] },
        },
        assignee: {
          type: ["string", "null"],
          description: "New assignee displayName/handle/memberId/'leader', or null/'none' to unassign.",
        },
        actor: { type: "string", description: "Caller identity recorded as updater/assigner." },
        needsHuman: { type: "boolean" },
        progressNote: {
          type: ["string", "null"],
          description: "Progress or blocker note; pass null or empty string to clear.",
        },
        detail: {
          type: ["string", "null"],
          description: "Markdown detail summary; pass null or empty string to clear.",
        },
        addArtifacts: {
          type: "array",
          description: "Atomically append artifacts without overwriting existing ones.",
          items: ARTIFACT_ITEMS_SCHEMA,
        },
        removeArtifactPaths: {
          type: "array",
          description: "Atomically remove artifacts matching exact path strings.",
          items: { type: "string" },
        },
        artifacts: {
          type: "array",
          description: "Replace the entire artifacts list (omit if using addArtifacts/removeArtifactPaths).",
          items: ARTIFACT_ITEMS_SCHEMA,
        },
        sourceMessageSeq: { type: ["integer", "null"] },
      },
      required: ["task"],
      additionalProperties: false,
    },
  },
  {
    name: "group_task_delete",
    description: "Delete a task from a room's shared task board by task UUID or #shortId.",
    inputSchema: {
      type: "object",
      properties: {
        ...ROOM_LOCATOR_PROPERTIES,
        task: { type: "string", description: "Task UUID, '#1', or '1'." },
      },
      required: ["task"],
      additionalProperties: false,
    },
  },
  {
    name: "group_board_brief",
    description:
      "Generate a compact, @-free Markdown brief of a room's task board (open, blocked/needs_human, in_progress, todo, and latest completed tasks) safe to quote in group chat without accidentally waking teammates.",
    inputSchema: {
      type: "object",
      properties: {
        ...ROOM_LOCATOR_PROPERTIES,
        format: {
          type: "string",
          enum: ["markdown", "compact"],
          description: "Brief verbosity: 'markdown' (default) or ultra-terse 'compact'.",
        },
      },
      additionalProperties: false,
    },
  },
];

function isLoopbackHostHeader(hostHeader) {
  if (!hostHeader || typeof hostHeader !== "string") return false;
  const trimmed = hostHeader.trim().toLowerCase();
  return (
    /^127\.0\.0\.1(?::\d+)?$/u.test(trimmed) ||
    /^localhost(?::\d+)?$/u.test(trimmed) ||
    /^\[::1\](?::\d+)?$/u.test(trimmed)
  );
}

function isAllowedOriginHeader(originHeader) {
  if (!originHeader) return true;
  try {
    const parsed = new URL(originHeader);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return (
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "::1" ||
      parsed.hostname === "[::1]"
    );
  } catch {
    return false;
  }
}

function checkBearerToken(authHeader, expectedToken) {
  if (!expectedToken) return true;
  if (typeof authHeader !== "string") return false;
  const match = /^Bearer\s+(.+)$/iu.exec(authHeader.trim());
  if (!match) return false;
  const provided = Buffer.from(match[1], "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("Request body exceeds 1 MiB"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function writeJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(toJsonSafe(payload));
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

function buildLeaderGuidance(room, callerMember) {
  if (!room) return null;
  const leader = getRoomLeader(room);
  if (!leader) {
    return "Peer-to-peer mode: any active teammate can coordinate directly. Use plain names without '@' when reporting status; write '@Name' only when you need that teammate to act next.";
  }
  const leaderName = formatMemberLabel(leader);
  if (callerMember && callerMember.memberId === leader.memberId) {
    return `Leader mode: you (${leaderName}) are the room leader. Break down tasks on the board, use blockedBy for ordered steps, and only @mention the teammate who should act now.`;
  }
  if (leader.status === "muted") {
    return `Leader mode: ${leaderName} is the room leader (currently muted). Update the task board and post a concise status without @mentioning other teammates.`;
  }
  return `Leader mode: ${leaderName} is the room leader. Update your task status on the board and only @mention ${leaderName} when handoff/review is needed—do not @mention other non-leader teammates (use [[NO_REPLY]] if no reply is needed).`;
}

export class McpTaskServer {
  #store;
  #hostDataDir;
  #bridge;
  #server = null;
  #port = 0;
  #token = "";
  #startedAt = null;
  #error = null;
  #sseClients = new Map();
  #httpSessions = new Set();
  #lifecycleQueue = Promise.resolve();

  constructor({ store, hostDataDir, bridge = null }) {
    this.#store = store;
    this.#hostDataDir = hostDataDir;
    this.#bridge = bridge;
  }

  getStatus() {
    const running = this.#server !== null && this.#server.listening;
    return toJsonSafe({
      running,
      host: "127.0.0.1",
      port: running ? this.#port : null,
      url: running ? `http://127.0.0.1:${this.#port}/mcp` : null,
      sseUrl: running ? `http://127.0.0.1:${this.#port}/sse` : null,
      healthUrl: running ? `http://127.0.0.1:${this.#port}/health` : null,
      hasToken: Boolean(this.#token),
      startedAt: running ? this.#startedAt : null,
      error: this.#error,
      activeSseSessions: this.#sseClients.size,
    });
  }

  #runLifecycle(fn) {
    const run = this.#lifecycleQueue.then(fn, fn);
    this.#lifecycleQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  start({ port, token = "" }) {
    return this.#runLifecycle(() => this.#startInternal({ port, token }));
  }

  async #startInternal({ port, token = "" }) {
    const normalizedToken = typeof token === "string" ? token.trim() : "";
    if (
      this.#server &&
      this.#server.listening &&
      port !== 0 &&
      this.#port === port &&
      this.#token === normalizedToken
    ) {
      return this.getStatus();
    }
    await this.#stopInternal();
    this.#token = normalizedToken;
    this.#error = null;

    const server = createServer((req, res) => {
      void this.#handleHttp(req, res).catch((error) => {
        try {
          if (!res.headersSent) {
            writeJson(res, 500, {
              error: error instanceof Error ? error.message : "Internal MCP server error",
            });
          } else if (!res.writableEnded) {
            res.end();
          }
        } catch {
          // Ignore write errors on already-closed sockets.
        }
      });
    });

    try {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
      server.on("error", (err) => {
        this.#error = err instanceof Error ? err.message : String(err);
      });
      const address = server.address();
      this.#port = typeof address === "object" && address ? address.port : port;
      this.#server = server;
      this.#startedAt = new Date().toISOString();
      return this.getStatus();
    } catch (error) {
      this.#error = error instanceof Error ? error.message : String(error);
      try {
        server.close();
      } catch {
        // ignore
      }
      this.#server = null;
      this.#port = 0;
      this.#startedAt = null;
      return this.getStatus();
    }
  }

  stop() {
    return this.#runLifecycle(() => this.#stopInternal());
  }

  async #stopInternal() {
    for (const client of this.#sseClients.values()) {
      clearInterval(client.heartbeat);
      try {
        client.res.end();
      } catch {
        // ignore
      }
    }
    this.#sseClients.clear();
    this.#httpSessions.clear();
    const server = this.#server;
    this.#server = null;
    this.#port = 0;
    this.#startedAt = null;
    if (!server) return;
    await new Promise((resolve) => {
      try {
        server.closeAllConnections?.();
      } catch {
        // ignore
      }
      server.close(() => resolve());
    });
  }

  async #enrichRoom(room, runtimeMap = null) {
    if (!room) return null;
    if (!this.#bridge) return room;
    return this.#bridge.enrichRoom(room, runtimeMap);
  }

  async #resolveRoomAndScope(args) {
    const resolved = await resolveGroupRoomRef(this.#hostDataDir, {
      roomId: args?.roomId,
      roomTitle: args?.roomTitle,
      room: args?.room,
      threadId: args?.threadId,
      actor: args?.actor,
      you: args?.you,
      cwd: args?.cwd,
    });
    const enrichedRoom = resolved.room ? await this.#enrichRoom(resolved.room) : null;
    const callerMember =
      enrichedRoom && resolved.callerMember
        ? enrichedRoom.members.find((m) => m.memberId === resolved.callerMember.memberId) ??
          resolved.callerMember
        : resolved.callerMember;
    return {
      scopeId: resolved.scopeId,
      room: enrichedRoom,
      callerMember,
      matchedBy: resolved.matchedBy,
    };
  }

  async #executeTool(name, rawArgs) {
    const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};

    if (name === "group_rooms_list") {
      const rooms = await listGroupRooms(this.#hostDataDir);
      const runtimeMap = this.#bridge ? await this.#bridge.getThreadRuntimeMap() : null;
      const summaries = await Promise.all(
        rooms.map(async (rawRoom) => {
          const room = await this.#enrichRoom(rawRoom, runtimeMap);
          const board = await this.#store.getBoard(room.roomId);
          const counts = summarizeBoardCounts(board.tasks);
          const leader = getRoomLeader(room);
          return {
            roomId: room.roomId,
            title: room.title,
            defaultCwd: room.defaultCwd,
            mode: room.mode,
            leader: leader
              ? {
                  memberId: leader.memberId,
                  displayName: leader.displayName,
                  handle: leader.handle,
                  muted: leader.status === "muted",
                }
              : null,
            relayPaused: room.relayPaused,
            unmentionedPolicy: room.unmentionedPolicy,
            lastSeq: room.lastSeq,
            memoryVersion: room.memoryVersion,
            boardVersion: board.boardVersion,
            counts,
            liveActivity: room.liveActivity ?? { runningCount: 0, waitingCount: 0 },
            members: room.members
              .filter((m) => m.status !== "removed")
              .map((m) => ({
                memberId: m.memberId,
                displayName: m.displayName,
                handle: m.handle,
                status: m.status,
                isLeader: m.isLeader,
                roleName: m.roleName,
                note: m.note,
                harnessId: m.harnessId,
                runtimeState: m.runtimeState ?? "idle",
                pendingKind: m.pendingKind ?? null,
              })),
          };
        }),
      );
      const lines =
        summaries.length === 0
          ? ["No local CodexHost Group Chat rooms found."]
          : summaries.map((item) => {
              const memberNames = item.members
                .map((m) => {
                  const flags = [];
                  if (m.isLeader) flags.push("leader");
                  if (m.status === "muted") flags.push("muted");
                  if (m.runtimeState === "running") flags.push("working");
                  else if (m.runtimeState === "waiting") flags.push("waiting");
                  return flags.length > 0 ? `${m.displayName} [${flags.join("/")}]` : m.displayName;
                })
                .join(", ");
              const badges = [];
              if (item.leader) badges.push(`leader:${item.leader.displayName}`);
              if (item.relayPaused) badges.push("RELAY_PAUSED");
              if (item.counts.needsHuman > 0) badges.push(`NEEDS_HUMAN:${item.counts.needsHuman}`);
              return `- **${item.title}** (\`${item.roomId}\`) · open:${item.counts.open}${badges.length > 0 ? ` · ${badges.join(" · ")}` : ""} · members: ${memberNames || "none"}`;
            });
      return {
        text: lines.join("\n"),
        structured: { rooms: summaries },
      };
    }

    const { scopeId, room, callerMember, matchedBy } = await this.#resolveRoomAndScope(args);

    if (name === "group_room_context") {
      const board = await this.#store.getBoard(scopeId);
      const counts = summarizeBoardCounts(board.tasks);
      const brief = formatBoardMarkdownBrief(board, room);
      const guidance = buildLeaderGuidance(room, callerMember);
      const memoryInfo =
        room && args.includeMemory === true
          ? await readGroupMemoryInfo(this.#hostDataDir, room.roomId, room)
          : null;
      const recentLimit =
        Number.isInteger(args.recentMessagesLimit) && args.recentMessagesLimit > 0
          ? Math.min(args.recentMessagesLimit, 20)
          : 0;
      const recentMessages =
        room && recentLimit > 0
          ? (await readGroupMessages(this.#hostDataDir, room.roomId, { limit: recentLimit })).messages
          : [];

      const activeMembers = (room?.members ?? []).filter((m) => m.status !== "removed");
      const lines = [
        `## Group Room Context: ${room ? room.title : scopeId}`,
        `- **Scope / Room ID**: \`${scopeId}\` (matched by ${matchedBy})`,
      ];
      if (room) {
        const leader = getRoomLeader(room);
        lines.push(
          `- **Mode**: ${leader ? `Leader Mode (Leader: ${leader.displayName}${leader.status === "muted" ? ", muted" : ""})` : "Peer-to-Peer"} · relayPaused=${room.relayPaused} · lastSeq=${room.lastSeq} · memoryVersion=${room.memoryVersion}`,
        );
        if (guidance) lines.push(`- **Collaboration rule**: ${guidance}`);
        if (activeMembers.length > 0) {
          lines.push(
            "- **Roster (plain names without '@')**:",
            ...activeMembers.map((m) => {
              const flags = [];
              if (m.isLeader) flags.push("leader");
              if (m.status === "muted") flags.push("muted");
              if (m.runtimeState === "running") flags.push("working");
              else if (m.runtimeState === "waiting") flags.push(`waiting:${m.pendingKind || "human"}`);
              const roleStr = m.roleName ? ` (${m.roleName})` : "";
              const noteStr = m.note ? ` — ${m.note}` : "";
              return `  - ${m.displayName}${roleStr}${flags.length > 0 ? ` [${flags.join(", ")}]` : ""}${noteStr}`;
            }),
          );
        }
      }
      lines.push("", brief);
      if (memoryInfo && memoryInfo.exists) {
        const excerpt =
          memoryInfo.content.length > 2000
            ? `${memoryInfo.content.slice(0, 2000)}\n…[truncated]`
            : memoryInfo.content;
        lines.push("", `### Shared Room Memory (v${memoryInfo.version})`, excerpt);
      }
      if (recentMessages.length > 0) {
        lines.push(
          "",
          `### Recent Group Messages (latest ${recentMessages.length})`,
          ...recentMessages.map(
            (msg) => `- [#${msg.seq}] ${msg.senderName} (${msg.senderType}): ${msg.excerpt}`,
          ),
        );
      }
      return {
        text: lines.join("\n"),
        structured: {
          scopeId,
          matchedBy,
          room,
          callerMember,
          guidance,
          boardVersion: board.boardVersion,
          counts,
          brief,
          memory: memoryInfo,
          recentMessages,
        },
      };
    }

    if (name === "group_task_list") {
      const board = await this.#store.getBoard(scopeId);
      let tasks = [...board.tasks];
      if (args.includeDone === false) {
        tasks = tasks.filter((t) => t.status !== "done" && t.status !== "cancelled");
      }
      if (typeof args.status === "string" && args.status) {
        tasks = tasks.filter((t) => t.status === args.status);
      }
      if (typeof args.priority === "string" && args.priority) {
        tasks = tasks.filter((t) => t.priority === args.priority);
      }
      if (args.needsHuman === true) {
        tasks = tasks.filter(
          (t) => t.needsHuman && t.status !== "done" && t.status !== "cancelled",
        );
      }
      if (typeof args.assignee === "string" && args.assignee.trim()) {
        const ref = args.assignee.trim();
        const member = resolveMemberRef(room, ref);
        const normalized = stripLeadingAt(ref).toLowerCase();
        tasks = tasks.filter((t) => {
          if (member && t.assigneeMemberId && t.assigneeMemberId === member.memberId) return true;
          const resolved = resolveTaskAssigneeDisplay(t, room);
          const name = (resolved.name ?? "").toLowerCase();
          return (
            name === normalized ||
            (member !== null &&
              (name === member.displayName.toLowerCase() || name === member.handle.toLowerCase()))
          );
        });
      }
      const filteredBoard = { ...board, tasks };
      const leader = room ? getRoomLeader(room) : null;
      return {
        text: formatBoardMarkdownBrief(filteredBoard, room, { allTasks: board.tasks }),
        structured: {
          scopeId,
          matchedBy,
          roomTitle: room?.title ?? null,
          mode: room?.mode ?? "session",
          leaderDisplayName: leader ? leader.displayName : null,
          relayPaused: room?.relayPaused ?? false,
          boardVersion: board.boardVersion,
          counts: summarizeBoardCounts(board.tasks),
          tasks,
        },
      };
    }

    if (name === "group_task_get") {
      const found = await this.#store.getTask(scopeId, args.task);
      if (!found) throw new Error(`Task not found: ${String(args.task)}`);
      const t = found.task;
      const byShortId = new Map(found.board.tasks.map((item) => [item.shortId, item]));
      const depState = computeTaskDependencyState(t, byShortId);
      const { name: assigneeName, member: assigneeMember } = resolveTaskAssigneeDisplay(t, room);
      const assignerName = t.assignedBy ? resolveActorDisplay(t.assignedBy, room) : null;
      const creatorName = resolveActorDisplay(t.createdBy, room);

      let sourceMessage = null;
      if (room && t.sourceMessageSeq) {
        const read = await readGroupMessages(this.#hostDataDir, room.roomId, {
          seqs: [t.sourceMessageSeq],
          maxExcerptLength: 500,
        });
        sourceMessage = read.messages[0] ?? null;
      }

      const lines = [
        `### #${t.shortId} [${t.status}]${t.priority === "high" ? " [HIGH]" : ""} ${t.title}${t.needsHuman ? " · NEEDS_HUMAN" : ""}`,
        `- **ID**: \`${t.id}\``,
        `- **Priority**: ${t.priority}`,
        `- **Assignee**: ${assigneeName ?? "unassigned"}${assignerName ? ` (assigned by ${assignerName})` : ""}${assigneeMember?.runtimeState && assigneeMember.runtimeState !== "idle" ? ` [${assigneeMember.runtimeState}]` : ""}${assigneeMember?.status === "muted" ? " [muted]" : ""}`,
        `- **Created by**: ${creatorName} at ${t.createdAt} (last updated by ${resolveActorDisplay(t.updatedBy, room)})`,
      ];
      if (depState.hasDeps) {
        const depSummary = t.blockedBy
          .map((dep) => {
            if (typeof dep === "number") {
              const foundDep = byShortId.get(dep);
              return foundDep ? `#${dep} [${foundDep.status}] ${foundDep.title}` : `#${dep} [missing]`;
            }
            return dep;
          })
          .join("; ");
        lines.push(`- **Dependencies (blockedBy)**: ${depSummary} (${depState.ready ? "all ready" : "waiting"})`);
      }
      if (t.progressNote) lines.push(`- **Progress**: ${t.progressNote}`);
      if (t.sourceMessageSeq) {
        lines.push(
          sourceMessage
            ? `- **Source message #${t.sourceMessageSeq}** (${sourceMessage.senderName}): ${sourceMessage.excerpt}`
            : `- **Source message**: #${t.sourceMessageSeq}`,
        );
      }
      if (t.artifacts.length > 0) {
        lines.push(
          "- **Artifacts**:",
          ...t.artifacts.map(
            (a) => `  - [${a.kind}] ${a.label ? `${a.label}: ` : ""}\`${a.path}\``,
          ),
        );
      }
      if (t.detail) lines.push("", "#### Detail", t.detail);
      return {
        text: lines.join("\n"),
        structured: {
          scopeId,
          boardVersion: found.boardVersion,
          task: t,
          dependencies: depState,
          sourceMessage,
        },
      };
    }

    if (name === "group_task_create") {
      const resolvedMember =
        typeof args.assignee === "string" ? resolveMemberRef(room, args.assignee) : null;
      const normalizedAssignee = resolvedMember
        ? formatMemberLabel(resolvedMember)
        : typeof args.assignee === "string" && stripLeadingAt(args.assignee)
          ? stripLeadingAt(args.assignee)
          : null;
      const actor =
        typeof args.actor === "string" && stripLeadingAt(args.actor)
          ? resolveActorDisplay(args.actor, room)
          : callerMember
            ? formatMemberLabel(callerMember)
            : "agent";
      const { board, task } = await this.#store.createTask(scopeId, {
        title: args.title,
        status: args.status,
        priority: args.priority,
        blockedBy: args.blockedBy,
        assignee: normalizedAssignee,
        assigneeMemberId: resolvedMember?.memberId ?? null,
        actor,
        needsHuman: args.needsHuman === true,
        progressNote: args.progressNote,
        detail: args.detail,
        artifacts: args.artifacts,
        sourceMessageSeq: args.sourceMessageSeq,
      });

      const hints = [];
      if (resolvedMember?.status === "muted") {
        hints.push(`Note: ${resolvedMember.displayName} is currently muted and will not auto-wake on mention.`);
      } else if (resolvedMember?.runtimeState === "running" || resolvedMember?.runtimeState === "waiting") {
        hints.push(`Note: ${resolvedMember.displayName} is currently ${resolvedMember.runtimeState}; avoid unnecessary @mentions while busy.`);
      }
      const line = `Created task #${task.shortId} [${task.status}]${task.priority === "high" ? " [HIGH]" : ""} "${task.title}"${task.assignee ? ` -> ${task.assignee}` : ""} (board v${board.boardVersion}).`;
      return {
        text: hints.length > 0 ? `${line}\n${hints.join("\n")}` : line,
        structured: { scopeId, boardVersion: board.boardVersion, task },
      };
    }

    if (name === "group_task_update") {
      const patch = { ...args };
      if (args.assignee !== undefined && args.assignee !== null) {
        const trimmed = stripLeadingAt(String(args.assignee));
        if (trimmed === "" || trimmed.toLowerCase() === "none") {
          patch.assignee = null;
          patch.assigneeMemberId = null;
        } else {
          const resolvedMember = resolveMemberRef(room, String(args.assignee));
          patch.assignee = resolvedMember ? formatMemberLabel(resolvedMember) : trimmed;
          patch.assigneeMemberId = resolvedMember?.memberId ?? null;
        }
      }
      if (typeof patch.actor === "string" && stripLeadingAt(patch.actor)) {
        patch.actor = resolveActorDisplay(patch.actor, room);
      } else if (callerMember) {
        patch.actor = formatMemberLabel(callerMember);
      } else {
        patch.actor = "agent";
      }
      const { board, task, changed, newlyUnblocked } = await this.#store.updateTask(
        scopeId,
        args.task,
        patch,
      );

      const notes = [];
      if (newlyUnblocked.length > 0) {
        const unlockedStr = newlyUnblocked
          .map((u) => {
            const { name } = resolveTaskAssigneeDisplay(u, room);
            return `#${u.shortId} "${u.title}"${name ? ` (${name})` : ""}`;
          })
          .join(", ");
        notes.push(`Newly unblocked downstream tasks ready to start: ${unlockedStr}.`);
      }
      if (changed && room && (task.status === "done" || task.status === "blocked")) {
        const leader = getRoomLeader(room);
        if (leader && (!callerMember || callerMember.memberId !== leader.memberId)) {
          notes.push(
            leader.status === "muted"
              ? `Leader Mode: ${leader.displayName} is muted; leave a concise update without @mentioning teammates.`
              : `Leader Mode: report concisely to leader ${leader.displayName} (or emit [[NO_REPLY]] if already covered).`,
          );
        }
      }

      const headline = changed
        ? `Updated task #${task.shortId} [${task.status}] "${task.title}"${task.needsHuman ? " (NEEDS_HUMAN)" : ""} (board v${board.boardVersion}).`
        : `No changes applied to task #${task.shortId} (board v${board.boardVersion}).`;
      return {
        text: notes.length > 0 ? `${headline}\n${notes.join("\n")}` : headline,
        structured: {
          scopeId,
          boardVersion: board.boardVersion,
          changed,
          task,
          newlyUnblocked,
        },
      };
    }

    if (name === "group_task_delete") {
      const { board, deleted } = await this.#store.deleteTask(scopeId, args.task);
      return {
        text: `Deleted task #${deleted.shortId} "${deleted.title}" (board v${board.boardVersion}).`,
        structured: { scopeId, boardVersion: board.boardVersion, deleted },
      };
    }

    if (name === "group_board_brief") {
      const board = await this.#store.getBoard(scopeId);
      const brief = formatBoardMarkdownBrief(board, room, { compact: args.format === "compact" });
      return {
        text: brief,
        structured: {
          scopeId,
          roomTitle: room?.title ?? null,
          mode: room?.mode ?? "session",
          relayPaused: room?.relayPaused ?? false,
          boardVersion: board.boardVersion,
          counts: summarizeBoardCounts(board.tasks),
          brief,
        },
      };
    }

    throw new Error(`Unknown tool: ${name}`);
  }

  async #handleRpcMessage(msg) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      return {
        jsonrpc: "2.0",
        id: msg && typeof msg === "object" && "id" in msg ? msg.id : null,
        error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
      };
    }
    const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
    const id = hasId ? msg.id : null;

    if (!hasId) {
      return null;
    }

    try {
      switch (msg.method) {
        case "initialize": {
          const requested =
            typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "";
          const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested)
            ? requested
            : "2025-03-26";
          return {
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion,
              capabilities: {
                tools: { listChanged: false },
                resources: { subscribe: false, listChanged: false },
              },
              serverInfo: SERVER_INFO,
              instructions:
                "Shared Task Board MCP for CodexHost Multi-Harness Group Chats. " +
                "Identify your room via roomId, roomTitle (from <codexhost_group room='...'>), threadId, or cwd. " +
                "Call group_room_context or group_task_list before claiming work to see Leader Mode rules, live busy/waiting teammates, and open tasks. " +
                "Record ownership, priority, blockedBy ordered dependencies, needsHuman blockers, and deliverable paths via group_task_create / group_task_update instead of posting long logs in chat. " +
                "Never add '@' before teammate names in status summaries or board quotes (only write '@Name' when actively handing off the next step); in Leader Mode, non-leader members only @mention the leader; output [[NO_REPLY]] when a board update needs no group chat message.",
            },
          };
        }
        case "ping":
          return { jsonrpc: "2.0", id, result: {} };
        case "tools/list":
          return {
            jsonrpc: "2.0",
            id,
            result: { tools: MCP_TOOL_DEFINITIONS },
          };
        case "tools/call": {
          const toolName = typeof msg.params?.name === "string" ? msg.params.name : "";
          if (!toolName) {
            return {
              jsonrpc: "2.0",
              id,
              error: { code: -32602, message: "Missing tool name" },
            };
          }
          try {
            const output = await this.#executeTool(toolName, msg.params?.arguments);
            return {
              jsonrpc: "2.0",
              id,
              result: {
                content: [{ type: "text", text: output.text }],
                structuredContent: toJsonSafe(output.structured),
                isError: false,
              },
            };
          } catch (error) {
            return {
              jsonrpc: "2.0",
              id,
              result: {
                content: [
                  {
                    type: "text",
                    text: error instanceof Error ? error.message : String(error),
                  },
                ],
                isError: true,
              },
            };
          }
        }
        case "resources/list": {
          const rooms = await listGroupRooms(this.#hostDataDir);
          const resources = [
            {
              uri: "group-task-board://rooms",
              name: "All Group Chat Rooms",
              description: "JSON index of local CodexHost group rooms, leaders, live status, and task counts.",
              mimeType: "application/json",
            },
            ...rooms.flatMap((room) => [
              {
                uri: `group-task-board://room/${room.roomId}/brief`,
                name: `${room.title} — Task Board Brief`,
                description: `Compact @-free Markdown task board brief for group room "${room.title}".`,
                mimeType: "text/markdown",
              },
              {
                uri: `group-task-board://room/${room.roomId}/context`,
                name: `${room.title} — Live Group Context`,
                description: `Leader mode, roster status, and task board snapshot for "${room.title}".`,
                mimeType: "text/markdown",
              },
            ]),
          ];
          return { jsonrpc: "2.0", id, result: { resources } };
        }
        case "resources/read": {
          const uri = typeof msg.params?.uri === "string" ? msg.params.uri : "";
          if (uri === "group-task-board://rooms") {
            const out = await this.#executeTool("group_rooms_list", {});
            return {
              jsonrpc: "2.0",
              id,
              result: {
                contents: [
                  {
                    uri,
                    mimeType: "application/json",
                    text: JSON.stringify(toJsonSafe(out.structured), null, 2),
                  },
                ],
              },
            };
          }
          const briefMatch = /^group-task-board:\/\/room\/([^/]+)\/brief$/u.exec(uri);
          if (briefMatch) {
            const roomId = decodeURIComponent(briefMatch[1]);
            const out = await this.#executeTool("group_board_brief", { roomId });
            return {
              jsonrpc: "2.0",
              id,
              result: {
                contents: [{ uri, mimeType: "text/markdown", text: out.text }],
              },
            };
          }
          const contextMatch = /^group-task-board:\/\/room\/([^/]+)\/context$/u.exec(uri);
          if (contextMatch) {
            const roomId = decodeURIComponent(contextMatch[1]);
            const out = await this.#executeTool("group_room_context", { roomId, includeMemory: true });
            return {
              jsonrpc: "2.0",
              id,
              result: {
                contents: [{ uri, mimeType: "text/markdown", text: out.text }],
              },
            };
          }
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32002, message: `Resource not found: ${uri}` },
          };
        }
        default:
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: `Method not found: ${msg.method}` },
          };
      }
    } catch (error) {
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  async #handleHttp(req, res) {
    if (!isLoopbackHostHeader(req.headers.host)) {
      writeJson(res, 403, { error: "Forbidden host header" });
      return;
    }
    if (!isAllowedOriginHeader(req.headers.origin)) {
      writeJson(res, 403, { error: "Forbidden origin" });
      return;
    }

    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);

    if (req.method === "GET" && url.pathname === "/health") {
      const rooms = await listGroupRooms(this.#hostDataDir);
      const boards = await this.#store.listAllBoards();
      let openTasksCount = 0;
      let needsHumanCount = 0;
      for (const board of boards) {
        const c = summarizeBoardCounts(board.tasks);
        openTasksCount += c.open;
        needsHumanCount += c.needsHuman;
      }
      writeJson(res, 200, {
        ok: true,
        server: SERVER_INFO.name,
        version: SERVER_INFO.version,
        port: this.#port,
        roomsCount: rooms.length,
        openTasksCount,
        needsHumanCount,
      });
      return;
    }

    if (!checkBearerToken(req.headers.authorization, this.#token)) {
      writeJson(res, 401, { error: "Unauthorized" });
      return;
    }

    // Streamable HTTP MCP endpoint
    if (url.pathname === "/mcp") {
      if (req.method === "DELETE") {
        const sid = req.headers["mcp-session-id"];
        if (typeof sid === "string") this.#httpSessions.delete(sid);
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === "GET") {
        const sid =
          typeof req.headers["mcp-session-id"] === "string" && req.headers["mcp-session-id"]
            ? req.headers["mcp-session-id"]
            : randomUUID();
        this.#httpSessions.add(sid);
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "mcp-session-id": sid,
        });
        res.write(": connected\n\n");
        const heartbeat = setInterval(() => {
          if (res.writableEnded || res.destroyed) {
            clearInterval(heartbeat);
            return;
          }
          try {
            res.write(": ping\n\n");
          } catch {
            clearInterval(heartbeat);
          }
        }, 25_000);
        req.on("close", () => {
          clearInterval(heartbeat);
        });
        return;
      }
      if (req.method !== "POST") {
        writeJson(res, 405, { error: "Method not allowed" });
        return;
      }
      let rawBody;
      try {
        rawBody = await readRequestBody(req);
      } catch (error) {
        writeJson(res, error?.statusCode ?? 400, {
          error: error instanceof Error ? error.message : "Bad request",
        });
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        writeJson(res, 400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        });
        return;
      }

      const incomingSession =
        typeof req.headers["mcp-session-id"] === "string" && req.headers["mcp-session-id"].trim()
          ? req.headers["mcp-session-id"].trim()
          : null;
      let sessionId = incomingSession;
      if (
        !sessionId &&
        !Array.isArray(parsed) &&
        parsed &&
        typeof parsed === "object" &&
        parsed.method === "initialize"
      ) {
        sessionId = randomUUID();
        this.#httpSessions.add(sessionId);
      }
      const extraHeaders = sessionId ? { "mcp-session-id": sessionId } : {};

      if (Array.isArray(parsed)) {
        const replies = (await Promise.all(parsed.map((item) => this.#handleRpcMessage(item)))).filter(
          (item) => item !== null,
        );
        if (replies.length === 0) {
          res.writeHead(202, extraHeaders);
          res.end();
          return;
        }
        writeJson(res, 200, replies, extraHeaders);
        return;
      }

      const reply = await this.#handleRpcMessage(parsed);
      if (reply === null) {
        res.writeHead(202, extraHeaders);
        res.end();
        return;
      }
      writeJson(res, 200, reply, extraHeaders);
      return;
    }

    // Legacy SSE transport: GET /sse + POST /messages?sessionId=<id>
    if (req.method === "GET" && url.pathname === "/sse") {
      const sessionId = randomUUID();
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      });
      res.write(`event: endpoint\ndata: /messages?sessionId=${encodeURIComponent(sessionId)}\n\n`);
      const heartbeat = setInterval(() => {
        if (!res.writableEnded) res.write(": ping\n\n");
      }, 25_000);
      this.#sseClients.set(sessionId, { res, heartbeat });
      req.on("close", () => {
        clearInterval(heartbeat);
        this.#sseClients.delete(sessionId);
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/messages") {
      const sessionId = url.searchParams.get("sessionId") ?? "";
      const client = this.#sseClients.get(sessionId);
      if (!client) {
        writeJson(res, 404, { error: "Unknown SSE sessionId" });
        return;
      }
      let rawBody;
      try {
        rawBody = await readRequestBody(req);
      } catch (error) {
        writeJson(res, error?.statusCode ?? 400, {
          error: error instanceof Error ? error.message : "Bad request",
        });
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        writeJson(res, 400, { error: "Invalid JSON" });
        return;
      }
      const reply = await this.#handleRpcMessage(parsed);
      if (reply !== null && !client.res.writableEnded) {
        client.res.write(`event: message\ndata: ${JSON.stringify(toJsonSafe(reply))}\n\n`);
      }
      res.writeHead(202);
      res.end();
      return;
    }

    writeJson(res, 404, { error: "Not found" });
  }
}
