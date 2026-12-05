import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { activate } from "../backend/index.mjs";
import { McpTaskServer } from "../backend/mcp-server.mjs";
import { TaskBoardStore } from "../backend/store.mjs";

const ROOM_ID = "22222222-2222-4222-8222-222222222222";

async function setupFixture() {
  const hostDataDir = await mkdtemp(path.join(os.tmpdir(), "gtb-mcp-"));
  const extDataDir = path.join(hostDataDir, "host-extension-data", "group-task-board");
  await mkdir(path.join(hostDataDir, "mapping-store", "groups"), { recursive: true });
  await mkdir(extDataDir, { recursive: true });
  await writeFile(
    path.join(hostDataDir, "mapping-store", "groups", `${ROOM_ID}.json`),
    JSON.stringify({
      roomId: ROOM_ID,
      title: "Architecture Squad",
      defaultCwd: "/repo/demo",
      updatedAt: "2026-12-06T00:20:00.000Z",
      members: [
        {
          memberId: "m-codex",
          handle: "codex",
          displayName: "Codex Lead",
          threadId: "thread-codex-1",
          harnessId: "codex",
          status: "active",
        },
        {
          memberId: "m-claude",
          handle: "claude",
          displayName: "Claude Reviewer",
          threadId: "thread-claude-1",
          harnessId: "claude-code",
          status: "active",
        },
      ],
    }),
  );
  return { hostDataDir, extDataDir };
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

test("McpTaskServer supports Streamable HTTP, 7 tools, resources, auth token, and loopback guards", async () => {
  const { hostDataDir, extDataDir } = await setupFixture();
  const store = new TaskBoardStore(extDataDir);
  const mcp = new McpTaskServer({ store, hostDataDir });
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
    assert.equal(init.json.result.protocolVersion, "2025-03-26");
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

    // tools/list returns all 7 tools
    const listTools = await rpc(
      status.url,
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      authHeaders,
    );
    assert.equal(listTools.json.result.tools.length, 7);

    // 1. group_rooms_list
    const roomsRes = await rpc(
      status.url,
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "group_rooms_list", arguments: {} } },
      authHeaders,
    );
    assert.equal(roomsRes.json.result.isError, false);
    assert.equal(roomsRes.json.result.structuredContent.rooms[0].roomId, ROOM_ID);

    // 2. group_task_create via threadId auto-resolution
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
            progressNote: "Drafted 7 tools",
            detail: "## Contract\nAll tools scoped by `roomId`.",
            artifacts: ["Spec|docs/mcp-spec.md"],
          },
        },
      },
      authHeaders,
    );
    assert.equal(createRes.json.result.isError, false);
    const createdTask = createRes.json.result.structuredContent.task;
    assert.equal(createdTask.shortId, 1);
    assert.equal(createdTask.assignee, "@claude");
    assert.equal(createdTask.assigneeMemberId, "m-claude");
    assert.equal(createdTask.createdBy, "@codex");

    // 3. group_task_update with needsHuman & atomic artifact add
    const updateRes = await rpc(
      status.url,
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "group_task_update",
          arguments: {
            roomId: ROOM_ID,
            task: "#1",
            needsHuman: true,
            addArtifacts: ["UI Preview|docs/preview.png"],
          },
        },
      },
      authHeaders,
    );
    assert.equal(updateRes.json.result.isError, false);
    assert.equal(updateRes.json.result.structuredContent.task.needsHuman, true);
    assert.equal(updateRes.json.result.structuredContent.task.artifacts.length, 2);

    // 4. group_task_get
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
    assert.match(getRes.json.result.content[0].text, /docs\/preview\.png/);

    // 5. group_task_list + group_board_brief + resources/read
    const listRes = await rpc(
      status.url,
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "group_task_list", arguments: { roomId: ROOM_ID, needsHuman: true } },
      },
      authHeaders,
    );
    assert.equal(listRes.json.result.structuredContent.tasks.length, 1);

    const readResource = await rpc(
      status.url,
      {
        jsonrpc: "2.0",
        id: 8,
        method: "resources/read",
        params: { uri: `group-task-board://room/${ROOM_ID}/brief` },
      },
      authHeaders,
    );
    assert.match(readResource.json.result.contents[0].text, /Architecture Squad/);
    assert.match(readResource.json.result.contents[0].text, /NEEDS_HUMAN/);

    // 6. group_task_delete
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
    assert.equal((await store.getBoard(ROOM_ID)).tasks.length, 0);
  } finally {
    await mcp.stop();
    await rm(hostDataDir, { recursive: true, force: true });
  }
});

test("backend activate(ctx) registers Host RPC handlers, enforces strict JSON-safe replies, and cleans up on dispose", async () => {
  const { hostDataDir, extDataDir } = await setupFixture();
  let savedSettings = { mcpEnabled: true, mcpPort: 49841, mcpToken: "", pollIntervalSec: 2 };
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

    const ctxResolved = await handlers.get("context.resolve")({ sessionId: "thread-claude-1" });
    strictJsonCheck(ctxResolved);
    assert.equal(ctxResolved.mode, "group");
    assert.equal(ctxResolved.scopeId, ROOM_ID);
    assert.equal(ctxResolved.room.title, "Architecture Squad");

    const created = await handlers.get("task.create")({
      scopeId: ROOM_ID,
      title: "Review UI layout",
      assignee: "@claude",
      needsHuman: true,
    });
    strictJsonCheck(created);
    assert.equal(created.task.shortId, 1);

    const overview = await handlers.get("board.overview")();
    strictJsonCheck(overview);
    assert.equal(overview.needsHumanTasks.length, 1);
  } finally {
    await dispose?.();
    await rm(hostDataDir, { recursive: true, force: true });
  }
});
