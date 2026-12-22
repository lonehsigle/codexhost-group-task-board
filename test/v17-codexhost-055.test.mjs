import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { evaluateDispatchReadiness, listIdleCandidates } from "../backend/dispatcher.mjs";
import { buildSafeHostRoute, HostGroupBridge } from "../backend/host-bridge.mjs";
import { activate } from "../backend/index.mjs";
import {
  getGroupRoom,
  readGroupMessages,
  resolveGroupRoomRef,
} from "../backend/rooms.mjs";

const ROOM_ID = "44444444-4444-4444-8444-444444444444";
const MEMBER_LEAD = "55555555-5555-4555-8555-555555555551";
const MEMBER_WORKTREE = "55555555-5555-4555-8555-555555555552";
const MEMBER_PENDING = "55555555-5555-4555-8555-555555555553";

async function createHostFixture() {
  const hostDataDir = await mkdtemp(path.join(os.tmpdir(), "gtb-v17-host-"));
  const groupsDir = path.join(hostDataDir, "mapping-store", "groups");
  const extensionDataDir = path.join(hostDataDir, "host-extension-data", "group-task-board");
  const defaultCwd = path.join(hostDataDir, "main-repo");
  const worktreeCwd = path.join(hostDataDir, "wt-feature-v55");
  await mkdir(groupsDir, { recursive: true });
  await mkdir(extensionDataDir, { recursive: true });
  await mkdir(defaultCwd, { recursive: true });
  await mkdir(worktreeCwd, { recursive: true });
  return { hostDataDir, groupsDir, extensionDataDir, defaultCwd, worktreeCwd };
}

test("CodexHost v0.50–v0.55 group metadata (interactionAnswer, avatar, pendingWakes, steeredSeqs) and per-member worktree cwd", async () => {
  const { hostDataDir, groupsDir, extensionDataDir, defaultCwd, worktreeCwd } = await createHostFixture();
  try {
    await writeFile(path.join(worktreeCwd, "patch-notes.md"), "# Worktree Deliverable\nReady for v0.55\n");

    const roomJson = {
      roomId: ROOM_ID,
      title: "v0.55 Multi-Worktree Room",
      avatar: "builtin:otter-core-dev",
      defaultCwd,
      leaderMemberId: MEMBER_LEAD,
      unmentionedPolicy: "none",
      allowAgentMentions: true,
      maxAgentHops: 10,
      lastSeq: 3,
      rosterVersion: 2,
      memoryVersion: 1,
      humanEpoch: 1,
      relayPaused: false,
      pinned: true,
      pendingWakes: [{ memberId: MEMBER_PENDING, triggerSeq: 3, hop: 1 }],
      createdAt: "2026-12-22T01:00:00.000Z",
      updatedAt: "2026-12-22T02:00:00.000Z",
      members: [
        {
          memberId: MEMBER_LEAD,
          threadId: "thr-v55-lead",
          handle: "lead",
          displayName: "Lead",
          harnessId: "codex",
          status: "active",
          cwd: defaultCwd,
          threadCreatedByRoom: true,
          steeredSeqs: [2],
          joinedAtSeq: 0,
          lastDeliveredSeq: 3,
          lastRosterVersion: 2,
          createdAt: "2026-12-22T01:00:00.000Z",
        },
        {
          memberId: MEMBER_WORKTREE,
          threadId: "thr-v55-wt",
          handle: "builder",
          displayName: "Builder",
          harnessId: "claude",
          status: "active",
          cwd: worktreeCwd,
          cwdPinned: true,
          joinedAtSeq: 0,
          lastDeliveredSeq: 3,
          lastRosterVersion: 2,
          createdAt: "2026-12-22T01:00:00.000Z",
        },
        {
          memberId: MEMBER_PENDING,
          threadId: "thr-v55-pend",
          handle: "qa",
          displayName: "QA",
          harnessId: "codex",
          status: "active",
          joinedAtSeq: 0,
          lastDeliveredSeq: 2,
          lastRosterVersion: 2,
          createdAt: "2026-12-22T01:00:00.000Z",
        },
      ],
    };
    await writeFile(path.join(groupsDir, `${ROOM_ID}.json`), JSON.stringify(roomJson, null, 2));

    const messages = [
      {
        roomId: ROOM_ID,
        seq: 1,
        messageId: "m-1",
        senderType: "user",
        senderName: "Human",
        content: "",
        interactionAnswer: {
          memberId: MEMBER_LEAD,
          memberName: "Lead",
          items: [
            { prompt: "Target branch?", answers: ["main"] },
            { prompt: "Skip deploy?", answers: [], skipped: true },
          ],
        },
        mentionedMemberIds: [],
        hopCount: 0,
        createdAt: "2026-12-22T01:05:00.000Z",
      },
      {
        roomId: ROOM_ID,
        seq: 2,
        messageId: "m-2",
        senderType: "user",
        senderName: "Human",
        content: "Ping everyone",
        mentionAll: true,
        triggerSeq: 1,
        mentionedMemberIds: [MEMBER_LEAD],
        hopCount: 0,
        createdAt: "2026-12-22T01:06:00.000Z",
      },
    ];
    await writeFile(
      path.join(groupsDir, `${ROOM_ID}.messages.jsonl`),
      `${messages.map((m) => JSON.stringify(m)).join("\n")}\n`,
    );

    // 1. Room & member fields parsed properly
    const room = await getGroupRoom(hostDataDir, ROOM_ID);
    assert.equal(room.avatar, "builtin:otter-core-dev");
    assert.equal(room.pendingWakes.length, 1);
    assert.equal(room.pendingWakes[0].memberId, MEMBER_PENDING);
    assert.equal(room.pendingWakes[0].triggerSeq, 3);
    assert.deepEqual(room.members[0].steeredSeqs, [2]);
    assert.equal(room.members[0].threadCreatedByRoom, true);

    // 2. Per-member worktree cwd matches room
    const resolvedByWorktree = await resolveGroupRoomRef(hostDataDir, {
      cwd: path.join(worktreeCwd, "subdir"),
    });
    assert.equal(resolvedByWorktree.scopeId, ROOM_ID);
    assert.equal(resolvedByWorktree.matchedBy, "cwd");

    // 3. Interaction answer receipt produces readable non-empty excerpt
    const msgRes = await readGroupMessages(hostDataDir, ROOM_ID, { limit: 10 });
    assert.equal(msgRes.messages.length, 2);
    assert.equal(msgRes.messages[0].interactionAnswer.memberName, "Lead");
    assert.match(msgRes.messages[0].excerpt, /\[Q&A · Lead\] Target branch\?: main \| Skip deploy\?: skipped/u);
    assert.equal(msgRes.messages[1].mentionAll, true);
    assert.equal(msgRes.messages[1].triggerSeq, 1);

    // 4. artifact.preview falls back to task assignee's worktree cwd
    const handlers = new Map();
    const dispose = await activate({
      dataDir: extensionDataDir,
      handle: (name, fn) => handlers.set(name, fn),
      readSettings: async () => ({ mcpEnabled: false }),
      writeSettings: async () => {},
    });
    try {
      const created = await handlers.get("task.create")({
        scopeId: ROOM_ID,
        title: "Verify worktree preview",
        assigneeMemberId: MEMBER_WORKTREE,
        artifacts: [{ kind: "file", label: "patch-notes.md", path: "patch-notes.md" }],
      });
      const preview = await handlers.get("artifact.preview")({
        scopeId: ROOM_ID,
        taskId: created.task.id,
        path: "patch-notes.md",
      });
      assert.equal(preview.exists, true);
      assert.equal(preview.previewType, "markdown");
      assert.match(preview.text, /Worktree Deliverable/u);
    } finally {
      await dispose();
    }
  } finally {
    await rm(hostDataDir, { recursive: true, force: true });
  }
});

test("HostGroupBridge aggregates CodexHost v0.52+ native subagents and protects auto-dispatch against active subagents and pendingWakes", async () => {
  const { hostDataDir, groupsDir, defaultCwd } = await createHostFixture();
  try {
    const roomJson = {
      roomId: ROOM_ID,
      title: "Subagent Room",
      defaultCwd,
      leaderMemberId: MEMBER_LEAD,
      lastSeq: 5,
      rosterVersion: 1,
      memoryVersion: 0,
      humanEpoch: 1,
      relayPaused: false,
      pinned: false,
      pendingWakes: [{ memberId: MEMBER_PENDING, triggerSeq: 5, hop: 0 }],
      createdAt: "2026-12-22T01:00:00.000Z",
      updatedAt: "2026-12-22T02:00:00.000Z",
      members: [
        {
          memberId: MEMBER_LEAD,
          threadId: "thr-parent-lead",
          handle: "lead",
          displayName: "Lead",
          harnessId: "codex",
          status: "active",
          joinedAtSeq: 0,
          lastDeliveredSeq: 5,
          lastRosterVersion: 1,
          createdAt: "2026-12-22T01:00:00.000Z",
        },
        {
          memberId: MEMBER_WORKTREE,
          threadId: "thr-parent-waiting",
          handle: "reviewer",
          displayName: "Reviewer",
          harnessId: "codex",
          status: "active",
          joinedAtSeq: 0,
          lastDeliveredSeq: 5,
          lastRosterVersion: 1,
          createdAt: "2026-12-22T01:00:00.000Z",
        },
        {
          memberId: MEMBER_PENDING,
          threadId: "thr-pending-wake",
          handle: "qa",
          displayName: "QA",
          harnessId: "codex",
          status: "active",
          joinedAtSeq: 0,
          lastDeliveredSeq: 4,
          lastRosterVersion: 1,
          createdAt: "2026-12-22T01:00:00.000Z",
        },
      ],
    };
    await writeFile(path.join(groupsDir, `${ROOM_ID}.json`), JSON.stringify(roomJson, null, 2));

    const ctx = {
      activity: {
        read: async () => ({
          epoch: "ep-55",
          revision: 7,
          running: 1,
          waiting: 1,
          sessions: [
            // Parent Lead is idle, but spawned native subagent Gauss is running!
            {
              threadId: "thr-parent-lead",
              title: "Lead",
              project: "repo",
              state: "idle",
              updatedAt: 1000,
            },
            {
              threadId: "thr-sub-1",
              title: "Gauss · audit",
              project: "repo",
              state: "running",
              updatedAt: 2000,
              parentThreadId: "thr-parent-lead",
              agentNickname: "Gauss",
              agentRole: "reviewer",
            },
            // Parent Reviewer has no own session entry, but child subagent is waiting on a question!
            {
              threadId: "thr-sub-2",
              title: "Euler · qa",
              project: "repo",
              state: "waiting",
              updatedAt: 2100,
              parentThreadId: "thr-parent-waiting",
              agentNickname: "Euler",
              agentRole: "tester",
            },
          ],
          notifications: [
            { threadId: "thr-sub-2", key: "q-1", kind: "question", revision: 7 },
          ],
        }),
        watchUnread: () => () => {},
      },
      notifications: {
        subscribe: () => () => {},
      },
      windows: {
        available: true,
        clickThroughSupported: true,
        open: async () => {},
        close: async () => {},
        showHost: async () => {},
      },
    };

    const bridge = new HostGroupBridge({ hostDataDir, ctx });
    const status = await bridge.getBridgeStatus();
    assert.equal(status.hasWatchUnreadApi, true);
    assert.equal(status.hasNotificationsApi, true);
    assert.equal(status.canOpenHostRoute, true);

    const rawRoom = await getGroupRoom(hostDataDir, ROOM_ID);
    const enriched = await bridge.enrichRoom(rawRoom);

    const lead = enriched.members.find((m) => m.memberId === MEMBER_LEAD);
    assert.equal(lead.runtimeState, "running");
    assert.equal(lead.activeSubagentCount, 1);
    assert.equal(lead.activeSubagents[0].nickname, "Gauss");
    assert.equal(lead.activeSubagents[0].role, "reviewer");

    const reviewer = enriched.members.find((m) => m.memberId === MEMBER_WORKTREE);
    assert.equal(reviewer.runtimeState, "waiting");
    assert.equal(reviewer.pendingKind, "question");
    assert.equal(reviewer.activeSubagentCount, 1);

    const qa = enriched.members.find((m) => m.memberId === MEMBER_PENDING);
    assert.equal(qa.hasPendingWake, true);
    assert.equal(enriched.liveActivity.runningCount, 1);
    assert.equal(enriched.liveActivity.waitingCount, 1);
    assert.equal(enriched.liveActivity.subagentCount, 2);

    // None of the three members should be treated as idle candidates (subagent running / waiting / pendingWake)
    assert.deepEqual(listIdleCandidates(enriched), []);

    // Dispatcher holds task assigned to QA because host already has a pendingWake queued
    const readiness = evaluateDispatchReadiness({
      task: { id: "t-1", shortId: 1, title: "Test", status: "todo", assigneeMemberId: MEMBER_PENDING, blockedBy: [] },
      board: { tasks: [] },
      room: enriched,
      bridgeAvailable: true,
    });
    assert.equal(readiness.canDispatchNow, false);
    assert.equal(readiness.queueReason, "member_busy");
  } finally {
    await rm(hostDataDir, { recursive: true, force: true });
  }
});

test("CodexHost v0.55 host.navigate RPC validates safe root-relative routes and calls ctx.windows.showHost", async () => {
  assert.equal(buildSafeHostRoute({ threadId: "thr:abc/123" }), "/?session=thr%3Aabc%2F123");
  assert.equal(buildSafeHostRoute({ roomId: ROOM_ID }), `/?room=${ROOM_ID}`);
  assert.throws(() => buildSafeHostRoute({ threadId: "bad id with space" }), /Invalid threadId/u);
  assert.throws(() => buildSafeHostRoute({ roomId: "not-a-uuid" }), /roomId/u);

  const { hostDataDir, extensionDataDir } = await createHostFixture();
  const visitedRoutes = [];
  const handlers = new Map();
  const dispose = await activate({
    dataDir: extensionDataDir,
    handle: (name, fn) => handlers.set(name, fn),
    readSettings: async () => ({ mcpEnabled: false }),
    writeSettings: async () => {},
    windows: {
      available: true,
      clickThroughSupported: false,
      showHost: async (route) => {
        visitedRoutes.push(route);
      },
    },
  });
  try {
    const r1 = await handlers.get("host.navigate")({ threadId: "thr-055" });
    assert.equal(r1.navigated, true);
    assert.equal(r1.route, "/?session=thr-055");

    const r2 = await handlers.get("host.navigate")({ roomId: ROOM_ID });
    assert.equal(r2.navigated, true);
    assert.equal(r2.route, `/?room=${ROOM_ID}`);
    assert.deepEqual(visitedRoutes, ["/?session=thr-055", `/?room=${ROOM_ID}`]);
  } finally {
    await dispose();
    await rm(hostDataDir, { recursive: true, force: true });
  }
});

test("CSS guards inverted light-mode nesting on .gtb-shell and compacts CH Web page padding", async () => {
  const webCss = await readFile(new URL("../web/style.css", import.meta.url), "utf8");
  const pageCss = await readFile(new URL("../page/style.css", import.meta.url), "utf8");

  // Must scope .gtb-shell dark overrides through .gtb-rightbar-root / .gtbp-wrap light guards
  assert.match(
    webCss,
    /\.gtb-rightbar-root:not\(\[data-color-scheme="light"\]\):not\(\[data-cx-color-scheme="light"\]\) \.gtb-shell/u,
  );
  assert.doesNotMatch(
    webCss,
    /\[data-cx-color-scheme="dark"\] \.gtb-shell,/u,
  );
  assert.match(
    pageCss,
    /\[data-cx-color-scheme="dark"\] \.gtbp-wrap:not\(\[data-color-scheme="light"\]\) \.gtb-shell/u,
  );
  assert.match(pageCss, /\.gtbp-wrap\[data-host-target="web"\]/u);
  assert.match(pageCss, /@media \(pointer: coarse\)/u);
  assert.match(webCss, /\.gtb-subagent-badge/u);
  assert.match(pageCss, /\.gtb-subagent-badge/u);
});
