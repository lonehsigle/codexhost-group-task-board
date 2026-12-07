import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { formatMemberLabel, getRoomLeader, resolveMemberRef } from "./rooms.mjs";

export const TASK_STATUSES = ["todo", "in_progress", "blocked", "done", "cancelled"];
export const TASK_PRIORITIES = ["high", "normal", "low"];
export const MAX_TASKS_PER_BOARD = 200;
export const MAX_TITLE_LENGTH = 200;
export const MAX_NOTE_LENGTH = 500;
export const MAX_DETAIL_LENGTH = 8_000;
export const MAX_ARTIFACTS = 12;
export const MAX_BLOCKED_BY = 10;
export const MAX_BLOCKED_BY_TEXT_LENGTH = 200;
export const MAX_ARTIFACT_PATH_LENGTH = 4_096;
export const MAX_ARTIFACT_LABEL_LENGTH = 120;

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif", "ico"]);
const VIDEO_EXTS = new Set(["mp4", "webm", "mov", "m4v", "ogv", "mkv"]);
const AUDIO_EXTS = new Set(["mp3", "wav", "ogg", "m4a", "flac", "aac", "opus"]);

/** Recursively strip undefined / non-finite values so Host IPC JSON serializer never throws. */
export function toJsonSafe(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) {
    return value.map((item) => toJsonSafe(item));
  }
  if (typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined || typeof item === "function" || typeof item === "symbol") continue;
      if (typeof item === "number" && !Number.isFinite(item)) continue;
      out[key] = toJsonSafe(item);
    }
    return out;
  }
  return String(value);
}

/** Strip leading `@` prefixes from display names so briefs/reports never trigger accidental mentions. */
export function stripLeadingAt(label) {
  if (typeof label !== "string") return "";
  return label.trim().replace(/^@+/u, "").trim();
}

export function inferArtifactKind(rawPath) {
  const clean = String(rawPath ?? "")
    .trim()
    .replace(/[?#].*$/u, "");
  const dot = clean.lastIndexOf(".");
  const slash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  if (dot <= slash + 1) return "file";
  const ext = clean.slice(dot + 1).toLowerCase();
  if (IMAGE_EXTS.has(ext)) return "image";
  if (VIDEO_EXTS.has(ext)) return "video";
  if (AUDIO_EXTS.has(ext)) return "audio";
  return "file";
}

function normalizeArtifactInput(entry) {
  if (typeof entry === "string") {
    const trimmed = entry.trim();
    if (!trimmed) return null;
    const pipeIdx = trimmed.indexOf("|");
    if (pipeIdx > 0 && pipeIdx < trimmed.length - 1) {
      const label = trimmed.slice(0, pipeIdx).trim().slice(0, MAX_ARTIFACT_LABEL_LENGTH);
      const artifactPath = trimmed.slice(pipeIdx + 1).trim();
      if (!artifactPath || artifactPath.length > MAX_ARTIFACT_PATH_LENGTH) return null;
      return {
        path: artifactPath,
        label: label || null,
        kind: inferArtifactKind(artifactPath),
      };
    }
    if (trimmed.length > MAX_ARTIFACT_PATH_LENGTH) return null;
    return {
      path: trimmed,
      label: null,
      kind: inferArtifactKind(trimmed),
    };
  }
  if (!entry || typeof entry !== "object") return null;
  const artifactPath = typeof entry.path === "string" ? entry.path.trim() : "";
  if (!artifactPath || artifactPath.length > MAX_ARTIFACT_PATH_LENGTH) return null;
  const label =
    typeof entry.label === "string" && entry.label.trim()
      ? entry.label.trim().slice(0, MAX_ARTIFACT_LABEL_LENGTH)
      : null;
  const kind =
    entry.kind === "image" ||
    entry.kind === "video" ||
    entry.kind === "audio" ||
    entry.kind === "file"
      ? entry.kind
      : inferArtifactKind(artifactPath);
  return { path: artifactPath, label, kind };
}

export function normalizeArtifactsList(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const item = normalizeArtifactInput(raw);
    if (!item) continue;
    if (seen.has(item.path)) continue;
    seen.add(item.path);
    out.push(item);
    if (out.length >= MAX_ARTIFACTS) break;
  }
  return out;
}

export function normalizeBlockedByList(list, selfShortId = null) {
  if (!Array.isArray(list)) return [];
  const seenKeys = new Set();
  const out = [];
  for (const raw of list) {
    let item = null;
    if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) {
      if (raw !== selfShortId) item = raw;
    } else if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const shortMatch = /^#?(\d+)$/u.exec(trimmed);
      if (shortMatch) {
        const parsed = Number.parseInt(shortMatch[1], 10);
        if (Number.isInteger(parsed) && parsed > 0 && parsed !== selfShortId) {
          item = parsed;
        }
      } else {
        item = trimmed.slice(0, MAX_BLOCKED_BY_TEXT_LENGTH);
      }
    }
    if (item === null) continue;
    const key = typeof item === "number" ? `n:${item}` : `s:${item.toLowerCase()}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    out.push(item);
    if (out.length >= MAX_BLOCKED_BY) break;
  }
  return out;
}

function normalizePriority(raw, fallback = "normal") {
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (typeof raw !== "string") {
    throw new Error(`Invalid priority "${String(raw)}". Expected one of: ${TASK_PRIORITIES.join(", ")}`);
  }
  const lower = raw.trim().toLowerCase();
  if (!TASK_PRIORITIES.includes(lower)) {
    throw new Error(`Invalid priority "${String(raw)}". Expected one of: ${TASK_PRIORITIES.join(", ")}`);
  }
  return lower;
}

function validateScopeId(scopeId) {
  if (typeof scopeId !== "string") throw new Error("scopeId must be a non-empty string");
  const trimmed = scopeId.trim();
  if (!trimmed || trimmed.length > 160 || /[\x00-\x1f\x7f]/u.test(trimmed)) {
    throw new Error("Invalid scopeId");
  }
  return trimmed;
}

function scopeFileName(scopeId) {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(scopeId)) {
    return `${scopeId.toLowerCase()}.json`;
  }
  const safePrefix = scopeId
    .replace(/[^a-zA-Z0-9._-]+/gu, "_")
    .replace(/^[._-]+|[._-]+$/gu, "")
    .slice(0, 48);
  const digest = createHash("sha256").update(scopeId).digest("hex").slice(0, 16);
  return `${safePrefix || "scope"}-${digest}.json`;
}

async function atomicWriteJson(filePath, data) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp-${randomUUID()}`;
  const text = `${JSON.stringify(toJsonSafe(data), null, 2)}\n`;
  const handle = await open(tempPath, "wx", 0o600);
  try {
    try {
      await handle.writeFile(text, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

function emptyBoard(scopeId) {
  return {
    version: 1,
    scopeId,
    boardVersion: 0,
    nextShortId: 1,
    updatedAt: null,
    tasks: [],
  };
}

function sanitizeStoredTask(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : randomUUID();
  const shortId = Number.isInteger(raw.shortId) && raw.shortId > 0 ? raw.shortId : 1;
  const title = typeof raw.title === "string" ? raw.title.trim().slice(0, MAX_TITLE_LENGTH) : "";
  if (!title) return null;
  const status = TASK_STATUSES.includes(raw.status) ? raw.status : "todo";
  const priority = TASK_PRIORITIES.includes(raw.priority) ? raw.priority : "normal";
  const createdAt =
    typeof raw.createdAt === "string" && raw.createdAt ? raw.createdAt : new Date().toISOString();
  const updatedAt = typeof raw.updatedAt === "string" && raw.updatedAt ? raw.updatedAt : createdAt;
  const createdBy =
    typeof raw.createdBy === "string" && raw.createdBy.trim() ? raw.createdBy.trim() : "human";
  return {
    id,
    shortId,
    title,
    status,
    priority,
    blockedBy: normalizeBlockedByList(raw.blockedBy, shortId),
    assignee: typeof raw.assignee === "string" && raw.assignee.trim() ? raw.assignee.trim() : null,
    assigneeMemberId:
      typeof raw.assigneeMemberId === "string" && raw.assigneeMemberId.trim()
        ? raw.assigneeMemberId.trim()
        : null,
    createdBy,
    assignedBy:
      typeof raw.assignedBy === "string" && raw.assignedBy.trim() ? raw.assignedBy.trim() : null,
    updatedBy:
      typeof raw.updatedBy === "string" && raw.updatedBy.trim() ? raw.updatedBy.trim() : createdBy,
    needsHuman: raw.needsHuman === true,
    progressNote:
      typeof raw.progressNote === "string" && raw.progressNote.trim()
        ? raw.progressNote.trim().slice(0, MAX_NOTE_LENGTH)
        : null,
    detail:
      typeof raw.detail === "string" && raw.detail.trim()
        ? raw.detail.trim().slice(0, MAX_DETAIL_LENGTH)
        : null,
    artifacts: normalizeArtifactsList(raw.artifacts),
    sourceMessageSeq:
      Number.isInteger(raw.sourceMessageSeq) && raw.sourceMessageSeq > 0
        ? raw.sourceMessageSeq
        : null,
    createdAt,
    updatedAt,
    completedAt: typeof raw.completedAt === "string" && raw.completedAt ? raw.completedAt : null,
  };
}

function normalizeStatus(raw, fallback = "todo") {
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (typeof raw !== "string" || !TASK_STATUSES.includes(raw)) {
    throw new Error(`Invalid status "${String(raw)}". Expected one of: ${TASK_STATUSES.join(", ")}`);
  }
  return raw;
}

function resolveTaskIndex(tasks, selector) {
  if (typeof selector === "number" && Number.isInteger(selector) && selector > 0) {
    return tasks.findIndex((item) => item.shortId === selector);
  }
  if (typeof selector !== "string") return -1;
  const trimmed = selector.trim();
  if (!trimmed) return -1;
  const byId = tasks.findIndex((item) => item.id === trimmed);
  if (byId !== -1) return byId;
  const shortMatch = /^#?(\d+)$/u.exec(trimmed);
  if (shortMatch) {
    const shortId = Number.parseInt(shortMatch[1], 10);
    return tasks.findIndex((item) => item.shortId === shortId);
  }
  return -1;
}

/** Resolve live member display info for a task (tracks displayName renames & strips `@`). */
export function resolveTaskAssigneeDisplay(task, room = null) {
  let member = null;
  if (room) {
    if (task.assigneeMemberId) {
      member = room.members.find((m) => m.memberId === task.assigneeMemberId) ?? null;
    }
    if (!member && task.assignee) {
      member = resolveMemberRef(room, task.assignee);
    }
  }
  const name = member
    ? formatMemberLabel(member)
    : task.assignee
      ? stripLeadingAt(task.assignee)
      : null;
  return { name, member };
}

/** Resolve plain display name for any actor string (never emits `@`). */
export function resolveActorDisplay(actor, room = null) {
  if (!actor || typeof actor !== "string") return "";
  if (room) {
    const member = resolveMemberRef(room, actor);
    if (member) return formatMemberLabel(member) ?? stripLeadingAt(actor);
  }
  return stripLeadingAt(actor);
}

/** Compute dependency readiness for a task relative to all tasks on the board. */
export function computeTaskDependencyState(task, tasksByShortId) {
  const deps = Array.isArray(task.blockedBy) ? task.blockedBy : [];
  if (deps.length === 0) {
    return { hasDeps: false, pendingDeps: [], resolvedDeps: [], textDeps: [], ready: true };
  }
  const pendingDeps = [];
  const resolvedDeps = [];
  const textDeps = [];
  for (const dep of deps) {
    if (typeof dep === "number") {
      const depTask = tasksByShortId.get(dep);
      if (!depTask || depTask.status === "done" || depTask.status === "cancelled") {
        resolvedDeps.push(dep);
      } else {
        pendingDeps.push(dep);
      }
    } else if (typeof dep === "string" && dep.trim()) {
      textDeps.push(dep.trim());
    }
  }
  return {
    hasDeps: pendingDeps.length > 0 || resolvedDeps.length > 0 || textDeps.length > 0,
    pendingDeps,
    resolvedDeps,
    textDeps,
    ready: pendingDeps.length === 0 && textDeps.length === 0,
  };
}

/** Find open downstream tasks whose dependencies just became fully satisfied when `completedShortId` finished. */
export function findNewlyUnblockedTasks(tasks, completedShortId) {
  const byShortId = new Map(tasks.map((t) => [t.shortId, t]));
  const unblocked = [];
  for (const task of tasks) {
    if (task.status === "done" || task.status === "cancelled") continue;
    if (!Array.isArray(task.blockedBy) || !task.blockedBy.includes(completedShortId)) continue;
    const depState = computeTaskDependencyState(task, byShortId);
    if (depState.ready) {
      unblocked.push(task);
    }
  }
  return unblocked;
}

export function summarizeBoardCounts(tasks) {
  let todo = 0;
  let inProgress = 0;
  let blocked = 0;
  let done = 0;
  let cancelled = 0;
  let needsHuman = 0;
  let highPriorityOpen = 0;
  for (const task of tasks) {
    if (task.status === "todo") todo++;
    else if (task.status === "in_progress") inProgress++;
    else if (task.status === "blocked") blocked++;
    else if (task.status === "done") done++;
    else if (task.status === "cancelled") cancelled++;
    const isOpen = task.status !== "done" && task.status !== "cancelled";
    if (isOpen && task.needsHuman) needsHuman++;
    if (isOpen && task.priority === "high") highPriorityOpen++;
  }
  return {
    total: tasks.length,
    open: todo + inProgress + blocked,
    todo,
    inProgress,
    blocked,
    done,
    cancelled,
    needsHuman,
    highPriorityOpen,
  };
}

/**
 * Format a compact, `@`-free Markdown status brief suitable for CodexHost Group Chat
 * (never emits leading `@` before member names so pasting into group chat cannot trigger
 * accidental teammate wakeups).
 */
export function formatBoardMarkdownBrief(board, room = null, options = {}) {
  const compact = options.compact === true;
  const counts = summarizeBoardCounts(board.tasks);
  const depSourceTasks = Array.isArray(options.allTasks) ? options.allTasks : board.tasks;
  const byShortId = new Map(depSourceTasks.map((t) => [t.shortId, t]));
  const leader = room ? getRoomLeader(room) : null;
  const title = room ? `${room.title} (${room.roomId})` : board.scopeId;

  const modeTags = [];
  if (leader) {
    modeTags.push(`Leader: ${formatMemberLabel(leader)}${leader.status === "muted" ? " [muted]" : ""}`);
  }
  if (room?.relayPaused) {
    modeTags.push("RELAY PAUSED");
  }
  const modeSegment = modeTags.length > 0 ? ` [${modeTags.join(" · ")}]` : "";
  const header = `### Task Board: ${title}${modeSegment} · v${board.boardVersion} (${counts.inProgress} in_progress, ${counts.blocked} blocked, ${counts.todo} todo, ${counts.done} done${counts.needsHuman > 0 ? `, ${counts.needsHuman} needs_human` : ""})`;
  if (board.tasks.length === 0) {
    return `${header}\n_(No tasks yet)_`;
  }

  const formatLine = (task) => {
    const parts = [`- **#${task.shortId}** [${task.status}]`];
    if (task.priority === "high" && task.status !== "done" && task.status !== "cancelled") {
      parts.push("`HIGH`");
    }
    if (task.needsHuman && task.status !== "done" && task.status !== "cancelled") {
      parts.push("`NEEDS_HUMAN`");
    }
    parts.push(task.title);

    const { name: assigneeName, member } = resolveTaskAssigneeDisplay(task, room);
    if (assigneeName) {
      const assignerName = task.assignedBy ? resolveActorDisplay(task.assignedBy, room) : "";
      const handoff =
        assignerName && assignerName.toLowerCase() !== assigneeName.toLowerCase()
          ? `${assignerName} -> ${assigneeName}`
          : assigneeName;
      const memberFlags = [];
      if (member?.isLeader) memberFlags.push("leader");
      if (member?.status === "muted") memberFlags.push("muted");
      else if (member?.status === "removed") memberFlags.push("removed");
      if (member?.runtimeState === "running") memberFlags.push("working");
      else if (member?.runtimeState === "waiting") memberFlags.push("waiting_human");
      parts.push(`(${handoff}${memberFlags.length > 0 ? `, ${memberFlags.join("/")}` : ""})`);
    }

    const depState = computeTaskDependencyState(task, byShortId);
    if (depState.hasDeps && task.status !== "done" && task.status !== "cancelled") {
      const waitTokens = [
        ...depState.pendingDeps.map((n) => `#${n}`),
        ...depState.textDeps,
      ];
      if (waitTokens.length > 0) {
        parts.push(`[waits ${waitTokens.join("; ")}]`);
      } else {
        parts.push("[deps ready]");
      }
    }

    if (!compact && task.progressNote) {
      parts.push(`— ${task.progressNote}`);
    }
    if (task.sourceMessageSeq) parts.push(`[msg #${task.sourceMessageSeq}]`);
    if (!compact) {
      const meta = [];
      if (task.detail) meta.push("detail");
      if (task.artifacts.length > 0) meta.push(`artifacts:${task.artifacts.length}`);
      if (meta.length > 0) parts.push(`(${meta.join(", ")})`);
    }
    return parts.join(" ");
  };

  const sections = [header];
  const active = board.tasks.filter(
    (t) => t.status === "blocked" || t.status === "in_progress" || t.status === "todo",
  );
  const rank = (t) => {
    if (t.needsHuman) return 0;
    if (t.status === "blocked") return 1;
    if (t.status === "in_progress" && t.priority === "high") return 2;
    if (t.status === "in_progress") return 3;
    if (t.priority === "high") return 4;
    if (t.priority === "low") return 6;
    return 5;
  };
  active.sort((a, b) => rank(a) - rank(b) || a.shortId - b.shortId);
  if (active.length > 0) {
    sections.push("", "**Active / Open**", ...active.map(formatLine));
  }
  const recentLimit = compact ? 3 : 5;
  const recentDone = board.tasks
    .filter((t) => t.status === "done" || t.status === "cancelled")
    .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
    .slice(0, recentLimit);
  if (recentDone.length > 0) {
    sections.push("", `**Recent Completed (latest ${recentLimit})**`, ...recentDone.map(formatLine));
  }
  return sections.join("\n");
}

/** Per-scope atomic JSON task board store with serialized write queues. */
export class TaskBoardStore {
  #boardsDir;
  #locks = new Map();

  constructor(extensionDataDir) {
    this.#boardsDir = path.join(extensionDataDir, "boards");
  }

  get boardsDir() {
    return this.#boardsDir;
  }

  #withLock(scopeId, fn) {
    const prev = this.#locks.get(scopeId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.#locks.set(scopeId, settled);
    settled.finally(() => {
      if (this.#locks.get(scopeId) === settled) this.#locks.delete(scopeId);
    });
    return run;
  }

  #filePath(scopeId) {
    return path.join(this.#boardsDir, scopeFileName(scopeId));
  }

  async #readUnlocked(scopeId) {
    const file = this.#filePath(scopeId);
    let text;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if (error && typeof error === "object" && error.code === "ENOENT") {
        return emptyBoard(scopeId);
      }
      throw error;
    }
    try {
      const parsed = JSON.parse(text);
      const tasks = Array.isArray(parsed.tasks)
        ? parsed.tasks.map(sanitizeStoredTask).filter((item) => item !== null)
        : [];
      const maxShortId = tasks.reduce((max, item) => Math.max(max, item.shortId), 0);
      return {
        version: 1,
        scopeId: typeof parsed.scopeId === "string" && parsed.scopeId ? parsed.scopeId : scopeId,
        boardVersion:
          Number.isInteger(parsed.boardVersion) && parsed.boardVersion >= 0
            ? parsed.boardVersion
            : 0,
        nextShortId: Math.max(
          Number.isInteger(parsed.nextShortId) && parsed.nextShortId > 0 ? parsed.nextShortId : 1,
          maxShortId + 1,
        ),
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null,
        tasks,
      };
    } catch {
      return emptyBoard(scopeId);
    }
  }

  async getBoard(rawScopeId) {
    const scopeId = validateScopeId(rawScopeId);
    return this.#withLock(scopeId, () => this.#readUnlocked(scopeId));
  }

  async listAllBoards() {
    let names;
    try {
      names = await readdir(this.#boardsDir);
    } catch (error) {
      if (error && typeof error === "object" && error.code === "ENOENT") return [];
      throw error;
    }
    const jsonFiles = names.filter((name) => name.endsWith(".json") && !name.includes(".tmp-"));
    const boards = (
      await Promise.all(
        jsonFiles.map(async (name) => {
          try {
            const text = await readFile(path.join(this.#boardsDir, name), "utf8");
            const parsed = JSON.parse(text);
            const scopeId =
              typeof parsed.scopeId === "string" && parsed.scopeId
                ? parsed.scopeId
                : name.slice(0, -".json".length);
            const tasks = Array.isArray(parsed.tasks)
              ? parsed.tasks.map(sanitizeStoredTask).filter((item) => item !== null)
              : [];
            return {
              version: 1,
              scopeId,
              boardVersion:
                Number.isInteger(parsed.boardVersion) && parsed.boardVersion >= 0
                  ? parsed.boardVersion
                  : 0,
              nextShortId:
                Number.isInteger(parsed.nextShortId) && parsed.nextShortId > 0
                  ? parsed.nextShortId
                  : tasks.length + 1,
              updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null,
              tasks,
            };
          } catch {
            return null;
          }
        }),
      )
    ).filter((b) => b !== null);
    return boards;
  }

  async getTask(rawScopeId, selector) {
    const board = await this.getBoard(rawScopeId);
    const idx = resolveTaskIndex(board.tasks, selector);
    if (idx === -1) return null;
    return { boardVersion: board.boardVersion, board, task: board.tasks[idx] };
  }

  async createTask(rawScopeId, input) {
    const scopeId = validateScopeId(rawScopeId);
    if (!input || typeof input !== "object") throw new Error("Task payload is required");
    const title = typeof input.title === "string" ? input.title.trim() : "";
    if (!title) throw new Error("Task title is required");
    if (title.length > MAX_TITLE_LENGTH) {
      throw new Error(`Task title must be at most ${MAX_TITLE_LENGTH} characters`);
    }
    const status = normalizeStatus(input.status, "todo");
    const priority = normalizePriority(input.priority, "normal");
    const progressNote =
      typeof input.progressNote === "string" && input.progressNote.trim()
        ? input.progressNote.trim().slice(0, MAX_NOTE_LENGTH)
        : null;
    const detail =
      typeof input.detail === "string" && input.detail.trim()
        ? input.detail.trim().slice(0, MAX_DETAIL_LENGTH)
        : null;
    const artifacts = normalizeArtifactsList(input.artifacts);
    const assignee =
      typeof input.assignee === "string" && stripLeadingAt(input.assignee)
        ? stripLeadingAt(input.assignee)
        : null;
    const assigneeMemberId =
      typeof input.assigneeMemberId === "string" && input.assigneeMemberId.trim()
        ? input.assigneeMemberId.trim()
        : null;
    const actor =
      typeof input.actor === "string" && stripLeadingAt(input.actor)
        ? stripLeadingAt(input.actor)
        : "human";
    const sourceMessageSeq =
      Number.isInteger(input.sourceMessageSeq) && input.sourceMessageSeq > 0
        ? input.sourceMessageSeq
        : null;

    return this.#withLock(scopeId, async () => {
      const board = await this.#readUnlocked(scopeId);
      if (board.tasks.length >= MAX_TASKS_PER_BOARD) {
        throw new Error(`Board reached the ${MAX_TASKS_PER_BOARD}-task limit`);
      }
      const now = new Date().toISOString();
      const shortId = board.nextShortId;
      const blockedBy = normalizeBlockedByList(input.blockedBy, shortId);
      const task = {
        id: randomUUID(),
        shortId,
        title,
        status,
        priority,
        blockedBy,
        assignee,
        assigneeMemberId,
        createdBy: actor,
        assignedBy: assignee ? actor : null,
        updatedBy: actor,
        needsHuman:
          status === "done" || status === "cancelled" ? false : input.needsHuman === true,
        progressNote,
        detail,
        artifacts,
        sourceMessageSeq,
        createdAt: now,
        updatedAt: now,
        completedAt: status === "done" ? now : null,
      };
      board.nextShortId += 1;
      board.boardVersion += 1;
      board.updatedAt = now;
      board.tasks.push(task);
      await atomicWriteJson(this.#filePath(scopeId), board);
      return { board, task };
    });
  }

  async updateTask(rawScopeId, selector, patch) {
    const scopeId = validateScopeId(rawScopeId);
    if (!patch || typeof patch !== "object") throw new Error("Update patch is required");

    return this.#withLock(scopeId, async () => {
      const board = await this.#readUnlocked(scopeId);
      const idx = resolveTaskIndex(board.tasks, selector);
      if (idx === -1) throw new Error(`Task not found: ${String(selector)}`);
      const current = board.tasks[idx];
      const next = {
        ...current,
        artifacts: [...current.artifacts],
        blockedBy: [...(current.blockedBy ?? [])],
      };
      const actor =
        typeof patch.actor === "string" && stripLeadingAt(patch.actor)
          ? stripLeadingAt(patch.actor)
          : "human";
      let changed = false;
      const wasDone = current.status === "done";

      if (patch.title !== undefined) {
        const title = typeof patch.title === "string" ? patch.title.trim() : "";
        if (!title) throw new Error("Task title cannot be empty");
        if (title.length > MAX_TITLE_LENGTH) {
          throw new Error(`Task title must be at most ${MAX_TITLE_LENGTH} characters`);
        }
        if (title !== next.title) {
          next.title = title;
          changed = true;
        }
      }

      if (patch.status !== undefined) {
        const status = normalizeStatus(patch.status);
        if (status !== next.status) {
          next.status = status;
          next.completedAt = status === "done" ? new Date().toISOString() : null;
          if (status === "done" || status === "cancelled") {
            next.needsHuman = false;
          }
          changed = true;
        }
      }

      if (patch.priority !== undefined) {
        const priority = normalizePriority(patch.priority, next.priority);
        if (priority !== next.priority) {
          next.priority = priority;
          changed = true;
        }
      }

      if (patch.blockedBy !== undefined) {
        const nextBlockedBy =
          patch.blockedBy === null ? [] : normalizeBlockedByList(patch.blockedBy, next.shortId);
        const same =
          nextBlockedBy.length === next.blockedBy.length &&
          nextBlockedBy.every((val, i) => val === next.blockedBy[i]);
        if (!same) {
          next.blockedBy = nextBlockedBy;
          changed = true;
        }
      }

      if (patch.assignee !== undefined) {
        const rawAssignee =
          patch.assignee === null ||
          (typeof patch.assignee === "string" &&
            (stripLeadingAt(patch.assignee) === "" ||
              stripLeadingAt(patch.assignee).toLowerCase() === "none"))
            ? null
            : stripLeadingAt(String(patch.assignee));
        const rawMemberId =
          rawAssignee === null
            ? null
            : typeof patch.assigneeMemberId === "string" && patch.assigneeMemberId.trim()
              ? patch.assigneeMemberId.trim()
              : null;
        if (rawAssignee !== next.assignee || rawMemberId !== next.assigneeMemberId) {
          next.assignee = rawAssignee;
          next.assigneeMemberId = rawMemberId;
          next.assignedBy = rawAssignee ? actor : null;
          changed = true;
        }
      }

      if (patch.needsHuman !== undefined) {
        const isTerminal = next.status === "done" || next.status === "cancelled";
        const flag = isTerminal ? false : patch.needsHuman === true;
        if (flag !== next.needsHuman) {
          next.needsHuman = flag;
          changed = true;
        }
      }

      if (patch.progressNote !== undefined) {
        const note =
          patch.progressNote === null || String(patch.progressNote).trim() === ""
            ? null
            : String(patch.progressNote).trim().slice(0, MAX_NOTE_LENGTH);
        if (note !== next.progressNote) {
          next.progressNote = note;
          changed = true;
        }
      }

      if (patch.detail !== undefined) {
        const detail =
          patch.detail === null || String(patch.detail).trim() === ""
            ? null
            : String(patch.detail).trim().slice(0, MAX_DETAIL_LENGTH);
        if (detail !== next.detail) {
          next.detail = detail;
          changed = true;
        }
      }

      if (patch.sourceMessageSeq !== undefined) {
        const seq =
          patch.sourceMessageSeq === null
            ? null
            : Number.isInteger(patch.sourceMessageSeq) && patch.sourceMessageSeq > 0
              ? patch.sourceMessageSeq
              : null;
        if (seq !== next.sourceMessageSeq) {
          next.sourceMessageSeq = seq;
          changed = true;
        }
      }

      if (Array.isArray(patch.artifacts)) {
        next.artifacts = normalizeArtifactsList(patch.artifacts);
        changed = true;
      } else {
        if (Array.isArray(patch.removeArtifactPaths) && patch.removeArtifactPaths.length > 0) {
          const removeSet = new Set(
            patch.removeArtifactPaths.map((p) => String(p ?? "").trim()).filter(Boolean),
          );
          const filtered = next.artifacts.filter((item) => !removeSet.has(item.path));
          if (filtered.length !== next.artifacts.length) {
            next.artifacts = filtered;
            changed = true;
          }
        }
        if (Array.isArray(patch.addArtifacts) && patch.addArtifacts.length > 0) {
          const merged = normalizeArtifactsList([...next.artifacts, ...patch.addArtifacts]);
          if (merged.length !== next.artifacts.length) {
            next.artifacts = merged;
            changed = true;
          }
        }
      }

      if (!changed) {
        return { board, task: current, changed: false, newlyUnblocked: [] };
      }
      const now = new Date().toISOString();
      next.updatedAt = now;
      next.updatedBy = actor;
      board.tasks[idx] = next;
      board.boardVersion += 1;
      board.updatedAt = now;
      await atomicWriteJson(this.#filePath(scopeId), board);
      const newlyUnblocked =
        !wasDone && next.status === "done"
          ? findNewlyUnblockedTasks(board.tasks, next.shortId)
          : [];
      return { board, task: next, changed: true, newlyUnblocked };
    });
  }

  async deleteTask(rawScopeId, selector) {
    const scopeId = validateScopeId(rawScopeId);
    return this.#withLock(scopeId, async () => {
      const board = await this.#readUnlocked(scopeId);
      const idx = resolveTaskIndex(board.tasks, selector);
      if (idx === -1) throw new Error(`Task not found: ${String(selector)}`);
      const [removed] = board.tasks.splice(idx, 1);
      const now = new Date().toISOString();
      board.boardVersion += 1;
      board.updatedAt = now;
      await atomicWriteJson(this.#filePath(scopeId), board);
      return { board, deleted: removed };
    });
  }

  /** Remove all done/cancelled tasks while keeping `nextShortId` monotonic. */
  async clearCompleted(rawScopeId) {
    const scopeId = validateScopeId(rawScopeId);
    return this.#withLock(scopeId, async () => {
      const board = await this.#readUnlocked(scopeId);
      const kept = [];
      let removedCount = 0;
      for (const task of board.tasks) {
        if (task.status === "done" || task.status === "cancelled") {
          removedCount += 1;
        } else {
          kept.push(task);
        }
      }
      if (removedCount === 0) {
        return { board, removedCount: 0 };
      }
      const now = new Date().toISOString();
      board.tasks = kept;
      board.boardVersion += 1;
      board.updatedAt = now;
      await atomicWriteJson(this.#filePath(scopeId), board);
      return { board, removedCount };
    });
  }
}
