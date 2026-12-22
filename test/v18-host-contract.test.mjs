import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildDispatchChatMessage,
  evaluateDispatchReadiness,
  listIdleCandidates,
} from "../backend/dispatcher.mjs";
import { HostGroupBridge } from "../backend/host-bridge.mjs";
import { getGroupRoom, neutralizeMentions } from "../backend/rooms.mjs";
import { formatBoardMarkdownBrief } from "../backend/store.mjs";
import { createPageNavigation, publishWebNavigation } from "../shared/host-navigation.mjs";

const ROOM_ID = "66666666-6666-4666-8666-666666666666";
const LEAD = "77777777-7777-4777-8777-777777777771";
const BOB = "77777777-7777-4777-8777-777777777772";
const QA = "77777777-7777-4777-8777-777777777773";

function member(memberId, handle, displayName, extra = {}) {
  return {
    memberId,
    threadId: `thr-${handle}`,
    handle,
    displayName,
    harnessId: "codex",
    status: "active",
    joinedAtSeq: 0,
    lastDeliveredSeq: 10,
    lastRosterVersion: 1,
    createdAt: "2026-12-22T01:00:00.000Z",
    ...extra,
  };
}

/** Mirrors what CodexHost v0.55 really persists: `GroupRoomHost.#save` strips `pendingWakes`. */
async function withRoom({ room = {}, members, messages = [], sessions = [] }, run) {
  const hostDataDir = await mkdtemp(path.join(os.tmpdir(), "gtb-v18-"));
  const groupsDir = path.join(hostDataDir, "mapping-store", "groups");
  await mkdir(groupsDir, { recursive: true });
  try {
    await writeFile(
      path.join(groupsDir, `${ROOM_ID}.json`),
      JSON.stringify({
        roomId: ROOM_ID,
        title: "Contract Room",
        defaultCwd: hostDataDir,
        unmentionedPolicy: "none",
        allowAgentMentions: true,
        maxAgentHops: 10,
        lastSeq: messages.at(-1)?.seq ?? 10,
        rosterVersion: 1,
        memoryVersion: 0,
        humanEpoch: 1,
        relayPaused: false,
        pinned: false,
        createdAt: "2026-12-22T01:00:00.000Z",
        updatedAt: "2026-12-22T02:00:00.000Z",
        members,
        ...room,
      }),
    );
    await writeFile(
      path.join(groupsDir, `${ROOM_ID}.messages.jsonl`),
      messages
        .map((m) =>
          JSON.stringify({
            roomId: ROOM_ID,
            messageId: `m-${m.seq}`,
            senderType: "user",
            content: "hi",
            mentionedMemberIds: [],
            hopCount: 0,
            createdAt: new Date().toISOString(),
            ...m,
          }),
        )
        .join("\n"),
    );
    const bridge = new HostGroupBridge({
      hostDataDir,
      ctx: {
        activity: {
          read: async () => ({
            epoch: "e",
            revision: 1,
            running: 0,
            waiting: 0,
            sessions: sessions.map((s) => ({ title: "t", project: "p", updatedAt: 1, ...s })),
            notifications: [],
          }),
        },
      },
    });
    const raw = await getGroupRoom(hostDataDir, ROOM_ID);
    const enriched = await bridge.enrichRoom(raw);
    await run({ raw, enriched, byId: new Map(enriched.members.map((m) => [m.memberId, m])) });
  } finally {
    await rm(hostDataDir, { recursive: true, force: true });
  }
}

test("members whose last Turn completed or failed count as idle, and failure stays visible", async () => {
  await withRoom(
    {
      members: [member(LEAD, "lead", "Lead"), member(BOB, "bob", "Bob"), member(QA, "qa", "QA")],
      sessions: [
        { threadId: "thr-lead", state: "completed" },
        { threadId: "thr-bob", state: "failed" },
        { threadId: "thr-qa", state: "running" },
      ],
    },
    ({ enriched, byId }) => {
      assert.equal(byId.get(LEAD).runtimeState, "idle");
      assert.equal(byId.get(LEAD).lastTurnFailed, false);
      assert.equal(byId.get(BOB).runtimeState, "idle");
      assert.equal(byId.get(BOB).lastTurnFailed, true);
      assert.equal(byId.get(QA).runtimeState, "running");
      assert.deepEqual(
        listIdleCandidates(enriched).map((m) => m.memberId),
        [LEAD, BOB],
      );
    },
  );
});

test("pending wakes are derived from undelivered mentions because the Host never persists them", async () => {
  await withRoom(
    {
      members: [
        member(LEAD, "lead", "Lead", { lastDeliveredSeq: 11 }),
        member(BOB, "bob", "Bob"),
        member(QA, "qa", "QA", { steeredSeqs: [12] }),
      ],
      messages: [
        { seq: 11, mentionedMemberIds: [LEAD] },
        { seq: 12, mentionedMemberIds: [BOB, QA] },
      ],
    },
    ({ enriched, byId }) => {
      assert.equal(byId.get(LEAD).hasPendingWake, false, "already delivered");
      assert.equal(byId.get(BOB).hasPendingWake, true);
      assert.equal(byId.get(QA).hasPendingWake, false, "steered input is reserved, not queued");
      const readiness = evaluateDispatchReadiness({
        task: { id: "t", shortId: 1, title: "T", status: "todo", assigneeMemberId: BOB, blockedBy: [] },
        board: { tasks: [] },
        room: enriched,
      });
      assert.equal(readiness.queueReason, "member_busy");
    },
  );
});

test("an unmentioned human message wakes the default member only", async () => {
  await withRoom(
    {
      room: { unmentionedMemberId: LEAD },
      members: [member(LEAD, "lead", "Lead"), member(BOB, "bob", "Bob")],
      messages: [{ seq: 11 }],
    },
    ({ byId }) => {
      assert.equal(byId.get(LEAD).hasPendingWake, true);
      assert.equal(byId.get(BOB).hasPendingWake, false);
    },
  );
});

test("mentions the Host never turns into a wake do not mark members as pending", async () => {
  const agent = { senderType: "agent", senderMemberId: BOB, senderName: "Bob" };
  const members = [
    member(LEAD, "lead", "Lead"),
    member(BOB, "bob", "Bob"),
    member(QA, "qa", "QA"),
  ];
  const expectQaIdle = ({ byId }) => assert.equal(byId.get(QA).hasPendingWake, false);
  const toQa = { seq: 11, ...agent, mentionedMemberIds: [QA] };

  // Leader mode drops peer-to-peer relays, but a relay to the leader still wakes.
  await withRoom(
    { room: { leaderMemberId: LEAD }, members, messages: [{ ...toQa, mentionedMemberIds: [LEAD, QA] }] },
    ({ byId }) => {
      assert.equal(byId.get(QA).hasPendingWake, false);
      assert.equal(byId.get(LEAD).hasPendingWake, true);
    },
  );
  await withRoom({ room: { relayPaused: true }, members, messages: [toQa] }, expectQaIdle);
  await withRoom({ room: { allowAgentMentions: false }, members, messages: [toQa] }, expectQaIdle);
  await withRoom({ members, messages: [{ ...toQa, content: "ok [[NO_REPLY]]" }] }, expectQaIdle);
  await withRoom(
    { members, messages: [{ seq: 11, mentionedMemberIds: [QA], visibleToMemberIds: [LEAD] }] },
    expectQaIdle,
  );
  // A cancelled wake leaves the mention undelivered forever; it must not block an idle member.
  const old = new Date(Date.now() - 10 * 60_000).toISOString();
  const stale = [{ seq: 11, mentionedMemberIds: [QA], createdAt: old }];
  await withRoom({ members, messages: stale }, expectQaIdle);
  // The same old mention is genuinely queued while the member is still working.
  await withRoom(
    { members, messages: stale, sessions: [{ threadId: "thr-qa", state: "running" }] },
    ({ byId }) => assert.equal(byId.get(QA).hasPendingWake, true),
  );
});

test("relayHopLimit follows Host semantics where 0 means unlimited", async () => {
  await withRoom(
    { room: { maxAgentHops: 20, relayHopLimit: 0 }, members: [member(LEAD, "lead", "Lead")] },
    ({ raw }) => assert.equal(raw.maxAgentHops, 0),
  );
});

test("task text cannot wake or steer anyone except the dispatch target", () => {
  const room = {
    roomId: ROOM_ID,
    title: "R",
    leaderMemberId: null,
    members: [
      { memberId: BOB, handle: "bob", displayName: "Bob", status: "active" },
      { memberId: QA, handle: "qa", displayName: "测试 同学", status: "active" },
    ],
  };
  assert.equal(neutralizeMentions(`ask [@!Bob](group-member://${BOB}) now`, room), "ask Bob now");
  assert.equal(neutralizeMentions("和@!测试 同学 对齐，@bob 复核", room), "和测试 同学 对齐，bob 复核");
  assert.equal(neutralizeMentions("[@所有人](group-member://all) @所有人 @all", room), "所有人 所有人 all");
  // Look-alikes the Host would not treat as a mention stay untouched.
  assert.equal(neutralizeMentions("mail a@bob.dev, @bobby, @types/node", room), "mail a@bob.dev, @bobby, @types/node");

  const task = {
    id: "t",
    shortId: 7,
    title: `Review with [@Bob](group-member://${BOB})`,
    progressNote: "@!Bob 先停下",
    status: "todo",
    priority: "normal",
    blockedBy: ["等 @Bob 确认"],
    artifacts: [],
    updatedAt: "2026-12-22T01:00:00.000Z",
  };
  for (const customMessage of [null, `[@Bob](group-member://${BOB}) @!Bob go`]) {
    const content = buildDispatchChatMessage({ task, targetMember: room.members[1], room, customMessage });
    assert.deepEqual(
      [...content.matchAll(/group-member:\/\/([^)]+)/gu)].map((m) => m[1]),
      [QA],
    );
    assert.doesNotMatch(content, /@!|@Bob/u);
  }
  assert.doesNotMatch(formatBoardMarkdownBrief({ scopeId: ROOM_ID, boardVersion: 1, tasks: [task] }, room), /@/u);
});

test("page navigation stays in the viewer's own window instead of popping one up on the Host", async () => {
  const calls = [];
  const invoke = async (method, params) => calls.push([method, params]);
  const makeWindow = (href, extra = {}) => ({
    location: { href, assign: (url) => calls.push(["assign", String(url)]) },
    ...extra,
  });

  // Remote browser / phone: use the web entry's native navigation, deep-link for rooms.
  const phone = makeWindow("https://relay.example/u/abc/?x=1#k");
  const stop = publishWebNavigation(phone, async (id) => calls.push(["openThread", id]));
  const nav = createPageNavigation({ api: { hostTarget: "web" }, invoke, canOpenHostRoute: true, win: phone });
  await nav.openThread("thr-1");
  await nav.openRoom(ROOM_ID);
  assert.deepEqual(calls.splice(0), [
    ["openThread", "thr-1"],
    ["assign", `https://relay.example/u/abc/?x=1&room=${ROOM_ID}#k`],
  ]);
  stop();
  await createPageNavigation({ api: { hostTarget: "web" }, invoke, canOpenHostRoute: true, win: phone }).openThread("thr 1");
  assert.deepEqual(calls.splice(0), [["assign", "https://relay.example/u/abc/?x=1&session=thr+1#k"]]);

  // Inside the Desktop Shell the Host bridge navigates in place.
  const shell = makeWindow("http://127.0.0.1:1/", { __codexhostHostNavigation: { onRoute: () => () => {} } });
  await createPageNavigation({ api: { hostTarget: "web" }, invoke, canOpenHostRoute: true, win: shell }).openRoom(ROOM_ID);
  assert.deepEqual(calls.splice(0), [["host.navigate", { roomId: ROOM_ID }]]);

  // Codex Desktop settings page has no in-app route: only offer navigation when the Shell exists.
  const codex = makeWindow("app://-/index.html");
  const without = createPageNavigation({ api: { hostTarget: "desktop" }, invoke, canOpenHostRoute: false, win: codex });
  assert.equal(without.openThread, null);
  assert.equal(without.openRoom, null);
  await createPageNavigation({ api: { hostTarget: "desktop" }, invoke, canOpenHostRoute: true, win: codex }).openThread("thr-2");
  assert.deepEqual(calls, [["host.navigate", { threadId: "thr-2" }]]);
});
