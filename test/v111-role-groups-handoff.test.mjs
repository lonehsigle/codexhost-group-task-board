import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { BackgroundDelegator } from "../backend/delegator.mjs";
import { GroupTaskDispatcher } from "../backend/dispatcher.mjs";
import {
  MAX_AUTO_FAILOVER_PER_TASK,
  buildHandoffPacket,
  evaluateMemberAvailability,
  evaluateTaskHandoffNeed,
  findFallbackCandidates,
  resolveRoleGroups,
} from "../backend/handoff.mjs";
import { HostGroupBridge } from "../backend/host-bridge.mjs";
import { activate } from "../backend/index.mjs";
import { ReportStore } from "../backend/reports.mjs";
import { TaskBoardStore } from "../backend/store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const ROOM_ID = "77777777-7777-4777-8777-777777777777";
const mid = (n) => `66666666-6666-4666-8666-66666666666${n}`;
const LEAD_ID = mid(1);
const BE_A_ID = mid(2);
const BE_B_ID = mid(3);
const BE_C_ID = mid(4);
const FE_ID = mid(5);

async function callMcp(endpointUrl, method, params = {}) {
  const res = await fetch(endpointUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  assert.equal(res.status, 200);
  const payload = await res.json();
  assert.equal(payload.error, undefined, `MCP error: ${JSON.stringify(payload.error)}`);
  return payload.result;
}

async function createSandboxHost({
  backendAReplyFailure = null,
  backendCwdDifferent = false,
  forbidLocalCliPost = false,
  failDelegationsForMember = null,
} = {}) {
  const hostDataDir = await mkdtemp(path.join(os.tmpdir(), "gtb-v111-"));
  const extDataDir = path.join(hostDataDir, "host-extension-data", "group-task-board");
  const groupsDir = path.join(hostDataDir, "mapping-store", "groups");
  const mainRepo = path.join(hostDataDir, "repo-main");
  const altRepo = path.join(hostDataDir, "repo-alt");
  await Promise.all([
    mkdir(groupsDir, { recursive: true }),
    mkdir(extDataDir, { recursive: true }),
    mkdir(mainRepo, { recursive: true }),
    mkdir(altRepo, { recursive: true }),
  ]);

  const room = {
    roomId: ROOM_ID,
    title: "Collaboration Recovery Squad",
    defaultCwd: mainRepo,
    leaderMemberId: LEAD_ID,
    lightweightMode: false,
    unmentionedPolicy: "none",
    maxAgentHops: 10,
    lastSeq: 2,
    relayPaused: false,
    createdAt: "2027-01-01T00:00:00.000Z",
    updatedAt: "2027-01-01T00:00:00.000Z",
    members: [
      {
        memberId: LEAD_ID,
        threadId: "thr-lead",
        handle: "lead",
        displayName: "Codex Lead",
        harnessId: "codex",
        cwd: mainRepo,
        status: "active",
        roleSnapshot: { slug: "leader", name: "Team Lead" },
      },
      {
        memberId: BE_A_ID,
        threadId: "thr-be-a",
        handle: "backend-a",
        displayName: "Claude Backend A",
        harnessId: "claude-code",
        cwd: mainRepo,
        status: "active",
        roleSnapshot: { slug: "backend", name: "Backend Engineer" },
        ...(backendAReplyFailure ? { replyFailure: backendAReplyFailure } : {}),
      },
      {
        memberId: BE_B_ID,
        threadId: "thr-be-b",
        handle: "backend-b",
        displayName: "Gemini Backend B",
        harnessId: "gemini",
        cwd: backendCwdDifferent ? altRepo : mainRepo,
        status: "active",
        roleSnapshot: { slug: "backend", name: "Backend Engineer" },
      },
      {
        memberId: BE_C_ID,
        threadId: "thr-be-c",
        handle: "backend-c",
        displayName: "Codex Backend C",
        harnessId: "codex",
        cwd: mainRepo,
        status: "active",
        roleSnapshot: { slug: "backend", name: "Backend Engineer" },
      },
      {
        memberId: FE_ID,
        threadId: "thr-fe",
        handle: "frontend",
        displayName: "Frontend Dev",
        harnessId: "codex",
        cwd: mainRepo,
        status: "active",
        roleSnapshot: { slug: "frontend", name: "Frontend Engineer" },
      },
    ],
  };

  const saveRoom = () =>
    writeFile(path.join(groupsDir, `${ROOM_ID}.json`), JSON.stringify(room, null, 2), "utf8");
  await saveRoom();

  const host = {
    room,
    saveRoom,
    forbidLocalCliPost,
    posts: [],
    delegateStarts: [],
    cancelledThreads: [],
    threads: new Map(),
    runtimeStates: new Map(),
  };

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};

    if (req.url === "/v1/group/post") {
      if (host.forbidLocalCliPost) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              code: "LOCAL_CLI_GROUP_POST_FORBIDDEN",
              message: "Direct group posts from local CLI are disabled by host policy.",
            },
          }),
        );
        return;
      }
      host.posts.push(body);
      const seq = host.posts.length + 10;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          message: { seq, messageId: `msg-${seq}`, roomId: ROOM_ID },
          awakenedMemberIds: Array.isArray(body.targetMemberIds) ? body.targetMemberIds : [],
        }),
      );
      return;
    }

    if (req.url === "/v1/group/member-states") {
      const states = room.members.map((m) => ({
        memberId: m.memberId,
        runtimeState: host.runtimeStates.get(m.memberId) ?? "idle",
        hasPendingWake: false,
      }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ roomId: ROOM_ID, states }));
      return;
    }

    if (req.url === "/v1/delegate/start") {
      host.delegateStarts.push(body);
      const idx = host.delegateStarts.length;
      const threadId = `bg-child-${idx}`;
      const shouldFail =
        typeof failDelegationsForMember === "function" && failDelegationsForMember(body, idx);
      host.threads.set(threadId, {
        status: shouldFail ? "failed" : "running",
        result: shouldFail
          ? { availability: "unavailable", message: "Model quota exhausted" }
          : { availability: "pending" },
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ threadId, status: "running" }));
      return;
    }

    if (req.url === "/v1/thread/read") {
      const t = host.threads.get(body.threadId);
      if (!t) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "THREAD_NOT_FOUND", message: "not found" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ threadId: body.threadId, ...t }));
      return;
    }

    if (req.url === "/v1/thread/cancel") {
      host.cancelledThreads.push(body.threadId);
      const existing = host.threads.get(body.threadId);
      if (existing) {
        host.threads.set(body.threadId, { status: "interrupted", result: {} });
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ threadId: body.threadId, cancelled: true }));
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "NOT_FOUND", message: req.url } }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await writeFile(
    path.join(hostDataDir, "cli-credentials.json"),
    JSON.stringify({
      schemaVersion: 1,
      endpoint: `http://127.0.0.1:${port}`,
      token: "test-token",
      pid: process.pid,
      startedAt: "2027-01-01T00:00:00.000Z",
    }),
    { mode: 0o600 },
  );

  return {
    hostDataDir,
    extDataDir,
    mainRepo,
    altRepo,
    host,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      await rm(hostDataDir, { recursive: true, force: true });
    },
  };
}

test("manifest.json v1.12.0 includes autoFailoverOnUnavailable (default false) and respects v0.70+ constraints", async () => {
  const manifest = JSON.parse(await readFile(path.join(rootDir, "manifest.json"), "utf8"));
  const pkg = JSON.parse(await readFile(path.join(rootDir, "package.json"), "utf8"));
  assert.equal(manifest.version, "1.12.0");
  assert.equal(pkg.version, "1.12.0");
  assert.equal("permissions" in manifest, false);
  assert.ok(manifest.description["zh-CN"].length <= 160);
  const failoverSchema = manifest.settingsSchema.find((s) => s.key === "autoFailoverOnUnavailable");
  assert.ok(failoverSchema, "autoFailoverOnUnavailable must be declared in settingsSchema");
  assert.equal(failoverSchema.type, "boolean");
  assert.equal(failoverSchema.default, false);
});

test("handoff domain logic: availability, explicit & implicit role groups, candidate ranking, anti-ping-pong, and workspace warning", () => {
  const room = {
    roomId: ROOM_ID,
    defaultCwd: "/repo/main",
    members: [
      { memberId: LEAD_ID, displayName: "Lead", handle: "lead", status: "active", isLeader: true, roleSlug: "lead", cwd: "/repo/main" },
      { memberId: BE_A_ID, displayName: "Backend A", handle: "be-a", status: "active", roleSlug: "backend", roleName: "Backend", replyFailureCount: 2, cwd: "/repo/main" },
      { memberId: BE_B_ID, displayName: "Backend B", handle: "be-b", status: "active", roleSlug: "backend", roleName: "Backend", runtimeState: "idle", cwd: "/repo/alt" },
      { memberId: BE_C_ID, displayName: "Backend C", handle: "be-c", status: "active", roleSlug: "backend", roleName: "Backend", runtimeState: "idle", cwd: "/repo/main" },
      { memberId: FE_ID, displayName: "Frontend", handle: "fe", status: "muted", roleSlug: "frontend", roleName: "Frontend", cwd: "/repo/main" },
    ],
  };

  const board = {
    roleGroups: [
      { id: "rg-api", name: "API Backup Pool", memberIds: [BE_A_ID, BE_C_ID, BE_B_ID] },
    ],
    memberAvailability: {},
    tasks: [],
  };

  // Availability signals
  assert.equal(evaluateMemberAvailability(room.members[1], board).unavailableReason, "member_reply_failure");
  assert.equal(evaluateMemberAvailability(room.members[4], board).unavailableReason, "member_muted");
  assert.equal(evaluateMemberAvailability(room.members[2], board).available, true);

  // Explicit + implicit groups
  const groups = resolveRoleGroups(room, board);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].id, "rg-api");
  assert.equal(groups[0].implicit, false);
  assert.deepEqual(groups[0].availableMemberIds, [BE_C_ID, BE_B_ID]);
  assert.equal(groups[1].id, "role:backend");
  assert.equal(groups[1].implicit, true);
  assert.deepEqual(groups[1].availableMemberIds, [BE_B_ID, BE_C_ID]);

  // Candidate ordering respects explicit group order (BE_C before BE_B)
  const task = {
    id: "t-1",
    shortId: 1,
    title: "Implement payment webhook",
    status: "in_progress",
    assignee: "Backend A",
    assigneeMemberId: BE_A_ID,
    roleGroupId: "rg-api",
    progressNote: "Added signature verification",
    artifacts: [{ path: "src/webhook.ts", label: "Webhook handler" }],
    handoffHistory: [],
  };
  const candidates = findFallbackCandidates(task, room, board, { sameGroupOnly: true });
  assert.deepEqual(
    candidates.map((c) => c.memberId),
    [BE_C_ID, BE_B_ID],
  );
  assert.equal(candidates[0].source, "role_group");

  // Anti-ping-pong: if BE_C previously handed off this task, BE_B ranks ahead of BE_C
  const taskAfterPingPong = {
    ...task,
    handoffHistory: [{ fromMemberId: BE_C_ID, toMemberId: BE_A_ID, at: "2027-01-01T00:05:00.000Z" }],
  };
  const antiPingPongCandidates = findFallbackCandidates(taskAfterPingPong, room, board, { sameGroupOnly: true });
  assert.equal(antiPingPongCandidates[0].memberId, BE_B_ID);

  // Handoff need detection
  const need = evaluateTaskHandoffNeed(task, room, board);
  assert.ok(need);
  assert.equal(need.reason, "member_reply_failure");
  assert.equal(need.recommendedTarget.memberId, BE_C_ID);

  // Structured handoff packet with cross-workspace notice & neutralized member @mentions
  const packet = buildHandoffPacket({
    task,
    fromMember: room.members[1],
    toMember: room.members[2], // cwd /repo/alt != /repo/main
    room,
    reason: "Reply failures",
    note: "@Lead and @all please check webhook tests",
    locale: "zh-CN",
  });
  assert.equal(packet.workspaceDiffers, true);
  assert.equal(packet.text.includes("@Lead"), false, "handoff packet body must neutralize member @mentions");
  assert.equal(packet.text.includes("@all"), false, "handoff packet body must neutralize @all");
  assert.match(packet.text, /工作区提示/);
  assert.match(packet.text, /src\/webhook\.ts/);
});

test("end-to-end RPCs & MCP tools: role groups, member availability/drain, task handoff, cancel active background run, local-cli degradation, and fixed tool counts", async () => {
  const sandbox = await createSandboxHost({
    backendAReplyFailure: { count: 2, triggerSeq: 2 },
    backendCwdDifferent: true,
  });
  let savedSettings = {
    mcpEnabled: true,
    mcpPort: 49877,
    mcpToken: "",
    pollIntervalSec: 2,
    defaultAssignLeader: true,
    autoDispatchOnIdle: false,
    backgroundDelegation: false,
    autoFailoverOnUnavailable: false,
  };
  const handlers = new Map();
  let dispose;

  try {
    dispose = await activate({
      extensionId: "group-task-board",
      extensionDir: rootDir,
      dataDir: sandbox.extDataDir,
      readSettings: async () => savedSettings,
      writeSettings: async (next) => {
        savedSettings = { ...savedSettings, ...next };
        return savedSettings;
      },
      handle: (name, fn) => handlers.set(name, fn),
      log: { info() {}, warn() {}, error() {} },
    });

    // 1. Verify MCP tool counts stay strictly 8 (manual), 9 (background), 10 (auto)
    const statusRes = await handlers.get("settings.apply")({ persist: false });
    const mcpEndpoint = statusRes.mcp.url;
    assert.ok(mcpEndpoint);

    const manualTools = await callMcp(mcpEndpoint, "tools/list");
    assert.equal(manualTools.tools.length, 8);

    await handlers.get("settings.apply")({ backgroundDelegation: true });
    const bgTools = await callMcp(mcpEndpoint, "tools/list");
    assert.equal(bgTools.tools.length, 9);

    await handlers.get("settings.apply")({ autoDispatchOnIdle: true, backgroundDelegation: false });
    const autoTools = await callMcp(mcpEndpoint, "tools/list");
    assert.equal(autoTools.tools.length, 10);

    await handlers.get("settings.apply")({ autoDispatchOnIdle: false, backgroundDelegation: false });

    // 2. Role group CRUD + automatic member selection on task.create(roleGroupId)
    const savedGroup = await handlers.get("roleGroups.save")({
      scopeId: ROOM_ID,
      name: "Core Backend Pool",
      memberIds: [BE_A_ID, BE_B_ID, BE_C_ID],
    });
    assert.equal(savedGroup.group.name, "Core Backend Pool");
    assert.ok(savedGroup.roleGroups.some((g) => g.id === savedGroup.group.id && !g.implicit));
    assert.ok(savedGroup.roleGroups.some((g) => g.id === "role:backend" && g.implicit));

    // BE_A has replyFailure=2, so creating a task bound to Core Backend Pool auto-picks healthy BE_B
    const autoPicked = await handlers.get("task.create")({
      scopeId: ROOM_ID,
      title: "Design order API",
      roleGroupId: savedGroup.group.id,
    });
    assert.equal(autoPicked.task.roleGroupId, savedGroup.group.id);
    assert.equal(autoPicked.task.assigneeMemberId, BE_B_ID);

    // 3. Create task assigned to failing BE_A -> board & overview flag handoffNeed
    const failingTaskRes = await handlers.get("task.create")({
      scopeId: ROOM_ID,
      title: "Fix auth token refresh",
      assignee: "Claude Backend A",
      roleGroupId: savedGroup.group.id,
      status: "in_progress",
      progressNote: "Identified stale token cache in middleware",
    });
    assert.ok(failingTaskRes.handoffNeeds[failingTaskRes.task.id]);
    assert.equal(failingTaskRes.handoffNeeds[failingTaskRes.task.id].reason, "member_reply_failure");
    assert.equal(failingTaskRes.handoffNeeds[failingTaskRes.task.id].recommendedTarget.memberId, BE_B_ID);

    const overview = await handlers.get("board.overview")({});
    assert.equal(overview.needsReassignTasks.length, 1);
    assert.equal(overview.needsReassignTasks[0].id, failingTaskRes.task.id);

    // 4. MCP group_room_context & group_task_create(roleGroup) & group_task_update(handoff: true)
    const roomCtxRes = await callMcp(mcpEndpoint, "tools/call", {
      name: "group_room_context",
      arguments: { roomId: ROOM_ID },
    });
    const roomCtxText = roomCtxRes.content[0].text;
    assert.match(roomCtxText, /Core Backend Pool/);
    assert.match(roomCtxText, /Claude Backend A \(unavailable\)/);
    assert.match(roomCtxText, /Tasks Needing Reassignment \/ Handoff/);
    assert.match(roomCtxText, /\[member_reply_failure\]/);

    const mcpCreated = await callMcp(mcpEndpoint, "tools/call", {
      name: "group_task_create",
      arguments: {
        roomId: ROOM_ID,
        title: "Write migration script",
        roleGroup: "Core Backend Pool",
      },
    });
    assert.match(mcpCreated.content[0].text, /Gemini Backend B/);

    // Simulate active background delegation on bgTaskRes to verify handoff cancels it first
    await handlers.get("settings.apply")({ backgroundDelegation: true });
    const bgTaskRes = await handlers.get("task.create")({
      scopeId: ROOM_ID,
      title: "Background indexing job",
      assignee: "Gemini Backend B",
      roleGroupId: savedGroup.group.id,
    });
    await handlers.get("task.delegate")({ scopeId: ROOM_ID, taskId: bgTaskRes.task.id });
    // Wait briefly for the async background launch inside delegator to acquire threadId
    for (let i = 0; i < 20 && sandbox.host.delegateStarts.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(sandbox.host.delegateStarts.length, 1);

    const handedOffBg = await handlers.get("task.handoff")({
      scopeId: ROOM_ID,
      taskId: bgTaskRes.task.id,
      toMemberId: BE_C_ID,
      reason: "Switching to Codex Backend C",
      note: "Continue from step 2",
      action: "queue",
    });
    assert.equal(handedOffBg.stoppedBackground, true);
    assert.equal(sandbox.host.cancelledThreads.length, 1);
    assert.equal(handedOffBg.task.assigneeMemberId, BE_C_ID);
    assert.equal(handedOffBg.task.status, "todo");
    assert.equal(handedOffBg.task.handoffHistory.length, 1);
    assert.equal(handedOffBg.task.handoffHistory[0].fromMemberId, BE_B_ID);
    assert.equal(handedOffBg.task.handoffHistory[0].toMemberId, BE_C_ID);

    // 5. MCP group_task_update(handoff: true, handoffAction: "wake") wakes target in group
    const postsBefore = sandbox.host.posts.length;
    const mcpHandoff = await callMcp(mcpEndpoint, "tools/call", {
      name: "group_task_update",
      arguments: {
        roomId: ROOM_ID,
        task: failingTaskRes.task.shortId,
        handoff: true,
        handoffReason: "Backend A repeatedly failed to reply",
        handoffNote: "Please finish token refresh test",
        handoffAction: "wake",
      },
    });
    assert.match(mcpHandoff.content[0].text, /handed off/i);
    assert.equal(sandbox.host.posts.length, postsBefore + 1);
    assert.deepEqual(sandbox.host.posts.at(-1).targetMemberIds, [BE_B_ID]);
    assert.match(sandbox.host.posts.at(-1).content, /工作区提示|Workspace note/);

    // Verify group_task_get returns handoffHistory
    const mcpGet = await callMcp(mcpEndpoint, "tools/call", {
      name: "group_task_get",
      arguments: { roomId: ROOM_ID, task: failingTaskRes.task.shortId },
    });
    assert.match(mcpGet.content[0].text, /Handoff History/);

    // 6. v0.65+ LOCAL_CLI_GROUP_POST_FORBIDDEN preserves reassignment and returns copyable handoffPrompt
    sandbox.host.forbidLocalCliPost = true;
    const localCliHandoff = await handlers.get("task.handoff")({
      scopeId: ROOM_ID,
      taskId: failingTaskRes.task.id,
      toMemberId: BE_C_ID,
      reason: "Test local-cli fallback",
      action: "wake",
    });
    assert.equal(localCliHandoff.wake.blockedByLocalCli, true);
    assert.equal(localCliHandoff.task.assigneeMemberId, BE_C_ID);
    assert.ok(
      typeof localCliHandoff.wake.handoffPrompt === "string" &&
        localCliHandoff.wake.handoffPrompt.includes(BE_C_ID),
    );
    sandbox.host.forbidLocalCliPost = false;

    // 7. member.drain marks member unavailable and batch hands off all open tasks (skipping done tasks)
    await handlers.get("task.create")({
      scopeId: ROOM_ID,
      title: "Already completed task for Backend C",
      assignee: "Codex Backend C",
      status: "done",
    });
    const drained = await handlers.get("member.drain")({
      scopeId: ROOM_ID,
      memberId: BE_C_ID,
      reason: "Quota reached",
      action: "queue",
    });
    assert.equal(drained.memberAvailability[BE_C_ID].manualUnavailable, true);
    assert.ok(drained.handedOff.length >= 2);
    assert.equal(drained.skipped.length, 0);
    // Done task should stay with BE_C, open tasks moved away from BE_C
    const openStillOnC = drained.board.tasks.filter(
      (t) => t.status !== "done" && t.status !== "cancelled" && t.assigneeMemberId === BE_C_ID,
    );
    assert.equal(openStillOnC.length, 0);

    // 8. Delete custom role group clears dangling roleGroupId references on tasks
    const deletedRes = await handlers.get("roleGroups.delete")({
      scopeId: ROOM_ID,
      groupId: savedGroup.group.id,
    });
    assert.equal(deletedRes.deleted?.id, savedGroup.group.id);
    assert.equal(
      deletedRes.board.tasks.some((t) => t.roleGroupId === savedGroup.group.id),
      false,
    );
  } finally {
    await dispose?.();
    await sandbox.close();
  }
});

test("autoFailoverOnUnavailable: dispatcher auto-switches within same role group and stops at max 2 failovers", async () => {
  const sandbox = await createSandboxHost({
    backendAReplyFailure: { count: 2, triggerSeq: 1 },
  });
  const store = new TaskBoardStore(sandbox.extDataDir);
  const bridge = new HostGroupBridge({ hostDataDir: sandbox.hostDataDir });

  let autoFailoverEnabled = true;
  const dispatcher = new GroupTaskDispatcher({
    store,
    hostDataDir: sandbox.hostDataDir,
    bridge,
    getAutoDispatchEnabled: () => true,
    getAutoFailoverEnabled: () => autoFailoverEnabled,
    getDefaultLocale: () => "zh-CN",
    pollIntervalMs: 60_000,
    idleStableMs: 0,
    memberCooldownMs: 0,
  });

  try {
    // 1. Queued task assigned to failing BE_A -> first sweep auto-fails over to healthy same-roleSlug peer BE_C (alphabetically "Codex Backend C" before "Gemini Backend B"), second sweep dispatches
    const created = await store.createTask(ROOM_ID, {
      title: "Queued backend task",
      assignee: "Claude Backend A",
      assigneeMemberId: BE_A_ID,
      dispatchState: "queued",
    });

    await dispatcher.sweepOnce();
    const afterFailover = (await store.getTask(ROOM_ID, created.task.id)).task;
    assert.equal(afterFailover.assigneeMemberId, BE_C_ID);
    assert.equal(afterFailover.autoFailoverCount, 1);
    assert.equal(afterFailover.handoffHistory.length, 1);
    assert.equal(afterFailover.handoffHistory[0].auto, true);

    const sweepDispatch = await dispatcher.sweepOnce();
    assert.equal(sweepDispatch.dispatched.length, 1);
    assert.equal(sweepDispatch.dispatched[0].memberId, BE_C_ID);
    assert.equal(sandbox.host.posts.length, 1);
    assert.deepEqual(sandbox.host.posts[0].targetMemberIds, [BE_C_ID]);

    // 2. Now mark BE_C unavailable and set autoFailoverCount to MAX_AUTO_FAILOVER_PER_TASK (2) -> must block & needsHuman instead of infinite loop
    await store.setMemberAvailability(ROOM_ID, BE_C_ID, { available: false, reason: "Rate limited" });
    await store.updateTask(ROOM_ID, created.task.id, {
      status: "todo",
      dispatchState: "queued",
      autoFailoverCount: MAX_AUTO_FAILOVER_PER_TASK,
    });

    const sweep2 = await dispatcher.sweepOnce();
    assert.equal(sweep2.dispatched.length, 0);
    const afterCap = (await store.getTask(ROOM_ID, created.task.id)).task;
    assert.equal(afterCap.status, "blocked");
    assert.equal(afterCap.needsHuman, true);
    assert.equal(afterCap.dispatchState, "none");

    // 3. Verify no cross-role failover: FE_ID has no same-role group peers; marking FE_ID unavailable must NOT dump task onto backend
    await store.setMemberAvailability(ROOM_ID, FE_ID, { available: false, reason: "Offline" });
    const feTask = (
      await store.createTask(ROOM_ID, {
        title: "Frontend styling fix",
        assignee: "Frontend Dev",
        assigneeMemberId: FE_ID,
        dispatchState: "queued",
      })
    ).task;

    await dispatcher.sweepOnce();
    const feAfter = (await store.getTask(ROOM_ID, feTask.id)).task;
    assert.equal(feAfter.assigneeMemberId, FE_ID);
    assert.equal(feAfter.queueReason, "member_unavailable");
  } finally {
    dispatcher.stop();
    await sandbox.close();
  }
});

test("autoFailoverOnUnavailable: BackgroundDelegator switches failed run to same-group backup and injects handoff context into prompt", async () => {
  const sandbox = await createSandboxHost({
    failDelegationsForMember: (body, idx) => idx === 1, // First attempt fails, backup succeeds
  });
  const store = new TaskBoardStore(sandbox.extDataDir);
  const bridge = new HostGroupBridge({ hostDataDir: sandbox.hostDataDir });
  const reports = new ReportStore({ hostDataDir: sandbox.hostDataDir, dataDir: sandbox.extDataDir });

  const delegator = new BackgroundDelegator({
    store,
    hostDataDir: sandbox.hostDataDir,
    bridge,
    reports,
    isEnabled: () => true,
    getAutoFailoverEnabled: () => true,
    getLocale: () => "zh-CN",
    pollIntervalMs: 3_600_000,
    wakeBackoffMs: 0,
  });

  try {
    const task = (
      await store.createTask(ROOM_ID, {
        title: "Run integration test suite",
        assignee: "Claude Backend A",
        assigneeMemberId: BE_A_ID,
        progressNote: "Configured test database fixture",
      })
    ).task;

    // Start background run on BE_A -> sweepOnce+settle actually dispatches /v1/delegate/start
    await delegator.start({ scopeId: ROOM_ID, tasks: [task.id] });
    await delegator.sweepOnce();
    await delegator.settle();
    assert.equal(sandbox.host.delegateStarts.length, 1);

    // Next sweep detects failure on BE_A and auto-fails over to BE_B (same implicit roleSlug: backend)
    await delegator.sweepOnce();
    await delegator.settle();

    // Following sweep launches the queued backup run on BE_B
    await delegator.sweepOnce();
    await delegator.settle();

    const midTask = (await store.getTask(ROOM_ID, task.id)).task;
    assert.equal(midTask.assigneeMemberId, BE_C_ID);
    assert.equal(midTask.autoFailoverCount, 1);
    assert.equal(midTask.handoffHistory.length, 1);
    assert.equal(midTask.handoffHistory[0].auto, true);
    assert.equal(sandbox.host.delegateStarts.length, 2);

    // Verify second delegation prompt carries previous handoff context & failure info
    const secondPrompt = sandbox.host.delegateStarts[1].task;
    assert.match(secondPrompt, /Handoff Context|交接上下文/);
    assert.match(secondPrompt, /Model quota exhausted/);

    // Complete second run and verify task finishes cleanly
    sandbox.host.threads.set("bg-child-2", {
      status: "completed",
      result: { availability: "available", text: "结果：完成\nVerified by backup engineer." },
    });
    await delegator.sweepOnce();
    await delegator.settle();

    const doneTask = (await store.getTask(ROOM_ID, task.id)).task;
    assert.equal(doneTask.status, "done");
    assert.equal(doneTask.assigneeMemberId, BE_C_ID);
  } finally {
    delegator.stop();
    await sandbox.close();
  }
});
