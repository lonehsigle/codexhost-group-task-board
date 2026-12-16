import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { GroupTaskDispatcher, listIdleCandidates } from "../backend/dispatcher.mjs";
import { HostGroupBridge } from "../backend/host-bridge.mjs";
import {
  findGroupRoomBySessionRef,
  findGroupRoomByThreadId,
  getGroupRoom,
  listGroupRooms,
  resolveGroupRoomRef,
} from "../backend/rooms.mjs";
import { TaskBoardStore, summarizeBoardCounts } from "../backend/store.mjs";
import { mount as mountPage } from "../page/index.mjs";
import { activate as activateWeb } from "../web/index.mjs";

const LOCAL_ROOM_ID = "11111111-1111-4111-8111-111111111111";
const REMOTE_ROOM_ID = "22222222-2222-4222-8222-222222222222";
const ALICE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const BOB_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const REMOTE_PEER_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

test("rooms.mjs supports v0.40+ formerThreadIds 4-tier priority, formerSeatHistoryVersion, 256 KiB memory, and remote room/peer isolation", async () => {
  const hostDataDir = await mkdtemp(path.join(os.tmpdir(), "gtb-v15-rooms-"));
  const groupsDir = path.join(hostDataDir, "mapping-store", "groups");
  try {
    await mkdir(groupsDir, { recursive: true });
    await writeFile(
      path.join(groupsDir, `${LOCAL_ROOM_ID}.json`),
      JSON.stringify({
        roomId: LOCAL_ROOM_ID,
        title: "Release Crew",
        defaultCwd: "/repo/release",
        leaderMemberId: ALICE_ID,
        formerSeatHistoryVersion: 4,
        memoryMaxBytes: 262144,
        updatedAt: "2026-12-16T08:00:00.000Z",
        members: [
          {
            memberId: ALICE_ID,
            handle: "alice",
            displayName: "Alice",
            threadId: "codex://threads/thread-alice-v2",
            formerThreadIds: ["thread-alice-v1", "codex://threads/thread-alice-v2", "thread-alice-v0", "thread-alice-v1"],
            harnessId: "codex",
            status: "active",
          },
          {
            memberId: BOB_ID,
            handle: "bob",
            displayName: "Bob",
            threadId: "thread-bob-removed-cur",
            formerThreadIds: ["thread-bob-removed-old", "thread-alice-v1"],
            harnessId: "codex",
            status: "removed",
          },
          {
            memberId: REMOTE_PEER_ID,
            handle: "remote_peer",
            displayName: "Remote Peer",
            threadId: "thread-shared-collision",
            formerThreadIds: ["thread-alice-v0"],
            hostId: "remote-host-42",
            harnessId: "codex",
            status: "active",
          },
        ],
      }),
    );

    // Remote-mirrored room that must be excluded from local room discovery and thread matching
    await writeFile(
      path.join(groupsDir, `${REMOTE_ROOM_ID}.json`),
      JSON.stringify({
        roomId: REMOTE_ROOM_ID,
        title: "Remote Mirrored Room",
        remote: { hostId: "peer-host-99", roomId: REMOTE_ROOM_ID },
        updatedAt: "2026-12-16T09:00:00.000Z",
        members: [
          {
            memberId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
            handle: "mirror",
            displayName: "Mirror Member",
            threadId: "thread-alice-v1",
            status: "active",
          },
        ],
      }),
    );

    const rooms = await listGroupRooms(hostDataDir);
    assert.equal(rooms.length, 1);
    assert.equal(rooms[0].roomId, LOCAL_ROOM_ID);
    assert.equal(rooms[0].formerSeatHistoryVersion, 4);
    assert.equal(rooms[0].memoryMaxBytes, 262144);
    assert.equal(rooms[0].isRemote, false);

    // Remote mirrored room is hidden from getGroupRoom
    assert.equal(await getGroupRoom(hostDataDir, REMOTE_ROOM_ID), null);

    // Alice's formerThreadIds deduplicated and excludes current threadId
    const alice = rooms[0].members.find((m) => m.memberId === ALICE_ID);
    assert.equal(alice.threadId, "thread-alice-v2");
    assert.deepEqual(alice.formerThreadIds, ["thread-alice-v1", "thread-alice-v0"]);
    assert.equal(alice.isRemote, false);

    const remotePeer = rooms[0].members.find((m) => m.memberId === REMOTE_PEER_ID);
    assert.equal(remotePeer.isRemote, true);

    // Priority 1: active current threadId
    const mCur = await findGroupRoomByThreadId(hostDataDir, "thread-alice-v2");
    assert.equal(mCur?.member.memberId, ALICE_ID);
    assert.equal(mCur?.matchedFormerThread, false);

    // Priority 2: active formerThreadIds beats removed member's formerThreadIds and remote room
    const mFormer = await findGroupRoomByThreadId(hostDataDir, "codex://threads/thread-alice-v1");
    assert.equal(mFormer?.room.roomId, LOCAL_ROOM_ID);
    assert.equal(mFormer?.member.memberId, ALICE_ID);
    assert.equal(mFormer?.matchedFormerThread, true);

    // Priority 3 & 4: removed current and removed former fallback
    const mRemCur = await findGroupRoomByThreadId(hostDataDir, "thread-bob-removed-cur");
    assert.equal(mRemCur?.member.memberId, BOB_ID);
    assert.equal(mRemCur?.matchedFormerThread, false);

    const mRemOld = await findGroupRoomByThreadId(hostDataDir, "thread-bob-removed-old");
    assert.equal(mRemOld?.member.memberId, BOB_ID);
    assert.equal(mRemOld?.matchedFormerThread, true);

    // Remote peer threadId is never matched locally
    assert.equal(await findGroupRoomByThreadId(hostDataDir, "thread-shared-collision"), null);

    // findGroupRoomBySessionRef & resolveGroupRoomRef preserve matchedFormerThread and prefixed group:<uuid>
    const sessionHit = await findGroupRoomBySessionRef(hostDataDir, "thread-alice-v0");
    assert.equal(sessionHit?.room.roomId, LOCAL_ROOM_ID);
    assert.equal(sessionHit?.member?.memberId, ALICE_ID);
    assert.equal(sessionHit?.matchedFormerThread, true);

    const prefixedResolved = await resolveGroupRoomRef(hostDataDir, {
      roomId: `group:${LOCAL_ROOM_ID}`,
      you: "Alice",
    });
    assert.equal(prefixedResolved.scopeId, LOCAL_ROOM_ID);
    assert.equal(prefixedResolved.matchedBy, "roomId");
    assert.equal(prefixedResolved.callerMember?.memberId, ALICE_ID);

    const formerResolved = await resolveGroupRoomRef(hostDataDir, {
      threadId: "thread-alice-v1",
    });
    assert.equal(formerResolved.scopeId, LOCAL_ROOM_ID);
    assert.equal(formerResolved.matchedBy, "threadId");
    assert.equal(formerResolved.matchedFormerThread, true);
    assert.equal(formerResolved.callerMember?.memberId, ALICE_ID);

    // HostGroupBridge.enrichRoom skips remote peer runtime matching to prevent cross-host collision
    const bridge = new HostGroupBridge({
      hostDataDir,
      ctx: {
        activity: {
          read: async () => ({
            sessions: [
              { threadId: "thread-alice-v2", state: "running" },
              { threadId: "thread-shared-collision", state: "running" },
            ],
            notifications: [],
          }),
        },
      },
    });
    const enriched = await bridge.enrichRoom(rooms[0]);
    const enrichedAlice = enriched.members.find((m) => m.memberId === ALICE_ID);
    const enrichedRemote = enriched.members.find((m) => m.memberId === REMOTE_PEER_ID);
    assert.equal(enrichedAlice.runtimeState, "running");
    assert.equal(enrichedRemote.runtimeState, "idle");
    assert.equal(enriched.liveActivity.runningCount, 1);

    // listIdleCandidates excludes remote peer members
    const idle = listIdleCandidates(enriched);
    assert.equal(idle.some((m) => m.memberId === REMOTE_PEER_ID), false);
  } finally {
    await rm(hostDataDir, { recursive: true, force: true });
  }
});

test("GroupTaskDispatcher resets idle stability window when member threadId changes after reset/rebind", async () => {
  const hostDataDir = await mkdtemp(path.join(os.tmpdir(), "gtb-v15-disp-"));
  const extDataDir = path.join(hostDataDir, "host-extension-data", "group-task-board");
  const groupsDir = path.join(hostDataDir, "mapping-store", "groups");
  const store = new TaskBoardStore(extDataDir);
  try {
    await mkdir(groupsDir, { recursive: true });
    const writeRoom = async (threadId) => {
      await writeFile(
        path.join(groupsDir, `${LOCAL_ROOM_ID}.json`),
        JSON.stringify({
          roomId: LOCAL_ROOM_ID,
          title: "Reset Test Room",
          updatedAt: "2026-12-16T08:00:00.000Z",
          members: [
            {
              memberId: ALICE_ID,
              handle: "alice",
              displayName: "Alice",
              threadId,
              formerThreadIds: threadId === "thread-v2" ? ["thread-v1"] : [],
              status: "active",
            },
          ],
        }),
      );
    };
    await writeRoom("thread-v1");
    const created = await store.createTask(LOCAL_ROOM_ID, {
      title: "Verify rebind stability",
      assignee: "Alice",
      assigneeMemberId: ALICE_ID,
    });
    await store.updateTask(LOCAL_ROOM_ID, created.task.id, {
      dispatchState: "queued",
      queueReason: "manual_queue",
    });

    const posted = [];
    const fakeBridge = {
      async getThreadRuntimeMap() {
        return new Map();
      },
      async getBridgeStatus() {
        return { available: true };
      },
      async enrichRoom(room) {
        return {
          ...room,
          members: room.members.map((m) => ({ ...m, runtimeState: "idle", pendingKind: null })),
        };
      },
      async postGroupMessage(payload) {
        posted.push(payload);
        return { message: { seq: posted.length } };
      },
    };

    const dispatcher = new GroupTaskDispatcher({
      store,
      hostDataDir,
      bridge: fakeBridge,
      getAutoDispatchEnabled: () => true,
      idleStableMs: 80,
      memberCooldownMs: 0,
    });

    // First sweep starts idle timer on thread-v1
    await dispatcher.sweepOnce();
    assert.equal(posted.length, 0);

    // Wait 90ms so thread-v1 would have been stably idle, then reset Alice to thread-v2 right before sweep
    await new Promise((resolve) => setTimeout(resolve, 90));
    await writeRoom("thread-v2");
    await dispatcher.sweepOnce();
    assert.equal(posted.length, 0, "Should reset idle stability window immediately after threadId changes");

    // After another 95ms stably idle on thread-v2, auto-dispatch proceeds cleanly
    await new Promise((resolve) => setTimeout(resolve, 95));
    await dispatcher.sweepOnce();
    assert.equal(posted.length, 1);
    dispatcher.stop();
  } finally {
    await rm(hostDataDir, { recursive: true, force: true });
  }
});

test("web/index.mjs adapts api.threads.watchGroups, context.params/onParamsChange, and storage.onChange refresh", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gtb-v15-web-"));
  const store = new TaskBoardStore(dir);
  const task1 = await store.createTask(LOCAL_ROOM_ID, { title: "First task", status: "todo" });
  const task2 = await store.createTask(LOCAL_ROOM_ID, { title: "Deep-linked task", status: "in_progress" });

  const previousDocument = globalThis.document;
  const previousNavigator = globalThis.navigator;
  const previousMutationObserver = globalThis.MutationObserver;

  const makeMockEl = () => {
    const elements = [];
    const el = {
      className: "",
      ownerDocument: null,
      children: [],
      replaceChildren(...nodes) {
        this.children = nodes;
        elements.length = 0;
      },
      closest() {
        return null;
      },
      set innerHTML(html) {
        this._html = html;
        elements.length = 0;
        for (const [tag] of html.matchAll(/<[^>]+\bdata-gtb-[^>]+>/gu)) {
          const attributes = new Map(
            [...tag.matchAll(/([\w-]+)(?:="([^"]*)")?/gu)].map(([, k, v]) => [k, v ?? ""]),
          );
          const events = new Map();
          elements.push({
            value: attributes.get("value") ?? "",
            hidden: attributes.has("hidden"),
            classList: { toggle() {}, remove() {} },
            getAttribute: (name) => attributes.get(name),
            querySelector: (selector) => el.querySelector(selector),
            addEventListener: (name, listener) => events.set(name, listener),
          });
        }
      },
      get innerHTML() {
        return this._html ?? "";
      },
      querySelectorAll(selector) {
        const attribute = /^\[([\w-]+)\]$/u.exec(selector)?.[1];
        return elements.filter((item) => item.getAttribute(attribute) !== undefined);
      },
      querySelector(selector) {
        return this.querySelectorAll(selector)[0] ?? null;
      },
    };
    return el;
  };

  const doc = new EventTarget();
  doc.documentElement = { lang: "zh-CN" };
  doc.visibilityState = "visible";
  doc.createElement = () => {
    const node = makeMockEl();
    node.ownerDocument = doc;
    return node;
  };
  globalThis.document = doc;
  Object.defineProperty(globalThis, "navigator", {
    value: { language: "zh-CN" },
    configurable: true,
  });
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
  };

  let watchGroupsCb = null;
  let storageCb = null;
  let registeredTab = null;
  let paramsCb = null;
  let watchGroupsDisposed = false;
  const invokeCalls = [];
  const ac = new AbortController();
  const cleanups = [];

  t.after(async () => {
    for (const fn of cleanups.reverse()) fn();
    globalThis.document = previousDocument;
    Object.defineProperty(globalThis, "navigator", { value: previousNavigator, configurable: true });
    globalThis.MutationObserver = previousMutationObserver;
    await rm(dir, { recursive: true, force: true });
  });

  activateWeb({
    signal: ac.signal,
    track(fn) {
      if (typeof fn === "function") cleanups.push(fn);
    },
    storage: {
      onChange(cb) {
        storageCb = cb;
        return () => {};
      },
    },
    threads: {
      watchGroups(cb) {
        watchGroupsCb = cb;
        return () => {
          watchGroupsDisposed = true;
        };
      },
    },
    rightSidebar: {
      registerTab(def) {
        registeredTab = def;
        return () => {};
      },
    },
    backend: {
      async invoke(method, params) {
        invokeCalls.push({ method, params });
        if (method === "settings.sync") return { ok: true };
        if (method === "context.resolve") {
          const scopeId = params?.scopeId || LOCAL_ROOM_ID;
          const board = await store.getBoard(scopeId);
          return {
            mode: "group",
            scopeId,
            room: {
              roomId: scopeId,
              title: "Release Crew",
              rosterVersion: 1,
              formerSeatHistoryVersion: 1,
              memoryVersion: 0,
              members: [],
            },
            rooms: [],
            board,
            counts: summarizeBoardCounts(board.tasks),
          };
        }
        return {};
      },
    },
  });

  assert.ok(registeredTab, "rightSidebar tab should be registered");
  assert.equal(typeof watchGroupsCb, "function", "should subscribe to api.threads.watchGroups");

  const container = doc.createElement("div");
  const tabAc = new AbortController();
  const unmountTab = registeredTab.render(container, {
    signal: tabAc.signal,
    params: { roomId: LOCAL_ROOM_ID, taskId: `#${task2.task.shortId}` },
    onSessionChange: () => () => {},
    onParamsChange: (cb) => {
      paramsCb = cb;
      return () => {};
    },
    setTitle() {},
  });
  cleanups.push(unmountTab);

  // Wait for initial loadBoard
  await new Promise((resolve) => setTimeout(resolve, 30));
  const hostEl = container.children[0];
  assert.match(hostEl.innerHTML, /Deep-linked task/, "Initial context.params.taskId should open target task detail");

  // Trigger onParamsChange to jump to #1
  paramsCb({ taskId: task1.task.id });
  assert.match(hostEl.innerHTML, /First task/, "onParamsChange should switch directly to requested task detail");

  // watchGroups: initial push ignored, subsequent push triggers debounced silent refresh
  const callsBeforeWatch = invokeCalls.filter((c) => c.method === "context.resolve").length;
  watchGroupsCb({ groups: [] });
  await new Promise((resolve) => setTimeout(resolve, 160));
  assert.equal(
    invokeCalls.filter((c) => c.method === "context.resolve").length,
    callsBeforeWatch,
    "First watchGroups snapshot should not trigger redundant refresh",
  );

  watchGroupsCb({ groups: [{ roomId: LOCAL_ROOM_ID }] });
  await new Promise((resolve) => setTimeout(resolve, 180));
  assert.equal(
    invokeCalls.filter((c) => c.method === "context.resolve").length,
    callsBeforeWatch + 1,
    "Subsequent watchGroups push should trigger debounced silent refresh",
  );

  // storage.onChange syncs settings and silently refreshes mounted views
  const callsBeforeStorage = invokeCalls.filter((c) => c.method === "context.resolve").length;
  storageCb({ pollIntervalSec: 5 });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.ok(invokeCalls.some((c) => c.method === "settings.sync"));
  assert.equal(
    invokeCalls.filter((c) => c.method === "context.resolve").length,
    callsBeforeStorage + 1,
  );

  unmountTab();
  for (const fn of cleanups.splice(0).reverse()) fn();
  assert.equal(watchGroupsDisposed, true);
});

test("page/index.mjs syncs api.colorScheme, api.onColorSchemeChange, and api.hostTarget", async () => {
  const hostAttrs = new Map();
  const wrapAttrs = new Map();
  const wrapStyle = { colorScheme: "" };
  const hostStyle = { colorScheme: "" };
  const hostEl = {
    style: hostStyle,
    setAttribute: (k, v) => hostAttrs.set(k, v),
    removeAttribute: (k) => hostAttrs.delete(k),
  };
  const wrapEl = {
    style: wrapStyle,
    setAttribute: (k, v) => wrapAttrs.set(k, v),
    removeAttribute: (k) => wrapAttrs.delete(k),
  };
  const root = {
    host: hostEl,
    _html: "",
    set innerHTML(html) {
      this._html = html;
    },
    get innerHTML() {
      return this._html;
    },
    querySelector(sel) {
      if (sel === ".gtbp-wrap") return wrapEl;
      return null;
    },
    querySelectorAll() {
      return [];
    },
    replaceChildren() {
      this._html = "";
    },
  };

  let schemeCb = null;
  let schemeDisposed = false;
  const cleanup = await mountPage(root, {
    locale: "zh-CN",
    colorScheme: "dark",
    hostTarget: "desktop",
    signal: new AbortController().signal,
    onLocaleChange: () => () => {},
    onColorSchemeChange: (cb) => {
      schemeCb = cb;
      return () => {
        schemeDisposed = true;
      };
    },
    storage: {
      onChange: () => () => {},
    },
    backend: {
      async invoke(method) {
        if (method === "board.overview") {
          return {
            rooms: [],
            needsHumanTasks: [],
            activeTasks: [],
            queuedTasks: [],
            mcp: { running: true, port: 39741, url: "http://127.0.0.1:39741/mcp" },
            bridge: { available: false },
            dispatcher: { enabled: false, watching: false },
            settings: {
              mcpEnabled: true,
              mcpPort: 39741,
              hasToken: false,
              pollIntervalSec: 2,
              defaultAssignLeader: true,
              autoDispatchOnIdle: false,
            },
            tools: [],
          };
        }
        return {};
      },
    },
  });

  assert.equal(hostAttrs.get("data-color-scheme"), "dark");
  assert.equal(hostStyle.colorScheme, "dark");
  assert.equal(hostAttrs.get("data-host-target"), "desktop");
  assert.equal(wrapAttrs.get("data-color-scheme"), "dark");
  assert.match(root.innerHTML, /data-color-scheme="dark"/);
  assert.match(root.innerHTML, /data-host-target="desktop"/);

  // Dynamically switch theme to light
  schemeCb("light");
  assert.equal(hostAttrs.get("data-color-scheme"), "light");
  assert.equal(hostStyle.colorScheme, "light");
  assert.equal(wrapAttrs.get("data-color-scheme"), "light");
  assert.equal(wrapStyle.colorScheme, "light");

  cleanup();
  assert.equal(schemeDisposed, true);
});
