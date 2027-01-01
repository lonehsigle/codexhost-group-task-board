import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { TaskBoardStore, summarizeBoardCounts } from "../backend/store.mjs";
import { mountTaskBoardView } from "../shared/board-view.mjs";
import { HELP_TABS, renderHelpGuideModal } from "../shared/help-guide.mjs";

function createRoot() {
  const elements = [];
  const root = {
    set innerHTML(html) {
      elements.length = 0;
      for (const [tag] of html.matchAll(/<[^>]+\bdata-gtb-[^>]+>/gu)) {
        const attributes = new Map([...tag.matchAll(/([\w-]+)(?:="([^"]*)")?/gu)].map(([, key, value]) => [key, value ?? ""]));
        const events = new Map();
        elements.push({
          value: attributes.get("value") ?? "",
          hidden: attributes.has("hidden"),
          classList: { toggle() {}, remove() {} },
          getAttribute: (name) => attributes.get(name),
          querySelector: (selector) => root.querySelector(selector),
          addEventListener: (name, listener) => events.set(name, listener),
          trigger(name, extra = {}) {
            return events.get(name)({ currentTarget: this, target: this, preventDefault() {}, ...extra });
          },
        });
      }
    },
    querySelectorAll(selector) {
      const attribute = /^\[([\w-]+)\]$/u.exec(selector)?.[1];
      return elements.filter((element) => element.getAttribute(attribute) !== undefined);
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; },
    replaceChildren() { elements.length = 0; },
  };
  return root;
}

async function mountBoard(context, compact) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "board-view-"));
  const store = new TaskBoardStore(directory);
  const first = await store.createTask("team", { title: "验收", status: "done", assignee: "Lin", assigneeMemberId: "one" });
  const second = await store.createTask("team", { title: "报告", status: "done", assignee: "Lin", assigneeMemberId: "two" });
  const members = [
    { memberId: "one", displayName: "Lin", handle: "lin", status: "active" },
    { memberId: "two", displayName: "Lin", handle: "chen", status: "active" },
  ];
  const root = createRoot();
  const calls = [];
  const previousDocument = globalThis.document;
  globalThis.document = new EventTarget();
  let ready;
  const nextRender = () => new Promise((resolve) => { ready = resolve; });
  const loaded = nextRender();
  const view = mountTaskBoardView({
    root, compact, initialScopeId: "team", getLocale: () => "zh-CN", onTitleChange: () => ready(),
    async invoke(method, params) {
      calls.push({ method, params });
      const { scopeId } = params;
      let result;
      if (method === "context.resolve") result = { board: await store.getBoard(scopeId) };
      else if (method === "tasks.clearCompleted") result = await store.clearCompleted(scopeId, params);
      else if (method === "task.update") result = await store.updateTask(scopeId, params.taskId, params.patch);
      else throw new Error(`Unexpected call ${method}`);
      return { ...result, scopeId, mode: "group", room: { roomId: scopeId, members }, counts: summarizeBoardCounts(result.board.tasks) };
    },
  });
  context.after(async () => {
    view.dispose();
    globalThis.document = previousDocument;
    await rm(directory, { recursive: true, force: true });
  });
  await loaded;
  const get = (name) => root.querySelector(`[data-gtb-${name}]`);
  return { first: first.task, second: second.task, store, get, calls, view, root, nextRender };
}

test("sidebar filters in place, cancels stale confirmations, then clears only the matching tasks", async (context) => {
  const { get, root, calls, store, second } = await mountBoard(context, true);
  const search = get("search");
  search.value = "验收";
  search.trigger("input", { isComposing: true });
  assert.equal(get("match-count").textContent, "2 / 2 项");
  search.trigger("compositionend");
  assert.equal(get("search"), search);
  assert.equal(get("match-count").textContent, "1 / 2 项");
  assert.deepEqual(root.querySelectorAll("[data-gtb-task-id]").map((card) => card.hidden), [false, true]);
  await get("clear-done").trigger("click");
  get("search").value = "@chen";
  get("search").trigger("input");
  await get("clear-done").trigger("click");
  assert.equal(calls.length, 1);
  await get("clear-done").trigger("click");
  assert.deepEqual(calls.at(-1).params.taskIds, [second.id]);
  assert.equal(calls.at(-1).params.expectedBoardVersion, 2);
  assert.equal((await store.getBoard("team")).tasks[0].title, "验收");
  assert.equal(get("empty").hidden, false);
  get("search").trigger("keydown", { key: "Escape" });
  assert.equal(get("empty").hidden, true);
});

test("full board keeps an edited draft when a teammate saves first and reloads only on request", async (context) => {
  const { get, store, first, calls, nextRender } = await mountBoard(context, false);
  get("open-detail").trigger("click");
  get("detail-title").value = "本地草稿";
  get("detail-form").trigger("input");
  await store.updateTask("team", first.id, { title: "远端更新" });
  await get("detail-form").trigger("submit");
  assert.equal(calls.at(-1).params.patch.expectedRevision, first.revision);
  assert.equal(get("detail-title").value, "本地草稿");
  assert.ok(get("copy-draft"));
  assert.equal((await store.getTask("team", first.id)).task.title, "远端更新");
  const reloaded = nextRender();
  get("discard-draft").trigger("click");
  await reloaded;
  assert.equal(get("detail-title").value, "远端更新");
  assert.equal(get("copy-draft"), null);
});

test("same-name members filter by ID, and changing rooms resets the pending deletion and query", async (context) => {
  const { root, get, first, store, view, nextRender, calls } = await mountBoard(context, true);
  const member = root.querySelectorAll("[data-gtb-member-filter]").find((button) => button.getAttribute("data-gtb-member-filter") === "one");
  member.trigger("click");
  assert.deepEqual(root.querySelectorAll("[data-gtb-task-id]").map((card) => card.getAttribute("data-gtb-task-id")), [first.id]);
  get("search").value = "#1";
  get("search").trigger("input");
  await get("clear-done").trigger("click");
  await store.createTask("other", { title: "Another board", status: "done" });
  const switched = nextRender();
  view.setScope("other");
  await switched;
  assert.equal(get("search").value, "");
  assert.equal(get("match-count").textContent, "1 / 1 项");
  await get("clear-done").trigger("click");
  assert.deepEqual(calls.map((call) => call.method), ["context.resolve", "context.resolve"]);
});

test("top controls and create/search panel are collapsed by default and toggle cleanly via header button", async (context) => {
  const { get } = await mountBoard(context, true);
  // Default collapsed
  assert.equal(get("toggle-controls").getAttribute("aria-expanded"), "false");
  assert.equal(get("controls-top").hidden, true);
  assert.equal(get("controls-composer").hidden, true);

  // Click button to expand
  get("toggle-controls").trigger("click");
  assert.equal(get("toggle-controls").getAttribute("aria-expanded"), "true");
  assert.equal(get("controls-top").hidden, false);
  assert.equal(get("controls-composer").hidden, false);

  // Fill quick title + search query, collapse again, ensure state preserved and indicator shown
  get("quick-title").value = "待办草稿";
  get("search").value = "验收";
  get("search").trigger("input");
  get("toggle-controls").trigger("click");
  assert.equal(get("toggle-controls").getAttribute("aria-expanded"), "false");
  assert.equal(get("controls-top").hidden, true);
  assert.equal(get("controls-composer").hidden, true);
  assert.equal((get("toggle-controls").getAttribute("class") || "").includes("has-indicator"), true);

  // Re-expand and verify draft + query preserved
  get("toggle-controls").trigger("click");
  assert.equal(get("controls-top").hidden, false);
  assert.equal(get("controls-composer").hidden, false);
  assert.equal(get("quick-title").value, "待办草稿");
  assert.equal(get("search").value, "验收");
});

test("rebuilt 3-way collab segmented control switches between manual, auto-dispatch, and background cleanly", async (context) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "board-view-collab-"));
  const store = new TaskBoardStore(directory);
  await store.createTask("team", { title: "测试模式切换", status: "todo" });
  const root = createRoot();
  const previousDocument = globalThis.document;
  globalThis.document = new EventTarget();
  let settingsState = { autoDispatchOnIdle: false, backgroundDelegation: false };
  let ready;
  const loaded = new Promise((resolve) => { ready = resolve; });
  const view = mountTaskBoardView({
    root,
    compact: true,
    initialScopeId: "team",
    getLocale: () => "zh-CN",
    onTitleChange: () => ready(),
    async invoke(method, params) {
      if (method === "context.resolve") {
        const board = await store.getBoard(params.scopeId);
        return {
          scopeId: params.scopeId,
          mode: "group",
          room: { roomId: params.scopeId, title: "AI助理群", members: [] },
          board,
          counts: summarizeBoardCounts(board.tasks),
          ...settingsState,
        };
      }
      if (method === "settings.apply") {
        const bg =
          params.backgroundDelegation !== undefined
            ? params.backgroundDelegation === true
            : params.autoDispatchOnIdle === true
              ? false
              : settingsState.backgroundDelegation;
        const auto =
          bg
            ? false
            : params.autoDispatchOnIdle !== undefined
              ? params.autoDispatchOnIdle === true
              : settingsState.autoDispatchOnIdle;
        settingsState = { autoDispatchOnIdle: auto, backgroundDelegation: bg };
        return { settings: settingsState };
      }
      throw new Error(`Unexpected call ${method}`);
    },
  });
  context.after(async () => {
    view.dispose();
    globalThis.document = previousDocument;
    await rm(directory, { recursive: true, force: true });
  });
  await loaded;

  const get = (name) => root.querySelector(`[data-gtb-${name}]`);
  // Initial: manual active
  assert.equal(get("set-collab-manual").getAttribute("aria-pressed"), "true");
  assert.equal(get("toggle-auto-dispatch").getAttribute("aria-pressed"), "false");
  assert.equal(get("toggle-background").getAttribute("aria-pressed"), "false");

  // Switch to Auto-Dispatch
  await get("toggle-auto-dispatch").trigger("click");
  assert.equal(get("set-collab-manual").getAttribute("aria-pressed"), "false");
  assert.equal(get("toggle-auto-dispatch").getAttribute("aria-pressed"), "true");
  assert.ok(get("toggle-auto-failover"));

  // Switch to Background Delegation (mutually exclusive)
  await get("toggle-background").trigger("click");
  assert.equal(get("toggle-auto-dispatch").getAttribute("aria-pressed"), "false");
  assert.equal(get("toggle-background").getAttribute("aria-pressed"), "true");
  assert.ok(get("toggle-auto-failover"));

  // Switch back to Manual via first segment
  await get("set-collab-manual").trigger("click");
  assert.equal(get("set-collab-manual").getAttribute("aria-pressed"), "true");
  assert.equal(get("toggle-background").getAttribute("aria-pressed"), "false");
  assert.equal(get("toggle-auto-failover"), null);
});

test("built-in plain-language user guide modal opens, switches all 5 scenario tabs, and closes cleanly", async (context) => {
  const { get, root } = await mountBoard(context, true);
  assert.equal(get("help-modal"), null);

  // Open via header ? button
  get("open-help").trigger("click");
  assert.ok(get("help-modal"));
  const tabs = root.querySelectorAll("[data-gtb-help-tab]");
  assert.equal(tabs.length, HELP_TABS.length);
  assert.equal(tabs[0].getAttribute("aria-selected"), "true");

  // Switch to Artifacts tab
  const artifactsTab = tabs.find((b) => b.getAttribute("data-gtb-help-tab") === "artifacts");
  assert.ok(artifactsTab);
  artifactsTab.trigger("click");
  const updatedTabs = root.querySelectorAll("[data-gtb-help-tab]");
  assert.equal(
    updatedTabs.find((b) => b.getAttribute("data-gtb-help-tab") === "artifacts")?.getAttribute("aria-selected"),
    "true",
  );

  // Close via close button
  get("close-help").trigger("click");
  assert.equal(get("help-modal"), null);

  // Both zh-CN and en render all 5 tabs cleanly with plain-language copy
  for (const locale of ["zh-CN", "en"]) {
    for (const tab of HELP_TABS) {
      const html = renderHelpGuideModal({ locale, activeTab: tab });
      assert.match(html, /gtb-help-modal/u);
      assert.match(html, /gtb-help-card/u);
    }
  }
});
