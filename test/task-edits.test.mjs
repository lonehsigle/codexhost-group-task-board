import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { TaskBoardStore } from "../backend/store.mjs";
import { searchTasks } from "../shared/task-query.mjs";

const scope = "fixture";

async function setup(context) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "board-edit-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const store = new TaskBoardStore(directory);
  const { task } = await store.createTask(scope, { title: "Prepare report" });
  const file = path.join(store.boardsDir, (await readdir(store.boardsDir))[0]);
  return { store, task, file };
}

test("exact task IDs, owner handles, full-width keywords, notes, details and artifact labels compose", () => {
  const room = { members: [{ memberId: "first", displayName: "小林", handle: "lin" }] };
  const tasks = [
    { shortId: 1, title: "验收", detail: "文档", progressNote: "修订", assigneeMemberId: "first", artifacts: [{ path: "docs/notes.md", label: "周报" }] },
    { shortId: 11, title: "验收 #1 @lin", assignee: "小叶" },
  ];
  assert.deepEqual(searchTasks(tasks, "＃１ @LIN 周报 验收 文档 修订 NOTES.md", room), [tasks[0]]);
  assert.deepEqual(searchTasks(tasks, "@小林", room), [tasks[0]]);
  assert.deepEqual(searchTasks(tasks, "#1", room), [tasks[0]]);
  assert.deepEqual(searchTasks(tasks, "小叶 周报", room), []);
  assert.deepEqual(searchTasks(tasks, "   ", room), tasks);
  assert.throws(() => searchTasks(tasks, "a".repeat(201), room), /query/);
});

test("parallel edits to the same revision only commit once, unrelated edits stay independent", async (context) => {
  const { store, task } = await setup(context);
  const other = await store.createTask(scope, { title: "Another" });
  const results = await Promise.allSettled(["first", "second"].map((progressNote) =>
    store.updateTask(scope, task.id, { progressNote, expectedRevision: task.revision }),
  ));
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.match(results.find((result) => result.status === "rejected").reason.message, /TASK_CONFLICT/);
  const saved = await store.getTask(scope, task.id);
  assert.equal(saved.boardVersion, other.board.boardVersion + 1);
  assert.equal(saved.task.revision, task.revision + 1);
  await assert.rejects(store.deleteTask(scope, task.id, task.revision), /TASK_CONFLICT/);
  const unchanged = await store.updateTask(scope, task.id, { title: task.title, expectedRevision: saved.task.revision });
  assert.equal(unchanged.changed, false);
  assert.equal(unchanged.task.revision, saved.task.revision);
  const claimed = await store.claimTask(scope, { selector: task.id, claimerName: "Tester" });
  assert.equal(claimed.task.revision, saved.task.revision + 1);
  await assert.rejects(store.updateTask(scope, task.id, { status: "todo", expectedRevision: saved.task.revision }), /TASK_CONFLICT/);
});

test("legacy tasks start at revision zero and upgrade only on write", async (context) => {
  const { store, file, task } = await setup(context);
  const legacy = JSON.parse(await readFile(file, "utf8"));
  delete legacy.tasks[0].revision;
  await writeFile(file, JSON.stringify(legacy));
  assert.equal((await store.getTask(scope, task.id)).task.revision, 0);
  assert.equal((await store.listAllBoards())[0].tasks[0].revision, 0);
  assert.equal(await readFile(file, "utf8"), JSON.stringify(legacy));
  const updated = await store.updateTask(scope, task.id, { expectedRevision: 0, status: "done" });
  assert.equal(updated.task.revision, 1);
  await assert.rejects(store.updateTask(scope, task.id, { expectedRevision: 0, status: "todo" }), /TASK_CONFLICT/);
  assert.equal((await store.getTask(scope, task.id)).task.status, "done");
});

test("cleanup honors an empty selection, ignores open tasks and rejects stale snapshots", async (context) => {
  const { store, task } = await setup(context);
  const closed = await store.createTask(scope, { title: "Finished", status: "done" });
  const cancelled = await store.createTask(scope, { title: "Skip", status: "cancelled" });
  assert.equal((await store.clearCompleted(scope, { taskIds: [] })).removedCount, 0);
  await assert.rejects(store.clearCompleted(scope, { taskIds: null }), /array/);
  await assert.rejects(store.clearCompleted(scope, { taskIds: [closed.task.id], expectedBoardVersion: closed.board.boardVersion }), /BOARD_CONFLICT/);
  const result = await store.clearCompleted(scope, {
    taskIds: [task.id, cancelled.task.id, cancelled.task.id], expectedBoardVersion: cancelled.board.boardVersion,
  });
  assert.equal(result.removedCount, 1);
  assert.deepEqual(result.board.tasks.map((item) => item.id), [task.id, closed.task.id]);
  assert.equal(result.board.nextShortId, cancelled.board.nextShortId);
});

test("invalid board files are never replaced with a new board", async (context) => {
  const { store, file } = await setup(context);
  for (const contents of ['{"tasks":', '{}', '{"tasks":[null]}']) {
    await writeFile(file, contents);
    await assert.rejects(store.createTask(scope, { title: "Write" }), /BOARD_DATA_INVALID/);
    assert.equal((await store.getRoomSummary(scope)).boardError, "BOARD_DATA_INVALID");
    assert.equal((await store.getRoomSummary("healthy")).boardVersion, 0);
    assert.deepEqual(await store.listAllBoards(), []);
    assert.equal(await readFile(file, "utf8"), contents);
  }
});
