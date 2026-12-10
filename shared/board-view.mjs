import {
  buildFollowUpPrompt,
  buildGroupMemoryProtocol,
  copyToClipboard,
  escapeHtml,
  formatRelativeTime,
  renderSafeMarkdown,
  resolveMemberAccentColor,
} from "./format.mjs";
import { createTranslator } from "./i18n.mjs";

const STATUS_ORDER = ["todo", "in_progress", "blocked", "done", "cancelled"];
const PRIORITY_ORDER = ["high", "normal", "low"];
const FILTERS = ["all", "queued", "needsHuman", "active", "todo", "done"];
const MAX_BLOCKED_BY_ROWS = 10;

const PLUS_ICON_SVG =
  '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
  '<path d="M8 3.25v9.5M3.25 8h9.5" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/>' +
  "</svg>";

const CLOSE_ICON_SVG =
  '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
  '<path d="M4.25 4.25l7.5 7.5M11.75 4.25l-7.5 7.5" stroke="currentColor" stroke-width="1.65" stroke-linecap="round"/>' +
  "</svg>";

function stripAt(text) {
  return String(text ?? "").trim().replace(/^@+/u, "").trim();
}

function resolveMemberForTask(room, task) {
  if (!room || !Array.isArray(room.members)) return null;
  if (task.assigneeMemberId) {
    const byId = room.members.find((m) => m.memberId === task.assigneeMemberId);
    if (byId) return byId;
  }
  if (task.assignee) {
    const norm = stripAt(task.assignee).toLowerCase();
    return (
      room.members.find((m) => m.displayName.toLowerCase() === norm && m.status !== "removed") ??
      room.members.find((m) => m.handle.toLowerCase() === norm && m.status !== "removed") ??
      room.members.find((m) => m.displayName.toLowerCase() === norm) ??
      null
    );
  }
  return null;
}

function resolveActorDisplayName(room, actor) {
  const clean = stripAt(actor);
  if (!clean) return "";
  if (room && Array.isArray(room.members)) {
    const lower = clean.toLowerCase();
    const matched =
      room.members.find(
        (m) =>
          m.status !== "removed" &&
          (m.displayName.toLowerCase() === lower || m.handle.toLowerCase() === lower),
      ) ??
      room.members.find(
        (m) => m.displayName.toLowerCase() === lower || m.handle.toLowerCase() === lower,
      );
    if (matched) return matched.displayName;
  }
  return clean;
}

function parseBlockedByRows(rows, excludeShortId = null) {
  if (!Array.isArray(rows)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of rows) {
    const trimmed = String(raw ?? "").trim();
    if (!trimmed) continue;
    const match = /^#?(\d+)$/u.exec(trimmed);
    let val = trimmed;
    if (match) {
      const n = Number.parseInt(match[1], 10);
      if (Number.isInteger(n) && n > 0) {
        if (n === excludeShortId) continue;
        val = n;
      }
    }
    const key = typeof val === "number" ? `n:${val}` : `s:${val.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(val);
    if (out.length >= MAX_BLOCKED_BY_ROWS) break;
  }
  return out;
}

function formatBlockedByItemForInput(item) {
  if (typeof item === "number") return `#${item}`;
  return String(item ?? "").trim();
}

function getDepState(task, tasksByShortId) {
  const deps = Array.isArray(task.blockedBy) ? task.blockedBy : [];
  if (deps.length === 0) return { hasDeps: false, pending: [], textDeps: [], ready: true };
  const pending = [];
  const textDeps = [];
  for (const dep of deps) {
    if (typeof dep === "number") {
      const depTask = tasksByShortId.get(dep);
      if (depTask && depTask.status !== "done" && depTask.status !== "cancelled") {
        pending.push(dep);
      }
    } else if (typeof dep === "string" && dep.trim()) {
      textDeps.push(dep.trim());
    }
  }
  return {
    hasDeps: deps.length > 0,
    pending,
    textDeps,
    ready: pending.length === 0 && textDeps.length === 0,
  };
}

function isTaskQueuedOrClaimable(task) {
  if (task.status !== "todo") return false;
  if (task.dispatchState === "queued" || task.dispatchState === "dispatched") return true;
  return !task.assigneeMemberId && !stripAt(task.assignee);
}

function filterTasks(tasks, filter, memberFilterId, room) {
  let list = tasks;
  if (filter === "queued") {
    list = list.filter(isTaskQueuedOrClaimable);
  } else if (filter === "needsHuman") {
    list = list.filter((t) => t.needsHuman && t.status !== "done" && t.status !== "cancelled");
  } else if (filter === "active") {
    list = list.filter((t) => t.status === "in_progress" || t.status === "blocked");
  } else if (filter === "todo") {
    list = list.filter((t) => t.status === "todo");
  } else if (filter === "done") {
    list = list.filter((t) => t.status === "done" || t.status === "cancelled");
  }
  if (memberFilterId) {
    const targetMember = (room?.members ?? []).find((m) => m.memberId === memberFilterId) ?? null;
    list = list.filter((t) => {
      if (t.assigneeMemberId === memberFilterId) return true;
      if (!targetMember || !t.assignee) return false;
      const norm = stripAt(t.assignee).toLowerCase();
      return (
        norm === targetMember.displayName.toLowerCase() ||
        norm === targetMember.handle.toLowerCase()
      );
    });
  }
  return list;
}

function sortTasks(tasks) {
  const rank = (t) => {
    if (t.status === "done") return 6;
    if (t.status === "cancelled") return 7;
    if (t.needsHuman) return 0;
    if (t.status === "blocked") return 1;
    if (t.status === "in_progress" && t.priority === "high") return 2;
    if (t.status === "in_progress") return 3;
    if (t.priority === "high") return 4;
    return 5;
  };
  return [...tasks].sort((a, b) => rank(a) - rank(b) || a.shortId - b.shortId);
}

/**
 * Reusable Group Task Board UI mounted inside either:
 * - Web Right Sidebar tab (compact mode)
 * - Cross-platform Page right pane (full mode)
 */
export function mountTaskBoardView({
  root,
  invoke,
  getLocale,
  signal,
  compact = false,
  initialScopeId = null,
  initialSessionId = null,
  allowScopeSwitch = true,
  onBoardChanged = null,
  onNavigateThread = null,
  onTitleChange = null,
  onAutoCollabChange = null,
}) {
  const state = {
    locale: getLocale(),
    mode: "group",
    scopeId: initialScopeId,
    boundSessionScopeId: null,
    sessionId: initialSessionId,
    manualScopeOverride: Boolean(initialScopeId),
    room: null,
    rooms: [],
    board: { scopeId: initialScopeId ?? "", boardVersion: 0, tasks: [] },
    counts: {
      total: 0,
      open: 0,
      todo: 0,
      inProgress: 0,
      blocked: 0,
      done: 0,
      cancelled: 0,
      needsHuman: 0,
      queued: 0,
      dispatchedPending: 0,
      unassignedOpen: 0,
    },
    brief: "",
    sourceMessages: {},
    memoryInfo: null,
    mcp: { running: false, port: null, url: null, error: null },
    bridge: { available: false, hasActivityApi: false, hasHarnessApi: false },
    dispatcher: { enabled: false, watching: false },
    pollIntervalSec: 2,
    defaultAssignLeader: true,
    autoDispatchOnIdle: false,
    filter: "all",
    memberFilterId: null,
    reassigningTaskId: null,
    showCreateOptions: false,
    createDraft: {
      title: "",
      assignee: null, // null means "use default (leader in Leader Mode)"
      priority: "normal",
      blockedByItems: [""],
      progressNote: "",
      needsHuman: false,
      notifyGroup: false,
    },
    showRecentMessages: false,
    recentMessages: [],
    recentMessagesLoading: false,
    pickedSourceMessageSeq: null,
    pickedAttachments: [],
    selectedTaskId: null,
    detailDraft: null,
    detailMode: "edit",
    detailDirty: false,
    pendingExternalVersion: null,
    confirmDeleteTaskId: null,
    confirmClearDone: false,
    loading: true,
    busy: false,
    toast: null,
    error: null,
  };

  let toastTimer = null;
  let confirmTimer = null;
  let pollTimer = null;
  let loadSeq = 0;
  let activeLoadSeq = 0;
  let sessionSeq = 0;
  let postingNotice = false;
  let disposed = false;

  const t = (key, vars) => createTranslator(state.locale)(key, vars);

  function notifyHostTitle() {
    if (!onTitleChange) return;
    onTitleChange({
      counts: state.counts,
      room: state.room,
      locale: state.locale,
    });
  }

  function showToast(message) {
    state.toast = message;
    renderToastOnly();
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      state.toast = null;
      renderToastOnly();
    }, 2600);
  }

  function renderToastOnly() {
    const el = root.querySelector("[data-gtb-toast]");
    if (!el) return;
    if (state.toast) {
      el.textContent = state.toast;
      el.hidden = false;
    } else {
      el.textContent = "";
      el.hidden = true;
    }
  }

  function armConfirmReset() {
    if (confirmTimer) clearTimeout(confirmTimer);
    confirmTimer = setTimeout(() => {
      if (state.confirmDeleteTaskId !== null || state.confirmClearDone) {
        if (state.selectedTaskId) {
          captureDetailDraftFromDom();
        }
        state.confirmDeleteTaskId = null;
        state.confirmClearDone = false;
        render();
      }
    }, 3200);
  }

  function isUserEditing() {
    const active = root.getRootNode?.()?.activeElement ?? document.activeElement;
    if (active && root.contains(active)) {
      const tag = active.tagName?.toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
        if (active.hasAttribute("data-gtb-quick-title") && !active.value.trim()) {
          return false;
        }
        return true;
      }
    }
    return state.detailDirty;
  }

  function roomSignature(room) {
    if (!room) return "";
    const memberSig = (room.members ?? [])
      .map((m) => `${m.memberId}:${m.displayName}:${m.status}:${m.runtimeState ?? ""}:${m.isLeader ? 1 : 0}`)
      .join(",");
    return `${room.roomId}|${room.rosterVersion}|${room.memoryVersion}|${room.relayPaused ? 1 : 0}|${room.leaderMemberId ?? ""}|${memberSig}`;
  }

  async function loadBoard({ silent = false } = {}) {
    if (disposed) return;
    if (silent && activeLoadSeq !== 0) return;
    const reqSeq = ++loadSeq;
    activeLoadSeq = reqSeq;
    const requestedScopeId = state.scopeId;
    const requestedSessionId = state.sessionId;
    const requestedManualOverride = state.manualScopeOverride;
    if (!silent) {
      state.loading = true;
      state.error = null;
      render();
    }
    try {
      const payload = await invoke("context.resolve", {
        ...(requestedManualOverride && requestedScopeId ? { scopeId: requestedScopeId } : {}),
        ...(requestedSessionId ? { sessionId: requestedSessionId } : {}),
        locale: state.locale,
      });
      if (disposed || reqSeq !== loadSeq) return;
      const incomingVersion = payload?.board?.boardVersion ?? 0;
      const sameScope = payload?.scopeId === state.scopeId;
      const sameRoomMeta = roomSignature(payload?.room) === roomSignature(state.room);
      const sameMemory =
        payload?.memoryInfo?.version === state.memoryInfo?.version &&
        payload?.memoryInfo?.hasBoardProtocol === state.memoryInfo?.hasBoardProtocol;
      const sameBridge = payload?.bridge?.available === state.bridge.available;
      const incomingDefaultLeader =
        typeof payload?.defaultAssignLeader === "boolean"
          ? payload.defaultAssignLeader
          : state.defaultAssignLeader;
      const incomingAutoDispatch =
        typeof payload?.autoDispatchOnIdle === "boolean"
          ? payload.autoDispatchOnIdle
          : state.autoDispatchOnIdle;

      if (silent && sameScope && incomingVersion < state.board.boardVersion) {
        return;
      }

      if (
        silent &&
        sameScope &&
        incomingVersion === state.board.boardVersion &&
        sameRoomMeta &&
        sameMemory &&
        sameBridge &&
        incomingDefaultLeader === state.defaultAssignLeader &&
        incomingAutoDispatch === state.autoDispatchOnIdle &&
        payload?.mcp?.running === state.mcp.running &&
        payload?.mcp?.port === state.mcp.port
      ) {
        return;
      }
      if (silent && sameScope && isUserEditing()) {
        if (incomingVersion > state.board.boardVersion) {
          state.pendingExternalVersion = incomingVersion;
          renderBannerOnly();
        }
        return;
      }

      if (sameScope && !state.selectedTaskId) {
        captureCreateDraftFromDom();
      }
      state.mode = payload.mode ?? "session";
      state.scopeId = payload.scopeId ?? state.scopeId;
      state.boundSessionScopeId = payload.boundSessionScopeId ?? null;
      state.room = payload.room ?? null;
      state.rooms = Array.isArray(payload.rooms) ? payload.rooms : [];
      state.board = payload.board ?? { scopeId: state.scopeId, boardVersion: 0, tasks: [] };
      state.counts = payload.counts ?? state.counts;
      state.brief = payload.brief ?? "";
      state.sourceMessages = payload.sourceMessages ?? {};
      state.memoryInfo = payload.memoryInfo ?? null;
      state.mcp = payload.mcp ?? state.mcp;
      state.bridge = payload.bridge ?? state.bridge;
      state.dispatcher = payload.dispatcher ?? state.dispatcher;
      state.pollIntervalSec = payload.pollIntervalSec ?? state.pollIntervalSec;
      state.defaultAssignLeader = incomingDefaultLeader;
      state.autoDispatchOnIdle = incomingAutoDispatch;
      if (!state.autoDispatchOnIdle && state.filter === "queued") {
        state.filter = "all";
      }
      state.pendingExternalVersion = null;
      state.loading = false;
      state.error = null;
      if (
        state.memberFilterId &&
        !(state.room?.members ?? []).some((m) => m.memberId === state.memberFilterId && m.status !== "removed")
      ) {
        state.memberFilterId = null;
      }
      if (state.selectedTaskId) {
        const currentTask =
          state.board.tasks.find((item) => item.id === state.selectedTaskId) ?? null;
        if (!currentTask) {
          state.selectedTaskId = null;
          state.detailDraft = null;
          state.detailDirty = false;
        } else if (!state.detailDirty) {
          initDetailDraft(currentTask);
        }
      }
      notifyHostTitle();
      render();
      restartPolling();
    } catch (error) {
      if (disposed || reqSeq !== loadSeq) return;
      state.loading = false;
      if (!silent) {
        state.error = t("error.load", {
          message: error instanceof Error ? error.message : String(error),
        });
        render();
      }
    } finally {
      if (activeLoadSeq === reqSeq) {
        activeLoadSeq = 0;
      }
    }
  }

  function renderBannerOnly() {
    const banner = root.querySelector("[data-gtb-update-banner]");
    if (!banner) return;
    if (state.pendingExternalVersion !== null) {
      banner.hidden = false;
      const label = banner.querySelector("[data-gtb-update-text]");
      if (label) {
        label.textContent = t("banner.externalUpdate", { version: state.pendingExternalVersion });
      }
    } else {
      banner.hidden = true;
    }
  }

  function restartPolling() {
    if (pollTimer) clearInterval(pollTimer);
    if (disposed) return;
    const ms = Math.max(1, Math.min(30, Number(state.pollIntervalSec) || 2)) * 1000;
    pollTimer = setInterval(() => {
      if (disposed || document.visibilityState === "hidden") return;
      void loadBoard({ silent: true });
    }, ms);
  }

  function activeMembers() {
    const list = (state.room?.members ?? []).filter((m) => m.status !== "removed");
    // Always surface the room leader first in Leader Mode.
    return [...list].sort((a, b) => (b.isLeader ? 1 : 0) - (a.isLeader ? 1 : 0));
  }

  function getRoomLeaderMember() {
    if (state.mode !== "group" || !state.room?.leaderMemberId) return null;
    return activeMembers().find((m) => m.memberId === state.room.leaderMemberId) ?? null;
  }

  function getDefaultCreateAssigneeId() {
    if (!state.defaultAssignLeader) return "";
    const leader = getRoomLeaderMember();
    return leader ? leader.memberId : "";
  }

  function computeMemberWorkloadMap() {
    const map = new Map();
    if (!state.room) return map;
    for (const task of state.board.tasks) {
      if (task.status === "done" || task.status === "cancelled") continue;
      const m = resolveMemberForTask(state.room, task);
      if (!m) continue;
      const entry = map.get(m.memberId) ?? { open: 0, inProgress: 0, queued: 0 };
      entry.open += 1;
      if (task.status === "in_progress") entry.inProgress += 1;
      if (task.status === "todo" && task.dispatchState === "queued") entry.queued += 1;
      map.set(m.memberId, entry);
    }
    return map;
  }

  function formatQueueReasonLabel(reason) {
    const key = reason ? `queue.reason.${reason}` : "queue.reason.manual_queue";
    const translated = t(key);
    return translated === key ? t("queue.reason.manual_queue") : translated;
  }

  function renderMemberOptions(selectedAssignee, selectedMemberId = null) {
    const members = activeMembers();
    const workloadMap = computeMemberWorkloadMap();
    const opts = [`<option value="">${escapeHtml(t("new.unassigned"))}</option>`];
    const rawSelected = stripAt(selectedAssignee);
    const normSelected = rawSelected.toLowerCase();
    let matched = !rawSelected && !selectedMemberId;
    for (const m of members) {
      const val = m.memberId;
      const isSelected =
        (selectedMemberId && selectedMemberId === m.memberId) ||
        (normSelected &&
          (normSelected === m.displayName.toLowerCase() || normSelected === m.handle.toLowerCase()));
      if (isSelected) matched = true;
      const wl = workloadMap.get(m.memberId);
      const tags = [];
      if (m.isLeader) tags.push(t("hud.leaderBadge"));
      if (m.status === "muted") tags.push(t("card.assigneeMuted"));
      if (m.runtimeState === "running") tags.push(t("hud.memberWorking"));
      else if (m.runtimeState === "waiting") tags.push(t("hud.memberWaiting"));
      else if (m.status !== "muted") tags.push(t("hud.memberIdle"));
      if (wl && wl.open > 0) tags.push(`${wl.open}`);
      const prefix = m.isLeader ? "★ " : "";
      const suffix = tags.length > 0 ? ` [${tags.join(" · ")}]` : "";
      opts.push(
        `<option value="${escapeHtml(val)}"${isSelected ? " selected" : ""}>${escapeHtml(
          `${prefix}${m.displayName}${suffix}`,
        )}</option>`,
      );
    }
    if (!matched) {
      const removedMember = selectedMemberId
        ? (state.room?.members ?? []).find(
            (m) => m.memberId === selectedMemberId && m.status === "removed",
          ) ?? null
        : null;
      if (removedMember) {
        opts.push(
          `<option value="${escapeHtml(removedMember.memberId)}" selected>${escapeHtml(
            `${removedMember.displayName} [${t("card.assigneeRemoved")}]`,
          )}</option>`,
        );
      } else if (rawSelected) {
        opts.push(
          `<option value="${escapeHtml(rawSelected)}" selected>${escapeHtml(rawSelected)}</option>`,
        );
      }
    }
    return opts.join("");
  }

  function renderCollabModeBar() {
    const isOn = state.autoDispatchOnIdle === true;
    const titleAttr = isOn ? t("hud.autoCollabTitleOn") : t("hud.autoCollabTitleOff");
    const offlineHint =
      isOn && state.mode === "group" && !state.bridge.available
        ? `<span class="gtb-collab-hint">${escapeHtml(t("hud.autoCollabBridgeOffline"))}</span>`
        : "";
    return `
      <div class="gtb-collab-bar${isOn ? " is-on" : ""}">
        <button
          type="button"
          class="gtb-collab-toggle${isOn ? " is-on" : ""}"
          data-gtb-toggle-auto-dispatch
          role="switch"
          aria-checked="${isOn ? "true" : "false"}"
          title="${escapeHtml(titleAttr)}"
        >
          <span class="gtb-collab-toggle-left">
            <span class="gtb-collab-dot"></span>
            <span class="gtb-collab-name">${escapeHtml(t("hud.autoCollabLabel"))}</span>
            <span class="gtb-collab-state">${escapeHtml(isOn ? t("hud.autoCollabStateOn") : t("hud.autoCollabStateOff"))}</span>
          </span>
          <span class="gtb-collab-toggle-right">
            <span class="gtb-collab-action">${escapeHtml(isOn ? t("hud.autoCollabActionDisable") : t("hud.autoCollabActionEnable"))}</span>
            <span class="gtb-switch-track" aria-hidden="true"><span class="gtb-switch-thumb"></span></span>
          </span>
        </button>
        ${offlineHint}
      </div>
    `;
  }

  function renderGroupHud() {
    if (state.mode !== "group" || !state.room) return "";
    const room = state.room;
    const members = activeMembers();
    const leaderPill = room.leaderMemberId
      ? `<span class="gtb-hud-pill is-leader${room.leaderMuted ? " is-muted" : ""}">★ ${escapeHtml(
          room.leaderMuted
            ? t("hud.leaderMuted", { name: room.leaderDisplayName ?? "Leader" })
            : t("hud.leaderMode", { name: room.leaderDisplayName ?? "Leader" }),
        )}</span>`
      : `<span class="gtb-hud-pill">${escapeHtml(t("hud.peerMode"))}</span>`;

    const relayPill = room.relayPaused
      ? `<span class="gtb-hud-pill is-danger">⏸ ${escapeHtml(t("hud.relayPaused"))}</span>`
      : "";

    const queuedPill =
      state.autoDispatchOnIdle && (state.counts.queued ?? 0) > 0
        ? `<button type="button" class="gtb-hud-pill is-queued" data-gtb-filter="queued">⏳ ${escapeHtml(t("hud.queuedBadge", { count: state.counts.queued }))}</button>`
        : "";

    const mem = state.memoryInfo;
    const memBtn = state.bridge.available
      ? `<button type="button" class="gtb-hud-action${mem?.hasBoardProtocol ? " is-synced" : " is-accent"}" data-gtb-sync-memory title="${escapeHtml(
          mem?.hasBoardProtocol ? t("header.syncMemoryUpdate") : t("header.syncMemory"),
        )}">${escapeHtml(
          mem?.hasBoardProtocol
            ? `✓ ${t("header.memorySynced", { version: mem.version })}`
            : t("header.syncMemory"),
        )}</button>`
      : mem?.hasBoardProtocol
        ? `<span class="gtb-hud-pill is-ok">✓ ${escapeHtml(t("header.memorySynced", { version: mem.version }))}</span>`
        : "";

    const workloadMap = computeMemberWorkloadMap();

    const rosterHtml =
      members.length > 0
        ? `<div class="gtb-roster-bar">
            <button type="button" class="gtb-member-chip${state.memberFilterId === null ? " is-active" : ""}" data-gtb-member-filter="">
              ${escapeHtml(t("hud.allMembers"))}
            </button>
            ${members
              .map((m) => {
                const color = resolveMemberAccentColor(m.accentColor, m.displayName);
                const wl = workloadMap.get(m.memberId) ?? { open: 0, inProgress: 0, queued: 0 };
                const rtClass =
                  m.runtimeState === "running"
                    ? " is-working"
                    : m.runtimeState === "waiting"
                      ? " is-waiting"
                      : "";
                const statusDesc =
                  m.runtimeState === "running"
                    ? t("hud.memberWorking")
                    : m.runtimeState === "waiting"
                      ? t("hud.memberWaiting")
                      : m.status === "muted"
                        ? t("hud.memberMuted")
                        : t("hud.memberIdle");
                const extraDesc = [
                  statusDesc,
                  state.autoDispatchOnIdle && wl.queued > 0 ? t("hud.queuedBadge", { count: wl.queued }) : "",
                  m.note || m.roleName || "",
                ]
                  .filter(Boolean)
                  .join(" · ");
                const navBtn = onNavigateThread
                  ? `<span class="gtb-member-jump" data-gtb-open-thread="${escapeHtml(m.threadId)}" title="${escapeHtml(t("hud.openThread", { name: m.displayName }))}">↗</span>`
                  : "";
                return `<button type="button" class="gtb-member-chip${state.memberFilterId === m.memberId ? " is-active" : ""}${m.status === "muted" ? " is-muted" : ""}${rtClass}" data-gtb-member-filter="${escapeHtml(m.memberId)}" title="${escapeHtml(extraDesc)}">
                  <span class="gtb-member-dot" style="background:${escapeHtml(color)}"></span>
                  ${m.isLeader ? '<span class="gtb-leader-star">★</span>' : ""}
                  <span class="gtb-member-name">${escapeHtml(m.displayName)}</span>
                  ${m.runtimeState === "running" ? '<span class="gtb-rt-dot is-running"></span>' : ""}
                  ${m.runtimeState === "waiting" ? '<span class="gtb-rt-dot is-waiting"></span>' : ""}
                  ${wl.open > 0 ? `<span class="gtb-pill-count">${wl.open}</span>` : ""}
                  ${navBtn}
                </button>`;
              })
              .join("")}
          </div>`
        : "";

    return `
      <div class="gtb-hud">
        <div class="gtb-hud-row">
          ${leaderPill}
          ${relayPill}
          ${queuedPill}
          ${memBtn}
        </div>
        ${rosterHtml}
      </div>
    `;
  }

  function resetCreateDraft() {
    state.createDraft = {
      title: "",
      assignee: null,
      priority: "normal",
      blockedByItems: [""],
      progressNote: "",
      needsHuman: false,
      notifyGroup: false,
    };
  }

  function initDetailDraft(task) {
    if (!task) {
      state.detailDraft = null;
      return;
    }
    const items =
      Array.isArray(task.blockedBy) && task.blockedBy.length > 0
        ? task.blockedBy.map(formatBlockedByItemForInput)
        : [""];
    const resolvedMember = resolveMemberForTask(state.room, task);
    state.detailDraft = {
      taskId: task.id,
      title: task.title,
      status: task.status,
      priority: task.priority ?? "normal",
      assignee: resolvedMember?.displayName ?? task.assignee ?? "",
      assigneeMemberId: resolvedMember?.memberId ?? task.assigneeMemberId ?? null,
      needsHuman: task.needsHuman === true,
      progressNote: task.progressNote ?? "",
      detail: task.detail ?? "",
      blockedByItems: items,
    };
  }

  function captureCreateDraftFromDom() {
    const titleEl = root.querySelector("[data-gtb-quick-title]");
    if (titleEl) state.createDraft.title = titleEl.value;
    const assigneeEl = root.querySelector("[data-gtb-create-assignee]");
    if (assigneeEl) state.createDraft.assignee = assigneeEl.value;
    const priorityEl = root.querySelector("[data-gtb-create-priority]");
    if (priorityEl) state.createDraft.priority = priorityEl.value;
    const noteEl = root.querySelector("[data-gtb-create-note]");
    if (noteEl) state.createDraft.progressNote = noteEl.value;
    const needsEl = root.querySelector("[data-gtb-create-needs-human]");
    if (needsEl) state.createDraft.needsHuman = needsEl.checked === true;
    const notifyEl = root.querySelector("[data-gtb-create-notify-group]");
    if (notifyEl) state.createDraft.notifyGroup = notifyEl.checked === true;
    const depInputs = root.querySelectorAll('[data-gtb-dep-input^="create:"]');
    if (depInputs.length > 0) {
      state.createDraft.blockedByItems = [...depInputs].map((el) => el.value);
    }
  }

  function captureDetailDraftFromDom() {
    if (!state.detailDraft) return;
    const titleEl = root.querySelector("[data-gtb-detail-title]");
    if (titleEl) state.detailDraft.title = titleEl.value;
    const statusEl = root.querySelector("[data-gtb-detail-status]");
    if (statusEl) state.detailDraft.status = statusEl.value;
    const prioEl = root.querySelector("[data-gtb-detail-priority]");
    if (prioEl) state.detailDraft.priority = prioEl.value;
    const assigneeEl = root.querySelector("[data-gtb-detail-assignee]");
    if (assigneeEl) {
      const val = assigneeEl.value;
      const matchedMember = val
        ? (state.room?.members ?? []).find((m) => m.memberId === val) ?? null
        : null;
      state.detailDraft.assignee = matchedMember ? matchedMember.displayName : val;
      state.detailDraft.assigneeMemberId = matchedMember ? matchedMember.memberId : null;
    }
    const needsEl = root.querySelector("[data-gtb-detail-needs-human]");
    if (needsEl) state.detailDraft.needsHuman = needsEl.checked === true;
    const noteEl = root.querySelector("[data-gtb-detail-note]");
    if (noteEl) state.detailDraft.progressNote = noteEl.value;
    const summaryEl = root.querySelector("[data-gtb-detail-summary]");
    if (summaryEl) state.detailDraft.detail = summaryEl.value;
    const depInputs = root.querySelectorAll('[data-gtb-dep-input^="detail:"]');
    if (depInputs.length > 0) {
      state.detailDraft.blockedByItems = [...depInputs].map((el) => el.value);
    }
  }

  function formatDepPreviewText(rawValue, tasksByShortId, excludeShortId = null) {
    const numMatch = /^#?(\d+)$/u.exec(String(rawValue ?? "").trim());
    if (!numMatch) return "";
    const shortId = Number.parseInt(numMatch[1], 10);
    if (!Number.isInteger(shortId) || shortId <= 0 || shortId === excludeShortId) return "";
    const linkedTask = tasksByShortId.get(shortId) ?? null;
    if (!linkedTask) return "";
    return `↳ #${linkedTask.shortId} ${linkedTask.title} · ${t(`status.${linkedTask.status}`)}`;
  }

  function renderBlockedByEditor({ target, items, excludeShortId = null, showLabel = false }) {
    const rows = Array.isArray(items) && items.length > 0 ? items : [""];
    const tasksByShortId = new Map(state.board.tasks.map((item) => [item.shortId, item]));
    const selectedShortIds = new Set(
      parseBlockedByRows(rows, excludeShortId).filter((v) => typeof v === "number"),
    );
    const hasDepSlot =
      rows.length < MAX_BLOCKED_BY_ROWS || rows.some((v) => String(v ?? "").trim() === "");
    const candidateTasks = state.board.tasks
      .filter(
        (item) =>
          item.shortId !== excludeShortId &&
          item.status !== "done" &&
          item.status !== "cancelled" &&
          !selectedShortIds.has(item.shortId),
      )
      .slice(0, 6);

    const canAddMore = rows.length < MAX_BLOCKED_BY_ROWS;
    const filledCount = rows.filter((v) => String(v ?? "").trim() !== "").length;
    const headerHtml =
      showLabel && (rows.length > 1 || filledCount > 0)
        ? `<div class="gtb-dep-header">
            <span>${escapeHtml(t("new.blockedByLabel"))}</span>
            <span class="gtb-dep-count">${rows.length}/${MAX_BLOCKED_BY_ROWS}</span>
          </div>`
        : "";

    const rowsHtml = rows
      .map((val, idx) => {
        const isFirst = idx === 0;
        const hasVal = String(val ?? "").trim() !== "";
        const showInlineClear = isFirst && (rows.length > 1 || hasVal);
        const clearLabel = rows.length > 1 ? t("new.blockedByRemove") : t("new.blockedByClear");
        const previewText = formatDepPreviewText(val, tasksByShortId, excludeShortId);
        const placeholder =
          rows.length === 1
            ? t("new.blockedByPlaceholder")
            : t("new.blockedByItemPlaceholder", { n: idx + 1 });

        const actionBtnHtml = isFirst
          ? `<button type="button" class="gtb-icon-btn gtb-dep-add-btn" data-gtb-dep-add="${target}"${
              canAddMore ? "" : " disabled"
            } title="${escapeHtml(t("new.blockedByAdd"))}" aria-label="${escapeHtml(t("new.blockedByAdd"))}">${PLUS_ICON_SVG}</button>`
          : `<button type="button" class="gtb-icon-btn gtb-dep-remove-btn" data-gtb-dep-remove="${target}:${idx}" title="${escapeHtml(t("new.blockedByRemove"))}" aria-label="${escapeHtml(t("new.blockedByRemove"))}">${CLOSE_ICON_SVG}</button>`;

        return `
          <div class="gtb-dep-item-wrap">
            <div class="gtb-dep-row">
              ${rows.length > 1 ? `<span class="gtb-dep-index">${idx + 1}</span>` : ""}
              <div class="gtb-dep-input-wrap">
                <input
                  type="text"
                  class="gtb-input gtb-dep-input${showInlineClear ? " has-inline-clear" : ""}"
                  data-gtb-dep-input="${target}:${idx}"
                  ${excludeShortId !== null ? `data-gtb-dep-exclude="${excludeShortId}"` : ""}
                  value="${escapeHtml(val)}"
                  maxlength="200"
                  placeholder="${escapeHtml(placeholder)}"
                />
                ${
                  showInlineClear
                    ? `<button type="button" class="gtb-dep-inline-remove" data-gtb-dep-remove="${target}:${idx}" title="${escapeHtml(clearLabel)}" aria-label="${escapeHtml(clearLabel)}">${CLOSE_ICON_SVG}</button>`
                    : ""
                }
              </div>
              ${actionBtnHtml}
            </div>
            <div class="gtb-dep-preview${rows.length > 1 ? " is-indented" : ""}" data-gtb-dep-preview="${target}:${idx}"${
              previewText ? "" : " hidden"
            }>${escapeHtml(previewText)}</div>
          </div>
        `;
      })
      .join("");

    const quickPickHtml =
      candidateTasks.length > 0 && hasDepSlot
        ? `<div class="gtb-dep-quick-picks">
            <span class="gtb-dep-quick-label">${escapeHtml(t("new.blockedByQuickPick"))}</span>
            ${candidateTasks
              .map(
                (item) =>
                  `<button type="button" class="gtb-dep-quick-chip" data-gtb-dep-quick="${target}:${item.shortId}" title="#${item.shortId} ${escapeHtml(item.title)}">+ #${item.shortId} ${escapeHtml(item.title)}</button>`,
              )
              .join("")}
          </div>`
        : "";

    return `<div class="gtb-dep-editor" data-gtb-dep-editor="${target}">${headerHtml}${rowsHtml}${quickPickHtml}</div>`;
  }

  function renderDetailView(task) {
    if (!state.detailDraft || state.detailDraft.taskId !== task.id) {
      initDetailDraft(task);
    }
    const draft = state.detailDraft;
    const statusOpts = STATUS_ORDER.map(
      (st) =>
        `<option value="${st}"${draft.status === st ? " selected" : ""}>${escapeHtml(t(`status.${st}`))}</option>`,
    ).join("");
    const priorityOpts = PRIORITY_ORDER.map(
      (pr) =>
        `<option value="${pr}"${draft.priority === pr ? " selected" : ""}>${escapeHtml(t(`priority.${pr}`))}</option>`,
    ).join("");

    const assignedMember = resolveMemberForTask(state.room, task);
    const sourceMsg = task.sourceMessageSeq
      ? state.sourceMessages?.[String(task.sourceMessageSeq)] ?? null
      : null;

    const sourceMsgHtml = sourceMsg
      ? `<div class="gtb-source-msg-card">
          <div class="gtb-source-msg-head">
            <strong>${escapeHtml(t("detail.sourceMessageTitle", { seq: sourceMsg.seq }))}</strong>
            <span>${escapeHtml(sourceMsg.senderName)} · ${escapeHtml(formatRelativeTime(sourceMsg.createdAt, t))}</span>
          </div>
          <p class="gtb-source-msg-body">${escapeHtml(sourceMsg.excerpt)}</p>
          ${
            Array.isArray(sourceMsg.attachments) && sourceMsg.attachments.length > 0
              ? `<div class="gtb-source-msg-atts">${sourceMsg.attachments
                  .map(
                    (att) => `<button type="button" class="gtb-btn-ghost" data-gtb-import-att="${escapeHtml(`${att.name}|${att.path}`)}">+ ${escapeHtml(t("detail.importAttachment"))}: ${escapeHtml(att.name)}</button>`,
                  )
                  .join("")}</div>`
              : ""
          }
        </div>`
      : "";

    const artifactsHtml =
      task.artifacts.length === 0
        ? `<div class="gtb-muted">${escapeHtml(t("detail.artifactsEmpty"))}</div>`
        : `<ul class="gtb-artifact-list">${task.artifacts
            .map(
              (a) => `<li class="gtb-artifact-item">
                <span class="gtb-kind-pill gtb-kind-${escapeHtml(a.kind)}">${escapeHtml(t(`kind.${a.kind}`))}</span>
                <span class="gtb-artifact-text" title="${escapeHtml(a.path)}">
                  ${a.label ? `<strong>${escapeHtml(a.label)}</strong> · ` : ""}${escapeHtml(a.path)}
                </span>
                <button type="button" class="gtb-btn-ghost" data-gtb-copy-path="${escapeHtml(a.path)}">${escapeHtml(t("detail.artifactCopy"))}</button>
                <button type="button" class="gtb-btn-ghost gtb-danger-text" data-gtb-remove-artifact="${escapeHtml(a.path)}">${escapeHtml(t("detail.artifactRemove"))}</button>
              </li>`,
            )
            .join("")}</ul>`;

    const summaryContent =
      state.detailMode === "preview"
        ? `<div class="gtb-md-preview">${
            draft.detail
              ? renderSafeMarkdown(draft.detail)
              : `<span class="gtb-muted">${escapeHtml(t("detail.summaryEmpty"))}</span>`
          }</div>`
        : `<textarea class="gtb-textarea" rows="6" data-gtb-detail-summary placeholder="${escapeHtml(t("detail.summaryLabel"))}">${escapeHtml(draft.detail ?? "")}</textarea>`;

    const isConfirmingDelete = state.confirmDeleteTaskId === task.id;
    const canSendDirect = state.bridge.available && state.mode === "group";
    const autoCollab = state.autoDispatchOnIdle === true;
    const detailDispatchBanner = !autoCollab
      ? ""
      : task.status === "todo" && task.dispatchState === "queued"
        ? `<div class="gtb-dispatch-banner is-queued">
            <span>⏳ ${escapeHtml(
              t("queue.badgeQueued", {
                reason: formatQueueReasonLabel(task.queueReason || "manual_queue"),
              }),
            )}</span>
          </div>`
        : task.status === "todo" && task.dispatchState === "dispatched"
          ? `<div class="gtb-dispatch-banner is-dispatched">
              <span>📨 ${escapeHtml(
                task.dispatchMessageSeq
                  ? t("queue.badgeDispatched", { seq: task.dispatchMessageSeq })
                  : t("queue.badgeDispatchedNoSeq"),
              )}</span>
            </div>`
          : "";

    return `
      <div class="gtb-detail" data-gtb-detail-pane>
        <div class="gtb-detail-top">
          <button type="button" class="gtb-btn-ghost" data-gtb-detail-back>← ${escapeHtml(t("detail.back"))}</button>
          <span class="gtb-short-id">#${task.shortId}</span>
          <span class="gtb-muted gtb-detail-meta">${escapeHtml(formatRelativeTime(task.updatedAt, t))}</span>
          ${
            assignedMember && onNavigateThread
              ? `<button type="button" class="gtb-btn-ghost" data-gtb-open-thread="${escapeHtml(assignedMember.threadId)}">${escapeHtml(t("detail.openMemberThread"))}</button>`
              : ""
          }
          <button type="button" class="gtb-btn-ghost gtb-danger-text${isConfirmingDelete ? " is-confirming" : ""}" data-gtb-delete="${escapeHtml(task.id)}" data-gtb-short="${task.shortId}">
            ${escapeHtml(isConfirmingDelete ? t("card.confirmDelete") : t("card.delete"))}
          </button>
        </div>

        ${detailDispatchBanner}

        ${sourceMsgHtml}

        <form class="gtb-detail-form" data-gtb-detail-form>
          <label class="gtb-field">
            <span>${escapeHtml(t("detail.titleLabel"))}</span>
            <input type="text" class="gtb-input" data-gtb-detail-title value="${escapeHtml(draft.title)}" maxlength="200" required />
          </label>

          <div class="gtb-detail-grid-3">
            <label class="gtb-field">
              <span>${escapeHtml(t("detail.statusLabel"))}</span>
              <select class="gtb-select" data-gtb-detail-status>${statusOpts}</select>
            </label>
            <label class="gtb-field">
              <span>${escapeHtml(t("detail.priorityLabel"))}</span>
              <select class="gtb-select" data-gtb-detail-priority>${priorityOpts}</select>
            </label>
            <label class="gtb-field">
              <div class="gtb-field-head">
                <span>${escapeHtml(t("detail.assigneeLabel"))}</span>
                ${
                  getRoomLeaderMember() && assignedMember?.memberId !== getRoomLeaderMember()?.memberId
                    ? `<button type="button" class="gtb-inline-link" data-gtb-assign-leader>${escapeHtml(t("card.assignLeader"))}</button>`
                    : ""
                }
              </div>
              <select class="gtb-select" data-gtb-detail-assignee>${renderMemberOptions(draft.assignee, draft.assigneeMemberId)}</select>
            </label>
          </div>

          <div class="gtb-field">
            <span>${escapeHtml(t("detail.blockedByLabel"))}</span>
            ${renderBlockedByEditor({ target: "detail", items: draft.blockedByItems, excludeShortId: task.shortId })}
          </div>

          <label class="gtb-checkbox-row">
            <input type="checkbox" data-gtb-detail-needs-human${draft.needsHuman ? " checked" : ""} />
            <span>${escapeHtml(t("detail.needsHumanLabel"))}</span>
          </label>

          <label class="gtb-field">
            <span>${escapeHtml(t("detail.noteLabel"))}</span>
            <input type="text" class="gtb-input" data-gtb-detail-note value="${escapeHtml(draft.progressNote ?? "")}" maxlength="500" placeholder="${escapeHtml(t("new.notePlaceholder"))}" />
          </label>

          <div class="gtb-field">
            <div class="gtb-field-head">
              <span>${escapeHtml(t("detail.summaryLabel"))}</span>
              <div class="gtb-seg">
                <button type="button" class="gtb-seg-btn${state.detailMode === "edit" ? " is-active" : ""}" data-gtb-summary-mode="edit">${escapeHtml(t("detail.editTab"))}</button>
                <button type="button" class="gtb-seg-btn${state.detailMode === "preview" ? " is-active" : ""}" data-gtb-summary-mode="preview">${escapeHtml(t("detail.previewTab"))}</button>
              </div>
            </div>
            ${summaryContent}
          </div>

          <div class="gtb-detail-actions">
            <button type="submit" class="gtb-btn-primary" data-gtb-detail-save>${escapeHtml(t("detail.save"))}</button>
            ${
              canSendDirect
                ? `${
                    autoCollab && task.status === "todo" && task.dispatchState === "queued"
                      ? `<button type="button" class="gtb-btn-secondary" data-gtb-dispatch-cancel="${escapeHtml(task.id)}">${escapeHtml(t("queue.actionCancelQueue"))}</button>
                         <button type="button" class="gtb-btn-ghost gtb-accent-text" data-gtb-dispatch-now="${escapeHtml(task.id)}">${escapeHtml(t("queue.actionDispatchNow"))}</button>`
                      : autoCollab &&
                          task.status === "todo" &&
                          (assignedMember?.runtimeState === "running" ||
                            assignedMember?.runtimeState === "waiting")
                        ? `<button type="button" class="gtb-btn-secondary gtb-queue-btn" data-gtb-dispatch-queue="${escapeHtml(task.id)}">⏳ ${escapeHtml(t("queue.actionQueue"))}</button>
                           <button type="button" class="gtb-btn-ghost" data-gtb-dispatch-now="${escapeHtml(task.id)}">${escapeHtml(t("queue.actionForceNow"))}</button>`
                        : `<button type="button" class="gtb-btn-secondary" data-gtb-send-followup="${escapeHtml(task.id)}">${escapeHtml(
                            !assignedMember && getRoomLeaderMember() ? t("card.sendFollowUpLeader") : t("card.sendFollowUp"),
                          )}</button>`
                  }
                   ${
                     getRoomLeaderMember() && assignedMember && assignedMember.memberId !== getRoomLeaderMember()?.memberId
                       ? `<button type="button" class="gtb-btn-ghost gtb-accent-text" data-gtb-send-followup-leader="${escapeHtml(task.id)}">${escapeHtml(t("card.pingLeader"))}</button>`
                       : ""
                   }
                   <button type="button" class="gtb-btn-ghost" data-gtb-followup="${escapeHtml(task.id)}">${escapeHtml(t("card.copyFollowUp"))}</button>`
                : `<button type="button" class="gtb-btn-secondary" data-gtb-followup="${escapeHtml(task.id)}">${escapeHtml(
                    !assignedMember && getRoomLeaderMember() ? t("card.followUpLeader") : t("card.followUp"),
                  )}</button>`
            }
          </div>
        </form>

        <div class="gtb-artifacts-box">
          <div class="gtb-field-head">
            <span>${escapeHtml(t("detail.artifactsLabel"))}</span>
          </div>
          ${artifactsHtml}
          <form class="gtb-artifact-add-row" data-gtb-artifact-form>
            <input type="text" class="gtb-input" data-gtb-artifact-input placeholder="${escapeHtml(t("detail.artifactInputPlaceholder"))}" />
            <button type="submit" class="gtb-btn-secondary">${escapeHtml(t("detail.artifactAdd"))}</button>
          </form>
        </div>
      </div>
    `;
  }

  function renderTaskCard(task, tasksByShortId) {
    const isActiveNeedsHuman =
      task.needsHuman && task.status !== "done" && task.status !== "cancelled";
    const statusOptions = STATUS_ORDER.map(
      (st) =>
        `<option value="${st}"${task.status === st ? " selected" : ""}>${escapeHtml(t(`status.${st}`))}</option>`,
    ).join("");

    const assignedMember = resolveMemberForTask(state.room, task);
    const assigneeName = assignedMember
      ? assignedMember.displayName
      : stripAt(task.assignee) || null;
    const assignerName = task.assignedBy ? resolveActorDisplayName(state.room, task.assignedBy) : "";
    const handoffText = assigneeName
      ? assignerName && assignerName.toLowerCase() !== assigneeName.toLowerCase()
        ? t("card.handoff", { assigner: assignerName, assignee: assigneeName })
        : assigneeName
      : t("new.unassigned");

    const depState = getDepState(task, tasksByShortId);
    const showDeps = depState.hasDeps && task.status !== "done" && task.status !== "cancelled";
    const totalPendingDeps = depState.pending.length + depState.textDeps.length;
    const renderCardDepsBlock = () => {
      if (!showDeps) return "";
      if (totalPendingDeps === 0) return "";
      // Single short numeric dependency stays inline in meta chips;
      // multiple dependencies or text prerequisites render as clean multi-line items.
      if (totalPendingDeps === 1 && depState.pending.length === 1) return "";
      return `
        <ul class="gtb-card-deps-list">
          ${depState.pending
            .map((depId) => {
              const depTask = tasksByShortId.get(depId);
              const label = depTask ? `#${depId} ${depTask.title}` : `#${depId}`;
              return `<li><button type="button" class="gtb-card-dep-line is-link" data-gtb-jump-short="${depId}">↳ ${escapeHtml(label)}</button></li>`;
            })
            .join("")}
          ${depState.textDeps
            .map((text) => `<li><span class="gtb-card-dep-line">↳ ${escapeHtml(text)}</span></li>`)
            .join("")}
        </ul>
      `;
    };
    const sourceMsg = task.sourceMessageSeq
      ? state.sourceMessages?.[String(task.sourceMessageSeq)] ?? null
      : null;
    const sourceTooltip = sourceMsg ? `${sourceMsg.senderName}: ${sourceMsg.excerpt}` : "";

    const isConfirmingDelete = state.confirmDeleteTaskId === task.id;
    const canSendDirect = state.bridge.available && state.mode === "group";
    const accent = assignedMember
      ? resolveMemberAccentColor(assignedMember.accentColor, assignedMember.displayName)
      : null;
    const autoCollab = state.autoDispatchOnIdle === true;
    const isTodo = task.status === "todo";
    const isQueued = autoCollab && isTodo && task.dispatchState === "queued";
    const isDispatchedPending = autoCollab && isTodo && task.dispatchState === "dispatched";
    const isAssigneeBusy =
      assignedMember?.runtimeState === "running" || assignedMember?.runtimeState === "waiting";
    const isReassigning = state.reassigningTaskId === task.id;

    const dispatchBannerHtml = isQueued
      ? `<div class="gtb-dispatch-banner is-queued">
          <span>⏳ ${escapeHtml(
            t("queue.badgeQueued", {
              reason: formatQueueReasonLabel(
                task.queueReason ||
                  (!depState.ready
                    ? "deps_pending"
                    : assignedMember?.runtimeState === "running"
                      ? "member_busy"
                      : assignedMember?.runtimeState === "waiting"
                        ? "member_waiting"
                        : "manual_queue"),
              ),
            }),
          )}</span>
        </div>`
      : isDispatchedPending
        ? `<div class="gtb-dispatch-banner is-dispatched">
            <span>📨 ${escapeHtml(
              task.dispatchMessageSeq
                ? t("queue.badgeDispatched", { seq: task.dispatchMessageSeq })
                : t("queue.badgeDispatchedNoSeq"),
            )}</span>
          </div>`
        : "";

    const renderCardDispatchButtons = () => {
      if (!canSendDirect) {
        return `<button type="button" class="gtb-btn-ghost" data-gtb-followup="${escapeHtml(task.id)}">${escapeHtml(
          !assignedMember && getRoomLeaderMember() ? t("card.followUpLeader") : t("card.followUp"),
        )}</button>`;
      }
      if (!autoCollab) {
        return `<button type="button" class="gtb-btn-ghost gtb-accent-text" data-gtb-send-followup="${escapeHtml(task.id)}">${escapeHtml(
          !assignedMember && getRoomLeaderMember() ? t("card.sendFollowUpLeader") : t("card.sendFollowUp"),
        )}</button>
                <button type="button" class="gtb-btn-ghost" data-gtb-followup="${escapeHtml(task.id)}" title="${escapeHtml(t("card.copyFollowUp"))}">${escapeHtml(t("card.copyShort"))}</button>`;
      }
      if (isTodo && isQueued) {
        return `<button type="button" class="gtb-btn-ghost" data-gtb-dispatch-cancel="${escapeHtml(task.id)}">${escapeHtml(t("queue.actionCancelQueue"))}</button>
                <button type="button" class="gtb-btn-ghost gtb-accent-text" data-gtb-dispatch-now="${escapeHtml(task.id)}">${escapeHtml(t("queue.actionDispatchNow"))}</button>`;
      }
      if (isTodo && (isAssigneeBusy || !depState.ready)) {
        return `<button type="button" class="gtb-btn-ghost gtb-queue-btn" data-gtb-dispatch-queue="${escapeHtml(task.id)}">⏳ ${escapeHtml(t("queue.actionQueue"))}</button>
                <button type="button" class="gtb-btn-ghost" data-gtb-dispatch-now="${escapeHtml(task.id)}">${escapeHtml(t("queue.actionForceNow"))}</button>`;
      }
      if (isTodo) {
        return `<button type="button" class="gtb-btn-ghost gtb-accent-text" data-gtb-dispatch-auto="${escapeHtml(task.id)}">${escapeHtml(
          !assignedMember && getRoomLeaderMember() ? t("card.sendFollowUpLeader") : t("queue.actionDispatchNow"),
        )}</button>
                <button type="button" class="gtb-btn-ghost" data-gtb-followup="${escapeHtml(task.id)}" title="${escapeHtml(t("card.copyFollowUp"))}">${escapeHtml(t("card.copyShort"))}</button>`;
      }
      return `<button type="button" class="gtb-btn-ghost gtb-accent-text" data-gtb-send-followup="${escapeHtml(task.id)}">${escapeHtml(
        !assignedMember && getRoomLeaderMember() ? t("card.sendFollowUpLeader") : t("card.sendFollowUp"),
      )}</button>
              <button type="button" class="gtb-btn-ghost" data-gtb-followup="${escapeHtml(task.id)}" title="${escapeHtml(t("card.copyFollowUp"))}">${escapeHtml(t("card.copyShort"))}</button>`;
    };

    return `
      <article class="gtb-card gtb-status-${escapeHtml(task.status)}${isActiveNeedsHuman ? " is-needs-human" : ""}${isQueued ? " is-queued" : ""}${task.priority === "high" && task.status !== "done" && task.status !== "cancelled" ? " is-high-priority" : ""}" data-gtb-task-id="${escapeHtml(task.id)}">
        <div class="gtb-card-top">
          <span class="gtb-short-id">#${task.shortId}</span>
          ${
            task.priority === "high" && task.status !== "done" && task.status !== "cancelled"
              ? `<span class="gtb-prio-badge is-high">${escapeHtml(t("priority.high"))}</span>`
              : ""
          }
          <select class="gtb-status-select gtb-status-pill-${escapeHtml(task.status)}" data-gtb-card-status="${escapeHtml(task.id)}" aria-label="${escapeHtml(t("detail.statusLabel"))}">
            ${statusOptions}
          </select>
          <button type="button"
            class="gtb-needs-toggle${isActiveNeedsHuman ? " is-on" : ""}"
            data-gtb-toggle-needs="${escapeHtml(task.id)}"
            title="${escapeHtml(isActiveNeedsHuman ? t("card.clearNeedsHuman") : t("card.flagNeedsHuman"))}"
          >${escapeHtml(t("card.needsHuman"))}</button>
        </div>

        <button type="button" class="gtb-card-title" data-gtb-open-detail="${escapeHtml(task.id)}">
          ${escapeHtml(task.title)}
        </button>

        ${dispatchBannerHtml}

        ${task.progressNote ? `<p class="gtb-card-note">${escapeHtml(task.progressNote)}</p>` : ""}

        ${renderCardDepsBlock()}

        <div class="gtb-card-meta">
          <span class="gtb-meta-chip gtb-assignee-chip">
            ${accent ? `<span class="gtb-member-dot" style="background:${escapeHtml(accent)}"></span>` : ""}
            ${assignedMember?.isLeader ? '<span class="gtb-leader-star">★</span>' : ""}
            ${escapeHtml(handoffText)}
            ${assignedMember?.runtimeState === "running" ? `<span class="gtb-rt-dot is-running" title="${escapeHtml(t("hud.memberWorking"))}"></span>` : ""}
            ${assignedMember?.runtimeState === "waiting" ? `<span class="gtb-rt-dot is-waiting" title="${escapeHtml(t("hud.memberWaiting"))}"></span>` : ""}
            ${assignedMember?.status === "muted" ? `<em class="gtb-warn-inline">(${escapeHtml(t("card.assigneeMuted"))})</em>` : ""}
            ${assignedMember?.status === "removed" ? `<em class="gtb-warn-inline">(${escapeHtml(t("card.assigneeRemoved"))})</em>` : ""}
          </span>
          ${
            assignedMember?.runtimeState === "waiting" && onNavigateThread
              ? `<button type="button" class="gtb-meta-chip gtb-waiting-jump" data-gtb-open-thread="${escapeHtml(assignedMember.threadId)}">${escapeHtml(t("queue.waitingApproveJump"))}</button>`
              : ""
          }
          ${
            showDeps
              ? totalPendingDeps === 0
                ? `<span class="gtb-meta-chip gtb-dep-chip is-ready">✓ ${escapeHtml(t("card.depsReady"))}</span>`
                : totalPendingDeps === 1 && depState.pending.length === 1
                  ? `<button type="button" class="gtb-meta-chip gtb-dep-chip is-waiting" data-gtb-jump-short="${depState.pending[0]}" title="${escapeHtml(tasksByShortId.get(depState.pending[0])?.title ?? "")}">${escapeHtml(
                      t("card.waitsDeps", { deps: `#${depState.pending[0]}` }),
                    )}</button>`
                  : ""
              : ""
          }
          ${
            task.sourceMessageSeq
              ? `<span class="gtb-meta-chip" title="${escapeHtml(sourceTooltip)}">${escapeHtml(t("card.sourceSeq", { seq: task.sourceMessageSeq }))}</span>`
              : ""
          }
          ${task.detail ? `<span class="gtb-meta-chip">${escapeHtml(t("card.hasDetail"))}</span>` : ""}
          ${task.artifacts.length > 0 ? `<span class="gtb-meta-chip">${escapeHtml(t("card.artifactsCount", { count: task.artifacts.length }))}</span>` : ""}
          <span class="gtb-meta-time">${escapeHtml(formatRelativeTime(task.updatedAt, t))}</span>
        </div>

        ${
          isReassigning && state.mode === "group" && state.room
            ? `<div class="gtb-quick-reassign-row">
                <select class="gtb-select gtb-quick-reassign-select" data-gtb-quick-reassign="${escapeHtml(task.id)}" aria-label="${escapeHtml(t("queue.actionReassign"))}">
                  ${renderMemberOptions(task.assignee ?? "", assignedMember?.memberId ?? task.assigneeMemberId ?? null)}
                </select>
                <button type="button" class="gtb-btn-ghost" data-gtb-cancel-reassign>${escapeHtml(t("new.clearMessage"))}</button>
              </div>`
            : ""
        }

        <div class="gtb-card-actions">
          <button type="button" class="gtb-btn-ghost" data-gtb-open-detail="${escapeHtml(task.id)}">${escapeHtml(t("card.detail"))}</button>
          ${
            autoCollab && isTodo && depState.ready
              ? `<button type="button" class="gtb-btn-ghost" data-gtb-claim-task="${escapeHtml(task.id)}">${escapeHtml(t("queue.actionClaim"))}</button>`
              : ""
          }
          ${renderCardDispatchButtons()}
          ${
            state.mode === "group" && state.room && task.status !== "done" && task.status !== "cancelled"
              ? `<button type="button" class="gtb-btn-ghost" data-gtb-toggle-reassign="${escapeHtml(task.id)}">${escapeHtml(t("queue.actionReassign"))}</button>`
              : ""
          }
          ${
            assignedMember && onNavigateThread
              ? `<button type="button" class="gtb-btn-ghost" data-gtb-open-thread="${escapeHtml(assignedMember.threadId)}">${escapeHtml(t("card.viewProcess"))}</button>`
              : ""
          }
          <button type="button" class="gtb-btn-ghost gtb-danger-text${isConfirmingDelete ? " is-confirming" : ""}" data-gtb-delete="${escapeHtml(task.id)}" data-gtb-short="${task.shortId}">
            ${escapeHtml(isConfirmingDelete ? t("card.confirmDelete") : t("card.delete"))}
          </button>
        </div>
      </article>
    `;
  }

  function renderRecentMessagesPicker() {
    if (!state.showRecentMessages) return "";
    if (state.recentMessagesLoading) {
      return `<div class="gtb-msg-picker"><div class="gtb-muted">${escapeHtml(t("new.loadingMessages"))}</div></div>`;
    }
    if (state.recentMessages.length === 0) {
      return `<div class="gtb-msg-picker"><div class="gtb-muted">${escapeHtml(t("new.noMessages"))}</div></div>`;
    }
    const membersById = new Map((state.room?.members ?? []).map((m) => [m.memberId, m]));
    return `
      <div class="gtb-msg-picker">
        ${state.recentMessages
          .slice()
          .reverse()
          .map((msg) => {
            const mentionedNames = (msg.mentionedMemberIds ?? [])
              .map((id) => membersById.get(id)?.displayName)
              .filter(Boolean);
            return `
              <button type="button" class="gtb-msg-option${state.pickedSourceMessageSeq === msg.seq ? " is-selected" : ""}" data-gtb-pick-msg="${msg.seq}">
                <div class="gtb-msg-option-head">
                  <span class="gtb-short-id">#${msg.seq}</span>
                  <strong>${escapeHtml(msg.senderName)}</strong>
                  ${mentionedNames.length > 0 ? `<span class="gtb-meta-chip">${escapeHtml(t("new.msgMentioned", { names: mentionedNames.join(", ") }))}</span>` : ""}
                  ${msg.attachments.length > 0 ? `<span class="gtb-meta-chip">📎 ${msg.attachments.length}</span>` : ""}
                </div>
                <div class="gtb-msg-option-text">${escapeHtml(msg.excerpt || "(attachment)")}</div>
              </button>
            `;
          })
          .join("")}
      </div>
    `;
  }

  function render() {
    if (disposed) return;
    const mcpBadgeClass = state.mcp.running
      ? "is-online"
      : state.mcp.error
        ? "is-error"
        : "is-offline";
    const mcpLabel = state.mcp.running
      ? t("header.mcpOnline", { port: state.mcp.port })
      : state.mcp.error
        ? t("header.mcpError")
        : t("header.mcpOffline");

    const selectedTask = state.selectedTaskId
      ? state.board.tasks.find((item) => item.id === state.selectedTaskId) ?? null
      : null;

    const tasksByShortId = new Map(state.board.tasks.map((item) => [item.shortId, item]));
    const filtered = sortTasks(
      filterTasks(state.board.tasks, state.filter, state.memberFilterId, state.room),
    );

    const showReturnToBound =
      allowScopeSwitch &&
      state.manualScopeOverride &&
      state.boundSessionScopeId &&
      state.boundSessionScopeId !== state.scopeId;

    const scopeSelector =
      allowScopeSwitch && state.rooms.length > 0
        ? `<select class="gtb-scope-select" data-gtb-scope-select aria-label="Scope">
            ${
              state.mode !== "group" && state.scopeId
                ? `<option value="${escapeHtml(state.scopeId)}" selected>${escapeHtml(t("header.sessionScope"))}</option>`
                : ""
            }
            ${state.rooms
              .map(
                (r) =>
                  `<option value="${escapeHtml(r.roomId)}"${r.roomId === state.scopeId ? " selected" : ""}>${
                    r.leaderMemberId ? "★ " : ""
                  }${escapeHtml(r.title)}${r.counts.open > 0 ? ` (${r.counts.open})` : ""}</option>`,
              )
              .join("")}
          </select>`
        : `<div class="gtb-scope-title">${escapeHtml(state.room?.title ?? t("header.sessionScope"))}</div>`;

    const autoCollab = state.autoDispatchOnIdle === true;
    const claimableCount = autoCollab ? state.board.tasks.filter(isTaskQueuedOrClaimable).length : 0;
    const visibleFilters = autoCollab ? FILTERS : FILTERS.filter((k) => k !== "queued");
    const filtersHtml = visibleFilters.map((key) => {
      let badge = "";
      if (key === "queued" && claimableCount > 0) {
        badge = ` <span class="gtb-pill-count">${claimableCount}</span>`;
      } else if (key === "needsHuman" && state.counts.needsHuman > 0) {
        badge = ` <span class="gtb-pill-count">${state.counts.needsHuman}</span>`;
      } else if (key === "active" && state.counts.inProgress + state.counts.blocked > 0) {
        badge = ` <span class="gtb-pill-count">${state.counts.inProgress + state.counts.blocked}</span>`;
      }
      return `<button type="button" class="gtb-filter-pill${state.filter === key ? " is-active" : ""}" data-gtb-filter="${key}">${escapeHtml(t(`filter.${key}`))}${badge}</button>`;
    }).join("");

    const doneTotal = (state.counts.done ?? 0) + (state.counts.cancelled ?? 0);
    const canPostNotice = state.bridge.available && state.mode === "group";
    const canAutoDispatch = autoCollab && canPostNotice;
    const defaultLeader = state.defaultAssignLeader ? getRoomLeaderMember() : null;
    const defaultCreateAssigneeId = getDefaultCreateAssigneeId();
    const effectiveCreateAssignee =
      state.createDraft.assignee !== null ? state.createDraft.assignee : defaultCreateAssigneeId;
    const selectedCreateMember = effectiveCreateAssignee
      ? activeMembers().find((m) => m.memberId === effectiveCreateAssignee) ?? null
      : null;
    const createHasDeps = parseBlockedByRows(state.createDraft.blockedByItems).length > 0;
    const createQueueHintText =
      canAutoDispatch && state.createDraft.notifyGroup
        ? selectedCreateMember &&
          (selectedCreateMember.runtimeState === "running" ||
            selectedCreateMember.runtimeState === "waiting")
          ? t("new.busyQueueHint", {
              name: selectedCreateMember.displayName,
              state:
                selectedCreateMember.runtimeState === "running"
                  ? t("hud.memberWorking")
                  : t("hud.memberWaiting"),
            })
          : createHasDeps
            ? t("new.depsQueueHint")
            : ""
        : "";
    const quickPlaceholder = defaultLeader
      ? t("new.placeholderLeader", { name: defaultLeader.displayName })
      : t("new.placeholder");
    const showDraftBanner =
      allowScopeSwitch &&
      state.mode === "session" &&
      typeof state.scopeId === "string" &&
      state.scopeId.startsWith("session:draft-") &&
      state.rooms.length > 0;

    const bodyHtml = selectedTask
      ? renderDetailView(selectedTask)
      : `
        <form class="gtb-create-box" data-gtb-create-form>
          <div class="gtb-create-row">
            <input type="text" class="gtb-input" data-gtb-quick-title value="${escapeHtml(state.createDraft.title)}" placeholder="${escapeHtml(quickPlaceholder)}" maxlength="200"${state.loading ? " disabled" : ""} />
            ${
              state.mode === "group" && state.room
                ? `<button type="button" class="gtb-btn-ghost" data-gtb-quick-from-msg title="${escapeHtml(t("new.pickMessage"))}"${state.loading ? " disabled" : ""}>${escapeHtml(t("header.fromMessages"))}</button>`
                : ""
            }
            <button type="button" class="gtb-btn-ghost" data-gtb-toggle-create-opts${state.loading ? " disabled" : ""}>${escapeHtml(t("new.more"))}</button>
            <button type="submit" class="gtb-btn-primary"${state.loading ? " disabled" : ""}>${escapeHtml(t("new.add"))}</button>
          </div>
          ${
            state.showCreateOptions
              ? `<div class="gtb-create-extra">
                  <div class="gtb-create-grid-2">
                    <select class="gtb-select" data-gtb-create-assignee aria-label="${escapeHtml(t("new.assignee"))}">${renderMemberOptions("", effectiveCreateAssignee)}</select>
                    <select class="gtb-select" data-gtb-create-priority aria-label="${escapeHtml(t("new.priority"))}">
                      ${PRIORITY_ORDER.map(
                        (pr) =>
                          `<option value="${pr}"${state.createDraft.priority === pr ? " selected" : ""}>${escapeHtml(t(`priority.${pr}`))}</option>`,
                      ).join("")}
                    </select>
                  </div>
                  ${
                    defaultLeader?.status === "muted"
                      ? `<div class="gtb-muted gtb-leader-muted-hint">${escapeHtml(t("new.leaderMutedHint"))}</div>`
                      : ""
                  }
                  <div class="gtb-queue-hint-banner" data-gtb-create-queue-hint${createQueueHintText ? "" : " hidden"}>${escapeHtml(createQueueHintText)}</div>
                  ${renderBlockedByEditor({ target: "create", items: state.createDraft.blockedByItems, showLabel: true })}
                  <input type="text" class="gtb-input" data-gtb-create-note value="${escapeHtml(state.createDraft.progressNote)}" placeholder="${escapeHtml(t("new.notePlaceholder"))}" maxlength="500" />
                  <div class="gtb-create-footer">
                    <div class="gtb-create-toggles">
                      <label class="gtb-checkbox-row">
                        <input type="checkbox" data-gtb-create-needs-human${state.createDraft.needsHuman ? " checked" : ""} />
                        <span>${escapeHtml(t("new.needsHuman"))}</span>
                      </label>
                      ${
                        canAutoDispatch
                          ? `<label class="gtb-checkbox-row">
                              <input type="checkbox" data-gtb-create-notify-group${state.createDraft.notifyGroup ? " checked" : ""} />
                              <span>${escapeHtml(t("new.notifyGroup"))}</span>
                            </label>`
                          : ""
                      }
                    </div>
                    ${
                      state.mode === "group" && state.room
                        ? `<button type="button" class="gtb-btn-ghost" data-gtb-toggle-msg-picker>${escapeHtml(
                            state.showRecentMessages ? t("new.hideMessages") : t("new.pickMessage"),
                          )}</button>`
                        : ""
                    }
                  </div>
                  ${
                    state.pickedSourceMessageSeq
                      ? `<div class="gtb-picked-msg-bar">
                          <span>${escapeHtml(t("new.pickedMessage", { seq: state.pickedSourceMessageSeq }))}${
                            state.pickedAttachments.length > 0 ? ` (+${state.pickedAttachments.length} 📎)` : ""
                          }</span>
                          <button type="button" class="gtb-btn-ghost" data-gtb-clear-picked-msg>${escapeHtml(t("new.clearMessage"))}</button>
                        </div>`
                      : ""
                  }
                  ${renderRecentMessagesPicker()}
                </div>`
              : ""
          }
        </form>

        <div class="gtb-filters">${filtersHtml}</div>

        <div class="gtb-list">
          ${
            state.loading
              ? `<div class="gtb-empty"><span class="gtb-muted">Loading…</span></div>`
              : filtered.length === 0
                ? `<div class="gtb-empty">
                    <div class="gtb-empty-title">${escapeHtml(state.board.tasks.length === 0 ? t("empty.title") : t("empty.filter"))}</div>
                    ${state.board.tasks.length === 0 ? `<p class="gtb-empty-body">${escapeHtml(t("empty.body"))}</p>` : ""}
                  </div>`
                : filtered.map((task) => renderTaskCard(task, tasksByShortId)).join("")
          }
        </div>
      `;

    root.innerHTML = `
      <div class="gtb-shell${compact ? " is-compact" : ""}">
        <header class="gtb-header">
          <div class="gtb-header-main">
            ${scopeSelector}
            <span class="gtb-mcp-badge ${mcpBadgeClass}" title="${escapeHtml(state.mcp.url ?? state.mcp.error ?? "")}">
              <span class="gtb-dot"></span>${escapeHtml(mcpLabel)}
            </span>
          </div>
          <div class="gtb-header-actions">
            ${
              showReturnToBound
                ? `<button type="button" class="gtb-btn-ghost gtb-accent-text" data-gtb-return-bound>↩ ${escapeHtml(t("header.backToBoundRoom"))}</button>`
                : ""
            }
            <button type="button" class="gtb-btn-ghost" data-gtb-copy-guide>${escapeHtml(t("header.copyGuide"))}</button>
            <button type="button" class="gtb-btn-ghost" data-gtb-copy-brief>${escapeHtml(t("header.copyBrief"))}</button>
            ${
              canPostNotice
                ? `<button type="button" class="gtb-btn-ghost gtb-accent-text" data-gtb-post-notice>${escapeHtml(t("header.postNotice"))}</button>`
                : ""
            }
            <button type="button" class="gtb-btn-ghost" data-gtb-refresh>${escapeHtml(t("header.refresh"))}</button>
          </div>
        </header>

        ${renderCollabModeBar()}

        ${renderGroupHud()}

        ${
          showDraftBanner
            ? `<div class="gtb-draft-banner">
                <span>${escapeHtml(t("header.draftHint"))}</span>
                <button type="button" class="gtb-btn-ghost gtb-accent-text" data-gtb-switch-room="${escapeHtml(state.rooms[0].roomId)}">${escapeHtml(
                  t("header.switchToRoom", { title: state.rooms[0].title }),
                )}</button>
              </div>`
            : ""
        }

        <div class="gtb-summary-bar">
          <span>${escapeHtml(t("summary.counts", state.counts))} · v${state.board.boardVersion}</span>
          <div class="gtb-summary-right">
            ${
              state.counts.needsHuman > 0
                ? `<button type="button" class="gtb-needs-summary-btn" data-gtb-filter="needsHuman">${escapeHtml(t("summary.needsHuman", { count: state.counts.needsHuman }))}</button>`
                : ""
            }
            ${
              doneTotal > 0
                ? `<button type="button" class="gtb-btn-ghost${state.confirmClearDone ? " gtb-danger-text is-confirming" : ""}" data-gtb-clear-done>${escapeHtml(
                    state.confirmClearDone
                      ? t("summary.clearDoneConfirm", { count: doneTotal })
                      : t("summary.clearDone"),
                  )}</button>`
                : ""
            }
          </div>
        </div>

        <div class="gtb-update-banner" data-gtb-update-banner${state.pendingExternalVersion === null ? " hidden" : ""}>
          <span data-gtb-update-text>${
            state.pendingExternalVersion !== null
              ? escapeHtml(t("banner.externalUpdate", { version: state.pendingExternalVersion }))
              : ""
          }</span>
          <button type="button" class="gtb-btn-ghost" data-gtb-refresh>${escapeHtml(t("banner.applyUpdate"))}</button>
        </div>

        ${state.error ? `<div class="gtb-error" role="alert">${escapeHtml(state.error)}</div>` : ""}

        <div class="gtb-body">${bodyHtml}</div>

        <div class="gtb-toast" data-gtb-toast${state.toast ? "" : " hidden"}>${escapeHtml(state.toast ?? "")}</div>
      </div>
    `;

    bindEvents();
  }

  function applyMutationResponse(res) {
    loadSeq += 1;
    state.board = res.board;
    state.counts = res.counts;
    if (typeof res.brief === "string") state.brief = res.brief;
    if (res.sourceMessages && typeof res.sourceMessages === "object") {
      state.sourceMessages = res.sourceMessages;
    }
    state.pendingExternalVersion = null;
    state.error = null;
    notifyHostTitle();
    onBoardChanged?.(res);
  }

  function bindEvents() {
    root.querySelector("[data-gtb-scope-select]")?.addEventListener("change", (e) => {
      const nextScope = e.target.value;
      if (!nextScope) return;
      state.scopeId = nextScope;
      state.manualScopeOverride = nextScope !== state.boundSessionScopeId;
      state.memberFilterId = null;
      state.selectedTaskId = null;
      state.detailDraft = null;
      state.detailDirty = false;
      state.showRecentMessages = false;
      state.pickedSourceMessageSeq = null;
      state.pickedAttachments = [];
      resetCreateDraft();
      void loadBoard();
    });

    root.querySelector("[data-gtb-return-bound]")?.addEventListener("click", () => {
      state.manualScopeOverride = false;
      state.scopeId = state.boundSessionScopeId;
      state.memberFilterId = null;
      state.selectedTaskId = null;
      state.detailDraft = null;
      state.detailDirty = false;
      resetCreateDraft();
      void loadBoard();
    });

    for (const btn of root.querySelectorAll("[data-gtb-refresh]")) {
      btn.addEventListener("click", () => {
        state.detailDirty = false;
        state.detailDraft = null;
        void loadBoard();
      });
    }

    root.querySelector("[data-gtb-copy-guide]")?.addEventListener("click", async () => {
      const text = buildGroupMemoryProtocol({
        room: state.room,
        roomId: state.room?.roomId ?? state.scopeId,
        roomTitle: state.room?.title ?? "",
        locale: state.locale,
        autoCollabEnabled: state.autoDispatchOnIdle === true,
      });
      const ok = await copyToClipboard(text);
      showToast(ok ? t("header.copied") : t("header.copyFailed"));
    });

    root.querySelector("[data-gtb-sync-memory]")?.addEventListener("click", async () => {
      if (!state.room) return;
      try {
        const res = await invoke("group.syncMemoryProtocol", {
          scopeId: state.room.roomId,
          locale: state.locale,
        });
        showToast(
          res.updated
            ? t("header.memorySyncedToast", { version: res.memoryVersion })
            : t("header.memoryUpToDate"),
        );
        void loadBoard({ silent: true });
      } catch (error) {
        state.error = t("error.action", {
          message: error instanceof Error ? error.message : String(error),
        });
        render();
      }
    });

    root.querySelector("[data-gtb-copy-brief]")?.addEventListener("click", async () => {
      const ok = await copyToClipboard(state.brief || "");
      showToast(ok ? t("header.copied") : t("header.copyFailed"));
    });

    root.querySelector("[data-gtb-post-notice]")?.addEventListener("click", async (e) => {
      if (!state.room || postingNotice) return;
      const btn = e.currentTarget;
      postingNotice = true;
      if (btn) btn.disabled = true;
      try {
        const res = await invoke("group.postNotice", { scopeId: state.room.roomId });
        showToast(t("header.noticePosted", { seq: res.seq ?? "?" }));
      } catch (error) {
        state.error = t("error.action", {
          message: error instanceof Error ? error.message : String(error),
        });
        render();
      } finally {
        postingNotice = false;
        if (btn && btn.isConnected) btn.disabled = false;
      }
    });

    root.querySelector("[data-gtb-clear-done]")?.addEventListener("click", async () => {
      if (!state.scopeId) return;
      if (!state.confirmClearDone) {
        state.confirmClearDone = true;
        state.confirmDeleteTaskId = null;
        render();
        armConfirmReset();
        return;
      }
      state.confirmClearDone = false;
      try {
        const res = await invoke("tasks.clearCompleted", { scopeId: state.scopeId });
        applyMutationResponse(res);
        render();
        showToast(t("summary.clearedDone", { count: res.removedCount ?? 0 }));
      } catch (error) {
        state.error = t("error.action", {
          message: error instanceof Error ? error.message : String(error),
        });
        render();
      }
    });

    for (const btn of root.querySelectorAll("[data-gtb-member-filter]")) {
      btn.addEventListener("click", (e) => {
        if (e.target.closest?.("[data-gtb-open-thread]")) return;
        const memberId = btn.getAttribute("data-gtb-member-filter") || "";
        state.memberFilterId = memberId || null;
        state.selectedTaskId = null;
        state.detailDraft = null;
        state.detailDirty = false;
        render();
      });
    }

    for (const el of root.querySelectorAll("[data-gtb-open-thread]")) {
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        const threadId = el.getAttribute("data-gtb-open-thread");
        if (threadId && onNavigateThread) {
          void Promise.resolve(onNavigateThread(threadId)).catch(() => undefined);
        }
      });
    }

    for (const btn of root.querySelectorAll("[data-gtb-filter]")) {
      btn.addEventListener("click", () => {
        state.filter = btn.getAttribute("data-gtb-filter") || "all";
        state.selectedTaskId = null;
        state.detailDraft = null;
        state.detailDirty = false;
        render();
      });
    }

    root.querySelector("[data-gtb-toggle-auto-dispatch]")?.addEventListener("click", async () => {
      const nextVal = !state.autoDispatchOnIdle;
      try {
        const res = await invoke("settings.apply", { autoDispatchOnIdle: nextVal });
        state.autoDispatchOnIdle =
          typeof res?.settings?.autoDispatchOnIdle === "boolean"
            ? res.settings.autoDispatchOnIdle
            : nextVal;
        if (res?.dispatcher) state.dispatcher = res.dispatcher;
        if (!state.autoDispatchOnIdle) {
          state.createDraft.notifyGroup = false;
          if (state.filter === "queued") {
            state.filter = "all";
          }
        }
        render();
        showToast(
          state.autoDispatchOnIdle ? t("hud.autoDispatchOnToast") : t("hud.autoDispatchOffToast"),
        );
        if (typeof onAutoCollabChange === "function") {
          onAutoCollabChange(state.autoDispatchOnIdle);
        }
      } catch (error) {
        state.error = t("error.action", {
          message: error instanceof Error ? error.message : String(error),
        });
        render();
      }
    });

    for (const btn of root.querySelectorAll("[data-gtb-switch-room]")) {
      btn.addEventListener("click", () => {
        const targetRoomId = btn.getAttribute("data-gtb-switch-room");
        if (!targetRoomId) return;
        state.scopeId = targetRoomId;
        state.manualScopeOverride = true;
        state.memberFilterId = null;
        state.reassigningTaskId = null;
        state.selectedTaskId = null;
        state.detailDraft = null;
        state.detailDirty = false;
        resetCreateDraft();
        void loadBoard();
      });
    }

    const updateCreateQueueHintOnly = () => {
      const hintEl = root.querySelector("[data-gtb-create-queue-hint]");
      if (!hintEl) return;
      const notifyEl = root.querySelector("[data-gtb-create-notify-group]");
      const assigneeEl = root.querySelector("[data-gtb-create-assignee]");
      const depInputs = root.querySelectorAll('[data-gtb-dep-input^="create:"]');
      const notifyOn = notifyEl?.checked === true;
      const assigneeId = assigneeEl ? assigneeEl.value : getDefaultCreateAssigneeId();
      const member = assigneeId
        ? activeMembers().find((m) => m.memberId === assigneeId) ?? null
        : null;
      const hasDeps =
        parseBlockedByRows([...depInputs].map((el) => el.value)).length > 0;
      let text = "";
      if (notifyOn) {
        if (member && (member.runtimeState === "running" || member.runtimeState === "waiting")) {
          text = t("new.busyQueueHint", {
            name: member.displayName,
            state:
              member.runtimeState === "running"
                ? t("hud.memberWorking")
                : t("hud.memberWaiting"),
          });
        } else if (hasDeps) {
          text = t("new.depsQueueHint");
        }
      }
      hintEl.textContent = text;
      hintEl.hidden = !text;
    };

    root.querySelector("[data-gtb-create-assignee]")?.addEventListener("change", () => {
      captureCreateDraftFromDom();
      updateCreateQueueHintOnly();
    });

    root.querySelector("[data-gtb-create-notify-group]")?.addEventListener("change", () => {
      captureCreateDraftFromDom();
      updateCreateQueueHintOnly();
    });

    const openRecentMessagesPicker = async ({ forceOpen = false } = {}) => {
      captureCreateDraftFromDom();
      if (forceOpen) {
        state.showCreateOptions = true;
        state.showRecentMessages = true;
      } else {
        state.showRecentMessages = !state.showRecentMessages;
      }
      if (state.showRecentMessages && state.room) {
        state.recentMessagesLoading = true;
        render();
        try {
          const res = await invoke("room.messages", { roomId: state.room.roomId, limit: 12 });
          state.recentMessages = Array.isArray(res?.messages) ? res.messages : [];
        } catch {
          state.recentMessages = [];
        } finally {
          state.recentMessagesLoading = false;
        }
      }
      render();
    };

    root.querySelector("[data-gtb-quick-from-msg]")?.addEventListener("click", () => {
      void openRecentMessagesPicker({ forceOpen: !state.showRecentMessages });
    });

    root.querySelector("[data-gtb-toggle-create-opts]")?.addEventListener("click", () => {
      captureCreateDraftFromDom();
      state.showCreateOptions = !state.showCreateOptions;
      if (!state.showCreateOptions) state.showRecentMessages = false;
      render();
      root.querySelector("[data-gtb-quick-title]")?.focus();
    });

    root.querySelector("[data-gtb-toggle-msg-picker]")?.addEventListener("click", () => {
      void openRecentMessagesPicker();
    });

    for (const btn of root.querySelectorAll("[data-gtb-pick-msg]")) {
      btn.addEventListener("click", () => {
        captureCreateDraftFromDom();
        const seq = Number.parseInt(btn.getAttribute("data-gtb-pick-msg") || "", 10);
        const msg = state.recentMessages.find((item) => item.seq === seq);
        if (!msg) return;
        state.pickedSourceMessageSeq = msg.seq;
        state.pickedAttachments = (msg.attachments ?? []).map((a) => `${a.name}|${a.path}`);
        state.showRecentMessages = false;
        if (!state.createDraft.title.trim() && msg.excerpt) {
          let firstLine = msg.excerpt.split(/\r?\n/u)[0].trim();
          // Strip leading @displayName / @handle mentions so task titles stay clean and @-free
          for (const m of state.room?.members ?? []) {
            for (const token of [m.displayName, m.handle].filter(Boolean)) {
              const escaped = token.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
              firstLine = firstLine.replace(new RegExp(`^@${escaped}(?:[,，:：\\s]+|$)`, "iu"), "").trim();
            }
          }
          firstLine = firstLine.replace(/^(?:@[^\s,，:：]+[,，:：\s]*)+/u, "").trim();
          state.createDraft.title = (firstLine || msg.excerpt.split(/\r?\n/u)[0].trim()).slice(0, 120);
        }
        // Smartly pre-select the first mentioned active member if user hasn't manually changed assignee
        if (Array.isArray(msg.mentionedMemberIds) && msg.mentionedMemberIds.length > 0) {
          const firstActiveMentioned = activeMembers().find((m) =>
            msg.mentionedMemberIds.includes(m.memberId),
          );
          if (firstActiveMentioned) {
            state.createDraft.assignee = firstActiveMentioned.memberId;
          }
        }
        render();
        root.querySelector("[data-gtb-quick-title]")?.focus();
      });
    }

    root.querySelector("[data-gtb-clear-picked-msg]")?.addEventListener("click", () => {
      captureCreateDraftFromDom();
      state.pickedSourceMessageSeq = null;
      state.pickedAttachments = [];
      render();
    });

    // Multi-row Prerequisite / blockedBy editor bindings (shared between Create Options & Task Detail)
    const mutateDepItems = (target, updater, focusResolver = null) => {
      let nextRows = [""];
      if (target === "create") {
        captureCreateDraftFromDom();
        nextRows = updater([...state.createDraft.blockedByItems]);
        if (nextRows.length === 0) nextRows = [""];
        state.createDraft.blockedByItems = nextRows;
      } else if (target === "detail" && state.detailDraft) {
        captureDetailDraftFromDom();
        nextRows = updater([...state.detailDraft.blockedByItems]);
        if (nextRows.length === 0) nextRows = [""];
        state.detailDraft.blockedByItems = nextRows;
        state.detailDirty = true;
      }
      render();
      const resolvedFocus =
        typeof focusResolver === "function" ? focusResolver(nextRows) : focusResolver;
      if (Number.isInteger(resolvedFocus) && resolvedFocus >= 0) {
        const nextEl = root.querySelector(`[data-gtb-dep-input="${target}:${resolvedFocus}"]`);
        nextEl?.focus();
      }
    };

    for (const btn of root.querySelectorAll("[data-gtb-dep-add]")) {
      btn.addEventListener("click", () => {
        const target = btn.getAttribute("data-gtb-dep-add");
        if (!target) return;
        mutateDepItems(
          target,
          (list) => {
            if (list.length >= MAX_BLOCKED_BY_ROWS) return list;
            list.push("");
            return list;
          },
          (list) => list.length - 1,
        );
      });
    }

    for (const btn of root.querySelectorAll("[data-gtb-dep-remove]")) {
      btn.addEventListener("click", () => {
        const spec = btn.getAttribute("data-gtb-dep-remove") || "";
        const [target, idxStr] = spec.split(":");
        const idx = Number.parseInt(idxStr || "", 10);
        if (!target || !Number.isInteger(idx)) return;
        mutateDepItems(
          target,
          (list) => {
            if (list.length <= 1) return [""];
            list.splice(idx, 1);
            return list;
          },
          (list) => Math.min(idx, list.length - 1),
        );
      });
    }

    for (const btn of root.querySelectorAll("[data-gtb-dep-quick]")) {
      btn.addEventListener("click", () => {
        const spec = btn.getAttribute("data-gtb-dep-quick") || "";
        const [target, shortStr] = spec.split(":");
        const shortId = Number.parseInt(shortStr || "", 10);
        if (!target || !Number.isInteger(shortId)) return;
        const token = `#${shortId}`;
        mutateDepItems(target, (list) => {
          const emptyIdx = list.findIndex((item) => String(item).trim() === "");
          if (emptyIdx !== -1) {
            list[emptyIdx] = token;
            return list;
          }
          if (list.length < MAX_BLOCKED_BY_ROWS) {
            list.push(token);
          }
          return list;
        });
      });
    }

    const tasksByShortIdLive = new Map(state.board.tasks.map((item) => [item.shortId, item]));
    for (const input of root.querySelectorAll("[data-gtb-dep-input]")) {
      input.addEventListener("input", () => {
        const spec = input.getAttribute("data-gtb-dep-input") || "";
        const [target, idxStr] = spec.split(":");
        const idx = Number.parseInt(idxStr || "", 10);
        if (!target || !Number.isInteger(idx)) return;
        if (target === "create") {
          state.createDraft.blockedByItems[idx] = input.value;
          updateCreateQueueHintOnly();
        } else if (target === "detail" && state.detailDraft) {
          state.detailDraft.blockedByItems[idx] = input.value;
          state.detailDirty = true;
        }
        const previewEl = root.querySelector(`[data-gtb-dep-preview="${target}:${idx}"]`);
        if (previewEl) {
          const excludeAttr = input.getAttribute("data-gtb-dep-exclude");
          const excludeShortId = excludeAttr ? Number.parseInt(excludeAttr, 10) : null;
          const nextText = formatDepPreviewText(input.value, tasksByShortIdLive, excludeShortId);
          previewEl.textContent = nextText;
          previewEl.hidden = !nextText;
        }
      });
      input.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" || e.isComposing) return;
        e.preventDefault();
        const spec = input.getAttribute("data-gtb-dep-input") || "";
        const [target] = spec.split(":");
        if (!target || !input.value.trim()) return;
        mutateDepItems(
          target,
          (list) => {
            if (list.length < MAX_BLOCKED_BY_ROWS) {
              list.push("");
            }
            return list;
          },
          (list) => list.length - 1,
        );
      });
    }

    root.querySelector("[data-gtb-create-form]")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (state.busy || !state.scopeId) return;
      captureCreateDraftFromDom();
      const title = state.createDraft.title.trim();
      if (!title) return;
      const assignee =
        state.createDraft.assignee !== null ? state.createDraft.assignee : getDefaultCreateAssigneeId();
      const priority = state.createDraft.priority || "normal";
      const blockedBy = parseBlockedByRows(state.createDraft.blockedByItems);
      const progressNote = state.createDraft.progressNote.trim();
      const needsHuman = state.createDraft.needsHuman === true;
      const notifyGroup = state.autoDispatchOnIdle === true && state.createDraft.notifyGroup === true;
      state.busy = true;
      try {
        const res = await invoke("task.create", {
          scopeId: state.scopeId,
          title,
          assignee: assignee || undefined,
          priority,
          blockedBy: blockedBy.length > 0 ? blockedBy : undefined,
          progressNote: progressNote || undefined,
          needsHuman,
          notifyGroup,
          locale: state.locale,
          sourceMessageSeq: state.pickedSourceMessageSeq ?? undefined,
          artifacts: state.pickedAttachments.length > 0 ? state.pickedAttachments : undefined,
          actor: "human",
        });
        state.showCreateOptions = false;
        state.showRecentMessages = false;
        state.pickedSourceMessageSeq = null;
        state.pickedAttachments = [];
        resetCreateDraft();
        applyMutationResponse(res);
        render();
        if (res.dispatch?.sent) {
          if (res.dispatch.targetName && res.dispatch.targetMuted) {
            showToast(t("card.followUpSentMuted", { target: res.dispatch.targetName, seq: res.dispatch.seq ?? "?" }));
          } else if (res.dispatch.targetName) {
            showToast(t("card.followUpSent", { target: res.dispatch.targetName, seq: res.dispatch.seq ?? "?" }));
          } else {
            showToast(t("card.followUpSentRoom", { seq: res.dispatch.seq ?? "?" }));
          }
        } else if (res.dispatch?.queued) {
          const reasonText = formatQueueReasonLabel(res.dispatch.queueReason);
          if (res.dispatch.targetName && res.dispatch.targetBusy) {
            showToast(
              t("queue.queuedToastWithTarget", {
                target: res.dispatch.targetName,
                shortId: res.task?.shortId ?? "?",
              }),
            );
          } else {
            showToast(
              t("queue.queuedToast", {
                shortId: res.task?.shortId ?? "?",
                reason: reasonText,
              }),
            );
          }
        } else if (res.dispatch && res.dispatch.sent === false) {
          state.error = t("card.dispatchFailed", {
            message: res.dispatch.error || "Unknown error",
          });
          render();
        }
      } catch (error) {
        state.error = t("error.action", {
          message: error instanceof Error ? error.message : String(error),
        });
        render();
      } finally {
        state.busy = false;
      }
    });

    for (const sel of root.querySelectorAll("[data-gtb-card-status]")) {
      sel.addEventListener("change", async () => {
        const taskId = sel.getAttribute("data-gtb-card-status");
        if (!taskId || !state.scopeId) return;
        try {
          const res = await invoke("task.update", {
            scopeId: state.scopeId,
            taskId,
            patch: { status: sel.value, actor: "human" },
          });
          applyMutationResponse(res);
          render();
          if (Array.isArray(res.newlyUnblocked) && res.newlyUnblocked.length > 0) {
            const labels = res.newlyUnblocked.map((u) => `#${u.shortId}`).join(", ");
            showToast(t("card.unblockedToast", { tasks: labels }));
          }
        } catch (error) {
          state.error = t("error.action", {
            message: error instanceof Error ? error.message : String(error),
          });
          render();
        }
      });
    }

    for (const btn of root.querySelectorAll("[data-gtb-toggle-needs]")) {
      btn.addEventListener("click", async () => {
        const taskId = btn.getAttribute("data-gtb-toggle-needs");
        const task = state.board.tasks.find((item) => item.id === taskId);
        if (!task || !state.scopeId) return;
        try {
          const res = await invoke("task.update", {
            scopeId: state.scopeId,
            taskId,
            patch: { needsHuman: !task.needsHuman, actor: "human" },
          });
          applyMutationResponse(res);
          render();
        } catch (error) {
          state.error = t("error.action", {
            message: error instanceof Error ? error.message : String(error),
          });
          render();
        }
      });
    }

    for (const btn of root.querySelectorAll("[data-gtb-open-detail]")) {
      btn.addEventListener("click", () => {
        const nextId = btn.getAttribute("data-gtb-open-detail");
        const task = state.board.tasks.find((item) => item.id === nextId) ?? null;
        state.selectedTaskId = nextId;
        initDetailDraft(task);
        state.detailMode = "edit";
        state.detailDirty = false;
        state.confirmDeleteTaskId = null;
        render();
      });
    }

    for (const btn of root.querySelectorAll("[data-gtb-jump-short]")) {
      btn.addEventListener("click", () => {
        const shortId = Number.parseInt(btn.getAttribute("data-gtb-jump-short") || "", 10);
        const target = state.board.tasks.find((item) => item.shortId === shortId);
        if (target) {
          state.selectedTaskId = target.id;
          initDetailDraft(target);
          state.detailMode = "edit";
          state.detailDirty = false;
          render();
        }
      });
    }

    const runTaskDispatchAction = async (taskId, mode) => {
      if (!taskId || !state.scopeId) return;
      try {
        const res = await invoke("task.dispatch", {
          scopeId: state.scopeId,
          taskId,
          mode,
          locale: state.locale,
        });
        if (res?.board) {
          applyMutationResponse(res);
          if (state.selectedTaskId === taskId && res.task && !state.detailDirty) {
            initDetailDraft(res.task);
          }
          render();
        }
        if (res.action === "cancelled") {
          showToast(t("queue.cancelledToast", { shortId: res.task?.shortId ?? "?" }));
        } else if (res.queued) {
          const reasonText = formatQueueReasonLabel(res.queueReason);
          if (res.targetName && res.targetBusy) {
            showToast(
              t("queue.queuedToastWithTarget", {
                target: res.targetName,
                shortId: res.task?.shortId ?? "?",
              }),
            );
          } else {
            showToast(
              t("queue.queuedToast", {
                shortId: res.task?.shortId ?? "?",
                reason: reasonText,
              }),
            );
          }
        } else if (res.sent) {
          if (res.targetName && res.targetMuted) {
            showToast(t("card.followUpSentMuted", { target: res.targetName, seq: res.seq ?? "?" }));
          } else if (res.targetName) {
            showToast(t("card.followUpSent", { target: res.targetName, seq: res.seq ?? "?" }));
          } else {
            showToast(t("card.followUpSentRoom", { seq: res.seq ?? "?" }));
          }
        }
      } catch (error) {
        if (state.selectedTaskId) captureDetailDraftFromDom();
        state.error = t("error.action", {
          message: error instanceof Error ? error.message : String(error),
        });
        render();
      }
    };

    for (const btn of root.querySelectorAll("[data-gtb-dispatch-auto]")) {
      btn.addEventListener("click", () => {
        void runTaskDispatchAction(btn.getAttribute("data-gtb-dispatch-auto"), "auto");
      });
    }
    for (const btn of root.querySelectorAll("[data-gtb-dispatch-queue]")) {
      btn.addEventListener("click", () => {
        void runTaskDispatchAction(btn.getAttribute("data-gtb-dispatch-queue"), "queue");
      });
    }
    for (const btn of root.querySelectorAll("[data-gtb-dispatch-now]")) {
      btn.addEventListener("click", () => {
        void runTaskDispatchAction(btn.getAttribute("data-gtb-dispatch-now"), "now");
      });
    }
    for (const btn of root.querySelectorAll("[data-gtb-dispatch-cancel]")) {
      btn.addEventListener("click", () => {
        void runTaskDispatchAction(btn.getAttribute("data-gtb-dispatch-cancel"), "cancel");
      });
    }

    for (const btn of root.querySelectorAll("[data-gtb-claim-task]")) {
      btn.addEventListener("click", async () => {
        const taskId = btn.getAttribute("data-gtb-claim-task");
        const task = state.board.tasks.find((item) => item.id === taskId);
        if (!task || !state.scopeId) return;
        try {
          const res = await invoke("task.update", {
            scopeId: state.scopeId,
            taskId,
            patch: { status: "in_progress", actor: "human" },
          });
          applyMutationResponse(res);
          render();
          showToast(t("queue.claimedToast", { shortId: task.shortId }));
        } catch (error) {
          state.error = t("error.action", {
            message: error instanceof Error ? error.message : String(error),
          });
          render();
        }
      });
    }

    for (const btn of root.querySelectorAll("[data-gtb-toggle-reassign]")) {
      btn.addEventListener("click", () => {
        const taskId = btn.getAttribute("data-gtb-toggle-reassign");
        state.reassigningTaskId = state.reassigningTaskId === taskId ? null : taskId;
        render();
        if (state.reassigningTaskId) {
          root.querySelector(`[data-gtb-quick-reassign="${state.reassigningTaskId}"]`)?.focus();
        }
      });
    }

    for (const btn of root.querySelectorAll("[data-gtb-cancel-reassign]")) {
      btn.addEventListener("click", () => {
        state.reassigningTaskId = null;
        render();
      });
    }

    for (const sel of root.querySelectorAll("[data-gtb-quick-reassign]")) {
      sel.addEventListener("change", async () => {
        const taskId = sel.getAttribute("data-gtb-quick-reassign");
        const task = state.board.tasks.find((item) => item.id === taskId);
        if (!task || !state.scopeId) return;
        const val = sel.value;
        state.reassigningTaskId = null;
        try {
          const res = await invoke("task.update", {
            scopeId: state.scopeId,
            taskId,
            patch: { assignee: val || null, actor: "human" },
          });
          applyMutationResponse(res);
          render();
          if (res.task?.assignee) {
            showToast(t("queue.reassignedToast", { shortId: task.shortId, target: res.task.assignee }));
          } else {
            showToast(t("queue.unassignedToast", { shortId: task.shortId }));
          }
        } catch (error) {
          state.error = t("error.action", {
            message: error instanceof Error ? error.message : String(error),
          });
          render();
        }
      });
    }

    for (const btn of root.querySelectorAll("[data-gtb-send-followup]")) {
      btn.addEventListener("click", async () => {
        const taskId = btn.getAttribute("data-gtb-send-followup");
        if (!taskId || !state.scopeId) return;
        try {
          const res = await invoke("group.postFollowUp", {
            scopeId: state.scopeId,
            taskId,
            locale: state.locale,
          });
          if (res?.board) {
            applyMutationResponse(res);
            render();
          }
          if (res.targetName && res.targetMuted) {
            showToast(t("card.followUpSentMuted", { target: res.targetName, seq: res.seq ?? "?" }));
          } else if (res.targetName) {
            showToast(t("card.followUpSent", { target: res.targetName, seq: res.seq ?? "?" }));
          } else {
            showToast(t("card.followUpSentRoom", { seq: res.seq ?? "?" }));
          }
        } catch (error) {
          if (state.selectedTaskId) captureDetailDraftFromDom();
          state.error = t("error.action", {
            message: error instanceof Error ? error.message : String(error),
          });
          render();
        }
      });
    }

    for (const btn of root.querySelectorAll("[data-gtb-send-followup-leader]")) {
      btn.addEventListener("click", async () => {
        const taskId = btn.getAttribute("data-gtb-send-followup-leader");
        if (!taskId || !state.scopeId) return;
        try {
          const res = await invoke("group.postFollowUp", {
            scopeId: state.scopeId,
            taskId,
            targetMode: "leader",
            locale: state.locale,
          });
          if (res.targetName && res.targetMuted) {
            showToast(t("card.followUpSentMuted", { target: res.targetName, seq: res.seq ?? "?" }));
          } else if (res.targetName) {
            showToast(t("card.followUpSent", { target: res.targetName, seq: res.seq ?? "?" }));
          } else {
            showToast(t("card.followUpSentRoom", { seq: res.seq ?? "?" }));
          }
        } catch (error) {
          if (state.selectedTaskId) captureDetailDraftFromDom();
          state.error = t("error.action", {
            message: error instanceof Error ? error.message : String(error),
          });
          render();
        }
      });
    }

    root.querySelector("[data-gtb-assign-leader]")?.addEventListener("click", () => {
      const leader = getRoomLeaderMember();
      const sel = root.querySelector("[data-gtb-detail-assignee]");
      if (leader && sel) {
        sel.value = leader.memberId;
        if (state.detailDraft) {
          state.detailDraft.assignee = leader.displayName;
          state.detailDraft.assigneeMemberId = leader.memberId;
        }
        state.detailDirty = true;
      }
    });

    for (const btn of root.querySelectorAll("[data-gtb-followup]")) {
      btn.addEventListener("click", async () => {
        const taskId = btn.getAttribute("data-gtb-followup");
        const task = state.board.tasks.find((item) => item.id === taskId);
        if (!task) return;
        const targetMember = resolveMemberForTask(state.room, task);
        const ok = await copyToClipboard(
          buildFollowUpPrompt({ task, room: state.room, targetMember, locale: state.locale }),
        );
        showToast(ok ? t("card.followUpCopied") : t("header.copyFailed"));
      });
    }

    for (const btn of root.querySelectorAll("[data-gtb-delete]")) {
      btn.addEventListener("click", async () => {
        const taskId = btn.getAttribute("data-gtb-delete");
        if (!taskId || !state.scopeId) return;
        if (state.confirmDeleteTaskId !== taskId) {
          if (state.selectedTaskId) {
            captureDetailDraftFromDom();
          }
          state.confirmDeleteTaskId = taskId;
          state.confirmClearDone = false;
          render();
          armConfirmReset();
          return;
        }
        state.confirmDeleteTaskId = null;
        try {
          const res = await invoke("task.delete", {
            scopeId: state.scopeId,
            taskId,
          });
          if (state.selectedTaskId === taskId) {
            state.selectedTaskId = null;
            state.detailDraft = null;
            state.detailDirty = false;
          }
          applyMutationResponse(res);
          render();
        } catch (error) {
          state.error = t("error.action", {
            message: error instanceof Error ? error.message : String(error),
          });
          render();
        }
      });
    }

    // Detail pane bindings
    root.querySelector("[data-gtb-detail-back]")?.addEventListener("click", () => {
      state.selectedTaskId = null;
      state.detailDraft = null;
      state.detailDirty = false;
      state.confirmDeleteTaskId = null;
      render();
    });

    for (const btn of root.querySelectorAll("[data-gtb-summary-mode]")) {
      btn.addEventListener("click", () => {
        captureDetailDraftFromDom();
        const mode = btn.getAttribute("data-gtb-summary-mode");
        state.detailMode = mode === "preview" ? "preview" : "edit";
        render();
      });
    }

    for (const btn of root.querySelectorAll("[data-gtb-import-att]")) {
      btn.addEventListener("click", async () => {
        const raw = btn.getAttribute("data-gtb-import-att");
        const task = state.board.tasks.find((item) => item.id === state.selectedTaskId);
        if (!raw || !task || !state.scopeId) return;
        captureDetailDraftFromDom();
        try {
          const res = await invoke("task.update", {
            scopeId: state.scopeId,
            taskId: task.id,
            patch: { addArtifacts: [raw], actor: "human" },
          });
          applyMutationResponse(res);
          render();
        } catch (error) {
          state.error = t("error.action", {
            message: error instanceof Error ? error.message : String(error),
          });
          render();
        }
      });
    }

    const detailForm = root.querySelector("[data-gtb-detail-form]");
    if (detailForm) {
      detailForm.addEventListener("input", () => {
        state.detailDirty = true;
      });
      detailForm.addEventListener("change", () => {
        state.detailDirty = true;
      });
      detailForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const task = state.board.tasks.find((item) => item.id === state.selectedTaskId);
        if (!task || !state.scopeId) return;
        captureDetailDraftFromDom();
        const draft = state.detailDraft;
        const title = (draft?.title ?? task.title).trim() || task.title;
        const status = draft?.status ?? task.status;
        const priority = draft?.priority ?? task.priority ?? "normal";
        const assigneeVal = draft?.assigneeMemberId || draft?.assignee || "";
        const blockedBy = parseBlockedByRows(draft?.blockedByItems ?? [], task.shortId);
        const needsHuman = draft?.needsHuman === true;
        const progressNote = draft?.progressNote ?? "";
        const detail = draft?.detail ?? "";
        const saveBtn = root.querySelector("[data-gtb-detail-save]");
        if (saveBtn) saveBtn.textContent = t("detail.saving");
        try {
          const res = await invoke("task.update", {
            scopeId: state.scopeId,
            taskId: task.id,
            patch: {
              title,
              status,
              priority,
              blockedBy,
              assignee: assigneeVal || null,
              needsHuman,
              progressNote: progressNote.trim() || null,
              detail: detail.trim() || null,
              actor: "human",
            },
          });
          state.detailDirty = false;
          applyMutationResponse(res);
          initDetailDraft(res.task);
          render();
          if (Array.isArray(res.newlyUnblocked) && res.newlyUnblocked.length > 0) {
            const labels = res.newlyUnblocked.map((u) => `#${u.shortId}`).join(", ");
            showToast(t("card.unblockedToast", { tasks: labels }));
          } else {
            showToast(t("detail.saved"));
          }
        } catch (error) {
          state.error = t("error.action", {
            message: error instanceof Error ? error.message : String(error),
          });
          render();
        }
      });
    }

    root.querySelector("[data-gtb-artifact-form]")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const task = state.board.tasks.find((item) => item.id === state.selectedTaskId);
      const input = root.querySelector("[data-gtb-artifact-input]");
      const raw = input?.value.trim() ?? "";
      if (!task || !raw || !state.scopeId) return;
      captureDetailDraftFromDom();
      try {
        const res = await invoke("task.update", {
          scopeId: state.scopeId,
          taskId: task.id,
          patch: { addArtifacts: [raw], actor: "human" },
        });
        applyMutationResponse(res);
        render();
      } catch (error) {
        state.error = t("error.action", {
          message: error instanceof Error ? error.message : String(error),
        });
        render();
      }
    });

    for (const btn of root.querySelectorAll("[data-gtb-copy-path]")) {
      btn.addEventListener("click", async () => {
        const p = btn.getAttribute("data-gtb-copy-path") ?? "";
        const ok = await copyToClipboard(p);
        showToast(ok ? t("header.copied") : t("header.copyFailed"));
      });
    }

    for (const btn of root.querySelectorAll("[data-gtb-remove-artifact]")) {
      btn.addEventListener("click", async () => {
        const p = btn.getAttribute("data-gtb-remove-artifact") ?? "";
        const task = state.board.tasks.find((item) => item.id === state.selectedTaskId);
        if (!task || !p || !state.scopeId) return;
        captureDetailDraftFromDom();
        try {
          const res = await invoke("task.update", {
            scopeId: state.scopeId,
            taskId: task.id,
            patch: { removeArtifactPaths: [p], actor: "human" },
          });
          applyMutationResponse(res);
          render();
        } catch (error) {
          state.error = t("error.action", {
            message: error instanceof Error ? error.message : String(error),
          });
          render();
        }
      });
    }
  }

  const onVisibilityChange = () => {
    if (!disposed && document.visibilityState === "visible") {
      void loadBoard({ silent: true });
    }
  };
  document.addEventListener("visibilitychange", onVisibilityChange);

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    signal?.removeEventListener("abort", dispose);
    if (pollTimer) clearInterval(pollTimer);
    if (toastTimer) clearTimeout(toastTimer);
    if (confirmTimer) clearTimeout(confirmTimer);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    root.replaceChildren();
  };

  if (signal?.aborted) {
    dispose();
  } else {
    signal?.addEventListener("abort", dispose, { once: true });
    void loadBoard();
  }

  return {
    setScope(nextScopeId) {
      state.scopeId = nextScopeId;
      state.manualScopeOverride = true;
      state.memberFilterId = null;
      state.selectedTaskId = null;
      state.detailDraft = null;
      state.detailDirty = false;
      resetCreateDraft();
      void loadBoard();
    },
    async setSession(nextSessionId) {
      if (!nextSessionId || nextSessionId === state.sessionId) return;
      state.sessionId = nextSessionId;
      const reqSessionSeq = ++sessionSeq;
      try {
        const probe = await invoke("session.scope", { sessionId: nextSessionId });
        if (disposed || reqSessionSeq !== sessionSeq || state.sessionId !== nextSessionId) return;
        const resolvedScope = probe?.scopeId ?? null;
        state.boundSessionScopeId = resolvedScope;
        // Same group room (e.g. clicking another member's file preview in CH Web Group Chat):
        // do NOT reset selectedTaskId or disrupt editing!
        if (resolvedScope && resolvedScope === state.scopeId) {
          return;
        }
        // Switched to a genuinely different group room or thread: follow automatically.
        state.manualScopeOverride = false;
        state.memberFilterId = null;
        state.selectedTaskId = null;
        state.detailDraft = null;
        state.detailDirty = false;
        state.showRecentMessages = false;
        state.pickedSourceMessageSeq = null;
        state.pickedAttachments = [];
        resetCreateDraft();
        void loadBoard();
      } catch {
        if (disposed || reqSessionSeq !== sessionSeq || state.sessionId !== nextSessionId) return;
        if (!state.manualScopeOverride) {
          state.selectedTaskId = null;
          state.detailDraft = null;
          state.detailDirty = false;
          resetCreateDraft();
          void loadBoard();
        }
      }
    },
    setLocale(nextLocale) {
      if (nextLocale === state.locale) return;
      state.locale = nextLocale;
      notifyHostTitle();
      render();
    },
    refresh() {
      void loadBoard();
    },
    dispose,
  };
}
