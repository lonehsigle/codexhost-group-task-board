import { constants } from "node:fs";
import { open, readFile } from "node:fs/promises";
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
// Starting a child waits for its agent to boot. Only the background sweep calls it, never an RPC.
const DELEGATE_START_TIMEOUT_MS = 90_000;
const THREAD_READ_TIMEOUT_MS = 15_000;
const HOST_SERVICE_TIMEOUT_MS = 2_500;
const ACTIVITY_CACHE_TTL_MS = 1_200;
// Strictly below CodexHost v0.49+ backend IPC harness lane ceiling (16 concurrent requests).
const MAX_CONCURRENT_HARNESS_DESCRIBES = 8;

const MAX_HOST_ROUTE_LENGTH = 2_048;
const DEFAULT_EXTERNAL_CLIENT_PORT = 4398;
export const LOCAL_CLI_GROUP_POST_FORBIDDEN_CODE = "LOCAL_CLI_GROUP_POST_FORBIDDEN";

export const KNOWN_HARNESS_LABELS = {
  codex: "Codex",
  "codex-usage": "Codex",
  "claude-code": "Claude Code",
  opencode: "OpenCode",
  "deepseek-harness": "DeepSeek Harness",
  codebuddy: "CodeBuddy",
  "command-code": "Command Code",
  devin: "Devin",
  pi: "Pi",
  omp: "Oh My Pi",
  zcode: "ZCode",
  "gemini-cli": "Gemini CLI",
  hermes: "Hermes",
  antigravity: "Antigravity",
  "cursor-cli": "Cursor CLI",
  "kimi-code": "Kimi Code",
  "kiro-cli": "Kiro CLI",
  "minimax-code": "MiniMax Code",
  doubao: "Doubao",
  workbuddy: "WorkBuddy",
  "workbuddy-cn": "WorkBuddy CN",
  qoder: "Qoder",
  "qoder-cn": "Qoder CN",
  "qwen-code": "Qwen Code",
  copilot: "GitHub Copilot",
  grok: "Grok",
  "grok-bot": "Grok Bot",
  muse: "Muse Code",
  "muse-app": "Meta Muse",
};

export function formatFallbackHarnessLabel(harnessId) {
  const key = String(harnessId ?? "").trim();
  if (!key) return null;
  return KNOWN_HARNESS_LABELS[key.toLowerCase()] ?? null;
}

function validateLoopbackEndpoint(rawEndpoint) {
  if (typeof rawEndpoint !== "string" || !rawEndpoint.trim()) return null;
  let endpoint;
  try {
    endpoint = new URL(rawEndpoint.trim());
  } catch {
    return null;
  }
  if (
    endpoint.protocol !== "http:" ||
    endpoint.hostname !== "127.0.0.1" ||
    endpoint.username ||
    endpoint.password ||
    (endpoint.pathname !== "/" && endpoint.pathname !== "") ||
    endpoint.search ||
    endpoint.hash
  ) {
    return null;
  }
  return endpoint.origin;
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/**
 * Read `<CODEXHOST_DATA_DIR>/external-client-endpoint.json` (contains loopback endpoint and PID,
 * without any token) for pairing with an explicitly registered dispatch client token.
 */
export async function readHostExternalEndpoint(hostDataDir) {
  const filePath = path.join(hostDataDir, "external-client-endpoint.json");
  let handle;
  try {
    handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch {
    return null;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size <= 0 || info.size > CLI_CREDENTIALS_MAX_BYTES) return null;
    let parsed;
    try {
      parsed = JSON.parse(await handle.readFile("utf8"));
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== "object" || parsed.schemaVersion !== 1) return null;
    const endpoint = validateLoopbackEndpoint(parsed.endpoint);
    if (!endpoint) return null;
    if (parsed.pid !== undefined && !isPidAlive(parsed.pid)) return null;
    return {
      endpoint,
      pid: Number.isSafeInteger(parsed.pid) ? parsed.pid : null,
      startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
    };
  } finally {
    await handle.close();
  }
}

/**
 * Resolve the local CodexHost External Client API connection.
 * Priority: explicit dispatch client token (extension setting -> CODEXHOST_CLIENT_TOKEN ->
 * CODEXHOST_CLIENT_TOKEN_FILE) paired with external-client-endpoint.json / cli-credentials.json,
 * falling back to automatic local-cli credentials (`cli-credentials.json`).
 */
export async function resolveHostApiConnection({
  hostDataDir,
  clientToken = "",
  env = process.env,
} = {}) {
  let namedToken = typeof clientToken === "string" ? clientToken.trim() : "";
  if (!namedToken && typeof env?.CODEXHOST_CLIENT_TOKEN === "string") {
    namedToken = env.CODEXHOST_CLIENT_TOKEN.trim();
  }
  if (!namedToken && typeof env?.CODEXHOST_CLIENT_TOKEN_FILE === "string" && env.CODEXHOST_CLIENT_TOKEN_FILE.trim()) {
    try {
      namedToken = (await readFile(env.CODEXHOST_CLIENT_TOKEN_FILE.trim(), "utf8")).trim();
    } catch {
      namedToken = "";
    }
  }

  const cliCreds = await readHostCliCredentials(hostDataDir);
  if (namedToken) {
    const descriptor = await readHostExternalEndpoint(hostDataDir);
    if (descriptor) {
      return {
        endpoint: descriptor.endpoint,
        token: namedToken,
        pid: descriptor.pid,
        startedAt: descriptor.startedAt,
        authMode: "named-client",
      };
    }
    if (cliCreds) {
      return {
        endpoint: cliCreds.endpoint,
        token: namedToken,
        pid: cliCreds.pid,
        startedAt: cliCreds.startedAt,
        authMode: "named-client",
      };
    }
    const rawPort = typeof env?.CODEXHOST_EXTERNAL_CLIENT_PORT === "string"
      ? env.CODEXHOST_EXTERNAL_CLIENT_PORT.trim()
      : "";
    if (rawPort && rawPort.toLowerCase() !== "off") {
      const port = Number(rawPort);
      if (Number.isInteger(port) && port >= 1 && port <= 65_535) {
        return {
          endpoint: `http://127.0.0.1:${port}`,
          token: namedToken,
          pid: null,
          startedAt: "",
          authMode: "named-client",
        };
      }
    }
    return {
      endpoint: `http://127.0.0.1:${DEFAULT_EXTERNAL_CLIENT_PORT}`,
      token: namedToken,
      pid: null,
      startedAt: "",
      authMode: "named-client",
    };
  }

  if (cliCreds) {
    return {
      ...cliCreds,
      authMode: "local-cli",
    };
  }
  return null;
}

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
  #getClientToken;
  #env;
  #groupPostBlockedByLocalCli = false;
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

  constructor({ hostDataDir, ctx = null, getClientToken = null, env = process.env }) {
    this.#hostDataDir = hostDataDir;
    this.#ctx = ctx;
    this.#getClientToken = typeof getClientToken === "function" ? getClientToken : () => "";
    this.#env = env;
  }

  resetGroupPostBlock() {
    this.#groupPostBlockedByLocalCli = false;
  }

  /** Check whether the local CodexHost External Client listener is reachable via named client token or cli-credentials.json. */
  async getBridgeStatus() {
    const conn = await resolveHostApiConnection({
      hostDataDir: this.#hostDataDir,
      clientToken: this.#getClientToken(),
      env: this.#env,
    });
    const hasNamedClientToken = conn?.authMode === "named-client";
    if (hasNamedClientToken) this.#groupPostBlockedByLocalCli = false;
    return {
      available: conn !== null,
      endpoint: conn?.endpoint ?? null,
      authMode: conn?.authMode ?? "none",
      hasNamedClientToken,
      groupPostBlockedByLocalCli: !hasNamedClientToken && this.#groupPostBlockedByLocalCli,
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
        // Isolate cross-device Peer thread IDs (`peer:<hostId>:...`) from local room runtime state
        if (session.threadId.startsWith("peer:")) continue;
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
          harnessName = described?.name ?? formatFallbackHarnessLabel(member.harnessId);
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

  async #callExternalApi(route, body, { timeoutMs = BRIDGE_TIMEOUT_MS } = {}) {
    const creds = await resolveHostApiConnection({
      hostDataDir: this.#hostDataDir,
      clientToken: this.#getClientToken(),
      env: this.#env,
    });
    if (!creds) {
      throw new Error(
        "Local CodexHost external API is unavailable (cli-credentials.json / external-client-endpoint.json not found or Host listener disabled).",
      );
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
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
        const rawCode = json?.error?.code ?? null;
        const msg = json?.error?.message || json?.message || `HTTP ${res.status}`;
        if (
          route === "/v1/group/post" &&
          creds.authMode === "local-cli" &&
          rawCode === "FORBIDDEN" &&
          /local cli credentials cannot post group messages/iu.test(msg)
        ) {
          this.#groupPostBlockedByLocalCli = true;
          throw Object.assign(
            new Error(
              "CodexHost v0.65+ forbids local-cli credentials from posting group messages. Run `codexhost client add group-task-board --scope dispatch` and paste the chc_... token into extension setting `hostClientToken` (or set CODEXHOST_CLIENT_TOKEN).",
            ),
            {
              code: LOCAL_CLI_GROUP_POST_FORBIDDEN_CODE,
              permanent: true,
            },
          );
        }
        // `permanent` separates an answer from the Host from a request that got no answer.
        throw Object.assign(new Error(msg), {
          code: rawCode,
          permanent: Boolean(json?.error) && rawCode !== "UNAUTHORIZED",
        });
      }
      if (route === "/v1/group/post") {
        this.#groupPostBlockedByLocalCli = false;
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

  /** Start a child Thread. The Host runs children unattended with full access. */
  startDelegate(input) {
    return this.#callExternalApi("/v1/delegate/start", input, { timeoutMs: DELEGATE_START_TIMEOUT_MS });
  }

  readThreadResult(threadId) {
    return this.#callExternalApi(
      "/v1/thread/read",
      { threadId, view: "result" },
      { timeoutMs: THREAD_READ_TIMEOUT_MS },
    );
  }

  cancelThread(threadId) {
    return this.#callExternalApi("/v1/thread/cancel", { threadId });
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
