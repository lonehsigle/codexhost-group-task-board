import {
  buildHandoffPacket,
  evaluateMemberAvailability,
  findFallbackCandidates,
  MAX_AUTO_FAILOVER_PER_TASK,
} from "./handoff.mjs";
import {
  formatMemberLabel,
  formatMemberMentionLink,
  getGroupRoom,
  getRoomLeader,
  neutralizeMentions,
  readGroupMessages,
  resolveMemberRef,
} from "./rooms.mjs";
import {
  computeTaskDependencyState,
  isBackgroundActive,
  isTaskAssignedToMember,
  isTaskUnassigned,
  stripLeadingAt,
} from "./store.mjs";

const DEFAULT_POLL_INTERVAL_MS = 3_000;
const DEFAULT_IDLE_STABLE_MS = 4_000;
const DEFAULT_MEMBER_COOLDOWN_MS = 15_000;
const DEFAULT_FAILURE_BACKOFF_MS = 30_000;

/**
 * List active, currently-idle, available members in a group room who can take over or accept new work.
 */
export function listIdleCandidates(room, excludeMemberId = null, board = null) {
  if (!room || !Array.isArray(room.members)) return [];
  return room.members
    .filter((m) => {
      if (m.memberId === excludeMemberId) return false;
      if (m.hasPendingWake) return false;
      if ((m.runtimeState ?? "idle") !== "idle") return false;
      if (board) {
        return evaluateMemberAvailability(m, board).available;
      }
      return m.status === "active" && !m.isRemote;
    })
    .sort(
      (a, b) =>
        ((a.replyFailureCount ?? 0) > 0 ? 1 : 0) - ((b.replyFailureCount ?? 0) > 0 ? 1 : 0) ||
        (a.isLeader ? 1 : 0) - (b.isLeader ? 1 : 0),
    )
    .map((m) => ({
      memberId: m.memberId,
      displayName: m.displayName,
      handle: m.handle,
      isLeader: m.isLeader,
      roleName: m.roleName ?? null,
      note: m.note ?? null,
      replyFailureCount: m.replyFailureCount ?? 0,
    }));
}

/**
 * Resolve the effective member targeted by a task dispatch or follow-up.
 */
export function resolveDispatchTargetMember(room, task, { targetMode = null, targetMemberId = null } = {}) {
  if (!room) return null;
  if (targetMode === "leader") {
    return getRoomLeader(room);
  }
  if (typeof targetMemberId === "string" && targetMemberId.trim()) {
    const explicit = room.members.find(
      (m) => m.memberId === targetMemberId.trim() && m.status !== "removed",
    );
    if (explicit) return explicit;
  }
  if (task?.assigneeMemberId) {
    const byId = room.members.find(
      (m) => m.memberId === task.assigneeMemberId && m.status !== "removed",
    );
    if (byId) return byId;
  }
  if (task?.assignee) {
    const resolved = resolveMemberRef(room, task.assignee);
    if (resolved && resolved.status !== "removed") {
      return resolved;
    }
  }
  return null;
}

/**
 * Build a Group Chat dispatch/follow-up message using CodexHost's canonical
 * `[@displayName](group-member://<memberId>)` mention link ONLY for the target actor,
 * while keeping all other names strictly `@`-free to avoid accidental teammate wakeups.
 */
export function buildDispatchChatMessage({
  task,
  targetMember,
  room,
  locale = "zh-CN",
  customMessage = null,
  isAutoDispatch = false,
  includeClaimInstruction = true,
  openInProgressTasks = [],
}) {
  const isZh = typeof locale === "string" && locale.toLowerCase().startsWith("zh");
  const mentionPrefix = targetMember ? `${formatMemberMentionLink(targetMember)} ` : "";
  const title = neutralizeMentions(task.title, room);
  const progressNote = neutralizeMentions(task.progressNote, room);
  const custom = neutralizeMentions(customMessage, room).trim();
  const leader = room ? getRoomLeader(room) : null;
  const noteHint = progressNote
    ? isZh
      ? `（备注：${progressNote}）`
      : ` (Note: ${progressNote})`
    : "";

  const staleInProgressHint =
    openInProgressTasks.length > 0
      ? isZh
        ? `（另请确认此前进行中的 ${openInProgressTasks.map((t) => `#${t.shortId}`).join("、")} 是否已完成并更新看板）`
        : ` (Also please confirm if prior in-progress ${openInProgressTasks.map((t) => `#${t.shortId}`).join(", ")} can be marked done.)`
      : "";

  if (custom) {
    if (isAutoDispatch) {
      return isZh
        ? `${mentionPrefix}[看板自动派发 #${task.shortId}] ${custom}${staleInProgressHint}`
        : `${mentionPrefix}[Board auto-dispatch #${task.shortId}] ${custom}${staleInProgressHint}`;
    }
    return `${mentionPrefix}${custom}`;
  }

  if (isZh) {
    const claimPrefix = includeClaimInstruction ? "请调用 group_task_claim 认领开工，" : "";
    const tail =
      leader && targetMember && targetMember.memberId !== leader.memberId
        ? `${claimPrefix}完成后请更新任务看板并向领队 ${leader.displayName} 汇报。`
        : leader && targetMember && targetMember.memberId === leader.memberId
          ? "请统筹拆解/推进，并在任务看板同步最新状态。"
          : `${claimPrefix}完成后请同步更新任务看板状态。`;
    const leadIn = isAutoDispatch
      ? `你当前已空闲，现自动派发群任务看板中排队的任务 #${task.shortId}「${title}」${noteHint}，`
      : `请跟进任务 #${task.shortId}「${title}」${noteHint}，`;
    return `${mentionPrefix}${leadIn}${tail}${staleInProgressHint}`;
  }

  const tail =
    leader && targetMember && targetMember.memberId !== leader.memberId
      ? includeClaimInstruction
        ? `Please call group_task_claim to claim it, update the task board, and report back to leader ${leader.displayName} when done.`
        : `Please update the task board and report back to leader ${leader.displayName} when done.`
      : leader && targetMember && targetMember.memberId === leader.memberId
        ? "Please coordinate/dispatch as room leader and update the task board."
        : includeClaimInstruction
          ? "Please call group_task_claim to claim it and update the task board when done."
          : "Please update the task board when done.";
  const leadIn = isAutoDispatch
    ? `You are now idle—auto-dispatching queued board task #${task.shortId} "${title}"${noteHint}. `
    : `Please follow up on task #${task.shortId} "${title}"${noteHint}. `;
  return `${mentionPrefix}${leadIn}${tail}${staleInProgressHint}`;
}

/**
 * Evaluate whether a task can be immediately dispatched via `@mention` or should wait in the board queue.
 */
export function evaluateDispatchReadiness({
  task,
  board,
  room,
  targetMember = null,
  bridgeAvailable = true,
  allowLeaderFallback = false,
}) {
  const byShortId = new Map((board?.tasks ?? []).map((t) => [t.shortId, t]));
  const depState = computeTaskDependencyState(task, byShortId);
  const idleCandidates = listIdleCandidates(room, targetMember?.memberId ?? null, board);

  if (!room) {
    return { canDispatchNow: false, queueReason: "no_room", targetMember: null, depState, idleCandidates };
  }
  if (task.status !== "todo") {
    return { canDispatchNow: false, queueReason: "not_todo", targetMember, depState, idleCandidates };
  }
  if (!depState.ready) {
    return { canDispatchNow: false, queueReason: "deps_pending", targetMember, depState, idleCandidates };
  }
  if (room.relayPaused) {
    return { canDispatchNow: false, queueReason: "relay_paused", targetMember, depState, idleCandidates };
  }

  let effectiveTarget = targetMember;
  if (!effectiveTarget) {
    effectiveTarget = resolveDispatchTargetMember(room, task);
    if (!effectiveTarget && allowLeaderFallback) {
      effectiveTarget = getRoomLeader(room);
    }
  }
  if (!effectiveTarget) {
    const hadAssignee = !isTaskUnassigned(task);
    return {
      canDispatchNow: false,
      queueReason: hadAssignee
        ? "member_removed"
        : task.roleGroupId
          ? "role_group_unassigned"
          : "unassigned",
      targetMember: null,
      depState,
      idleCandidates,
    };
  }
  const avail = evaluateMemberAvailability(effectiveTarget, board, { allowRemote: true });
  if (!avail.available) {
    return {
      canDispatchNow: false,
      queueReason: avail.unavailableReason,
      targetMember: effectiveTarget,
      depState,
      idleCandidates: listIdleCandidates(room, effectiveTarget.memberId, board),
    };
  }
  if (effectiveTarget.runtimeState === "running" || effectiveTarget.hasPendingWake === true) {
    return {
      canDispatchNow: false,
      queueReason: "member_busy",
      targetMember: effectiveTarget,
      depState,
      idleCandidates: listIdleCandidates(room, effectiveTarget.memberId, board),
    };
  }
  if (effectiveTarget.runtimeState === "waiting") {
    return {
      canDispatchNow: false,
      queueReason: "member_waiting",
      targetMember: effectiveTarget,
      depState,
      idleCandidates: listIdleCandidates(room, effectiveTarget.memberId, board),
    };
  }
  if (!bridgeAvailable) {
    return {
      canDispatchNow: false,
      queueReason: "bridge_offline",
      targetMember: effectiveTarget,
      depState,
      idleCandidates: listIdleCandidates(room, effectiveTarget.memberId, board),
    };
  }

  return {
    canDispatchNow: true,
    queueReason: null,
    targetMember: effectiveTarget,
    depState,
    idleCandidates: listIdleCandidates(room, effectiveTarget.memberId, board),
  };
}

function queuePriorityRank(task) {
  const prio = task.priority === "high" ? 0 : task.priority === "normal" ? 1 : 2;
  return prio;
}

/**
 * Coordinates smart task dispatch (immediate `@mention` when idle, safe board queueing when busy/waiting)
 * and runs a zero-idle-overhead background watcher that automatically dispatches queued tasks once
 * their assigned member finishes work and stays stably idle.
 */
export class GroupTaskDispatcher {
  #store;
  #hostDataDir;
  #bridge;
  #getAutoDispatchEnabled;
  #getAutoFailoverEnabled;
  #getDefaultLocale;
  #pollIntervalMs;
  #idleStableMs;
  #memberCooldownMs;
  #failureBackoffMs;
  #timer = null;
  #sweeping = false;
  #disposed = false;
  #memberIdleSince = new Map();
  #memberLastThreadId = new Map();
  #memberLastAutoDispatchAt = new Map();
  #taskFailureBackoffUntil = new Map();

  constructor({
    store,
    hostDataDir,
    bridge,
    getAutoDispatchEnabled = () => false,
    getAutoFailoverEnabled = () => false,
    getDefaultLocale = () => "zh-CN",
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    idleStableMs = DEFAULT_IDLE_STABLE_MS,
    memberCooldownMs = DEFAULT_MEMBER_COOLDOWN_MS,
    failureBackoffMs = DEFAULT_FAILURE_BACKOFF_MS,
  }) {
    this.#store = store;
    this.#hostDataDir = hostDataDir;
    this.#bridge = bridge;
    this.#getAutoDispatchEnabled = getAutoDispatchEnabled;
    this.#getAutoFailoverEnabled = getAutoFailoverEnabled;
    this.#getDefaultLocale = getDefaultLocale;
    this.#pollIntervalMs = Math.max(200, pollIntervalMs);
    this.#idleStableMs = Math.max(0, idleStableMs);
    this.#memberCooldownMs = Math.max(0, memberCooldownMs);
    this.#failureBackoffMs = Math.max(500, failureBackoffMs);
  }

  getStatus() {
    return {
      enabled: Boolean(this.#getAutoDispatchEnabled()),
      autoFailoverEnabled: Boolean(this.#getAutoFailoverEnabled()),
      watching: this.#timer !== null,
      pollIntervalMs: this.#pollIntervalMs,
      idleStableMs: this.#idleStableMs,
    };
  }

  stop() {
    this.#disposed = true;
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    this.#memberIdleSince.clear();
    this.#memberLastThreadId.clear();
    this.#memberLastAutoDispatchAt.clear();
    this.#taskFailureBackoffUntil.clear();
  }

  #stopTimer() {
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  #ensureTimerRunning() {
    if (this.#disposed || this.#timer !== null) return;
    if (!this.#getAutoDispatchEnabled()) return;
    this.#timer = setInterval(() => {
      void this.sweepOnce().catch(() => undefined);
    }, this.#pollIntervalMs);
    this.#timer.unref?.();
  }

  /** Re-evaluate whether background watching is needed (starts or stops the lightweight timer). */
  async syncWatcher() {
    if (this.#disposed) return;
    if (!this.#getAutoDispatchEnabled()) {
      this.#stopTimer();
      return;
    }
    const hasQueued = await this.#hasAnyQueuedTasks();
    if (hasQueued) {
      this.#ensureTimerRunning();
    } else {
      this.#stopTimer();
    }
  }

  async #hasAnyQueuedTasks() {
    const boards = await this.#store.listAllBoards();
    for (const board of boards) {
      if (board.tasks.some((t) => t.status === "todo" && t.dispatchState === "queued")) {
        return true;
      }
    }
    return false;
  }

  /**
   * Dispatch, queue, or cancel queueing for a task.
   * Modes:
   * - `"auto"`: dispatch immediately if target is active & idle and deps are ready; otherwise queue on board
   * - `"queue"`: always queue on board to wait for idle/deps without interrupting chat immediately
   * - `"now"`: send `@mention` immediately even if target is currently busy (still protects removed members)
   * - `"cancel"`: cancel queued waiting state
   */
  async dispatchTask({
    scopeId,
    taskSelector,
    assignee = undefined,
    mode = "auto",
    message = undefined,
    actor = "human",
    locale = undefined,
    targetMode = null,
    targetMemberId = null,
    allowLeaderFallback = true,
  }) {
    if (mode !== "cancel" && !this.#getAutoDispatchEnabled()) {
      throw new Error(
        "Auto-dispatch collaboration mode is currently off (manual collaboration mode). Enable the Auto-Dispatch Collaboration toggle on the task board first.",
      );
    }

    const effectiveLocale = locale || this.#getDefaultLocale();
    const rawRoom = await getGroupRoom(this.#hostDataDir, scopeId);
    const room = rawRoom ? await this.#bridge.enrichRoom(rawRoom) : null;
    const bridgeStatus = await this.#bridge.getBridgeStatus();

    const foundBefore = await this.#store.getTask(scopeId, taskSelector);
    if (!foundBefore) throw new Error(`Task not found: ${String(taskSelector)}`);
    if (isBackgroundActive(foundBefore.task)) {
      throw new Error(`Task #${foundBefore.task.shortId} is running in the background. Stop that run first.`);
    }

    // Optionally reassign before dispatching/queueing
    let board = foundBefore.board;
    let task = foundBefore.task;
    if (assignee !== undefined) {
      const patch = { actor };
      if (assignee === null || stripLeadingAt(String(assignee)) === "" || stripLeadingAt(String(assignee)).toLowerCase() === "none") {
        patch.assignee = null;
        patch.assigneeMemberId = null;
      } else {
        const resolved = resolveMemberRef(room, String(assignee));
        patch.assignee = resolved ? formatMemberLabel(resolved) : stripLeadingAt(String(assignee));
        patch.assigneeMemberId = resolved?.memberId ?? null;
      }
      const updated = await this.#store.updateTask(scopeId, task.id, patch);
      board = updated.board;
      task = updated.task;
    }

    if (mode === "cancel") {
      const cancelled = await this.#store.updateTask(scopeId, task.id, {
        dispatchState: "none",
        queueReason: null,
        actor,
      });
      await this.syncWatcher();
      return {
        action: "cancelled",
        sent: false,
        queued: false,
        queueReason: null,
        board: cancelled.board,
        task: cancelled.task,
        room,
        targetName: null,
        targetMemberId: null,
        targetBusy: false,
        targetMuted: false,
        seq: null,
        idleCandidates: listIdleCandidates(room),
      };
    }

    const explicitTarget =
      targetMode || targetMemberId
        ? resolveDispatchTargetMember(room, task, { targetMode, targetMemberId })
        : null;
    const targetMember =
      explicitTarget ??
      resolveDispatchTargetMember(room, task) ??
      (allowLeaderFallback ? getRoomLeader(room) : null);

    const readiness = evaluateDispatchReadiness({
      task,
      board,
      room,
      targetMember,
      bridgeAvailable: bridgeStatus.available,
      allowLeaderFallback,
    });

    if (mode === "queue" || (mode === "auto" && !readiness.canDispatchNow)) {
      if (task.status !== "todo") {
        throw new Error(
          `Only todo tasks can be queued for dispatch (task #${task.shortId} is currently ${task.status}).`,
        );
      }
      const queueReason = readiness.queueReason ?? "manual_queue";
      const queued = await this.#store.updateTask(scopeId, task.id, {
        dispatchState: "queued",
        queueReason,
        ...(message !== undefined ? { dispatchMessage: message } : {}),
        actor,
      });
      if (readiness.targetMember) {
        const rt = readiness.targetMember.runtimeState ?? "idle";
        if (rt === "running" || rt === "waiting") {
          this.#memberIdleSince.delete(readiness.targetMember.memberId);
        } else if (!this.#memberIdleSince.has(readiness.targetMember.memberId)) {
          this.#memberIdleSince.set(readiness.targetMember.memberId, Date.now());
        }
      }
      this.#ensureTimerRunning();
      return {
        action: "queued",
        sent: false,
        queued: true,
        queueReason,
        board: queued.board,
        task: queued.task,
        room,
        targetName: readiness.targetMember ? readiness.targetMember.displayName : null,
        targetMemberId: readiness.targetMember ? readiness.targetMember.memberId : null,
        targetRuntimeState: readiness.targetMember?.runtimeState ?? "idle",
        targetBusy:
          readiness.targetMember?.runtimeState === "running" ||
          readiness.targetMember?.runtimeState === "waiting",
        targetMuted: readiness.targetMember?.status === "muted",
        seq: null,
        autoDispatchEnabled: Boolean(this.#getAutoDispatchEnabled()),
        idleCandidates: readiness.idleCandidates,
      };
    }

    // Immediate dispatch (`mode === "now"` or `mode === "auto"` when ready)
    if (!room) {
      throw new Error("Direct dispatch is only available for local Group Chat rooms.");
    }
    const sendTarget =
      readiness.targetMember && readiness.targetMember.status !== "removed"
        ? readiness.targetMember
        : getRoomLeader(room);
    const customMsg = message !== undefined ? message : task.dispatchMessage;
    const content = buildDispatchChatMessage({
      task,
      targetMember: sendTarget,
      room,
      locale: effectiveLocale,
      customMessage: customMsg,
      isAutoDispatch: false,
    });
    const posted = await this.#bridge.postGroupMessage({
      roomId: room.roomId,
      content,
      targetMemberIds: sendTarget ? [sendTarget.memberId] : undefined,
      replyToSeq: task.sourceMessageSeq ?? undefined,
      notice: false,
    });
    const seq = posted?.message?.seq ?? null;
    const recorded = await this.#store.updateTask(scopeId, task.id, {
      dispatchState: task.status === "todo" ? "dispatched" : task.dispatchState,
      recordDispatch: task.status === "todo",
      dispatchMessageSeq: seq ?? undefined,
      ...(message !== undefined ? { dispatchMessage: message } : {}),
      actor,
    });
    if (sendTarget) {
      this.#memberLastAutoDispatchAt.set(sendTarget.memberId, Date.now());
    }
    await this.syncWatcher();
    return {
      action: "dispatched",
      sent: true,
      queued: false,
      queueReason: null,
      board: recorded.board,
      task: recorded.task,
      room,
      seq,
      targetName: sendTarget ? sendTarget.displayName : null,
      targetMemberId: sendTarget ? sendTarget.memberId : null,
      targetRuntimeState: sendTarget?.runtimeState ?? "idle",
      targetBusy: sendTarget?.runtimeState === "running" || sendTarget?.runtimeState === "waiting",
      targetMuted: sendTarget?.status === "muted",
      awakenedCount: Array.isArray(posted?.awakenedMemberIds) ? posted.awakenedMemberIds.length : 0,
      idleCandidates: listIdleCandidates(room, sendTarget?.memberId ?? null),
    };
  }

  /**
   * Run a single background pass over all boards with queued tasks and automatically
   * dispatch ready tasks whose target member has become stably idle.
   */
  async sweepOnce() {
    if (this.#disposed || this.#sweeping) return { dispatched: [], scannedBoards: 0 };
    if (!this.#getAutoDispatchEnabled()) {
      this.#stopTimer();
      return { dispatched: [], scannedBoards: 0 };
    }
    this.#sweeping = true;
    const dispatched = [];
    let scannedBoards = 0;
    try {
      const allBoards = await this.#store.listAllBoards();
      const boardsWithQueue = allBoards.filter((b) =>
        b.tasks.some((t) => t.status === "todo" && t.dispatchState === "queued"),
      );
      if (boardsWithQueue.length === 0) {
        this.#stopTimer();
        return { dispatched, scannedBoards: 0 };
      }

      const [runtimeMap, bridgeStatus] = await Promise.all([
        this.#bridge.getThreadRuntimeMap(),
        this.#bridge.getBridgeStatus(),
      ]);
      const now = Date.now();
      const dispatchedMembersThisPass = new Set();

      for (const initialBoard of boardsWithQueue) {
        scannedBoards += 1;
        const rawRoom = await getGroupRoom(this.#hostDataDir, initialBoard.scopeId);
        if (!rawRoom) continue;
        const room = await this.#bridge.enrichRoom(rawRoom, runtimeMap);
        if (!room) continue;

        // Track idle transition timestamps for every active member in this room.
        // Reset idle stability window if the member's threadId changed (e.g. groups/member/reset or rebind).
        for (const m of room.members) {
          if (m.status === "removed") continue;
          const prevThreadId = this.#memberLastThreadId.get(m.memberId);
          if (prevThreadId && prevThreadId !== m.threadId) {
            this.#memberIdleSince.delete(m.memberId);
          }
          this.#memberLastThreadId.set(m.memberId, m.threadId);
          const rt = m.runtimeState ?? "idle";
          if (rt === "running" || rt === "waiting" || m.hasPendingWake) {
            this.#memberIdleSince.delete(m.memberId);
          } else if (!this.#memberIdleSince.has(m.memberId)) {
            this.#memberIdleSince.set(m.memberId, now);
          }
        }

        const queuedTasks = initialBoard.tasks
          .filter((t) => t.status === "todo" && t.dispatchState === "queued")
          .sort((a, b) => queuePriorityRank(a) - queuePriorityRank(b) || a.shortId - b.shortId);

        for (const candidate of queuedTasks) {
          const backoffUntil = this.#taskFailureBackoffUntil.get(candidate.id) ?? 0;
          if (backoffUntil > now) continue;

          // Re-read latest board snapshot inside loop to avoid acting on stale data
          const freshBoard = await this.#store.getBoard(initialBoard.scopeId);
          const freshTask = freshBoard.tasks.find((t) => t.id === candidate.id);
          if (!freshTask || freshTask.status !== "todo" || freshTask.dispatchState !== "queued") {
            continue;
          }

          const readiness = evaluateDispatchReadiness({
            task: freshTask,
            board: freshBoard,
            room,
            bridgeAvailable: bridgeStatus.available,
            allowLeaderFallback: false,
          });

          if (!readiness.canDispatchNow) {
            const failoverReasons = new Set([
              "member_removed",
              "member_muted",
              "member_unavailable",
              "member_reply_failure",
              "role_group_unassigned",
            ]);
            if (
              this.#getAutoFailoverEnabled() &&
              failoverReasons.has(readiness.queueReason) &&
              readiness.depState.ready &&
              !room.relayPaused
            ) {
              const priorAutoCount = freshTask.autoFailoverCount ?? 0;
              const sameGroup = findFallbackCandidates(freshTask, room, freshBoard, {
                sameGroupOnly: true,
              });
              const chosen = sameGroup.find((c) => !c.previouslyHandedOff) ?? null;
              if (chosen && priorAutoCount < MAX_AUTO_FAILOVER_PER_TASK) {
                const toMember = room.members.find((m) => m.memberId === chosen.memberId) ?? null;
                if (toMember) {
                  const locale = this.#getDefaultLocale();
                  const packet = buildHandoffPacket({
                    task: freshTask,
                    room,
                    fromMember: readiness.targetMember,
                    fromName: freshTask.assignee,
                    toMember,
                    reason: readiness.queueReason,
                    locale,
                  });
                  await this.#store
                    .updateTask(initialBoard.scopeId, freshTask.id, {
                      assignee: formatMemberLabel(toMember),
                      assigneeMemberId: toMember.memberId,
                      roleGroupId: freshTask.roleGroupId || chosen.groupId || null,
                      dispatchState: "queued",
                      queueReason: chosen.isIdle ? "failover_ready" : "member_busy",
                      dispatchMessage: packet.text.slice(0, 500),
                      autoFailoverCount: priorAutoCount + 1,
                      handoffEntry: {
                        at: new Date().toISOString(),
                        fromMemberId: readiness.targetMember?.memberId ?? freshTask.assigneeMemberId ?? null,
                        fromName: readiness.targetMember?.displayName ?? freshTask.assignee ?? null,
                        toMemberId: toMember.memberId,
                        toName: formatMemberLabel(toMember),
                        reason: readiness.queueReason,
                        note: null,
                        actor: "board-failover",
                        mode: "queue",
                        fromCwd: packet.fromCwd,
                        toCwd: packet.toCwd,
                        auto: true,
                      },
                      actor: "board-failover",
                    })
                    .catch(() => undefined);
                  continue;
                }
              } else if (priorAutoCount >= MAX_AUTO_FAILOVER_PER_TASK) {
                const isZh = String(this.#getDefaultLocale()).toLowerCase().startsWith("zh");
                await this.#store
                  .updateTask(initialBoard.scopeId, freshTask.id, {
                    status: "blocked",
                    needsHuman: true,
                    dispatchState: "none",
                    progressNote: isZh
                      ? `自动故障转移已达上限（${MAX_AUTO_FAILOVER_PER_TASK} 次），请人工或领队指定接手角色。`
                      : `Auto-failover limit (${MAX_AUTO_FAILOVER_PER_TASK}) reached; please reassign manually.`,
                    actor: "board-failover",
                  })
                  .catch(() => undefined);
                continue;
              }
            }
            // Keep stored queueReason fresh so UI reflects live reason (e.g. member_busy -> relay_paused)
            if (readiness.queueReason && readiness.queueReason !== freshTask.queueReason) {
              await this.#store
                .updateTask(initialBoard.scopeId, freshTask.id, {
                  queueReason: readiness.queueReason,
                  actor: "board-dispatcher",
                })
                .catch(() => undefined);
            }
            continue;
          }

          const member = readiness.targetMember;
          if (!member || dispatchedMembersThisPass.has(member.memberId)) continue;

          // Respect idle stability debounce (avoids firing during brief tool-call gaps)
          const idleSince = this.#memberIdleSince.get(member.memberId) ?? now;
          const queuedAtMs = freshTask.queuedAt ? Date.parse(freshTask.queuedAt) || 0 : 0;
          const effectiveIdleStart = Math.max(idleSince, queuedAtMs);
          if (now - effectiveIdleStart < this.#idleStableMs) {
            continue;
          }

          // Respect per-member cooldown to prevent rapid-fire pings
          const lastAt = this.#memberLastAutoDispatchAt.get(member.memberId) ?? 0;
          if (now - lastAt < this.#memberCooldownMs) {
            continue;
          }

          // Dedup guard: skip auto-posting if a recent group message posted after `queuedAt`
          // already mentioned this member with `#shortId`
          if (queuedAtMs > 0) {
            const recent = await readGroupMessages(this.#hostDataDir, room.roomId, {
              limit: 8,
              includePrivate: false,
              viewerMemberId: member.memberId,
            }).catch(() => ({ messages: [] }));
            const shortTokenRe = new RegExp(`#${freshTask.shortId}(?!\\d)`, "u");
            const alreadyMentioned = recent.messages.find((msg) => {
              const msgTs = msg.createdAt ? Date.parse(msg.createdAt) || 0 : 0;
              if (msgTs < queuedAtMs) return false;
              const mentionsTarget =
                Array.isArray(msg.mentionedMemberIds) &&
                msg.mentionedMemberIds.includes(member.memberId);
              return mentionsTarget && shortTokenRe.test(msg.excerpt || "");
            });
            if (alreadyMentioned) {
              await this.#store.updateTask(initialBoard.scopeId, freshTask.id, {
                dispatchState: "dispatched",
                recordDispatch: true,
                dispatchMessageSeq: alreadyMentioned.seq,
                actor: "board-dispatcher",
              });
              dispatchedMembersThisPass.add(member.memberId);
              continue;
            }
          }

          // Identify any earlier in_progress tasks still open for this member so we can gently remind them
          const openInProgress = freshBoard.tasks.filter(
            (t) =>
              t.id !== freshTask.id &&
              t.status === "in_progress" &&
              isTaskAssignedToMember(t, member, room),
          );

          const content = buildDispatchChatMessage({
            task: freshTask,
            targetMember: member,
            room,
            locale: this.#getDefaultLocale(),
            customMessage: freshTask.dispatchMessage,
            isAutoDispatch: true,
            openInProgressTasks: openInProgress,
          });

          try {
            const posted = await this.#bridge.postGroupMessage({
              roomId: room.roomId,
              content,
              targetMemberIds: [member.memberId],
              replyToSeq: freshTask.sourceMessageSeq ?? undefined,
              notice: false,
            });
            const seq = posted?.message?.seq ?? null;
            await this.#store.updateTask(initialBoard.scopeId, freshTask.id, {
              dispatchState: "dispatched",
              recordDispatch: true,
              dispatchMessageSeq: seq ?? undefined,
              actor: "board-dispatcher",
            });
            this.#memberLastAutoDispatchAt.set(member.memberId, Date.now());
            this.#taskFailureBackoffUntil.delete(freshTask.id);
            dispatchedMembersThisPass.add(member.memberId);
            dispatched.push({
              scopeId: initialBoard.scopeId,
              taskId: freshTask.id,
              shortId: freshTask.shortId,
              memberId: member.memberId,
              memberName: member.displayName,
              seq,
            });
          } catch {
            this.#taskFailureBackoffUntil.set(freshTask.id, Date.now() + this.#failureBackoffMs);
          }
        }
      }

      // If no queued tasks remain after this pass, stop the background timer cleanly
      const stillQueued = await this.#hasAnyQueuedTasks();
      if (!stillQueued) {
        this.#stopTimer();
      }
      return { dispatched, scannedBoards };
    } finally {
      this.#sweeping = false;
    }
  }
}
