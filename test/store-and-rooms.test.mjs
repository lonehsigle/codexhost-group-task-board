import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  findGroupRoomByThreadId,
  listGroupRooms,
  resolveHostDataDir,
  resolveMemberRef,
} from "../backend/rooms.mjs";
import {
  formatBoardMarkdownBrief,
  inferArtifactKind,
  summarizeBoardCounts,
  TaskBoardStore,
  toJsonSafe,
} from "../backend/store.mjs";

const ROOM_ID = "11111111-1111-4111-8111-111111111111";

test("rooms.mjs discovers local groups read-only and maps member threadId -> room", async () => {
  const hostDataDir = await mkdtemp(path.join(os.tmpdir(), "gtb-host-"));
  const extDataDir = path.join(hostDataDir, "host-extension-data", "group-task-board");
  try {
    assert.equal(resolveHostDataDir(extDataDir), hostDataDir);
    await mkdir(path.join(hostDataDir, "mapping-store", "groups"), { recursive: true });
    await writeFile(
      path.join(hostDataDir, "mapping-store", "groups", `${ROOM_ID}.json`),
      JSON.stringify({
        roomId: ROOM_ID,
        title: "Core Release War Room",
        defaultCwd: "/repo/codex-host",
        pinned: true,
        updatedAt: "2026-12-06T00:10:00.000Z",
        members: [
          {
            memberId: "m-alice",
            handle: "alice",
            displayName: "Alice (Codex)",
            threadId: "thread-alice-1",
            harnessId: "codex",
            status: "active",
          },
          {
            memberId: "m-bob",
            handle: "bob",
            displayName: "Bob (Claude)",
            threadId: "thread-bob-1",
            harnessId: "claude-code",
            status: "active",
          },
        ],
      }),
    );

    const rooms = await listGroupRooms(hostDataDir);
    assert.equal(rooms.length, 1);
    assert.equal(rooms[0].title, "Core Release War Room");
    assert.equal(rooms[0].members.length, 2);

    const match = await findGroupRoomByThreadId(hostDataDir, "thread-bob-1");
    assert.ok(match);
    assert.equal(match.room.roomId, ROOM_ID);
    assert.equal(match.member.handle, "bob");

    assert.equal(resolveMemberRef(rooms[0], "@ALICE")?.memberId, "m-alice");
    assert.equal(resolveMemberRef(rooms[0], "Bob (Claude)")?.memberId, "m-bob");
    assert.equal(resolveMemberRef(rooms[0], "unknown"), null);
  } finally {
    await rm(hostDataDir, { recursive: true, force: true });
  }
});

test("TaskBoardStore handles CRUD, atomic artifact updates, concurrent writes, and JSON safety", async () => {
  const extDataDir = await mkdtemp(path.join(os.tmpdir(), "gtb-store-"));
  try {
    const store = new TaskBoardStore(extDataDir);

    assert.equal(inferArtifactKind("docs/demo.PNG?raw=1#top"), "image");
    assert.equal(inferArtifactKind("recordings/walkthrough.mp4"), "video");
    assert.equal(inferArtifactKind("voice/note.wav"), "audio");
    assert.equal(inferArtifactKind("src/index.ts"), "file");

    // Concurrent creates should produce distinct monotonic shortIds without lost writes.
    const [c1, c2, c3] = await Promise.all([
      store.createTask(ROOM_ID, {
        title: "Verify migration rollback",
        assignee: "@alice",
        actor: "@bob",
        status: "in_progress",
        progressNote: "Testing SQL rollback script",
        detail: "## Steps\n- Run up\n- Run down",
        artifacts: ["Schema diff|sql/002.sql", "screenshots/diff.png"],
        sourceMessageSeq: 12,
      }),
      store.createTask(ROOM_ID, {
        title: "Approve release notes",
        needsHuman: true,
        actor: "@alice",
      }),
      store.createTask(ROOM_ID, {
        title: "Ship build artifacts",
        status: "todo",
      }),
    ]);

    const shortIds = [c1.task.shortId, c2.task.shortId, c3.task.shortId].sort((a, b) => a - b);
    assert.deepEqual(shortIds, [1, 2, 3]);
    assert.equal(c1.task.assignedBy, "@bob");
    assert.equal(c1.task.artifacts.length, 2);
    assert.equal(c1.task.artifacts[0].label, "Schema diff");
    assert.equal(c1.task.artifacts[1].kind, "image");

    // Atomic artifact add/remove preserves existing entries and deduplicates.
    const u1 = await store.updateTask(ROOM_ID, `#${c1.task.shortId}`, {
      addArtifacts: ["Demo|videos/demo.mp4", "screenshots/diff.png"],
      removeArtifactPaths: ["sql/002.sql"],
      needsHuman: true,
    });
    assert.equal(u1.changed, true);
    assert.deepEqual(
      u1.task.artifacts.map((a) => a.path),
      ["screenshots/diff.png", "videos/demo.mp4"],
    );
    assert.equal(u1.task.needsHuman, true);

    // Completing a task clears needsHuman and sets completedAt.
    const u2 = await store.updateTask(ROOM_ID, c1.task.id, { status: "done" });
    assert.equal(u2.task.status, "done");
    assert.equal(u2.task.needsHuman, false);
    assert.ok(u2.task.completedAt);

    const board = await store.getBoard(ROOM_ID);
    const counts = summarizeBoardCounts(board.tasks);
    assert.equal(counts.total, 3);
    assert.equal(counts.done, 1);
    assert.equal(counts.needsHuman, 1);

    const brief = formatBoardMarkdownBrief(board, { roomId: ROOM_ID, title: "Core" });
    assert.match(brief, /Core/);
    assert.match(brief, /NEEDS_HUMAN/);
    assert.match(brief, /Recent Completed/);

    // Delete by shortId
    const del = await store.deleteTask(ROOM_ID, `#${c3.task.shortId}`);
    assert.equal(del.deleted.id, c3.task.id);
    assert.equal((await store.getBoard(ROOM_ID)).tasks.length, 2);

    // toJsonSafe guarantees no undefined or NaN survive for Host IPC serialization.
    const cleaned = toJsonSafe({ a: 1, b: undefined, c: Number.NaN, nested: { x: "ok", y: undefined } });
    assert.deepEqual(cleaned, { a: 1, nested: { x: "ok" } });
  } finally {
    await rm(extDataDir, { recursive: true, force: true });
  }
});
