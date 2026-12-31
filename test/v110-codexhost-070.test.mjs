import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { listIdleCandidates } from "../backend/dispatcher.mjs";
import { McpTaskServer } from "../backend/mcp-server.mjs";
import { getGroupRoom } from "../backend/rooms.mjs";
import { TaskBoardStore } from "../backend/store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

async function callMcpTool(endpointUrl, name, args = {}) {
  const res = await fetch(endpointUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  assert.equal(res.status, 200);
  const payload = await res.json();
  assert.equal(payload.error, undefined);
  return payload.result;
}

test("manifest.json v1.10.0 fits CodexHost v0.70.0 160-char extension summary budget", async () => {
  const manifest = JSON.parse(await readFile(path.join(rootDir, "manifest.json"), "utf8"));
  assert.equal(manifest.version, "1.10.0");
  assert.equal("permissions" in manifest, false);
  assert.ok(manifest.description["zh-CN"].length <= 160, `zh-CN description too long: ${manifest.description["zh-CN"].length}`);
});

test("rooms.mjs parses v0.70.0 persisted member replyFailure and ranks healthy idle candidates first", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "gtb-v110-"));
  const groupsDir = path.join(tmpRoot, "mapping-store", "groups");
  const extDataDir = path.join(tmpRoot, "host-extension-data", "group-task-board");
  await mkdir(groupsDir, { recursive: true });
  await mkdir(extDataDir, { recursive: true });

  const roomId = "11111111-2222-4333-8444-555555555555";
  await writeFile(
    path.join(groupsDir, `${roomId}.json`),
    JSON.stringify({
      roomId,
      title: "v0.70 Health Room",
      leaderMemberId: "mem-leader",
      lightweightMode: true,
      lastSeq: 5,
      members: [
        {
          memberId: "mem-leader",
          handle: "leader",
          displayName: "Leader",
          threadId: "thr-leader",
          status: "active",
        },
        {
          memberId: "mem-failing",
          handle: "flaky",
          displayName: "Flaky Bot",
          threadId: "thr-flaky",
          status: "active",
          replyFailure: { count: 3, triggerSeq: 4 },
        },
        {
          memberId: "mem-healthy",
          handle: "steady",
          displayName: "Steady Bot",
          threadId: "thr-steady",
          status: "active",
        },
      ],
    }),
    "utf8",
  );

  const store = new TaskBoardStore(extDataDir);
  const server = new McpTaskServer({
    store,
    hostDataDir: tmpRoot,
    port: 0,
    isAutoCollabEnabled: () => false,
  });

  try {
    const room = await getGroupRoom(tmpRoot, roomId);
    assert.ok(room);
    const flaky = room.members.find((m) => m.memberId === "mem-failing");
    const steady = room.members.find((m) => m.memberId === "mem-healthy");
    assert.equal(flaky.replyFailureCount, 3);
    assert.equal(flaky.replyFailureTriggerSeq, 4);
    assert.equal(steady.replyFailureCount, 0);
    assert.equal(steady.replyFailureTriggerSeq, null);

    // Healthy non-leader comes before leader, failing seat comes last
    const candidates = listIdleCandidates(room);
    assert.deepEqual(
      candidates.map((c) => c.memberId),
      ["mem-healthy", "mem-leader", "mem-failing"],
    );
    assert.equal(candidates[2].replyFailureCount, 3);

    // Verify MCP server exposes reply_failures:3 in group_rooms_list and group_room_context
    const status = await server.start({ port: 0, token: "" });
    const mcpUrl = status.mcpUrl || status.url || `http://127.0.0.1:${status.port}/mcp`;
    const listRes = await callMcpTool(mcpUrl, "group_rooms_list", {});
    assert.match(listRes.content[0].text, /Flaky Bot \[reply_failures:3\]/);
    const listedFlaky = listRes.structuredContent.rooms[0].members.find((m) => m.memberId === "mem-failing");
    assert.equal(listedFlaky.replyFailureCount, 3);
    assert.equal(listedFlaky.replyFailureTriggerSeq, 4);

    const ctxRes = await callMcpTool(mcpUrl, "group_room_context", { roomId });
    assert.match(ctxRes.content[0].text, /Flaky Bot \[idle, reply_failures:3\]/);
  } finally {
    await server.stop();
    await rm(tmpRoot, { recursive: true, force: true });
  }
});
