import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BackgroundDelegator, parseDelegateReply, workspacesOverlap } from "../backend/delegator.mjs";
import { GroupTaskDispatcher } from "../backend/dispatcher.mjs";
import { HostGroupBridge } from "../backend/host-bridge.mjs";
import { activate } from "../backend/index.mjs";
import { ReportStore } from "../backend/reports.mjs";
import { TaskBoardStore } from "../backend/store.mjs";

const ROOM_ID = "88888888-8888-4888-8888-888888888888";
const id = (n) => `99999999-9999-4999-8999-99999999999${n}`;
const LEAD = id(1);

/** Real HTTP stand-in for the Host's external client API, including requestId deduplication. */
async function withHost(run) {
  const hostDataDir = await mkdtemp(path.join(os.tmpdir(), "gtb-bg-"));
  const dataDir = path.join(hostDataDir, "host-extension-data", "group-task-board");
  const groupsDir = path.join(hostDataDir, "mapping-store", "groups");
  await mkdir(groupsDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  const shared = path.join(hostDataDir, "repo");
  const other = path.join(hostDataDir, "other");
  await Promise.all([mkdir(shared), mkdir(other)]);
  const member = (n, name, cwd, extra = {}) => ({
    memberId: id(n),
    threadId: `thr-${name}`,
    handle: name.toLowerCase(),
    displayName: name,
    harnessId: "codex",
    cwd,
    status: "active",
    joinedAtSeq: 0,
    lastDeliveredSeq: 0,
    ...extra,
  });
  const room = {
    roomId: ROOM_ID,
    title: "Room",
    defaultCwd: shared,
    leaderMemberId: LEAD,
    unmentionedPolicy: "none",
    maxAgentHops: 10,
    lastSeq: 0,
    relayPaused: false,
    createdAt: "2026-12-23T01:00:00.000Z",
    updatedAt: "2026-12-23T01:00:00.000Z",
    members: [
      member(1, "Lead", shared),
      member(2, "Bob", shared, { harnessId: "claude-code", roleSnapshot: { slug: "backend", name: "Backend" } }),
      member(3, "Amy", shared),
      member(4, "Zoe", other),
    ],
  };
  const saveRoom = () => writeFile(path.join(groupsDir, `${ROOM_ID}.json`), JSON.stringify(room));
  await saveRoom();

  const host = {
    room,
    saveRoom,
    starts: [],
    startRequests: 0,
    threads: new Map(),
    cancelled: [],
    posts: [],
    dropStartReplies: 0,
    dropPostReplies: 0,
    finish(n, text) {
      host.threads.set(`child-${n}`, { status: "completed", result: { availability: "available", text } });
    },
  };
  const fail = (code, message) => ({ status: 400, body: { error: { code, message } } });
  const routes = {
    "/v1/delegate/start": (body) => {
      host.startRequests += 1;
      if (host.startError) return fail("INVALID_ARGUMENT", host.startError);
      let index = host.starts.findIndex((item) => item.requestId === body.requestId);
      if (index === -1) {
        host.starts.push(body);
        index = host.starts.length - 1;
        host.threads.set(`child-${index + 1}`, { status: "running", result: { availability: "pending" } });
      }
      if (host.dropStartReplies > 0) {
        host.dropStartReplies -= 1;
        return null;
      }
      return { body: { threadId: `child-${index + 1}`, status: "running" } };
    },
    "/v1/thread/read": ({ threadId }) => {
      const thread = host.threads.get(threadId);
      return thread ? { body: { threadId, ...thread } } : fail("THREAD_NOT_FOUND", "gone");
    },
    "/v1/thread/cancel": ({ threadId }) => {
      if (host.cancelError) return fail("CANCEL_FAILED", host.cancelError);
      const running = host.threads.get(threadId)?.status === "running";
      if (running) {
        host.cancelled.push(threadId);
        host.threads.set(threadId, { status: "interrupted", result: {} });
      }
      return { body: { threadId, cancelled: running } };
    },
    "/v1/group/post": async (body) => {
      host.posts.push(body);
      const line = { seq: host.posts.length, messageId: `m${host.posts.length}`, roomId: ROOM_ID, senderType: "user", content: body.content, mentionedMemberIds: body.targetMemberIds ?? [], hopCount: 0, createdAt: new Date().toISOString() };
      await writeFile(path.join(groupsDir, `${ROOM_ID}.messages.jsonl`), `${JSON.stringify(line)}\n`, { flag: "a" });
      if (host.dropPostReplies > 0) {
        host.dropPostReplies -= 1;
        return null;
      }
      return { body: { message: { seq: host.posts.length } } };
    },
  };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const reply = await routes[req.url](JSON.parse(Buffer.concat(chunks).toString("utf8")));
    if (!reply) return req.socket.destroy();
    res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
    res.end(JSON.stringify(reply.body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  await writeFile(
    path.join(hostDataDir, "cli-credentials.json"),
    JSON.stringify({ schemaVersion: 1, endpoint: `http://127.0.0.1:${server.address().port}`, token: "t", pid: process.pid, startedAt: "" }),
    { mode: 0o600 },
  );

  const store = new TaskBoardStore(dataDir);
  const bridge = new HostGroupBridge({ hostDataDir });
  const delegators = [];
  const createDelegator = (options = {}) => {
    const delegator = new BackgroundDelegator({
      store,
      hostDataDir,
      bridge,
      reports: new ReportStore({ hostDataDir, dataDir }),
      isEnabled: () => true,
      // Tests drive sweeps themselves.
      pollIntervalMs: 3_600_000,
      wakeBackoffMs: 0,
      ...options,
    });
    delegators.push(delegator);
    return delegator;
  };
  const createTask = async (title, n, extra = {}) =>
    (await store.createTask(ROOM_ID, { title, assignee: "x", assigneeMemberId: n ? id(n) : null, ...extra })).task;
  const getTask = async (task) => (await store.getTask(ROOM_ID, task.id)).task;
  const sweep = async (delegator) => {
    await delegator.sweepOnce();
    await delegator.settle();
  };
  try {
    await run({ hostDataDir, dataDir, host, store, bridge, shared, createDelegator, createTask, getTask, sweep });
  } finally {
    for (const delegator of delegators) {
      delegator.stop();
      await delegator.settle();
    }
    await new Promise((resolve) => server.close(resolve));
    await rm(hostDataDir, { recursive: true, force: true });
  }
}

const start = async (ctx, delegator, tasks, options = {}) => {
  await delegator.start({ scopeId: ROOM_ID, tasks: tasks.map((task) => task.id), ...options });
  await ctx.sweep(delegator);
  await ctx.sweep(delegator);
};

test("replies are split into a stated outcome, a short conclusion and a full report", () => {
  assert.deepEqual(parseDelegateReply("**结果：完成**\n改了 a.ts\n---\n# 报告\n正文"), {
    outcome: "done",
    conclusion: "改了 a.ts",
    report: "# 报告\n正文",
  });
  assert.equal(parseDelegateReply("RESULT: BLOCKED\nNo access").outcome, "blocked");
  assert.equal(parseDelegateReply("All good, I think.").outcome, null);
  const long = parseDelegateReply(`RESULT: DONE\n${"x".repeat(900)}`);
  assert.equal(long.conclusion.length, 500);
  assert.equal(long.report.length, 900);
  assert.equal(workspacesOverlap("/repo", "/repo/packages/a"), true);
  assert.equal(workspacesOverlap("/repo", "/repo-2"), false);
});

test("a parallel batch uses each member's setup and wakes the leader exactly once", async () => {
  await withHost(async (ctx) => {
    const { host, shared, createDelegator, createTask, getTask, sweep } = ctx;
    const delegator = createDelegator();
    const a = await createTask("Research A", 2, { detail: "Ask @Amy nothing" });
    const b = await createTask("Research B", 3);
    await start(ctx, delegator, [a, b], { readOnly: true });

    assert.equal(host.starts.length, 2);
    const first = host.starts.find((item) => item.taskName.includes("Research A"));
    assert.equal(first.harnessId, "claude-code");
    assert.equal(first.roleSlug, "backend");
    assert.equal(first.parentThreadId, "thr-Bob");
    assert.equal(path.basename(first.cwd), path.basename(shared));
    assert.match(first.task, /只读/u);
    assert.doesNotMatch(first.task, /@Amy/u);
    assert.equal((await getTask(a)).status, "in_progress");

    host.finish(1, "结果：完成\n结论一\n---\n完整报告一");
    await sweep(delegator);
    assert.equal(host.posts.length, 0, "one run is still going");

    host.finish(2, "结论没有写结果行");
    await sweep(delegator);
    await sweep(delegator);
    assert.equal(host.posts.length, 1);
    assert.deepEqual(host.posts[0].targetMemberIds, [LEAD]);
    assert.match(host.posts[0].content, /#1 .*完成[\s\S]*#2 .*未说明结果/u);
    assert.doesNotMatch(host.posts[0].content, /完整报告一/u, "the report itself stays out of the group");

    const tasks = [await getTask(a), await getTask(b)];
    const [one, two] = tasks[0].background.threadId === "child-1" ? tasks : tasks.reverse();
    assert.equal(one.status, "done");
    assert.equal(await readFile(one.background.reportPath, "utf8"), "完整报告一");
    assert.equal(one.artifacts[0].path, one.background.reportPath);
    assert.equal(two.status, "in_progress", "an unstated result is not reported as success");
  });
});

test("tasks that write to one workspace run one at a time, other workspaces do not wait", async () => {
  await withHost(async (ctx) => {
    const { host, createDelegator, createTask, getTask, sweep } = ctx;
    const delegator = createDelegator();
    const a = await createTask("Edit A", 2);
    const b = await createTask("Edit B", 3);
    const c = await createTask("Edit C", 4);
    await start(ctx, delegator, [a, b, c]);
    assert.equal(host.starts.length, 2);
    assert.equal((await getTask(b)).background.queueReason, "workspace_busy");

    host.finish(1, "结果：完成\nok");
    host.finish(2, "结果：完成\nok");
    await sweep(delegator);
    assert.equal(host.starts.length, 3);
    assert.equal(host.posts.length, 0, "the queued task belongs to the same batch");
    host.finish(3, "结果：完成\nok");
    await sweep(delegator);
    assert.equal(host.posts.length, 1);
  });
});

test("questions and failures are flagged on the card, and a failure keeps dependants from starting", async () => {
  await withHost(async (ctx) => {
    const { host, createDelegator, createTask, getTask, sweep } = ctx;
    const delegator = createDelegator();
    const a = await createTask("Needs answer", 2);
    const b = await createTask("After A", 3, { blockedBy: [1] });
    await start(ctx, delegator, [a, b]);
    assert.equal((await getTask(b)).background.queueReason, "deps_pending");

    host.threads.set("child-1", { status: "running", result: {}, pendingQuestions: [{ interactionId: "q" }] });
    await sweep(delegator);
    assert.equal((await getTask(a)).background.state, "waiting");
    assert.equal((await getTask(a)).needsHuman, true);

    host.threads.set("child-1", { status: "running", result: {} });
    await sweep(delegator);
    assert.equal((await getTask(a)).needsHuman, false);

    host.threads.set("child-1", { status: "failed", result: { message: "quota exceeded" } });
    await sweep(delegator);
    const failed = await getTask(a);
    assert.equal(failed.status, "blocked");
    assert.equal(failed.needsHuman, true);
    assert.equal(failed.progressNote, "quota exceeded");
    assert.equal(host.starts.length, 1);
    assert.equal(host.posts.length, 1, "a task that cannot start does not hold back the receipt");
    assert.match(host.posts[0].content, /运行失败/u);
  });
});

test("an unanswered launch is repeated after a restart without starting a second session", async () => {
  await withHost(async (ctx) => {
    const { host, createDelegator, createTask, getTask, sweep } = ctx;
    host.dropStartReplies = 1;
    const before = createDelegator();
    const task = await createTask("Survive restart", 2);
    await before.start({ scopeId: ROOM_ID, tasks: [task.id] });
    await before.sweepOnce();
    await before.settle();
    before.stop();
    assert.equal((await getTask(task)).background.state, "starting");

    const after = createDelegator();
    await sweep(after);
    assert.equal((await getTask(task)).background.threadId, "child-1");
    assert.equal(host.startRequests, 2);
    assert.equal(host.starts.length, 1);
    host.finish(1, "结果：完成\nok");
    await sweep(after);
    assert.equal((await getTask(task)).status, "done");
  });
});

test("a receipt whose reply was lost is not posted twice", async () => {
  await withHost(async (ctx) => {
    const { host, createDelegator, createTask, getTask, sweep } = ctx;
    const delegator = createDelegator();
    const task = await createTask("Once", 2);
    await start(ctx, delegator, [task]);
    host.finish(1, "结果：完成\nok");
    host.dropPostReplies = 1;
    await sweep(delegator);
    assert.equal((await getTask(task)).background.notifiedAt, null);
    await sweep(delegator);
    assert.equal(host.posts.length, 1);
    assert.ok((await getTask(task)).background.notifiedAt);
  });
});

test("stopping a run cancels the session, and a refused cancel is not shown as stopped", async () => {
  await withHost(async (ctx) => {
    const { host, createDelegator, createTask, getTask } = ctx;
    const delegator = createDelegator();
    const task = await createTask("Stop me", 2);
    await start(ctx, delegator, [task]);
    host.cancelError = "Host refused";
    await assert.rejects(delegator.cancel({ scopeId: ROOM_ID, task: task.id }), /Host refused/u);
    assert.equal((await getTask(task)).background.state, "running");

    host.cancelError = null;
    const res = await delegator.cancel({ scopeId: ROOM_ID, task: task.id });
    assert.equal(res.cancelled, true);
    assert.deepEqual(host.cancelled, ["child-1"]);
    assert.equal(res.task.status, "todo");

    // A session that finished just before the stop keeps its result.
    await start(ctx, delegator, [task]);
    host.finish(2, "结果：完成\nfinished first");
    const late = await delegator.cancel({ scopeId: ROOM_ID, task: task.id });
    assert.equal(late.cancelled, false);
    assert.equal((await getTask(task)).status, "done");
  });
});

test("cancelling a card stops its session, and one the user completed keeps its status", async () => {
  await withHost(async (ctx) => {
    const { host, store, createDelegator, createTask, getTask, sweep } = ctx;
    const delegator = createDelegator();
    const a = await createTask("Dropped", 2);
    const b = await createTask("Closed by hand", 4);
    await start(ctx, delegator, [a, b]);
    await store.updateTask(ROOM_ID, a.id, { status: "cancelled" });
    await store.updateTask(ROOM_ID, b.id, { status: "done", progressNote: "mine" });
    host.finish(host.starts.findIndex((item) => item.taskName.includes("Closed")) + 1, "结果：受阻\nno");
    await sweep(delegator);
    assert.equal(host.cancelled.length, 1);
    assert.equal((await getTask(a)).status, "cancelled");
    assert.equal((await getTask(b)).status, "done");
    assert.equal((await getTask(b)).progressNote, "mine");
  });
});

test("a running background task cannot also be claimed, mentioned, deleted or started again", async () => {
  await withHost(async (ctx) => {
    const { hostDataDir, store, bridge, createDelegator, createTask } = ctx;
    const delegator = createDelegator();
    const task = await createTask("Exclusive", 2);
    const loose = await createTask("Nobody", null);
    await assert.rejects(delegator.start({ scopeId: ROOM_ID, tasks: [task.id, loose.id] }), /assign it/u);
    assert.equal((await store.getTask(ROOM_ID, task.id)).task.background, null, "a rejected batch starts nothing");

    await start(ctx, delegator, [task]);
    const dispatcher = new GroupTaskDispatcher({ store, hostDataDir, bridge, getAutoDispatchEnabled: () => true });
    await assert.rejects(dispatcher.dispatchTask({ scopeId: ROOM_ID, taskSelector: task.id }), /background/u);
    await assert.rejects(store.claimTask(ROOM_ID, { selector: task.id, claimerName: "Bob", force: true }), /background/u);
    await assert.rejects(store.deleteTask(ROOM_ID, task.id), /background/u);
    await assert.rejects(delegator.start({ scopeId: ROOM_ID, tasks: [task.id] }), /already running/u);
    // Tool and RPC input must not be able to forge run state.
    const forged = await store.updateTask(ROOM_ID, task.id, { background: null, progressNote: "x" });
    assert.equal(forged.task.background.state, "running");
  });
});

test("a rejected launch and a paused room are reported on the card", async () => {
  await withHost(async (ctx) => {
    const { host, createDelegator, createTask, getTask, sweep } = ctx;
    const delegator = createDelegator();
    host.room.relayPaused = true;
    await host.saveRoom();
    const task = await createTask("Paused", 2);
    await start(ctx, delegator, [task]);
    assert.equal(host.startRequests, 0);
    assert.equal((await getTask(task)).background.queueReason, "relay_paused");
    host.room.relayPaused = false;
    await host.saveRoom();
    host.startError = "Harness is unavailable";
    await sweep(delegator);
    assert.equal((await getTask(task)).background.state, "failed");
    assert.equal((await getTask(task)).progressNote, "Harness is unavailable");
  });
});

test("full reports go to the knowledge base when it is running", async () => {
  await withHost(async (ctx) => {
    const { hostDataDir, dataDir } = ctx;
    const kbDir = path.join(hostDataDir, "host-extension-data", "group-knowledge-base");
    await mkdir(kbDir, { recursive: true });
    await writeFile(path.join(kbDir, "mcp-runtime.json"), JSON.stringify({ running: true, url: "http://127.0.0.1:1/mcp" }));
    const calls = [];
    const save = (reply) =>
      new ReportStore({
        hostDataDir,
        dataDir,
        fetchImpl: async (_url, init) => {
          calls.push(JSON.parse(init.body).params);
          return new Response(JSON.stringify(reply));
        },
      }).save({ roomId: ROOM_ID, task: { shortId: 7, title: "T", background: { attempt: 2 } }, conclusion: "c", content: "full" });
    const staged = await save({ result: { structuredContent: { filePath: "/kb/staging/task-7.md" } } });
    assert.equal(staged.path, "/kb/staging/task-7.md");
    assert.equal(calls[0].name, "kb_task_staging");
    assert.equal(calls[0].arguments.taskShortId, 7);
    const fallback = await save({ result: { isError: true, content: [] } });
    assert.equal(await readFile(fallback.path, "utf8"), "full");
  });
});

test("the mode is off by default, excludes auto-dispatch, and adds one tool that only the leader may call", async () => {
  await withHost(async (ctx) => {
    const { dataDir, host } = ctx;
    const handlers = new Map();
    let stored = { mcpPort: 45_731 };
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
    const invoke = (method, params) => handlers.get(method)(params);
    const callTool = async (args) => {
      const { mcp } = await invoke("status");
      const res = await fetch(mcp.url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "group_task_delegate", arguments: args } }),
      });
      return (await res.json()).result;
    };
    try {
      const { task } = await invoke("task.create", { scopeId: ROOM_ID, title: "Via tool", assignee: "Bob" });
      assert.equal((await invoke("status")).tools.length, 8);
      await assert.rejects(invoke("task.delegate", { scopeId: ROOM_ID, taskId: task.id }), /off/u);

      await invoke("settings.apply", { autoDispatchOnIdle: true });
      const on = await invoke("settings.apply", { backgroundDelegation: true });
      assert.equal(on.settings.backgroundDelegation, true);
      assert.equal(on.settings.autoDispatchOnIdle, false);
      assert.equal((await invoke("status")).tools.length, 9);

      const refused = await callTool({ threadId: "thr-Bob", tasks: ["#1"] });
      assert.equal(refused.isError, true);
      const accepted = await callTool({ threadId: "thr-Lead", tasks: ["#1"] });
      assert.equal(accepted.isError ?? false, false);
      assert.match(accepted.content[0].text, /End your turn/u);
      for (let i = 0; i < 100 && host.starts.length === 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(host.starts.length, 1);

      const back = await invoke("settings.apply", { autoDispatchOnIdle: true });
      assert.equal(back.settings.backgroundDelegation, false);
      assert.equal(back.settings.autoDispatchOnIdle, true);
    } finally {
      await dispose();
    }
  });
});
