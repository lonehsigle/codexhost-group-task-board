import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import {
  findGroupRoomByThreadId,
  formatMemberTag,
  getGroupRoom,
  listGroupRooms,
  resolveMemberRef,
} from "./rooms.mjs";
import {
  formatBoardMarkdownBrief,
  summarizeBoardCounts,
  TASK_STATUSES,
  toJsonSafe,
} from "./store.mjs";

const SERVER_INFO = {
  name: "codexhost-group-task-board",
  version: "1.0.0",
};
const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-03-26", "2024-11-05", "2025-06-18"]);
const MAX_BODY_BYTES = 1024 * 1024;

export const MCP_TOOL_DEFINITIONS = [
  {
    name: "group_rooms_list",
    description:
      "List local CodexHost Group Chat rooms with members (@handle, displayName, status) and live task board counts (open, inProgress, blocked, needsHuman, done). Call this first if you do not yet know the roomId.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "group_task_list",
    description:
      "List tasks on a group chat room's shared task board and return a compact Markdown status brief plus structured tasks. Pass roomId (from <codexhost_group> or group_rooms_list), or pass threadId to auto-resolve the owning room.",
    inputSchema: {
      type: "object",
      properties: {
        roomId: { type: "string", description: "Group room UUID or custom scopeId." },
        threadId: {
          type: "string",
          description: "Optional native Thread ID used to auto-discover the group room if roomId is omitted.",
        },
        status: {
          type: "string",
          enum: TASK_STATUSES,
          description: "Optional filter by task status.",
        },
        assignee: {
          type: "string",
          description: "Optional filter by assignee @handle, displayName, or memberId.",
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
      "Get full details of a single task on a room's task board, including long Markdown detail summary, progress note, handoff lineage, and attached file/media artifacts.",
    inputSchema: {
      type: "object",
      properties: {
        roomId: { type: "string", description: "Group room UUID or scopeId." },
        threadId: { type: "string", description: "Optional native Thread ID if roomId is omitted." },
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
      "Create a new task on a group chat room's shared task board. Use this when claiming work, breaking down deliverables, or handing off a subtask to a teammate.",
    inputSchema: {
      type: "object",
      properties: {
        roomId: { type: "string", description: "Group room UUID or scopeId." },
        threadId: { type: "string", description: "Optional native Thread ID if roomId is omitted." },
        title: { type: "string", description: "Short imperative task title (<= 200 chars)." },
        status: { type: "string", enum: TASK_STATUSES, description: "Initial status (default todo)." },
        assignee: {
          type: "string",
          description: "Optional assignee @handle, displayName, or memberId.",
        },
        actor: {
          type: "string",
          description: "Optional caller identity (e.g. '@alice' or 'human') recorded as creator/assigner.",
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
          items: {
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
          },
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
      "Update an existing task on a room's shared task board: change status, reassign owner, flag/clear needsHuman, update progressNote/detail, or atomically add/remove attached artifacts.",
    inputSchema: {
      type: "object",
      properties: {
        roomId: { type: "string", description: "Group room UUID or scopeId." },
        threadId: { type: "string", description: "Optional native Thread ID if roomId is omitted." },
        task: { type: "string", description: "Task UUID, '#1', or '1'." },
        title: { type: "string" },
        status: { type: "string", enum: TASK_STATUSES },
        assignee: {
          type: ["string", "null"],
          description: "New assignee @handle/memberId, or null/'none' to unassign.",
        },
        actor: { type: "string", description: "Caller identity recorded as assigner when reassigning." },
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
          items: {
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
          },
        },
        removeArtifactPaths: {
          type: "array",
          description: "Atomically remove artifacts matching exact path strings.",
          items: { type: "string" },
        },
        artifacts: {
          type: "array",
          description: "Replace the entire artifacts list (omit if using addArtifacts/removeArtifactPaths).",
          items: {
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
          },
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
        roomId: { type: "string", description: "Group room UUID or scopeId." },
        threadId: { type: "string", description: "Optional native Thread ID if roomId is omitted." },
        task: { type: "string", description: "Task UUID, '#1', or '1'." },
      },
      required: ["task"],
      additionalProperties: false,
    },
  },
  {
    name: "group_board_brief",
    description:
      "Generate a compact high-signal Markdown brief of a room's task board (open, blocked/needs_human, in_progress, todo, and latest 5 completed tasks) to minimize human review load.",
    inputSchema: {
      type: "object",
      properties: {
        roomId: { type: "string", description: "Group room UUID or scopeId." },
        threadId: { type: "string", description: "Optional native Thread ID if roomId is omitted." },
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

export class McpTaskServer {
  #store;
  #hostDataDir;
  #server = null;
  #port = 0;
  #token = "";
  #startedAt = null;
  #error = null;
  #sseClients = new Map();
  #httpSessions = new Set();

  constructor({ store, hostDataDir }) {
    this.#store = store;
    this.#hostDataDir = hostDataDir;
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

  async start({ port, token = "" }) {
    await this.stop();
    this.#token = typeof token === "string" ? token.trim() : "";
    this.#error = null;

    const server = createServer((req, res) => {
      void this.#handleHttp(req, res);
    });

    try {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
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

  async stop() {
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

  async #resolveRoomAndScope(args) {
    const rawRoomId = typeof args?.roomId === "string" ? args.roomId.trim() : "";
    const rawThreadId = typeof args?.threadId === "string" ? args.threadId.trim() : "";
    if (rawRoomId) {
      const room = await getGroupRoom(this.#hostDataDir, rawRoomId);
      return { scopeId: rawRoomId, room, callerMember: null };
    }
    if (rawThreadId) {
      const found = await findGroupRoomByThreadId(this.#hostDataDir, rawThreadId);
      if (found) {
        return { scopeId: found.room.roomId, room: found.room, callerMember: found.member };
      }
      return { scopeId: `session:${rawThreadId}`, room: null, callerMember: null };
    }
    throw new Error("Provide roomId (from group_rooms_list or <codexhost_group>) or threadId.");
  }

  async #executeTool(name, rawArgs) {
    const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};

    if (name === "group_rooms_list") {
      const rooms = await listGroupRooms(this.#hostDataDir);
      const summaries = await Promise.all(
        rooms.map(async (room) => {
          const board = await this.#store.getBoard(room.roomId);
          const counts = summarizeBoardCounts(board.tasks);
          return {
            roomId: room.roomId,
            title: room.title,
            defaultCwd: room.defaultCwd,
            boardVersion: board.boardVersion,
            counts,
            members: room.members
              .filter((m) => m.status !== "removed")
              .map((m) => ({
                memberId: m.memberId,
                handle: m.handle,
                displayName: m.displayName,
                status: m.status,
              })),
          };
        }),
      );
      const lines =
        summaries.length === 0
          ? ["No local CodexHost Group Chat rooms found."]
          : summaries.map((item) => {
              const memberTags = item.members.map((m) => `@${m.handle}`).join(", ");
              return `- **${item.title}** (\`${item.roomId}\`) · open:${item.counts.open}${item.counts.needsHuman > 0 ? ` · NEEDS_HUMAN:${item.counts.needsHuman}` : ""} · members: ${memberTags || "none"}`;
            });
      return {
        text: lines.join("\n"),
        structured: { rooms: summaries },
      };
    }

    const { scopeId, room, callerMember } = await this.#resolveRoomAndScope(args);

    if (name === "group_task_list") {
      const board = await this.#store.getBoard(scopeId);
      let tasks = [...board.tasks];
      if (args.includeDone === false) {
        tasks = tasks.filter((t) => t.status !== "done" && t.status !== "cancelled");
      }
      if (typeof args.status === "string" && args.status) {
        tasks = tasks.filter((t) => t.status === args.status);
      }
      if (args.needsHuman === true) {
        tasks = tasks.filter(
          (t) => t.needsHuman && t.status !== "done" && t.status !== "cancelled",
        );
      }
      if (typeof args.assignee === "string" && args.assignee.trim()) {
        const ref = args.assignee.trim();
        const member = resolveMemberRef(room, ref);
        const normalized = ref.replace(/^@/u, "").toLowerCase();
        tasks = tasks.filter((t) => {
          if (member && t.assigneeMemberId && t.assigneeMemberId === member.memberId) return true;
          const a = (t.assignee ?? "").replace(/^@/u, "").toLowerCase();
          return a === normalized || (member !== null && a === member.handle.toLowerCase());
        });
      }
      const filteredBoard = { ...board, tasks };
      return {
        text: formatBoardMarkdownBrief(filteredBoard, room),
        structured: {
          scopeId,
          roomTitle: room?.title ?? null,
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
      const lines = [
        `### #${t.shortId} [${t.status}] ${t.title}${t.needsHuman ? " · NEEDS_HUMAN" : ""}`,
        `- **ID**: \`${t.id}\``,
        `- **Assignee**: ${t.assignee ?? "unassigned"}${t.assignedBy ? ` (assigned by ${t.assignedBy})` : ""}`,
        `- **Created by**: ${t.createdBy} at ${t.createdAt}`,
      ];
      if (t.progressNote) lines.push(`- **Progress**: ${t.progressNote}`);
      if (t.sourceMessageSeq) lines.push(`- **Source message**: #${t.sourceMessageSeq}`);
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
        structured: { scopeId, boardVersion: found.boardVersion, task: t },
      };
    }

    if (name === "group_task_create") {
      const resolvedMember =
        typeof args.assignee === "string" ? resolveMemberRef(room, args.assignee) : null;
      const normalizedAssignee = resolvedMember
        ? formatMemberTag(resolvedMember)
        : typeof args.assignee === "string" && args.assignee.trim()
          ? args.assignee.trim()
          : null;
      const actor =
        typeof args.actor === "string" && args.actor.trim()
          ? args.actor.trim()
          : callerMember
            ? formatMemberTag(callerMember)
            : "agent";
      const { board, task } = await this.#store.createTask(scopeId, {
        title: args.title,
        status: args.status,
        assignee: normalizedAssignee,
        assigneeMemberId: resolvedMember?.memberId ?? null,
        actor,
        needsHuman: args.needsHuman === true,
        progressNote: args.progressNote,
        detail: args.detail,
        artifacts: args.artifacts,
        sourceMessageSeq: args.sourceMessageSeq,
      });
      return {
        text: `Created task #${task.shortId} [${task.status}] "${task.title}"${task.assignee ? ` -> ${task.assignee}` : ""} (board v${board.boardVersion}).`,
        structured: { scopeId, boardVersion: board.boardVersion, task },
      };
    }

    if (name === "group_task_update") {
      const patch = { ...args };
      if (args.assignee !== undefined && args.assignee !== null) {
        const trimmed = String(args.assignee).trim();
        if (trimmed === "" || trimmed.toLowerCase() === "none") {
          patch.assignee = null;
          patch.assigneeMemberId = null;
        } else {
          const resolvedMember = resolveMemberRef(room, trimmed);
          patch.assignee = resolvedMember ? formatMemberTag(resolvedMember) : trimmed;
          patch.assigneeMemberId = resolvedMember?.memberId ?? null;
        }
      }
      if (!patch.actor && callerMember) {
        patch.actor = formatMemberTag(callerMember);
      }
      const { board, task, changed } = await this.#store.updateTask(scopeId, args.task, patch);
      return {
        text: changed
          ? `Updated task #${task.shortId} [${task.status}] "${task.title}"${task.needsHuman ? " (NEEDS_HUMAN)" : ""} (board v${board.boardVersion}).`
          : `No changes applied to task #${task.shortId} (board v${board.boardVersion}).`,
        structured: { scopeId, boardVersion: board.boardVersion, changed, task },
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
      const brief = formatBoardMarkdownBrief(board, room);
      return {
        text: brief,
        structured: {
          scopeId,
          roomTitle: room?.title ?? null,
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

    // Notifications without id receive no JSON-RPC reply body.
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
                "Shared Task Board MCP for CodexHost Group Chats. Call group_task_list / group_board_brief to read live ownership and blockers, and group_task_create / group_task_update to record progress, needsHuman blockers, and deliverable artifact paths.",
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
              description: "JSON index of local CodexHost group rooms and live task counts.",
              mimeType: "application/json",
            },
            ...rooms.map((room) => ({
              uri: `group-task-board://room/${room.roomId}/brief`,
              name: `${room.title} — Task Board Brief`,
              description: `Compact Markdown task board brief for group room "${room.title}".`,
              mimeType: "text/markdown",
            })),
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
          const roomMatch = /^group-task-board:\/\/room\/([^/]+)\/brief$/u.exec(uri);
          if (roomMatch) {
            const roomId = decodeURIComponent(roomMatch[1]);
            const out = await this.#executeTool("group_board_brief", { roomId });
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
        // Optional Streamable HTTP server-initiated SSE stream.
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
          if (!res.writableEnded) res.write(": ping\n\n");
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
