import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { MAX_QUERY_LENGTH, searchTasks } from "../shared/task-query.mjs";
import {
  GroupTaskDispatcher,
  listIdleCandidates,
} from "./dispatcher.mjs";
import { MAX_DELEGATE_TASKS } from "./delegator.mjs";
import {
  evaluateMemberAvailability,
  evaluateTaskHandoffNeed,
  findFallbackCandidates,
  resolveRoleGroupRef,
  resolveRoleGroups,
} from "./handoff.mjs";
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
  DISPATCH_STATES,
  findClaimableTasksForMember,
  formatBoardMarkdownBrief,
  isTaskAssignedToMember,
  isTaskUnassigned,
  MAX_TASKS_PER_BOARD,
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
  version: "1.13.0",
};
const EXPECTED_REVISION = {
  type: "integer",
  minimum: 0,
  description: "Pass task.revision from a previous read to reject stale writes. On TASK_CONFLICT, read the task again.",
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
      "Search a group's tasks and return a Markdown brief plus structured tasks. Use limit and offset to page through matches. Restart at offset 0 if boardVersion changes.",
    inputSchema: {
      type: "object",
      properties: {
        ...ROOM_LOCATOR_PROPERTIES,
        query: {
          type: "string",
          maxLength: MAX_QUERY_LENGTH,
          description: "Match all words across title, notes, detail, owner and artifact labels/paths. #12 matches a task number exactly and @name searches owners.",
        },
        limit: { type: "integer", minimum: 1, maximum: MAX_TASKS_PER_BOARD, description: "Page size. Omit to return all matches." },
        offset: { type: "integer", minimum: 0, description: "Number of matching tasks to skip, default 0." },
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
        dispatchState: {
          type: "string",
          enum: DISPATCH_STATES,
          description: "Optional filter by dispatch/queue state (none, queued, dispatched, claimed).",
        },
        claimableOnly: {
          type: "boolean",
          description: "If true, only return todo tasks whose blockedBy prerequisites are all satisfied.",
        },
        unassignedOnly: {
          type: "boolean",
          description: "If true, only return unassigned tasks in the shared board pool.",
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
        roleGroup: {
          type: "string",
          description:
            "Optional role group ID, name, or 'role:<slug>' to associate fallback peers (if assignee is omitted, automatically picks the healthiest available member in this group).",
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
        dispatch: {
          type: "string",
          enum: ["none", "auto", "queue", "now"],
          description:
            "Optional dispatch behavior: 'none' (default, board only), 'auto' (dispatch via @mention if assignee is idle & deps ready, else safely queue on board until member becomes idle), 'queue' (hold in board claim queue for auto-dispatch when idle), or 'now' (send @mention immediately).",
        },
        dispatchMessage: {
          type: "string",
          description: "Optional custom handoff/dispatch note used when dispatching to the member.",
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
        expectedRevision: EXPECTED_REVISION,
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
        roleGroup: {
          type: ["string", "null"],
          description: "Optional role group ID, name, or 'role:<slug>' to attach as fallback pool (pass null/empty to clear).",
        },
        handoff: {
          type: "boolean",
          description:
            "When true, executes a structured handoff to 'assignee' (or auto-picks the best healthy fallback from the task's role group if assignee is omitted), safely cancelling any active background run and packing prior progress/artifacts/workspace notes.",
        },
        handoffReason: {
          type: "string",
          description: "Optional reason for handoff (e.g. 'quota_exhausted', 'member_unavailable', 'reply_failure').",
        },
        handoffNote: {
          type: "string",
          description: "Optional extra instructions passed in the structured handoff packet to the incoming member.",
        },
        handoffAction: {
          type: "string",
          enum: ["wake", "queue", "background"],
          description: "Action after handoff: 'wake' (post @mention with handoff packet, default), 'queue' (reassign to todo/queue), or 'background' (re-run via background delegation).",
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
    name: "group_task_claim",
    description:
      "Atomically claim a ready todo task and move it to in_progress (prevents race conditions between teammates). Pass 'task' to claim a specific item, or omit 'task' to auto-claim your highest-priority queued/assigned ready task (set allowUnassigned: true to fall back to unassigned pool tasks).",
    inputSchema: {
      type: "object",
      properties: {
        ...ROOM_LOCATOR_PROPERTIES,
        task: {
          type: "string",
          description: "Optional task UUID, '#1', or '1'. Omit to auto-claim the next ready task assigned to you.",
        },
        actor: {
          type: "string",
          description: "Caller displayName/handle/memberId claiming the task (optional if threadId or you is provided).",
        },
        allowUnassigned: {
          type: "boolean",
          description: "When omitting 'task' and no assigned tasks are ready, also allow claiming an unassigned ready task (default false).",
        },
        force: {
          type: "boolean",
          description: "Force-claim even if assigned to another teammate or prerequisites are pending (default false).",
        },
        progressNote: {
          type: "string",
          description: "Optional initial progress note recorded upon claiming.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "group_task_dispatch",
    description:
      "Dispatch or queue a board task for a group teammate. In 'auto' mode (default), sends a canonical @mention in Group Chat if the assignee is active & idle with all prerequisites satisfied, or safely queues the task on the board when the member is currently working/waiting/muted or prerequisites are pending—so the board auto-dispatches once they become idle.",
    inputSchema: {
      type: "object",
      properties: {
        ...ROOM_LOCATOR_PROPERTIES,
        task: {
          type: "string",
          description: "Task UUID, '#1', or '1'.",
        },
        assignee: {
          type: ["string", "null"],
          description: "Optional new assignee displayName/handle/memberId/'leader' to assign or reassign before dispatching.",
        },
        mode: {
          type: "string",
          enum: ["auto", "queue", "now", "cancel"],
          description: "'auto' (dispatch if idle else queue, default), 'queue' (hold in board queue until idle), 'now' (force immediate @mention), or 'cancel' (remove from queue).",
        },
        message: {
          type: "string",
          description: "Optional custom dispatch instruction sent to the teammate.",
        },
        actor: {
          type: "string",
          description: "Caller identity recorded as dispatcher.",
        },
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
        expectedRevision: EXPECTED_REVISION,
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

const AUTO_COLLAB_TOOL_NAMES = new Set(["group_task_claim", "group_task_dispatch"]);

const DELEGATE_TOOL_DEFINITION = {
  name: "group_task_delegate",
  description:
    "Run assigned board tasks in background sessions outside the group chat, so their process does not enter the room or teammates' context. Each run uses the assignee's agent type, role and workspace, starts with no chat history, and has full access without approval prompts, so put everything it needs in the task detail. After calling this, end your turn: results are written to the task, and the board wakes the leader once when all runs have finished.",
  inputSchema: {
    type: "object",
    properties: {
      roomId: ROOM_LOCATOR_PROPERTIES.roomId,
      roomTitle: ROOM_LOCATOR_PROPERTIES.roomTitle,
      threadId: ROOM_LOCATOR_PROPERTIES.threadId,
      you: ROOM_LOCATOR_PROPERTIES.you,
      tasks: {
        type: "array",
        items: { type: "string" },
        minItems: 1,
        maxItems: MAX_DELEGATE_TASKS,
        description: "Task UUIDs or '#12' numbers. Every task needs an active assignee.",
      },
      action: {
        type: "string",
        enum: ["start", "stop"],
        description: "'start' (default) or 'stop' running tasks.",
      },
      readOnly: {
        type: "boolean",
        description:
          "Set true for research or review. Read-only tasks may share a workspace in parallel; others run one at a time per workspace. This is an instruction to the agent, not an enforced sandbox.",
      },
      message: { type: "string", description: "Optional extra instructions for these runs." },
    },
    required: ["tasks"],
    additionalProperties: false,
  },
};

export function getMcpToolDefinitions(autoCollabEnabled = false, backgroundEnabled = false) {
  const tools = getModeToolDefinitions(autoCollabEnabled);
  return backgroundEnabled ? [...tools, DELEGATE_TOOL_DEFINITION] : tools;
}

function getModeToolDefinitions(autoCollabEnabled) {
  if (autoCollabEnabled) {
    return MCP_TOOL_DEFINITIONS;
  }
  return MCP_TOOL_DEFINITIONS.filter((tool) => !AUTO_COLLAB_TOOL_NAMES.has(tool.name)).map((tool) => {
    if (tool.name === "group_task_list") {
      const { dispatchState: _ds, claimableOnly: _co, unassignedOnly: _uo, ...restProps } =
        tool.inputSchema.properties;
      return {
        ...tool,
        inputSchema: {
          ...tool.inputSchema,
          properties: restProps,
        },
      };
    }
    if (tool.name === "group_task_create") {
      const { dispatch: _d, dispatchMessage: _dm, ...restProps } = tool.inputSchema.properties;
      return {
        ...tool,
        inputSchema: {
          ...tool.inputSchema,
          properties: restProps,
        },
      };
    }
    return tool;
  });
}

function buildLeaderGuidance(room, callerMember, autoCollabEnabled = false) {
  if (!room) return null;
  const leader = getRoomLeader(room);
  const lightweightNote = room.lightweightActive
    ? callerMember && leader && callerMember.memberId === leader.memberId
      ? " Lightweight Mode is active: non-leader teammates only receive messages routed to them, so put essential context and acceptance criteria directly into task details or dispatches."
      : " Lightweight Mode is active: you only receive messages routed to you—consult group_task_list or group_board_brief when you need room-wide context."
    : "";
  if (!autoCollabEnabled) {
    if (!leader) {
      return "Peer-to-peer mode (manual collaboration): teammates coordinate directly in Group Chat and update the shared task board. Use plain names without '@' in status summaries; write '@Name' only when waking the next actor.";
    }
    const leaderName = formatMemberLabel(leader);
    if (callerMember && callerMember.memberId === leader.memberId) {
      return `Leader mode (manual collaboration): you (${leaderName}) are the room leader. Break down tasks on the board with blockedBy for ordered steps, assign owners, and @mention members in Group Chat when ready.${lightweightNote}`;
    }
    if (leader.status === "muted") {
      return `Leader mode (manual collaboration): ${leaderName} is the room leader (currently muted). Update your tasks on the board and post a concise status without @mentioning other teammates.${lightweightNote}`;
    }
    return `Leader mode (manual collaboration): ${leaderName} is the room leader. Update the board as you work and only @mention ${leaderName} for handoff/review—never @mention other non-leader teammates (use [[NO_REPLY]] if no reply is needed).${lightweightNote}`;
  }
  if (!leader) {
    return "Peer-to-peer mode: call group_task_claim to atomically claim ready work (use group_task_dispatch mode='auto' to queue tasks for busy teammates until idle). Use plain names without '@' in status summaries; write '@Name' only when waking the next actor.";
  }
  const leaderName = formatMemberLabel(leader);
  if (callerMember && callerMember.memberId === leader.memberId) {
    return `Leader mode: you (${leaderName}) are the room leader. Break down tasks on the board with blockedBy for ordered steps. If a teammate is currently working/waiting and cannot claim new work immediately, create/dispatch their task with dispatch='queue' or group_task_dispatch(mode='auto') so it sits cleanly on the board and auto-dispatches once they finish—or reassign to an idle teammate.${lightweightNote}`;
  }
  if (leader.status === "muted") {
    return `Leader mode: ${leaderName} is the room leader (currently muted). Claim your ready tasks via group_task_claim, update the board on completion (checking nextClaimableForActor), and post a concise status without @mentioning other teammates.${lightweightNote}`;
  }
  return `Leader mode: ${leaderName} is the room leader. Call group_task_claim before starting queued work; when done, call group_task_update(status='done') and check returned nextClaimableForActor for queued follow-up tasks assigned to you. Only @mention ${leaderName} for handoff/review—never @mention other non-leader teammates (use [[NO_REPLY]] if no reply is needed).${lightweightNote}`;
}

export class McpTaskServer {
  #store;
  #hostDataDir;
  #bridge;
  #dispatcher;
  #delegator;
  #handoffTask;
  #isAutoCollabEnabled;
  #server = null;
  #port = 0;
  #token = "";
  #startedAt = null;
  #error = null;
  #sseClients = new Map();
  #httpSessions = new Set();
  #lifecycleQueue = Promise.resolve();

  constructor({
    store,
    hostDataDir,
    bridge = null,
    dispatcher = null,
    delegator = null,
    handoffTask = null,
    isAutoCollabEnabled = null,
  }) {
    this.#delegator = delegator;
    this.#handoffTask = typeof handoffTask === "function" ? handoffTask : null;
    this.#store = store;
    this.#hostDataDir = hostDataDir;
    this.#bridge = bridge;
    this.#dispatcher =
      dispatcher ??
      (bridge ? new GroupTaskDispatcher({ store, hostDataDir, bridge, getAutoDispatchEnabled: () => false }) : null);
    this.#isAutoCollabEnabled =
      typeof isAutoCollabEnabled === "function"
        ? isAutoCollabEnabled
        : () => Boolean(this.#dispatcher?.getStatus?.().enabled);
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
      collaborationMode: this.#isAutoCollabEnabled() ? "auto_dispatch" : "manual",
    });
  }

  #isBackgroundEnabled() {
    return Boolean(this.#delegator?.getStatus().enabled);
  }

  notifyToolsChanged() {
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/tools/list_changed",
    });
    for (const client of this.#sseClients.values()) {
      if (!client.res.writableEnded && !client.res.destroyed) {
        try {
          client.res.write(`event: message\ndata: ${payload}\n\n`);
        } catch {
          // ignore closed socket
        }
      }
    }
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
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      // Strictly shorter than CodexHost v0.49+ 1,000ms backend dispose timeout.
      const timer = setTimeout(done, 500);
      timer.unref?.();
      try {
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
      } catch {
        // ignore
      }
      try {
        server.close(done);
      } catch {
        done();
      }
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
      matchedFormerThread: Boolean(resolved.matchedFormerThread),
    };
  }

  async #executeTool(name, rawArgs) {
    const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
    const autoCollabEnabled = Boolean(this.#isAutoCollabEnabled());

    if (name === "group_rooms_list") {
      const rooms = await listGroupRooms(this.#hostDataDir);
      const runtimeMap = this.#bridge ? await this.#bridge.getThreadRuntimeMap() : null;
      const summaries = await Promise.all(
        rooms.map(async (rawRoom) => {
          const room = await this.#enrichRoom(rawRoom, runtimeMap);
          const summary = await this.#store.getRoomSummary(room.roomId);
          const leader = getRoomLeader(room);
          const activeMembers = room.members.filter((m) => m.status !== "removed");
          const idleMembersCount = activeMembers.filter(
            (m) => m.status === "active" && !m.hasPendingWake && (m.runtimeState ?? "idle") === "idle",
          ).length;
          return {
            roomId: room.roomId,
            title: room.title,
            defaultCwd: room.defaultCwd,
            mode: room.mode,
            lightweightMode: room.lightweightMode === true,
            lightweightActive: room.lightweightActive === true,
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
            ...summary,
            liveActivity: {
              ...(room.liveActivity ?? { runningCount: 0, waitingCount: 0 }),
              idleCount: idleMembersCount,
            },
            members: activeMembers.map((m) => ({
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
              hasPendingWake: m.hasPendingWake === true,
              lastTurnFailed: m.lastTurnFailed === true,
              replyFailureCount: m.replyFailureCount ?? 0,
              replyFailureTriggerSeq: m.replyFailureTriggerSeq ?? null,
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
                  if ((m.replyFailureCount ?? 0) > 0) flags.push(`reply_failures:${m.replyFailureCount}`);
                  return flags.length > 0 ? `${m.displayName} [${flags.join("/")}]` : m.displayName;
                })
                .join(", ");
              const badges = [];
              if (item.leader) badges.push(`leader:${item.leader.displayName}`);
              if (item.lightweightActive) badges.push("lightweight");
              if (autoCollabEnabled && item.counts.queued > 0) badges.push(`queued:${item.counts.queued}`);
              if (item.relayPaused) badges.push("RELAY_PAUSED");
              if (item.counts.needsHuman > 0) badges.push(`NEEDS_HUMAN:${item.counts.needsHuman}`);
              return `- **${item.title}** (\`${item.roomId}\`) · open:${item.counts.open}${badges.length > 0 ? ` · ${badges.join(" · ")}` : ""} · members: ${memberNames || "none"}`;
            });
      return {
        text: lines.join("\n"),
        structured: { rooms: summaries },
      };
    }

    const { scopeId, room, callerMember, matchedBy, matchedFormerThread } =
      await this.#resolveRoomAndScope(args);

    if (name === "group_room_context") {
      const board = await this.#store.getBoard(scopeId);
      const counts = summarizeBoardCounts(board.tasks);
      const brief = formatBoardMarkdownBrief(board, room);
      const guidance = [
        buildLeaderGuidance(room, callerMember, autoCollabEnabled),
        room && this.#isBackgroundEnabled() && (!getRoomLeader(room) || callerMember?.isLeader)
          ? "Background delegation is on: for independent work whose process need not appear in the group, create the tasks and call group_task_delegate, then end your turn."
          : null,
      ]
        .filter(Boolean)
        .join(" ") || null;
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
          ? (
              await readGroupMessages(this.#hostDataDir, room.roomId, {
                limit: recentLimit,
                includePrivate: false,
                viewerMemberId: callerMember?.memberId ?? null,
              })
            ).messages
          : [];

      const activeMembers = (room?.members ?? []).filter((m) => m.status !== "removed");
      const memberWorkload = new Map();
      for (const m of activeMembers) {
        let inProgressCount = 0;
        let queuedCount = 0;
        let todoCount = 0;
        for (const task of board.tasks) {
          if (task.status === "done" || task.status === "cancelled") continue;
          if (!isTaskAssignedToMember(task, m, room)) continue;
          if (task.status === "in_progress") inProgressCount += 1;
          else if (task.status === "todo") {
            todoCount += 1;
            if (task.dispatchState === "queued") queuedCount += 1;
          }
        }
        memberWorkload.set(m.memberId, { inProgressCount, queuedCount, todoCount });
      }

      const claimableForCaller = autoCollabEnabled
        ? callerMember
          ? findClaimableTasksForMember(board.tasks, callerMember, room)
          : findClaimableTasksForMember(board.tasks, null, room)
        : { assignedReady: [], assignedWaitingDeps: [], unassignedReady: [] };
      const queuedTasks = autoCollabEnabled
        ? board.tasks.filter((t) => t.status === "todo" && t.dispatchState === "queued")
        : [];
      const idleCandidates = listIdleCandidates(room, callerMember?.memberId ?? null, board);
      const roleGroups = room ? resolveRoleGroups(room, board) : [];
      const handoffNeeds = room
        ? board.tasks
            .map((t) => evaluateTaskHandoffNeed(t, room, board))
            .filter((item) => item !== null)
        : [];

      const lines = [
        `## Group Room Context: ${room ? room.title : scopeId}`,
        `- **Scope / Room ID**: \`${scopeId}\` (matched by ${matchedBy})`,
        `- **Collaboration Mode**: ${autoCollabEnabled ? "Auto-Dispatch Collaboration (ON)" : "Manual Collaboration (default)"}`,
      ];
      if (room) {
        const leader = getRoomLeader(room);
        lines.push(
          `- **Mode**: ${leader ? `Leader Mode (Leader: ${leader.displayName}${leader.status === "muted" ? ", muted" : ""}${room.lightweightActive ? ", Lightweight Mode" : ""})` : "Peer-to-Peer"} · relayPaused=${room.relayPaused} · lastSeq=${room.lastSeq} · memoryVersion=${room.memoryVersion}`,
        );
        if (guidance) lines.push(`- **Collaboration rule**: ${guidance}`);
        if (activeMembers.length > 0) {
          lines.push(
            "- **Roster & Live Workload (plain names without '@')**:",
            ...activeMembers.map((m) => {
              const wl = memberWorkload.get(m.memberId) ?? { inProgressCount: 0, queuedCount: 0, todoCount: 0 };
              const avail = evaluateMemberAvailability(m, board);
              const flags = [];
              if (m.isLeader) flags.push("leader");
              if (m.status === "muted") flags.push("muted");
              if (avail.manualUnavailable) {
                flags.push(avail.manualReason ? `unavailable:${avail.manualReason}` : "unavailable");
              }
              if (m.runtimeState === "running") flags.push("working");
              else if (m.runtimeState === "waiting") flags.push(`waiting:${m.pendingKind || "human"}`);
              else flags.push("idle");
              if ((m.activeSubagentCount ?? 0) > 0) flags.push(`subagents:${m.activeSubagentCount}`);
              if (m.hasPendingWake) flags.push("wake_queued");
              if ((m.replyFailureCount ?? 0) > 0) flags.push(`reply_failures:${m.replyFailureCount}`);
              if (m.lastTurnFailed) flags.push("last_turn_failed");
              if (wl.inProgressCount > 0) flags.push(`in_progress:${wl.inProgressCount}`);
              if (autoCollabEnabled && wl.queuedCount > 0) flags.push(`queued:${wl.queuedCount}`);
              else if (wl.todoCount > 0) flags.push(`todo:${wl.todoCount}`);
              const roleStr = m.roleName ? ` (${m.roleName})` : "";
              const noteStr = m.note ? ` — ${m.note}` : "";
              return `  - ${m.displayName}${roleStr} [${flags.join(", ")}]${noteStr}`;
            }),
          );
        }
        if (roleGroups.length > 0) {
          const memberById = new Map(room.members.map((m) => [m.memberId, m]));
          lines.push(
            "- **Role Groups (Fallback Pools, ordered primary -> fallback)**:",
            ...roleGroups.map((g) => {
              const chain = g.memberIds
                .map((mid) => {
                  const m = memberById.get(mid);
                  if (!m) return null;
                  const avail = evaluateMemberAvailability(m, board);
                  return avail.available ? m.displayName : `${m.displayName} (unavailable)`;
                })
                .filter(Boolean)
                .join(" -> ");
              return `  - ${g.name}${g.implicit ? " [auto roleSlug]" : ""} (\`${g.id}\`): ${chain || "empty"} (${g.availableMemberIds.length}/${g.activeMemberIds.length} available)`;
            }),
          );
        }
        if (handoffNeeds.length > 0) {
          lines.push(
            "- **Tasks Needing Reassignment / Handoff (call `group_task_update` with `handoff: true`)**:",
            ...handoffNeeds.map((item) => {
              const rec = item.recommendedTarget
                ? ` -> recommended fallback: ${item.recommendedTarget.displayName}${item.recommendedTarget.groupName ? ` (${item.recommendedTarget.groupName})` : ""}`
                : " -> no available fallback in room";
              return `  - #${item.shortId} [${item.reason}${item.detail ? `: ${item.detail}` : ""}]${rec}`;
            }),
          );
        }
      }
      if (autoCollabEnabled && callerMember && claimableForCaller.assignedReady.length > 0) {
        lines.push(
          "",
          `### Ready Tasks Assigned to You (${callerMember.displayName}) — Call \`group_task_claim\` to Start`,
          ...claimableForCaller.assignedReady.map(
            (t) =>
              `- **#${t.shortId}**${t.priority === "high" ? " `HIGH`" : ""}${t.dispatchState === "queued" ? " [queued]" : t.dispatchState === "dispatched" ? " [dispatched]" : ""} ${t.title}${t.progressNote ? ` — ${t.progressNote}` : ""}`,
          ),
        );
      }
      if (autoCollabEnabled && queuedTasks.length > 0) {
        lines.push(
          "",
          `### Queued Board Tasks Waiting for Claim / Idle Dispatch (${queuedTasks.length})`,
          ...queuedTasks.map((t) => {
            const { name } = resolveTaskAssigneeDisplay(t, room);
            return `- **#${t.shortId}** ${t.title} (${name ?? "unassigned"}${t.queueReason ? `, reason:${t.queueReason}` : ""})`;
          }),
        );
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
          matchedFormerThread,
          collaborationMode: autoCollabEnabled ? "auto_dispatch" : "manual",
          autoCollabEnabled,
          room: room
            ? {
                ...room,
                members: room.members.map((m) => ({
                  ...m,
                  workload: memberWorkload.get(m.memberId) ?? {
                    inProgressCount: 0,
                    queuedCount: 0,
                    todoCount: 0,
                  },
                })),
              }
            : null,
          callerMember,
          guidance,
          boardVersion: board.boardVersion,
          counts,
          roleGroups,
          handoffNeeds,
          yourClaimableTasks: claimableForCaller.assignedReady,
          yourWaitingDepsTasks: claimableForCaller.assignedWaitingDeps,
          unassignedReadyTasks: claimableForCaller.unassignedReady,
          queuedTasks,
          idleCandidates,
          brief,
          memory: memoryInfo,
          recentMessages,
        },
      };
    }

    if (name === "group_task_list") {
      const board = await this.#store.getBoard(scopeId);
      const byShortId = new Map(board.tasks.map((t) => [t.shortId, t]));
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
      if (typeof args.dispatchState === "string" && args.dispatchState) {
        tasks = tasks.filter((t) => t.dispatchState === args.dispatchState);
      }
      if (args.needsHuman === true) {
        tasks = tasks.filter(
          (t) => t.needsHuman && t.status !== "done" && t.status !== "cancelled",
        );
      }
      if (args.claimableOnly === true) {
        tasks = tasks.filter(
          (t) => t.status === "todo" && computeTaskDependencyState(t, byShortId).ready,
        );
      }
      if (args.unassignedOnly === true) {
        tasks = tasks.filter((t) => isTaskUnassigned(t));
      }
      if (typeof args.assignee === "string" && args.assignee.trim()) {
        const ref = args.assignee.trim();
        const member = resolveMemberRef(room, ref);
        const normalized = stripLeadingAt(ref).toLowerCase();
        tasks = tasks.filter((t) => {
          if (member && t.assigneeMemberId) return t.assigneeMemberId === member.memberId;
          const resolved = resolveTaskAssigneeDisplay(t, room);
          const name = (resolved.name ?? "").toLowerCase();
          return (
            name === normalized ||
            (member !== null &&
              (name === member.displayName.toLowerCase() || name === member.handle.toLowerCase()))
          );
        });
      }
      const { offset = 0, limit = MAX_TASKS_PER_BOARD } = args;
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("offset must be a non-negative integer");
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_TASKS_PER_BOARD) {
        throw new Error(`limit must be an integer from 1 to ${MAX_TASKS_PER_BOARD}`);
      }
      const matches = searchTasks(tasks, args.query, room);
      tasks = matches.slice(offset, offset + limit);
      const nextOffset = offset + tasks.length < matches.length ? offset + tasks.length : null;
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
          total: matches.length,
          count: tasks.length,
          offset,
          nextOffset,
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
          includePrivate: false,
          viewerMemberId: callerMember?.memberId ?? null,
        });
        sourceMessage = read.messages[0] ?? null;
      }

      const lines = [
        `### #${t.shortId} [${t.status}]${t.priority === "high" ? " [HIGH]" : ""} ${t.title}${t.needsHuman ? " · NEEDS_HUMAN" : ""}`,
        `- **ID**: \`${t.id}\``,
        `- **Priority**: ${t.priority}`,
        `- **Assignee**: ${assigneeName ?? "unassigned"}${assignerName ? ` (assigned by ${assignerName})` : ""}${assigneeMember?.runtimeState && assigneeMember.runtimeState !== "idle" ? ` [${assigneeMember.runtimeState}]` : ""}${assigneeMember?.status === "muted" ? " [muted]" : ""}`,
        ...(autoCollabEnabled || (t.dispatchState && t.dispatchState !== "none")
          ? [
              `- **Dispatch / Claim State**: ${t.dispatchState}${t.queueReason ? ` (reason: ${t.queueReason})` : ""}${t.dispatchMessageSeq ? ` · dispatch msg #${t.dispatchMessageSeq}` : ""}${t.claimedAt ? ` · claimed at ${t.claimedAt}` : ""}`,
            ]
          : []),
        ...(t.background
          ? [
              `- **Background run**: ${t.background.state}${t.background.queueReason ? ` (${t.background.queueReason})` : ""}${t.background.outcome ? ` · stated result: ${t.background.outcome}` : ""}${t.background.threadId ? ` · thread ${t.background.threadId}` : ""}${t.background.reportPath ? ` · full report: \`${t.background.reportPath}\`` : ""}`,
            ]
          : []),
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
      if (t.roleGroupId) {
        const groups = room ? resolveRoleGroups(room, found.board) : [];
        const matchedGroup = resolveRoleGroupRef(groups, t.roleGroupId);
        lines.push(`- **Role Group**: ${matchedGroup ? `${matchedGroup.name} (\`${matchedGroup.id}\`)` : `\`${t.roleGroupId}\``}`);
      }
      const handoffNeed = room ? evaluateTaskHandoffNeed(t, room, found.board) : null;
      if (handoffNeed) {
        const rec = handoffNeed.recommendedTarget
          ? ` (recommended fallback: ${handoffNeed.recommendedTarget.displayName})`
          : "";
        lines.push(`- **Reassignment Needed**: ${handoffNeed.reason}${handoffNeed.detail ? ` — ${handoffNeed.detail}` : ""}${rec}`);
      }
      if (Array.isArray(t.handoffHistory) && t.handoffHistory.length > 0) {
        lines.push(
          "- **Handoff History**:",
          ...t.handoffHistory.slice(-5).map(
            (h) =>
              `  - ${h.at}: ${h.fromName ?? "unassigned"} -> ${h.toName ?? "unknown"} [${h.reason ?? "manual"}${h.auto ? ", auto" : ""}]${h.note ? ` — ${h.note}` : ""}`,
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
          handoffNeed,
          sourceMessage,
        },
      };
    }

    if (name === "group_task_create") {
      const preBoard = await this.#store.getBoard(scopeId);
      const groups = room ? resolveRoleGroups(room, preBoard) : [];
      const resolvedGroup =
        typeof args.roleGroup === "string" && args.roleGroup.trim()
          ? resolveRoleGroupRef(groups, args.roleGroup.trim())
          : null;
      const effectiveRoleGroupId =
        resolvedGroup?.id ??
        (typeof args.roleGroup === "string" && args.roleGroup.trim() ? args.roleGroup.trim() : null);

      let resolvedMember =
        typeof args.assignee === "string" ? resolveMemberRef(room, args.assignee) : null;
      if (!resolvedMember && !args.assignee && resolvedGroup && room) {
        const groupCandidates = findFallbackCandidates(
          { roleGroupId: resolvedGroup.id, handoffHistory: [] },
          room,
          preBoard,
          { sameGroupOnly: true },
        );
        if (groupCandidates[0]) {
          resolvedMember = room.members.find((m) => m.memberId === groupCandidates[0].memberId) ?? null;
        }
      }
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
      const created = await this.#store.createTask(scopeId, {
        title: args.title,
        status: args.status,
        priority: args.priority,
        blockedBy: args.blockedBy,
        assignee: normalizedAssignee,
        assigneeMemberId: resolvedMember?.memberId ?? null,
        roleGroupId: effectiveRoleGroupId,
        actor,
        needsHuman: args.needsHuman === true,
        progressNote: args.progressNote,
        detail: args.detail,
        artifacts: args.artifacts,
        sourceMessageSeq: args.sourceMessageSeq,
        dispatchMessage: args.dispatchMessage,
      });
      let board = created.board;
      let task = created.task;
      let dispatchResult = null;
      const dispatchMode =
        args.dispatch === "auto" || args.dispatch === "queue" || args.dispatch === "now"
          ? args.dispatch
          : "none";
      const idleCandidates = listIdleCandidates(room, resolvedMember?.memberId ?? null);

      if (autoCollabEnabled && dispatchMode !== "none" && this.#dispatcher) {
        dispatchResult = await this.#dispatcher.dispatchTask({
          scopeId,
          taskSelector: task.id,
          mode: dispatchMode,
          message: args.dispatchMessage,
          actor,
          allowLeaderFallback: false,
        });
        board = dispatchResult.board;
        task = dispatchResult.task;
      } else if (autoCollabEnabled && dispatchMode === "queue" && task.status === "todo") {
        const queued = await this.#store.updateTask(scopeId, task.id, {
          dispatchState: "queued",
          queueReason:
            resolvedMember?.runtimeState === "running"
              ? "member_busy"
              : resolvedMember?.runtimeState === "waiting"
                ? "member_waiting"
                : "manual_queue",
          actor,
        });
        board = queued.board;
        task = queued.task;
        dispatchResult = {
          action: "queued",
          sent: false,
          queued: true,
          queueReason: task.queueReason,
          targetName: resolvedMember?.displayName ?? null,
        };
      }

      const hints = [];
      if (!autoCollabEnabled && dispatchMode !== "none") {
        hints.push(
          "Note: Auto-dispatch collaboration mode is currently off (manual collaboration mode), so the task was created on the board without auto-queueing or auto-dispatching.",
        );
      } else if (dispatchResult?.action === "dispatched") {
        hints.push(
          `Dispatched immediately to ${dispatchResult.targetName ?? "group"} (msg #${dispatchResult.seq ?? "?"}).`,
        );
      } else if (dispatchResult?.action === "queued") {
        hints.push(
          `Queued on board for ${dispatchResult.targetName ?? "assignee"} (reason: ${dispatchResult.queueReason ?? "manual_queue"}); will auto-dispatch once idle & prerequisites are ready.`,
        );
      } else if (resolvedMember?.status === "muted") {
        hints.push(
          `Note: ${resolvedMember.displayName} is currently muted and will not auto-wake on mention.`,
        );
      } else if (
        autoCollabEnabled &&
        (resolvedMember?.runtimeState === "running" || resolvedMember?.runtimeState === "waiting")
      ) {
        hints.push(
          `Note: ${resolvedMember.displayName} is currently ${resolvedMember.runtimeState} and cannot claim immediately. The task is parked on the board; call group_task_dispatch(task: "#${task.shortId}", mode: "queue") to auto-dispatch once idle.`,
        );
      }
      if (
        autoCollabEnabled &&
        (resolvedMember?.runtimeState === "running" ||
          resolvedMember?.runtimeState === "waiting" ||
          dispatchResult?.action === "queued") &&
        idleCandidates.length > 0
      ) {
        hints.push(
          `Currently idle teammates available if reassigning: ${idleCandidates.map((m) => m.displayName).join(", ")}.`,
        );
      }

      const line = `Created task #${task.shortId} [${task.status}]${task.priority === "high" ? " [HIGH]" : ""}${task.dispatchState === "queued" ? " [queued]" : ""} "${task.title}"${task.assignee ? ` -> ${task.assignee}` : ""} (board v${board.boardVersion}).`;
      return {
        text: hints.length > 0 ? `${line}\n${hints.join("\n")}` : line,
        structured: {
          scopeId,
          autoCollabEnabled,
          boardVersion: board.boardVersion,
          task,
          dispatch: dispatchResult
            ? {
                action: dispatchResult.action,
                sent: dispatchResult.sent,
                queued: dispatchResult.queued,
                queueReason: dispatchResult.queueReason ?? null,
                seq: dispatchResult.seq ?? null,
                targetName: dispatchResult.targetName ?? null,
              }
            : null,
          idleCandidates,
        },
      };
    }

    if (name === "group_task_claim") {
      if (!autoCollabEnabled) {
        throw new Error(
          "Auto-dispatch collaboration mode is currently off (manual collaboration mode). Enable the Auto-Dispatch Collaboration toggle on the Group Task Board before calling group_task_claim.",
        );
      }
      const claimerRef =
        typeof args.actor === "string" && stripLeadingAt(args.actor)
          ? args.actor
          : callerMember
            ? callerMember.memberId
            : typeof args.you === "string" && stripLeadingAt(args.you)
              ? args.you
              : "";
      const claimerMember =
        callerMember ?? (room && claimerRef ? resolveMemberRef(room, claimerRef) : null);
      const claimerName = claimerMember
        ? formatMemberLabel(claimerMember)
        : stripLeadingAt(claimerRef);
      const result = await this.#store.claimTask(scopeId, {
        selector: args.task,
        claimerName,
        claimerMemberId: claimerMember?.memberId ?? null,
        claimerMember,
        room,
        allowUnassigned: args.allowUnassigned === true,
        force: args.force === true,
        progressNote: args.progressNote,
      });

      if (!result.claimed || !result.task) {
        const waitingInfo =
          Array.isArray(result.waitingDepsTasks) && result.waitingDepsTasks.length > 0
            ? ` Pending tasks still waiting on prerequisites: ${result.waitingDepsTasks.map((t) => `#${t.shortId} "${t.title}"`).join(", ")}.`
            : "";
        const poolInfo =
          (result.unassignedReadyCount ?? 0) > 0
            ? ` There are ${result.unassignedReadyCount} unassigned ready pool task(s); pass allowUnassigned: true to claim one.`
            : "";
        return {
          text: `No ready tasks available to claim for ${claimerName || "caller"}.${waitingInfo}${poolInfo}`,
          structured: {
            scopeId,
            boardVersion: result.board.boardVersion,
            claimed: false,
            task: null,
            waitingDepsTasks: result.waitingDepsTasks ?? [],
            unassignedReadyCount: result.unassignedReadyCount ?? 0,
          },
        };
      }

      if (this.#dispatcher) {
        void this.#dispatcher.syncWatcher().catch(() => undefined);
      }
      const t = result.task;
      let sourceMessage = null;
      if (room && t.sourceMessageSeq) {
        const read = await readGroupMessages(this.#hostDataDir, room.roomId, {
          seqs: [t.sourceMessageSeq],
          maxExcerptLength: 500,
          includePrivate: false,
          viewerMemberId: claimerMember?.memberId ?? callerMember?.memberId ?? null,
        });
        sourceMessage = read.messages[0] ?? null;
      }
      const lines = [
        result.alreadyClaimed
          ? `Task #${t.shortId} "${t.title}" is already claimed by ${t.assignee} [in_progress] (board v${result.board.boardVersion}).`
          : `Claimed task #${t.shortId} [in_progress]${t.priority === "high" ? " [HIGH]" : ""} "${t.title}" -> ${t.assignee} (board v${result.board.boardVersion}).`,
      ];
      if (t.progressNote) lines.push(`- **Note**: ${t.progressNote}`);
      if (sourceMessage) {
        lines.push(`- **Source msg #${sourceMessage.seq}** (${sourceMessage.senderName}): ${sourceMessage.excerpt}`);
      }
      if (t.artifacts.length > 0) {
        lines.push(`- **Artifacts**: ${t.artifacts.map((a) => a.path).join(", ")}`);
      }
      if (t.detail) lines.push("", "#### Detail", t.detail);
      if (Array.isArray(result.remainingAssignedReady) && result.remainingAssignedReady.length > 0) {
        lines.push(
          "",
          `Remaining ready tasks assigned to ${t.assignee}: ${result.remainingAssignedReady.map((r) => `#${r.shortId} "${r.title}"`).join(", ")}.`,
        );
      }
      return {
        text: lines.join("\n"),
        structured: {
          scopeId,
          boardVersion: result.board.boardVersion,
          claimed: true,
          alreadyClaimed: result.alreadyClaimed,
          task: t,
          sourceMessage,
          remainingAssignedReady: result.remainingAssignedReady ?? [],
        },
      };
    }

    if (name === "group_task_dispatch") {
      if (!autoCollabEnabled) {
        throw new Error(
          "Auto-dispatch collaboration mode is currently off (manual collaboration mode). Enable the Auto-Dispatch Collaboration toggle on the Group Task Board before calling group_task_dispatch.",
        );
      }
      if (!this.#dispatcher) {
        throw new Error("Task dispatcher is unavailable in this server configuration.");
      }
      const actor =
        typeof args.actor === "string" && stripLeadingAt(args.actor)
          ? resolveActorDisplay(args.actor, room)
          : callerMember
            ? formatMemberLabel(callerMember)
            : "agent";
      const mode =
        args.mode === "queue" || args.mode === "now" || args.mode === "cancel" ? args.mode : "auto";
      const res = await this.#dispatcher.dispatchTask({
        scopeId,
        taskSelector: args.task,
        assignee: args.assignee,
        mode,
        message: args.message,
        actor,
        allowLeaderFallback: mode === "now",
      });
      const lines = [];
      if (res.action === "cancelled") {
        lines.push(
          `Removed task #${res.task.shortId} "${res.task.title}" from the dispatch queue (board v${res.board.boardVersion}).`,
        );
      } else if (res.action === "dispatched") {
        lines.push(
          `Dispatched task #${res.task.shortId} "${res.task.title}" to ${res.targetName ?? "group"} (msg #${res.seq ?? "?"}, board v${res.board.boardVersion}).`,
        );
        if (res.targetBusy) {
          lines.push(`Warning: ${res.targetName} is currently ${res.targetRuntimeState}; they may not claim until idle.`);
        }
        if (res.targetMuted) {
          lines.push(`Note: ${res.targetName} is muted and will not auto-wake.`);
        }
      } else {
        lines.push(
          `Queued task #${res.task.shortId} "${res.task.title}" on the board for ${res.targetName ?? "unassigned"} (reason: ${res.queueReason}, board v${res.board.boardVersion}).`,
        );
        if (res.autoDispatchEnabled) {
          lines.push("Auto-dispatch is active: the board will automatically @mention them once they become idle and prerequisites are ready.");
        }
        if (res.idleCandidates.length > 0) {
          lines.push(
            `Currently idle teammates available if reassigning: ${res.idleCandidates.map((m) => m.displayName).join(", ")}.`,
          );
        }
      }
      return {
        text: lines.join("\n"),
        structured: {
          scopeId,
          boardVersion: res.board.boardVersion,
          action: res.action,
          sent: res.sent,
          queued: res.queued,
          queueReason: res.queueReason,
          seq: res.seq,
          targetName: res.targetName,
          targetMemberId: res.targetMemberId,
          targetBusy: res.targetBusy,
          targetMuted: res.targetMuted,
          task: res.task,
          idleCandidates: res.idleCandidates,
        },
      };
    }

    if (name === "group_task_delegate") {
      if (!this.#delegator) throw new Error("Background delegation is unavailable in this server configuration.");
      const leader = room ? getRoomLeader(room) : null;
      if (leader && callerMember && callerMember.memberId !== leader.memberId) {
        throw new Error(`Only the group leader (${leader.displayName}) can delegate background tasks in this room.`);
      }
      const actor = callerMember ? formatMemberLabel(callerMember) : "agent";
      if (args.action === "stop") {
        const stopped = [];
        for (const selector of Array.isArray(args.tasks) ? args.tasks : []) {
          stopped.push(await this.#delegator.cancel({ scopeId, task: selector, actor }));
        }
        return {
          text: stopped
            .map(({ task, cancelled }) =>
              cancelled
                ? `Stopped background task #${task.shortId} "${task.title}".`
                : `Task #${task.shortId} was not running in the background (status: ${task.status}).`,
            )
            .join("\n"),
          structured: { scopeId, tasks: stopped.map(({ task }) => task) },
        };
      }
      const { board, tasks } = await this.#delegator.start({
        scopeId,
        tasks: args.tasks,
        readOnly: args.readOnly === true,
        message: typeof args.message === "string" ? args.message : null,
        actor,
      });
      return {
        text: [
          `Queued ${tasks.length} background task(s): ${tasks.map((task) => `#${task.shortId}`).join(", ")} (board v${board.boardVersion}).`,
          "End your turn now; do not poll. The board wakes the leader once when they have finished.",
        ].join("\n"),
        structured: {
          scopeId,
          boardVersion: board.boardVersion,
          tasks: tasks.map((task) => ({ id: task.id, shortId: task.shortId, title: task.title })),
        },
      };
    }

    if (name === "group_task_update") {
      const actor =
        typeof args.actor === "string" && stripLeadingAt(args.actor)
          ? resolveActorDisplay(args.actor, room)
          : callerMember
            ? formatMemberLabel(callerMember)
            : "agent";

      // Structured handoff flow (reuses shared handoffTask service when `handoff: true`)
      if (args.handoff === true && this.#handoffTask) {
        const res = await this.#handoffTask({
          scopeId,
          taskSelector: args.task,
          toAssignee: typeof args.assignee === "string" ? args.assignee : null,
          roleGroupId: args.roleGroup !== undefined ? args.roleGroup : undefined,
          reason: typeof args.handoffReason === "string" ? args.handoffReason : null,
          note: typeof args.handoffNote === "string" ? args.handoffNote : null,
          action:
            args.handoffAction === "queue" || args.handoffAction === "background"
              ? args.handoffAction
              : "wake",
          actor,
        });
        const lines = [
          `Handed off task #${res.task.shortId} "${res.task.title}" from ${res.fromName ?? "unassigned"} to ${res.toName} (reason: ${res.reason}, board v${res.board.boardVersion}).`,
        ];
        if (res.stoppedBackground) {
          lines.push("Stopped the previous active background run before reassigning.");
        }
        if (res.wake.backgroundStarted) {
          lines.push(`Queued a new background delegation run for ${res.toName} with the handoff context.`);
        } else if (res.wake.sent) {
          lines.push(`Woke ${res.toName} in Group Chat with the structured handoff packet (msg #${res.wake.seq ?? "?"}).`);
        } else if (res.wake.blockedByLocalCli) {
          lines.push(
            `Board reassigned to ${res.toName}, but CodexHost v0.65+ blocked local-cli group posting. Mention ${res.toName} directly in Group Chat with the handoff summary below:`,
            "",
            res.packet.text,
          );
        } else if (res.wake.queued) {
          lines.push(`Queued for ${res.toName} to auto-dispatch once idle.`);
        }
        return {
          text: lines.join("\n"),
          structured: {
            scopeId,
            boardVersion: res.board.boardVersion,
            handedOff: true,
            fromName: res.fromName,
            toName: res.toName,
            toMemberId: res.toMemberId,
            reason: res.reason,
            task: res.task,
            wake: res.wake,
            handoffPacket: res.packet.text,
          },
        };
      }

      const patch = { ...args };
      if (args.roleGroup !== undefined) {
        if (args.roleGroup === null || String(args.roleGroup).trim() === "") {
          patch.roleGroupId = null;
        } else {
          const curBoard = await this.#store.getBoard(scopeId);
          const groups = room ? resolveRoleGroups(room, curBoard) : [];
          const resolvedGroup = resolveRoleGroupRef(groups, String(args.roleGroup).trim());
          patch.roleGroupId = resolvedGroup ? resolvedGroup.id : String(args.roleGroup).trim();
        }
      }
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
      patch.actor = actor;
      const { board, task, changed, newlyUnblocked } = await this.#store.updateTask(
        scopeId,
        args.task,
        patch,
      );

      if (autoCollabEnabled && changed && this.#dispatcher) {
        void this.#dispatcher.syncWatcher().catch(() => undefined);
        if (newlyUnblocked.some((u) => u.dispatchState === "queued")) {
          void this.#dispatcher.sweepOnce().catch(() => undefined);
        }
      }

      const notes = [];
      if (newlyUnblocked.length > 0) {
        const unlockedStr = newlyUnblocked
          .map((u) => {
            const { name, member } = resolveTaskAssigneeDisplay(u, room);
            const stateHint =
              member?.runtimeState === "running"
                ? ", working"
                : member?.runtimeState === "waiting"
                  ? ", waiting"
                  : autoCollabEnabled && u.dispatchState === "queued"
                    ? ", auto-dispatch queued"
                    : "";
            return `#${u.shortId} "${u.title}"${name ? ` (${name}${stateHint})` : ""}`;
          })
          .join(", ");
        notes.push(`Newly unblocked downstream tasks ready to start: ${unlockedStr}.`);
      }

      let nextClaimableForActor = [];
      let unassignedReady = [];
      if (autoCollabEnabled && changed && (task.status === "done" || task.status === "cancelled")) {
        const actorMember =
          callerMember ??
          (room && task.assigneeMemberId
            ? room.members.find((m) => m.memberId === task.assigneeMemberId && m.status !== "removed") ?? null
            : room && patch.actor
              ? resolveMemberRef(room, patch.actor)
              : null);
        if (actorMember) {
          const nextQueue = findClaimableTasksForMember(board.tasks, actorMember, room);
          nextClaimableForActor = nextQueue.assignedReady;
          unassignedReady = nextQueue.unassignedReady;
          if (nextClaimableForActor.length > 0) {
            const listStr = nextClaimableForActor
              .slice(0, 5)
              .map(
                (t) =>
                  `#${t.shortId}${t.priority === "high" ? " [HIGH]" : ""}${t.dispatchState === "queued" ? " [queued]" : ""} "${t.title}"`,
              )
              .join(", ");
            notes.push(
              `Next ready task(s) assigned to ${actorMember.displayName} waiting on the board: ${listStr}. Call group_task_claim to pick up the next one!`,
            );
          } else if (unassignedReady.length > 0) {
            notes.push(
              `No more assigned tasks for ${actorMember.displayName}; ${unassignedReady.length} unassigned pool task(s) are ready on the board.`,
            );
          }
        }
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
          nextClaimableForActor,
          unassignedReadyCount: unassignedReady.length,
        },
      };
    }

    if (name === "group_task_delete") {
      const { board, deleted } = await this.#store.deleteTask(scopeId, args.task, args.expectedRevision);
      if (this.#dispatcher) {
        void this.#dispatcher.syncWatcher().catch(() => undefined);
      }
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
          const autoCollabEnabled = Boolean(this.#isAutoCollabEnabled());
          const instructions = autoCollabEnabled
            ? "Shared Task Board MCP for CodexHost Multi-Harness Group Chats (Auto-Dispatch Collaboration Mode: ON). " +
              "Identify your room via roomId, roomTitle (from <codexhost_group room='...'>), threadId, or cwd. " +
              "Call group_room_context before acting to see Leader Mode rules, live working/waiting/idle teammates, and your ready/queued tasks. " +
              "When assigning work to a teammate who is currently working/waiting and cannot claim right away, create with dispatch='queue' or call group_task_dispatch(mode='auto') to hold it in the board queue for automatic @dispatch once they become idle. " +
              "Members should call group_task_claim to atomically claim ready work and check nextClaimableForActor returned by group_task_update(status='done'). " +
              "Never add '@' before teammate names in status summaries or board quotes (only write '@Name' when actively handing off the next step); in Leader Mode, non-leader members only @mention the leader; output [[NO_REPLY]] when a board update needs no group chat message."
            : "Shared Task Board MCP for CodexHost Multi-Harness Group Chats (Manual Collaboration Mode). " +
              "Identify your room via roomId, roomTitle (from <codexhost_group room='...'>), threadId, or cwd. " +
              "Call group_room_context before acting to check Leader Mode rules, live teammate states, and current tasks; keep ownership, priority, blockedBy dependencies, blockers, and deliverable paths (addArtifacts) on the board instead of posting long logs in chat. " +
              "Never add '@' before teammate names in status summaries or board quotes (only write '@Name' when actively handing off the next step); in Leader Mode, non-leader members only @mention the leader; output [[NO_REPLY]] when a board update needs no group chat message.";
          return {
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion,
              capabilities: {
                tools: { listChanged: true },
                resources: { subscribe: false, listChanged: false },
              },
              serverInfo: SERVER_INFO,
              instructions,
            },
          };
        }
        case "ping":
          return { jsonrpc: "2.0", id, result: {} };
        case "tools/list":
          return {
            jsonrpc: "2.0",
            id,
            result: {
              tools: getMcpToolDefinitions(Boolean(this.#isAutoCollabEnabled()), this.#isBackgroundEnabled()),
            },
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
