import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { mergeProtocolIntoMemory } from "../backend/host-bridge.mjs";
import {
  findGroupRoomBySessionRef,
  findGroupRoomByThreadId,
  formatMemberLabel,
  formatMemberMentionLink,
  listGroupRooms,
  readGroupMemoryInfo,
  readGroupMessages,
  resolveGroupRoomRef,
  resolveHostDataDir,
  resolveMemberRef,
  stripGroupMentionLinks,
} from "../backend/rooms.mjs";
import {
  computeTaskDependencyState,
  findClaimableTasksForMember,
  formatBoardMarkdownBrief,
  inferArtifactKind,
  summarizeBoardCounts,
  TaskBoardStore,
  toJsonSafe,
} from "../backend/store.mjs";

const ROOM_ID = "11111111-1111-4111-8111-111111111111";
const ROOM_ID_2 = "33333333-3333-4333-8333-333333333333";
const ALICE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const BOB_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CAROL_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

test("rooms.mjs parses v0.37+ Group Chat metadata, Leader Mode, messages JSONL, shared memory, and smart resolution", async () => {
  const hostDataDir = await mkdtemp(path.join(os.tmpdir(), "gtb-host-"));
  const extDataDir = path.join(hostDataDir, "host-extension-data", "group-task-board");
  const groupsDir = path.join(hostDataDir, "mapping-store", "groups");
  try {
    assert.equal(resolveHostDataDir(extDataDir), hostDataDir);
    await mkdir(groupsDir, { recursive: true });
    await writeFile(
      path.join(groupsDir, `${ROOM_ID}.json`),
      JSON.stringify({
        roomId: ROOM_ID,
        title: "Core Release War Room",
        defaultCwd: "/repo/codex-host",
        pinned: true,
        leaderMemberId: ALICE_ID,
        unmentionedPolicy: "none",
        unmentionedMemberId: ALICE_ID,
        allowAgentMentions: true,
        maxAgentHops: 20,
        relayHopLimit: 50,
        relayPaused: true,
        lastSeq: 14,
        rosterVersion: 3,
        memoryVersion: 2,
        memoryMaxBytes: 8192,
        updatedAt: "2026-12-07T01:10:00.000Z",
        members: [
          {
            memberId: ALICE_ID,
            handle: "alice_lead",
            displayName: "Alice Lead",
            threadId: "thread-alice-1",
            harnessId: "codex",
            status: "active",
            note: "Owns release coordination",
            roleSlug: "architect",
            roleSnapshot: {
              slug: "architect",
              name: "System Architect",
              avatar: "builtin:architect-otter",
              accentColor: "amber",
            },
            joinedAtSeq: 0,
            lastDeliveredSeq: 12,
          },
          {
            memberId: BOB_ID,
            handle: "bob_rev",
            displayName: "Bob Reviewer",
            threadId: "thread-bob-1",
            harnessId: "claude-code",
            status: "muted",
            joinedAtSeq: 0,
            lastDeliveredSeq: 14,
          },
        ],
      }),
    );

    // Second room to test disambiguation
    await writeFile(
      path.join(groupsDir, `${ROOM_ID_2}.json`),
      JSON.stringify({
        roomId: ROOM_ID_2,
        title: "Docs Squad",
        defaultCwd: "/repo/docs",
        updatedAt: "2026-12-06T01:00:00.000Z",
        members: [
          {
            memberId: CAROL_ID,
            handle: "carol",
            displayName: "Carol Writer",
            threadId: "thread-carol-1",
            harnessId: "codex",
            status: "active",
          },
        ],
      }),
    );

    // Messages JSONL with structured mention links + trailing corrupt line
    await writeFile(
      path.join(groupsDir, `${ROOM_ID}.messages.jsonl`),
      [
        JSON.stringify({
          roomId: ROOM_ID,
          seq: 12,
          messageId: "msg-12",
          senderType: "user",
          senderName: "Human",
          content: `[@Alice Lead](group-member://${ALICE_ID}) please verify rollback script`,
          attachments: [
            { kind: "file", attachmentId: "att-1", name: "rollback.sql", path: "sql/002.sql", bytes: 420 },
          ],
          mentionedMemberIds: [ALICE_ID],
          hopCount: 0,
          createdAt: "2026-12-07T01:00:00.000Z",
        }),
        "{broken-json-line",
      ].join("\n") + "\n",
    );

    // Shared memory file
    await writeFile(
      path.join(groupsDir, `${ROOM_ID}.memory.md`),
      "## Decisions\n- Ship v0.37.2 tonight\n",
    );

    const rooms = await listGroupRooms(hostDataDir);
    assert.equal(rooms.length, 2);
    const core = rooms[0];
    assert.equal(core.title, "Core Release War Room");
    assert.equal(core.mode, "leader");
    assert.equal(core.leaderMemberId, ALICE_ID);
    assert.equal(core.leaderDisplayName, "Alice Lead");
    assert.equal(core.maxAgentHops, 50);
    assert.equal(core.relayPaused, true);
    assert.equal(core.memoryMaxBytes, 8192);
    assert.equal(core.members[0].roleName, "System Architect");
    assert.equal(core.members[0].accentColor, "amber");
    assert.equal(core.members[0].isLeader, true);
    assert.equal(core.members[0].unreadCount, 2);

    // Thread lookup with codex://threads/ prefix & direct room/group session refs
    const match = await findGroupRoomByThreadId(hostDataDir, "codex://threads/thread-bob-1");
    assert.ok(match);
    assert.equal(match.room.roomId, ROOM_ID);
    assert.equal(match.member.displayName, "Bob Reviewer");

    const byDirectRoom = await findGroupRoomBySessionRef(hostDataDir, ROOM_ID);
    assert.equal(byDirectRoom?.room.roomId, ROOM_ID);
    assert.equal(byDirectRoom?.matchedBy, "roomId");
    const byPrefixedGroup = await findGroupRoomBySessionRef(hostDataDir, `group:${ROOM_ID}`);
    assert.equal(byPrefixedGroup?.room.roomId, ROOM_ID);
    const byGroupUri = await findGroupRoomBySessionRef(hostDataDir, `codex://groups/${ROOM_ID}`);
    assert.equal(byGroupUri?.room.roomId, ROOM_ID);
    const bySessionThread = await findGroupRoomBySessionRef(hostDataDir, "thread-alice-1");
    assert.equal(bySessionThread?.room.roomId, ROOM_ID);
    assert.equal(bySessionThread?.member?.memberId, ALICE_ID);

    // relayHopLimit=0 is the Host's "unlimited"; maxAgentHops is only a legacy placeholder then
    await writeFile(
      path.join(groupsDir, `${ROOM_ID_2}.json`),
      JSON.stringify({
        roomId: ROOM_ID_2,
        title: "Docs Squad",
        defaultCwd: "/repo/docs",
        maxAgentHops: 20,
        relayHopLimit: 0,
        updatedAt: "2026-12-06T01:00:00.000Z",
        members: [
          {
            memberId: CAROL_ID,
            handle: "",
            displayName: "Carol Writer",
            threadId: "thread-carol-1",
            harnessId: "codex",
            status: "active",
          },
        ],
      }),
    );
    const reloadedRooms = await listGroupRooms(hostDataDir);
    const docsRoom = reloadedRooms.find((r) => r.roomId === ROOM_ID_2);
    assert.equal(docsRoom?.maxAgentHops, 0);
    assert.equal(docsRoom?.members[0]?.displayName, "Carol Writer");

    // Smart room resolution via slim <codexhost_group room="..." you="...">
    const byTitle = await resolveGroupRoomRef(hostDataDir, {
      roomTitle: "Core Release War Room",
      you: "Alice Lead",
    });
    assert.equal(byTitle.scopeId, ROOM_ID);
    assert.equal(byTitle.callerMember?.memberId, ALICE_ID);

    // Passing room title into roomId resolves to canonical UUID instead of creating a ghost board!
    const titleAsRoomId = await resolveGroupRoomRef(hostDataDir, {
      roomId: "Docs Squad",
    });
    assert.equal(titleAsRoomId.scopeId, ROOM_ID_2);
    assert.equal(titleAsRoomId.matchedBy, "roomIdAsTitle");

    // Resolve by cwd subdirectory
    const byCwd = await resolveGroupRoomRef(hostDataDir, { cwd: "/repo/codex-host/packages/web" });
    assert.equal(byCwd.scopeId, ROOM_ID);

    // Member ref & mention helpers
    assert.equal(resolveMemberRef(core, "Alice Lead")?.memberId, ALICE_ID);
    assert.equal(resolveMemberRef(core, "leader")?.memberId, ALICE_ID);
    assert.equal(resolveMemberRef(core, "@领队")?.memberId, ALICE_ID);
    assert.equal(resolveMemberRef(core, "@bob_rev")?.memberId, BOB_ID);
    assert.equal(resolveMemberRef(core, `[@Alice Lead](group-member://${ALICE_ID})`)?.memberId, ALICE_ID);
    assert.equal(formatMemberLabel(core.members[0]), "Alice Lead");
    assert.equal(formatMemberMentionLink(core.members[0]), `[@Alice Lead](group-member://${ALICE_ID})`);
    assert.equal(
      stripGroupMentionLinks(`Hello [@Alice Lead](group-member://${ALICE_ID})!`),
      "Hello @Alice Lead!",
    );

    // Messages JSONL read (tolerates corrupt line, strips internal links, preserves mentionedMemberIds)
    const msgRes = await readGroupMessages(hostDataDir, ROOM_ID, { seqs: [12] });
    assert.equal(msgRes.messages.length, 1);
    assert.equal(msgRes.messages[0].excerpt, "@Alice Lead please verify rollback script");
    assert.deepEqual(msgRes.messages[0].mentionedMemberIds, [ALICE_ID]);
    assert.equal(msgRes.messages[0].attachments[0].path, "sql/002.sql");

    // Memory read & idempotent protocol merge
    const memInfo = await readGroupMemoryInfo(hostDataDir, ROOM_ID, core);
    assert.equal(memInfo.exists, true);
    assert.equal(memInfo.hasBoardProtocol, false);
    const merged1 = mergeProtocolIntoMemory(memInfo.content, "## Board Rule v1");
    assert.match(merged1, /Ship v0\.37\.2 tonight/);
    assert.match(merged1, /## Board Rule v1/);
    const merged2 = mergeProtocolIntoMemory(merged1, "## Board Rule v2");
    assert.match(merged2, /Ship v0\.37\.2 tonight/);
    assert.match(merged2, /## Board Rule v2/);
    assert.doesNotMatch(merged2, /## Board Rule v1/);
  } finally {
    await rm(hostDataDir, { recursive: true, force: true });
  }
});

test("TaskBoardStore handles priority, blockedBy dependencies, unblocking, clearCompleted, and @-free briefs", async () => {
  const extDataDir = await mkdtemp(path.join(os.tmpdir(), "gtb-store-"));
  try {
    const store = new TaskBoardStore(extDataDir);

    assert.equal(inferArtifactKind("docs/demo.PNG?raw=1#top"), "image");
    assert.equal(inferArtifactKind("recordings/walkthrough.mp4"), "video");
    assert.equal(inferArtifactKind("voice/note.wav"), "audio");
    assert.equal(inferArtifactKind("src/index.ts"), "file");

    const [c1, c2] = await Promise.all([
      store.createTask(ROOM_ID, {
        title: "Verify migration rollback",
        assignee: "@Alice Lead",
        assigneeMemberId: ALICE_ID,
        actor: "@Bob Reviewer",
        status: "in_progress",
        priority: "high",
        progressNote: "Testing SQL rollback script",
        detail: "## Steps\n- Run up\n- Run down",
        artifacts: ["Schema diff|sql/002.sql", "screenshots/diff.png"],
        sourceMessageSeq: 12,
      }),
      store.createTask(ROOM_ID, {
        title: "Approve release notes",
        needsHuman: true,
        actor: "Alice Lead",
      }),
    ]);

    const c3 = await store.createTask(ROOM_ID, {
      title: "Ship build artifacts",
      status: "todo",
      assignee: "Bob Reviewer",
      assigneeMemberId: BOB_ID,
      blockedBy: [`#${c1.task.shortId}`],
    });

    assert.equal(c1.task.assignedBy, "Bob Reviewer");
    assert.equal(c1.task.assignee, "Alice Lead");
    assert.equal(c1.task.priority, "high");
    assert.deepEqual(c3.task.blockedBy, [c1.task.shortId]);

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

    // Completing task #1 clears needsHuman and reports downstream task #3 as newly unblocked!
    const u2 = await store.updateTask(ROOM_ID, c1.task.id, { status: "done", actor: "Alice Lead" });
    assert.equal(u2.task.status, "done");
    assert.equal(u2.task.needsHuman, false);
    assert.ok(u2.task.completedAt);
    assert.equal(u2.newlyUnblocked.length, 1);
    assert.equal(u2.newlyUnblocked[0].shortId, c3.task.shortId);

    const board = await store.getBoard(ROOM_ID);
    const counts = summarizeBoardCounts(board.tasks);
    assert.equal(counts.total, 3);
    assert.equal(counts.done, 1);
    assert.equal(counts.needsHuman, 1);

    // Brief must be completely @-free so pasting into group chat never triggers accidental mentions!
    const brief = formatBoardMarkdownBrief(board, {
      roomId: ROOM_ID,
      title: "Core",
      leaderMemberId: ALICE_ID,
      relayPaused: true,
      members: [
        { memberId: ALICE_ID, handle: "alice", displayName: "Alice Lead", status: "active", isLeader: true },
        { memberId: BOB_ID, handle: "bob", displayName: "Bob Reviewer", status: "muted", isLeader: false },
      ],
    });
    assert.match(brief, /Leader: Alice Lead/);
    assert.match(brief, /RELAY PAUSED/);
    assert.match(brief, /NEEDS_HUMAN/);
    assert.match(brief, /deps ready/);
    assert.doesNotMatch(brief, /@Alice|@Bob|@alice|@bob/);

    // clearCompleted removes done/cancelled tasks while keeping nextShortId monotonic
    const prevNext = board.nextShortId;
    const cleared = await store.clearCompleted(ROOM_ID);
    assert.equal(cleared.removedCount, 1);
    assert.equal(cleared.board.tasks.length, 2);
    assert.equal(cleared.board.nextShortId, prevNext);

    const c4 = await store.createTask(ROOM_ID, { title: "Post-release check" });
    assert.equal(c4.task.shortId, prevNext);

    // Delete by shortId
    const del = await store.deleteTask(ROOM_ID, `#${c3.task.shortId}`);
    assert.equal(del.deleted.id, c3.task.id);

    // toJsonSafe guarantees no undefined or NaN survive for Host IPC serialization.
    const cleaned = toJsonSafe({ a: 1, b: undefined, c: Number.NaN, nested: { x: "ok", y: undefined } });
    assert.deepEqual(cleaned, { a: 1, nested: { x: "ok" } });

    // Mixed numeric #shortId + free-text prerequisites
    const mixed = await store.createTask(ROOM_ID, {
      title: "Rollout production traffic",
      status: "todo",
      blockedBy: [
        `#${c2.task.shortId}`,
        "等待 API 网关限流配置审批",
        "  等待 API 网关限流配置审批  ",
        `#${c4.task.shortId}`,
        "等待灰度放量窗口",
      ],
    });
    assert.deepEqual(mixed.task.blockedBy, [
      c2.task.shortId,
      "等待 API 网关限流配置审批",
      c4.task.shortId,
      "等待灰度放量窗口",
    ]);

    const boardMixed = await store.getBoard(ROOM_ID);
    const byShort = new Map(boardMixed.tasks.map((t) => [t.shortId, t]));
    const depState = computeTaskDependencyState(mixed.task, byShort);
    assert.equal(depState.hasDeps, true);
    assert.deepEqual(depState.pendingDeps, [c2.task.shortId, c4.task.shortId]);
    assert.deepEqual(depState.textDeps, ["等待 API 网关限流配置审批", "等待灰度放量窗口"]);
    assert.equal(depState.ready, false);

    // Completing numeric prerequisites while text prerequisites remain must NOT mark task as ready/unblocked.
    await store.updateTask(ROOM_ID, c2.task.id, { status: "done" });
    const doneC4 = await store.updateTask(ROOM_ID, c4.task.id, { status: "done" });
    assert.equal(
      doneC4.newlyUnblocked.some((u) => u.id === mixed.task.id),
      false,
    );

    const mixedBrief = formatBoardMarkdownBrief(doneC4.board, null);
    assert.match(mixedBrief, /等待 API 网关限流配置审批/);
    assert.match(mixedBrief, /等待灰度放量窗口/);

    // Regression: terminal status always clears needsHuman even when patch also passes needsHuman: true
    const nhTask = await store.createTask(ROOM_ID, {
      title: "Needs decision before finish",
      status: "in_progress",
      needsHuman: true,
    });
    assert.equal(nhTask.task.needsHuman, true);
    const closedWithFlag = await store.updateTask(ROOM_ID, nhTask.task.id, {
      status: "done",
      needsHuman: true,
      actor: "human",
    });
    assert.equal(closedWithFlag.task.status, "done");
    assert.equal(closedWithFlag.task.needsHuman, false);
    const keepClosed = await store.updateTask(ROOM_ID, nhTask.task.id, {
      needsHuman: true,
      actor: "human",
    });
    assert.equal(keepClosed.task.needsHuman, false);
    const reopened = await store.updateTask(ROOM_ID, nhTask.task.id, {
      status: "in_progress",
      needsHuman: true,
      actor: "human",
    });
    assert.equal(reopened.task.status, "in_progress");
    assert.equal(reopened.task.needsHuman, true);
    const createdDoneWithFlag = await store.createTask(ROOM_ID, {
      title: "Already finished",
      status: "cancelled",
      needsHuman: true,
    });
    assert.equal(createdDoneWithFlag.task.needsHuman, false);

    // Regression: formatBoardMarkdownBrief uses options.allTasks so filtered subsets do not falsely report [deps ready]
    const upstream = await store.createTask(ROOM_ID, {
      title: "Upstream open task",
      status: "in_progress",
    });
    const downstream = await store.createTask(ROOM_ID, {
      title: "Downstream waiting task",
      status: "todo",
      blockedBy: [`#${upstream.task.shortId}`],
    });
    const fullBoard = await store.getBoard(ROOM_ID);
    const todoOnlyBoard = {
      ...fullBoard,
      tasks: fullBoard.tasks.filter((t) => t.id === downstream.task.id),
    };
    const filteredBrief = formatBoardMarkdownBrief(todoOnlyBoard, null, {
      allTasks: fullBoard.tasks,
    });
    assert.match(filteredBrief, new RegExp(`\\[waits #${upstream.task.shortId}\\]`));
    assert.doesNotMatch(filteredBrief, /\[deps ready\]/);

    // Atomic claimTask + queue state transitions & race protection
    const qTask = await store.createTask(ROOM_ID, {
      title: "Queued high-priority audit",
      status: "todo",
      priority: "high",
      assignee: "Bob Reviewer",
      assigneeMemberId: BOB_ID,
      dispatchState: "queued",
      queueReason: "member_busy",
      actor: "Alice Lead",
    });
    const poolTask = await store.createTask(ROOM_ID, {
      title: "Unassigned shared pool task",
      status: "todo",
      actor: "Alice Lead",
    });
    const depBlockedForBob = await store.createTask(ROOM_ID, {
      title: "Blocked task for Bob",
      status: "todo",
      assignee: "Bob Reviewer",
      assigneeMemberId: BOB_ID,
      blockedBy: [`#${qTask.task.shortId}`],
      actor: "Alice Lead",
    });

    const claimables = findClaimableTasksForMember(
      (await store.getBoard(ROOM_ID)).tasks,
      { memberId: BOB_ID, displayName: "Bob Reviewer", handle: "bob_rev" },
      null,
    );
    assert.equal(claimables.assignedReady[0]?.id, qTask.task.id);
    assert.equal(claimables.assignedWaitingDeps[0]?.id, depBlockedForBob.task.id);
    assert.ok(claimables.unassignedReady.some((t) => t.id === poolTask.task.id));

    // Reject claiming a dependency-blocked task without force
    await assert.rejects(
      () =>
        store.claimTask(ROOM_ID, {
          selector: depBlockedForBob.task.id,
          claimerName: "Bob Reviewer",
          claimerMemberId: BOB_ID,
        }),
      /waiting on prerequisites/,
    );

    // Reject claiming another member's task without force
    await assert.rejects(
      () =>
        store.claimTask(ROOM_ID, {
          selector: qTask.task.id,
          claimerName: "Alice Lead",
          claimerMemberId: ALICE_ID,
        }),
      /assigned to Bob Reviewer/,
    );

    // Auto-claim picks Bob's queued high-priority task and clears queue state
    const autoClaimed = await store.claimTask(ROOM_ID, {
      claimerName: "Bob Reviewer",
      claimerMemberId: BOB_ID,
    });
    assert.equal(autoClaimed.claimed, true);
    assert.equal(autoClaimed.task.id, qTask.task.id);
    assert.equal(autoClaimed.task.status, "in_progress");
    assert.equal(autoClaimed.task.dispatchState, "claimed");
    assert.equal(autoClaimed.task.queueReason, null);
    assert.ok(autoClaimed.task.claimedAt);

    // Claim unassigned pool task when allowUnassigned=true
    const claimedPool = await store.claimTask(ROOM_ID, {
      claimerName: "Alice Lead",
      claimerMemberId: ALICE_ID,
      allowUnassigned: true,
    });
    assert.equal(claimedPool.claimed, true);
    assert.equal(claimedPool.task.id, poolTask.task.id);
    assert.equal(claimedPool.task.assigneeMemberId, ALICE_ID);
  } finally {
    await rm(extDataDir, { recursive: true, force: true });
  }
});
