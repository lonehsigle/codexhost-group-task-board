import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { formatMemberLabel, getRoomLeader, neutralizeMentions, resolveMemberRef } from "./rooms.mjs";

export const TASK_STATUSES = ["todo", "in_progress", "blocked", "done", "cancelled"];
export const TASK_PRIORITIES = ["high", "normal", "low"];
export const DISPATCH_STATES = ["none", "queued", "dispatched", "claimed"];
export const MAX_TASKS_PER_BOARD = 200;
export const MAX_TITLE_LENGTH = 200;
export const MAX_NOTE_LENGTH = 500;
export const MAX_DISPATCH_MESSAGE_LENGTH = 500;
export const MAX_DETAIL_LENGTH = 8_000;
export const MAX_ARTIFACTS = 12;
export const MAX_BLOCKED_BY = 10;
export const MAX_BLOCKED_BY_TEXT_LENGTH = 200;
export const MAX_ARTIFACT_PATH_LENGTH = 4_096;
export const MAX_ARTIFACT_LABEL_LENGTH = 120;
export const MAX_ROLE_GROUPS = 24;
export const MAX_ROLE_GROUP_MEMBERS = 32;
export const MAX_ROLE_GROUP_NAME_LENGTH = 60;
export const MAX_HANDOFF_HISTORY_ITEMS = 12;
export const MAX_HANDOFF_REASON_LEN = 160;
export const MAX_HANDOFF_NOTE_LEN = 600;
export const MAX_UNAVAILABLE_REASON_LEN = 160;

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif", "ico"]);
const VIDEO_EXTS = new Set(["mp4", "webm", "mov", "m4v", "ogv", "mkv"]);
const AUDIO_EXTS = new Set(["mp3", "wav", "ogg", "m4a", "flac", "aac", "opus"]);

/** Recursively strip undefined / non-finite / circular values so Host IPC JSON serializer never throws. */
export function toJsonSafe(value, seen = new WeakSet()) {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "function" || typeof value === "symbol") return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return null;
    seen.add(value);
    const arr = value.map((item) => toJsonSafe(item, seen));
    seen.delete(value);
    return arr;
  }
  if (typeof value === "object") {
    if (seen.has(value)) return null;
    seen.add(value);
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined || typeof item === "function" || typeof item === "symbol") continue;
      if (typeof item === "number" && !Number.isFinite(item)) continue;
      out[key] = toJsonSafe(item, seen);
    }
    seen.delete(value);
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

function attachArtifactHostMeta(target, source) {
  if (!source || typeof source !== "object") return target;
  if (typeof source.hostArtifactId === "string" && source.hostArtifactId.trim()) {
    target.hostArtifactId = source.hostArtifactId.trim().slice(0, 80);
  }
  if (Number.isInteger(source.hostArtifactVersion) && source.hostArtifactVersion > 0) {
    target.hostArtifactVersion = source.hostArtifactVersion;
  }
  if (typeof source.hostArtifactPushedAt === "string" && source.hostArtifactPushedAt.trim()) {
    target.hostArtifactPushedAt = source.hostArtifactPushedAt.trim().slice(0, 64);
  }
  return target;
}

function sanitizeHostSummaryArtifact(raw) {
  if (!raw || typeof raw !== "object") return null;
  const artifactId =
    typeof raw.artifactId === "string" && raw.artifactId.trim()
      ? raw.artifactId.trim().slice(0, 80)
      : "";
  const version =
    Number.isInteger(raw.version) && raw.version > 0 ? raw.version : null;
  if (!artifactId || !version) return null;
  return {
    artifactId,
    version,
    pushedAt:
      typeof raw.pushedAt === "string" && raw.pushedAt.trim()
        ? raw.pushedAt.trim().slice(0, 64)
        : new Date().toISOString(),
  };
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
  return attachArtifactHostMeta({ path: artifactPath, label, kind }, entry);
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
    roleGroups: [],
    memberAvailability: {},
    tasks: [],
  };
}

function sanitizeRoleGroup(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim().slice(0, 80) : "";
  const name =
    typeof raw.name === "string" && raw.name.trim()
      ? raw.name.trim().slice(0, MAX_ROLE_GROUP_NAME_LENGTH)
      : "";
  if (!id || !name) return null;
  const memberIds = [];
  const seen = new Set();
  for (const item of Array.isArray(raw.memberIds) ? raw.memberIds : []) {
    const mid = typeof item === "string" ? item.trim() : "";
    if (!mid || seen.has(mid)) continue;
    seen.add(mid);
    memberIds.push(mid);
    if (memberIds.length >= MAX_ROLE_GROUP_MEMBERS) break;
  }
  const now = new Date().toISOString();
  return {
    id,
    name,
    memberIds,
    createdAt: typeof raw.createdAt === "string" && raw.createdAt ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === "string" && raw.updatedAt ? raw.updatedAt : now,
  };
}

function sanitizeRoleGroupsList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seenIds = new Set();
  for (const raw of rawList) {
    const item = sanitizeRoleGroup(raw);
    if (!item || seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    out.push(item);
    if (out.length >= MAX_ROLE_GROUPS) break;
  }
  return out;
}

function sanitizeMemberAvailabilityMap(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [key, entry] of Object.entries(raw)) {
    const memberId = String(key ?? "").trim();
    if (!memberId || memberId === "__proto__" || memberId === "constructor" || memberId === "prototype") {
      continue;
    }
    if (!entry || typeof entry !== "object" || entry.status !== "unavailable") continue;
    out[memberId] = {
      status: "unavailable",
      reason:
        typeof entry.reason === "string" && entry.reason.trim()
          ? entry.reason.trim().slice(0, MAX_UNAVAILABLE_REASON_LEN)
          : null,
      markedBy:
        typeof entry.markedBy === "string" && entry.markedBy.trim()
          ? stripLeadingAt(entry.markedBy).slice(0, 120) || "human"
          : "human",
      markedAt:
        typeof entry.markedAt === "string" && entry.markedAt
          ? entry.markedAt
          : new Date().toISOString(),
    };
  }
  return out;
}

function sanitizeHandoffEntry(raw) {
  if (!raw || typeof raw !== "object") return null;
  const at = typeof raw.at === "string" && raw.at ? raw.at : new Date().toISOString();
  const str = (v, max = 160) =>
    typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null;
  return {
    at,
    fromMemberId: str(raw.fromMemberId, 160),
    fromName: str(raw.fromName, 160),
    toMemberId: str(raw.toMemberId, 160),
    toName: str(raw.toName, 160),
    reason: str(raw.reason, MAX_HANDOFF_REASON_LEN),
    note: str(raw.note, MAX_HANDOFF_NOTE_LEN),
    actor: str(raw.actor, 120) || "human",
    mode: raw.mode === "queue" || raw.mode === "background" ? raw.mode : "wake",
    fromCwd: str(raw.fromCwd, MAX_ARTIFACT_PATH_LENGTH),
    toCwd: str(raw.toCwd, MAX_ARTIFACT_PATH_LENGTH),
    auto: raw.auto === true,
  };
}

function sanitizeHandoffHistory(rawList) {
  if (!Array.isArray(rawList)) return [];
  return rawList
    .map(sanitizeHandoffEntry)
    .filter((item) => item !== null)
    .slice(-MAX_HANDOFF_HISTORY_ITEMS);
}

function normalizeRoleGroupId(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, 80) : null;
}

function normalizeDispatchState(raw, fallback = "none") {
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (typeof raw !== "string") return fallback;
  const lower = raw.trim().toLowerCase();
  return DISPATCH_STATES.includes(lower) ? lower : fallback;
}

function normalizeQueueReason(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, 64) : null;
}

function normalizeDispatchMessage(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, MAX_DISPATCH_MESSAGE_LENGTH) : null;
}

export const BACKGROUND_STATES = [
  "queued",
  "starting",
  "running",
  "waiting",
  "completed",
  "failed",
  "cancelled",
];
const ACTIVE_BACKGROUND_STATES = new Set(["queued", "starting", "running", "waiting"]);
const MAX_BACKGROUND_PROMPT_LENGTH = 120_000;
const MAX_BACKGROUND_MESSAGE_LENGTH = 2_000;

/** Whether a background run owns this task, which excludes `@` dispatch and claiming. */
export function isBackgroundActive(task) {
  return ACTIVE_BACKGROUND_STATES.has(task?.background?.state);
}

function sanitizeBackground(raw) {
  if (!raw || typeof raw !== "object" || !BACKGROUND_STATES.includes(raw.state)) return null;
  const text = (value, max = MAX_ARTIFACT_PATH_LENGTH) =>
    typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;
  return {
    state: raw.state,
    attempt: Number.isSafeInteger(raw.attempt) && raw.attempt > 0 ? raw.attempt : 1,
    readOnly: raw.readOnly === true,
    message: text(raw.message, MAX_BACKGROUND_MESSAGE_LENGTH),
    requestedBy: text(raw.requestedBy, 200),
    queueReason: raw.state === "queued" ? normalizeQueueReason(raw.queueReason) : null,
    threadId: text(raw.threadId, 512),
    parentThreadId: text(raw.parentThreadId, 512),
    harnessId: text(raw.harnessId, 200),
    roleSlug: text(raw.roleSlug, 200),
    cwd: text(raw.cwd),
    // Needed only to repeat an unanswered launch request with the same content.
    prompt: raw.state === "starting" ? text(raw.prompt, MAX_BACKGROUND_PROMPT_LENGTH) : null,
    outcome: raw.outcome === "done" || raw.outcome === "blocked" ? raw.outcome : null,
    conclusion: text(raw.conclusion, MAX_NOTE_LENGTH),
    error: text(raw.error, MAX_NOTE_LENGTH),
    reportPath: text(raw.reportPath),
    queuedAt: text(raw.queuedAt, 40),
    startedAt: text(raw.startedAt, 40),
    finishedAt: text(raw.finishedAt, 40),
    notifiedAt: text(raw.notifiedAt, 40),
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
  const isTerminal = status === "done" || status === "cancelled";
  const rawDispatchState = normalizeDispatchState(raw.dispatchState, "none");
  const dispatchState = isTerminal
    ? "none"
    : status === "in_progress"
      ? "claimed"
      : rawDispatchState === "claimed"
        ? "none"
        : rawDispatchState;
  return {
    id,
    revision: Number.isSafeInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0,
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
    roleGroupId: normalizeRoleGroupId(raw.roleGroupId),
    handoffHistory: sanitizeHandoffHistory(raw.handoffHistory),
    autoFailoverCount:
      Number.isInteger(raw.autoFailoverCount) && raw.autoFailoverCount >= 0
        ? raw.autoFailoverCount
        : 0,
    createdBy,
    assignedBy:
      typeof raw.assignedBy === "string" && raw.assignedBy.trim() ? raw.assignedBy.trim() : null,
    updatedBy:
      typeof raw.updatedBy === "string" && raw.updatedBy.trim() ? raw.updatedBy.trim() : createdBy,
    needsHuman: isTerminal ? false : raw.needsHuman === true,
    progressNote:
      typeof raw.progressNote === "string" && raw.progressNote.trim()
        ? raw.progressNote.trim().slice(0, MAX_NOTE_LENGTH)
        : null,
    detail:
      typeof raw.detail === "string" && raw.detail.trim()
        ? raw.detail.trim().slice(0, MAX_DETAIL_LENGTH)
        : null,
    artifacts: normalizeArtifactsList(raw.artifacts),
    ...(sanitizeHostSummaryArtifact(raw.hostSummaryArtifact)
      ? { hostSummaryArtifact: sanitizeHostSummaryArtifact(raw.hostSummaryArtifact) }
      : {}),
    sourceMessageSeq:
      Number.isInteger(raw.sourceMessageSeq) && raw.sourceMessageSeq > 0
        ? raw.sourceMessageSeq
        : null,
    dispatchState,
    queueReason: dispatchState === "queued" ? normalizeQueueReason(raw.queueReason) : null,
    queuedAt:
      dispatchState === "queued" && typeof raw.queuedAt === "string" && raw.queuedAt
        ? raw.queuedAt
        : null,
    queuedBy:
      dispatchState === "queued" && typeof raw.queuedBy === "string" && raw.queuedBy.trim()
        ? raw.queuedBy.trim()
        : null,
    dispatchMessage: normalizeDispatchMessage(raw.dispatchMessage),
    dispatchedAt: typeof raw.dispatchedAt === "string" && raw.dispatchedAt ? raw.dispatchedAt : null,
    dispatchMessageSeq:
      Number.isInteger(raw.dispatchMessageSeq) && raw.dispatchMessageSeq > 0
        ? raw.dispatchMessageSeq
        : null,
    dispatchAttempts:
      Number.isInteger(raw.dispatchAttempts) && raw.dispatchAttempts >= 0
        ? raw.dispatchAttempts
        : 0,
    claimedAt: typeof raw.claimedAt === "string" && raw.claimedAt ? raw.claimedAt : null,
    background: sanitizeBackground(raw.background),
    createdAt,
    updatedAt,
    completedAt: typeof raw.completedAt === "string" && raw.completedAt ? raw.completedAt : null,
  };
}

function checkRevision(task, expectedRevision) {
  if (expectedRevision !== undefined && expectedRevision !== task.revision) {
    throw new Error(`TASK_CONFLICT: Task #${task.shortId} changed. Read it again before retrying.`);
  }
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

/** Check whether a task is assigned to a specific member (by memberId, displayName, or handle). */
export function isTaskAssignedToMember(task, member, room = null) {
  if (!task || !member) return false;
  if (task.assigneeMemberId && task.assigneeMemberId === member.memberId) return true;
  if (!task.assignee) return false;
  const resolved = resolveTaskAssigneeDisplay(task, room);
  if (resolved.member && resolved.member.memberId === member.memberId) return true;
  const norm = stripLeadingAt(task.assignee).toLowerCase();
  if (!norm) return false;
  return (
    (member.displayName && norm === member.displayName.toLowerCase()) ||
    (member.handle && norm === member.handle.toLowerCase())
  );
}

/** Check whether a task has no assignee at all. */
export function isTaskUnassigned(task) {
  return !task?.assigneeMemberId && !stripLeadingAt(task?.assignee ?? "");
}

function claimableRank(task) {
  const dispatchRank =
    task.dispatchState === "queued" ? 0 : task.dispatchState === "dispatched" ? 1 : 2;
  const prioRank = task.priority === "high" ? 0 : task.priority === "normal" ? 1 : 2;
  return dispatchRank * 10 + prioRank;
}

/**
 * Find pending claimable tasks on a board for a given member (or unassigned board pool).
 * Returns tasks separated into:
 * - `assignedReady`: todo tasks assigned to this member whose dependencies are satisfied
 * - `assignedWaitingDeps`: todo tasks assigned to this member still waiting on prerequisites
 * - `unassignedReady`: todo unassigned tasks whose dependencies are satisfied
 */
export function findClaimableTasksForMember(tasks, member, room = null) {
  const byShortId = new Map(tasks.map((t) => [t.shortId, t]));
  const assignedReady = [];
  const assignedWaitingDeps = [];
  const unassignedReady = [];

  for (const task of tasks) {
    if (task.status !== "todo" || isBackgroundActive(task)) continue;
    const depState = computeTaskDependencyState(task, byShortId);
    if (member && isTaskAssignedToMember(task, member, room)) {
      if (depState.ready) assignedReady.push(task);
      else assignedWaitingDeps.push(task);
    } else if (isTaskUnassigned(task)) {
      if (depState.ready) unassignedReady.push(task);
    }
  }

  const cmp = (a, b) => claimableRank(a) - claimableRank(b) || a.shortId - b.shortId;
  assignedReady.sort(cmp);
  assignedWaitingDeps.sort(cmp);
  unassignedReady.sort(cmp);

  return { assignedReady, assignedWaitingDeps, unassignedReady };
}

export function summarizeBoardCounts(tasks) {
  let todo = 0;
  let inProgress = 0;
  let blocked = 0;
  let done = 0;
  let cancelled = 0;
  let needsHuman = 0;
  let highPriorityOpen = 0;
  let queued = 0;
  let dispatchedPending = 0;
  let unassignedOpen = 0;
  for (const task of tasks) {
    if (task.status === "todo") todo++;
    else if (task.status === "in_progress") inProgress++;
    else if (task.status === "blocked") blocked++;
    else if (task.status === "done") done++;
    else if (task.status === "cancelled") cancelled++;
    const isOpen = task.status !== "done" && task.status !== "cancelled";
    if (isOpen && task.needsHuman) needsHuman++;
    if (isOpen && task.priority === "high") highPriorityOpen++;
    if (isOpen && task.dispatchState === "queued") queued++;
    if (task.status === "todo" && task.dispatchState === "dispatched") dispatchedPending++;
    if (isOpen && isTaskUnassigned(task)) unassignedOpen++;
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
    queued,
    dispatchedPending,
    unassignedOpen,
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
  const header = `### Task Board: ${title}${modeSegment} · v${board.boardVersion} (${counts.inProgress} in_progress, ${counts.blocked} blocked, ${counts.todo} todo${counts.queued > 0 ? `, ${counts.queued} queued` : ""}, ${counts.done} done${counts.needsHuman > 0 ? `, ${counts.needsHuman} needs_human` : ""})`;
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
    if (isBackgroundActive(task)) {
      parts.push(`[background:${task.background.queueReason ?? task.background.state}]`);
    }
    if (task.status === "todo" && task.dispatchState === "queued") {
      parts.push(task.queueReason ? `[queued:${task.queueReason}]` : "[queued]");
    } else if (task.status === "todo" && task.dispatchState === "dispatched") {
      parts.push(task.dispatchMessageSeq ? `[dispatched #${task.dispatchMessageSeq}]` : "[dispatched]");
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
  return neutralizeMentions(sections.join("\n"), room);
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
      const tasks = parsed.tasks.map(sanitizeStoredTask);
      if (tasks.includes(null)) throw new Error("Invalid task");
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
        roleGroups: sanitizeRoleGroupsList(parsed.roleGroups),
        memberAvailability: sanitizeMemberAvailabilityMap(parsed.memberAvailability),
        tasks,
      };
    } catch {
      throw new Error("BOARD_DATA_INVALID: Cannot read this board. Check the saved data before retrying.");
    }
  }

  async getBoard(rawScopeId) {
    const scopeId = validateScopeId(rawScopeId);
    return this.#withLock(scopeId, () => this.#readUnlocked(scopeId));
  }

  async getRoomSummary(scopeId) {
    try {
      const board = await this.getBoard(scopeId);
      return { boardVersion: board.boardVersion, counts: summarizeBoardCounts(board.tasks) };
    } catch (error) {
      if (!error.message?.startsWith("BOARD_DATA_INVALID:")) throw error;
      return { boardVersion: null, counts: summarizeBoardCounts([]), boardError: "BOARD_DATA_INVALID" };
    }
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
            const tasks = parsed.tasks.map(sanitizeStoredTask);
            if (tasks.includes(null)) return null;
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
              roleGroups: sanitizeRoleGroupsList(parsed.roleGroups),
              memberAvailability: sanitizeMemberAvailabilityMap(parsed.memberAvailability),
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
      const isTerminal = status === "done" || status === "cancelled";
      const requestedDispatch = normalizeDispatchState(input.dispatchState, "none");
      const dispatchState = isTerminal
        ? "none"
        : status === "in_progress"
          ? "claimed"
          : requestedDispatch === "claimed"
            ? "none"
            : requestedDispatch;
      const task = {
        id: randomUUID(),
        revision: 1,
        shortId,
        title,
        status,
        priority,
        blockedBy,
        assignee,
        assigneeMemberId,
        roleGroupId: normalizeRoleGroupId(input.roleGroupId),
        handoffHistory: [],
        autoFailoverCount: 0,
        createdBy: actor,
        assignedBy: assignee ? actor : null,
        updatedBy: actor,
        needsHuman: isTerminal ? false : input.needsHuman === true,
        progressNote,
        detail,
        artifacts,
        sourceMessageSeq,
        dispatchState,
        queueReason: dispatchState === "queued" ? normalizeQueueReason(input.queueReason) : null,
        queuedAt: dispatchState === "queued" ? now : null,
        queuedBy: dispatchState === "queued" ? actor : null,
        dispatchMessage: normalizeDispatchMessage(input.dispatchMessage),
        dispatchedAt: dispatchState === "dispatched" ? now : null,
        dispatchMessageSeq:
          dispatchState === "dispatched" &&
          Number.isInteger(input.dispatchMessageSeq) &&
          input.dispatchMessageSeq > 0
            ? input.dispatchMessageSeq
            : null,
        dispatchAttempts: dispatchState === "dispatched" ? 1 : 0,
        claimedAt: status === "in_progress" ? now : null,
        background: null,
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

  /**
   * `internal.background(run, task)` is reserved for the delegator and never reachable from tool or
   * RPC input. It runs under the board lock; returning undefined abandons the whole update.
   */
  async updateTask(rawScopeId, selector, patch, internal = {}) {
    const scopeId = validateScopeId(rawScopeId);
    if (!patch || typeof patch !== "object") throw new Error("Update patch is required");

    return this.#withLock(scopeId, async () => {
      const board = await this.#readUnlocked(scopeId);
      const idx = resolveTaskIndex(board.tasks, selector);
      if (idx === -1) throw new Error(`Task not found: ${String(selector)}`);
      const current = board.tasks[idx];
      checkRevision(current, patch.expectedRevision);
      const next = {
        ...current,
        artifacts: [...current.artifacts],
        blockedBy: [...(current.blockedBy ?? [])],
        handoffHistory: [...(current.handoffHistory ?? [])],
      };
      const actor =
        typeof patch.actor === "string" && stripLeadingAt(patch.actor)
          ? stripLeadingAt(patch.actor)
          : "human";
      let changed = false;
      const wasDone = current.status === "done";

      if (internal.background) {
        const run = internal.background(current.background, current);
        if (run === undefined) return { board, task: current, changed: false, newlyUnblocked: [] };
        next.background = sanitizeBackground(run);
        changed = true;
      }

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
          const nowIso = new Date().toISOString();
          next.status = status;
          next.completedAt = status === "done" ? nowIso : null;
          if (status === "done" || status === "cancelled") {
            next.needsHuman = false;
            next.dispatchState = "none";
            next.queueReason = null;
            next.queuedAt = null;
            next.queuedBy = null;
          } else if (status === "in_progress") {
            next.dispatchState = "claimed";
            next.queueReason = null;
            next.queuedAt = null;
            next.queuedBy = null;
            if (!next.claimedAt) next.claimedAt = nowIso;
          } else if (status === "todo" && next.dispatchState === "claimed") {
            next.dispatchState = "none";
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
          // Reassigning a previously dispatched task clears stale dispatch receipt
          if (next.dispatchState === "dispatched") {
            next.dispatchState = "none";
            next.dispatchedAt = null;
            next.dispatchMessageSeq = null;
          }
          changed = true;
        }
      }

      if (patch.roleGroupId !== undefined) {
        const nextGroupId =
          patch.roleGroupId === null || patch.roleGroupId === ""
            ? null
            : normalizeRoleGroupId(patch.roleGroupId);
        if (nextGroupId !== next.roleGroupId) {
          next.roleGroupId = nextGroupId;
          changed = true;
        }
      }

      if (patch.handoffEntry && typeof patch.handoffEntry === "object") {
        const sanitizedEntry = sanitizeHandoffEntry(patch.handoffEntry);
        if (sanitizedEntry) {
          next.handoffHistory = [...next.handoffHistory, sanitizedEntry].slice(-MAX_HANDOFF_HISTORY_ITEMS);
          changed = true;
        }
      }

      if (patch.resetAutoFailover === true && next.autoFailoverCount !== 0) {
        next.autoFailoverCount = 0;
        changed = true;
      } else if (
        Number.isInteger(patch.autoFailoverCount) &&
        patch.autoFailoverCount >= 0 &&
        patch.autoFailoverCount !== next.autoFailoverCount
      ) {
        next.autoFailoverCount = patch.autoFailoverCount;
        changed = true;
      }

      if (patch.dispatchState !== undefined || patch.recordDispatch === true) {
        const isTerminal = next.status === "done" || next.status === "cancelled";
        const desired = normalizeDispatchState(
          patch.dispatchState ?? (patch.recordDispatch === true ? "dispatched" : next.dispatchState),
          next.dispatchState,
        );
        const resolvedDispatch = isTerminal
          ? "none"
          : next.status === "in_progress"
            ? "claimed"
            : desired;
        const forceRecordDispatch = patch.recordDispatch === true && resolvedDispatch === "dispatched";
        if (resolvedDispatch !== next.dispatchState || forceRecordDispatch) {
          const nowIso = new Date().toISOString();
          next.dispatchState = resolvedDispatch;
          if (resolvedDispatch === "queued") {
            next.queuedAt = typeof patch.queuedAt === "string" && patch.queuedAt ? patch.queuedAt : nowIso;
            next.queuedBy = actor;
            next.queueReason = normalizeQueueReason(patch.queueReason);
          } else if (resolvedDispatch === "dispatched") {
            next.queuedAt = null;
            next.queuedBy = null;
            next.queueReason = null;
            next.dispatchedAt = nowIso;
            next.dispatchAttempts = (next.dispatchAttempts ?? 0) + 1;
            if (Number.isInteger(patch.dispatchMessageSeq) && patch.dispatchMessageSeq > 0) {
              next.dispatchMessageSeq = patch.dispatchMessageSeq;
            }
          } else if (resolvedDispatch === "claimed") {
            next.queuedAt = null;
            next.queuedBy = null;
            next.queueReason = null;
            if (!next.claimedAt) next.claimedAt = nowIso;
          } else {
            next.queuedAt = null;
            next.queuedBy = null;
            next.queueReason = null;
          }
          changed = true;
        }
      }

      if (patch.queueReason !== undefined && next.dispatchState === "queued") {
        const reason = normalizeQueueReason(patch.queueReason);
        if (reason !== next.queueReason) {
          next.queueReason = reason;
          changed = true;
        }
      }

      if (patch.dispatchMessage !== undefined) {
        const msg = patch.dispatchMessage === null ? null : normalizeDispatchMessage(patch.dispatchMessage);
        if (msg !== next.dispatchMessage) {
          next.dispatchMessage = msg;
          changed = true;
        }
      }

      if (
        patch.dispatchMessageSeq !== undefined &&
        next.dispatchState === "dispatched" &&
        Number.isInteger(patch.dispatchMessageSeq) &&
        patch.dispatchMessageSeq > 0 &&
        patch.dispatchMessageSeq !== next.dispatchMessageSeq
      ) {
        next.dispatchMessageSeq = patch.dispatchMessageSeq;
        changed = true;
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
        const prevHostByPath = new Map(
          next.artifacts
            .filter((item) => item.hostArtifactId)
            .map((item) => [item.path, item]),
        );
        next.artifacts = normalizeArtifactsList(patch.artifacts).map((item) => {
          if (item.hostArtifactId) return item;
          const prev = prevHostByPath.get(item.path);
          return prev ? attachArtifactHostMeta({ ...item }, prev) : item;
        });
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

      if (patch.linkArtifactHost && typeof patch.linkArtifactHost === "object") {
        const targetPath =
          typeof patch.linkArtifactHost.path === "string"
            ? patch.linkArtifactHost.path.trim()
            : "";
        const artifactId =
          typeof patch.linkArtifactHost.artifactId === "string"
            ? patch.linkArtifactHost.artifactId.trim().slice(0, 80)
            : "";
        const version =
          Number.isInteger(patch.linkArtifactHost.version) && patch.linkArtifactHost.version > 0
            ? patch.linkArtifactHost.version
            : null;
        if (targetPath && artifactId && version) {
          const pushedAt =
            typeof patch.linkArtifactHost.pushedAt === "string" &&
            patch.linkArtifactHost.pushedAt.trim()
              ? patch.linkArtifactHost.pushedAt.trim().slice(0, 64)
              : new Date().toISOString();
          const aIdx = next.artifacts.findIndex((item) => item.path === targetPath);
          if (aIdx !== -1) {
            next.artifacts[aIdx] = {
              ...next.artifacts[aIdx],
              hostArtifactId: artifactId,
              hostArtifactVersion: version,
              hostArtifactPushedAt: pushedAt,
            };
            changed = true;
          }
        }
      }

      if (patch.hostSummaryArtifact !== undefined) {
        if (patch.hostSummaryArtifact === null) {
          if (next.hostSummaryArtifact) {
            delete next.hostSummaryArtifact;
            changed = true;
          }
        } else {
          const sanitizedSummary = sanitizeHostSummaryArtifact(patch.hostSummaryArtifact);
          if (sanitizedSummary) {
            next.hostSummaryArtifact = sanitizedSummary;
            changed = true;
          }
        }
      }

      if (!changed) {
        return { board, task: current, changed: false, newlyUnblocked: [] };
      }
      const now = new Date().toISOString();
      next.revision = current.revision + 1;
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

  /**
   * Atomically claim a task inside the per-board lock to prevent multi-agent race conditions.
   * - If `selector` is provided: validates task status, ownership, and dependency readiness.
   * - If `selector` is omitted: claims the highest-priority ready `todo` task assigned to the
   *   claimer (or an unassigned ready task when `allowUnassigned === true`).
   */
  async claimTask(rawScopeId, options = {}) {
    const scopeId = validateScopeId(rawScopeId);
    const claimerName =
      typeof options.claimerName === "string" && stripLeadingAt(options.claimerName)
        ? stripLeadingAt(options.claimerName)
        : "";
    const claimerMemberId =
      typeof options.claimerMemberId === "string" && options.claimerMemberId.trim()
        ? options.claimerMemberId.trim()
        : null;
    if (!claimerName && !claimerMemberId) {
      throw new Error("Claimer identity (actor, you, or threadId) is required to claim a task.");
    }
    const room = options.room ?? null;
    const claimerMember =
      options.claimerMember ??
      (room && claimerMemberId
        ? room.members.find((m) => m.memberId === claimerMemberId) ?? null
        : room && claimerName
          ? resolveMemberRef(room, claimerName)
          : null);
    const effectiveName = claimerMember ? formatMemberLabel(claimerMember) : claimerName;
    const effectiveMemberId = claimerMember?.memberId ?? claimerMemberId ?? null;
    const allowUnassigned = options.allowUnassigned === true;
    const force = options.force === true;
    const selector = options.selector;

    return this.#withLock(scopeId, async () => {
      const board = await this.#readUnlocked(scopeId);
      const byShortId = new Map(board.tasks.map((item) => [item.shortId, item]));
      let idx = -1;

      if (selector !== undefined && selector !== null && String(selector).trim() !== "") {
        idx = resolveTaskIndex(board.tasks, selector);
        if (idx === -1) {
          throw new Error(`Task not found: ${String(selector)}`);
        }
        const candidate = board.tasks[idx];
        if (candidate.status === "done" || candidate.status === "cancelled") {
          throw new Error(`Task #${candidate.shortId} is already ${candidate.status} and cannot be claimed.`);
        }
        if (isBackgroundActive(candidate)) {
          throw new Error(`Task #${candidate.shortId} is running in the background and cannot be claimed.`);
        }
        const alreadyMine =
          (effectiveMemberId && candidate.assigneeMemberId === effectiveMemberId) ||
          (effectiveName &&
            candidate.assignee &&
            stripLeadingAt(candidate.assignee).toLowerCase() === effectiveName.toLowerCase());
        if (candidate.status === "in_progress") {
          if (alreadyMine) {
            return {
              claimed: true,
              alreadyClaimed: true,
              board,
              task: candidate,
              remainingAssignedReady: findClaimableTasksForMember(
                board.tasks,
                claimerMember ?? { memberId: effectiveMemberId, displayName: effectiveName, handle: effectiveName },
                room,
              ).assignedReady,
            };
          }
          if (!force) {
            const owner = resolveTaskAssigneeDisplay(candidate, room).name ?? "another teammate";
            throw new Error(
              `Task #${candidate.shortId} is already in_progress by ${owner}. Pass force: true only if taking over intentionally.`,
            );
          }
        }
        if (candidate.status === "blocked" && !force) {
          throw new Error(
            `Task #${candidate.shortId} is currently blocked${candidate.progressNote ? ` (${candidate.progressNote})` : ""}. Unblock it or pass force: true to claim.`,
          );
        }
        if (!isTaskUnassigned(candidate) && !alreadyMine && !force) {
          const owner = resolveTaskAssigneeDisplay(candidate, room).name ?? candidate.assignee;
          throw new Error(
            `Task #${candidate.shortId} is assigned to ${owner}. Ask the leader to reassign or pass force: true to take over.`,
          );
        }
        const depState = computeTaskDependencyState(candidate, byShortId);
        if (!depState.ready && !force) {
          const waits = [...depState.pendingDeps.map((n) => `#${n}`), ...depState.textDeps].join("; ");
          throw new Error(
            `Task #${candidate.shortId} is waiting on prerequisites (${waits}) and is not ready to claim yet.`,
          );
        }
      } else {
        const lookupMember = claimerMember ?? {
          memberId: effectiveMemberId,
          displayName: effectiveName,
          handle: effectiveName,
        };
        const { assignedReady, assignedWaitingDeps, unassignedReady } = findClaimableTasksForMember(
          board.tasks,
          lookupMember,
          room,
        );
        const picked = assignedReady[0] ?? (allowUnassigned ? unassignedReady[0] : null) ?? null;
        if (!picked) {
          return {
            claimed: false,
            alreadyClaimed: false,
            board,
            task: null,
            waitingDepsTasks: assignedWaitingDeps,
            unassignedReadyCount: unassignedReady.length,
            remainingAssignedReady: [],
          };
        }
        idx = board.tasks.findIndex((item) => item.id === picked.id);
      }

      const current = board.tasks[idx];
      const now = new Date().toISOString();
      const next = {
        ...current,
        revision: current.revision + 1,
        status: "in_progress",
        assignee: effectiveName || current.assignee,
        assigneeMemberId: effectiveMemberId ?? current.assigneeMemberId,
        assignedBy: current.assignedBy ?? effectiveName,
        updatedBy: effectiveName || "agent",
        dispatchState: "claimed",
        queueReason: null,
        queuedAt: null,
        queuedBy: null,
        claimedAt: now,
        updatedAt: now,
      };
      if (typeof options.progressNote === "string" && options.progressNote.trim()) {
        next.progressNote = options.progressNote.trim().slice(0, MAX_NOTE_LENGTH);
      }
      board.tasks[idx] = next;
      board.boardVersion += 1;
      board.updatedAt = now;
      await atomicWriteJson(this.#filePath(scopeId), board);

      const lookupMember = claimerMember ?? {
        memberId: effectiveMemberId,
        displayName: effectiveName,
        handle: effectiveName,
      };
      const remaining = findClaimableTasksForMember(board.tasks, lookupMember, room);
      return {
        claimed: true,
        alreadyClaimed: false,
        board,
        task: next,
        remainingAssignedReady: remaining.assignedReady,
        waitingDepsTasks: remaining.assignedWaitingDeps,
        unassignedReadyCount: remaining.unassignedReady.length,
      };
    });
  }

  async deleteTask(rawScopeId, selector, expectedRevision) {
    const scopeId = validateScopeId(rawScopeId);
    return this.#withLock(scopeId, async () => {
      const board = await this.#readUnlocked(scopeId);
      const idx = resolveTaskIndex(board.tasks, selector);
      if (idx === -1) throw new Error(`Task not found: ${String(selector)}`);
      checkRevision(board.tasks[idx], expectedRevision);
      if (isBackgroundActive(board.tasks[idx])) {
        throw new Error(`Task #${board.tasks[idx].shortId} is running in the background. Stop that run first.`);
      }
      const [removed] = board.tasks.splice(idx, 1);
      const now = new Date().toISOString();
      board.boardVersion += 1;
      board.updatedAt = now;
      await atomicWriteJson(this.#filePath(scopeId), board);
      return { board, deleted: removed };
    });
  }

  async clearCompleted(rawScopeId, { taskIds, expectedBoardVersion } = {}) {
    const scopeId = validateScopeId(rawScopeId);
    if (taskIds !== undefined && (!Array.isArray(taskIds) || taskIds.some((id) => typeof id !== "string" || !id))) {
      throw new Error("Expected an array of task IDs");
    }
    const selected = taskIds === undefined ? null : new Set(taskIds);
    return this.#withLock(scopeId, async () => {
      const board = await this.#readUnlocked(scopeId);
      if (expectedBoardVersion !== undefined && expectedBoardVersion !== board.boardVersion) {
        throw new Error("BOARD_CONFLICT: The board changed. Refresh and confirm the selection again.");
      }
      const kept = [];
      let removedCount = 0;
      for (const task of board.tasks) {
        if (
          (!selected || selected.has(task.id)) &&
          (task.status === "done" || task.status === "cancelled") &&
          !isBackgroundActive(task)
        ) {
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

  /** Create or update an ordered custom role group on a room's task board. */
  async saveRoleGroup(rawScopeId, input) {
    const scopeId = validateScopeId(rawScopeId);
    if (!input || typeof input !== "object") throw new Error("Role group payload is required");
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name) throw new Error("Role group name is required");
    if (name.length > MAX_ROLE_GROUP_NAME_LENGTH) {
      throw new Error(`Role group name must be at most ${MAX_ROLE_GROUP_NAME_LENGTH} characters`);
    }
    const memberIds = [];
    const seen = new Set();
    for (const rawMid of Array.isArray(input.memberIds) ? input.memberIds : []) {
      const mid = typeof rawMid === "string" ? rawMid.trim() : "";
      if (!mid || seen.has(mid)) continue;
      seen.add(mid);
      memberIds.push(mid);
      if (memberIds.length >= MAX_ROLE_GROUP_MEMBERS) break;
    }

    return this.#withLock(scopeId, async () => {
      const board = await this.#readUnlocked(scopeId);
      const groups = [...(board.roleGroups ?? [])];
      const now = new Date().toISOString();
      const requestedId =
        typeof input.id === "string" && input.id.trim() ? input.id.trim().slice(0, 80) : null;
      const existingIdx = requestedId ? groups.findIndex((g) => g.id === requestedId) : -1;
      const dupName = groups.find(
        (g, i) => i !== existingIdx && g.name.toLowerCase() === name.toLowerCase(),
      );
      if (dupName) {
        throw new Error(`Role group "${name}" already exists in this room.`);
      }

      let saved;
      if (existingIdx !== -1) {
        saved = {
          ...groups[existingIdx],
          name,
          memberIds,
          updatedAt: now,
        };
        groups[existingIdx] = saved;
      } else {
        if (groups.length >= MAX_ROLE_GROUPS) {
          throw new Error(`Room reached the ${MAX_ROLE_GROUPS}-role-group limit.`);
        }
        saved = {
          id: requestedId && !requestedId.startsWith("role:") ? requestedId : `grp_${randomUUID().slice(0, 8)}`,
          name,
          memberIds,
          createdAt: now,
          updatedAt: now,
        };
        groups.push(saved);
      }

      board.roleGroups = groups;
      board.boardVersion += 1;
      board.updatedAt = now;
      await atomicWriteJson(this.#filePath(scopeId), board);
      return { board, group: saved };
    });
  }

  /** Delete a custom role group and detach it cleanly from any referencing tasks. */
  async deleteRoleGroup(rawScopeId, groupId) {
    const scopeId = validateScopeId(rawScopeId);
    const targetId = typeof groupId === "string" ? groupId.trim() : "";
    if (!targetId) throw new Error("groupId is required");
    return this.#withLock(scopeId, async () => {
      const board = await this.#readUnlocked(scopeId);
      const groups = [...(board.roleGroups ?? [])];
      const idx = groups.findIndex((g) => g.id === targetId);
      if (idx === -1) throw new Error(`Role group not found: ${targetId}`);
      const [deleted] = groups.splice(idx, 1);
      const now = new Date().toISOString();
      board.roleGroups = groups;
      for (let i = 0; i < board.tasks.length; i += 1) {
        if (board.tasks[i].roleGroupId === targetId) {
          board.tasks[i] = {
            ...board.tasks[i],
            roleGroupId: null,
            revision: board.tasks[i].revision + 1,
            updatedAt: now,
          };
        }
      }
      board.boardVersion += 1;
      board.updatedAt = now;
      await atomicWriteJson(this.#filePath(scopeId), board);
      return { board, deleted };
    });
  }

  /** Mark a member as manually unavailable (paused/drained) or restore them to available in this board. */
  async setMemberAvailability(rawScopeId, memberId, { available = true, reason = null, actor = "human" } = {}) {
    const scopeId = validateScopeId(rawScopeId);
    const mid = typeof memberId === "string" ? memberId.trim() : "";
    if (!mid) throw new Error("memberId is required");
    return this.#withLock(scopeId, async () => {
      const board = await this.#readUnlocked(scopeId);
      const nextMap = { ...(board.memberAvailability ?? {}) };
      const now = new Date().toISOString();
      let changed = false;
      if (available) {
        if (mid in nextMap) {
          delete nextMap[mid];
          changed = true;
        }
      } else {
        const cleanReason =
          typeof reason === "string" && reason.trim()
            ? reason.trim().slice(0, MAX_UNAVAILABLE_REASON_LEN)
            : null;
        const prev = nextMap[mid];
        if (!prev || prev.status !== "unavailable" || prev.reason !== cleanReason) {
          nextMap[mid] = {
            status: "unavailable",
            reason: cleanReason,
            markedBy: stripLeadingAt(String(actor || "human")).slice(0, 120) || "human",
            markedAt: now,
          };
          changed = true;
        }
      }
      if (!changed) {
        return { board, changed: false, availability: nextMap[mid] ?? { status: "available" } };
      }
      board.memberAvailability = nextMap;
      board.boardVersion += 1;
      board.updatedAt = now;
      await atomicWriteJson(this.#filePath(scopeId), board);
      return { board, changed: true, availability: nextMap[mid] ?? { status: "available" } };
    });
  }
}
