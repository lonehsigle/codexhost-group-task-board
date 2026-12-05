import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";

export const TASK_STATUSES = ["todo", "in_progress", "blocked", "done", "cancelled"];
export const MAX_TASKS_PER_BOARD = 200;
export const MAX_TITLE_LENGTH = 200;
export const MAX_NOTE_LENGTH = 500;
export const MAX_DETAIL_LENGTH = 8_000;
export const MAX_ARTIFACTS = 12;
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

function validateScopeId(scopeId) {
  if (typeof scopeId !== "string") throw new Error("scopeId must be a non-empty string");
  const trimmed = scopeId.trim();
  if (!trimmed || trimmed.length > 160 || /[\x00-\x1f\x7f]/u.test(trimmed)) {
    throw new Error("Invalid scopeId");
  }
  return trimmed;
}

function scopeFileName(scopeId) {
  // Deterministic safe filename avoiding path traversal or filesystem-reserved characters.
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
  const createdAt =
    typeof raw.createdAt === "string" && raw.createdAt ? raw.createdAt : new Date().toISOString();
  const updatedAt = typeof raw.updatedAt === "string" && raw.updatedAt ? raw.updatedAt : createdAt;
  return {
    id,
    shortId,
    title,
    status,
    assignee: typeof raw.assignee === "string" && raw.assignee.trim() ? raw.assignee.trim() : null,
    assigneeMemberId:
      typeof raw.assigneeMemberId === "string" && raw.assigneeMemberId.trim()
        ? raw.assigneeMemberId.trim()
        : null,
    createdBy:
      typeof raw.createdBy === "string" && raw.createdBy.trim() ? raw.createdBy.trim() : "human",
    assignedBy:
      typeof raw.assignedBy === "string" && raw.assignedBy.trim() ? raw.assignedBy.trim() : null,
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

export function summarizeBoardCounts(tasks) {
  let todo = 0;
  let inProgress = 0;
  let blocked = 0;
  let done = 0;
  let cancelled = 0;
  let needsHuman = 0;
  for (const task of tasks) {
    if (task.status === "todo") todo++;
    else if (task.status === "in_progress") inProgress++;
    else if (task.status === "blocked") blocked++;
    else if (task.status === "done") done++;
    else if (task.status === "cancelled") cancelled++;
    if (task.needsHuman && task.status !== "done" && task.status !== "cancelled") {
      needsHuman++;
    }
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
  };
}

export function formatBoardMarkdownBrief(board, room = null) {
  const counts = summarizeBoardCounts(board.tasks);
  const title = room ? `${room.title} (${room.roomId})` : board.scopeId;
  const header = `### Task Board: ${title} · v${board.boardVersion} (${counts.inProgress} in_progress, ${counts.blocked} blocked, ${counts.todo} todo, ${counts.done} done${counts.needsHuman > 0 ? `, ${counts.needsHuman} needs_human` : ""})`;
  if (board.tasks.length === 0) {
    return `${header}\n_(No tasks yet)_`;
  }

  const formatLine = (task) => {
    const parts = [`- **#${task.shortId}** [${task.status}]`];
    if (task.needsHuman && task.status !== "done" && task.status !== "cancelled") {
      parts.push("`NEEDS_HUMAN`");
    }
    parts.push(task.title);
    if (task.assignee) {
      const handoff =
        task.assignedBy && task.assignedBy !== task.assignee
          ? `${task.assignedBy} -> ${task.assignee}`
          : task.assignee;
      parts.push(`(${handoff})`);
    }
    if (task.progressNote) parts.push(`— ${task.progressNote}`);
    if (task.sourceMessageSeq) parts.push(`[msg #${task.sourceMessageSeq}]`);
    const meta = [];
    if (task.detail) meta.push("detail");
    if (task.artifacts.length > 0) meta.push(`artifacts:${task.artifacts.length}`);
    if (meta.length > 0) parts.push(`(${meta.join(", ")})`);
    return parts.join(" ");
  };

  const sections = [header];
  const active = board.tasks.filter(
    (t) => t.status === "blocked" || t.status === "in_progress" || t.status === "todo",
  );
  // Put needsHuman and blocked first, then in_progress, then todo
  const rank = (t) => {
    if (t.needsHuman) return 0;
    if (t.status === "blocked") return 1;
    if (t.status === "in_progress") return 2;
    return 3;
  };
  active.sort((a, b) => rank(a) - rank(b) || a.shortId - b.shortId);
  if (active.length > 0) {
    sections.push("", "**Active / Open**", ...active.map(formatLine));
  }
  const recentDone = board.tasks
    .filter((t) => t.status === "done" || t.status === "cancelled")
    .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
    .slice(0, 5);
  if (recentDone.length > 0) {
    sections.push("", "**Recent Completed (latest 5)**", ...recentDone.map(formatLine));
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
    return { boardVersion: board.boardVersion, task: board.tasks[idx] };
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
      typeof input.assignee === "string" && input.assignee.trim() ? input.assignee.trim() : null;
    const assigneeMemberId =
      typeof input.assigneeMemberId === "string" && input.assigneeMemberId.trim()
        ? input.assigneeMemberId.trim()
        : null;
    const actor =
      typeof input.actor === "string" && input.actor.trim() ? input.actor.trim() : "human";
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
      const task = {
        id: randomUUID(),
        shortId: board.nextShortId,
        title,
        status,
        assignee,
        assigneeMemberId,
        createdBy: actor,
        assignedBy: assignee ? actor : null,
        needsHuman: input.needsHuman === true,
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
      const next = { ...current, artifacts: [...current.artifacts] };
      const actor =
        typeof patch.actor === "string" && patch.actor.trim() ? patch.actor.trim() : "human";
      let changed = false;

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

      if (patch.assignee !== undefined) {
        const rawAssignee =
          patch.assignee === null ||
          (typeof patch.assignee === "string" &&
            (patch.assignee.trim() === "" || patch.assignee.trim().toLowerCase() === "none"))
            ? null
            : String(patch.assignee).trim();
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
        const flag = patch.needsHuman === true;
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
        return { board, task: current, changed: false };
      }
      const now = new Date().toISOString();
      next.updatedAt = now;
      board.tasks[idx] = next;
      board.boardVersion += 1;
      board.updatedAt = now;
      await atomicWriteJson(this.#filePath(scopeId), board);
      return { board, task: next, changed: true };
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
}
