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

test("McpTaskServer supports Streamable HTTP, 8 tools, slim roomTitle resolution, live activity, blockedBy handoff, and resources", async () => {
  const { hostDataDir, extDataDir } = await setupFixture();
  const store = new TaskBoardStore(extDataDir);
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
  const mcp = new McpTaskServer({ store, hostDataDir, bridge });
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

    // Initialize + session header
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
    assert.match(init.json.result.instructions, /Leader Mode/);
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

    // tools/list returns all 8 tools
    const listTools = await rpc(
      status.url,
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      authHeaders,
    );
    assert.equal(listTools.json.result.tools.length, 8);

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
    assert.match(ctxRes.json.result.content[0].text, /Leader mode: Codex Lead is the room leader/i);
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

    const ctxResolved = await handlers.get("context.resolve")({ sessionId: "thread-claude-1" });
    strictJsonCheck(ctxResolved);
    assert.equal(ctxResolved.mode, "group");
    assert.equal(ctxResolved.defaultAssignLeader, true);
    assert.equal(ctxResolved.room.leaderDisplayName, "Codex Lead");
    assert.equal(ctxResolved.room.liveActivity.runningCount, 1);
    assert.equal(ctxResolved.sourceMessages["5"].senderName, "Human");

    // Recent messages query
    const recentMsgs = await handlers.get("room.messages")({ roomId: ROOM_ID, limit: 5 });
    strictJsonCheck(recentMsgs);
    assert.equal(recentMsgs.messages.length, 1);

    // Direct @follow-up posts canonical group-member:// link + targetMemberIds + replyToSeq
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
    assert.deepEqual(postCall.body.targetMemberIds, [CLAUDE_MEMBER_ID]);
    assert.equal(postCall.body.replyToSeq, 5);

    // Direct @follow-up with targetMode: "leader" targets the room leader even when task is assigned to another member
    const leaderPing = await handlers.get("group.postFollowUp")({
      scopeId: ROOM_ID,
      taskId: created.task.id,
      targetMode: "leader",
      locale: "zh-CN",
    });
    strictJsonCheck(leaderPing);
    assert.equal(leaderPing.targetName, "Codex Lead");

    // Create task using '领队' alias + notifyGroup: true dispatches directly to the leader
    const dispatched = await handlers.get("task.create")({
      scopeId: ROOM_ID,
      title: "Coordinate release checklist",
      assignee: "领队",
      notifyGroup: true,
      locale: "zh-CN",
    });
    strictJsonCheck(dispatched);
    assert.equal(dispatched.task.assigneeMemberId, CODEX_MEMBER_ID);
    assert.equal(dispatched.dispatch.sent, true);
    assert.equal(dispatched.dispatch.targetName, "Codex Lead");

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

    // Concurrent describeHarness deduplication keeps Host IPC count minimal
    assert.ok(describeHarnessCalls <= 2, `Expected <=2 harness IPC calls, got ${describeHarnessCalls}`);

    // Sync memory protocol is idempotent and preserves existing memory notes
    const memSync1 = await handlers.get("group.syncMemoryProtocol")({ scopeId: ROOM_ID, locale: "zh-CN" });
    strictJsonCheck(memSync1);
    assert.equal(memSync1.updated, true);
    assert.equal(memSync1.memoryVersion, 2);
    assert.match(mockHost.getMemory().memoryText, /Keep MCP zero-dependency/);
    assert.match(mockHost.getMemory().memoryText, /领队模式/);

    const memSync2 = await handlers.get("group.syncMemoryProtocol")({ scopeId: ROOM_ID, locale: "zh-CN" });
    assert.equal(memSync2.updated, false);
    assert.equal(memSync2.memoryVersion, 2);

    // Regression: group.postFollowUp must ignore removed assignees and fall back to the active room leader
    const removedAssigned = await handlers.get("task.create")({
      scopeId: ROOM_ID,
      title: "Orphaned task owned by removed member",
      assignee: REMOVED_MEMBER_ID,
      notifyGroup: true,
      locale: "zh-CN",
    });
    strictJsonCheck(removedAssigned);
    assert.equal(removedAssigned.dispatch.sent, true);
    assert.equal(removedAssigned.dispatch.targetName, "Codex Lead");

    const removedFollowUp = await handlers.get("group.postFollowUp")({
      scopeId: ROOM_ID,
      taskId: removedAssigned.task.id,
      locale: "zh-CN",
    });
    strictJsonCheck(removedFollowUp);
    assert.equal(removedFollowUp.targetName, "Codex Lead");
    const lastPostCall = mockHost.calls.filter((c) => c.url === "/v1/group/post").at(-1);
    assert.deepEqual(lastPostCall.body.targetMemberIds, [CODEX_MEMBER_ID]);

    // Clear completed tasks
    await handlers.get("task.update")({ scopeId: ROOM_ID, taskId: created.task.id, patch: { status: "done" } });
    const cleared = await handlers.get("tasks.clearCompleted")({ scopeId: ROOM_ID });
    strictJsonCheck(cleared);
    assert.equal(cleared.removedCount, 1);
    assert.equal(cleared.board.tasks.length, 2);

    // Manifest sanity check
    const manifest = JSON.parse(await readFile(path.resolve("manifest.json"), "utf8"));
    assert.equal(manifest.manifestVersion, 2);
    assert.equal(manifest.version, "1.1.2");
  } finally {
    await dispose?.();
    await mockHost.close();
    await rm(hostDataDir, { recursive: true, force: true });
  }
});
