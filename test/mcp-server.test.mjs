import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { activate } from "../backend/index.mjs";
import { HostGroupBridge } from "../backend/host-bridge.mjs";
import { McpTaskServer } from "../backend/mcp-server.mjs";
import { buildStdioBridgeScript } from "../backend/stdio-bridge-template.mjs";
import { TaskBoardStore } from "../backend/store.mjs";

const ROOM_ID = "22222222-2222-4222-8222-222222222222";
const CODEX_MEMBER_ID = "11111111-aaaa-4111-8111-111111111111";
const CLAUDE_MEMBER_ID = "22222222-bbbb-4222-8222-222222222222";
const REMOVED_MEMBER_ID = "33333333-cccc-4333-8333-333333333333";

async function setupFixture() {
  const hostDataDir = await mkdtemp(path.join(os.tmpdir(), "gtb-mcp-"));
  const extDataDir = path.join(hostDataDir, "host-extension-data", "group-task-board");
  const groupsDir = path.join(hostDataDir, "mapping-store", "groups");
  await mkdir(groupsDir, { recursive: true });
  await mkdir(extDataDir, { recursive: true });
  await writeFile(
    path.join(groupsDir, `${ROOM_ID}.json`),
    JSON.stringify({
      roomId: ROOM_ID,
      title: "Architecture Squad",
      defaultCwd: "/repo/demo",
      leaderMemberId: CODEX_MEMBER_ID,
      unmentionedPolicy: "none",
      unmentionedMemberId: CODEX_MEMBER_ID,
      allowAgentMentions: true,
      maxAgentHops: 10,
      relayPaused: false,
      lastSeq: 5,
      rosterVersion: 2,
      memoryVersion: 1,
      memoryMaxBytes: 4096,
      updatedAt: "2026-12-07T00:20:00.000Z",
      members: [
        {
          memberId: CODEX_MEMBER_ID,
          handle: "codex",
          displayName: "Codex Lead",
          threadId: "thread-codex-1",
          harnessId: "codex",
          status: "active",
          note: "Coordinates architecture and task breakdown",
          roleSnapshot: {
            slug: "architect",
            name: "Architect",
            avatar: "builtin:architect-otter",
            accentColor: "aqua",
          },
        },
        {
          memberId: CLAUDE_MEMBER_ID,
          handle: "claude",
          displayName: "Claude Reviewer",
          threadId: "thread-claude-1",
          harnessId: "claude-code",
          status: "active",
          note: "Reviews security and edge cases",
          roleSnapshot: {
            slug: "reviewer",
            name: "Reviewer",
            avatar: "builtin:reviewer-otter",
            accentColor: "rose",
          },
        },
        {
          memberId: REMOVED_MEMBER_ID,
          handle: "ghost",
          displayName: "Ghost Former",
          threadId: "thread-ghost-1",
          harnessId: "codex",
          status: "removed",
        },
      ],
    }),
  );
  await writeFile(
    path.join(groupsDir, `${ROOM_ID}.messages.jsonl`),
    JSON.stringify({
      roomId: ROOM_ID,
      seq: 5,
      messageId: "m-5",
      senderType: "user",
      senderName: "Human",
      content: `[@Codex Lead](group-member://${CODEX_MEMBER_ID}) please draft the MCP contract`,
      mentionedMemberIds: [CODEX_MEMBER_ID],
      hopCount: 0,
      createdAt: "2026-12-07T00:19:00.000Z",
    }) + "\n",
  );
  await writeFile(
    path.join(groupsDir, `${ROOM_ID}.memory.md`),
    "# Architecture Decisions\n- Keep MCP zero-dependency.\n",
  );
  return { hostDataDir, extDataDir };
}

async function startMockHostExternalApi(hostDataDir) {
  const calls = [];
  let memoryText = "# Architecture Decisions\n- Keep MCP zero-dependency.\n";
  let memoryVersion = 1;
  let seq = 5;
  const token = "chc_testtoken_123456789012345678901234567890123";

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    const auth = req.headers.authorization;
    if (auth !== `Bearer ${token}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Bad token" } }));
      return;
    }
    calls.push({ url: req.url, body });

    if (req.url === "/v1/group/post") {
      seq += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          room: { roomId: body.roomId, lastSeq: seq },
          message: { seq, content: body.content, senderType: body.notice ? "system" : "user" },
          awakenedMemberIds: body.notice ? [] : body.targetMemberIds ?? [],
        }),
      );
      return;
    }
    if (req.url === "/v1/group/memory/read") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          roomId: body.roomId,
          memoryVersion,
          content: memoryText,
          updatedAt: new Date().toISOString(),
        }),
      );
      return;
    }
    if (req.url === "/v1/group/memory/update") {
      if (body.expectedVersion !== undefined && body.expectedVersion !== memoryVersion) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "CONFLICT", message: "Version mismatch" } }));
        return;
      }
      memoryText = body.content;
      memoryVersion += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          room: { roomId: body.roomId, memoryVersion },
          memoryVersion,
          content: memoryText,
          updatedAt: new Date().toISOString(),
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const credPath = path.join(hostDataDir, "cli-credentials.json");
  await writeFile(
    credPath,
    JSON.stringify({
      schemaVersion: 1,
      endpoint: `http://127.0.0.1:${port}/`,
      token,
      pid: process.pid,
      startedAt: new Date().toISOString(),
    }),
    { mode: 0o600 },
  );
  if (process.platform !== "win32") {
    await chmod(credPath, 0o600);
  }
  return {
    calls,
    getMemory: () => ({ memoryText, memoryVersion }),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function rpc(url, body, headers = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    json: text ? JSON.parse(text) : null,
  };
}

test("McpTaskServer supports Streamable HTTP, dual-mode 8/10 tools, slim roomTitle resolution, live activity, blockedBy handoff, and resources", async () => {
  const { hostDataDir, extDataDir } = await setupFixture();
  const store = new TaskBoardStore(extDataDir);
  let autoCollab = false;
  const bridge = new HostGroupBridge({
    hostDataDir,
    ctx: {
      activity: {
        read: async () => ({
          epoch: "e1",
          revision: 3,
          running: 1,
          waiting: 1,
          sessions: [
            { threadId: "thread-codex-1", title: "Lead", project: "demo", state: "running", updatedAt: Date.now() },
            { threadId: "thread-claude-1", title: "Rev", project: "demo", state: "waiting", updatedAt: Date.now() },
          ],
          notifications: [
            { threadId: "thread-claude-1", key: "k1", kind: "approval", revision: 3 },
          ],
        }),
      },
      harnesses: {
        describe: async (id) => ({ id, name: id === "codex" ? "Codex" : "Claude Code" }),
      },
    },
  });
  const mcp = new McpTaskServer({
    store,
    hostDataDir,
    bridge,
    isAutoCollabEnabled: () => autoCollab,
  });
  try {
    const status = await mcp.start({ port: 0, token: "secret-123" });
    assert.equal(status.running, true);
    assert.ok(status.url);

    // Health endpoint works without auth token.
    const health = await fetch(status.healthUrl);
    assert.equal(health.status, 200);
    const healthJson = await health.json();
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.roomsCount, 1);

    // Missing token -> 401
    const unauth = await rpc(status.url, { jsonrpc: "2.0", id: 1, method: "ping" });
    assert.equal(unauth.status, 401);

    // Non-loopback Origin -> 403
    const badOrigin = await rpc(
      status.url,
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { authorization: "Bearer secret-123", origin: "https://evil.example" },
    );
    assert.equal(badOrigin.status, 403);

    const authHeaders = { authorization: "Bearer secret-123" };

    // Initialize + session header (manual mode by default)
    const init = await rpc(
      status.url,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", clientInfo: { name: "test", version: "1.0" } },
      },
      authHeaders,
    );
    assert.equal(init.status, 200);
    assert.equal(init.json.result.serverInfo.version, JSON.parse(await readFile("manifest.json", "utf8")).version);
    assert.equal(init.json.result.capabilities.tools.listChanged, true);
    assert.match(init.json.result.instructions, /Leader Mode/);
    assert.doesNotMatch(init.json.result.instructions, /group_task_claim/);
    const sessionId = init.headers.get("mcp-session-id");
    assert.ok(sessionId);

    // Notification returns 202 with no body
    const notif = await rpc(
      status.url,
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { ...authHeaders, "mcp-session-id": sessionId },
    );
    assert.equal(notif.status, 202);
    assert.equal(notif.json, null);

    // Default manual mode exposes 8 core tools (hides group_task_claim & group_task_dispatch)
    const listManualTools = await rpc(
      status.url,
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      authHeaders,
    );
    assert.equal(listManualTools.json.result.tools.length, 8);
    const manualToolNames = listManualTools.json.result.tools.map((t) => t.name);
    const schemas = Object.fromEntries(listManualTools.json.result.tools.map((tool) => [tool.name, tool.inputSchema.properties]));
    assert.equal(schemas.group_task_list.query.type, "string");
    assert.equal(schemas.group_task_update.expectedRevision.minimum, 0);
    assert.equal(schemas.group_task_delete.expectedRevision.minimum, 0);
    assert.ok(!manualToolNames.includes("group_task_claim"));
    assert.ok(!manualToolNames.includes("group_task_dispatch"));

    // Calling heavy collab tools while disabled returns a clear error
    const claimDenied = await rpc(
      status.url,
      {
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: { name: "group_task_claim", arguments: { roomId: ROOM_ID } },
      },
      authHeaders,
    );
    assert.equal(claimDenied.json.result.isError, true);
    assert.match(claimDenied.json.result.content[0].text, /Auto-dispatch collaboration mode is currently OFF/i);

    const dispatchDenied = await rpc(
      status.url,
      {
        jsonrpc: "2.0",
        id: 22,
        method: "tools/call",
        params: { name: "group_task_dispatch", arguments: { roomId: ROOM_ID, task: "#1" } },
      },
      authHeaders,
    );
    assert.equal(dispatchDenied.json.result.isError, true);
    assert.match(dispatchDenied.json.result.content[0].text, /Auto-dispatch collaboration mode is currently OFF/i);

    // Turning auto-collab ON dynamically expands tools/list to 10 tools
    autoCollab = true;
    const listAutoTools = await rpc(
      status.url,
      { jsonrpc: "2.0", id: 23, method: "tools/list" },
      authHeaders,
    );
    assert.equal(listAutoTools.json.result.tools.length, 10);
    const toolNames = listAutoTools.json.result.tools.map((t) => t.name);
    assert.ok(toolNames.includes("group_task_claim"));
    assert.ok(toolNames.includes("group_task_dispatch"));
    autoCollab = false;

    // 1. group_rooms_list exposes Leader Mode & live activity without '@' prefix
    const roomsRes = await rpc(
      status.url,
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "group_rooms_list", arguments: {} } },
      authHeaders,
    );
    assert.equal(roomsRes.json.result.isError, false);
    assert.equal(roomsRes.json.result.structuredContent.rooms[0].mode, "leader");
    assert.equal(roomsRes.json.result.structuredContent.rooms[0].members[0].runtimeState, "running");
    assert.equal(roomsRes.json.result.structuredContent.rooms[0].members[1].pendingKind, "approval");
    assert.doesNotMatch(roomsRes.json.result.content[0].text, /@codex|@claude/i);

    // 2. group_room_context resolved via slim roomTitle + you
    const ctxRes = await rpc(
      status.url,
      {
        jsonrpc: "2.0",
        id: 31,
        method: "tools/call",
        params: {
          name: "group_room_context",
          arguments: {
            roomTitle: "Architecture Squad",
            you: "Claude Reviewer",
            includeMemory: true,
            recentMessagesLimit: 5,
          },
        },
      },
      authHeaders,
    );
    assert.equal(ctxRes.json.result.isError, false);
    assert.equal(ctxRes.json.result.structuredContent.scopeId, ROOM_ID);
    assert.match(ctxRes.json.result.content[0].text, /Leader mode \(manual collaboration\): Codex Lead is the room leader/i);
    assert.doesNotMatch(ctxRes.json.result.content[0].text, /group_task_claim/);
    assert.match(ctxRes.json.result.content[0].text, /Keep MCP zero-dependency/);
    assert.match(ctxRes.json.result.content[0].text, /#5/);

    // 3. group_task_create via threadId auto-resolution with priority & sourceMessageSeq
    const createRes = await rpc(
      status.url,
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "group_task_create",
          arguments: {
            threadId: "thread-codex-1",
            title: "Design plugin MCP contract",
            assignee: "Claude Reviewer",
            status: "in_progress",
            priority: "high",
            progressNote: "Drafted 8 tools",
            detail: "## Contract\nAll tools scoped by `roomId`.",
            artifacts: ["Spec|docs/mcp-spec.md"],
            sourceMessageSeq: 5,
          },
        },
      },
      authHeaders,
    );
    assert.equal(createRes.json.result.isError, false);
    const createdTask = createRes.json.result.structuredContent.task;
    assert.equal(createdTask.shortId, 1);
    assert.equal(createdTask.assignee, "Claude Reviewer");
    assert.equal(createdTask.assigneeMemberId, CLAUDE_MEMBER_ID);
    assert.equal(createdTask.createdBy, "Codex Lead");
    assert.equal(createdTask.priority, "high");

    // Create a downstream dependent task #2 blocked by #1
    const createRes2 = await rpc(
      status.url,
      {
        jsonrpc: "2.0",
        id: 41,
        method: "tools/call",
        params: {
          name: "group_task_create",
          arguments: {
            roomTitle: "Architecture Squad",
            title: "Publish release zip",
            assignee: "Codex Lead",
            blockedBy: ["#1"],
          },
        },
      },
      authHeaders,
    );
    assert.equal(createRes2.json.result.isError, false);
    assert.deepEqual(createRes2.json.result.structuredContent.task.blockedBy, [1]);

    // Create a task #3 with mixed numeric + free-text prerequisites
    const createRes3 = await rpc(
      status.url,
      {
        jsonrpc: "2.0",
        id: 42,
        method: "tools/call",
        params: {
          name: "group_task_create",
          arguments: {
            roomTitle: "Architecture Squad",
            title: "Open public release announcement",
            assignee: "Codex Lead",
            blockedBy: ["#2", "Wait for security sign-off"],
          },
        },
      },
      authHeaders,
    );
    assert.equal(createRes3.json.result.isError, false);
    assert.deepEqual(createRes3.json.result.structuredContent.task.blockedBy, [
      2,
      "Wait for security sign-off",
    ]);

    const getMixedRes = await rpc(
      status.url,
      {
        jsonrpc: "2.0",
        id: 43,
        method: "tools/call",
        params: { name: "group_task_get", arguments: { roomId: ROOM_ID, task: "#3" } },
      },
      authHeaders,
    );
    assert.match(getMixedRes.json.result.content[0].text, /#2/);
    assert.match(getMixedRes.json.result.content[0].text, /Wait for security sign-off/);

    // Regression: filtered group_task_list MUST still see open upstream #1 and report [waits #1], not [deps ready]!
    const filteredTodoList = await rpc(
      status.url,
      {
        jsonrpc: "2.0",
        id: 421,
        method: "tools/call",
        params: {
          name: "group_task_list",
          arguments: { roomId: ROOM_ID, status: "todo", assignee: "Codex Lead" },
        },
      },
      authHeaders,
    );
    assert.equal(filteredTodoList.json.result.isError, false);
    assert.match(filteredTodoList.json.result.content[0].text, /\[waits #1\]/);
    assert.doesNotMatch(filteredTodoList.json.result.content[0].text, /\[deps ready\]/);

    const callTool = async (name, args) => {
      const response = await rpc(status.url, {
        jsonrpc: "2.0", id: 422, method: "tools/call",
        params: { name, arguments: { roomId: ROOM_ID, ...args } },
      }, authHeaders);
      return response.json.result;
    };
    const query = { status: "todo", query: "@Codex RELEASE", limit: 1 };
    const page = await callTool("group_task_list", query);
    assert.match(page.content[0].text, /\[waits #1\]/);
    assert.equal(page.structuredContent.counts.total, 3);
    assert.equal(page.structuredContent.total, 2);
    assert.equal(page.structuredContent.count, 1);
    assert.equal(page.structuredContent.nextOffset, 1);
    assert.equal(page.structuredContent.tasks[0].shortId, 2);
    const last = await callTool("group_task_list", { ...query, offset: page.structuredContent.nextOffset });
    assert.equal(last.structuredContent.tasks[0].shortId, 3);
    assert.equal(last.structuredContent.nextOffset, null);
    const files = await callTool("group_task_list", { query: "#1 mcp-spec.md @claude" });
    assert.equal(files.structuredContent.tasks[0].id, createdTask.id);
    for (const invalid of [{ offset: -1 }, { limit: 201 }, { limit: 0 }, { query: true }]) {
      assert.equal((await callTool("group_task_list", invalid)).isError, true);
    }

    // Regression: group_task_update without actor/threadId/you defaults updatedBy to "agent", not "human"
    const anonUpdate = await rpc(
      status.url,
      {
        jsonrpc: "2.0",
        id: 422,
        method: "tools/call",
        params: {
          name: "group_task_update",
          arguments: {
            roomId: ROOM_ID,
            task: "#2",
            progressNote: "Queued by MCP worker",
          },
        },
      },
      authHeaders,
    );
    assert.equal(anonUpdate.json.result.isError, false);
    assert.equal(anonUpdate.json.result.structuredContent.task.updatedBy, "agent");
    for (const name of ["group_task_update", "group_task_delete"]) {
      const stale = await callTool(name, { task: "#2", expectedRevision: page.structuredContent.tasks[0].revision });
      assert.equal(stale.isError, true);
      assert.match(stale.content[0].text, /TASK_CONFLICT/);
    }

    // 4. group_task_get returns source message #5 excerpt & dependency info
    const getRes = await rpc(
      status.url,
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "group_task_get", arguments: { roomId: ROOM_ID, task: "#1" } },
      },
      authHeaders,
    );
    assert.match(getRes.json.result.content[0].text, /Design plugin MCP contract/);
    assert.match(getRes.json.result.content[0].text, /please draft the MCP contract/);

    // 5. Completing #1 as non-leader triggers BOTH newlyUnblocked (#2) and Leader Mode handoff hint!
    const updateRes = await rpc(
      status.url,
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "group_task_update",
          arguments: {
            threadId: "thread-claude-1",
            task: "#1",
            status: "done",
            addArtifacts: ["UI Preview|docs/preview.png"],
          },
        },
      },
      authHeaders,
    );
    assert.equal(updateRes.json.result.isError, false);
    assert.equal(updateRes.json.result.structuredContent.newlyUnblocked.length, 1);
    assert.match(updateRes.json.result.content[0].text, /Newly unblocked downstream tasks.*#2/);
    assert.match(updateRes.json.result.content[0].text, /Leader Mode: report concisely to leader Codex Lead/);

    // 6. group_task_list + resources/read (brief & context)
    const listRes = await rpc(
      status.url,
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "group_task_list", arguments: { roomId: ROOM_ID, priority: "high" } },
      },
      authHeaders,
    );
    assert.equal(listRes.json.result.structuredContent.tasks.length, 1);

    const readContext = await rpc(
      status.url,
      {
        jsonrpc: "2.0",
        id: 8,
        method: "resources/read",
        params: { uri: `group-task-board://room/${ROOM_ID}/context` },
      },
      authHeaders,
    );
    assert.match(readContext.json.result.contents[0].text, /Architecture Squad/);
    assert.match(readContext.json.result.contents[0].text, /Leader Mode/);

    // 7. group_task_delete
    const delRes = await rpc(
      status.url,
      {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "group_task_delete", arguments: { roomId: ROOM_ID, task: "#1" } },
      },
      authHeaders,
    );
    assert.equal(delRes.json.result.isError, false);
    assert.equal((await store.getBoard(ROOM_ID)).tasks.length, 2);

    // Regression: stdio bridge converts HTTP 401/non-2xx into a valid JSON-RPC -32000 error with matching id
    const bridgeFile = path.join(extDataDir, "mcp-stdio-bridge-test.mjs");
    await writeFile(bridgeFile, buildStdioBridgeScript(), "utf8");
    const bridgeStdout = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [bridgeFile], {
        env: {
          ...process.env,
          GROUP_TASK_BOARD_MCP_URL: status.url,
          GROUP_TASK_BOARD_MCP_TOKEN: "wrong-token",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (chunk) => {
        out += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk) => {
        err += chunk.toString("utf8");
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) reject(new Error(`Bridge exited ${code}: ${err}`));
        else resolve(out);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 77, method: "ping" })}\n`);
      child.stdin.end();
    });
    const bridgeReply = JSON.parse(bridgeStdout.trim());
    assert.equal(bridgeReply.jsonrpc, "2.0");
    assert.equal(bridgeReply.id, 77);
    assert.equal(bridgeReply.error.code, -32000);
    assert.match(bridgeReply.error.message, /HTTP 401/);
  } finally {
    await mcp.stop();
    await rm(hostDataDir, { recursive: true, force: true });
  }
});

test("backend activate(ctx) integrates Host bridge (follow-up, system notice, shared memory sync), activity API, and JSON-safe RPCs", async () => {
  const { hostDataDir, extDataDir } = await setupFixture();
  const mockHost = await startMockHostExternalApi(hostDataDir);
  let savedSettings = { mcpEnabled: true, mcpPort: 49842, mcpToken: "", pollIntervalSec: 2, defaultAssignLeader: true };
  let writeSettingsCount = 0;
  let describeHarnessCalls = 0;
  const handlers = new Map();
  let dispose;
  try {
    dispose = await activate({
      extensionId: "group-task-board",
      extensionDir: path.resolve("."),
      dataDir: extDataDir,
      readSettings: async () => savedSettings,
      writeSettings: async (next) => {
        writeSettingsCount += 1;
        savedSettings = next;
        return savedSettings;
      },
      activity: {
        read: async () => ({
          epoch: "e2",
          revision: 1,
          running: 1,
          waiting: 0,
          sessions: [
            { threadId: "thread-codex-1", title: "Lead", project: "demo", state: "running", updatedAt: Date.now() },
          ],
          notifications: [],
        }),
      },
      harnesses: {
        describe: async (id) => {
          describeHarnessCalls += 1;
          return { id, name: id === "codex" ? "Codex" : "Claude Code" };
        },
      },
      handle: (method, fn) => {
        handlers.set(method, fn);
      },
    });

    const strictJsonCheck = (value) => {
      JSON.stringify(value, (_k, v) => {
        if (v === undefined || typeof v === "function" || typeof v === "symbol") {
          throw new TypeError("Not a JSON value");
        }
        return v;
      });
    };

    const status = await handlers.get("status")();
    strictJsonCheck(status);
    assert.equal(status.mcp.running, true);
    assert.equal(status.bridge.available, true);
    assert.equal(status.bridge.hasActivityApi, true);
    // Default mode is manual collaboration (autoDispatchOnIdle=false, 8 tools, dispatcher off)
    assert.equal(status.settings.autoDispatchOnIdle, false);
    assert.equal(status.dispatcher.enabled, false);
    assert.equal(status.tools.length, 8);

    const scopeProbe = await handlers.get("session.scope")({ sessionId: "thread-claude-1" });
    strictJsonCheck(scopeProbe);
    assert.equal(scopeProbe.scopeId, ROOM_ID);

    const created = await handlers.get("task.create")({
      scopeId: ROOM_ID,
      title: "Review UI layout",
      assignee: CLAUDE_MEMBER_ID,
      priority: "high",
      needsHuman: true,
      sourceMessageSeq: 5,
    });
    strictJsonCheck(created);
    assert.equal(created.task.shortId, 1);
    assert.equal(created.task.assignee, "Claude Reviewer");

    // In default manual mode, task.dispatch (auto) & task.claim reject cleanly,
    // and task.create(notifyGroup: true) does not auto-dispatch or queue.
    await assert.rejects(
      () => handlers.get("task.dispatch")({ scopeId: ROOM_ID, taskId: created.task.id, mode: "auto" }),
      /未开启|Auto-dispatch/i,
    );
    await assert.rejects(
      () => handlers.get("task.claim")({ scopeId: ROOM_ID, taskId: created.task.id }),
      /未开启|Auto-dispatch/i,
    );
    const manualCreateNoDispatch = await handlers.get("task.create")({
      scopeId: ROOM_ID,
      title: "Manual mode task stays plain",
      assignee: CLAUDE_MEMBER_ID,
      notifyGroup: true,
      locale: "zh-CN",
    });
    strictJsonCheck(manualCreateNoDispatch);
    assert.equal(manualCreateNoDispatch.dispatch.disabled, true);
    assert.equal(manualCreateNoDispatch.dispatch.sent, false);
    assert.equal(manualCreateNoDispatch.task.dispatchState, "none");

    const ctxResolved = await handlers.get("context.resolve")({ sessionId: "thread-claude-1" });
    strictJsonCheck(ctxResolved);
    assert.equal(ctxResolved.mode, "group");
    assert.equal(ctxResolved.defaultAssignLeader, true);
    assert.equal(ctxResolved.autoDispatchOnIdle, false);
    assert.equal(ctxResolved.room.leaderDisplayName, "Codex Lead");
    assert.equal(ctxResolved.room.liveActivity.runningCount, 1);
    assert.equal(ctxResolved.sourceMessages["5"].senderName, "Human");

    // Recent messages query
    const recentMsgs = await handlers.get("room.messages")({ roomId: ROOM_ID, limit: 5 });
    strictJsonCheck(recentMsgs);
    assert.equal(recentMsgs.messages.length, 1);

    // Direct @follow-up in manual mode posts canonical group-member:// link without group_task_claim or dispatchState mutation
    const followUp = await handlers.get("group.postFollowUp")({
      scopeId: ROOM_ID,
      taskId: created.task.id,
      locale: "zh-CN",
    });
    strictJsonCheck(followUp);
    assert.equal(followUp.seq, 6);
    assert.equal(followUp.targetName, "Claude Reviewer");
    const postCall = mockHost.calls.find((c) => c.url === "/v1/group/post");
    assert.ok(postCall.body.content.includes(`[@Claude Reviewer](group-member://${CLAUDE_MEMBER_ID})`));
    assert.doesNotMatch(postCall.body.content, /group_task_claim/);
    assert.deepEqual(postCall.body.targetMemberIds, [CLAUDE_MEMBER_ID]);
    assert.equal(postCall.body.replyToSeq, 5);
    const boardAfterManualFollowUp = await handlers.get("board.get")({ scopeId: ROOM_ID });
    const createdAfterManualFollowUp = boardAfterManualFollowUp.board.tasks.find((t) => t.id === created.task.id);
    assert.equal(createdAfterManualFollowUp.dispatchState, "none");

    // Direct @follow-up with targetMode: "leader" targets the room leader even when task is assigned to another member
    const leaderPing = await handlers.get("group.postFollowUp")({
      scopeId: ROOM_ID,
      taskId: created.task.id,
      targetMode: "leader",
      locale: "zh-CN",
    });
    strictJsonCheck(leaderPing);
    assert.equal(leaderPing.targetName, "Codex Lead");

    // Sync memory protocol in manual mode writes classic manual rules (no group_task_claim / group_task_dispatch)
    const memSyncManual = await handlers.get("group.syncMemoryProtocol")({ scopeId: ROOM_ID, locale: "zh-CN" });
    strictJsonCheck(memSyncManual);
    assert.equal(memSyncManual.updated, true);
    assert.equal(memSyncManual.memoryVersion, 2);
    assert.match(mockHost.getMemory().memoryText, /Keep MCP zero-dependency/);
    assert.match(mockHost.getMemory().memoryText, /领队模式/);
    assert.doesNotMatch(mockHost.getMemory().memoryText, /group_task_claim/);

    // Direct session.scope also maps raw roomId and group:<roomId> to the group board
    const byRoomIdScope = await handlers.get("session.scope")({ sessionId: ROOM_ID });
    assert.equal(byRoomIdScope.mode, "group");
    assert.equal(byRoomIdScope.scopeId, ROOM_ID);
    const byGroupPrefixScope = await handlers.get("session.scope")({ sessionId: `group:${ROOM_ID}` });
    assert.equal(byGroupPrefixScope.mode, "group");
    assert.equal(byGroupPrefixScope.scopeId, ROOM_ID);

    // System notice posts 0-token notice without @ mentions, never writes settings or restarts MCP
    const startedAtBeforeNotice = status.mcp.startedAt;
    const noticeRes = await handlers.get("group.postNotice")({ scopeId: ROOM_ID });
    strictJsonCheck(noticeRes);
    const noticeCall = mockHost.calls.filter((c) => c.url === "/v1/group/post").at(-1);
    assert.equal(noticeCall.body.notice, true);
    assert.doesNotMatch(noticeCall.body.content, /@Codex|@Claude/i);
    assert.equal(writeSettingsCount, 0);

    // Regression test: settings.sync (triggered by storage.onChange) must NEVER call writeSettings or restart MCP
    const syncRes = await handlers.get("settings.sync")({ ...savedSettings });
    strictJsonCheck(syncRes);
    assert.equal(writeSettingsCount, 0);
    assert.equal(syncRes.mcp.startedAt, startedAtBeforeNotice);

    // No-op settings.apply must also skip writeSettings and keep MCP server running without restart
    const noopApply = await handlers.get("settings.apply")({ mcpEnabled: true, mcpPort: 49842 });
    strictJsonCheck(noopApply);
    assert.equal(writeSettingsCount, 0);
    assert.equal(noopApply.mcp.startedAt, startedAtBeforeNotice);

    // Updating non-MCP setting (defaultAssignLeader) persists once but does NOT restart MCP server
    const nonMcpApply = await handlers.get("settings.apply")({ defaultAssignLeader: false });
    strictJsonCheck(nonMcpApply);
    assert.equal(writeSettingsCount, 1);
    assert.equal(nonMcpApply.settings.defaultAssignLeader, false);
    assert.equal(nonMcpApply.mcp.startedAt, startedAtBeforeNotice);

    // Enable Auto-Dispatch Heavy Collaboration via toggle without restarting MCP -> expands to 10 tools
    const enableHeavy = await handlers.get("settings.apply")({ autoDispatchOnIdle: true });
    strictJsonCheck(enableHeavy);
    assert.equal(enableHeavy.settings.autoDispatchOnIdle, true);
    assert.equal(enableHeavy.dispatcher.enabled, true);
    assert.equal(enableHeavy.mcp.startedAt, startedAtBeforeNotice);
    const statusAfterEnable = await handlers.get("status")();
    assert.equal(statusAfterEnable.tools.length, 10);

    // Create task using '领队' alias + notifyGroup: true: because Codex Lead is currently `running`,
    // smart auto-dispatch safely queues it on the board instead of interrupting the busy leader!
    const dispatched = await handlers.get("task.create")({
      scopeId: ROOM_ID,
      title: "Coordinate release checklist",
      assignee: "领队",
      notifyGroup: true,
      locale: "zh-CN",
    });
    strictJsonCheck(dispatched);
    assert.equal(dispatched.task.assigneeMemberId, CODEX_MEMBER_ID);
    assert.equal(dispatched.dispatch.action, "queued");
    assert.equal(dispatched.dispatch.queued, true);
    assert.equal(dispatched.dispatch.sent, false);
    assert.equal(dispatched.dispatch.queueReason, "member_busy");
    assert.equal(dispatched.dispatch.targetName, "Codex Lead");
    assert.equal(dispatched.task.dispatchState, "queued");

    // Creating a task for an IDLE member (Claude Reviewer) with notifyGroup: true dispatches immediately!
    const idleDispatched = await handlers.get("task.create")({
      scopeId: ROOM_ID,
      title: "Verify idle teammate instant dispatch",
      assignee: CLAUDE_MEMBER_ID,
      notifyGroup: true,
      locale: "zh-CN",
    });
    strictJsonCheck(idleDispatched);
    assert.equal(idleDispatched.dispatch.action, "dispatched");
    assert.equal(idleDispatched.dispatch.sent, true);
    assert.equal(idleDispatched.dispatch.targetName, "Claude Reviewer");
    assert.equal(idleDispatched.task.dispatchState, "dispatched");
    assert.ok(idleDispatched.task.dispatchMessageSeq > 0);

    // Concurrent describeHarness deduplication keeps Host IPC count minimal
    assert.ok(describeHarnessCalls <= 2, `Expected <=2 harness IPC calls, got ${describeHarnessCalls}`);

    // Re-syncing memory protocol after enabling heavy collab upgrades block idempotently with group_task_claim
    const memSync1 = await handlers.get("group.syncMemoryProtocol")({ scopeId: ROOM_ID, locale: "zh-CN" });
    strictJsonCheck(memSync1);
    assert.equal(memSync1.updated, true);
    assert.equal(memSync1.memoryVersion, 3);
    assert.match(mockHost.getMemory().memoryText, /Keep MCP zero-dependency/);
    assert.match(mockHost.getMemory().memoryText, /group_task_claim/);

    const memSync2 = await handlers.get("group.syncMemoryProtocol")({ scopeId: ROOM_ID, locale: "zh-CN" });
    assert.equal(memSync2.updated, false);
    assert.equal(memSync2.memoryVersion, 3);

    // Regression: removed assignee falls back to the active room leader (who is running -> safely queued on auto, dispatched on now)
    const removedAssigned = await handlers.get("task.create")({
      scopeId: ROOM_ID,
      title: "Orphaned task owned by removed member",
      assignee: REMOVED_MEMBER_ID,
      notifyGroup: true,
      locale: "zh-CN",
    });
    strictJsonCheck(removedAssigned);
    assert.equal(removedAssigned.dispatch.action, "queued");
    assert.equal(removedAssigned.dispatch.queued, true);
    assert.equal(removedAssigned.dispatch.queueReason, "member_busy");
    assert.equal(removedAssigned.dispatch.targetName, "Codex Lead");

    const removedFollowUp = await handlers.get("group.postFollowUp")({
      scopeId: ROOM_ID,
      taskId: removedAssigned.task.id,
      locale: "zh-CN",
    });
    strictJsonCheck(removedFollowUp);
    assert.equal(removedFollowUp.targetName, "Codex Lead");
    assert.equal(removedFollowUp.targetBusy, true);
    const lastPostCall = mockHost.calls.filter((c) => c.url === "/v1/group/post").at(-1);
    assert.deepEqual(lastPostCall.body.targetMemberIds, [CODEX_MEMBER_ID]);

    // Clear completed tasks
    await handlers.get("task.update")({ scopeId: ROOM_ID, taskId: created.task.id, patch: { status: "done" } });
    const completed = await handlers.get("task.create")({ scopeId: ROOM_ID, title: "Keep this one", status: "done" });
    const selection = { scopeId: ROOM_ID, taskIds: [created.task.id], expectedBoardVersion: completed.board.boardVersion };
    await assert.rejects(handlers.get("tasks.clearCompleted")({ ...selection, expectedBoardVersion: 0 }), /BOARD_CONFLICT/);
    const selected = await handlers.get("tasks.clearCompleted")(selection);
    assert.equal(selected.removedCount, 1);
    assert.equal(selected.board.tasks.some((task) => task.id === completed.task.id), true);
    assert.equal(selected.board.tasks.some((task) => task.id === created.task.id), false);
    const cleared = await handlers.get("tasks.clearCompleted")({ scopeId: ROOM_ID });
    strictJsonCheck(cleared);
    assert.equal(cleared.removedCount, 1);
    assert.equal(cleared.board.tasks.length, 4);

    // Manifest sanity check (autoDispatchOnIdle defaults to false)
    const manifest = JSON.parse(await readFile(path.resolve("manifest.json"), "utf8"));
    assert.equal(manifest.manifestVersion, 2);
    assert.equal(manifest.version, "1.10.0");
    const autoDispatchSchema = manifest.settingsSchema.find((s) => s.key === "autoDispatchOnIdle");
    assert.equal(autoDispatchSchema?.default, false);
  } finally {
    await dispose?.();
    await mockHost.close();
    await rm(hostDataDir, { recursive: true, force: true });
  }
});

test("End-to-end busy-member collaboration: leader queues tasks on board, member gets nextClaimable on done, and idle auto-dispatcher wakes teammate", async () => {
  const { hostDataDir, extDataDir } = await setupFixture();
  const mockHost = await startMockHostExternalApi(hostDataDir);
  let claudeState = "running"; // Claude Reviewer starts BUSY working on another task
  let codexState = "idle"; // Codex Lead is currently idle coordinating
  let savedSettings = {
    mcpEnabled: true,
    mcpPort: 49843,
    mcpToken: "",
    pollIntervalSec: 2,
    defaultAssignLeader: true,
    autoDispatchOnIdle: true,
  };
  const handlers = new Map();
  let dispose;
  try {
    dispose = await activate({
      extensionId: "group-task-board",
      extensionDir: path.resolve("."),
      dataDir: extDataDir,
      readSettings: async () => savedSettings,
      writeSettings: async (next) => {
        savedSettings = next;
        return savedSettings;
      },
      activity: {
        read: async () => ({
          epoch: "e-collab",
          revision: 9,
          running: claudeState === "running" ? 1 : 0,
          waiting: claudeState === "waiting" ? 1 : 0,
          sessions: [
            { threadId: "thread-codex-1", title: "Lead", project: "demo", state: codexState, updatedAt: Date.now() },
            { threadId: "thread-claude-1", title: "Rev", project: "demo", state: claudeState, updatedAt: Date.now() },
          ],
          notifications: [],
        }),
      },
      harnesses: {
        describe: async (id) => ({ id, name: id === "codex" ? "Codex" : "Claude Code" }),
      },
      __dispatcherOptions: {
        // This test drives sweeps by hand; a live timer would race it for the dispatch.
        pollIntervalMs: 60_000,
        idleStableMs: 50,
        memberCooldownMs: 50,
      },
      handle: (method, fn) => {
        handlers.set(method, fn);
      },
    });

    const status = await handlers.get("status")();
    const mcpUrl = status.mcp.url;
    assert.ok(mcpUrl);

    // 1. Claude already has task #1 in_progress; Leader creates #2 and #3 for busy Claude via MCP
    const t1Res = await rpc(mcpUrl, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "group_task_create",
        arguments: {
          threadId: "thread-codex-1",
          title: "Current active audit",
          assignee: "Claude Reviewer",
          status: "in_progress",
        },
      },
    });
    assert.equal(t1Res.json.result.isError, false);

    // Leader creates #2 with dispatch='auto' while Claude is BUSY -> safely parked in board queue!
    const t2Res = await rpc(mcpUrl, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "group_task_create",
        arguments: {
          threadId: "thread-codex-1",
          title: "Second audit queued while Claude works",
          assignee: "Claude Reviewer",
          priority: "high",
          dispatch: "auto",
          sourceMessageSeq: 5,
        },
      },
    });
    assert.equal(t2Res.json.result.isError, false);
    const t2Struct = t2Res.json.result.structuredContent;
    assert.equal(t2Struct.task.dispatchState, "queued");
    assert.equal(t2Struct.task.queueReason, "member_busy");
    assert.equal(t2Struct.dispatch.action, "queued");
    assert.equal(mockHost.calls.filter((c) => c.url === "/v1/group/post").length, 0);
    // Idle teammates are surfaced for optional reassignment
    assert.ok(t2Struct.idleCandidates.some((m) => m.displayName === "Codex Lead"));

    // Leader also creates #3 queued behind #2 (deps_pending)
    const t3Res = await rpc(mcpUrl, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "group_task_create",
        arguments: {
          threadId: "thread-codex-1",
          title: "Final verification after #2",
          assignee: "Claude Reviewer",
          blockedBy: ["#2"],
          dispatch: "queue",
        },
      },
    });
    assert.equal(t3Res.json.result.structuredContent.task.dispatchState, "queued");
    assert.equal(t3Res.json.result.structuredContent.task.queueReason, "deps_pending");

    // group_room_context exposes Claude's ready queued task & room workload
    const ctxForClaude = await rpc(mcpUrl, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "group_room_context",
        arguments: { roomTitle: "Architecture Squad", you: "Claude Reviewer" },
      },
    });
    assert.equal(ctxForClaude.json.result.structuredContent.yourClaimableTasks.length, 1);
    assert.equal(ctxForClaude.json.result.structuredContent.yourClaimableTasks[0].shortId, 2);
    assert.equal(ctxForClaude.json.result.structuredContent.queuedTasks.length, 2);
    assert.doesNotMatch(ctxForClaude.json.result.content[0].text, /@Codex|@Claude/i);

    // 2. Path A: Claude finishes #1 via group_task_update(status='done') -> receives nextClaimableForActor (#2)!
    const done1 = await rpc(mcpUrl, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "group_task_update",
        arguments: {
          threadId: "thread-claude-1",
          task: "#1",
          status: "done",
        },
      },
    });
    assert.equal(done1.json.result.isError, false);
    assert.equal(done1.json.result.structuredContent.nextClaimableForActor.length, 1);
    assert.equal(done1.json.result.structuredContent.nextClaimableForActor[0].shortId, 2);
    assert.match(done1.json.result.content[0].text, /group_task_claim/);

    // Claude atomically claims #2 without specifying task selector
    const claimed2 = await rpc(mcpUrl, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "group_task_claim",
        arguments: {
          threadId: "thread-claude-1",
          progressNote: "Picked up from board queue",
        },
      },
    });
    assert.equal(claimed2.json.result.isError, false);
    assert.equal(claimed2.json.result.structuredContent.claimed, true);
    assert.equal(claimed2.json.result.structuredContent.task.shortId, 2);
    assert.equal(claimed2.json.result.structuredContent.task.status, "in_progress");
    assert.equal(claimed2.json.result.structuredContent.task.dispatchState, "claimed");

    // 3. Path B: Claude completes #2 (unblocking #3) and finishes turn -> becomes IDLE!
    // Auto-dispatcher detects Claude is stably idle & #3 deps ready -> auto-@dispatches #3 in Group Chat!
    const done2 = await rpc(mcpUrl, {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "group_task_update",
        arguments: {
          threadId: "thread-claude-1",
          task: "#2",
          status: "done",
        },
      },
    });
    assert.equal(done2.json.result.structuredContent.newlyUnblocked[0]?.shortId, 3);

    // While Claude is still running, sweep must NOT dispatch #3 yet
    const sweepBusy = await handlers.get("dispatcher.sweep")();
    assert.equal(sweepBusy.dispatched.length, 0);

    // Now Claude becomes idle; wait past cache TTL (1.2s) + idleStableMs (50ms) and trigger sweep
    claudeState = "idle";
    await new Promise((r) => setTimeout(r, 1300));
    await handlers.get("dispatcher.sweep")(); // records idleSince
    await new Promise((r) => setTimeout(r, 80));
    const sweepIdle = await handlers.get("dispatcher.sweep")();
    assert.equal(sweepIdle.dispatched.length, 1);
    assert.equal(sweepIdle.dispatched[0].shortId, 3);
    assert.equal(sweepIdle.dispatched[0].memberId, CLAUDE_MEMBER_ID);

    // Verify Group Chat message uses canonical mention link for Claude and NO leading '@' on leader Codex Lead
    const postCalls = mockHost.calls.filter((c) => c.url === "/v1/group/post");
    assert.equal(postCalls.length, 1);
    assert.ok(postCalls[0].body.content.includes(`[@Claude Reviewer](group-member://${CLAUDE_MEMBER_ID})`));
    assert.doesNotMatch(postCalls[0].body.content, /@Codex/i);
    assert.deepEqual(postCalls[0].body.targetMemberIds, [CLAUDE_MEMBER_ID]);

    // Subsequent sweeps must NOT duplicate dispatch
    const sweepAgain = await handlers.get("dispatcher.sweep")();
    assert.equal(sweepAgain.dispatched.length, 0);

    // Overview exposes cross-room queued/dispatched tasks cleanly
    const overview = await handlers.get("board.overview")();
    assert.equal(overview.queuedTasks.length, 1);
    assert.equal(overview.queuedTasks[0].shortId, 3);
    assert.equal(overview.queuedTasks[0].dispatchState, "dispatched");

    // Cancelling dispatch queue via MCP group_task_dispatch(mode='cancel')
    const t4Res = await rpc(mcpUrl, {
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: {
        name: "group_task_create",
        arguments: {
          threadId: "thread-codex-1",
          title: "Manual queue then cancel",
          assignee: "Claude Reviewer",
          dispatch: "queue",
        },
      },
    });
    assert.equal(t4Res.json.result.structuredContent.task.dispatchState, "queued");
    const cancel4 = await rpc(mcpUrl, {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: {
        name: "group_task_dispatch",
        arguments: {
          threadId: "thread-codex-1",
          task: "#4",
          mode: "cancel",
        },
      },
    });
    assert.equal(cancel4.json.result.structuredContent.action, "cancelled");
    assert.equal(cancel4.json.result.structuredContent.task.dispatchState, "none");

    // 4. Safety checks: autoDispatchOnIdle=false pauses auto-dispatch; waiting state queues as member_waiting
    claudeState = "waiting";
    await new Promise((r) => setTimeout(r, 1300));
    const waitTask = await rpc(mcpUrl, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "group_task_create",
        arguments: {
          threadId: "thread-codex-1",
          title: "Queued while Claude waits approval",
          assignee: "Claude Reviewer",
          dispatch: "auto",
        },
      },
    });
    assert.equal(waitTask.json.result.structuredContent.task.dispatchState, "queued");
    assert.equal(waitTask.json.result.structuredContent.task.queueReason, "member_waiting");

    // Disable autoDispatchOnIdle without restarting MCP -> sweep skips dispatch & MCP shrinks back to 8 tools
    const mcpStartedAt = (await handlers.get("status")()).mcp.startedAt;
    const toggleOff = await handlers.get("settings.apply")({ autoDispatchOnIdle: false });
    assert.equal(toggleOff.settings.autoDispatchOnIdle, false);
    assert.equal(toggleOff.mcp.startedAt, mcpStartedAt);
    const toolsWhenOff = await rpc(mcpUrl, { jsonrpc: "2.0", id: 101, method: "tools/list" });
    assert.equal(toolsWhenOff.json.result.tools.length, 8);
    claudeState = "idle";
    await new Promise((r) => setTimeout(r, 1300));
    const skippedSweep = await handlers.get("dispatcher.sweep")();
    assert.equal(skippedSweep.dispatched.length, 0);

    // Dedup guard: if a chat message posted after queuedAt already @mentioned Claude with #5,
    // re-enabling autoDispatchOnIdle marks it dispatched WITHOUT posting a duplicate chat message!
    const dedupMsg = {
      roomId: ROOM_ID,
      seq: 20,
      messageId: "m-20",
      senderType: "agent",
      senderName: "Codex Lead",
      content: `[@Claude Reviewer](group-member://${CLAUDE_MEMBER_ID}) please handle #5 now`,
      mentionedMemberIds: [CLAUDE_MEMBER_ID],
      hopCount: 1,
      createdAt: new Date(Date.now() + 2_000).toISOString(),
    };
    const msgFile = path.join(hostDataDir, "mapping-store", "groups", `${ROOM_ID}.messages.jsonl`);
    const existingMsgs = await readFile(msgFile, "utf8");
    await writeFile(msgFile, `${existingMsgs}${JSON.stringify(dedupMsg)}\n`, "utf8");

    await handlers.get("settings.apply")({ autoDispatchOnIdle: true });
    const toolsWhenOnAgain = await rpc(mcpUrl, { jsonrpc: "2.0", id: 102, method: "tools/list" });
    assert.equal(toolsWhenOnAgain.json.result.tools.length, 10);
    await handlers.get("dispatcher.sweep")();
    await new Promise((r) => setTimeout(r, 80));
    const postCountBefore = mockHost.calls.filter((c) => c.url === "/v1/group/post").length;
    const dedupSweep = await handlers.get("dispatcher.sweep")();
    const postCountAfter = mockHost.calls.filter((c) => c.url === "/v1/group/post").length;
    assert.equal(dedupSweep.dispatched.length, 0);
    assert.equal(postCountAfter, postCountBefore);
    const boardAfterDedup = await handlers.get("board.get")({ scopeId: ROOM_ID });
    const t5 = boardAfterDedup.board.tasks.find((t) => t.shortId === 5);
    assert.equal(t5.dispatchState, "dispatched");
    assert.equal(t5.dispatchMessageSeq, 20);
  } finally {
    await dispose?.();
    await mockHost.close();
    await rm(hostDataDir, { recursive: true, force: true });
  }
});
