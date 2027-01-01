import { open, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

const MESSAGE_TAIL_WINDOW_BYTES = 512 * 1024;
const MESSAGE_QUERY_CACHE_MAX = 32;
const messageQueryCache = new Map();
const ROLES_SUMMARY_RELATIVE_PATH = path.join("cache", "roles-summary.md");
const ROLES_SUMMARY_MAX_BYTES = 256 * 1024;
const ROLES_SUMMARY_CACHE_TTL_MS = 3_000;
const rolesSummaryCache = new Map();

const ROLE_SUMMARY_LINE_RE =
  /^-\s+\*\*([^*\n]+)\*\*\s+\(([a-z0-9][a-z0-9._-]{0,63})\)\s*\|\s*harness:\s*([^|\n]+)\|\s*status:\s*([^|\n]+)(?:\|\s*(.*))?$/iu;

/**
 * Parse CodexHost v0.71.0+ `<CODEXHOST_DATA_DIR>/cache/roles-summary.md` (PR #3661)
 * into a slug -> `{ slug, name, harnessId, status, description }` lookup map.
 */
export function parseRolesSummaryMarkdown(rawText) {
  const map = new Map();
  if (typeof rawText !== "string" || !rawText.trim()) return map;
  for (const line of rawText.split(/\r?\n/u)) {
    const match = ROLE_SUMMARY_LINE_RE.exec(line.trim());
    if (!match) continue;
    const name = match[1].trim();
    const slug = match[2].trim().toLowerCase();
    const rawHarness = match[3].trim();
    const status = match[4].trim();
    const description = (match[5] || "").trim();
    if (!slug || !name) continue;
    map.set(slug, {
      slug,
      name,
      harnessId: rawHarness && rawHarness !== "-" ? rawHarness : null,
      status,
      description,
    });
  }
  return map;
}

/**
 * Read-only, best-effort loader for CodexHost v0.71.0+ `cache/roles-summary.md`.
 * Never throws and caches briefly by file mtime/size so frequent room polls stay cheap.
 */
export async function readRolesSummaryMap(hostDataDir) {
  if (typeof hostDataDir !== "string" || !hostDataDir.trim()) return new Map();
  const filePath = path.join(hostDataDir, ROLES_SUMMARY_RELATIVE_PATH);
  const now = Date.now();
  const cached = rolesSummaryCache.get(filePath);
  if (cached && now - cached.checkedAt < ROLES_SUMMARY_CACHE_TTL_MS) {
    return cached.map;
  }
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size <= 0 || info.size > ROLES_SUMMARY_MAX_BYTES) {
      const empty = new Map();
      rolesSummaryCache.set(filePath, { checkedAt: now, mtimeMs: 0, size: 0, map: empty });
      return empty;
    }
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
      cached.checkedAt = now;
      return cached.map;
    }
    const text = await readFile(filePath, "utf8");
    const map = parseRolesSummaryMarkdown(text);
    rolesSummaryCache.set(filePath, { checkedAt: now, mtimeMs: info.mtimeMs, size: info.size, map });
    return map;
  } catch {
    const empty = new Map();
    rolesSummaryCache.set(filePath, { checkedAt: now, mtimeMs: 0, size: 0, map: empty });
    return empty;
  }
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
export const GROUP_MEMORY_DEFAULT_MAX_BYTES = 4_096;
export const GROUP_MEMORY_MAX_LIMIT_BYTES = 256 * 1024;
export const MAX_FORMER_THREAD_IDS = 32;
export const GROUP_MEMORY_PROTOCOL_START = "<!-- group-task-board:start -->";
export const GROUP_MEMORY_PROTOCOL_END = "<!-- group-task-board:end -->";

const GROUP_MEMBER_MENTION_LINK_RE =
  /\[@([^\]\n]+)\]\(group-member:\/\/([A-Za-z0-9._:%-]+)\)/gu;
const ROLE_ACCENT_COLORS = new Set(["stone", "rose", "mist", "sage", "amber", "aqua"]);

/**
 * Derive shared Host data directory from extension dataDir:
 * `$CODEXHOST_DATA_DIR/host-extension-data/<extensionId>` -> `$CODEXHOST_DATA_DIR`.
 */
export function resolveHostDataDir(extensionDataDir) {
  return path.resolve(extensionDataDir, "..", "..");
}

/** Normalize a thread reference, stripping optional `codex://threads/` or `thread:` prefix. */
export function normalizeThreadId(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("codex://threads/")) return trimmed.slice("codex://threads/".length).trim();
  if (trimmed.startsWith("thread:")) return trimmed.slice("thread:".length).trim();
  return trimmed;
}

/**
 * Replace internal `[@displayName](group-member://<target>)` links with readable `@displayName`
 * for previews and excerpts (mirrors CodexHost `stripGroupMentionLinks`).
 */
export function stripGroupMentionLinks(text) {
  if (typeof text !== "string" || !text) return "";
  return text.replace(GROUP_MEMBER_MENTION_LINK_RE, (full, label, rawTarget) => {
    const cleanLabel = String(label ?? "").trim();
    if (!cleanLabel) return full;
    try {
      const decoded = decodeURIComponent(String(rawTarget ?? "")).trim();
      return decoded ? `@${cleanLabel}` : full;
    } catch {
      return full;
    }
  });
}

/**
 * Remove every way free text could address a teammate once posted or quoted in Group Chat:
 * `group-member://` links, and `@Name` / `@!Name` (the Host turns the latter into an urgent
 * same-turn steer even in human messages). Matching mirrors CodexHost's
 * `canonicalizeAgentGroupMentions`, so e-mails and package names are left alone.
 */
export function neutralizeMentions(text, room = null) {
  if (typeof text !== "string" || !text) return "";
  const plain = text.replace(GROUP_MEMBER_MENTION_LINK_RE, (_full, label) =>
    String(label).trim().replace(/^!/u, ""),
  );
  if (!/[@＠]/u.test(plain)) return plain;
  const names = new Set(["all", "所有人"]);
  for (const member of room?.members ?? []) {
    for (const name of [member.displayName, member.handle]) {
      if (typeof name === "string" && name.trim()) names.add(name.trim());
    }
  }
  const alternatives = [...names]
    .sort((a, b) => b.length - a.length)
    .map((name) => {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      return /[A-Za-z0-9_/-]$/u.test(name) ? `${escaped}(?![A-Za-z0-9_/-])` : escaped;
    });
  return plain.replace(
    new RegExp(`(?<![A-Za-z0-9_+./@＠-])[@＠]!?(${alternatives.join("|")})(?!\\.[\\p{L}\\p{N}])`, "giu"),
    "$1",
  );
}

function sanitizeMentionLabel(label) {
  const cleaned = String(label ?? "")
    .trim()
    .replace(/^@+/u, "")
    .replace(/[[\]()\n\r]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return cleaned.length > 0 ? cleaned : "member";
}

/**
 * Format a canonical CodexHost group mention link `[@displayName](group-member://<memberId>)`.
 * Used when posting directly to CodexHost Group Chat so mentions render as native chips
 * and wake the exact member even when display names contain spaces, CJK, or punctuation.
 */
export function formatMemberMentionLink(member) {
  if (!member || !member.memberId) return null;
  const label = sanitizeMentionLabel(member.displayName || member.handle);
  const target = encodeURIComponent(member.memberId).replace(/%3A/giu, ":");
  return `[@${label}](group-member://${target})`;
}

/**
 * Format a plain display label WITHOUT leading `@`.
 * CodexHost Group Chat rules explicitly forbid leading `@` when reporting status, quoting,
 * or referencing teammates without intending to wake them; keeping labels `@`-free prevents
 * accidental group-wide mention storms if an Agent pastes a board brief into chat.
 */
export function formatMemberLabel(member) {
  if (!member) return null;
  const name = typeof member.displayName === "string" ? member.displayName.trim() : "";
  if (name) return name;
  const handle = typeof member.handle === "string" ? member.handle.trim() : "";
  return handle || null;
}

/**
 * Format a plain-text `@displayName` mention for pasting into CH Web's Group Composer
 * (which serializes `@displayName` into `group-member://` on send).
 */
export function formatMemberMentionText(member) {
  const label = formatMemberLabel(member);
  return label ? `@${label}` : null;
}

/** Backward-compatible alias returning plain display label without `@` prefix. */
export function formatMemberTag(member) {
  return formatMemberLabel(member);
}

function normalizeMember(raw, roomLastSeq, leaderMemberId, rolesSummaryMap = null) {
  if (!raw || typeof raw !== "object") return null;
  const memberId = typeof raw.memberId === "string" ? raw.memberId.trim() : "";
  const rawHandle = typeof raw.handle === "string" ? raw.handle.trim() : "";
  const rawDisplay = typeof raw.displayName === "string" ? raw.displayName.trim() : "";
  const handle = rawHandle || rawDisplay;
  const threadId = normalizeThreadId(raw.threadId);
  if (!memberId || !handle || !threadId) return null;
  const formerThreadIds = [];
  if (Array.isArray(raw.formerThreadIds)) {
    const seen = new Set([threadId]);
    for (const item of raw.formerThreadIds) {
      const normalized = normalizeThreadId(item);
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      formerThreadIds.push(normalized);
      if (formerThreadIds.length >= MAX_FORMER_THREAD_IDS) break;
    }
  }
  const isRemote = Boolean(raw.hostId || raw.remote || threadId.startsWith("peer:"));
  const displayName = rawDisplay || handle;
  const status =
    raw.status === "muted" || raw.status === "removed" ? raw.status : "active";
  const roleSnapshot =
    raw.roleSnapshot && typeof raw.roleSnapshot === "object" ? raw.roleSnapshot : null;
  const roleSlug =
    typeof raw.roleSlug === "string" && raw.roleSlug.trim()
      ? raw.roleSlug.trim()
      : typeof roleSnapshot?.slug === "string" && roleSnapshot.slug.trim()
        ? roleSnapshot.slug.trim()
        : null;
  const summaryRole = roleSlug && rolesSummaryMap ? rolesSummaryMap.get(roleSlug.toLowerCase()) ?? null : null;
  const roleName =
    typeof roleSnapshot?.name === "string" && roleSnapshot.name.trim()
      ? roleSnapshot.name.trim()
      : typeof raw.roleName === "string" && raw.roleName.trim()
        ? raw.roleName.trim()
        : summaryRole?.name ?? null;
  const accentColor =
    typeof roleSnapshot?.accentColor === "string" && ROLE_ACCENT_COLORS.has(roleSnapshot.accentColor)
      ? roleSnapshot.accentColor
      : null;
  const avatar =
    typeof roleSnapshot?.avatar === "string" && roleSnapshot.avatar.trim()
      ? roleSnapshot.avatar.trim()
      : null;
  const note =
    typeof raw.note === "string" && raw.note.trim() ? raw.note.trim() : null;
  const joinedAtSeq =
    Number.isInteger(raw.joinedAtSeq) && raw.joinedAtSeq >= 0 ? raw.joinedAtSeq : 0;
  const lastDeliveredSeq =
    Number.isInteger(raw.lastDeliveredSeq) && raw.lastDeliveredSeq >= 0
      ? raw.lastDeliveredSeq
      : 0;
  const unreadCount =
    status === "removed" ? 0 : Math.max(0, (roomLastSeq || 0) - lastDeliveredSeq);

  const cwd = typeof raw.cwd === "string" && raw.cwd.trim() ? raw.cwd.trim() : null;
  const cwdPinned = raw.cwdPinned === true;
  const projectless = raw.projectless === true;
  const threadCreatedByRoom = raw.threadCreatedByRoom === true;
  const steeredSeqs = Array.isArray(raw.steeredSeqs)
    ? [...new Set(raw.steeredSeqs.filter((n) => Number.isInteger(n) && n > 0))].slice(0, 64)
    : [];
  // CodexHost v0.70.0 PR #3556: persisted consecutive public-reply failure counter per member
  const rawReplyFailure =
    raw.replyFailure && typeof raw.replyFailure === "object" ? raw.replyFailure : null;
  const replyFailureCount =
    Number.isInteger(rawReplyFailure?.count) && rawReplyFailure.count > 0
      ? rawReplyFailure.count
      : 0;
  const replyFailureTriggerSeq =
    replyFailureCount > 0 &&
    Number.isInteger(rawReplyFailure?.triggerSeq) &&
    rawReplyFailure.triggerSeq > 0
      ? rawReplyFailure.triggerSeq
      : null;

  return {
    memberId,
    handle,
    displayName,
    threadId,
    formerThreadIds,
    isRemote,
    harnessId: typeof raw.harnessId === "string" && raw.harnessId.trim() ? raw.harnessId.trim() : null,
    cwd,
    cwdPinned,
    projectless,
    threadCreatedByRoom,
    steeredSeqs,
    replyFailureCount,
    replyFailureTriggerSeq,
    status,
    note,
    roleSlug,
    roleName,
    accentColor,
    avatar,
    isLeader: Boolean(leaderMemberId && memberId === leaderMemberId && status !== "removed"),
    showInSidebar: typeof raw.showInSidebar === "boolean" ? raw.showInSidebar : null,
    joinedAtSeq,
    lastDeliveredSeq,
    unreadCount,
  };
}

function normalizeRoom(raw, expectedId, rolesSummaryMap = null) {
  if (!raw || typeof raw !== "object") return null;
  const roomId = typeof raw.roomId === "string" ? raw.roomId.trim() : "";
  if (!roomId || (expectedId && roomId !== expectedId)) return null;
  const title =
    typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : roomId.slice(0, 8);
  const lastSeq = Number.isInteger(raw.lastSeq) && raw.lastSeq >= 0 ? raw.lastSeq : 0;
  const leaderMemberId =
    typeof raw.leaderMemberId === "string" && raw.leaderMemberId.trim()
      ? raw.leaderMemberId.trim()
      : null;
  const members = Array.isArray(raw.members)
    ? raw.members
        .map((item) => normalizeMember(item, lastSeq, leaderMemberId, rolesSummaryMap))
        .filter((item) => item !== null)
    : [];
  const activeLeader = leaderMemberId
    ? members.find((m) => m.memberId === leaderMemberId && m.status !== "removed") ?? null
    : null;
  const effectiveLeaderMemberId = activeLeader ? activeLeader.memberId : null;
  const unmentionedPolicy =
    raw.unmentionedPolicy === "last_speaker" || raw.unmentionedPolicy === "all"
      ? raw.unmentionedPolicy
      : "none";
  const unmentionedMemberId =
    unmentionedPolicy === "none" &&
    typeof raw.unmentionedMemberId === "string" &&
    raw.unmentionedMemberId.trim()
      ? raw.unmentionedMemberId.trim()
      : null;
  // Same as CodexHost `resolveGroupMaxAgentHops`: `relayHopLimit` wins and 0 means unlimited
  // (`maxAgentHops` is then only a placeholder for older readers).
  const rawMaxHops = [raw.relayHopLimit, raw.maxAgentHops].find(Number.isInteger) ?? 10;
  const memoryMaxBytes =
    Number.isInteger(raw.memoryMaxBytes) && raw.memoryMaxBytes >= 1024
      ? raw.memoryMaxBytes
      : GROUP_MEMORY_DEFAULT_MAX_BYTES;

  const rawProjectless =
    raw.projectlessWorkspace && typeof raw.projectlessWorkspace === "object"
      ? raw.projectlessWorkspace
      : null;
  const projectlessWorkspace =
    rawProjectless &&
    typeof rawProjectless.workspaceRoot === "string" &&
    rawProjectless.workspaceRoot.trim() &&
    typeof rawProjectless.outputDirectory === "string" &&
    rawProjectless.outputDirectory.trim()
      ? {
          workspaceRoot: rawProjectless.workspaceRoot.trim(),
          outputDirectory: rawProjectless.outputDirectory.trim(),
        }
      : null;

  const avatar =
    typeof raw.avatar === "string" && raw.avatar.trim() ? raw.avatar.trim() : null;
  const pendingWakes = Array.isArray(raw.pendingWakes)
    ? raw.pendingWakes
        .filter((item) => item && typeof item === "object" && typeof item.memberId === "string" && item.memberId.trim())
        .slice(0, 64)
        .map((item) => ({
          memberId: item.memberId.trim(),
          triggerSeq: Number.isInteger(item.triggerSeq) && item.triggerSeq > 0 ? item.triggerSeq : null,
          hop: Number.isInteger(item.hop) && item.hop >= 0 ? item.hop : 0,
        }))
    : [];

  return {
    roomId,
    title,
    avatar,
    defaultCwd: typeof raw.defaultCwd === "string" && raw.defaultCwd.trim() ? raw.defaultCwd.trim() : null,
    projectlessWorkspace,
    pinned: raw.pinned === true,
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : "",
    updatedAt:
      typeof raw.updatedAt === "string"
        ? raw.updatedAt
        : typeof raw.createdAt === "string"
          ? raw.createdAt
          : "",
    mode: effectiveLeaderMemberId ? "leader" : "peer",
    lightweightMode: raw.lightweightMode === true,
    lightweightActive: raw.lightweightMode === true && Boolean(effectiveLeaderMemberId),
    createdByThreadId: normalizeThreadId(raw.createdByThreadId) || null,
    leaderMemberId: effectiveLeaderMemberId,
    leaderDisplayName: activeLeader ? activeLeader.displayName : null,
    leaderMuted: activeLeader ? activeLeader.status === "muted" : false,
    leaderSyncedDefaultMember: raw.leaderSyncedDefaultMember === true,
    unmentionedPolicy,
    unmentionedMemberId,
    allowAgentMentions: raw.allowAgentMentions !== false,
    maxAgentHops: Math.max(0, rawMaxHops),
    relayPaused: raw.relayPaused === true,
    lastSeq,
    lastSpeakerMemberId:
      typeof raw.lastSpeakerMemberId === "string" && raw.lastSpeakerMemberId.trim()
        ? raw.lastSpeakerMemberId.trim()
        : null,
    rosterVersion: Number.isInteger(raw.rosterVersion) && raw.rosterVersion >= 0 ? raw.rosterVersion : 0,
    formerSeatHistoryVersion:
      Number.isInteger(raw.formerSeatHistoryVersion) && raw.formerSeatHistoryVersion >= 0
        ? raw.formerSeatHistoryVersion
        : 0,
    memoryVersion: Number.isInteger(raw.memoryVersion) && raw.memoryVersion >= 0 ? raw.memoryVersion : 0,
    memorySha256:
      typeof raw.memorySha256 === "string" && /^[0-9a-f]{64}$/iu.test(raw.memorySha256.trim())
        ? raw.memorySha256.trim().toLowerCase()
        : null,
    memoryMaxBytes,
    isRemote: Boolean(raw.remote) || roomId.startsWith("remote:"),
    pendingWakes,
    members,
  };
}

function resolveGroupsDirectories(hostDataDir) {
  return [
    path.join(hostDataDir, "mapping-store", "groups"),
    path.join(hostDataDir, "groups"),
  ];
}

async function findExistingGroupFile(hostDataDir, fileName) {
  const dirs = resolveGroupsDirectories(hostDataDir);
  for (const dir of dirs) {
    const full = path.join(dir, fileName);
    try {
      const text = await readFile(full, "utf8");
      return { filePath: full, text };
    } catch {
      // Try next candidate directory.
    }
  }
  return null;
}

/** Read-only discovery of local Group Chat rooms under `$CODEXHOST_DATA_DIR/mapping-store/groups/`. */
export async function listGroupRooms(hostDataDir) {
  const dirs = resolveGroupsDirectories(hostDataDir);
  const rolesSummaryMap = await readRolesSummaryMap(hostDataDir);
  const byId = new Map();

  for (const groupsDir of dirs) {
    let names;
    try {
      names = await readdir(groupsDir);
    } catch {
      continue;
    }
    const roomIds = names
      .filter((name) => name.endsWith(".json"))
      .map((name) => name.slice(0, -".json".length))
      .filter((id) => UUID_RE.test(id));

    const rooms = await Promise.all(
      roomIds.map(async (roomId) => {
        if (byId.has(roomId)) return null;
        try {
          const text = await readFile(path.join(groupsDir, `${roomId}.json`), "utf8");
          return normalizeRoom(JSON.parse(text), roomId, rolesSummaryMap);
        } catch {
          return null;
        }
      }),
    );
    for (const room of rooms) {
      if (room && !room.isRemote && !byId.has(room.roomId)) byId.set(room.roomId, room);
    }
  }

  return [...byId.values()].sort(
    (a, b) =>
      (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) ||
      a.roomId.localeCompare(b.roomId),
  );
}

export async function getGroupRoom(hostDataDir, roomId) {
  if (typeof roomId !== "string" || !UUID_RE.test(roomId.trim())) return null;
  const target = roomId.trim();
  const [found, rolesSummaryMap] = await Promise.all([
    findExistingGroupFile(hostDataDir, `${target}.json`),
    readRolesSummaryMap(hostDataDir),
  ]);
  if (!found) return null;
  try {
    const room = normalizeRoom(JSON.parse(found.text), target, rolesSummaryMap);
    if (!room || room.isRemote) return null;
    return room;
  } catch {
    return null;
  }
}

/** Extract a canonical room UUID from various host session/route references (UUID, group:<uuid>, group-room:<uuid>, codex://groups/<uuid>). */
export function extractRoomIdFromRef(rawRef) {
  if (typeof rawRef !== "string") return null;
  const trimmed = rawRef.trim();
  if (!trimmed) return null;
  if (UUID_RE.test(trimmed)) return trimmed;
  const prefixed = /^(?:group|group-room|room|codex:\/\/groups\/|codex:\/\/group\/)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/iu.exec(
    trimmed,
  );
  if (prefixed) return prefixed[1];
  const colonPrefixed = /^(?:group|group-room|room):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/iu.exec(
    trimmed,
  );
  if (colonPrefixed) return colonPrefixed[1];
  return null;
}

/**
 * Find the Group Chat room (and member entry) owning a given native Thread / Session ID.
 * Respects CodexHost v0.40+ member session resets/rebinds (`formerThreadIds`) and skips
 * remote-mirrored rooms & remote Peer members to prevent cross-host threadId collisions.
 * Priority: active current threadId -> active formerThreadIds -> removed current threadId -> removed formerThreadIds.
 */
export async function findGroupRoomByThreadId(hostDataDir, rawThreadId) {
  const target = normalizeThreadId(rawThreadId);
  if (!target) return null;
  const rooms = await listGroupRooms(hostDataDir);
  let activeFormerMatch = null;
  let removedCurrentMatch = null;
  let removedFormerMatch = null;
  for (const room of rooms) {
    if (room.isRemote) continue;
    for (const member of room.members) {
      if (member.isRemote) continue;
      const isCurrent = member.threadId === target;
      const isFormer =
        !isCurrent &&
        Array.isArray(member.formerThreadIds) &&
        member.formerThreadIds.includes(target);
      if (!isCurrent && !isFormer) continue;
      if (member.status !== "removed") {
        if (isCurrent) {
          return { room, member, matchedFormerThread: false };
        }
        if (!activeFormerMatch) {
          activeFormerMatch = { room, member, matchedFormerThread: true };
        }
      } else if (isCurrent) {
        if (!removedCurrentMatch) {
          removedCurrentMatch = { room, member, matchedFormerThread: false };
        }
      } else if (!removedFormerMatch) {
        removedFormerMatch = { room, member, matchedFormerThread: true };
      }
    }
  }
  return activeFormerMatch ?? removedCurrentMatch ?? removedFormerMatch;
}

/**
 * Resolve a sidebar/host session reference to a Group Chat room.
 * Handles direct room UUIDs (`<roomId>`, `group:<roomId>`, `group-room:<roomId>`, `codex://groups/<roomId>`)
 * as well as member thread IDs (`<threadId>`, `codex://threads/<threadId>`, including `formerThreadIds`).
 */
export async function findGroupRoomBySessionRef(hostDataDir, rawSessionRef) {
  if (typeof rawSessionRef !== "string" || !rawSessionRef.trim()) return null;
  const directRoomId = extractRoomIdFromRef(rawSessionRef);
  if (directRoomId) {
    const directRoom = await getGroupRoom(hostDataDir, directRoomId);
    if (directRoom) {
      return { room: directRoom, member: null, matchedBy: "roomId", matchedFormerThread: false };
    }
  }
  const byThread = await findGroupRoomByThreadId(hostDataDir, rawSessionRef);
  if (byThread) {
    return {
      room: byThread.room,
      member: byThread.member,
      matchedBy: "threadId",
      matchedFormerThread: Boolean(byThread.matchedFormerThread),
    };
  }
  return null;
}

/** Resolve an agent/member reference (`memberId`, `@displayName`, `displayName`, `@handle`, `handle`) inside a room. */
export function resolveMemberRef(room, ref) {
  if (!room || typeof ref !== "string") return null;
  const trimmed = ref.trim();
  if (!trimmed) return null;
  // Also support structured `[@Name](group-member://<memberId>)` input.
  const linkMatch = /^\[@[^\]\n]+\]\(group-member:\/\/([A-Za-z0-9._:%-]+)\)$/u.exec(trimmed);
  if (linkMatch) {
    try {
      const target = decodeURIComponent(linkMatch[1]).trim();
      const byTarget =
        room.members.find((m) => m.memberId === target && m.status !== "removed") ??
        room.members.find((m) => m.memberId === target) ??
        null;
      if (byTarget) return byTarget;
    } catch {
      // Fall through to plain matching.
    }
  }

  const normalized = trimmed.replace(/^@+/u, "").trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === "leader" || normalized === "领队") {
    const leader = getRoomLeader(room);
    if (leader) return leader;
  }
  const activeMembers = room.members.filter((m) => m.status !== "removed");
  return (
    activeMembers.find((m) => m.memberId === trimmed) ??
    activeMembers.find((m) => m.displayName.toLowerCase() === normalized) ??
    activeMembers.find((m) => m.handle.toLowerCase() === normalized) ??
    room.members.find((m) => m.memberId === trimmed) ??
    room.members.find((m) => m.displayName.toLowerCase() === normalized) ??
    room.members.find((m) => m.handle.toLowerCase() === normalized) ??
    null
  );
}

/** Return the room's active/muted leader member if Leader Mode is enabled. */
export function getRoomLeader(room) {
  if (!room || !room.leaderMemberId) return null;
  return (
    room.members.find(
      (m) => m.memberId === room.leaderMemberId && m.status !== "removed",
    ) ?? null
  );
}

function normalizePathForMatch(p) {
  if (typeof p !== "string" || !p.trim()) return "";
  return path.resolve(p.trim()).replace(/[\\/]+$/u, "").toLowerCase();
}

export function extractRoomCandidateCwds(room) {
  const candidates = [];
  const seen = new Set();
  const push = (value) => {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (!trimmed) return;
    const key = normalizePathForMatch(trimmed);
    if (!key || seen.has(key)) return;
    seen.add(key);
    candidates.push(trimmed);
  };
  push(room?.defaultCwd);
  push(room?.projectlessWorkspace?.outputDirectory);
  push(room?.projectlessWorkspace?.workspaceRoot);
  if (Array.isArray(room?.members)) {
    for (const member of room.members) {
      if (!member || member.status === "removed" || member.isRemote) continue;
      push(member.cwd);
    }
  }
  return candidates;
}

function cwdMatchesRoom(room, normalizedCwd) {
  if (!normalizedCwd) return false;
  for (const candidate of extractRoomCandidateCwds(room)) {
    const roomCwd = normalizePathForMatch(candidate);
    if (!roomCwd) continue;
    if (
      normalizedCwd === roomCwd ||
      normalizedCwd.startsWith(`${roomCwd}/`) ||
      normalizedCwd.startsWith(`${roomCwd}\\`)
    ) {
      return true;
    }
  }
  return false;
}

function formatAmbiguousRoomsError(hint, matches) {
  const list = matches
    .slice(0, 6)
    .map((r) => `"${r.title}" (${r.roomId})`)
    .join(", ");
  return `Multiple Group Chat rooms match ${hint}: ${list}. Pass an explicit roomId.`;
}

/**
 * Smart room resolver supporting CodexHost's slim `<codexhost_group room="<title>" you="<name>">`
 * envelope (which omits `room_id` after first wake) as well as explicit `roomId`, `threadId`,
 * `roomTitle` / `room`, `cwd`, and `actor` / `you` disambiguation.
 */
export async function resolveGroupRoomRef(hostDataDir, input = {}) {
  const rawRoomId = typeof input.roomId === "string" ? input.roomId.trim() : "";
  const rawTitle =
    typeof input.roomTitle === "string" && input.roomTitle.trim()
      ? input.roomTitle.trim()
      : typeof input.room === "string" && input.room.trim()
        ? input.room.trim()
        : "";
  const rawThreadId = normalizeThreadId(input.threadId);
  const rawActor =
    typeof input.actor === "string" && input.actor.trim()
      ? input.actor.trim()
      : typeof input.you === "string" && input.you.trim()
        ? input.you.trim()
        : "";
  const rawCwd = typeof input.cwd === "string" ? input.cwd.trim() : "";

  const finishWithRoom = (room, matchedBy, memberOverride = null, matchedFormerThread = false) => {
    const callerMember = memberOverride ?? (rawActor ? resolveMemberRef(room, rawActor) : null);
    return {
      scopeId: room.roomId,
      room,
      callerMember,
      matchedBy,
      matchedFormerThread,
    };
  };

  // 1. Explicit UUID or prefixed group room ref (`group:<uuid>`, `codex://groups/<uuid>`) -> direct lookup.
  const extractedRoomId = rawRoomId ? extractRoomIdFromRef(rawRoomId) : null;
  if (extractedRoomId) {
    const room = await getGroupRoom(hostDataDir, extractedRoomId);
    if (room) return finishWithRoom(room, "roomId");
    // Allow explicit UUID board scope even if room JSON was already deleted.
    return {
      scopeId: extractedRoomId,
      room: null,
      callerMember: null,
      matchedBy: "roomId",
      matchedFormerThread: false,
    };
  }

  // 2. ThreadId lookup -> exact room + exact callerMember (including formerThreadIds after reset/rebind).
  if (rawThreadId) {
    const found = await findGroupRoomByThreadId(hostDataDir, rawThreadId);
    if (found) {
      return finishWithRoom(found.room, "threadId", found.member, Boolean(found.matchedFormerThread));
    }
    if (!rawRoomId && !rawTitle && !rawCwd) {
      return {
        scopeId: `session:${rawThreadId}`,
        room: null,
        callerMember: null,
        matchedBy: "session",
        matchedFormerThread: false,
      };
    }
  }

  const rooms = await listGroupRooms(hostDataDir);

  // 3. If caller passed a non-UUID `roomId`, check if it matches a room title before falling back
  //    to a custom scopeId (prevents ghost boards when Agents pass `<codexhost_group room="...">`).
  const titleQuery = rawTitle || (rawRoomId && !rawRoomId.includes(":") ? rawRoomId : "");
  if (titleQuery) {
    const lower = titleQuery.toLowerCase();
    let matches = rooms.filter((r) => r.title.toLowerCase() === lower);
    if (matches.length === 0) {
      matches = rooms.filter((r) => r.title.toLowerCase().includes(lower));
    }
    if (matches.length > 1 && rawCwd) {
      const normCwd = normalizePathForMatch(rawCwd);
      const byCwd = matches.filter((r) => cwdMatchesRoom(r, normCwd));
      if (byCwd.length > 0) matches = byCwd;
    }
    if (matches.length > 1 && rawActor) {
      const byMember = matches.filter((r) => resolveMemberRef(r, rawActor) !== null);
      if (byMember.length > 0) matches = byMember;
    }
    if (matches.length === 1) {
      return finishWithRoom(matches[0], rawTitle ? "roomTitle" : "roomIdAsTitle");
    }
    if (matches.length > 1) {
      throw new Error(formatAmbiguousRoomsError(`title "${titleQuery}"`, matches));
    }
    if (rawTitle) {
      const available =
        rooms.length > 0
          ? ` Available rooms: ${rooms
              .slice(0, 8)
              .map((r) => `"${r.title}" (${r.roomId})`)
              .join(", ")}.`
          : " No local Group Chat rooms found.";
      throw new Error(`No Group Chat room found matching title "${rawTitle}".${available}`);
    }
  }

  // Explicit custom scopeId (e.g. `session:...` or `workspace:...`)
  if (rawRoomId) {
    return { scopeId: rawRoomId, room: null, callerMember: null, matchedBy: "scopeId" };
  }

  // 4. Match by `cwd` (workspace path).
  if (rawCwd) {
    const normCwd = normalizePathForMatch(rawCwd);
    let matches = rooms.filter((r) => cwdMatchesRoom(r, normCwd));
    if (matches.length > 1 && rawActor) {
      const byMember = matches.filter((r) => resolveMemberRef(r, rawActor) !== null);
      if (byMember.length > 0) matches = byMember;
    }
    if (matches.length === 1) {
      return finishWithRoom(matches[0], "cwd");
    }
    if (matches.length > 1) {
      throw new Error(formatAmbiguousRoomsError(`cwd "${rawCwd}"`, matches));
    }
  }

  // 5. Match by `actor` / `you` if uniquely belonging to one room.
  if (rawActor && rooms.length > 0) {
    const matches = rooms.filter((r) => resolveMemberRef(r, rawActor) !== null);
    if (matches.length === 1) {
      return finishWithRoom(matches[0], "actor");
    }
  }

  // 6. Single-room ergonomic fallback when the host only has one group chat room.
  if (rooms.length === 1) {
    return finishWithRoom(rooms[0], "onlyRoom");
  }

  const hint =
    rooms.length > 0
      ? ` Available rooms: ${rooms
          .slice(0, 6)
          .map((r) => `"${r.title}" (${r.roomId})`)
          .join(", ")}.`
      : "";
  throw new Error(
    `Provide roomId, roomTitle (from <codexhost_group room="...">), threadId, or cwd to identify the group room.${hint}`,
  );
}

function sanitizeInteractionAnswer(raw) {
  if (!raw || typeof raw !== "object") return null;
  const memberName =
    typeof raw.memberName === "string" && raw.memberName.trim() ? raw.memberName.trim() : "";
  if (!memberName || !Array.isArray(raw.items) || raw.items.length === 0) return null;
  const items = raw.items
    .filter((item) => item && typeof item === "object" && typeof item.prompt === "string" && item.prompt.trim())
    .slice(0, 16)
    .map((item) => ({
      prompt: item.prompt.trim(),
      answers: Array.isArray(item.answers)
        ? item.answers
            .filter((ans) => typeof ans === "string" && ans.trim())
            .slice(0, 16)
            .map((ans) => ans.trim())
        : [],
      skipped: item.skipped === true,
    }));
  if (items.length === 0) return null;
  return {
    memberId:
      typeof raw.memberId === "string" && raw.memberId.trim() ? raw.memberId.trim() : null,
    memberName,
    items,
  };
}

function formatInteractionAnswerExcerpt(answer) {
  if (!answer || !Array.isArray(answer.items) || answer.items.length === 0) return "";
  const parts = answer.items.map((item) => {
    const val = item.skipped ? "skipped" : item.answers.join(", ");
    return val ? `${item.prompt}: ${val}` : item.prompt;
  });
  return `[Q&A · ${answer.memberName}] ${parts.join(" | ")}`;
}

function sanitizeSystemNotice(raw) {
  if (!raw || typeof raw !== "object") return null;
  const kind = typeof raw.kind === "string" && raw.kind.trim() ? raw.kind.trim() : "";
  if (!kind) return null;
  const out = { kind };
  if (typeof raw.memberId === "string" && raw.memberId.trim()) out.memberId = raw.memberId.trim();
  if (typeof raw.memberName === "string" && raw.memberName.trim()) out.memberName = raw.memberName.trim();
  if (Number.isInteger(raw.limit) && raw.limit >= 0) out.limit = raw.limit;
  return out;
}

function sanitizeScheduleInfo(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : "";
  if (!id) return null;
  return {
    id,
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : null,
    runId: typeof raw.runId === "string" && raw.runId.trim() ? raw.runId.trim() : null,
    runNumber: Number.isInteger(raw.runNumber) && raw.runNumber > 0 ? raw.runNumber : null,
  };
}

function formatSystemNoticeExcerpt(notice) {
  if (!notice?.kind) return "";
  if (notice.kind === "member_reply_failed" && notice.memberName) {
    return `[System · reply failed: ${notice.memberName}]`;
  }
  return `[System · ${notice.kind}]`;
}

function sanitizeStoredMessage(raw, maxExcerptLength = 280) {
  if (!raw || typeof raw !== "object") return null;
  if (!Number.isInteger(raw.seq) || raw.seq <= 0) return null;
  const senderType =
    raw.senderType === "user" || raw.senderType === "agent" || raw.senderType === "system"
      ? raw.senderType
      : "user";
  const senderName =
    typeof raw.senderName === "string" && raw.senderName.trim()
      ? raw.senderName.trim()
      : typeof raw.senderHandle === "string" && raw.senderHandle.trim()
        ? raw.senderHandle.trim()
        : senderType === "system"
          ? "System"
          : "User";
  const interactionAnswer = sanitizeInteractionAnswer(raw.interactionAnswer);
  const systemNotice = sanitizeSystemNotice(raw.systemNotice);
  const schedule = sanitizeScheduleInfo(raw.schedule);
  const uiCardId =
    typeof raw.uiCardId === "string" && raw.uiCardId.trim() ? raw.uiCardId.trim() : null;
  const source = raw.source === "direct_turn" ? "direct_turn" : null;
  const rawCleanContent = stripGroupMentionLinks(typeof raw.content === "string" ? raw.content : "").trim();
  const cleanContent =
    rawCleanContent ||
    formatInteractionAnswerExcerpt(interactionAnswer) ||
    formatSystemNoticeExcerpt(systemNotice);
  const excerpt =
    cleanContent.length > maxExcerptLength
      ? `${cleanContent.slice(0, Math.max(1, maxExcerptLength - 1)).trimEnd()}…`
      : cleanContent;
  const attachments = Array.isArray(raw.attachments)
    ? raw.attachments
        .filter((a) => a && typeof a === "object" && typeof a.path === "string" && a.path.trim())
        .slice(0, 12)
        .map((a) => ({
          kind: a.kind === "image" ? "image" : "file",
          name: typeof a.name === "string" && a.name.trim() ? a.name.trim() : path.basename(a.path),
          path: a.path.trim(),
        }))
    : [];

  const mentionedMemberIds = Array.isArray(raw.mentionedMemberIds)
    ? raw.mentionedMemberIds.filter((id) => typeof id === "string" && id.trim()).slice(0, 20)
    : [];

  const visibleToMemberIds = Array.isArray(raw.visibleToMemberIds)
    ? raw.visibleToMemberIds.filter((id) => typeof id === "string" && id.trim()).slice(0, 64)
    : null;
  const recipientMemberIds = Array.isArray(raw.recipientMemberIds)
    ? raw.recipientMemberIds.filter((id) => typeof id === "string" && id.trim()).slice(0, 64)
    : null;
  const isPrivate = visibleToMemberIds !== null;

  return {
    seq: raw.seq,
    messageId: typeof raw.messageId === "string" ? raw.messageId : null,
    senderType,
    senderMemberId: typeof raw.senderMemberId === "string" ? raw.senderMemberId : null,
    senderName,
    replyToSeq: Number.isInteger(raw.replyToSeq) && raw.replyToSeq > 0 ? raw.replyToSeq : null,
    triggerSeq: Number.isInteger(raw.triggerSeq) && raw.triggerSeq > 0 ? raw.triggerSeq : null,
    mentionedMemberIds,
    mentionAll: raw.mentionAll === true,
    isPrivate,
    visibleToMemberIds,
    recipientMemberIds,
    source,
    schedule,
    systemNotice,
    uiCardId,
    interactionAnswer,
    excerpt,
    attachments,
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : "",
    durationMs: Number.isInteger(raw.durationMs) && raw.durationMs >= 0 ? raw.durationMs : null,
  };
}

async function findExistingGroupFilePath(hostDataDir, fileName) {
  const dirs = resolveGroupsDirectories(hostDataDir);
  for (const dir of dirs) {
    const full = path.join(dir, fileName);
    try {
      const info = await stat(full);
      if (info.isFile()) return { filePath: full, mtimeMs: info.mtimeMs, size: info.size };
    } catch {
      // Try next candidate directory.
    }
  }
  return null;
}

async function readTailText(filePath, size, maxBytes) {
  if (size <= maxBytes) {
    return { text: await readFile(filePath, "utf8"), truncatedHead: false };
  }
  const handle = await open(filePath, "r");
  try {
    const length = Math.min(size, maxBytes);
    const buf = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buf, 0, length, size - length);
    return { text: buf.subarray(0, bytesRead).toString("utf8"), truncatedHead: true };
  } finally {
    await handle.close();
  }
}

/**
 * Read-only query over `<mapping-store>/groups/<roomId>.messages.jsonl`.
 * Tolerates corrupt trailing lines (same policy as CodexHost `GroupRooms`),
 * reads only a bounded tail window for recent-message queries on large rooms,
 * and caches repeated queries when `(mtimeMs, size)` has not changed to protect
 * the backend's 128 MiB heap budget.
 */
export async function readGroupMessages(hostDataDir, roomId, options = {}) {
  if (typeof roomId !== "string" || !UUID_RE.test(roomId.trim())) {
    return { messages: [], totalCount: 0 };
  }
  const meta = await findExistingGroupFilePath(hostDataDir, `${roomId.trim()}.messages.jsonl`);
  if (!meta) return { messages: [], totalCount: 0 };

  const seqFilter =
    Array.isArray(options.seqs) && options.seqs.length > 0
      ? new Set(options.seqs.filter((n) => Number.isInteger(n) && n > 0))
      : null;
  const fromSeq = Number.isInteger(options.fromSeq) && options.fromSeq > 0 ? options.fromSeq : null;
  const toSeq = Number.isInteger(options.toSeq) && options.toSeq > 0 ? options.toSeq : null;
  const maxExcerptLength =
    Number.isInteger(options.maxExcerptLength) && options.maxExcerptLength > 20
      ? options.maxExcerptLength
      : 280;
  const limit =
    Number.isInteger(options.limit) && options.limit > 0
      ? Math.min(options.limit, 100)
      : seqFilter
        ? seqFilter.size
        : 10;

  const includePrivate = options.includePrivate !== false;
  const viewerMemberId =
    typeof options.viewerMemberId === "string" && options.viewerMemberId.trim()
      ? options.viewerMemberId.trim()
      : null;

  const seqKey = seqFilter ? [...seqFilter].sort((a, b) => a - b).join(",") : "";
  const visibilityKey = includePrivate ? "all" : `v:${viewerMemberId ?? "public"}`;
  const cacheKey = `${meta.filePath}|${meta.mtimeMs}|${meta.size}|${seqKey}|${fromSeq ?? ""}|${toSeq ?? ""}|${limit}|${maxExcerptLength}|${visibilityKey}`;
  if (messageQueryCache.has(cacheKey)) {
    return messageQueryCache.get(cacheKey);
  }

  const tailOnly = !seqFilter && fromSeq === null && toSeq === null;
  const { text, truncatedHead } = tailOnly
    ? await readTailText(meta.filePath, meta.size, MESSAGE_TAIL_WINDOW_BYTES)
    : { text: await readFile(meta.filePath, "utf8"), truncatedHead: false };

  const lines = text.split(/\r?\n/u);
  const startIdx = truncatedHead && lines.length > 1 ? 1 : 0;
  const parsed = [];
  for (let i = startIdx; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    try {
      const item = JSON.parse(trimmed);
      if (!Number.isInteger(item?.seq) || item.seq <= 0) continue;
      if (!includePrivate && Array.isArray(item.visibleToMemberIds)) {
        if (!viewerMemberId || !item.visibleToMemberIds.includes(viewerMemberId)) {
          continue;
        }
      }
      if (seqFilter && !seqFilter.has(item.seq)) continue;
      if (fromSeq !== null && item.seq < fromSeq) continue;
      if (toSeq !== null && item.seq > toSeq) continue;
      const sanitized = sanitizeStoredMessage(item, maxExcerptLength);
      if (sanitized) parsed.push(sanitized);
    } catch {
      // Tolerate corrupt JSONL lines.
    }
  }

  const totalCount = parsed.length;
  const sliced = seqFilter ? parsed : parsed.slice(-limit);
  const result = { messages: sliced, totalCount };
  if (messageQueryCache.size >= MESSAGE_QUERY_CACHE_MAX) {
    const oldestKey = messageQueryCache.keys().next().value;
    if (oldestKey !== undefined) messageQueryCache.delete(oldestKey);
  }
  messageQueryCache.set(cacheKey, result);
  return result;
}

// An idle member is woken within moments; an older undelivered mention was cancelled or dropped.
const PENDING_WAKE_IDLE_MAX_AGE_MS = 2 * 60_000;

/**
 * Infer which members have a wake queued in the Host. CodexHost keeps `pendingWakes` in memory
 * and strips it before saving the room, so derive it from public evidence: messages addressed to
 * a member after its `lastDeliveredSeq`, minus those the Host never turns into a wake.
 * `isBusy(member)` tells whether the member is still occupied, i.e. an old mention may be queued.
 */
export async function derivePendingWakeMemberIds(hostDataDir, room, isBusy = () => false) {
  const pending = new Set((room?.pendingWakes ?? []).map((wake) => wake.memberId));
  const candidates = (room?.members ?? []).filter(
    (m) => m.status === "active" && !m.isRemote && m.lastDeliveredSeq < room.lastSeq,
  );
  if (candidates.length === 0) return pending;
  const { messages } = await readGroupMessages(hostDataDir, room.roomId, { limit: 100 });
  const defaultTargets = (member) =>
    room.unmentionedMemberId
      ? room.unmentionedMemberId === member.memberId
      : room.unmentionedPolicy === "all" ||
        (room.unmentionedPolicy === "last_speaker" && room.lastSpeakerMemberId === member.memberId);
  const now = Date.now();

  for (const member of candidates) {
    const busy = isBusy(member);
    const routedOnly =
      room.lightweightActive === true &&
      Boolean(room.leaderMemberId) &&
      member.memberId !== room.leaderMemberId;
    const queued = messages.some((msg) => {
      if (msg.seq <= Math.max(member.lastDeliveredSeq, member.joinedAtSeq)) return false;
      if (msg.senderType === "system" || msg.systemNotice || msg.senderMemberId === member.memberId) return false;
      if (member.steeredSeqs.includes(msg.seq)) return false;
      if (msg.visibleToMemberIds && !msg.visibleToMemberIds.includes(member.memberId)) return false;
      if (
        routedOnly &&
        Array.isArray(msg.recipientMemberIds) &&
        !msg.recipientMemberIds.includes(member.memberId) &&
        !msg.mentionAll &&
        !msg.mentionedMemberIds.includes(member.memberId) &&
        !(msg.visibleToMemberIds && msg.visibleToMemberIds.includes(member.memberId))
      ) {
        return false;
      }
      if (!busy && now - (Date.parse(msg.createdAt) || 0) > PENDING_WAKE_IDLE_MAX_AGE_MS) return false;
      const mentioned = msg.mentionAll || msg.mentionedMemberIds.includes(member.memberId);
      if (msg.senderType === "user") {
        return (
          mentioned ||
          (msg.mentionedMemberIds.length === 0 && msg.replyToSeq === null && defaultTargets(member))
        );
      }
      return (
        mentioned &&
        !room.relayPaused &&
        room.allowAgentMentions &&
        !msg.excerpt.includes("[[NO_REPLY]]") &&
        (!room.leaderMemberId ||
          msg.senderMemberId === room.leaderMemberId ||
          member.memberId === room.leaderMemberId)
      );
    });
    if (queued) pending.add(member.memberId);
  }
  return pending;
}

/**
 * Read-only inspection of `<mapping-store>/groups/<roomId>.memory.md`.
 */
export async function readGroupMemoryInfo(hostDataDir, roomId, room = null) {
  const maxBytes = room?.memoryMaxBytes ?? GROUP_MEMORY_DEFAULT_MAX_BYTES;
  const version = room?.memoryVersion ?? 0;
  if (typeof roomId !== "string" || !UUID_RE.test(roomId.trim())) {
    return {
      exists: false,
      version,
      bytes: 0,
      maxBytes,
      hasBoardProtocol: false,
      content: "",
    };
  }
  const found = await findExistingGroupFile(hostDataDir, `${roomId.trim()}.memory.md`);
  if (!found) {
    return {
      exists: false,
      version,
      bytes: 0,
      maxBytes,
      hasBoardProtocol: false,
      content: "",
    };
  }
  const content = found.text;
  const bytes = Buffer.byteLength(content, "utf8");
  const hasBoardProtocol =
    content.includes(GROUP_MEMORY_PROTOCOL_START) ||
    content.includes("group-task-board") ||
    content.includes("group_task_list");

  return {
    exists: bytes > 0,
    version,
    bytes,
    maxBytes,
    hasBoardProtocol,
    content,
  };
}
