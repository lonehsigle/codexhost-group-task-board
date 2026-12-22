import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import {
  derivePendingWakeMemberIds,
  GROUP_MEMORY_DEFAULT_MAX_BYTES,
  GROUP_MEMORY_PROTOCOL_END,
  GROUP_MEMORY_PROTOCOL_START,
  UUID_RE,
} from "./rooms.mjs";

const CLI_CREDENTIALS_MAX_BYTES = 4_096;
// Strictly shorter than CodexHost ExtensionBackendProcess's 10,000ms hard SIGKILL invoke timeout.
const BRIDGE_TIMEOUT_MS = 6_500;
const HOST_SERVICE_TIMEOUT_MS = 2_500;
const ACTIVITY_CACHE_TTL_MS = 1_200;
// Strictly below CodexHost v0.49+ backend IPC harness lane ceiling (16 concurrent requests).
const MAX_CONCURRENT_HARNESS_DESCRIBES = 8;

const MAX_HOST_ROUTE_LENGTH = 2_048;

/**
 * Construct a CodexHost v0.55+ `ctx.windows.showHost(route)` in-page navigation route.
 * Strictly allows root-relative `/?session=...` or `/?room=...` without control chars,
 * whitespace, backslashes, or `token` query params.
 */
export function buildSafeHostRoute({ threadId = null, roomId = null } = {}) {
  const cleanThread = typeof threadId === "string" ? threadId.trim() : "";
  if (cleanThread) {
    if (/[\x00-\x1f\x7f\s\\]/u.test(cleanThread)) {
      throw new Error("Invalid threadId for host navigation.");
    }
    const route = `/?session=${encodeURIComponent(cleanThread)}`;
    if (route.length > MAX_HOST_ROUTE_LENGTH) {
      throw new Error("Host navigation route exceeds maximum length.");
    }
    return route;
  }
  const cleanRoom = typeof roomId === "string" ? roomId.trim() : "";
  if (cleanRoom) {
    if (!UUID_RE.test(cleanRoom)) {
      throw new Error("A valid Group Chat roomId (UUID) is required for host room navigation.");
    }
    return `/?room=${encodeURIComponent(cleanRoom)}`;
  }
  throw new Error("Provide threadId or roomId for host navigation.");
}

function withTimeout(promise, ms) {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error("Host service call timed out"));
    }, ms);
  });
  return Promise.race([Promise.resolve(promise), timeoutPromise]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

/**
 * Read local CodexHost CLI credentials (`$CODEXHOST_DATA_DIR/cli-credentials.json`)
 * following the exact safety checks of CodexHost's `readCliCredentials`:
 * regular file, no symlink, owned by current user with 0600 mode on POSIX,
 * loopback `127.0.0.1` HTTP endpoint, and live Host PID.
 */
export async function readHostCliCredentials(hostDataDir) {
  const filePath = path.join(hostDataDir, "cli-credentials.json");
  let handle;
  try {
    handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch {
    return null;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > CLI_CREDENTIALS_MAX_BYTES) return null;
    if (
      process.platform !== "win32" &&
      typeof process.getuid === "function" &&
      (info.uid !== process.getuid() || (info.mode & 0o077) !== 0)
    ) {
      return null;
    }
    let parsed;
    try {
      parsed = JSON.parse(await handle.readFile("utf8"));
    } catch {
      return null;
    }
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.schemaVersion !== 1 ||
      typeof parsed.endpoint !== "string" ||
      typeof parsed.token !== "string" ||
      !parsed.token.trim() ||
      !Number.isSafeInteger(parsed.pid) ||
      parsed.pid <= 0
    ) {
      return null;
    }
    let endpoint;
    try {
      endpoint = new URL(parsed.endpoint);
    } catch {
      return null;
    }
    if (
      endpoint.protocol !== "http:" ||
      endpoint.hostname !== "127.0.0.1" ||
      endpoint.username ||
      endpoint.password ||
      endpoint.pathname !== "/" ||
      endpoint.search ||
      endpoint.hash
    ) {
      return null;
    }
    try {
      process.kill(parsed.pid, 0);
    } catch (error) {
      if (error && typeof error === "object" && error.code === "ESRCH") return null;
      return null;
    }
    return {
      endpoint: endpoint.origin,
      token: parsed.token,
      pid: parsed.pid,
      startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
    };
  } finally {
    await handle.close();
  }
}

/**
 * Idempotently upsert the `group-task-board` protocol section inside a room's shared
 * Markdown memory without overwriting any existing human/agent notes.
 */
export function mergeProtocolIntoMemory(existingContent, protocolBlock) {
  const block = `${GROUP_MEMORY_PROTOCOL_START}\n${protocolBlock.trim()}\n${GROUP_MEMORY_PROTOCOL_END}`;
  const current = typeof existingContent === "string" ? existingContent : "";
  const startIdx = current.indexOf(GROUP_MEMORY_PROTOCOL_START);
  const endIdx = current.indexOf(GROUP_MEMORY_PROTOCOL_END);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = current.slice(0, startIdx).trimEnd();
    const after = current.slice(endIdx + GROUP_MEMORY_PROTOCOL_END.length).trimStart();
    return [before, block, after].filter(Boolean).join("\n\n");
  }
  const trimmed = current.trim();
  return trimmed ? `${trimmed}\n\n${block}` : block;
}

/**
 * Official Host service & Group Chat HTTP bridge:
 * - Wraps `ctx.activity?.read()` and `ctx.harnesses?.describe(id)` with caching & graceful degradation.
 * - Calls documented local CodexHost External Client `/v1/group/*` HTTP endpoints when available.
 */
export class HostGroupBridge {
  #hostDataDir;
  #ctx;
  #activityCache = { at: 0, value: null };
  #activityInflight = null;
  #harnessCache = new Map();
  #harnessInflight = new Map();
  #harnessActiveCount = 0;
  #harnessWaiters = [];

  #acquireHarnessSlot() {
    if (this.#harnessActiveCount < MAX_CONCURRENT_HARNESS_DESCRIBES) {
      this.#harnessActiveCount += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.#harnessWaiters.push(resolve);
    });
  }

  #releaseHarnessSlot() {
    const next = this.#harnessWaiters.shift();
    if (next) {
      next();
    } else {
      this.#harnessActiveCount = Math.max(0, this.#harnessActiveCount - 1);
    }
  }

  constructor({ hostDataDir, ctx = null }) {
    this.#hostDataDir = hostDataDir;
    this.#ctx = ctx;
  }

  /** Check whether the local CodexHost External Client listener is reachable via cli-credentials.json. */
  async getBridgeStatus() {
    const creds = await readHostCliCredentials(this.#hostDataDir);
    return {
      available: creds !== null,
      endpoint: creds?.endpoint ?? null,
      hasActivityApi: typeof this.#ctx?.activity?.read === "function",
      hasWatchUnreadApi: typeof this.#ctx?.activity?.watchUnread === "function",
      hasNotificationsApi: typeof this.#ctx?.notifications?.subscribe === "function",
      hasHarnessApi: typeof this.#ctx?.harnesses?.describe === "function",
      canOpenHostRoute:
        this.#ctx?.windows?.available === true &&
        typeof this.#ctx?.windows?.showHost === "function",
    };
  }

  /**
   * Focus and navigate the standalone CodexHost Desktop Shell in-place (v0.55+ PR #2313).
   * Safe no-op error when standalone Desktop Shell is unavailable.
   */
  async openHostRoute({ threadId = null, roomId = null } = {}) {
    if (
      this.#ctx?.windows?.available !== true ||
      typeof this.#ctx?.windows?.showHost !== "function"
    ) {
      throw new Error("Host in-place navigation is unavailable on this CodexHost target.");
    }
    const route = buildSafeHostRoute({ threadId, roomId });
    await withTimeout(
      Promise.resolve().then(() => this.#ctx.windows.showHost(route)),
      HOST_SERVICE_TIMEOUT_MS,
    );
    return { navigated: true, route };
  }

  /** Read `ctx.activity.read()` with a short TTL cache so concurrent polls never hit Host IPC limits. */
  async readActivitySnapshot() {
    if (typeof this.#ctx?.activity?.read !== "function") return null;
    const now = Date.now();
    if (this.#activityCache.value && now - this.#activityCache.at < ACTIVITY_CACHE_TTL_MS) {
      return this.#activityCache.value;
    }
    if (this.#activityInflight) return this.#activityInflight;
    this.#activityInflight = withTimeout(
      Promise.resolve().then(() => this.#ctx.activity.read()),
      HOST_SERVICE_TIMEOUT_MS,
    )
      .then((snapshot) => {
        if (snapshot && typeof snapshot === "object") {
          this.#activityCache = { at: Date.now(), value: snapshot };
          return snapshot;
        }
        return this.#activityCache.value;
      })
      .catch(() => this.#activityCache.value)
      .finally(() => {
        this.#activityInflight = null;
      });
    return this.#activityInflight;
  }

  /**
   * Build a `threadId -> { state, pendingKind, updatedAt, harnessName, activeSubagents }`
   * live status index from `ctx.activity`. Aggregates CodexHost v0.52+ native subagent
   * sessions (`parentThreadId`, `agentNickname`, `agentRole`) onto their parent thread so
   * member busy/waiting status reflects running child subagents accurately.
   */
  async getThreadRuntimeMap() {
    const snapshot = await this.readActivitySnapshot();
    const map = new Map();
    if (!snapshot) return map;

    const latestPendingByThread = new Map();
    if (Array.isArray(snapshot.notifications)) {
      for (const item of snapshot.notifications) {
        if (!item || typeof item.threadId !== "string") continue;
        if (item.kind === "approval" || item.kind === "question") {
          const prev = latestPendingByThread.get(item.threadId);
          if (!prev || (item.revision ?? 0) >= (prev.revision ?? 0)) {
            latestPendingByThread.set(item.threadId, {
              kind: item.kind,
              revision: item.revision ?? 0,
            });
          }
        }
      }
    }

    const subagentsByParent = new Map();
    if (Array.isArray(snapshot.sessions)) {
      for (const session of snapshot.sessions) {
        if (!session || typeof session.threadId !== "string") continue;
        const pending =
          session.state === "waiting" ? latestPendingByThread.get(session.threadId)?.kind ?? "approval" : null;
        const parentThreadId =
          typeof session.parentThreadId === "string" && session.parentThreadId.trim()
            ? session.parentThreadId.trim()
            : null;
        const agentNickname =
          typeof session.agentNickname === "string" && session.agentNickname.trim()
            ? session.agentNickname.trim()
            : null;
        const agentRole =
          typeof session.agentRole === "string" && session.agentRole.trim()
            ? session.agentRole.trim()
            : null;
        map.set(session.threadId, {
          state: session.state || "idle",
          pendingKind: pending,
          updatedAt: typeof session.updatedAt === "number" ? session.updatedAt : null,
          harnessName: session.harness?.name ?? null,
          parentThreadId,
          agentNickname,
          agentRole,
          activeSubagents: [],
        });

        if (
          parentThreadId &&
          parentThreadId !== session.threadId &&
          (session.state === "running" || session.state === "waiting")
        ) {
          let list = subagentsByParent.get(parentThreadId);
          if (!list) {
            list = [];
            subagentsByParent.set(parentThreadId, list);
          }
          if (list.length < 16) {
            list.push({
              threadId: session.threadId,
              title: typeof session.title === "string" ? session.title.trim() : "",
              nickname: agentNickname,
              role: agentRole,
              state: session.state,
              pendingKind: pending,
            });
          }
        }
      }
    }

    // Attach active subagents onto parent entries (creating synthetic parent runtime entries if needed).
    for (const [parentThreadId, subagents] of subagentsByParent.entries()) {
      const hasWaitingSub = subagents.find((s) => s.state === "waiting") ?? null;
      const existing = map.get(parentThreadId);
      if (existing) {
        existing.activeSubagents = subagents;
        if (existing.state !== "waiting") {
          if (hasWaitingSub) {
            existing.state = "waiting";
            existing.pendingKind = existing.pendingKind ?? hasWaitingSub.pendingKind ?? "approval";
          } else if (existing.state !== "running") {
            existing.state = "running";
          }
        }
      } else {
        map.set(parentThreadId, {
          state: hasWaitingSub ? "waiting" : "running",
          pendingKind: hasWaitingSub ? hasWaitingSub.pendingKind ?? "approval" : null,
          updatedAt: null,
          harnessName: null,
          parentThreadId: null,
          agentNickname: null,
          agentRole: null,
          activeSubagents: subagents,
        });
      }
    }

    return map;
  }

  /** Cached, inflight-deduped & concurrency-bounded lookup of Harness display name via `ctx.harnesses.describe(id)`. */
  async describeHarness(harnessId) {
    if (!harnessId || typeof harnessId !== "string") return null;
    if (this.#harnessCache.has(harnessId)) return this.#harnessCache.get(harnessId);
    if (typeof this.#ctx?.harnesses?.describe !== "function") return null;
    if (this.#harnessInflight.has(harnessId)) return this.#harnessInflight.get(harnessId);
    const pending = (async () => {
      await this.#acquireHarnessSlot();
      try {
        const info = await withTimeout(
          Promise.resolve().then(() => this.#ctx.harnesses.describe(harnessId)),
          HOST_SERVICE_TIMEOUT_MS,
        );
        const result =
          info && typeof info === "object"
            ? {
                id: info.id || harnessId,
                name: typeof info.name === "string" && info.name.trim() ? info.name.trim() : harnessId,
              }
            : null;
        this.#harnessCache.set(harnessId, result);
        return result;
      } catch {
        return null;
      } finally {
        this.#releaseHarnessSlot();
        this.#harnessInflight.delete(harnessId);
      }
    })();
    this.#harnessInflight.set(harnessId, pending);
    return pending;
  }

  /** Enrich a normalized room's members with live runtime state, subagents, pending wakes, and harness labels. */
  async enrichRoom(room, runtimeMapOverride = null) {
    if (!room) return null;
    const runtimeMap = runtimeMapOverride ?? (await this.getThreadRuntimeMap());
    const isBusyState = (state) => state === "running" || state === "waiting";
    const pendingWakeIds = await derivePendingWakeMemberIds(this.#hostDataDir, room, (member) =>
      isBusyState(runtimeMap.get(member.threadId)?.state),
    ).catch(() => new Set());
    const members = await Promise.all(
      room.members.map(async (member) => {
        // Skip local activity matching for remote Peer members to avoid cross-host threadId collisions.
        const runtime = member.isRemote ? null : runtimeMap.get(member.threadId) ?? null;
        let harnessName = runtime?.harnessName ?? null;
        if (!harnessName && member.harnessId) {
          const described = await this.describeHarness(member.harnessId);
          harnessName = described?.name ?? null;
        }
        const activeSubagents = Array.isArray(runtime?.activeSubagents) ? runtime.activeSubagents : [];
        return {
          ...member,
          harnessName,
          // Host sessions also report how the last Turn ended ("completed" / "failed"): not busy.
          runtimeState: isBusyState(runtime?.state) ? runtime.state : "idle",
          lastTurnFailed: runtime?.state === "failed",
          pendingKind: runtime?.pendingKind ?? null,
          activeSubagents,
          activeSubagentCount: activeSubagents.length,
          hasPendingWake: pendingWakeIds.has(member.memberId),
        };
      }),
    );
    let runningMembersCount = 0;
    let waitingMembersCount = 0;
    let activeSubagentsCount = 0;
    for (const m of members) {
      if (m.status === "removed") continue;
      if (m.runtimeState === "running") runningMembersCount += 1;
      else if (m.runtimeState === "waiting") waitingMembersCount += 1;
      activeSubagentsCount += m.activeSubagentCount ?? 0;
    }
    return {
      ...room,
      members,
      liveActivity: {
        runningCount: runningMembersCount,
        waitingCount: waitingMembersCount,
        subagentCount: activeSubagentsCount,
      },
    };
  }

  async #callExternalApi(route, body) {
    const creds = await readHostCliCredentials(this.#hostDataDir);
    if (!creds) {
      throw new Error(
        "Local CodexHost external API is unavailable (cli-credentials.json not found or Host listener disabled).",
      );
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), BRIDGE_TIMEOUT_MS);
    try {
      const res = await fetch(`${creds.endpoint}${route}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${creds.token}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      let json = null;
      if (text) {
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
      }
      if (!res.ok) {
        const msg = json?.error?.message || json?.message || `HTTP ${res.status}`;
        throw new Error(msg);
      }
      return json;
    } catch (error) {
      if (error && typeof error === "object" && error.name === "AbortError") {
        throw new Error("CodexHost group API request timed out.");
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Post a human message or system notice (`notice: true`, wakes 0 agents) into a local Group Chat room.
   */
  async postGroupMessage({ roomId, content, targetMemberIds, replyToSeq, notice = false }) {
    if (typeof roomId !== "string" || !UUID_RE.test(roomId.trim())) {
      throw new Error("A valid Group Chat roomId (UUID) is required to post messages.");
    }
    const trimmed = typeof content === "string" ? content.trim() : "";
    if (!trimmed) throw new Error("Message content cannot be empty.");

    const payload = {
      roomId: roomId.trim(),
      content: trimmed,
    };
    if (notice) {
      payload.notice = true;
    } else if (Array.isArray(targetMemberIds) && targetMemberIds.length > 0) {
      payload.targetMemberIds = targetMemberIds.filter(
        (id) => typeof id === "string" && UUID_RE.test(id),
      );
    }
    if (Number.isInteger(replyToSeq) && replyToSeq > 0) {
      payload.replyToSeq = replyToSeq;
    }
    return this.#callExternalApi("/v1/group/post", payload);
  }

  /**
   * Read current shared room memory and atomically upsert the `group-task-board` protocol section
   * with optimistic `expectedVersion` concurrency protection and per-room UTF-8 byte budget checks.
   */
  async syncMemoryProtocol({ roomId, protocolBlock, maxBytes = GROUP_MEMORY_DEFAULT_MAX_BYTES }) {
    if (typeof roomId !== "string" || !UUID_RE.test(roomId.trim())) {
      throw new Error("A valid Group Chat roomId (UUID) is required to sync shared room memory.");
    }
    const id = roomId.trim();
    const current = await this.#callExternalApi("/v1/group/memory/read", { roomId: id });
    const existingText = typeof current?.content === "string" ? current.content : "";
    const expectedVersion = Number.isInteger(current?.memoryVersion) ? current.memoryVersion : 0;
    const merged = mergeProtocolIntoMemory(existingText, protocolBlock);
    const nextBytes = Buffer.byteLength(merged, "utf8");
    const limit = Number.isInteger(maxBytes) && maxBytes >= 1024 ? maxBytes : GROUP_MEMORY_DEFAULT_MAX_BYTES;
    if (nextBytes > limit) {
      throw new Error(
        `Merged room memory (${nextBytes} bytes) exceeds this room's memory limit (${limit} bytes). Increase "Shared memory limit" in Group Settings or trim existing room memory first.`,
      );
    }
    if (merged === existingText) {
      return {
        updated: false,
        memoryVersion: expectedVersion,
        bytes: nextBytes,
        maxBytes: limit,
      };
    }
    const saved = await this.#callExternalApi("/v1/group/memory/update", {
      roomId: id,
      content: merged,
      expectedVersion,
    });
    return {
      updated: true,
      memoryVersion: saved?.memoryVersion ?? expectedVersion + 1,
      bytes: nextBytes,
      maxBytes: limit,
    };
  }
}
