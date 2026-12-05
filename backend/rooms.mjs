import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * Derive shared Host data directory from extension dataDir:
 * `$CODEXHOST_DATA_DIR/host-extension-data/<extensionId>` -> `$CODEXHOST_DATA_DIR`.
 */
export function resolveHostDataDir(extensionDataDir) {
  return path.resolve(extensionDataDir, "..", "..");
}

function normalizeMember(raw) {
  if (!raw || typeof raw !== "object") return null;
  const memberId = typeof raw.memberId === "string" ? raw.memberId.trim() : "";
  const handle = typeof raw.handle === "string" ? raw.handle.trim() : "";
  const threadId = typeof raw.threadId === "string" ? raw.threadId.trim() : "";
  if (!memberId || !handle || !threadId) return null;
  const displayName =
    typeof raw.displayName === "string" && raw.displayName.trim()
      ? raw.displayName.trim()
      : handle;
  const status =
    raw.status === "muted" || raw.status === "removed" ? raw.status : "active";
  return {
    memberId,
    handle,
    displayName,
    threadId,
    harnessId: typeof raw.harnessId === "string" ? raw.harnessId : null,
    status,
    roleSlug: typeof raw.roleSlug === "string" ? raw.roleSlug : null,
    roleName: typeof raw.roleName === "string" ? raw.roleName : null,
  };
}

function normalizeRoom(raw, expectedId) {
  if (!raw || typeof raw !== "object") return null;
  const roomId = typeof raw.roomId === "string" ? raw.roomId.trim() : "";
  if (!roomId || (expectedId && roomId !== expectedId)) return null;
  const title =
    typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : roomId.slice(0, 8);
  const members = Array.isArray(raw.members)
    ? raw.members.map(normalizeMember).filter((item) => item !== null)
    : [];
  return {
    roomId,
    title,
    defaultCwd: typeof raw.defaultCwd === "string" ? raw.defaultCwd : null,
    pinned: raw.pinned === true,
    updatedAt:
      typeof raw.updatedAt === "string"
        ? raw.updatedAt
        : typeof raw.createdAt === "string"
          ? raw.createdAt
          : "",
    members,
  };
}

async function resolveGroupsDirectories(hostDataDir) {
  return [
    path.join(hostDataDir, "mapping-store", "groups"),
    path.join(hostDataDir, "groups"),
  ];
}

/** Read-only discovery of local Group Chat rooms under `$CODEXHOST_DATA_DIR/mapping-store/groups/`. */
export async function listGroupRooms(hostDataDir) {
  const dirs = await resolveGroupsDirectories(hostDataDir);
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
          return normalizeRoom(JSON.parse(text), roomId);
        } catch {
          return null;
        }
      }),
    );
    for (const room of rooms) {
      if (room && !byId.has(room.roomId)) byId.set(room.roomId, room);
    }
  }

  return [...byId.values()].sort(
    (a, b) =>
      (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) ||
      a.roomId.localeCompare(b.roomId),
  );
}

export async function getGroupRoom(hostDataDir, roomId) {
  if (typeof roomId !== "string" || !UUID_RE.test(roomId)) return null;
  const dirs = await resolveGroupsDirectories(hostDataDir);
  for (const groupsDir of dirs) {
    try {
      const text = await readFile(path.join(groupsDir, `${roomId}.json`), "utf8");
      const room = normalizeRoom(JSON.parse(text), roomId);
      if (room) return room;
    } catch {
      // Try next directory.
    }
  }
  return null;
}

/** Find the Group Chat room (and member entry) owning a given native Thread / Session ID. */
export async function findGroupRoomByThreadId(hostDataDir, threadId) {
  if (typeof threadId !== "string" || !threadId.trim()) return null;
  const target = threadId.trim();
  const rooms = await listGroupRooms(hostDataDir);
  let fallback = null;
  for (const room of rooms) {
    const member = room.members.find((m) => m.threadId === target);
    if (!member) continue;
    if (member.status !== "removed") {
      return { room, member };
    }
    if (!fallback) fallback = { room, member };
  }
  return fallback;
}

/** Resolve an agent/member reference (`memberId`, `@handle`, `handle`, or `displayName`) inside a room. */
export function resolveMemberRef(room, ref) {
  if (!room || typeof ref !== "string") return null;
  const trimmed = ref.trim();
  if (!trimmed) return null;
  const normalized = trimmed.replace(/^@/u, "").toLowerCase();
  const activeMembers = room.members.filter((m) => m.status !== "removed");
  return (
    activeMembers.find((m) => m.memberId === trimmed) ??
    activeMembers.find((m) => m.handle.toLowerCase() === normalized) ??
    activeMembers.find((m) => m.displayName.toLowerCase() === normalized) ??
    room.members.find((m) => m.memberId === trimmed) ??
    null
  );
}

export function formatMemberTag(member) {
  return member ? `@${member.handle}` : null;
}
