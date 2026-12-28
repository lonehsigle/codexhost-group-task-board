import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  HostGroupBridge,
  LOCAL_CLI_GROUP_POST_FORBIDDEN_CODE,
  resolveHostApiConnection,
} from "../backend/host-bridge.mjs";
import { activate } from "../backend/index.mjs";
import { ReportStore } from "../backend/reports.mjs";
import {
  derivePendingWakeMemberIds,
  getGroupRoom,
  readGroupMessages,
} from "../backend/rooms.mjs";

const ROOM_ID = "11111111-1111-4111-8111-111111111111";
const LEADER_ID = "22222222-2222-4222-8222-222222222221";
const DEV_A_ID = "22222222-2222-4222-8222-222222222222";
const DEV_B_ID = "22222222-2222-4222-8222-222222222223";

async function setupRoomFixture(overrides = {}) {
  const hostDataDir = await mkdtemp(path.join(os.tmpdir(), "gtb-v19-"));
  const dataDir = path.join(hostDataDir, "host-extension-data", "group-task-board");
  const groupsDir = path.join(hostDataDir, "mapping-store", "groups");
  await mkdir(groupsDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });

  const room = {
    roomId: ROOM_ID,
    title: "Lightweight Squad",
    avatar: "custom:squad-avatar.png",
    defaultCwd: hostDataDir,
    createdByThreadId: "thr-creator",
    leaderMemberId: LEADER_ID,
    lightweightMode: true,
    unmentionedPolicy: "none",
    unmentionedMemberId: LEADER_ID,
    allowAgentMentions: true,
    maxAgentHops: 10,
    lastSeq: 4,
    relayPaused: false,
    createdAt: "2026-12-28T01:00:00.000Z",
    updatedAt: "2026-12-28T01:00:00.000Z",
    members: [
      {
        memberId: LEADER_ID,
        threadId: "thr-lead",
        handle: "lead",
        displayName: "Lead",
        harnessId: "codex",
        cwd: hostDataDir,
        status: "active",
        joinedAtSeq: 0,
        lastDeliveredSeq: 0,
      },
      {
        memberId: DEV_A_ID,
        threadId: "thr-deva",
        handle: "deva",
        displayName: "DevA",
        harnessId: "claude-code",
        cwd: hostDataDir,
        status: "active",
        joinedAtSeq: 0,
        lastDeliveredSeq: 0,
      },
      {
        memberId: DEV_B_ID,
        threadId: "thr-devb",
        handle: "devb",
        displayName: "DevB",
        harnessId: "codex",
        cwd: hostDataDir,
        status: "active",
        joinedAtSeq: 0,
        lastDeliveredSeq: 0,
      },
    ],
    ...overrides,
  };
  await writeFile(path.join(groupsDir, `${ROOM_ID}.json`), JSON.stringify(room), "utf8");
  return { hostDataDir, dataDir, groupsDir, room };
}

test("v0.65+ lightweight room & message fields parse cleanly and prevent unrouted pending wakes", async () => {
  const { hostDataDir, groupsDir } = await setupRoomFixture();
  try {
    const now = new Date().toISOString();
    const lines = [
      {
        seq: 1,
        messageId: "m1",
        roomId: ROOM_ID,
        senderType: "user",
        senderName: "User",
        content: "Please coordinate this sprint",
        mentionedMemberIds: [],
        recipientMemberIds: [LEADER_ID],
        hopCount: 0,
        createdAt: now,
      },
      {
        seq: 2,
        messageId: "m2",
        roomId: ROOM_ID,
        senderType: "agent",
        senderMemberId: LEADER_ID,
        senderName: "Lead",
        content: "@DevA please inspect API routes",
        mentionedMemberIds: [DEV_A_ID],
        recipientMemberIds: [DEV_A_ID],
        source: "direct_turn",
        schedule: { id: "sched-1", name: "Morning Sync", runId: "run-1", runNumber: 3 },
        uiCardId: "card-123",
        hopCount: 1,
        createdAt: now,
      },
      {
        seq: 3,
        messageId: "m3",
        roomId: ROOM_ID,
        senderType: "system",
        content: "",
        mentionedMemberIds: [],
        systemNotice: { kind: "member_reply_failed", memberId: DEV_B_ID, memberName: "DevB" },
        hopCount: 0,
        createdAt: now,
      },
    ];
    await writeFile(
      path.join(groupsDir, `${ROOM_ID}.messages.jsonl`),
      `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`,
      "utf8",
    );

    const room = await getGroupRoom(hostDataDir, ROOM_ID);
    assert.equal(room.lightweightMode, true);
    assert.equal(room.lightweightActive, true);
    assert.equal(room.avatar, "custom:squad-avatar.png");
    assert.equal(room.createdByThreadId, "thr-creator");
    assert.equal(room.formerSeatHistoryVersion, 0);

    const { messages } = await readGroupMessages(hostDataDir, ROOM_ID, { limit: 10 });
    assert.equal(messages.length, 3);
    assert.deepEqual(messages[0].recipientMemberIds, [LEADER_ID]);
    assert.equal(messages[1].source, "direct_turn");
    assert.equal(messages[1].schedule.id, "sched-1");
    assert.equal(messages[1].uiCardId, "card-123");
    assert.equal(messages[2].systemNotice.kind, "member_reply_failed");
    assert.match(messages[2].excerpt, /reply failed: DevB/u);

    const pending = await derivePendingWakeMemberIds(hostDataDir, room, () => false);
    assert.equal(pending.has(LEADER_ID), true, "leader was routed seq 1");
    assert.equal(pending.has(DEV_A_ID), true, "DevA was routed seq 2");
    assert.equal(pending.has(DEV_B_ID), false, "DevB was never routed any message in lightweight room");
  } finally {
    await rm(hostDataDir, { recursive: true, force: true });
  }
});

test("lightweightMode without an active leader does not mark lightweightActive", async () => {
  const { hostDataDir } = await setupRoomFixture({ leaderMemberId: undefined });
  try {
    const room = await getGroupRoom(hostDataDir, ROOM_ID);
    assert.equal(room.lightweightMode, true);
    assert.equal(room.lightweightActive, false);
  } finally {
    await rm(hostDataDir, { recursive: true, force: true });
  }
});

test("HostGroupBridge handles CodexHost v0.65+ local-cli group post restriction and explicit named dispatch client token", async () => {
  const { hostDataDir, dataDir } = await setupRoomFixture();
  const receivedAuth = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const auth = req.headers.authorization || "";
    receivedAuth.push({ route: req.url, auth, body });
    if (req.url === "/v1/group/post" && auth === "Bearer chc_local_cli") {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: {
            code: "FORBIDDEN",
            message:
              "Local CLI credentials cannot post group messages. Post as the human user in the UI, or register an explicit dispatch client for scripts and integrations.",
          },
        }),
      );
      return;
    }
    if (req.url === "/v1/group/post" && auth === "Bearer chc_named_dispatch") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: { seq: 5 }, awakenedMemberIds: [LEADER_ID] }));
      return;
    }
    if (req.url === "/v1/group/memory/read") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ roomId: ROOM_ID, content: "", memoryVersion: 0 }));
      return;
    }
    if (req.url === "/v1/group/memory/update") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ roomId: ROOM_ID, memoryVersion: 1, content: body.content }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "NOT_FOUND", message: "not found" } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}`;

  try {
    await writeFile(
      path.join(hostDataDir, "cli-credentials.json"),
      JSON.stringify({ schemaVersion: 1, endpoint, token: "chc_local_cli", pid: process.pid, startedAt: "" }),
      { mode: 0o600 },
    );
    await writeFile(
      path.join(hostDataDir, "external-client-endpoint.json"),
      JSON.stringify({ schemaVersion: 1, endpoint, pid: process.pid, startedAt: "" }),
      { mode: 0o600 },
    );

    let configuredToken = "";
    const bridge = new HostGroupBridge({
      hostDataDir,
      getClientToken: () => configuredToken,
      env: {},
    });

    const initialStatus = await bridge.getBridgeStatus();
    assert.equal(initialStatus.available, true);
    assert.equal(initialStatus.authMode, "local-cli");
    assert.equal(initialStatus.hasNamedClientToken, false);
    assert.equal(initialStatus.groupPostBlockedByLocalCli, false);

    // Memory sync still works with local-cli
    const memSync = await bridge.syncMemoryProtocol({
      roomId: ROOM_ID,
      protocolBlock: "## Protocol",
    });
    assert.equal(memSync.updated, true);

    // Group post with local-cli surfaces explicit actionable error and flags bridge status
    await assert.rejects(
      bridge.postGroupMessage({ roomId: ROOM_ID, content: "Hello", notice: true }),
      (error) => {
        assert.equal(error.code, LOCAL_CLI_GROUP_POST_FORBIDDEN_CODE);
        assert.equal(error.permanent, true);
        assert.match(error.message, /codexhost client add group-task-board --scope dispatch/u);
        return true;
      },
    );
    assert.equal((await bridge.getBridgeStatus()).groupPostBlockedByLocalCli, true);

    // Configuring a named dispatch client token resolves named-client auth and unblocks group posting
    configuredToken = "chc_named_dispatch";
    const namedStatus = await bridge.getBridgeStatus();
    assert.equal(namedStatus.authMode, "named-client");
    assert.equal(namedStatus.hasNamedClientToken, true);
    assert.equal(namedStatus.groupPostBlockedByLocalCli, false);

    const posted = await bridge.postGroupMessage({
      roomId: ROOM_ID,
      content: "Follow up",
      targetMemberIds: [LEADER_ID],
    });
    assert.equal(posted.message.seq, 5);

    // Env token works even without cli-credentials.json when external-client-endpoint.json exists
    await rm(path.join(hostDataDir, "cli-credentials.json"));
    const envConn = await resolveHostApiConnection({
      hostDataDir,
      env: { CODEXHOST_CLIENT_TOKEN: "chc_env_client" },
    });
    assert.equal(envConn.authMode, "named-client");
    assert.equal(envConn.endpoint, endpoint);
    assert.equal(envConn.token, "chc_env_client");

    // Verify activate() exposes lightweightMode in MCP and persists hostClientToken without leaking plaintext
    const handlers = new Map();
    let stored = { mcpPort: 45_739 };
    const dispose = await activate({
      extensionId: "group-task-board",
      extensionDir: dataDir,
      dataDir,
      handle: (method, handler) => handlers.set(method, handler),
      readSettings: async () => stored,
      writeSettings: async (next) => {
        stored = next;
      },
    });
    try {
      // Restore cli-credentials.json and verify group.postNotice returns structured blockedByLocalCli
      await writeFile(
        path.join(hostDataDir, "cli-credentials.json"),
        JSON.stringify({ schemaVersion: 1, endpoint, token: "chc_local_cli", pid: process.pid, startedAt: "" }),
        { mode: 0o600 },
      );
      const blockedNotice = await handlers.get("group.postNotice")({ scopeId: ROOM_ID });
      assert.equal(blockedNotice.blockedByLocalCli, true);
      assert.equal(blockedNotice.errorCode, LOCAL_CLI_GROUP_POST_FORBIDDEN_CODE);
      assert.equal(blockedNotice.bridge.groupPostBlockedByLocalCli, true);

      const applied = await handlers.get("settings.apply")({ hostClientToken: "chc_named_dispatch" });
      assert.equal(applied.settings.hasHostClientToken, true);
      assert.equal("hostClientToken" in applied.settings, false, "token must not leak in RPC payload");
      const status = await handlers.get("status")();
      assert.equal(status.bridge.authMode, "named-client");
      const callMcp = async (name, args = {}) => {
        const res = await fetch(status.mcp.url, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        });
        return (await res.json()).result;
      };
      const roomsRes = await callMcp("group_rooms_list");
      assert.equal(roomsRes.structuredContent.rooms[0].lightweightActive, true);
      assert.match(roomsRes.content[0].text, /lightweight/u);

      const ctxRes = await callMcp("group_room_context", { roomId: ROOM_ID, actor: "DevA" });
      assert.match(ctxRes.structuredContent.guidance, /Lightweight Mode/u);
      assert.match(ctxRes.content[0].text, /Lightweight Mode/u);
    } finally {
      await dispose();
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(hostDataDir, { recursive: true, force: true });
  }
});

test("ReportStore skips token-protected or stale-PID knowledge base runtime and falls back locally", async () => {
  const { hostDataDir, dataDir } = await setupRoomFixture();
  try {
    const kbDir = path.join(hostDataDir, "host-extension-data", "group-knowledge-base");
    await mkdir(kbDir, { recursive: true });
    let fetchCalls = 0;
    const store = new ReportStore({
      hostDataDir,
      dataDir,
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response("{}");
      },
    });

    await writeFile(
      path.join(kbDir, "mcp-runtime.json"),
      JSON.stringify({ running: true, hasToken: true, pid: process.pid, url: "http://127.0.0.1:39745/mcp" }),
      "utf8",
    );
    const saved = await store.save({
      roomId: ROOM_ID,
      task: { shortId: 9, title: "Report", background: { attempt: 1 } },
      conclusion: "Done",
      content: "Full local report",
    });
    assert.equal(fetchCalls, 0, "must not call token-protected KB without credentials");
    assert.equal(await readFile(saved.path, "utf8"), "Full local report");
  } finally {
    await rm(hostDataDir, { recursive: true, force: true });
  }
});
