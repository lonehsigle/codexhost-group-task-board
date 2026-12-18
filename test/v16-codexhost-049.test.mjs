import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ARTIFACT_MAX_MEDIA_BYTES } from "../backend/artifacts.mjs";
import { HostGroupBridge } from "../backend/host-bridge.mjs";
import { activate, guardIpcResponse, IPC_SAFE_MAX_BYTES } from "../backend/index.mjs";
import { McpTaskServer } from "../backend/mcp-server.mjs";
import {
  getGroupRoom,
  normalizeThreadId,
  readGroupMessages,
  resolveGroupRoomRef,
} from "../backend/rooms.mjs";
import { TaskBoardStore, toJsonSafe } from "../backend/store.mjs";
import { mountTaskBoardView } from "../shared/board-view.mjs";
import { activate as activateWeb } from "../web/index.mjs";

const ROOM_ID = "66666666-6666-4666-8666-666666666666";
const ALICE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const BOB_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function strictHostJsonSerialize(value) {
  return JSON.stringify(value, (_key, item) => {
    if (
      item === undefined ||
      typeof item === "function" ||
      typeof item === "symbol" ||
      (typeof item === "number" && !Number.isFinite(item))
    ) {
      throw new TypeError("Not a JSON value");
    }
    return item;
  });
}

test("CodexHost v0.49 private group whispers (visibleToMemberIds) are isolated in rooms.mjs and MCP tools", async () => {
  const hostDataDir = await mkdtemp(path.join(os.tmpdir(), "gtb-v16-whispers-"));
  const extDataDir = path.join(hostDataDir, "host-extension-data", "group-task-board");
  const groupsDir = path.join(hostDataDir, "mapping-store", "groups");
  const store = new TaskBoardStore(extDataDir);
  let mcp;
  try {
    await mkdir(groupsDir, { recursive: true });
    await writeFile(
      path.join(groupsDir, `${ROOM_ID}.json`),
      JSON.stringify({
        roomId: ROOM_ID,
        title: "Security Review Room",
        defaultCwd: "/repo/sec",
        leaderMemberId: ALICE_ID,
        updatedAt: "2026-12-18T08:00:00.000Z",
        members: [
          {
            memberId: ALICE_ID,
            handle: "alice",
            displayName: "Alice",
            threadId: "thread-alice",
            harnessId: "codex",
            status: "active",
          },
          {
            memberId: BOB_ID,
            handle: "bob",
            displayName: "Bob",
            threadId: "thread-bob",
            harnessId: "claude-code",
            status: "active",
          },
        ],
      }),
    );

    await writeFile(
      path.join(groupsDir, `${ROOM_ID}.messages.jsonl`),
      [
        JSON.stringify({
          seq: 1,
          roomId: ROOM_ID,
          senderType: "user",
          senderName: "Human",
          content: "Public kickoff message for everyone",
          createdAt: "2026-12-18T08:01:00.000Z",
        }),
        JSON.stringify({
          seq: 2,
          roomId: ROOM_ID,
          senderType: "user",
          senderName: "Human",
          content: "Secret whisper only for Alice: rotate prod key",
          visibleToMemberIds: [ALICE_ID],
          mentionedMemberIds: [ALICE_ID],
          createdAt: "2026-12-18T08:02:00.000Z",
        }),
        JSON.stringify({
          seq: 3,
          roomId: ROOM_ID,
          senderType: "user",
          senderName: "Human",
          content: "Secret whisper only for Bob: audit billing",
          visibleToMemberIds: [BOB_ID],
          mentionedMemberIds: [BOB_ID],
          createdAt: "2026-12-18T08:03:00.000Z",
        }),
      ].join("\n") + "\n",
    );

    // Human UI (default includePrivate: true) sees all 3 messages with isPrivate flags.
    const allMsgs = await readGroupMessages(hostDataDir, ROOM_ID, { limit: 10 });
    assert.equal(allMsgs.messages.length, 3);
    assert.equal(allMsgs.messages[0].isPrivate, false);
    assert.equal(allMsgs.messages[1].isPrivate, true);
    assert.deepEqual(allMsgs.messages[1].visibleToMemberIds, [ALICE_ID]);

    // Anonymous / unknown viewer with includePrivate: false sees only public messages.
    const publicOnly = await readGroupMessages(hostDataDir, ROOM_ID, {
      limit: 10,
      includePrivate: false,
    });
    assert.deepEqual(
      publicOnly.messages.map((m) => m.seq),
      [1],
    );

    // Alice sees public + Alice whisper, never Bob's whisper.
    const aliceMsgs = await readGroupMessages(hostDataDir, ROOM_ID, {
      limit: 10,
      includePrivate: false,
      viewerMemberId: ALICE_ID,
    });
    assert.deepEqual(
      aliceMsgs.messages.map((m) => m.seq),
      [1, 2],
    );

    // MCP group_room_context & group_task_get enforce visibility per callerMember.
    await store.createTask(ROOM_ID, {
      title: "Private follow-up task",
      assignee: "Alice",
      assigneeMemberId: ALICE_ID,
      sourceMessageSeq: 2,
    });
    mcp = new McpTaskServer({ store, hostDataDir });
    const status = await mcp.start({ port: 0 });
    assert.equal(status.running, true);

    const callTool = async (name, args) => {
      const res = await fetch(status.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      const json = await res.json();
      assert.equal(json.error, undefined);
      return json.result.structuredContent;
    };

    const bobContext = await callTool("group_room_context", {
      roomId: ROOM_ID,
      actor: "Bob",
      recentMessagesLimit: 10,
    });
    assert.deepEqual(
      bobContext.recentMessages.map((m) => m.seq),
      [1, 3],
    );

    const bobTaskGet = await callTool("group_task_get", {
      roomId: ROOM_ID,
      task: "#1",
      you: "Bob",
    });
    assert.equal(bobTaskGet.sourceMessage, null);

    const aliceTaskGet = await callTool("group_task_get", {
      roomId: ROOM_ID,
      task: "#1",
      you: "Alice",
    });
    assert.equal(aliceTaskGet.sourceMessage?.seq, 2);
  } finally {
    if (mcp) await mcp.stop();
    await rm(hostDataDir, { recursive: true, force: true });
  }
});

test("CodexHost v0.49 projectlessWorkspace, member cwd/projectless, and artifact fallback path resolution", async () => {
  const hostDataDir = await mkdtemp(path.join(os.tmpdir(), "gtb-v16-projless-"));
  const extDataDir = path.join(hostDataDir, "host-extension-data", "group-task-board");
  const groupsDir = path.join(hostDataDir, "mapping-store", "groups");
  const wsRoot = path.join(hostDataDir, "projectless-root");
  const outDir = path.join(wsRoot, "outputs");
  const handlers = new Map();
  let dispose;
  try {
    await mkdir(groupsDir, { recursive: true });
    await mkdir(outDir, { recursive: true });
    await writeFile(path.join(outDir, "deliverable.md"), "# Output Ready\n", "utf8");

    const sha = "a".repeat(64);
    await writeFile(
      path.join(groupsDir, `${ROOM_ID}.json`),
      JSON.stringify({
        roomId: ROOM_ID,
        title: "Projectless Squad",
        defaultCwd: path.join(hostDataDir, "empty-default-cwd"),
        projectlessWorkspace: {
          workspaceRoot: wsRoot,
          outputDirectory: outDir,
        },
        memorySha256: sha,
        members: [
          {
            memberId: ALICE_ID,
            handle: "alice",
            displayName: "Alice",
            threadId: "thread:alice-049",
            cwd: outDir,
            cwdPinned: true,
            projectless: true,
            harnessId: "codex",
            status: "active",
          },
        ],
      }),
    );

    assert.equal(normalizeThreadId("thread:alice-049"), "alice-049");
    const room = await getGroupRoom(hostDataDir, ROOM_ID);
    assert.deepEqual(room.projectlessWorkspace, {
      workspaceRoot: wsRoot,
      outputDirectory: outDir,
    });
    assert.equal(room.memorySha256, sha);
    assert.equal(room.members[0].cwd, outDir);
    assert.equal(room.members[0].cwdPinned, true);
    assert.equal(room.members[0].projectless, true);

    const byOutCwd = await resolveGroupRoomRef(hostDataDir, { cwd: outDir });
    assert.equal(byOutCwd.scopeId, ROOM_ID);
    assert.equal(byOutCwd.matchedBy, "cwd");

    dispose = await activate({
      extensionId: "group-task-board",
      extensionDir: path.resolve("."),
      dataDir: extDataDir,
      readSettings: async () => ({ mcpEnabled: false }),
      writeSettings: async (next) => next,
      handle: (method, fn) => handlers.set(method, fn),
    });

    const preview = await handlers.get("artifact.preview")({
      scopeId: ROOM_ID,
      path: "deliverable.md",
    });
    assert.equal(preview.exists, true);
    assert.equal(preview.previewType, "markdown");
    assert.equal(preview.resolvedPath, path.join(outDir, "deliverable.md"));
    assert.match(preview.text, /Output Ready/);
  } finally {
    if (dispose) await dispose();
    await rm(hostDataDir, { recursive: true, force: true });
  }
});

test("guardIpcResponse enforces strict JSON sanitization and 2 MiB CodexHost IPC payload ceiling", () => {
  // 1. Strict JSON sanitization (undefined, NaN, Infinity, bigint, circular refs)
  const circular = { ok: true, undef: undefined, badNum: Number.NaN, inf: Number.POSITIVE_INFINITY, big: 42n };
  circular.self = circular;
  const cleaned = toJsonSafe(circular);
  assert.doesNotThrow(() => strictHostJsonSerialize(cleaned));
  assert.equal(cleaned.big, "42");
  assert.equal(cleaned.self, null);
  assert.equal("undef" in cleaned, false);

  // 2. Oversized media payload degrades cleanly to too_large
  assert.ok(ARTIFACT_MAX_MEDIA_BYTES * (4 / 3) < IPC_SAFE_MAX_BYTES);
  const bigMedia = guardIpcResponse(
    "artifact.preview",
    {
      exists: true,
      previewType: "image",
      dataUrl: `data:image/png;base64,${"A".repeat(20_000)}`,
    },
    4_096,
  );
  assert.equal(bigMedia.previewType, "too_large");
  assert.equal(bigMedia.mediaCategory, "image");
  assert.equal(bigMedia.ipcTruncated, true);
  assert.equal(bigMedia.dataUrl, undefined);

  // 3. Oversized board payload trims long detail/brief instead of breaching IPC limit
  const bigBoard = guardIpcResponse(
    "board.get",
    {
      scopeId: ROOM_ID,
      brief: "x".repeat(40_000),
      board: {
        tasks: Array.from({ length: 10 }, (_, idx) => ({
          id: `t-${idx}`,
          shortId: idx + 1,
          title: `Task ${idx}`,
          detail: "D".repeat(5_000),
          progressNote: "N".repeat(400),
        })),
      },
    },
    10_000,
  );
  assert.equal(bigBoard.ipcTruncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(bigBoard), "utf8") <= 10_000);

  // 4. Unreducible oversized payload throws clear actionable error
  assert.throws(
    () => guardIpcResponse("status", { blob: "Z".repeat(50_000) }, 2_000),
    /exceeds CodexHost 2 MiB transport limit/,
  );
});

test("HostGroupBridge bounds concurrent ctx.harnesses.describe calls below v0.49 16-request lane ceiling", async () => {
  let inflight = 0;
  let peakInflight = 0;
  let callCount = 0;
  const bridge = new HostGroupBridge({
    hostDataDir: os.tmpdir(),
    ctx: {
      harnesses: {
        describe: async (id) => {
          callCount += 1;
          inflight += 1;
          peakInflight = Math.max(peakInflight, inflight);
          await new Promise((r) => setTimeout(r, 15));
          inflight -= 1;
          return { id, name: `Harness ${id}` };
        },
      },
    },
  });

  const ids = Array.from({ length: 24 }, (_, i) => `harness-${i}`);
  const results = await Promise.all(ids.map((id) => bridge.describeHarness(id)));
  assert.equal(results.length, 24);
  assert.equal(callCount, 24);
  assert.ok(peakInflight <= 8, `Expected peak inflight <= 8, got ${peakInflight}`);
  assert.equal(results[23].name, "Harness harness-23");

  // Second round hits cache without issuing new IPC calls
  const cached = await Promise.all(ids.map((id) => bridge.describeHarness(id)));
  assert.equal(callCount, 24);
  assert.equal(cached[0].name, "Harness harness-0");
});

test("McpTaskServer stops well under CodexHost v0.49 1,000ms dispose timeout even with live SSE clients", async () => {
  const hostDataDir = await mkdtemp(path.join(os.tmpdir(), "gtb-v16-stop-"));
  const extDataDir = path.join(hostDataDir, "host-extension-data", "group-task-board");
  const store = new TaskBoardStore(extDataDir);
  const mcp = new McpTaskServer({ store, hostDataDir });
  const ac = new AbortController();
  try {
    const status = await mcp.start({ port: 0 });
    assert.equal(status.running, true);
    // Open a hanging SSE stream to verify fast shutdown
    const sseReq = fetch(status.sseUrl, { signal: ac.signal }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 40));
    const started = Date.now();
    await mcp.stop();
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 700, `Expected fast shutdown < 700ms, took ${elapsed}ms`);
    ac.abort();
    await sseReq;
  } finally {
    await rm(hostDataDir, { recursive: true, force: true });
  }
});

test("CH Web data-cx-color-scheme sync, Desktop clearance CSS, and capture-phase Escape protection", async () => {
  // 1. Verify stylesheet contracts for v0.49 CH Web & Desktop
  const webCss = await readFile(path.resolve("web/style.css"), "utf8");
  const pageCss = await readFile(path.resolve("page/style.css"), "utf8");
  assert.match(webCss, /\[data-cx-color-scheme="dark"\]/);
  assert.match(webCss, /:not\(\[data-cx-color-scheme="light"\]\)/);
  assert.match(pageCss, /\[data-cx-color-scheme="dark"\]/);
  assert.match(pageCss, /:not\(\[data-cx-color-scheme="light"\]\)/);
  assert.match(pageCss, /--dsh-frame-top-clearance/);

  // 2. Verify web/index.mjs syncs container data-cx-color-scheme onto .gtb-rightbar-root
  //    and shared/board-view.mjs captures Escape before host bubble listener.
  const prevDocument = globalThis.document;
  const prevNavigator = globalThis.navigator;
  const prevMutationObserver = globalThis.MutationObserver;
  const prevSetInterval = globalThis.setInterval;

  const docKeyListeners = { capture: [], bubble: [] };
  const observers = [];

  class FakeElement {
    constructor(tag = "div") {
      this.tagName = tag.toUpperCase();
      this.className = "";
      this.attrs = new Map();
      this.style = {};
      this.children = [];
      this.parentElement = null;
      this.ownerDocument = fakeDoc;
      this.listeners = new Map();
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
    }
    getAttribute(k) {
      return this.attrs.has(k) ? this.attrs.get(k) : null;
    }
    removeAttribute(k) {
      this.attrs.delete(k);
    }
    replaceChildren(...nodes) {
      this.children = nodes;
      for (const n of nodes) if (n) n.parentElement = this;
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (sel === "[lang]" && cur.getAttribute("lang")) return cur;
        if (sel === "[data-cx-color-scheme]" && cur.getAttribute("data-cx-color-scheme")) return cur;
        if (sel === "[data-color-scheme]" && cur.getAttribute("data-color-scheme")) return cur;
        if (sel === "[data-theme]" && cur.getAttribute("data-theme")) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelector() {
      return null;
    }
    querySelectorAll() {
      return [];
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    contains() {
      return false;
    }
    set innerHTML(val) {
      this._html = String(val);
    }
    get innerHTML() {
      return this._html || "";
    }
  }

  const fakeDoc = {
    documentElement: null,
    activeElement: null,
    visibilityState: "visible",
    createElement: (tag) => new FakeElement(tag),
    addEventListener: (type, fn, opts) => {
      if (type !== "keydown") return;
      const capture = opts === true || (typeof opts === "object" && opts?.capture === true);
      (capture ? docKeyListeners.capture : docKeyListeners.bubble).push(fn);
    },
    removeEventListener: (type, fn, opts) => {
      if (type !== "keydown") return;
      const capture = opts === true || (typeof opts === "object" && opts?.capture === true);
      const list = capture ? docKeyListeners.capture : docKeyListeners.bubble;
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    },
  };
  fakeDoc.documentElement = new FakeElement("html");
  fakeDoc.documentElement.setAttribute("lang", "zh-CN");

  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb;
      observers.push(this);
    }
    observe() {}
    disconnect() {}
    trigger() {
      this.cb([]);
    }
  }

  globalThis.document = fakeDoc;
  Object.defineProperty(globalThis, "navigator", { value: { language: "zh-CN" }, configurable: true });
  globalThis.MutationObserver = FakeMutationObserver;
  globalThis.setInterval = () => 1;

  try {
    let registeredTab = null;
    const tracked = [];
    const ac = new AbortController();
    activateWeb({
      signal: ac.signal,
      track: (fn) => tracked.push(fn),
      storage: { onChange: () => () => {} },
      backend: {
        invoke: async (method) => {
          if (method === "context.resolve") {
            return {
              mode: "group",
              scopeId: ROOM_ID,
              room: { roomId: ROOM_ID, title: "Demo", members: [] },
              board: {
                scopeId: ROOM_ID,
                boardVersion: 1,
                tasks: [{ id: "task-1", shortId: 1, title: "Verify Escape", status: "todo", priority: "normal", blockedBy: [], artifacts: [] }],
              },
              counts: { open: 1, todo: 1, in_progress: 0, blocked: 0, done: 0, cancelled: 0, needsHuman: 0, queued: 0 },
              rooms: [{ roomId: ROOM_ID, title: "Demo", members: [], counts: { open: 1, needsHuman: 0 } }],
              mcp: { running: true, port: 39741 },
              bridge: { available: false },
              pollIntervalSec: 30,
              autoDispatchOnIdle: false,
            };
          }
          return {};
        },
      },
      rightSidebar: {
        registerTab: (def) => {
          registeredTab = def;
          return () => {};
        },
      },
    });

    assert.ok(registeredTab);
    const outerHost = new FakeElement("div");
    outerHost.setAttribute("data-cx-color-scheme", "dark");
    const mountContainer = new FakeElement("div");
    mountContainer.parentElement = outerHost;

    const cleanup = registeredTab.render(mountContainer, {
      signal: ac.signal,
      sessionId: ROOM_ID,
      params: { scopeId: ROOM_ID, taskId: "task-1" },
      onSessionChange: () => () => {},
      onParamsChange: () => () => {},
      setTitle: () => {},
    });

    await new Promise((r) => setTimeout(r, 20));
    const innerHost = mountContainer.children[0];
    assert.equal(innerHost.getAttribute("data-color-scheme"), "dark");
    assert.equal(innerHost.style.colorScheme, "dark");

    // Flip CH Web host container from dark -> light and verify MutationObserver updates inner host
    outerHost.setAttribute("data-cx-color-scheme", "light");
    for (const obs of observers) obs.trigger();
    assert.equal(innerHost.getAttribute("data-color-scheme"), "light");
    assert.equal(innerHost.style.colorScheme, "light");

    // Verify board-view registered its keydown handler in CAPTURE phase and stops Escape propagation
    assert.ok(docKeyListeners.capture.length >= 1, "Expected capture-phase keydown listener");
    let hostPanelDismissed = false;
    let defaultPrevented = false;
    let propagationStopped = false;
    const escEvent = {
      key: "Escape",
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      preventDefault: () => {
        defaultPrevented = true;
      },
      stopPropagation: () => {
        propagationStopped = true;
      },
      stopImmediatePropagation: () => {
        propagationStopped = true;
      },
    };
    for (const fn of [...docKeyListeners.capture]) fn(escEvent);
    if (!defaultPrevented && !propagationStopped) {
      hostPanelDismissed = true;
    }
    assert.equal(defaultPrevented, true, "Escape should be prevented when closing task detail");
    assert.equal(propagationStopped, true, "Escape should stop propagation so v0.49 standalone panel stays open");
    assert.equal(hostPanelDismissed, false);

    cleanup();
    for (const fn of tracked) fn();
    assert.equal(docKeyListeners.capture.length, 0, "Dispose should unregister capture-phase keydown listener");
  } finally {
    globalThis.document = prevDocument;
    Object.defineProperty(globalThis, "navigator", { value: prevNavigator, configurable: true });
    globalThis.MutationObserver = prevMutationObserver;
    globalThis.setInterval = prevSetInterval;
  }
});
