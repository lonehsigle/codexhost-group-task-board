import { formatMemberLabel, neutralizeMentions } from "./rooms.mjs";
import { isTaskAssignedToMember, resolveTaskAssigneeDisplay } from "./store.mjs";

export const MAX_ROLE_GROUPS_PER_BOARD = 24;
export const MAX_MEMBERS_PER_ROLE_GROUP = 32;
export const MAX_ROLE_GROUP_NAME_LENGTH = 60;
export const MAX_HANDOFF_HISTORY = 12;
export const MAX_HANDOFF_REASON_LENGTH = 160;
export const MAX_HANDOFF_NOTE_LENGTH = 600;
export const MAX_UNAVAILABLE_REASON_LENGTH = 160;
export const MAX_AUTO_FAILOVER_PER_TASK = 2;
export const REPLY_FAILURE_UNAVAILABLE_THRESHOLD = 2;

export const IMPLICIT_ROLE_GROUP_PREFIX = "role:";

/**
 * Evaluate whether a group member is currently usable for task assignment / dispatch / delegation.
 * Combines CodexHost native signals (removed, muted, persisted v0.70 replyFailure) with
 * plugin-local manual unavailability marks (`board.memberAvailability`).
 */
export function evaluateMemberAvailability(member, board = null, { allowRemote = false } = {}) {
  if (!member) {
    return {
      available: false,
      unavailableReason: "member_removed",
      manualUnavailable: false,
      manualReason: null,
      replyFailureCount: 0,
    };
  }
  const replyFailureCount = Number.isInteger(member.replyFailureCount) ? member.replyFailureCount : 0;
  if (member.status === "removed") {
    return {
      available: false,
      unavailableReason: "member_removed",
      manualUnavailable: false,
      manualReason: null,
      replyFailureCount,
    };
  }
  if (!allowRemote && member.isRemote) {
    return {
      available: false,
      unavailableReason: "member_remote",
      manualUnavailable: false,
      manualReason: null,
      replyFailureCount,
    };
  }
  const manualEntry =
    board?.memberAvailability &&
    typeof board.memberAvailability === "object" &&
    board.memberAvailability[member.memberId]
      ? board.memberAvailability[member.memberId]
      : null;
  if (manualEntry && manualEntry.status === "unavailable") {
    return {
      available: false,
      unavailableReason: "member_unavailable",
      manualUnavailable: true,
      manualReason: manualEntry.reason || null,
      markedAt: manualEntry.markedAt || null,
      markedBy: manualEntry.markedBy || null,
      replyFailureCount,
    };
  }
  if (member.status === "muted") {
    return {
      available: false,
      unavailableReason: "member_muted",
      manualUnavailable: false,
      manualReason: null,
      replyFailureCount,
    };
  }
  if (replyFailureCount >= REPLY_FAILURE_UNAVAILABLE_THRESHOLD) {
    return {
      available: false,
      unavailableReason: "member_reply_failure",
      manualUnavailable: false,
      manualReason: null,
      replyFailureCount,
    };
  }
  return {
    available: true,
    unavailableReason: null,
    manualUnavailable: false,
    manualReason: null,
    replyFailureCount,
  };
}

/**
 * Build a map of memberId -> availability summary for all members in a room.
 */
export function buildMemberAvailabilityMap(room, board = null) {
  const out = {};
  if (!room || !Array.isArray(room.members)) return out;
  for (const member of room.members) {
    out[member.memberId] = evaluateMemberAvailability(member, board);
  }
  return out;
}

/**
 * Resolve all effective Role Groups for a room:
 * 1. Explicit user-defined groups persisted on `board.roleGroups` (ordered primary -> fallbacks).
 * 2. Implicit zero-config groups inferred from active members sharing the same CodexHost `roleSlug`
 *    (when >= 2 non-removed members share a roleSlug).
 */
export function resolveRoleGroups(room, board = null) {
  const memberById = new Map((room?.members ?? []).map((m) => [m.memberId, m]));
  const explicitGroups = [];
  const rawExplicit = Array.isArray(board?.roleGroups) ? board.roleGroups : [];

  for (const raw of rawExplicit) {
    if (!raw || typeof raw !== "object" || !raw.id || !raw.name) continue;
    const memberIds = [];
    const seen = new Set();
    for (const mid of Array.isArray(raw.memberIds) ? raw.memberIds : []) {
      const id = String(mid ?? "").trim();
      if (!id || seen.has(id)) continue;
      // Preserve memberId even if currently removed so user can inspect/edit, but compute live counts
      seen.add(id);
      memberIds.push(id);
    }
    const activeMemberIds = memberIds.filter((id) => {
      const m = memberById.get(id);
      return m && m.status !== "removed";
    });
    const availableMemberIds = activeMemberIds.filter((id) =>
      evaluateMemberAvailability(memberById.get(id), board).available,
    );
    explicitGroups.push({
      id: raw.id,
      name: raw.name,
      implicit: false,
      roleSlug: null,
      memberIds,
      activeMemberIds,
      availableMemberIds,
      createdAt: raw.createdAt || null,
      updatedAt: raw.updatedAt || null,
    });
  }

  // Infer implicit role groups from members sharing the same CodexHost `roleSlug`
  const byRoleSlug = new Map();
  for (const member of room?.members ?? []) {
    if (member.status === "removed" || member.isRemote) continue;
    const slug = typeof member.roleSlug === "string" ? member.roleSlug.trim() : "";
    if (!slug) continue;
    if (!byRoleSlug.has(slug)) {
      byRoleSlug.set(slug, {
        slug,
        name: member.roleName || slug,
        members: [],
      });
    }
    byRoleSlug.get(slug).members.push(member);
  }

  const implicitGroups = [];
  for (const entry of byRoleSlug.values()) {
    if (entry.members.length < 2) continue;
    const memberIds = entry.members.map((m) => m.memberId);
    const availableMemberIds = memberIds.filter((id) =>
      evaluateMemberAvailability(memberById.get(id), board).available,
    );
    implicitGroups.push({
      id: `${IMPLICIT_ROLE_GROUP_PREFIX}${entry.slug}`,
      name: entry.name,
      implicit: true,
      roleSlug: entry.slug,
      memberIds,
      activeMemberIds: memberIds,
      availableMemberIds,
      createdAt: null,
      updatedAt: null,
    });
  }

  return [...explicitGroups, ...implicitGroups];
}

/**
 * Look up a role group by ID, exact name, or `role:<slug>` (case-insensitive fallback on name).
 */
export function resolveRoleGroupRef(groups, rawRef) {
  if (!Array.isArray(groups) || groups.length === 0) return null;
  if (typeof rawRef !== "string") return null;
  const trimmed = rawRef.trim();
  if (!trimmed) return null;
  const byId = groups.find((g) => g.id === trimmed);
  if (byId) return byId;
  const lower = trimmed.toLowerCase();
  const bySlug = groups.find(
    (g) => g.id.toLowerCase() === lower || (g.roleSlug && g.roleSlug.toLowerCase() === lower),
  );
  if (bySlug) return bySlug;
  return groups.find((g) => g.name.toLowerCase() === lower) ?? null;
}

/**
 * Rank fallback/replacement candidates for a task.
 * Tier priority:
 * 1. Explicit `task.roleGroupId` group members (preserving user-defined group order)
 * 2. Explicit role groups containing the current assignee (preserving group order)
 * 3. Implicit same-`roleSlug` peers of the current assignee
 * 4. (Unless `sameGroupOnly: true`) Other available peers in the same room
 *
 * Within non-ordered tiers, idle + healthy + non-leader members rank ahead of busy/degraded/leader.
 */
export function findFallbackCandidates(
  task,
  room,
  board = null,
  { sameGroupOnly = false, excludeMemberIds = [] } = {},
) {
  if (!room || !Array.isArray(room.members)) return [];
  const groups = resolveRoleGroups(room, board);
  const memberById = new Map(room.members.map((m) => [m.memberId, m]));
  const { member: currentMember } = task ? resolveTaskAssigneeDisplay(task, room) : { member: null };

  const excluded = new Set(excludeMemberIds.filter(Boolean));
  if (currentMember?.memberId) excluded.add(currentMember.memberId);

  // Track members that previously failed / handed off this task recently to avoid ping-pong in auto-failover
  const priorFromIds = new Set(
    (Array.isArray(task?.handoffHistory) ? task.handoffHistory : [])
      .map((entry) => entry?.fromMemberId)
      .filter(Boolean),
  );

  const collected = new Map(); // memberId -> candidate object
  const addFromGroup = (group, source, tier) => {
    if (!group) return;
    group.memberIds.forEach((mid, orderIndex) => {
      if (excluded.has(mid) || collected.has(mid)) return;
      const m = memberById.get(mid);
      if (!m) return;
      const avail = evaluateMemberAvailability(m, board);
      if (!avail.available) return;
      const rt = m.runtimeState ?? "idle";
      const isIdle = rt === "idle" && !m.hasPendingWake;
      collected.set(mid, {
        memberId: m.memberId,
        displayName: m.displayName,
        handle: m.handle,
        isLeader: m.isLeader === true,
        roleSlug: m.roleSlug ?? null,
        roleName: m.roleName ?? null,
        runtimeState: rt,
        isIdle,
        replyFailureCount: avail.replyFailureCount,
        cwd: m.cwd ?? room.defaultCwd ?? null,
        source,
        tier,
        groupId: group.id,
        groupName: group.name,
        groupOrder: orderIndex,
        previouslyHandedOff: priorFromIds.has(m.memberId),
      });
    });
  };

  // Tier 1: task's explicitly attached roleGroupId
  if (task?.roleGroupId) {
    const bound = resolveRoleGroupRef(groups, task.roleGroupId);
    if (bound) {
      addFromGroup(bound, bound.implicit ? "implicit_role" : "role_group", 0);
    }
  }

  // Tier 2: explicit role groups containing the current assignee
  if (currentMember) {
    for (const group of groups) {
      if (group.implicit) continue;
      if (group.memberIds.includes(currentMember.memberId)) {
        addFromGroup(group, "role_group", 1);
      }
    }
    // Tier 3: implicit same-roleSlug group containing the current assignee
    if (currentMember.roleSlug) {
      const implicitGroup = groups.find(
        (g) => g.implicit && g.roleSlug === currentMember.roleSlug,
      );
      if (implicitGroup) {
        addFromGroup(implicitGroup, "implicit_role", 2);
      }
    }
  }

  // Tier 4: other available peers in the same room (only when not restricted to sameGroupOnly)
  if (!sameGroupOnly) {
    for (const m of room.members) {
      if (excluded.has(m.memberId) || collected.has(m.memberId)) continue;
      const avail = evaluateMemberAvailability(m, board);
      if (!avail.available) continue;
      const rt = m.runtimeState ?? "idle";
      const isIdle = rt === "idle" && !m.hasPendingWake;
      collected.set(m.memberId, {
        memberId: m.memberId,
        displayName: m.displayName,
        handle: m.handle,
        isLeader: m.isLeader === true,
        roleSlug: m.roleSlug ?? null,
        roleName: m.roleName ?? null,
        runtimeState: rt,
        isIdle,
        replyFailureCount: avail.replyFailureCount,
        cwd: m.cwd ?? room.defaultCwd ?? null,
        source: "room_peer",
        tier: 3,
        groupId: null,
        groupName: null,
        groupOrder: 999,
        previouslyHandedOff: priorFromIds.has(m.memberId),
      });
    }
  }

  return [...collected.values()].sort((a, b) => {
    // 1. Prefer members who haven't just bounced this task back
    if (a.previouslyHandedOff !== b.previouslyHandedOff) {
      return Number(a.previouslyHandedOff) - Number(b.previouslyHandedOff);
    }
    // 2. Role group tier (bound group > assignee's explicit group > same roleSlug > room peer)
    if (a.tier !== b.tier) return a.tier - b.tier;
    // 3. Zero reply failures ahead of occasional (1) failure
    const aDegraded = a.replyFailureCount > 0 ? 1 : 0;
    const bDegraded = b.replyFailureCount > 0 ? 1 : 0;
    if (aDegraded !== bDegraded) return aDegraded - bDegraded;
    // 4. Idle ahead of busy/waiting
    if (a.isIdle !== b.isIdle) return Number(b.isIdle) - Number(a.isIdle);
    // 5. Preserve explicit role group order for explicit groups
    if (a.source === "role_group" && b.source === "role_group" && a.groupOrder !== b.groupOrder) {
      return a.groupOrder - b.groupOrder;
    }
    // 6. Prefer non-leader workers over overloading the room leader
    if (a.isLeader !== b.isLeader) return Number(a.isLeader) - Number(b.isLeader);
    return a.displayName.localeCompare(b.displayName);
  });
}

/**
 * Determine whether an open task needs reassignment/handoff intervention and compute its
 * recommended fallback candidate.
 */
export function evaluateTaskHandoffNeed(task, room, board = null) {
  if (!task || task.status === "done" || task.status === "cancelled" || !room) {
    return null;
  }
  const { member } = resolveTaskAssigneeDisplay(task, room);
  const bgFailed = task.background?.state === "failed";
  const hasAssignee = Boolean(task.assigneeMemberId || task.assignee);

  let reason = null;
  let detail = null;

  if (hasAssignee) {
    if (!member) {
      reason = "member_removed";
    } else {
      const avail = evaluateMemberAvailability(member, board);
      if (!avail.available) {
        reason = avail.unavailableReason;
        detail = avail.manualReason || null;
      } else if (bgFailed) {
        reason = "background_failed";
        detail = task.background?.error || null;
      }
    }
  } else if (task.roleGroupId) {
    // Task assigned to a role group without a concrete member yet
    reason = "role_group_unassigned";
  }

  if (!reason) return null;

  const candidates = findFallbackCandidates(task, room, board, { sameGroupOnly: false });
  const sameGroupCandidates = candidates.filter((c) => c.source !== "room_peer");
  return {
    taskId: task.id,
    shortId: task.shortId,
    reason,
    detail,
    autoFailoverCount: task.autoFailoverCount ?? 0,
    recommendedTarget: candidates[0] ?? null,
    hasSameGroupCandidate: sameGroupCandidates.length > 0,
    candidateCount: candidates.length,
  };
}

/**
 * Build a compact, `@`-free structured Handoff Packet summarizing prior progress, deliverables,
 * failure reason, workspace differences, and caller notes so the incoming role can resume seamlessly.
 */
export function buildHandoffPacket({
  task,
  room,
  fromMember = null,
  fromName = null,
  toMember = null,
  reason = null,
  note = null,
  locale = "zh-CN",
}) {
  const isZh = typeof locale === "string" && locale.toLowerCase().startsWith("zh");
  const prevName = fromMember
    ? formatMemberLabel(fromMember)
    : fromName || (isZh ? "未指派" : "Unassigned");
  const reasonLabel = formatHandoffReasonLabel(reason, isZh);

  const fromCwd = fromMember?.cwd ?? room?.defaultCwd ?? null;
  const toCwd = toMember?.cwd ?? room?.defaultCwd ?? null;
  const workspaceDiffers = Boolean(fromCwd && toCwd && fromCwd !== toCwd);

  const lines = [];
  if (isZh) {
    lines.push(`【接力交接单 · 任务 #${task.shortId}「${task.title}」】`);
    lines.push(`- 原负责人：${prevName}${reasonLabel ? `（移交原因：${reasonLabel}）` : ""}`);
    if (task.progressNote) lines.push(`- 已有进展：${task.progressNote}`);
    if (task.background?.error) lines.push(`- 失败报错：${task.background.error}`);
    if (task.background?.conclusion && task.background.conclusion !== task.progressNote) {
      lines.push(`- 前任结论：${task.background.conclusion}`);
    }
    if (task.background?.reportPath) {
      lines.push(`- 完整报告：${task.background.reportPath}`);
    }
    if (Array.isArray(task.artifacts) && task.artifacts.length > 0) {
      lines.push(
        `- 已有产物：${task.artifacts.map((a) => (a.label ? `${a.label} (${a.path})` : a.path)).join("、")}`,
      );
    }
    if (workspaceDiffers) {
      lines.push(
        `- 工作区提示：原负责人目录为 \`${fromCwd}\`，与你当前目录 \`${toCwd}\` 不同，请先确认是否需要核对或合入前任变更。`,
      );
    }
    if (note && note.trim()) {
      lines.push(`- 交接说明：${note.trim()}`);
    }
    lines.push("- 请从上述进度继续推进，并在任务看板更新最新状态与产物。");
  } else {
    lines.push(`[Handoff Packet · Task #${task.shortId} "${task.title}"]`);
    lines.push(`- Previous owner: ${prevName}${reasonLabel ? ` (reason: ${reasonLabel})` : ""}`);
    if (task.progressNote) lines.push(`- Prior progress: ${task.progressNote}`);
    if (task.background?.error) lines.push(`- Prior failure: ${task.background.error}`);
    if (task.background?.conclusion && task.background.conclusion !== task.progressNote) {
      lines.push(`- Prior conclusion: ${task.background.conclusion}`);
    }
    if (task.background?.reportPath) {
      lines.push(`- Full report: ${task.background.reportPath}`);
    }
    if (Array.isArray(task.artifacts) && task.artifacts.length > 0) {
      lines.push(
        `- Existing artifacts: ${task.artifacts.map((a) => (a.label ? `${a.label} (${a.path})` : a.path)).join(", ")}`,
      );
    }
    if (workspaceDiffers) {
      lines.push(
        `- Workspace note: previous owner used \`${fromCwd}\` while your workspace is \`${toCwd}\`; check if prior worktree edits need to be inspected or carried over.`,
      );
    }
    if (note && note.trim()) {
      lines.push(`- Handoff note: ${note.trim()}`);
    }
    lines.push("- Please resume from the progress above and update the task board with your latest status and artifacts.");
  }

  return {
    text: neutralizeMentions(lines.join("\n"), room),
    fromCwd,
    toCwd,
    workspaceDiffers,
    reasonLabel,
  };
}

export function formatHandoffReasonLabel(reason, isZh = true) {
  const code = String(reason ?? "").trim();
  const map = {
    member_removed: isZh ? "原成员已移出群聊" : "Previous member removed",
    member_muted: isZh ? "原成员已静音" : "Previous member muted",
    member_unavailable: isZh ? "原成员已标为暂不可用" : "Previous member marked unavailable",
    member_reply_failure: isZh ? "原成员连续回复失败" : "Previous member consecutive reply failures",
    member_remote: isZh ? "原成员为远端席位" : "Previous member is remote",
    background_failed: isZh ? "后台委派运行失败" : "Background run failed",
    role_group_unassigned: isZh ? "角色组待分配" : "Role group assignment",
    drain: isZh ? "原成员排空下线" : "Member drained",
    manual: isZh ? "人工/领队交接" : "Manual / leader handoff",
  };
  if (map[code]) return map[code];
  return code || "";
}

/**
 * List all open tasks currently owned by a given member on a board.
 */
export function listOpenTasksForMember(board, member, room = null) {
  if (!board || !Array.isArray(board.tasks) || !member) return [];
  return board.tasks.filter(
    (t) =>
      t.status !== "done" &&
      t.status !== "cancelled" &&
      isTaskAssignedToMember(t, member, room),
  );
}
