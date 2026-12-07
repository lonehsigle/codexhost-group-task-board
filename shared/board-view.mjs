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
const FILTERS = ["all", "needsHuman", "active", "todo", "done"];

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
    const matched = room.members.find(
      (m) => m.displayName.toLowerCase() === lower || m.handle.toLowerCase() === lower,
    );
    if (matched) return matched.displayName;
  }
  return clean;
}

function parseBlockedByInput(raw) {
  if (typeof raw !== "string" || !raw.trim()) return [];
  const nums = [];
  const seen = new Set();
  for (const part of raw.split(/[\s,，;；]+/u)) {
    const match = /^#?(\d+)$/u.exec(part.trim());
    if (!match) continue;
    const n = Number.parseInt(match[1], 10);
    if (Number.isInteger(n) && n > 0 && !seen.has(n)) {
      seen.add(n);
      nums.push(n);
    }
  }
  nums.sort((a, b) => a - b);
  return nums;
}

function getDepState(task, tasksByShortId) {
  const deps = Array.isArray(task.blockedBy) ? task.blockedBy : [];
  if (deps.length === 0) return { hasDeps: false, pending: [], ready: true };
  const pending = [];
  for (const depId of deps) {
    const dep = tasksByShortId.get(depId);
    if (dep && dep.status !== "done" && dep.status !== "cancelled") {
      pending.push(depId);
    }
  }
  return { hasDeps: true, pending, ready: pending.length === 0 };
}

function filterTasks(tasks, filter, memberFilterId, room) {
  let list = tasks;
  if (filter === "needsHuman") {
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
    counts: { total: 0, open: 0, todo: 0, inProgress: 0, blocked: 0, done: 0, cancelled: 0, needsHuman: 0 },
    brief: "",
    sourceMessages: {},
    memoryInfo: null,
    mcp: { running: false, port: null, url: null, error: null },
    bridge: { available: false, hasActivityApi: false, hasHarnessApi: false },
    pollIntervalSec: 2,
    defaultAssignLeader: true,
    filter: "all",
    memberFilterId: null,
    showCreateOptions: false,
    showRecentMessages: false,
    recentMessages: [],
    recentMessagesLoading: false,
    pickedSourceMessageSeq: null,
    pickedAttachments: [],
    selectedTaskId: null,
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
    if (!silent) {
      state.loading = true;
      state.error = null;
      render();
    }
    try {
      const payload = await invoke("context.resolve", {
        ...(state.manualScopeOverride && state.scopeId ? { scopeId: state.scopeId } : {}),
        ...(state.sessionId ? { sessionId: state.sessionId } : {}),
      });
      if (disposed) return;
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

      if (
        silent &&
        sameScope &&
        incomingVersion === state.board.boardVersion &&
        sameRoomMeta &&
        sameMemory &&
        sameBridge &&
        incomingDefaultLeader === state.defaultAssignLeader &&
        payload?.mcp?.running === state.mcp.running &&
        payload?.mcp?.port === state.mcp.port
      ) {
        return;
      }
      if (silent && sameScope && isUserEditing()) {
        if (incomingVersion !== state.board.boardVersion) {
          state.pendingExternalVersion = incomingVersion;
          renderBannerOnly();
        }
        return;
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
      state.pollIntervalSec = payload.pollIntervalSec ?? state.pollIntervalSec;
      state.defaultAssignLeader = incomingDefaultLeader;
      state.pendingExternalVersion = null;
      state.loading = false;
      state.error = null;
      if (
        state.memberFilterId &&
        !(state.room?.members ?? []).some((m) => m.memberId === state.memberFilterId && m.status !== "removed")
      ) {
        state.memberFilterId = null;
      }
      if (
        state.selectedTaskId &&
        !state.board.tasks.some((item) => item.id === state.selectedTaskId)
      ) {
        state.selectedTaskId = null;
        state.detailDirty = false;
      }
      notifyHostTitle();
      render();
      restartPolling();
    } catch (error) {
      if (disposed) return;
      state.loading = false;
      if (!silent) {
        state.error = t("error.load", {
          message: error instanceof Error ? error.message : String(error),
        });
        render();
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

  function renderMemberOptions(selectedAssignee, selectedMemberId = null) {
    const members = activeMembers();
    const opts = [`<option value="">${escapeHtml(t("new.unassigned"))}</option>`];
    const normSelected = stripAt(selectedAssignee).toLowerCase();
    let matched = !normSelected && !selectedMemberId;
    for (const m of members) {
      const val = m.memberId;
      const isSelected =
        (selectedMemberId && selectedMemberId === m.memberId) ||
        (normSelected &&
          (normSelected === m.displayName.toLowerCase() || normSelected === m.handle.toLowerCase()));
      if (isSelected) matched = true;
      const tags = [];
      if (m.isLeader) tags.push(t("hud.leaderBadge"));
      if (m.status === "muted") tags.push(t("card.assigneeMuted"));
      const prefix = m.isLeader ? "★ " : "";
      const suffix = tags.length > 0 ? ` [${tags.join(" · ")}]` : "";
      opts.push(
        `<option value="${escapeHtml(val)}"${isSelected ? " selected" : ""}>${escapeHtml(
          `${prefix}${m.displayName}${suffix}`,
        )}</option>`,
      );
    }
    if (!matched && normSelected) {
      opts.push(
        `<option value="${escapeHtml(normSelected)}" selected>${escapeHtml(normSelected)}</option>`,
      );
    }
    return opts.join("");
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

    // Open task counts per member
    const openByMember = new Map();
    for (const task of state.board.tasks) {
      if (task.status === "done" || task.status === "cancelled") continue;
      const m = resolveMemberForTask(room, task);
      if (m) openByMember.set(m.memberId, (openByMember.get(m.memberId) ?? 0) + 1);
    }

    const rosterHtml =
      members.length > 0
        ? `<div class="gtb-roster-bar">
            <button type="button" class="gtb-member-chip${state.memberFilterId === null ? " is-active" : ""}" data-gtb-member-filter="">
              ${escapeHtml(t("hud.allMembers"))}
            </button>
            ${members
              .map((m) => {
                const color = resolveMemberAccentColor(m.accentColor, m.displayName);
                const taskCount = openByMember.get(m.memberId) ?? 0;
                const rtClass =
                  m.runtimeState === "running"
                    ? " is-working"
                    : m.runtimeState === "waiting"
                      ? " is-waiting"
                      : "";
                const rtTitle =
                  m.runtimeState === "running"
                    ? t("hud.memberWorking")
                    : m.runtimeState === "waiting"
                      ? t("hud.memberWaiting")
                      : m.status === "muted"
                        ? t("hud.memberMuted")
                        : m.note || m.roleName || m.displayName;
                const navBtn = onNavigateThread
                  ? `<span class="gtb-member-jump" data-gtb-open-thread="${escapeHtml(m.threadId)}" title="${escapeHtml(t("hud.openThread", { name: m.displayName }))}">↗</span>`
                  : "";
                return `<button type="button" class="gtb-member-chip${state.memberFilterId === m.memberId ? " is-active" : ""}${m.status === "muted" ? " is-muted" : ""}${rtClass}" data-gtb-member-filter="${escapeHtml(m.memberId)}" title="${escapeHtml(rtTitle)}">
                  <span class="gtb-member-dot" style="background:${escapeHtml(color)}"></span>
                  ${m.isLeader ? '<span class="gtb-leader-star">★</span>' : ""}
                  <span class="gtb-member-name">${escapeHtml(m.displayName)}</span>
                  ${m.runtimeState === "running" ? '<span class="gtb-rt-dot is-running"></span>' : ""}
                  ${m.runtimeState === "waiting" ? '<span class="gtb-rt-dot is-waiting"></span>' : ""}
                  ${taskCount > 0 ? `<span class="gtb-pill-count">${taskCount}</span>` : ""}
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
          ${memBtn}
        </div>
        ${rosterHtml}
      </div>
    `;
  }

  function renderDetailView(task) {
    const statusOpts = STATUS_ORDER.map(
      (st) =>
        `<option value="${st}"${task.status === st ? " selected" : ""}>${escapeHtml(t(`status.${st}`))}</option>`,
    ).join("");
    const priorityOpts = PRIORITY_ORDER.map(
      (pr) =>
        `<option value="${pr}"${(task.priority ?? "normal") === pr ? " selected" : ""}>${escapeHtml(t(`priority.${pr}`))}</option>`,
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
            task.detail
              ? renderSafeMarkdown(task.detail)
              : `<span class="gtb-muted">${escapeHtml(t("detail.summaryEmpty"))}</span>`
          }</div>`
        : `<textarea class="gtb-textarea" rows="6" data-gtb-detail-summary placeholder="${escapeHtml(t("detail.summaryLabel"))}">${escapeHtml(task.detail ?? "")}</textarea>`;

    const isConfirmingDelete = state.confirmDeleteTaskId === task.id;
    const blockedByValue = Array.isArray(task.blockedBy) && task.blockedBy.length > 0
      ? task.blockedBy.map((n) => `#${n}`).join(", ")
      : "";

    const canSendDirect = state.bridge.available && state.mode === "group";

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

        ${sourceMsgHtml}

        <form class="gtb-detail-form" data-gtb-detail-form>
          <label class="gtb-field">
            <span>${escapeHtml(t("detail.titleLabel"))}</span>
            <input type="text" class="gtb-input" data-gtb-detail-title value="${escapeHtml(task.title)}" maxlength="200" required />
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
              <select class="gtb-select" data-gtb-detail-assignee>${renderMemberOptions(task.assignee, task.assigneeMemberId)}</select>
            </label>
          </div>

          <label class="gtb-field">
            <span>${escapeHtml(t("detail.blockedByLabel"))}</span>
            <input type="text" class="gtb-input" data-gtb-detail-blocked-by value="${escapeHtml(blockedByValue)}" placeholder="#1, #2" />
          </label>

          <label class="gtb-checkbox-row">
            <input type="checkbox" data-gtb-detail-needs-human${task.needsHuman ? " checked" : ""} />
            <span>${escapeHtml(t("detail.needsHumanLabel"))}</span>
          </label>

          <label class="gtb-field">
            <span>${escapeHtml(t("detail.noteLabel"))}</span>
            <input type="text" class="gtb-input" data-gtb-detail-note value="${escapeHtml(task.progressNote ?? "")}" maxlength="500" placeholder="${escapeHtml(t("new.notePlaceholder"))}" />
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
                ? `<button type="button" class="gtb-btn-secondary" data-gtb-send-followup="${escapeHtml(task.id)}">${escapeHtml(
                    !assignedMember && getRoomLeaderMember() ? t("card.sendFollowUpLeader") : t("card.sendFollowUp"),
                  )}</button>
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
    const sourceMsg = task.sourceMessageSeq
      ? state.sourceMessages?.[String(task.sourceMessageSeq)] ?? null
      : null;
    const sourceTooltip = sourceMsg ? `${sourceMsg.senderName}: ${sourceMsg.excerpt}` : "";

    const isConfirmingDelete = state.confirmDeleteTaskId === task.id;
    const canSendDirect = state.bridge.available && state.mode === "group";
    const accent = assignedMember
      ? resolveMemberAccentColor(assignedMember.accentColor, assignedMember.displayName)
      : null;

    return `
      <article class="gtb-card gtb-status-${escapeHtml(task.status)}${isActiveNeedsHuman ? " is-needs-human" : ""}${task.priority === "high" && task.status !== "done" && task.status !== "cancelled" ? " is-high-priority" : ""}" data-gtb-task-id="${escapeHtml(task.id)}">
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

        ${task.progressNote ? `<p class="gtb-card-note">${escapeHtml(task.progressNote)}</p>` : ""}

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
            showDeps
              ? depState.pending.length > 0
                ? `<button type="button" class="gtb-meta-chip gtb-dep-chip is-waiting" data-gtb-jump-short="${depState.pending[0]}">${escapeHtml(
                    t("card.waitsDeps", { deps: depState.pending.map((n) => `#${n}`).join(", ") }),
                  )}</button>`
                : `<span class="gtb-meta-chip gtb-dep-chip is-ready">✓ ${escapeHtml(t("card.depsReady"))}</span>`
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

        <div class="gtb-card-actions">
          <button type="button" class="gtb-btn-ghost" data-gtb-open-detail="${escapeHtml(task.id)}">${escapeHtml(t("card.detail"))}</button>
          ${
            canSendDirect
              ? `<button type="button" class="gtb-btn-ghost gtb-accent-text" data-gtb-send-followup="${escapeHtml(task.id)}">${escapeHtml(
                  !assignedMember && getRoomLeaderMember() ? t("card.sendFollowUpLeader") : t("card.sendFollowUp"),
                )}</button>
                 <button type="button" class="gtb-btn-ghost" data-gtb-followup="${escapeHtml(task.id)}" title="${escapeHtml(t("card.copyFollowUp"))}">${escapeHtml(t("card.copyShort"))}</button>`
              : `<button type="button" class="gtb-btn-ghost" data-gtb-followup="${escapeHtml(task.id)}">${escapeHtml(
                  !assignedMember && getRoomLeaderMember() ? t("card.followUpLeader") : t("card.followUp"),
                )}</button>`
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
    return `
      <div class="gtb-msg-picker">
        ${state.recentMessages
          .slice()
          .reverse()
          .map(
            (msg) => `
              <button type="button" class="gtb-msg-option${state.pickedSourceMessageSeq === msg.seq ? " is-selected" : ""}" data-gtb-pick-msg="${msg.seq}">
                <div class="gtb-msg-option-head">
                  <span class="gtb-short-id">#${msg.seq}</span>
                  <strong>${escapeHtml(msg.senderName)}</strong>
                  ${msg.attachments.length > 0 ? `<span class="gtb-meta-chip">📎 ${msg.attachments.length}</span>` : ""}
                </div>
                <div class="gtb-msg-option-text">${escapeHtml(msg.excerpt || "(attachment)")}</div>
              </button>
            `,
          )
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

    const filtersHtml = FILTERS.map((key) => {
      let badge = "";
      if (key === "needsHuman" && state.counts.needsHuman > 0) {
        badge = ` <span class="gtb-pill-count">${state.counts.needsHuman}</span>`;
      } else if (key === "active" && state.counts.inProgress + state.counts.blocked > 0) {
        badge = ` <span class="gtb-pill-count">${state.counts.inProgress + state.counts.blocked}</span>`;
      }
      return `<button type="button" class="gtb-filter-pill${state.filter === key ? " is-active" : ""}" data-gtb-filter="${key}">${escapeHtml(t(`filter.${key}`))}${badge}</button>`;
    }).join("");

    const doneTotal = (state.counts.done ?? 0) + (state.counts.cancelled ?? 0);
    const canPostNotice = state.bridge.available && state.mode === "group";
    const defaultLeader = state.defaultAssignLeader ? getRoomLeaderMember() : null;
    const defaultCreateAssigneeId = getDefaultCreateAssigneeId();
    const quickPlaceholder = defaultLeader
      ? t("new.placeholderLeader", { name: defaultLeader.displayName })
      : t("new.placeholder");

    const bodyHtml = selectedTask
      ? renderDetailView(selectedTask)
      : `
        <form class="gtb-create-box" data-gtb-create-form>
          <div class="gtb-create-row">
            <input type="text" class="gtb-input" data-gtb-quick-title placeholder="${escapeHtml(quickPlaceholder)}" maxlength="200"${state.loading ? " disabled" : ""} />
            <button type="button" class="gtb-btn-ghost" data-gtb-toggle-create-opts${state.loading ? " disabled" : ""}>${escapeHtml(t("new.more"))}</button>
            <button type="submit" class="gtb-btn-primary"${state.loading ? " disabled" : ""}>${escapeHtml(t("new.add"))}</button>
          </div>
          ${
            state.showCreateOptions
              ? `<div class="gtb-create-extra">
                  <div class="gtb-create-grid-2">
                    <select class="gtb-select" data-gtb-create-assignee aria-label="${escapeHtml(t("new.assignee"))}">${renderMemberOptions("", defaultCreateAssigneeId)}</select>
                    <select class="gtb-select" data-gtb-create-priority aria-label="${escapeHtml(t("new.priority"))}">
                      ${PRIORITY_ORDER.map(
                        (pr) =>
                          `<option value="${pr}"${pr === "normal" ? " selected" : ""}>${escapeHtml(t(`priority.${pr}`))}</option>`,
                      ).join("")}
                    </select>
                  </div>
                  ${
                    defaultLeader?.status === "muted"
                      ? `<div class="gtb-muted gtb-leader-muted-hint">${escapeHtml(t("new.leaderMutedHint"))}</div>`
                      : ""
                  }
                  <input type="text" class="gtb-input" data-gtb-create-blocked-by placeholder="${escapeHtml(t("new.blockedByPlaceholder"))}" />
                  <input type="text" class="gtb-input" data-gtb-create-note placeholder="${escapeHtml(t("new.notePlaceholder"))}" maxlength="500" />
                  <div class="gtb-create-footer">
                    <div class="gtb-create-toggles">
                      <label class="gtb-checkbox-row">
                        <input type="checkbox" data-gtb-create-needs-human />
                        <span>${escapeHtml(t("new.needsHuman"))}</span>
                      </label>
                      ${
                        canPostNotice
                          ? `<label class="gtb-checkbox-row">
                              <input type="checkbox" data-gtb-create-notify-group />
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

        ${renderGroupHud()}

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
    state.board = res.board;
    state.counts = res.counts;
    if (typeof res.brief === "string") state.brief = res.brief;
    if (res.sourceMessages && typeof res.sourceMessages === "object") {
      state.sourceMessages = res.sourceMessages;
    }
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
      state.detailDirty = false;
      state.showRecentMessages = false;
      state.pickedSourceMessageSeq = null;
      state.pickedAttachments = [];
      void loadBoard();
    });

    root.querySelector("[data-gtb-return-bound]")?.addEventListener("click", () => {
      state.manualScopeOverride = false;
      state.scopeId = state.boundSessionScopeId;
      state.memberFilterId = null;
      state.selectedTaskId = null;
      state.detailDirty = false;
      void loadBoard();
    });

    for (const btn of root.querySelectorAll("[data-gtb-refresh]")) {
      btn.addEventListener("click", () => {
        state.detailDirty = false;
        void loadBoard();
      });
    }

    root.querySelector("[data-gtb-copy-guide]")?.addEventListener("click", async () => {
      const text = buildGroupMemoryProtocol({
        room: state.room,
        roomId: state.room?.roomId ?? state.scopeId,
        roomTitle: state.room?.title ?? "",
        locale: state.locale,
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

    root.querySelector("[data-gtb-post-notice]")?.addEventListener("click", async () => {
      if (!state.room) return;
      try {
        const res = await invoke("group.postNotice", { scopeId: state.room.roomId });
        showToast(t("header.noticePosted", { seq: res.seq ?? "?" }));
      } catch (error) {
        state.error = t("error.action", {
          message: error instanceof Error ? error.message : String(error),
        });
        render();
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
        state.detailDirty = false;
        render();
      });
    }

    root.querySelector("[data-gtb-toggle-create-opts]")?.addEventListener("click", () => {
      const existingTitle = root.querySelector("[data-gtb-quick-title]")?.value ?? "";
      state.showCreateOptions = !state.showCreateOptions;
      if (!state.showCreateOptions) state.showRecentMessages = false;
      render();
      const nextInput = root.querySelector("[data-gtb-quick-title]");
      if (nextInput) {
        nextInput.value = existingTitle;
        nextInput.focus();
      }
    });

    root.querySelector("[data-gtb-toggle-msg-picker]")?.addEventListener("click", async () => {
      const existingTitle = root.querySelector("[data-gtb-quick-title]")?.value ?? "";
      state.showRecentMessages = !state.showRecentMessages;
      if (state.showRecentMessages && state.room) {
        state.recentMessagesLoading = true;
        render();
        const inputEl = root.querySelector("[data-gtb-quick-title]");
        if (inputEl) inputEl.value = existingTitle;
        try {
          const res = await invoke("room.messages", { roomId: state.room.roomId, limit: 10 });
          state.recentMessages = Array.isArray(res?.messages) ? res.messages : [];
        } catch {
          state.recentMessages = [];
        } finally {
          state.recentMessagesLoading = false;
        }
      }
      render();
      const nextInput = root.querySelector("[data-gtb-quick-title]");
      if (nextInput) nextInput.value = existingTitle;
    });

    for (const btn of root.querySelectorAll("[data-gtb-pick-msg]")) {
      btn.addEventListener("click", () => {
        const seq = Number.parseInt(btn.getAttribute("data-gtb-pick-msg") || "", 10);
        const msg = state.recentMessages.find((item) => item.seq === seq);
        if (!msg) return;
        const titleEl = root.querySelector("[data-gtb-quick-title]");
        let existingTitle = titleEl?.value ?? "";
        state.pickedSourceMessageSeq = msg.seq;
        state.pickedAttachments = (msg.attachments ?? []).map((a) => `${a.name}|${a.path}`);
        state.showRecentMessages = false;
        if (!existingTitle.trim() && msg.excerpt) {
          existingTitle = msg.excerpt.split(/\r?\n/u)[0].slice(0, 120);
        }
        render();
        const nextInput = root.querySelector("[data-gtb-quick-title]");
        if (nextInput) {
          nextInput.value = existingTitle;
          nextInput.focus();
        }
      });
    }

    root.querySelector("[data-gtb-clear-picked-msg]")?.addEventListener("click", () => {
      const existingTitle = root.querySelector("[data-gtb-quick-title]")?.value ?? "";
      state.pickedSourceMessageSeq = null;
      state.pickedAttachments = [];
      render();
      const nextInput = root.querySelector("[data-gtb-quick-title]");
      if (nextInput) nextInput.value = existingTitle;
    });

    root.querySelector("[data-gtb-create-form]")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (state.busy || !state.scopeId) return;
      const titleEl = root.querySelector("[data-gtb-quick-title]");
      const title = titleEl?.value.trim() ?? "";
      if (!title) return;
      const assigneeEl = root.querySelector("[data-gtb-create-assignee]");
      // If Options panel is open, respect explicit selection (including "Unassigned");
      // otherwise default to the room leader in Leader Mode when `defaultAssignLeader` is enabled.
      const assignee = assigneeEl ? assigneeEl.value : getDefaultCreateAssigneeId();
      const priority = root.querySelector("[data-gtb-create-priority]")?.value ?? "normal";
      const blockedByRaw = root.querySelector("[data-gtb-create-blocked-by]")?.value ?? "";
      const blockedBy = parseBlockedByInput(blockedByRaw);
      const progressNote = root.querySelector("[data-gtb-create-note]")?.value.trim() ?? "";
      const needsHuman = root.querySelector("[data-gtb-create-needs-human]")?.checked === true;
      const notifyGroup = root.querySelector("[data-gtb-create-notify-group]")?.checked === true;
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
        state.selectedTaskId = btn.getAttribute("data-gtb-open-detail");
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
          state.detailMode = "edit";
          state.detailDirty = false;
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
          if (res.targetName && res.targetMuted) {
            showToast(t("card.followUpSentMuted", { target: res.targetName, seq: res.seq ?? "?" }));
          } else if (res.targetName) {
            showToast(t("card.followUpSent", { target: res.targetName, seq: res.seq ?? "?" }));
          } else {
            showToast(t("card.followUpSentRoom", { seq: res.seq ?? "?" }));
          }
        } catch (error) {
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
      state.detailDirty = false;
      state.confirmDeleteTaskId = null;
      render();
    });

    for (const btn of root.querySelectorAll("[data-gtb-summary-mode]")) {
      btn.addEventListener("click", () => {
        const mode = btn.getAttribute("data-gtb-summary-mode");
        const textarea = root.querySelector("[data-gtb-detail-summary]");
        const task = state.board.tasks.find((item) => item.id === state.selectedTaskId);
        if (textarea && task) {
          task.detail = textarea.value;
        }
        state.detailMode = mode === "preview" ? "preview" : "edit";
        render();
      });
    }

    for (const btn of root.querySelectorAll("[data-gtb-import-att]")) {
      btn.addEventListener("click", async () => {
        const raw = btn.getAttribute("data-gtb-import-att");
        const task = state.board.tasks.find((item) => item.id === state.selectedTaskId);
        if (!raw || !task || !state.scopeId) return;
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
        const title = root.querySelector("[data-gtb-detail-title]")?.value.trim() ?? task.title;
        const status = root.querySelector("[data-gtb-detail-status]")?.value ?? task.status;
        const priority = root.querySelector("[data-gtb-detail-priority]")?.value ?? task.priority ?? "normal";
        const assigneeVal = root.querySelector("[data-gtb-detail-assignee]")?.value ?? "";
        const blockedByRaw = root.querySelector("[data-gtb-detail-blocked-by]")?.value ?? "";
        const blockedBy = parseBlockedByInput(blockedByRaw);
        const needsHuman = root.querySelector("[data-gtb-detail-needs-human]")?.checked === true;
        const progressNote = root.querySelector("[data-gtb-detail-note]")?.value ?? "";
        const summaryEl = root.querySelector("[data-gtb-detail-summary]");
        const detail = summaryEl ? summaryEl.value : task.detail ?? "";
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
    if (pollTimer) clearInterval(pollTimer);
    if (toastTimer) clearTimeout(toastTimer);
    if (confirmTimer) clearTimeout(confirmTimer);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    root.replaceChildren();
  };

  signal?.addEventListener("abort", dispose, { once: true });
  void loadBoard();

  return {
    setScope(nextScopeId) {
      state.scopeId = nextScopeId;
      state.manualScopeOverride = true;
      state.memberFilterId = null;
      state.selectedTaskId = null;
      state.detailDirty = false;
      void loadBoard();
    },
    async setSession(nextSessionId) {
      if (!nextSessionId || nextSessionId === state.sessionId) return;
      state.sessionId = nextSessionId;
      try {
        const probe = await invoke("session.scope", { sessionId: nextSessionId });
        if (disposed) return;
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
        state.detailDirty = false;
        state.showRecentMessages = false;
        state.pickedSourceMessageSeq = null;
        state.pickedAttachments = [];
        void loadBoard();
      } catch {
        if (!state.manualScopeOverride) {
          state.selectedTaskId = null;
          state.detailDirty = false;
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
