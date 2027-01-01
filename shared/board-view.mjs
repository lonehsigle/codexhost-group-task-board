import {
  buildFollowUpPrompt,
  buildGroupMemoryProtocol,
  copyToClipboard,
  escapeHtml,
  formatRelativeTime,
  renderSafeMarkdown,
  resolveMemberAccentColor,
} from "./format.mjs";
import { HELP_TABS, renderHelpGuideModal } from "./help-guide.mjs";
import { actionError, createTranslator } from "./i18n.mjs";
import { MAX_QUERY_LENGTH, searchTasks } from "./task-query.mjs";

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

const REFRESH_ICON_SVG =
  '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
  '<path d="M13.25 8a5.25 5.25 0 1 1-1.38-3.55M13.25 2.75v2.5h-2.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>' +
  "</svg>";

const CONTROLS_CHEVRON_SVG =
  '<svg class="gtb-controls-chevron" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
  '<path d="M3.75 6L8 10.25L12.25 6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>' +
  "</svg>";

const MORE_ICON_SVG =
  '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
  '<circle cx="3.5" cy="8" r="1.25" fill="currentColor"/><circle cx="8" cy="8" r="1.25" fill="currentColor"/><circle cx="12.5" cy="8" r="1.25" fill="currentColor"/>' +
  "</svg>";

const HELP_ICON_SVG =
  '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
  '<circle cx="8" cy="8" r="6" stroke="currentColor" stroke-width="1.4"/>' +
  '<path d="M6.35 6.2a1.75 1.75 0 0 1 3.3.78c0 1.02-1.15 1.32-1.45 1.82-.12.2-.18.42-.18.7" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>' +
  '<circle cx="8" cy="11.45" r="0.8" fill="currentColor"/>' +
  "</svg>";

const ARTIFACT_FILE_SVG =
  '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
  '<path d="M4.25 2.25h4.8l2.7 2.7v8.8a1 1 0 0 1-1 1h-6.5a1 1 0 0 1-1-1v-10.5a1 1 0 0 1 1-1Z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/>' +
  '<path d="M9 2.5v2.75h2.75" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/>' +
  "</svg>";

const ARTIFACT_IMAGE_SVG =
  '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
  '<rect x="2.25" y="2.75" width="11.5" height="10.5" rx="1.6" stroke="currentColor" stroke-width="1.35"/>' +
  '<circle cx="5.75" cy="6.1" r="1.1" fill="currentColor"/>' +
  '<path d="M3.2 11.5l2.8-2.9 2.1 2 1.8-1.9 2.9 2.8" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>' +
  "</svg>";

const ARTIFACT_MEDIA_SVG =
  '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
  '<rect x="2.25" y="3" width="11.5" height="10" rx="1.6" stroke="currentColor" stroke-width="1.35"/>' +
  '<path d="M6.6 5.9 10.6 8l-4 2.1V5.9Z" fill="currentColor"/>' +
  "</svg>";

const ARTIFACT_LINK_SVG =
  '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
  '<path d="M6.7 9.3 9.3 6.7M5.5 6.8 4.1 8.2a2.5 2.5 0 0 0 3.54 3.54l1.4-1.4M10.5 9.2l1.4-1.4A2.5 2.5 0 0 0 8.36 4.26l-1.4 1.4" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/>' +
  "</svg>";

const FOLDER_ICON_SVG =
  '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
  '<path d="M2.25 4.25a1.25 1.25 0 0 1 1.25-1.25h2.7l1.3 1.4h5a1.25 1.25 0 0 1 1.25 1.25v6.1a1.25 1.25 0 0 1-1.25 1.25h-9a1.25 1.25 0 0 1-1.25-1.25v-7.5Z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"/>' +
  "</svg>";

const EYE_ICON_SVG =
  '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
  '<path d="M1.75 8s2.25-4 6.25-4 6.25 4 6.25 4-2.25 4-6.25 4-6.25-4-6.25-4Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>' +
  '<circle cx="8" cy="8" r="1.75" stroke="currentColor" stroke-width="1.4"/>' +
  "</svg>";

const SEARCH_ICON_SVG =
  '<svg class="gtb-search-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
  '<circle cx="7.25" cy="7.25" r="4.5" stroke="currentColor" stroke-width="1.45"/>' +
  '<path d="M10.8 10.8l2.7 2.7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>' +
  "</svg>";

const PUSH_ARTIFACT_SVG =
  '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
  '<path d="M8 10.75V2.75M4.75 6L8 2.75 11.25 6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>' +
  '<path d="M2.75 10.25v2a1 1 0 0 0 1 1h8.5a1 1 0 0 0 1-1v-2" stroke="currentColor" stroke-width="1.45" stroke-linecap="round"/>' +
  "</svg>";

let hostArtifactRpcSeq = 0;

/**
 * Call CodexHost's same-origin Web Artifacts RPC (`POST api/codexhost/artifacts/*`)
 * so board tasks & deliverables can push/update directly into the native Artifacts library.
 */
async function callHostArtifactsRpc(method, args, signal = null) {
  const origin =
    typeof globalThis.location?.origin === "string" ? globalThis.location.origin : "";
  if (typeof globalThis.fetch !== "function" || !/^https?:/iu.test(origin)) {
    const err = new Error("HOST_ARTIFACTS_RPC_UNAVAILABLE");
    err.code = "HOST_ARTIFACTS_RPC_UNAVAILABLE";
    throw err;
  }
  const timeoutSignal =
    typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(15_000)
      : null;
  const combinedSignal =
    signal && timeoutSignal && typeof AbortSignal.any === "function"
      ? AbortSignal.any([signal, timeoutSignal])
      : signal || timeoutSignal || undefined;
  let response;
  try {
    response = await globalThis.fetch(`api/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "client-request",
        rpcId: `gtb-art-${++hostArtifactRpcSeq}`,
        method,
        payload: { args },
      }),
      signal: combinedSignal,
    });
  } catch (error) {
    const err = new Error(error instanceof Error ? error.message : String(error));
    err.code = "HOST_ARTIFACTS_RPC_UNAVAILABLE";
    throw err;
  }
  if (!response.ok) {
    const err = new Error(`HTTP ${response.status}`);
    err.code = response.status === 404 || response.status === 405 ? "HOST_ARTIFACTS_RPC_UNAVAILABLE" : "HTTP_ERROR";
    throw err;
  }
  const data = await response.json();
  if (!data?.result?.ok) {
    const rpcErr = data?.result?.error ?? {};
    const code = typeof rpcErr.code === "string" ? rpcErr.code : "RPC_ERROR";
    const message = typeof rpcErr.message === "string" ? rpcErr.message : code;
    const err = new Error(message);
    err.code =
      /unknown method|not found|method_not_found/iu.test(`${code} ${message}`) &&
      !code.startsWith("ARTIFACT_")
        ? "HOST_ARTIFACTS_RPC_UNAVAILABLE"
        : code;
    throw err;
  }
  return data.result.value;
}

function isHttpUrl(rawPath) {
  return /^https?:\/\//iu.test(String(rawPath ?? "").trim());
}

function formatByteSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function getArtifactDisplayName(artifact) {
  if (!artifact) return "";
  if (typeof artifact.label === "string" && artifact.label.trim()) {
    return artifact.label.trim();
  }
  const p = String(artifact.path ?? "").trim();
  if (!p) return "";
  if (isHttpUrl(p)) {
    try {
      const u = new URL(p);
      const seg = u.pathname.split("/").filter(Boolean).pop();
      return seg || u.host;
    } catch {
      return p;
    }
  }
  const normalized = p.replace(/[\\/]+$/u, "");
  const parts = normalized.split(/[\\/]/u);
  return parts[parts.length - 1] || p;
}

function getArtifactIconSvg(artifact) {
  const p = String(artifact?.path ?? "").trim();
  if (isHttpUrl(p)) return ARTIFACT_LINK_SVG;
  if (artifact?.kind === "image") return ARTIFACT_IMAGE_SVG;
  if (artifact?.kind === "video" || artifact?.kind === "audio") return ARTIFACT_MEDIA_SVG;
  return ARTIFACT_FILE_SVG;
}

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
      room.members.find((m) => String(m.displayName ?? "").toLowerCase() === norm && m.status !== "removed") ??
      room.members.find((m) => String(m.handle ?? "").toLowerCase() === norm && m.status !== "removed") ??
      room.members.find((m) => String(m.displayName ?? "").toLowerCase() === norm) ??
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
          (String(m.displayName ?? "").toLowerCase() === lower || String(m.handle ?? "").toLowerCase() === lower),
      ) ??
      room.members.find(
        (m) => String(m.displayName ?? "").toLowerCase() === lower || String(m.handle ?? "").toLowerCase() === lower,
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
      if (t.assigneeMemberId) return t.assigneeMemberId === memberFilterId;
      if (!targetMember || !t.assignee) return false;
      const norm = stripAt(t.assignee).toLowerCase();
      return (
        norm === String(targetMember.displayName ?? "").toLowerCase() ||
        norm === String(targetMember.handle ?? "").toLowerCase()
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
  initialTaskId = null,
  allowScopeSwitch = true,
  onBoardChanged = null,
  onNavigateThread = null,
  onNavigateRoom = null,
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
    backgroundDelegation: false,
    autoFailoverOnUnavailable: false,
    roleGroups: [],
    memberAvailability: {},
    handoffNeeds: {},
    showRoleGroupsModal: false,
    roleGroupDraft: null,
    drainDraft: null,
    handoffModal: null,
    showHelpModal: false,
    helpTab: "quickstart",
    filter: "all",
    query: "",
    memberFilterId: null,
    reassigningTaskId: null,
    showCreateOptions: false,
    createDraft: {
      title: "",
      assignee: null, // null means "use default (leader in Leader Mode)"
      roleGroupId: "",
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
    artifactPreview: null,
    pushingHostArtifactKey: null,
    controlsExpanded: false,
    showMoreMenu: false,
    pendingExternalVersion: null,
    confirmDeleteTaskId: null,
    confirmClearDone: null,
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
  let previewSeq = 0;
  let messageSeq = 0;
  let postingNotice = false;
  let removeDocClickListener = null;
  let lastViewKey = null;
  let lastListScrollTop = 0;
  let pendingSelectTaskSelector =
    initialTaskId !== null && initialTaskId !== undefined && String(initialTaskId).trim()
      ? String(initialTaskId).trim()
      : null;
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

  function renderToastContent(toast) {
    if (!toast) return "";
    const msg = typeof toast === "string" ? toast : toast.message;
    const actionLabel = typeof toast === "object" && toast.actionLabel ? toast.actionLabel : null;
    return `<span class="gtb-toast-msg">${escapeHtml(msg ?? "")}</span>${
      actionLabel
        ? `<button type="button" class="gtb-toast-action" data-gtb-toast-action>${escapeHtml(actionLabel)}</button>`
        : ""
    }`;
  }

  function bindToastAction() {
    const actionBtn = root.querySelector("[data-gtb-toast-action]");
    if (!actionBtn || !state.toast || typeof state.toast !== "object" || typeof state.toast.onAction !== "function") {
      return;
    }
    const handler = state.toast.onAction;
    actionBtn.addEventListener("click", () => {
      state.toast = null;
      if (toastTimer) {
        clearTimeout(toastTimer);
        toastTimer = null;
      }
      renderToastOnly();
      void handler();
    });
  }

  function showToast(message, options = null) {
    const hasAction = Boolean(options && options.actionLabel && typeof options.onAction === "function");
    state.toast = hasAction
      ? {
          message,
          actionLabel: options.actionLabel,
          onAction: options.onAction,
        }
      : { message, actionLabel: null, onAction: null };
    renderToastOnly();
    if (toastTimer) clearTimeout(toastTimer);
    const duration = typeof options?.durationMs === "number" ? options.durationMs : hasAction ? 4600 : 2600;
    toastTimer = setTimeout(() => {
      state.toast = null;
      renderToastOnly();
    }, duration);
  }

  function renderToastOnly() {
    const el = root.querySelector("[data-gtb-toast]");
    if (!el) return;
    if (state.toast) {
      const hasAction = typeof state.toast === "object" && Boolean(state.toast.actionLabel);
      el.classList.toggle("has-action", hasAction);
      el.innerHTML = renderToastContent(state.toast);
      el.hidden = false;
      bindToastAction();
    } else {
      el.classList.remove("has-action");
      el.innerHTML = "";
      el.hidden = true;
    }
  }

  async function restoreTaskStatus(taskId, shortId, prevStatus, expectedRevision) {
    if (!taskId || !prevStatus || !state.scopeId) return;
    try {
      const res = await invoke("task.update", {
        scopeId: state.scopeId,
        taskId,
        patch: { status: prevStatus, actor: "human", expectedRevision },
      });
      if (!applyMutationResponse(res)) return;
      render();
      showToast(t("toast.statusRestored", { shortId, status: t(`status.${prevStatus}`) }));
    } catch (error) {
      state.error = actionError(error, t);
      render();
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
        state.confirmClearDone = null;
        render();
      }
    }, 3200);
  }

  function isUserEditing() {
    if (
      state.artifactPreview !== null ||
      state.showMoreMenu ||
      state.showRoleGroupsModal ||
      state.handoffModal !== null ||
      state.showHelpModal
    ) {
      return true;
    }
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
      .map(
        (m) =>
          `${m.memberId}:${m.displayName}:${m.threadId ?? ""}:${m.status}:${m.runtimeState ?? ""}:${m.activeSubagentCount ?? 0}:${m.hasPendingWake ? 1 : 0}:${m.lastTurnFailed ? 1 : 0}:${m.isLeader ? 1 : 0}`,
      )
      .join(",");
    return `${room.roomId}|${room.title ?? ""}|${room.rosterVersion}|${room.formerSeatHistoryVersion ?? 0}|${room.memoryVersion}|${room.relayPaused ? 1 : 0}|${room.leaderMemberId ?? ""}|${memberSig}`;
  }

  function findTaskBySelector(tasks, rawSelector) {
    if (!Array.isArray(tasks) || rawSelector === null || rawSelector === undefined) return null;
    const selector = String(rawSelector).trim();
    if (!selector) return null;
    const exact = tasks.find((item) => item.id === selector);
    if (exact) return exact;
    const shortMatch = /^#?(\d+)$/u.exec(selector);
    if (shortMatch) {
      const shortId = Number.parseInt(shortMatch[1], 10);
      return tasks.find((item) => item.shortId === shortId) ?? null;
    }
    return null;
  }

  function applyPendingTaskSelection() {
    if (!pendingSelectTaskSelector) return;
    const target = findTaskBySelector(state.board.tasks, pendingSelectTaskSelector);
    pendingSelectTaskSelector = null;
    if (!target) return;
    if (state.detailDirty && state.selectedTaskId && state.selectedTaskId !== target.id) {
      return;
    }
    state.selectedTaskId = target.id;
    state.detailDirty = false;
    state.artifactPreview = null;
    state.showMoreMenu = false;
    initDetailDraft(target);
  }

  async function loadBoard({ silent = false, discardDraft = false } = {}) {
    if (disposed) return;
    if (silent && activeLoadSeq !== 0) return;
    const reqSeq = ++loadSeq;
    activeLoadSeq = reqSeq;
    const requestedScopeId = state.scopeId;
    const requestedSessionId = state.sessionId;
    const requestedManualOverride = state.manualScopeOverride;
    if (!silent) {
      if (state.board.scopeId !== requestedScopeId) {
        state.query = "";
        state.filter = "all";
        state.confirmDeleteTaskId = null;
        state.confirmClearDone = null;
        state.toast = null;
        state.room = null;
        state.board = { scopeId: requestedScopeId, boardVersion: 0, tasks: [] };
        state.counts = { total: 0, open: 0, todo: 0, inProgress: 0, blocked: 0, done: 0, cancelled: 0, needsHuman: 0 };
        state.sourceMessages = {};
        state.recentMessages = [];
        messageSeq += 1;
        state.recentMessagesLoading = false;
        state.pickedSourceMessageSeq = null;
        state.pickedAttachments = [];
        state.showRecentMessages = false;
        state.brief = "";
        lastListScrollTop = 0;
      }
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
      const incomingBackground = payload?.backgroundDelegation === true;
      const incomingAutoFailover = payload?.autoFailoverOnUnavailable === true;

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
        incomingBackground === state.backgroundDelegation &&
        incomingAutoFailover === state.autoFailoverOnUnavailable &&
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

      if (sameScope && !discardDraft && state.detailDirty && state.detailDraft &&
          !payload.board?.tasks.some((item) => item.id === state.detailDraft.taskId)) {
        state.loading = false;
        state.detailDraft.conflict = true;
        render();
        return;
      }

      if (payload.scopeId !== state.board.scopeId) {
        state.query = "";
        state.memberFilterId = null;
        state.filter = "all";
        state.confirmDeleteTaskId = null;
        state.toast = null;
        lastListScrollTop = 0;
      }
      if (incomingVersion !== state.board.boardVersion) state.confirmDeleteTaskId = null;
      if (sameScope && !state.selectedTaskId) {
        captureCreateDraftFromDom();
      }
      state.mode = payload.mode ?? "session";
      state.scopeId = payload.scopeId ?? state.scopeId;
      state.boundSessionScopeId = payload.boundSessionScopeId ?? null;
      state.room = payload.room ?? null;
      state.rooms = Array.isArray(payload.rooms) ? payload.rooms : [];
      state.board = payload.board ?? { scopeId: state.scopeId, boardVersion: 0, tasks: [] };
      state.roleGroups = Array.isArray(payload.roleGroups) ? payload.roleGroups : [];
      state.memberAvailability =
        payload.memberAvailability && typeof payload.memberAvailability === "object"
          ? payload.memberAvailability
          : {};
      state.handoffNeeds =
        payload.handoffNeeds && typeof payload.handoffNeeds === "object"
          ? payload.handoffNeeds
          : {};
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
      state.backgroundDelegation = incomingBackground;
      state.autoFailoverOnUnavailable = incomingAutoFailover;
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
      if (discardDraft) state.detailDirty = false;
      applyPendingTaskSelection();
      if (state.selectedTaskId) {
        const currentTask =
          state.board.tasks.find((item) => item.id === state.selectedTaskId) ?? null;
        if (!currentTask) {
          state.selectedTaskId = null;
          state.detailDraft = null;
          state.detailDirty = false;
        } else if (!state.detailDirty) {
          initDetailDraft(currentTask);
        } else if (state.detailDraft && state.detailDraft.revision !== currentTask.revision) {
          state.detailDraft.conflict = true;
        }
      }
      if (state.artifactPreview) {
        const pvTask =
          state.board.tasks.find((item) => item.id === state.artifactPreview.taskId) ?? null;
        if (!pvTask || !Array.isArray(pvTask.artifacts) || pvTask.artifacts.length === 0) {
          state.artifactPreview = null;
        }
      }
      notifyHostTitle();
      render();
      restartPolling();
    } catch (error) {
      if (disposed || reqSeq !== loadSeq) return;
      state.loading = false;
      if (!silent) {
        state.error = actionError(error, t, "error.load");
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
        (!selectedMemberId && normSelected &&
          (normSelected === String(m.displayName ?? "").toLowerCase() ||
            normSelected === String(m.handle ?? "").toLowerCase()));
      if (isSelected) matched = true;
      const wl = workloadMap.get(m.memberId);
      const tags = [];
      if (m.isLeader) tags.push(t("hud.leaderBadge"));
      if (state.memberAvailability?.[m.memberId]?.manualUnavailable) {
        tags.push(t("member.unavailableBadge"));
      }
      if (m.status === "muted") tags.push(t("card.assigneeMuted"));
      if (m.runtimeState === "running") tags.push(t("hud.memberWorking"));
      else if (m.runtimeState === "waiting") tags.push(t("hud.memberWaiting"));
      else if (m.status !== "muted") tags.push(t("hud.memberIdle"));
      if ((m.replyFailureCount ?? 0) > 0) {
        tags.push(t("hud.memberReplyFailure", { count: m.replyFailureCount }));
      }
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

  function renderRoleGroupOptions(selectedGroupId = "") {
    const groups = Array.isArray(state.roleGroups) ? state.roleGroups : [];
    const opts = [`<option value="">${escapeHtml(t("roleGroup.selectNone"))}</option>`];
    for (const g of groups) {
      const tag = g.implicit ? ` [${t("roleGroup.implicitBadge")}]` : "";
      const avail = ` (${t("roleGroup.availableCount", {
        available: g.availableMemberIds?.length ?? 0,
        total: g.activeMemberIds?.length ?? g.memberIds?.length ?? 0,
      })})`;
      opts.push(
        `<option value="${escapeHtml(g.id)}"${selectedGroupId === g.id ? " selected" : ""}>${escapeHtml(
          `${g.name}${tag}${avail}`,
        )}</option>`,
      );
    }
    return opts.join("");
  }

  function getRoleGroupLabel(groupId) {
    if (!groupId) return "";
    const found = (state.roleGroups ?? []).find((g) => g.id === groupId);
    return found ? found.name : groupId;
  }

  function formatHandoffReasonText(reason) {
    if (!reason) return t("handoff.reason.manual");
    const key = `handoff.reason.${reason}`;
    const translated = t(key);
    return translated === key ? String(reason) : translated;
  }

  /** Rank available replacement candidates in the UI to mirror backend `findFallbackCandidates`. */
  function buildHandoffCandidates(task) {
    const members = activeMembers();
    const currentMember = resolveMemberForTask(state.room, task);
    const groups = Array.isArray(state.roleGroups) ? state.roleGroups : [];
    const memberById = new Map(members.map((m) => [m.memberId, m]));
    const collected = new Map();

    const isAvailable = (m) => {
      if (!m || m.status === "removed" || m.status === "muted" || m.isRemote) return false;
      const av = state.memberAvailability?.[m.memberId];
      if (av && av.available === false) return false;
      if ((m.replyFailureCount ?? 0) >= 2) return false;
      return true;
    };

    const addFromGroup = (group, source, tier) => {
      if (!group) return;
      (group.memberIds ?? []).forEach((mid, idx) => {
        if (currentMember && mid === currentMember.memberId) return;
        if (collected.has(mid)) return;
        const m = memberById.get(mid);
        if (!isAvailable(m)) return;
        collected.set(mid, {
          member: m,
          source,
          tier,
          groupId: group.id,
          groupName: group.name,
          order: idx,
          isIdle: (m.runtimeState ?? "idle") === "idle" && !m.hasPendingWake,
        });
      });
    };

    if (task.roleGroupId) {
      const bound = groups.find((g) => g.id === task.roleGroupId);
      if (bound) addFromGroup(bound, bound.implicit ? "implicit_role" : "role_group", 0);
    }
    if (currentMember) {
      for (const g of groups) {
        if (!g.implicit && (g.memberIds ?? []).includes(currentMember.memberId)) {
          addFromGroup(g, "role_group", 1);
        }
      }
      if (currentMember.roleSlug) {
        const implicit = groups.find((g) => g.implicit && g.roleSlug === currentMember.roleSlug);
        if (implicit) addFromGroup(implicit, "implicit_role", 2);
      }
    }
    for (const m of members) {
      if (currentMember && m.memberId === currentMember.memberId) continue;
      if (collected.has(m.memberId) || !isAvailable(m)) continue;
      collected.set(m.memberId, {
        member: m,
        source: "room_peer",
        tier: 3,
        groupId: null,
        groupName: null,
        order: 999,
        isIdle: (m.runtimeState ?? "idle") === "idle" && !m.hasPendingWake,
      });
    }

    return [...collected.values()].sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier;
      const aDegraded = (a.member.replyFailureCount ?? 0) > 0 ? 1 : 0;
      const bDegraded = (b.member.replyFailureCount ?? 0) > 0 ? 1 : 0;
      if (aDegraded !== bDegraded) return aDegraded - bDegraded;
      if (a.isIdle !== b.isIdle) return Number(b.isIdle) - Number(a.isIdle);
      if (a.source === "role_group" && b.source === "role_group" && a.order !== b.order) {
        return a.order - b.order;
      }
      if (a.member.isLeader !== b.member.isLeader) return Number(a.member.isLeader) - Number(b.member.isLeader);
      return a.member.displayName.localeCompare(b.member.displayName);
    });
  }

  function renderCollabModeBar() {
    const isOn = state.autoDispatchOnIdle === true;
    const bgOn = state.backgroundDelegation === true;
    const isManual = !isOn && !bgOn;
    const failoverOn = state.autoFailoverOnUnavailable === true;
    const offlineHint =
      isOn && state.mode === "group" && !state.bridge.available
        ? `<span class="gtb-collab-hint">${escapeHtml(t("hud.autoCollabBridgeOffline"))}</span>`
        : "";
    const localCliPostHint =
      state.mode === "group" && state.bridge.available && !state.bridge.hasNamedClientToken
        ? state.bridge.groupPostBlockedByLocalCli
          ? `<span class="gtb-collab-hint is-warn">${escapeHtml(t("hud.localCliPostBlockedHint"))}</span>`
          : isOn || bgOn
            ? `<span class="gtb-collab-hint">${escapeHtml(t("hud.localCliPostNoticeHint"))}</span>`
            : ""
        : "";
    const failoverToggleHtml =
      isOn || bgOn
        ? `<button
            type="button"
            class="gtb-collab-toggle is-sub${failoverOn ? " is-on" : ""}"
            data-gtb-toggle-auto-failover
            role="switch"
            aria-checked="${failoverOn ? "true" : "false"}"
            title="${escapeHtml(t("failover.toggleTitle"))}"
          >
            <span class="gtb-collab-toggle-left">
              <span class="gtb-collab-dot"></span>
              <span class="gtb-collab-name">${escapeHtml(t("failover.label"))}</span>
            </span>
            <span class="gtb-collab-toggle-right">
              <span class="gtb-collab-action">${escapeHtml(t(failoverOn ? "hud.autoCollabActionDisable" : "hud.autoCollabActionEnable"))}</span>
              <span class="gtb-switch-track" aria-hidden="true"><span class="gtb-switch-thumb"></span></span>
            </span>
          </button>`
        : "";
    return `
      <div class="gtb-collab-bar${isOn || bgOn ? " is-on" : ""}">
        <div class="gtb-mode-seg" role="group" aria-label="${escapeHtml(t("collab.modeLabel"))}">
          <button
            type="button"
            class="gtb-mode-seg-btn${isManual ? " is-active is-manual" : ""}"
            data-gtb-set-collab-manual
            aria-pressed="${isManual ? "true" : "false"}"
            title="${escapeHtml(t("collab.modeManualTitle"))}"
          >
            <span class="gtb-mode-dot"></span>
            <span>${escapeHtml(t("collab.modeManual"))}</span>
          </button>
          <button
            type="button"
            class="gtb-mode-seg-btn${isOn ? " is-active is-auto" : ""}"
            data-gtb-toggle-auto-dispatch
            aria-pressed="${isOn ? "true" : "false"}"
            title="${escapeHtml(t("collab.modeAutoDispatchTitle"))}"
          >
            <span class="gtb-mode-dot"></span>
            <span>${escapeHtml(t("collab.modeAutoDispatch"))}</span>
          </button>
          <button
            type="button"
            class="gtb-mode-seg-btn${bgOn ? " is-active is-bg" : ""}"
            data-gtb-toggle-background
            aria-pressed="${bgOn ? "true" : "false"}"
            title="${escapeHtml(t("collab.modeBackgroundTitle"))}"
          >
            <span class="gtb-mode-dot"></span>
            <span>${escapeHtml(t("collab.modeBackground"))}</span>
          </button>
        </div>
        ${failoverToggleHtml}
        ${offlineHint}
        ${bgOn ? `<span class="gtb-collab-hint">${escapeHtml(t("bg.accessHint"))}</span>` : ""}
        ${localCliPostHint}
      </div>
    `;
  }

  function isBackgroundActive(task) {
    return ["queued", "starting", "running", "waiting"].includes(task.background?.state);
  }

  function renderBackgroundBanner(task) {
    const run = task.background;
    if (!run || run.state === "cancelled") return "";
    const active = isBackgroundActive(task);
    // A finished run only matters while its result still needs a look.
    if (!active && (task.status === "done" || task.status === "cancelled")) return "";
    const label =
      run.state === "queued" && run.queueReason
        ? t(`bg.reason.${run.queueReason}`)
        : run.state === "completed"
          ? t(run.outcome === "blocked" ? "bg.state.blocked" : "bg.state.unstated")
          : t(`bg.state.${run.state}`);
    const dot = run.state === "waiting" || !active ? "is-warn" : run.state === "queued" ? "is-queued" : "is-accent";
    return `<div class="gtb-dispatch-banner ${run.state === "queued" ? "is-queued" : "is-dispatched"}">
        <span class="gtb-status-dot ${dot}"></span>
        <span>${escapeHtml(label)}${run.readOnly ? ` · ${escapeHtml(t("bg.readOnly"))}` : ""}</span>
        ${
          run.threadId && onNavigateThread
            ? `<button type="button" class="gtb-inline-link" data-gtb-open-thread="${escapeHtml(run.threadId)}">${escapeHtml(t(run.state === "waiting" ? "bg.answer" : "bg.open"))}</button>`
            : ""
        }
      </div>`;
  }

  /** Replaces the `@` actions while a run owns the task, so it cannot be handed out twice. */
  function renderBackgroundActions(task, assignedMember) {
    if (isBackgroundActive(task)) {
      return `<button type="button" class="gtb-btn-ghost" data-gtb-background-stop="${escapeHtml(task.id)}">${escapeHtml(t("bg.stop"))}</button>`;
    }
    if (
      !state.backgroundDelegation ||
      !state.bridge.available ||
      state.mode !== "group" ||
      assignedMember?.status !== "active" ||
      assignedMember.isRemote
    ) {
      return "";
    }
    return `<button type="button" class="gtb-btn-ghost gtb-accent-text" data-gtb-background-start="${escapeHtml(task.id)}" title="${escapeHtml(t("bg.startTitle"))}">${escapeHtml(t("bg.start"))}</button>
      <button type="button" class="gtb-btn-ghost gtb-accent-text" data-gtb-background-start="${escapeHtml(task.id)}" data-gtb-read-only title="${escapeHtml(t("bg.startReadOnlyTitle"))}">${escapeHtml(t("bg.startReadOnly"))}</button>`;
  }

  function renderGroupHud() {
    if (state.mode !== "group" || !state.room) return "";
    const room = state.room;
    const members = activeMembers();
    const leaderPill = room.leaderMemberId
      ? `<span class="gtb-hud-pill is-leader${room.leaderMuted ? " is-muted" : ""}"><span class="gtb-status-dot is-leader"></span>${escapeHtml(
          room.leaderMuted
            ? t("hud.leaderMuted", { name: room.leaderDisplayName ?? "Leader" })
            : t("hud.leaderMode", { name: room.leaderDisplayName ?? "Leader" }),
        )}</span>`
      : `<span class="gtb-hud-pill"><span class="gtb-status-dot is-neutral"></span>${escapeHtml(t("hud.peerMode"))}</span>`;

    const lightweightPill = room.lightweightActive
      ? `<span class="gtb-hud-pill is-accent" title="${escapeHtml(t("hud.lightweightTitle"))}"><span class="gtb-status-dot is-accent"></span>${escapeHtml(t("hud.lightweightBadge"))}</span>`
      : "";

    const relayPill = room.relayPaused
      ? `<span class="gtb-hud-pill is-danger"><span class="gtb-status-dot is-danger"></span>${escapeHtml(t("hud.relayPaused"))}</span>`
      : "";

    const queuedPill =
      state.autoDispatchOnIdle && (state.counts.queued ?? 0) > 0
        ? `<button type="button" class="gtb-hud-pill is-queued" data-gtb-filter="queued"><span class="gtb-status-dot is-queued"></span>${escapeHtml(t("hud.queuedBadge", { count: state.counts.queued }))}</button>`
        : "";

    const mem = state.memoryInfo;
    const memBtn = state.bridge.available
      ? `<button type="button" class="gtb-hud-action${mem?.hasBoardProtocol ? " is-synced" : " is-accent"}" data-gtb-sync-memory title="${escapeHtml(
          mem?.hasBoardProtocol ? t("header.syncMemoryUpdate") : t("header.syncMemory"),
        )}"><span class="gtb-status-dot ${mem?.hasBoardProtocol ? "is-done" : "is-accent"}"></span>${escapeHtml(
          mem?.hasBoardProtocol
            ? t("header.memorySynced", { version: mem.version })
            : t("header.syncMemory"),
        )}</button>`
      : mem?.hasBoardProtocol
        ? `<span class="gtb-hud-pill is-ok"><span class="gtb-status-dot is-done"></span>${escapeHtml(t("header.memorySynced", { version: mem.version }))}</span>`
        : "";

    const openRoomBtn =
      onNavigateRoom && room.roomId
        ? `<button type="button" class="gtb-hud-action" data-gtb-open-room="${escapeHtml(room.roomId)}">${escapeHtml(t("hud.openRoomInHost"))}</button>`
        : "";

    const postNoticeBtn = state.bridge.available
      ? `<button type="button" class="gtb-hud-action" data-gtb-post-notice title="${escapeHtml(t("header.postNotice"))}">${escapeHtml(t("header.postNoticeShort"))}</button>`
      : "";

    const roleGroupCount = Array.isArray(state.roleGroups) ? state.roleGroups.length : 0;
    const unavailableCount = Object.values(state.memberAvailability ?? {}).filter((v) => v?.manualUnavailable).length;
    const roleGroupBtn = `<button type="button" class="gtb-hud-action${unavailableCount > 0 ? " is-warn" : ""}" data-gtb-open-role-groups title="${escapeHtml(t("roleGroup.manageTitle"))}">${escapeHtml(t("roleGroup.manageBtn"))}${roleGroupCount > 0 ? ` (${roleGroupCount})` : ""}</button>`;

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
                const subCount = Number(m.activeSubagentCount) || 0;
                const subNames = Array.isArray(m.activeSubagents)
                  ? m.activeSubagents
                      .map((s) => {
                        const label = s.nickname || s.title || s.threadId;
                        return s.role ? `${label} (${s.role})` : label;
                      })
                      .filter(Boolean)
                  : [];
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
                const subDesc =
                  subCount > 0
                    ? `${t("hud.subagentsBadge", { count: subCount })}${subNames.length > 0 ? `: ${subNames.join(", ")}` : ""}`
                    : "";
                const replyFailCount = Number(m.replyFailureCount) || 0;
                const replyFailDesc =
                  replyFailCount > 0 ? t("hud.memberReplyFailure", { count: replyFailCount }) : "";
                const availInfo = state.memberAvailability?.[m.memberId] ?? null;
                const isManualUnavailable = availInfo?.manualUnavailable === true;
                const unavailableDesc = isManualUnavailable
                  ? `${t("member.unavailableBadge")}${availInfo.manualReason ? `: ${availInfo.manualReason}` : ""}`
                  : "";
                const extraDesc = [
                  statusDesc,
                  unavailableDesc,
                  subDesc,
                  replyFailDesc,
                  m.hasPendingWake ? t("hud.memberWakeQueued") : "",
                  m.lastTurnFailed ? t("hud.memberLastTurnFailed") : "",
                  state.autoDispatchOnIdle && wl.queued > 0 ? t("hud.queuedBadge", { count: wl.queued }) : "",
                  m.note || m.roleName || "",
                ]
                  .filter(Boolean)
                  .join(" · ");
                const navBtn = onNavigateThread
                  ? `<span class="gtb-member-jump" data-gtb-open-thread="${escapeHtml(m.threadId)}" title="${escapeHtml(t("hud.openThread", { name: m.displayName }))}">↗</span>`
                  : "";
                return `<button type="button" class="gtb-member-chip${state.memberFilterId === m.memberId ? " is-active" : ""}${m.status === "muted" ? " is-muted" : ""}${isManualUnavailable ? " is-unavailable" : ""}${replyFailCount > 0 ? " has-reply-failure" : ""}${rtClass}" data-gtb-member-filter="${escapeHtml(m.memberId)}" aria-pressed="${state.memberFilterId === m.memberId ? "true" : "false"}" title="${escapeHtml(extraDesc)}">
                  <span class="gtb-member-dot" style="background:${escapeHtml(color)}"></span>
                  ${m.isLeader ? '<span class="gtb-leader-star">★</span>' : ""}
                  <span class="gtb-member-name">${escapeHtml(m.displayName)}</span>
                  ${m.runtimeState === "running" ? '<span class="gtb-rt-dot is-running"></span>' : ""}
                  ${m.runtimeState === "waiting" ? '<span class="gtb-rt-dot is-waiting"></span>' : ""}
                  ${isManualUnavailable ? `<span class="gtb-unavail-badge" title="${escapeHtml(unavailableDesc)}">${escapeHtml(t("member.unavailableBadge"))}</span>` : ""}
                  ${replyFailCount > 0 ? `<span class="gtb-reply-fail-badge" title="${escapeHtml(replyFailDesc)}">!${replyFailCount}</span>` : ""}
                  ${subCount > 0 ? `<span class="gtb-subagent-badge" title="${escapeHtml(subDesc)}">+${subCount}</span>` : ""}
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
          <div class="gtb-hud-status">
            ${leaderPill}
            ${lightweightPill}
            ${relayPill}
            ${queuedPill}
          </div>
          <div class="gtb-hud-tools">
            ${roleGroupBtn}
            ${memBtn}
            ${postNoticeBtn}
            ${openRoomBtn}
          </div>
        </div>
        ${rosterHtml}
      </div>
    `;
  }

  function renderRoleGroupsModal() {
    if (!state.showRoleGroupsModal || state.mode !== "group" || !state.room) return "";
    const members = activeMembers();
    const memberById = new Map(members.map((m) => [m.memberId, m]));
    const workloadMap = computeMemberWorkloadMap();
    const customGroups = (state.roleGroups ?? []).filter((g) => !g.implicit);
    const implicitGroups = (state.roleGroups ?? []).filter((g) => g.implicit);
    const draft = state.roleGroupDraft;

    const renderMemberChain = (group) => {
      const items = (group.memberIds ?? [])
        .map((mid, idx) => {
          const m = memberById.get(mid);
          if (!m) return "";
          const avail = state.memberAvailability?.[mid];
          const unavail = avail && avail.available === false;
          return `<span class="gtb-rg-member-pill${unavail ? " is-unavail" : ""}">${idx + 1}. ${escapeHtml(m.displayName)}${unavail ? ` (${escapeHtml(t("member.unavailableBadge"))})` : ""}</span>`;
        })
        .filter(Boolean);
      return items.length > 0 ? items.join('<span class="gtb-rg-arrow">→</span>') : `<span class="gtb-muted">-</span>`;
    };

    const draftFormHtml = draft
      ? (() => {
          const chosenIds = Array.isArray(draft.memberIds) ? draft.memberIds : [];
          const remaining = members.filter((m) => !chosenIds.includes(m.memberId));
          const chosenRows = chosenIds
            .map((mid, idx) => {
              const m = memberById.get(mid);
              const name = m ? m.displayName : mid;
              return `<div class="gtb-rg-draft-member">
                <span class="gtb-rg-order">${idx + 1}</span>
                <span class="gtb-rg-draft-name">${escapeHtml(name)}</span>
                <div class="gtb-rg-draft-btns">
                  <button type="button" class="gtb-btn-ghost" data-gtb-rg-move="${idx}:-1"${idx === 0 ? " disabled" : ""}>↑</button>
                  <button type="button" class="gtb-btn-ghost" data-gtb-rg-move="${idx}:1"${idx === chosenIds.length - 1 ? " disabled" : ""}>↓</button>
                  <button type="button" class="gtb-btn-ghost gtb-danger-text" data-gtb-rg-remove-member="${idx}">${escapeHtml(t("roleGroup.removeMember"))}</button>
                </div>
              </div>`;
            })
            .join("");
          return `<form class="gtb-rg-form" data-gtb-rg-form>
            <label class="gtb-field">
              <span>${escapeHtml(t("roleGroup.nameLabel"))}</span>
              <input type="text" class="gtb-input" data-gtb-rg-name value="${escapeHtml(draft.name ?? "")}" placeholder="${escapeHtml(t("roleGroup.namePlaceholder"))}" maxlength="60" required />
            </label>
            <div class="gtb-field">
              <span>${escapeHtml(t("roleGroup.membersLabel"))}</span>
              <div class="gtb-rg-draft-list">${chosenRows || `<span class="gtb-muted">-</span>`}</div>
              ${
                remaining.length > 0
                  ? `<div class="gtb-rg-add-row">
                      <select class="gtb-select" data-gtb-rg-add-select>
                        <option value="">${escapeHtml(t("roleGroup.addMember"))}…</option>
                        ${remaining.map((m) => `<option value="${escapeHtml(m.memberId)}">${escapeHtml(m.displayName)}</option>`).join("")}
                      </select>
                      <button type="button" class="gtb-btn-secondary" data-gtb-rg-add-btn>${escapeHtml(t("roleGroup.addMember"))}</button>
                    </div>`
                  : ""
              }
            </div>
            <div class="gtb-rg-form-actions">
              <button type="submit" class="gtb-btn-primary">${escapeHtml(t("roleGroup.save"))}</button>
              <button type="button" class="gtb-btn-ghost" data-gtb-rg-cancel>${escapeHtml(t("roleGroup.cancel"))}</button>
            </div>
          </form>`;
        })()
      : "";

    const drainDraft = state.drainDraft;
    const memberAvailRows = members
      .map((m) => {
        const av = state.memberAvailability?.[m.memberId] ?? { available: true };
        const wl = workloadMap.get(m.memberId) ?? { open: 0 };
        const isManualUnavail = av.manualUnavailable === true;
        const isDrainingThis = drainDraft?.memberId === m.memberId;
        const statusTags = [];
        if (m.isLeader) statusTags.push(t("hud.leaderBadge"));
        if (isManualUnavail) {
          statusTags.push(`${t("member.unavailableBadge")}${av.manualReason ? `: ${av.manualReason}` : ""}`);
        } else if (m.status === "muted") {
          statusTags.push(t("hud.memberMuted"));
        } else if ((m.replyFailureCount ?? 0) > 0) {
          statusTags.push(t("hud.memberReplyFailure", { count: m.replyFailureCount }));
        }
        return `<div class="gtb-avail-row${!av.available ? " is-unavail" : ""}">
          <div class="gtb-avail-info">
            <strong>${escapeHtml(m.displayName)}</strong>
            ${statusTags.length > 0 ? `<span class="gtb-avail-tags">${escapeHtml(statusTags.join(" · "))}</span>` : ""}
          </div>
          <div class="gtb-avail-actions">
            ${
              isManualUnavail
                ? `<button type="button" class="gtb-btn-secondary gtb-btn-sm" data-gtb-member-restore="${escapeHtml(m.memberId)}">${escapeHtml(t("member.restoreAvailable"))}</button>`
                : `<button type="button" class="gtb-btn-ghost" data-gtb-member-pause="${escapeHtml(m.memberId)}">${escapeHtml(t("member.markUnavailable"))}</button>
                   ${
                     wl.open > 0
                       ? `<button type="button" class="gtb-btn-ghost gtb-danger-text" data-gtb-member-drain-open="${escapeHtml(m.memberId)}">${escapeHtml(t("member.drainBtn", { count: wl.open }))}</button>`
                       : ""
                   }`
            }
          </div>
          ${
            isDrainingThis
              ? `<form class="gtb-drain-inline" data-gtb-drain-form="${escapeHtml(m.memberId)}">
                  <input type="text" class="gtb-input" data-gtb-drain-reason value="${escapeHtml(drainDraft.reason ?? "")}" placeholder="${escapeHtml(t("member.drainPromptReason"))}" maxlength="160" />
                  <div class="gtb-drain-inline-btns">
                    <button type="submit" class="gtb-btn-primary gtb-btn-sm" data-gtb-drain-action="wake">${escapeHtml(t("handoff.submitWake"))}</button>
                    <button type="button" class="gtb-btn-secondary gtb-btn-sm" data-gtb-drain-queue="${escapeHtml(m.memberId)}">${escapeHtml(t("handoff.submitQueue"))}</button>
                    <button type="button" class="gtb-btn-ghost gtb-btn-sm" data-gtb-drain-cancel>${escapeHtml(t("roleGroup.cancel"))}</button>
                  </div>
                </form>`
              : ""
          }
        </div>`;
      })
      .join("");

    return `
      <div class="gtb-modal-backdrop" data-gtb-rg-backdrop>
        <div class="gtb-modal-card" role="dialog" aria-modal="true" aria-label="${escapeHtml(t("roleGroup.panelTitle"))}">
          <div class="gtb-modal-head">
            <h3>${escapeHtml(t("roleGroup.panelTitle"))}</h3>
            <button type="button" class="gtb-icon-btn" data-gtb-close-rg aria-label="${escapeHtml(t("roleGroup.close"))}">${CLOSE_ICON_SVG}</button>
          </div>
          <div class="gtb-modal-body">
            <section class="gtb-modal-section">
              <div class="gtb-modal-section-head">
                <span>${escapeHtml(t("roleGroup.customSection"))}</span>
                ${!draft ? `<button type="button" class="gtb-btn-secondary gtb-btn-sm" data-gtb-rg-new>${escapeHtml(t("roleGroup.newBtn"))}</button>` : ""}
              </div>
              ${draftFormHtml}
              ${
                customGroups.length === 0
                  ? `<div class="gtb-muted">${escapeHtml(t("roleGroup.emptyCustom"))}</div>`
                  : `<div class="gtb-rg-list">${customGroups
                      .map(
                        (g) => `<div class="gtb-rg-item">
                          <div class="gtb-rg-item-head">
                            <strong>${escapeHtml(g.name)}</strong>
                            <span class="gtb-muted">${escapeHtml(
                              t("roleGroup.availableCount", {
                                available: g.availableMemberIds?.length ?? 0,
                                total: g.activeMemberIds?.length ?? g.memberIds?.length ?? 0,
                              }),
                            )}</span>
                            <div class="gtb-rg-item-actions">
                              <button type="button" class="gtb-btn-ghost" data-gtb-rg-edit="${escapeHtml(g.id)}">${escapeHtml(t("roleGroup.edit"))}</button>
                              <button type="button" class="gtb-btn-ghost gtb-danger-text" data-gtb-rg-delete="${escapeHtml(g.id)}">${escapeHtml(t("roleGroup.delete"))}</button>
                            </div>
                          </div>
                          <div class="gtb-rg-chain">${renderMemberChain(g)}</div>
                        </div>`,
                      )
                      .join("")}</div>`
              }
            </section>

            ${
              implicitGroups.length > 0
                ? `<section class="gtb-modal-section">
                    <div class="gtb-modal-section-head"><span>${escapeHtml(t("roleGroup.implicitSection"))}</span></div>
                    <div class="gtb-rg-list">${implicitGroups
                      .map(
                        (g) => `<div class="gtb-rg-item is-implicit">
                          <div class="gtb-rg-item-head">
                            <strong>${escapeHtml(g.name)}</strong>
                            <span class="gtb-rg-auto-badge">${escapeHtml(t("roleGroup.implicitBadge"))}</span>
                            <span class="gtb-muted">${escapeHtml(
                              t("roleGroup.availableCount", {
                                available: g.availableMemberIds?.length ?? 0,
                                total: g.activeMemberIds?.length ?? g.memberIds?.length ?? 0,
                              }),
                            )}</span>
                          </div>
                          <div class="gtb-rg-chain">${renderMemberChain(g)}</div>
                        </div>`,
                      )
                      .join("")}</div>
                  </section>`
                : ""
            }

            <section class="gtb-modal-section">
              <div class="gtb-modal-section-head"><span>${escapeHtml(t("member.availSection"))}</span></div>
              <div class="gtb-avail-list">${memberAvailRows}</div>
            </section>
          </div>
        </div>
      </div>
    `;
  }

  function renderHandoffModal() {
    const modal = state.handoffModal;
    if (!modal || state.mode !== "group" || !state.room) return "";
    const task = state.board.tasks.find((item) => item.id === modal.taskId) ?? null;
    if (!task) return "";
    const currentMember = resolveMemberForTask(state.room, task);
    const currentOwnerLabel = currentMember?.displayName || stripAt(task.assignee) || t("new.unassigned");
    const need = state.handoffNeeds?.[task.id] ?? null;
    const candidates = buildHandoffCandidates(task);
    const selectedId =
      modal.toMemberId && candidates.some((c) => c.member.memberId === modal.toMemberId)
        ? modal.toMemberId
        : candidates[0]?.member.memberId ?? "";
    const selectedCand = candidates.find((c) => c.member.memberId === selectedId) ?? null;
    const fromCwd = currentMember?.cwd ?? state.room.defaultCwd ?? null;
    const toCwd = selectedCand?.member?.cwd ?? state.room.defaultCwd ?? null;
    const workspaceDiffers = Boolean(fromCwd && toCwd && fromCwd !== toCwd);

    const candidateOptions = candidates
      .map((c) => {
        const srcTag =
          c.source === "role_group"
            ? t("handoff.sourceGroup", { group: c.groupName })
            : c.source === "implicit_role"
              ? t("handoff.sourceImplicit", { group: c.groupName })
              : t("handoff.sourcePeer");
        const stateTag = c.isIdle ? t("hud.memberIdle") : t("hud.memberWorking");
        return `<option value="${escapeHtml(c.member.memberId)}"${c.member.memberId === selectedId ? " selected" : ""}>${escapeHtml(
          `${c.member.displayName} [${srcTag} · ${stateTag}]`,
        )}</option>`;
      })
      .join("");

    return `
      <div class="gtb-modal-backdrop" data-gtb-handoff-backdrop>
        <div class="gtb-modal-card" role="dialog" aria-modal="true" aria-label="${escapeHtml(t("handoff.modalTitle", { shortId: task.shortId }))}">
          <div class="gtb-modal-head">
            <h3>${escapeHtml(t("handoff.modalTitle", { shortId: task.shortId }))}</h3>
            <button type="button" class="gtb-icon-btn" data-gtb-close-handoff aria-label="${escapeHtml(t("roleGroup.close"))}">${CLOSE_ICON_SVG}</button>
          </div>
          <div class="gtb-modal-body">
            <div class="gtb-handoff-meta">
              <div><strong>#${task.shortId}</strong> ${escapeHtml(task.title)}</div>
              <div class="gtb-muted">${escapeHtml(t("handoff.currentOwner"))}: ${escapeHtml(currentOwnerLabel)}${
                need ? ` · ${escapeHtml(formatHandoffReasonText(need.reason))}` : ""
              }</div>
            </div>
            ${
              candidates.length === 0
                ? `<div class="gtb-error">${escapeHtml(t("handoff.noCandidates"))}</div>`
                : `<form class="gtb-handoff-form" data-gtb-handoff-form>
                    <label class="gtb-field">
                      <span>${escapeHtml(t("handoff.targetLabel"))}</span>
                      <select class="gtb-select" data-gtb-handoff-target>${candidateOptions}</select>
                    </label>
                    ${workspaceDiffers ? `<div class="gtb-handoff-warn">${escapeHtml(t("handoff.workspaceDiffWarn"))}</div>` : ""}
                    <label class="gtb-field">
                      <span>${escapeHtml(t("handoff.noteLabel"))}</span>
                      <textarea class="gtb-textarea" rows="3" data-gtb-handoff-note placeholder="${escapeHtml(t("handoff.notePlaceholder"))}" maxlength="600">${escapeHtml(modal.note ?? "")}</textarea>
                    </label>
                    <div class="gtb-handoff-actions">
                      <button type="submit" class="gtb-btn-primary" data-gtb-handoff-submit="wake"${modal.busy ? " disabled" : ""}>${escapeHtml(t("handoff.submitWake"))}</button>
                      ${
                        state.backgroundDelegation
                          ? `<button type="button" class="gtb-btn-secondary" data-gtb-handoff-submit="background"${modal.busy ? " disabled" : ""}>${escapeHtml(t("handoff.submitBackground"))}</button>`
                          : ""
                      }
                      <button type="button" class="gtb-btn-ghost" data-gtb-handoff-submit="queue"${modal.busy ? " disabled" : ""}>${escapeHtml(t("handoff.submitQueue"))}</button>
                    </div>
                  </form>`
            }
          </div>
        </div>
      </div>
    `;
  }

  function resetCreateDraft() {
    state.createDraft = {
      title: "",
      assignee: null,
      roleGroupId: "",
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
      revision: task.revision,
      conflict: false,
      title: task.title,
      status: task.status,
      priority: task.priority ?? "normal",
      assignee: resolvedMember?.displayName ?? task.assignee ?? "",
      assigneeMemberId: resolvedMember?.memberId ?? task.assigneeMemberId ?? null,
      roleGroupId: task.roleGroupId ?? "",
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
    const rgEl = root.querySelector("[data-gtb-create-role-group]");
    if (rgEl) state.createDraft.roleGroupId = rgEl.value;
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
    const rgEl = root.querySelector("[data-gtb-detail-role-group]");
    if (rgEl) state.detailDraft.roleGroupId = rgEl.value;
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

  async function openArtifactPreview(
    taskId,
    index = 0,
    { fromDetail = false, overridePath = null, overrideLabel = null } = {},
  ) {
    const task = state.board.tasks.find((item) => item.id === taskId) ?? null;
    if (!task || !Array.isArray(task.artifacts) || task.artifacts.length === 0) return;
    const safeIdx = Math.max(0, Math.min(Number(index) || 0, task.artifacts.length - 1));
    const artifact = task.artifacts[safeIdx];
    if (!artifact) return;
    const targetPath = overridePath || artifact.path;
    const targetLabel = overridePath ? overrideLabel || targetPath : artifact.label || null;
    const reqId = ++previewSeq;

    state.showMoreMenu = false;
    state.artifactPreview = {
      taskId: task.id,
      index: safeIdx,
      overridePath: overridePath || null,
      overrideLabel: overridePath ? overrideLabel || null : null,
      fromDetail: Boolean(fromDetail),
      loading: true,
      data: null,
      error: null,
      mdRaw: false,
      imageZoom: false,
      reqId,
    };
    render();

    try {
      const data = await invoke("artifact.preview", {
        scopeId: state.scopeId,
        taskId: task.id,
        path: targetPath,
        kind: overridePath ? null : artifact.kind,
        label: targetLabel,
      });
      if (disposed || !state.artifactPreview || state.artifactPreview.reqId !== reqId) return;
      state.artifactPreview.loading = false;
      state.artifactPreview.data = data;
      state.artifactPreview.error = null;
      render();
    } catch (error) {
      if (disposed || !state.artifactPreview || state.artifactPreview.reqId !== reqId) return;
      state.artifactPreview.loading = false;
      state.artifactPreview.error = error instanceof Error ? error.message : String(error);
      render();
    }
  }

  function renderArtifactViewer() {
    const pv = state.artifactPreview;
    if (!pv) return "";
    const task = state.board.tasks.find((item) => item.id === pv.taskId) ?? null;
    if (!task) {
      state.artifactPreview = null;
      return "";
    }
    const artifacts = Array.isArray(task.artifacts) ? task.artifacts : [];
    const artifact = artifacts[pv.index] ?? artifacts[0] ?? null;
    if (!artifact) {
      state.artifactPreview = null;
      return "";
    }

    const displayName = pv.overridePath
      ? pv.overrideLabel || getArtifactDisplayName({ path: pv.overridePath })
      : getArtifactDisplayName(artifact);
    const displayPath = pv.data?.resolvedPath || pv.overridePath || artifact.path;
    const data = pv.data;
    const totalCount = artifacts.length;
    const backLabel = pv.fromDetail
      ? t("artifact.backToTask", { shortId: task.shortId })
      : t("artifact.backToList");

    const sizeBadge =
      data && Number.isFinite(data.size)
        ? `<span class="gtb-viewer-pill">${escapeHtml(formatByteSize(data.size))}</span>`
        : "";
    const extBadge =
      data?.ext && data.ext.length <= 12
        ? `<span class="gtb-viewer-pill is-mono">${escapeHtml(data.ext.replace(/^\./u, "").toUpperCase())}</span>`
        : `<span class="gtb-kind-pill gtb-kind-${escapeHtml(artifact.kind)}">${escapeHtml(t(`kind.${artifact.kind}`))}</span>`;

    const tabsHtml =
      totalCount > 1 && !pv.overridePath
        ? `<div class="gtb-viewer-tabs" role="tablist">
            ${artifacts
              .map(
                (item, idx) =>
                  `<button type="button" role="tab" aria-selected="${idx === pv.index ? "true" : "false"}" class="gtb-viewer-tab${
                    idx === pv.index ? " is-active" : ""
                  }" data-gtb-viewer-tab="${idx}" title="${escapeHtml(item.path)}">
                    <span class="gtb-artifact-icon">${getArtifactIconSvg(item)}</span>
                    <span class="gtb-viewer-tab-name">${escapeHtml(getArtifactDisplayName(item))}</span>
                  </button>`,
              )
              .join("")}
          </div>`
        : "";

    let stageHtml = "";
    if (pv.loading) {
      stageHtml = `<div class="gtb-viewer-state"><span class="gtb-muted">${escapeHtml(t("artifact.loading"))}</span></div>`;
    } else if (pv.error) {
      stageHtml = `<div class="gtb-viewer-state is-error">
        <div class="gtb-viewer-state-title">${escapeHtml(t("artifact.loadError", { message: pv.error }))}</div>
        <div class="gtb-viewer-path-code">${escapeHtml(displayPath)}</div>
      </div>`;
    } else if (!data || data.previewType === "missing" || data.exists === false) {
      stageHtml = `<div class="gtb-viewer-state is-warn">
        <div class="gtb-viewer-state-title">${escapeHtml(t("artifact.missingTitle"))}</div>
        <p class="gtb-viewer-state-desc">${escapeHtml(t("artifact.missingDesc"))}</p>
        <div class="gtb-viewer-path-code">${escapeHtml(displayPath)}</div>
        <button type="button" class="gtb-btn-secondary" data-gtb-copy-path="${escapeHtml(displayPath)}">${escapeHtml(t("artifact.copyPath"))}</button>
      </div>`;
    } else if (data.previewType === "url") {
      const safeUrl = isHttpUrl(data.url) ? data.url : "";
      stageHtml = `<div class="gtb-viewer-state">
        <div class="gtb-viewer-state-title">${escapeHtml(t("artifact.urlTitle"))}</div>
        <p class="gtb-viewer-state-desc">${escapeHtml(t("artifact.urlDesc"))}</p>
        <div class="gtb-viewer-path-code">${escapeHtml(data.url || displayPath)}</div>
        <div class="gtb-viewer-state-actions">
          ${
            safeUrl
              ? `<a class="gtb-btn-primary gtb-link-btn" href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(t("artifact.openExternal"))}</a>`
              : ""
          }
          <button type="button" class="gtb-btn-secondary" data-gtb-copy-path="${escapeHtml(data.url || displayPath)}">${escapeHtml(t("artifact.copyPath"))}</button>
        </div>
      </div>`;
    } else if (data.previewType === "image" && data.dataUrl) {
      stageHtml = `<div class="gtb-viewer-image-wrap${pv.imageZoom ? " is-zoomed" : ""}">
        <img class="gtb-viewer-image" src="${escapeHtml(data.dataUrl)}" alt="${escapeHtml(displayName)}" data-gtb-viewer-zoom />
      </div>`;
    } else if (data.previewType === "audio" && data.dataUrl) {
      stageHtml = `<div class="gtb-viewer-media-wrap">
        <audio class="gtb-viewer-audio" controls preload="metadata" src="${escapeHtml(data.dataUrl)}"></audio>
      </div>`;
    } else if (data.previewType === "video" && data.dataUrl) {
      stageHtml = `<div class="gtb-viewer-media-wrap">
        <video class="gtb-viewer-video" controls playsinline preload="metadata" src="${escapeHtml(data.dataUrl)}"></video>
      </div>`;
    } else if (data.previewType === "markdown") {
      const truncNotice = data.truncated
        ? `<div class="gtb-viewer-trunc">${escapeHtml(t("artifact.truncatedHint", { limit: formatByteSize(data.maxBytes || 262144) }))}</div>`
        : "";
      stageHtml = `${truncNotice}${
        pv.mdRaw
          ? `<pre class="gtb-viewer-code"><code>${escapeHtml(data.text ?? "")}</code></pre>`
          : `<div class="gtb-md-preview gtb-viewer-md">${renderSafeMarkdown(data.text ?? "")}</div>`
      }`;
    } else if (data.previewType === "text") {
      const truncNotice = data.truncated
        ? `<div class="gtb-viewer-trunc">${escapeHtml(t("artifact.truncatedHint", { limit: formatByteSize(data.maxBytes || 262144) }))}</div>`
        : "";
      stageHtml = `${truncNotice}<pre class="gtb-viewer-code"><code>${escapeHtml(data.text ?? "")}</code></pre>`;
    } else if (data.previewType === "directory") {
      const entries = Array.isArray(data.entries) ? data.entries : [];
      stageHtml = `<div class="gtb-viewer-dir">
        <div class="gtb-viewer-dir-head">
          <span>${escapeHtml(t("artifact.dirTitle", { count: data.totalEntries ?? entries.length }))}</span>
          ${
            data.truncated
              ? `<span class="gtb-muted">${escapeHtml(t("artifact.dirTruncated", { shown: entries.length, total: data.totalEntries }))}</span>`
              : ""
          }
        </div>
        ${
          entries.length === 0
            ? `<div class="gtb-muted">${escapeHtml(t("artifact.dirEmpty"))}</div>`
            : `<ul class="gtb-viewer-dir-list">${entries
                .map(
                  (entry) => `<li>
                    <button type="button" class="gtb-viewer-dir-item" data-gtb-viewer-entry="${escapeHtml(entry.fullPath)}" data-gtb-viewer-entry-label="${escapeHtml(entry.name)}">
                      <span class="gtb-artifact-icon">${entry.isDir ? FOLDER_ICON_SVG : ARTIFACT_FILE_SVG}</span>
                      <span class="gtb-viewer-dir-name">${escapeHtml(entry.name)}${entry.isDir ? "/" : ""}</span>
                    </button>
                  </li>`,
                )
                .join("")}</ul>`
        }
      </div>`;
    } else if (data.previewType === "too_large") {
      stageHtml = `<div class="gtb-viewer-state">
        <div class="gtb-viewer-state-title">${escapeHtml(t("artifact.tooLargeTitle"))}</div>
        <p class="gtb-viewer-state-desc">${escapeHtml(
          t("artifact.tooLargeDesc", {
            size: formatByteSize(data.size ?? 0),
            limit: formatByteSize(data.maxBytes || 8 * 1024 * 1024),
          }),
        )}</p>
        <div class="gtb-viewer-path-code">${escapeHtml(displayPath)}</div>
        <button type="button" class="gtb-btn-secondary" data-gtb-copy-path="${escapeHtml(displayPath)}">${escapeHtml(t("artifact.copyPath"))}</button>
      </div>`;
    } else {
      stageHtml = `<div class="gtb-viewer-state">
        <div class="gtb-viewer-state-title">${escapeHtml(t("artifact.binaryTitle"))}</div>
        <p class="gtb-viewer-state-desc">${escapeHtml(t("artifact.binaryDesc"))}</p>
        <div class="gtb-viewer-path-code">${escapeHtml(displayPath)}</div>
        <button type="button" class="gtb-btn-secondary" data-gtb-copy-path="${escapeHtml(displayPath)}">${escapeHtml(t("artifact.copyPath"))}</button>
      </div>`;
    }

    const modeControls =
      data?.previewType === "markdown"
        ? `<div class="gtb-seg">
            <button type="button" class="gtb-seg-btn${!pv.mdRaw ? " is-active" : ""}" data-gtb-viewer-md-mode="rendered">${escapeHtml(t("artifact.renderedMode"))}</button>
            <button type="button" class="gtb-seg-btn${pv.mdRaw ? " is-active" : ""}" data-gtb-viewer-md-mode="raw">${escapeHtml(t("artifact.rawMode"))}</button>
          </div>`
        : data?.previewType === "image"
          ? `<button type="button" class="gtb-btn-ghost" data-gtb-viewer-zoom>${escapeHtml(t("artifact.zoomToggle"))}</button>`
          : data?.previewType === "url" && isHttpUrl(data.url)
            ? `<a class="gtb-btn-ghost gtb-accent-text gtb-link-btn" href="${escapeHtml(data.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(t("artifact.openExternal"))}</a>`
            : "";

    const viewerPushKey = `artifact:${task.id}:${artifact.path}`;
    const isViewerPushing = state.pushingHostArtifactKey === viewerPushKey;
    const canPushInViewer =
      !pv.overridePath &&
      !pv.loading &&
      !pv.error &&
      data &&
      data.previewType !== "missing";
    const viewerPushBtn = canPushInViewer
      ? `<button type="button" class="gtb-btn-subtle gtb-btn-xs${artifact.hostArtifactId ? " is-pushed" : " is-accent"}" data-gtb-push-artifact="${escapeHtml(task.id)}|${pv.index}"${isViewerPushing ? " disabled" : ""}>${PUSH_ARTIFACT_SVG}<span>${escapeHtml(
          isViewerPushing
            ? t("hostArtifact.pushing")
            : artifact.hostArtifactId
              ? t("hostArtifact.updateBtn")
              : t("hostArtifact.pushBtn"),
        )}</span></button>`
      : "";
    const viewerHostBadge =
      !pv.overridePath && artifact.hostArtifactId
        ? `<span class="gtb-viewer-pill is-host-pushed" title="${escapeHtml(artifact.hostArtifactId)}">${escapeHtml(
            t("hostArtifact.pushedBadge", { version: artifact.hostArtifactVersion ?? 1 }),
          )}</span>`
        : "";

    return `
      <div class="gtb-artifact-viewer" data-gtb-artifact-viewer>
        <div class="gtb-viewer-top">
          <button type="button" class="gtb-btn-ghost" data-gtb-viewer-close>← ${escapeHtml(backLabel)}</button>
          ${
            !pv.fromDetail
              ? `<button type="button" class="gtb-btn-ghost" data-gtb-open-detail="${escapeHtml(task.id)}">${escapeHtml(t("artifact.openTaskDetail"))}</button>`
              : ""
          }
          ${
            totalCount > 1 && !pv.overridePath
              ? `<div class="gtb-viewer-pager">
                  <button type="button" class="gtb-btn-ghost gtb-pager-btn" data-gtb-viewer-step="-1" title="${escapeHtml(t("artifact.prev"))}"${pv.index <= 0 ? " disabled" : ""}>‹</button>
                  <span class="gtb-viewer-page-num">${pv.index + 1}/${totalCount}</span>
                  <button type="button" class="gtb-btn-ghost gtb-pager-btn" data-gtb-viewer-step="1" title="${escapeHtml(t("artifact.next"))}"${pv.index >= totalCount - 1 ? " disabled" : ""}>›</button>
                </div>`
              : ""
          }
          <span class="gtb-viewer-key-hint">${escapeHtml(t("artifact.keyHint"))}</span>
        </div>

        ${tabsHtml}

        <div class="gtb-viewer-meta">
          <div class="gtb-viewer-meta-head">
            <span class="gtb-viewer-filename" title="${escapeHtml(displayName)}">${escapeHtml(displayName)}</span>
            <div class="gtb-viewer-badges">${viewerHostBadge}${extBadge}${sizeBadge}</div>
          </div>
          <div class="gtb-viewer-task-ref">
            <span class="gtb-short-id">#${task.shortId}</span>
            <span class="gtb-viewer-task-title">${escapeHtml(task.title)}</span>
          </div>
          <div class="gtb-viewer-path-row">
            <code class="gtb-viewer-path" title="${escapeHtml(displayPath)}">${escapeHtml(displayPath)}</code>
            <div class="gtb-viewer-toolbar">
              ${
                pv.overridePath
                  ? `<button type="button" class="gtb-btn-ghost" data-gtb-viewer-up>↑ ${escapeHtml(t("artifact.dirUp"))}</button>`
                  : ""
              }
              ${viewerPushBtn}
              ${modeControls}
              <button type="button" class="gtb-btn-ghost" data-gtb-copy-path="${escapeHtml(displayPath)}">${escapeHtml(t("artifact.copyPath"))}</button>
            </div>
          </div>
        </div>

        <div class="gtb-viewer-stage">
          ${stageHtml}
        </div>
      </div>
    `;
  }

  function renderDetailView(task) {
    if (!state.detailDraft || state.detailDraft.taskId !== task.id) {
      initDetailDraft(task);
    }
    const draft = state.detailDraft;
    const isDoneTask = task.status === "done" || task.status === "cancelled";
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

    const summaryPushKey = `summary:${task.id}`;
    const isSummaryPushing = state.pushingHostArtifactKey === summaryPushKey;
    const summaryHostMeta = task.hostSummaryArtifact ?? null;

    const artifactsHtml =
      task.artifacts.length === 0
        ? `<div class="gtb-muted">${escapeHtml(t("detail.artifactsEmpty"))}</div>`
        : `<ul class="gtb-artifact-list">${task.artifacts
            .map((a, idx) => {
              const titleText = getArtifactDisplayName(a);
              const isUrl = isHttpUrl(a.path);
              const pushKey = `artifact:${task.id}:${a.path}`;
              const isPushing = state.pushingHostArtifactKey === pushKey;
              return `<li class="gtb-artifact-item">
                <button type="button" class="gtb-artifact-main" data-gtb-preview-artifact="${escapeHtml(task.id)}|${idx}" data-gtb-preview-from="detail" title="${escapeHtml(a.path)}">
                  <span class="gtb-artifact-icon">${getArtifactIconSvg(a)}</span>
                  <span class="gtb-artifact-info">
                    <span class="gtb-artifact-title-row">
                      <span class="gtb-artifact-name">${escapeHtml(titleText)}</span>
                      <span class="gtb-kind-pill gtb-kind-${escapeHtml(a.kind)}">${escapeHtml(t(`kind.${a.kind}`))}</span>
                      ${
                        a.hostArtifactId
                          ? `<span class="gtb-host-pushed-badge" title="${escapeHtml(a.hostArtifactId)}">${escapeHtml(
                              t("hostArtifact.pushedBadge", { version: a.hostArtifactVersion ?? 1 }),
                            )}</span>`
                          : ""
                      }
                    </span>
                    <span class="gtb-artifact-subpath">${escapeHtml(a.path)}</span>
                  </span>
                </button>
                <div class="gtb-artifact-item-actions">
                  <button type="button" class="gtb-btn-ghost gtb-accent-text" data-gtb-preview-artifact="${escapeHtml(task.id)}|${idx}" data-gtb-preview-from="detail">${escapeHtml(isUrl ? t("detail.artifactOpenUrl") : t("detail.artifactView"))}</button>
                  <button type="button" class="gtb-btn-subtle gtb-btn-xs${a.hostArtifactId ? " is-pushed" : ""}" data-gtb-push-artifact="${escapeHtml(task.id)}|${idx}"${isPushing ? " disabled" : ""}>${PUSH_ARTIFACT_SVG}<span>${escapeHtml(
                    isPushing
                      ? t("hostArtifact.pushing")
                      : a.hostArtifactId
                        ? t("hostArtifact.updateBtn")
                        : t("hostArtifact.pushBtn"),
                  )}</span></button>
                  <button type="button" class="gtb-btn-ghost" data-gtb-copy-path="${escapeHtml(a.path)}" title="${escapeHtml(t("detail.artifactCopy"))}">${escapeHtml(t("detail.artifactCopyShort"))}</button>
                  <button type="button" class="gtb-btn-ghost gtb-danger-text" data-gtb-remove-artifact="${escapeHtml(a.path)}">${escapeHtml(t("detail.artifactRemove"))}</button>
                </div>
              </li>`;
            })
            .join("")}</ul>`;

    const artifactsBoxHtml = `
      <div class="gtb-artifacts-box${isDoneTask ? " is-featured" : ""}" data-gtb-artifacts-section>
        <div class="gtb-field-head">
          <span class="gtb-section-title">${
            isDoneTask ? '<span class="gtb-status-dot is-done"></span>' : ""
          }${escapeHtml(isDoneTask ? t("detail.artifactsDoneHint") : t("detail.artifactsLabel"))}${
            task.artifacts.length > 0 ? `<span class="gtb-section-count">${task.artifacts.length}</span>` : ""
          }</span>
          <button type="button" class="gtb-btn-subtle gtb-btn-xs${summaryHostMeta ? " is-pushed" : " is-accent"}" data-gtb-push-summary="${escapeHtml(task.id)}" title="${escapeHtml(t("hostArtifact.pushSummaryTitle"))}"${isSummaryPushing ? " disabled" : ""}>${PUSH_ARTIFACT_SVG}<span>${escapeHtml(
            isSummaryPushing
              ? t("hostArtifact.pushing")
              : summaryHostMeta
                ? t("hostArtifact.updateSummaryBtn", { version: summaryHostMeta.version })
                : t("hostArtifact.pushSummaryBtn"),
          )}</span></button>
        </div>
        ${artifactsHtml}
        <form class="gtb-artifact-add-row" data-gtb-artifact-form>
          <input type="text" class="gtb-input" data-gtb-artifact-input placeholder="${escapeHtml(t("detail.artifactInputPlaceholder"))}" />
          <button type="submit" class="gtb-btn-secondary">${escapeHtml(t("detail.artifactAdd"))}</button>
        </form>
      </div>
    `;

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
            <span class="gtb-status-dot is-queued"></span>
            <span>${escapeHtml(
              t("queue.badgeQueued", {
                reason: formatQueueReasonLabel(task.queueReason || "manual_queue"),
              }),
            )}</span>
          </div>`
        : task.status === "todo" && task.dispatchState === "dispatched"
          ? `<div class="gtb-dispatch-banner is-dispatched">
              <span class="gtb-status-dot is-accent"></span>
              <span>${escapeHtml(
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

        ${draft.conflict ? `<div class="gtb-error" role="alert">
          <p>${escapeHtml(t("detail.conflict"))}</p>
          <button type="button" class="gtb-btn-secondary" data-gtb-copy-draft>${escapeHtml(t("detail.copyDraft"))}</button>
          <button type="button" class="gtb-btn-ghost" data-gtb-discard-draft>${escapeHtml(t("detail.reload"))}</button>
        </div>` : ""}
        ${detailDispatchBanner}
        ${renderBackgroundBanner(task)}

        ${isDoneTask ? artifactsBoxHtml : ""}

        ${sourceMsgHtml}

        <form class="gtb-detail-form" data-gtb-detail-form${draft.saving ? " inert" : ""}>
          ${isDoneTask ? `<div class="gtb-section-title">${escapeHtml(t("detail.editSectionTitle"))}</div>` : ""}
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

          ${
            state.mode === "group" && state.room
              ? `<label class="gtb-field">
                  <div class="gtb-field-head">
                    <span>${escapeHtml(t("roleGroup.selectLabel"))}</span>
                    <button type="button" class="gtb-inline-link" data-gtb-open-role-groups>${escapeHtml(t("roleGroup.manageBtn"))}</button>
                  </div>
                  <select class="gtb-select" data-gtb-detail-role-group>${renderRoleGroupOptions(draft.roleGroupId || "")}</select>
                </label>`
              : ""
          }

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
            <button type="submit" class="gtb-btn-primary" data-gtb-detail-save${draft.conflict || draft.saving ? " disabled" : ""}>${escapeHtml(t(draft.saving ? "detail.saving" : "detail.save"))}</button>
            ${
              !isDoneTask && state.mode === "group" && state.room
                ? `<button type="button" class="gtb-btn-secondary${state.handoffNeeds?.[task.id] ? " is-handoff-urgent" : ""}" data-gtb-open-handoff="${escapeHtml(task.id)}">${escapeHtml(t("handoff.actionBtn"))}</button>`
                : ""
            }
            ${isDoneTask ? "" : renderBackgroundActions(task, assignedMember)}
            ${
              !isDoneTask && !isBackgroundActive(task)
                ? canSendDirect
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
                : ""
            }
          </div>
        </form>

        ${!isDoneTask ? artifactsBoxHtml : ""}

        ${
          Array.isArray(task.handoffHistory) && task.handoffHistory.length > 0
            ? `<div class="gtb-handoff-history">
                <div class="gtb-section-title">${escapeHtml(t("handoff.historyTitle"))} <span class="gtb-section-count">${task.handoffHistory.length}</span></div>
                <ul class="gtb-handoff-history-list">
                  ${task.handoffHistory
                    .slice()
                    .reverse()
                    .map(
                      (h) => `<li class="gtb-handoff-history-item">
                        <div class="gtb-handoff-history-head">
                          <strong>${escapeHtml(h.fromName || t("new.unassigned"))} → ${escapeHtml(h.toName || "-")}</strong>
                          ${h.auto ? `<span class="gtb-rg-auto-badge">${escapeHtml(t("handoff.historyAutoTag"))}</span>` : ""}
                          <span class="gtb-muted">${escapeHtml(formatRelativeTime(h.at, t))}</span>
                        </div>
                        <div class="gtb-muted">${escapeHtml(formatHandoffReasonText(h.reason))}${h.note ? ` · ${escapeHtml(h.note)}` : ""}</div>
                      </li>`,
                    )
                    .join("")}
                </ul>
              </div>`
            : ""
        }
      </div>
    `;
  }

  function renderTaskCard(task, tasksByShortId) {
    const isDoneTask = task.status === "done" || task.status === "cancelled";
    const isActiveNeedsHuman = task.needsHuman && !isDoneTask;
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
    const showDeps = depState.hasDeps && !isDoneTask;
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
    const handoffNeed = !isDoneTask ? state.handoffNeeds?.[task.id] ?? null : null;
    const roleGroupLabel = task.roleGroupId ? getRoleGroupLabel(task.roleGroupId) : "";
    const isManualUnavailAssignee = Boolean(
      assignedMember && state.memberAvailability?.[assignedMember.memberId]?.manualUnavailable,
    );
    const artifacts = Array.isArray(task.artifacts) ? task.artifacts : [];

    const renderCardArtifactsStrip = () => {
      if (artifacts.length === 0) return "";
      const visible = artifacts.slice(0, 3);
      const rest = artifacts.length - visible.length;
      return `
        <div class="gtb-card-artifacts${isDoneTask ? " is-done" : ""}">
          ${visible
            .map(
              (a, idx) =>
                `<button type="button" class="gtb-artifact-chip" data-gtb-preview-artifact="${escapeHtml(task.id)}|${idx}" title="${escapeHtml(a.path)}">
                  <span class="gtb-artifact-icon">${getArtifactIconSvg(a)}</span>
                  <span class="gtb-artifact-chip-name">${escapeHtml(getArtifactDisplayName(a))}</span>
                </button>`,
            )
            .join("")}
          ${
            rest > 0
              ? `<button type="button" class="gtb-artifact-chip is-more" data-gtb-preview-artifact="${escapeHtml(task.id)}|0">${escapeHtml(t("card.moreArtifacts", { count: rest }))}</button>`
              : ""
          }
        </div>
      `;
    };

    const dispatchBannerHtml = isQueued
      ? `<div class="gtb-dispatch-banner is-queued">
          <span class="gtb-status-dot is-queued"></span>
          <span>${escapeHtml(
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
            <span class="gtb-status-dot is-accent"></span>
            <span>${escapeHtml(
              task.dispatchMessageSeq
                ? t("queue.badgeDispatched", { seq: task.dispatchMessageSeq })
                : t("queue.badgeDispatchedNoSeq"),
            )}</span>
          </div>`
        : "";

    const renderCardDispatchButtons = () => {
      if (isDoneTask || isBackgroundActive(task)) return "";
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

    const doneArtifactCta =
      isDoneTask && artifacts.length > 0
        ? `<button type="button" class="gtb-btn-primary gtb-btn-sm gtb-artifact-cta" data-gtb-preview-artifact="${escapeHtml(task.id)}|0">
            ${EYE_ICON_SVG}
            <span>${escapeHtml(
              artifacts.length === 1
                ? t("card.viewArtifactSingle")
                : t("card.viewArtifacts", { count: artifacts.length }),
            )}</span>
          </button>`
        : "";

    return `
      <article class="gtb-card gtb-status-${escapeHtml(task.status)}${isActiveNeedsHuman ? " is-needs-human" : ""}${handoffNeed ? " is-needs-handoff" : ""}${isQueued ? " is-queued" : ""}${task.priority === "high" && !isDoneTask ? " is-high-priority" : ""}${artifacts.length > 0 ? " has-artifacts" : ""}" data-gtb-task-id="${escapeHtml(task.id)}">
        <div class="gtb-card-top">
          <span class="gtb-short-id">#${task.shortId}</span>
          <span class="gtb-status-inline">
            <span class="gtb-status-dot is-${escapeHtml(task.status)}"></span>
            <select class="gtb-status-select gtb-status-pill-${escapeHtml(task.status)}" data-gtb-card-status="${escapeHtml(task.id)}" aria-label="${escapeHtml(t("detail.statusLabel"))}">
              ${statusOptions}
            </select>
          </span>
          ${
            handoffNeed
              ? `<button type="button" class="gtb-handoff-badge" data-gtb-open-handoff="${escapeHtml(task.id)}" title="${escapeHtml(formatHandoffReasonText(handoffNeed.reason))}">${escapeHtml(t("handoff.cardBadgeUnavailable"))}</button>`
              : ""
          }
          ${
            task.priority === "high" && !isDoneTask
              ? `<span class="gtb-prio-badge is-high"><span class="gtb-status-dot is-danger"></span>${escapeHtml(t("priority.high"))}</span>`
              : ""
          }
          ${
            !isDoneTask
              ? `<button type="button"
                  class="gtb-needs-toggle${isActiveNeedsHuman ? " is-on" : ""}"
                  data-gtb-toggle-needs="${escapeHtml(task.id)}"
                  aria-pressed="${isActiveNeedsHuman ? "true" : "false"}"
                  title="${escapeHtml(isActiveNeedsHuman ? t("card.clearNeedsHuman") : t("card.flagNeedsHuman"))}"
                >${isActiveNeedsHuman ? '<span class="gtb-status-dot is-warn"></span>' : ""}${escapeHtml(t("card.needsHuman"))}</button>`
              : `<span class="gtb-meta-time">${escapeHtml(formatRelativeTime(task.updatedAt, t))}</span>`
          }
        </div>

        <button type="button" class="gtb-card-title" data-gtb-open-detail="${escapeHtml(task.id)}">
          ${escapeHtml(task.title)}
        </button>

        ${dispatchBannerHtml}
        ${renderBackgroundBanner(task)}

        ${task.progressNote ? `<p class="gtb-card-note">${escapeHtml(task.progressNote)}</p>` : ""}

        ${renderCardDepsBlock()}

        ${renderCardArtifactsStrip()}

        <div class="gtb-card-meta">
          <span class="gtb-meta-chip gtb-assignee-chip">
            ${accent ? `<span class="gtb-member-dot" style="background:${escapeHtml(accent)}"></span>` : ""}
            ${assignedMember?.isLeader ? '<span class="gtb-leader-star">★</span>' : ""}
            ${escapeHtml(handoffText)}
            ${!isDoneTask && assignedMember?.runtimeState === "running" ? `<span class="gtb-rt-dot is-running" title="${escapeHtml(t("hud.memberWorking"))}"></span>` : ""}
            ${!isDoneTask && assignedMember?.runtimeState === "waiting" ? `<span class="gtb-rt-dot is-waiting" title="${escapeHtml(t("hud.memberWaiting"))}"></span>` : ""}
            ${assignedMember?.status === "muted" ? `<em class="gtb-warn-inline">(${escapeHtml(t("card.assigneeMuted"))})</em>` : ""}
            ${assignedMember?.status === "removed" ? `<em class="gtb-warn-inline">(${escapeHtml(t("card.assigneeRemoved"))})</em>` : ""}
            ${isManualUnavailAssignee ? `<em class="gtb-warn-inline">(${escapeHtml(t("member.unavailableBadge"))})</em>` : ""}
          </span>
          ${
            roleGroupLabel
              ? `<span class="gtb-meta-chip gtb-rg-chip" title="${escapeHtml(t("roleGroup.selectLabel"))}">${escapeHtml(roleGroupLabel)}</span>`
              : ""
          }
          ${
            !isDoneTask && assignedMember?.runtimeState === "waiting" && onNavigateThread
              ? `<button type="button" class="gtb-meta-chip gtb-waiting-jump" data-gtb-open-thread="${escapeHtml(assignedMember.threadId)}">${escapeHtml(t("queue.waitingApproveJump"))}</button>`
              : ""
          }
          ${
            showDeps
              ? totalPendingDeps === 0
                ? `<span class="gtb-meta-chip gtb-dep-chip is-ready"><span class="gtb-status-dot is-done"></span>${escapeHtml(t("card.depsReady"))}</span>`
                : totalPendingDeps === 1 && depState.pending.length === 1
                  ? `<button type="button" class="gtb-meta-chip gtb-dep-chip is-waiting" data-gtb-jump-short="${depState.pending[0]}" title="${escapeHtml(tasksByShortId.get(depState.pending[0])?.title ?? "")}"><span class="gtb-status-dot is-warn"></span>${escapeHtml(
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
          ${
            task.detail
              ? `<button type="button" class="gtb-meta-chip gtb-meta-clickable" data-gtb-open-detail="${escapeHtml(task.id)}">${escapeHtml(t("card.hasDetail"))}</button>`
              : ""
          }
          ${
            !isDoneTask
              ? `<span class="gtb-meta-time">${escapeHtml(formatRelativeTime(task.updatedAt, t))}</span>`
              : ""
          }
        </div>

        ${
          isReassigning && !isDoneTask && state.mode === "group" && state.room
            ? `<div class="gtb-quick-reassign-row">
                <select class="gtb-select gtb-quick-reassign-select" data-gtb-quick-reassign="${escapeHtml(task.id)}" aria-label="${escapeHtml(t("queue.actionReassign"))}">
                  ${renderMemberOptions(task.assignee ?? "", assignedMember?.memberId ?? task.assigneeMemberId ?? null)}
                </select>
                <button type="button" class="gtb-btn-ghost" data-gtb-cancel-reassign>${escapeHtml(t("new.clearMessage"))}</button>
              </div>`
            : ""
        }

        <div class="gtb-card-actions">
          ${doneArtifactCta}
          <button type="button" class="gtb-btn-ghost" data-gtb-open-detail="${escapeHtml(task.id)}">${escapeHtml(t("card.detail"))}</button>
          ${
            !isDoneTask && autoCollab && isTodo && depState.ready && !isBackgroundActive(task)
              ? `<button type="button" class="gtb-btn-ghost" data-gtb-claim-task="${escapeHtml(task.id)}">${escapeHtml(t("queue.actionClaim"))}</button>`
              : ""
          }
          ${isDoneTask ? "" : renderBackgroundActions(task, assignedMember)}
          ${renderCardDispatchButtons()}
          ${
            !isDoneTask && state.mode === "group" && state.room
              ? `<button type="button" class="gtb-btn-ghost${handoffNeed ? " gtb-handoff-cta" : ""}" data-gtb-open-handoff="${escapeHtml(task.id)}">${escapeHtml(t("handoff.actionBtn"))}</button>
                 <button type="button" class="gtb-btn-ghost" data-gtb-toggle-reassign="${escapeHtml(task.id)}">${escapeHtml(t("queue.actionReassign"))}</button>`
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

  function updateSearchResults(tasks, resetScroll = false) {
    const matches = searchTasks(tasks, state.query, state.room);
    const visibleIds = new Set(matches.map((task) => task.id));
    for (const card of root.querySelectorAll("[data-gtb-task-id]")) {
      card.hidden = !visibleIds.has(card.getAttribute("data-gtb-task-id"));
    }
    const count = root.querySelector("[data-gtb-match-count]");
    if (count) count.textContent = t("search.count", { count: matches.length, total: tasks.length });
    const empty = root.querySelector("[data-gtb-empty]");
    if (empty) empty.hidden = matches.length !== 0;
    const summary = root.querySelector("[data-gtb-done-summary]");
    if (summary) {
      const artifacts = matches.reduce((sum, task) => sum + task.artifacts.length, 0);
      summary.hidden = matches.length === 0;
      summary.querySelector("[data-gtb-done-text]").textContent = t(
        artifacts ? "done.summaryBar" : "done.summaryNoArtifacts",
        { tasks: matches.length, artifacts },
      );
    }
    const list = root.querySelector(".gtb-list");
    if (list && resetScroll) list.scrollTop = 0;
    const clear = root.querySelector("[data-gtb-clear-done]");
    if (!clear) return;
    const taskIds = matches.filter((task) => task.status === "done" || task.status === "cancelled").map((task) => task.id);
    const selection = { scopeId: state.scopeId, expectedBoardVersion: state.board.boardVersion, taskIds };
    const confirming = JSON.stringify(state.confirmClearDone) === JSON.stringify(selection);
    if (!confirming) state.confirmClearDone = null;
    clear.hidden = taskIds.length === 0;
    clear.classList.toggle("gtb-danger-text", confirming);
    clear.classList.toggle("is-confirming", confirming);
    clear.textContent = t(confirming ? "summary.clearDoneConfirm" : "summary.clearDone", { count: taskIds.length });
    return selection;
  }

  function render() {
    if (disposed) return;
    if (removeDocClickListener) {
      removeDocClickListener();
      removeDocClickListener = null;
    }

    // Preserve scroll positions across full re-renders (scroll anchoring / restoration)
    const prevListEl = root.querySelector(".gtb-list");
    const prevDetailEl = root.querySelector(".gtb-detail");
    const prevViewerStageEl = root.querySelector(".gtb-viewer-stage");
    if (prevListEl && !state.loading) {
      lastListScrollTop = prevListEl.scrollTop;
    }
    const prevDetailScrollTop = prevDetailEl ? prevDetailEl.scrollTop : 0;
    const prevViewerScrollTop = prevViewerStageEl ? prevViewerStageEl.scrollTop : 0;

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
    const doneTotal = (state.counts.done ?? 0) + (state.counts.cancelled ?? 0);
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
      } else if (key === "todo" && (state.counts.todo ?? 0) > 0) {
        badge = ` <span class="gtb-pill-count">${state.counts.todo}</span>`;
      } else if (key === "done" && doneTotal > 0) {
        badge = ` <span class="gtb-pill-count">${doneTotal}</span>`;
      }
      return `<button type="button" class="gtb-filter-pill${state.filter === key ? " is-active" : ""}" data-gtb-filter="${key}" aria-pressed="${state.filter === key ? "true" : "false"}">${escapeHtml(t(`filter.${key}`))}${badge}</button>`;
    }).join("");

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

    const controlsExpanded = state.controlsExpanded === true;
    const hasActiveHiddenControls =
      !controlsExpanded &&
      (state.memberFilterId !== null ||
        Boolean(state.query && state.query.trim()) ||
        Boolean(state.createDraft.title && state.createDraft.title.trim()));

    const bodyHtml = state.artifactPreview
      ? renderArtifactViewer()
      : selectedTask
        ? renderDetailView(selectedTask)
        : `
        <div class="gtb-collapsible-section gtb-controls-composer" data-gtb-controls-composer${controlsExpanded ? "" : " hidden"}>
          <form class="gtb-create-box" data-gtb-create-form>
            <div class="gtb-create-row">
              <input type="text" class="gtb-input" data-gtb-quick-title value="${escapeHtml(state.createDraft.title)}" placeholder="${escapeHtml(quickPlaceholder)}" maxlength="200"${state.loading ? " disabled" : ""} />
              <div class="gtb-create-row-actions">
                ${
                  state.mode === "group" && state.room
                    ? `<button type="button" class="gtb-btn-subtle${state.showRecentMessages ? " is-active" : ""}" data-gtb-quick-from-msg title="${escapeHtml(t("new.pickMessage"))}"${state.loading ? " disabled" : ""}>${escapeHtml(t("header.fromMessages"))}</button>`
                    : ""
                }
                <button type="button" class="gtb-btn-subtle${state.showCreateOptions ? " is-active" : ""}" data-gtb-toggle-create-opts${state.loading ? " disabled" : ""}>${escapeHtml(t("new.more"))}</button>
                <button type="submit" class="gtb-btn-primary"${state.loading ? " disabled" : ""}>${escapeHtml(t("new.add"))}</button>
              </div>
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
                      state.mode === "group" && state.room && (state.roleGroups?.length ?? 0) > 0
                        ? `<div class="gtb-create-rg-row">
                            <select class="gtb-select" data-gtb-create-role-group aria-label="${escapeHtml(t("roleGroup.selectLabel"))}">${renderRoleGroupOptions(state.createDraft.roleGroupId || "")}</select>
                          </div>`
                        : ""
                    }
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

          <div class="gtb-task-search" role="search">
            <div class="gtb-search-field">
              ${SEARCH_ICON_SVG}
              <input type="search" class="gtb-input gtb-search-input" data-gtb-search maxlength="${MAX_QUERY_LENGTH}" value="${escapeHtml(state.query)}" placeholder="${escapeHtml(t("search.placeholder"))}" aria-label="${escapeHtml(t("search.label"))}" autocomplete="off"${state.loading ? " disabled" : ""} />
              <span class="gtb-search-count" role="status" data-gtb-match-count></span>
            </div>
            ${
              !state.loading && !selectedTask && !state.artifactPreview && doneTotal > 0
                ? `<button type="button" class="gtb-btn-subtle gtb-clear-done-btn" data-gtb-clear-done hidden title="${escapeHtml(t("summary.clearHint"))}"></button>`
                : ""
            }
          </div>
        </div>
        <div class="gtb-filters">
          <div class="gtb-filters-tabs">${filtersHtml}</div>
          <span class="gtb-filters-version">v${state.board?.boardVersion ?? 0}</span>
        </div>

        <div class="gtb-list">
          ${state.filter === "done" ? `<div class="gtb-done-banner" data-gtb-done-summary hidden>
            <span class="gtb-done-banner-icon" aria-hidden="true">${ARTIFACT_FILE_SVG}</span>
            <span data-gtb-done-text></span>
          </div>` : ""}
          ${
            state.loading
              ? `<div class="gtb-empty"><span class="gtb-muted">Loading…</span></div>`
              : `<div class="gtb-empty" data-gtb-empty hidden>
                    <div class="gtb-empty-title">${escapeHtml(state.board.tasks.length === 0 ? t("empty.title") : t("empty.filter"))}</div>
                    ${
                      state.board.tasks.length === 0
                        ? `<p class="gtb-empty-body">${escapeHtml(t("empty.body"))}</p>
                           <button type="button" class="gtb-btn-subtle gtb-empty-reset-btn" data-gtb-open-help>${escapeHtml(t("empty.openHelp"))}</button>`
                        : `<button type="button" class="gtb-btn-ghost gtb-empty-reset-btn" data-gtb-reset-filters>${escapeHtml(t("empty.resetFilters"))}</button>`
                    }
                  </div>${filtered.map((task) => renderTaskCard(task, tasksByShortId)).join("")}`
          }
        </div>
      `;

    const toggleControlsLabel = t(
      controlsExpanded ? "header.collapseControls" : "header.expandControls",
    );

    const handoffAlertItems = Object.values(state.handoffNeeds ?? {}).filter(
      (item) => item && item.reason !== "role_group_unassigned",
    );
    const handoffAlertBanner =
      state.mode === "group" && handoffAlertItems.length > 0 && !selectedTask && !state.artifactPreview
        ? `<div class="gtb-handoff-alert" role="status">
            <span class="gtb-status-dot is-danger"></span>
            <span class="gtb-handoff-alert-text">${escapeHtml(t("handoff.alertBanner", { count: handoffAlertItems.length }))}</span>
            <button type="button" class="gtb-btn-ghost gtb-handoff-cta" data-gtb-open-handoff="${escapeHtml(handoffAlertItems[0].taskId)}">${escapeHtml(t("handoff.actionBtn"))} #${handoffAlertItems[0].shortId}</button>
            <button type="button" class="gtb-btn-ghost" data-gtb-open-role-groups>${escapeHtml(t("roleGroup.manageBtn"))}</button>
          </div>`
        : "";

    root.innerHTML = `
      <div class="gtb-shell${compact ? " is-compact" : ""}${controlsExpanded ? "" : " is-controls-collapsed"}">
        <header class="gtb-header">
          <div class="gtb-header-main">
            ${scopeSelector}
            <span class="gtb-mcp-badge ${mcpBadgeClass}" title="${escapeHtml(state.mcp.url ?? state.mcp.error ?? "")}">
              <span class="gtb-dot"></span>${escapeHtml(mcpLabel)}
            </span>
            <button type="button" class="gtb-icon-btn gtb-header-icon-btn gtb-controls-toggle${controlsExpanded ? " is-active is-expanded" : ""}${hasActiveHiddenControls ? " has-indicator" : ""}" data-gtb-toggle-controls aria-expanded="${controlsExpanded ? "true" : "false"}" title="${escapeHtml(toggleControlsLabel)}" aria-label="${escapeHtml(toggleControlsLabel)}">${CONTROLS_CHEVRON_SVG}</button>
            <button type="button" class="gtb-icon-btn gtb-header-icon-btn" data-gtb-refresh title="${escapeHtml(t("header.refresh"))}" aria-label="${escapeHtml(t("header.refresh"))}">${REFRESH_ICON_SVG}</button>
            <button type="button" class="gtb-icon-btn gtb-header-icon-btn${state.showHelpModal ? " is-active" : ""}" data-gtb-open-help title="${escapeHtml(t("header.help"))}" aria-label="${escapeHtml(t("header.help"))}">${HELP_ICON_SVG}</button>
            <div class="gtb-more-wrap" data-gtb-more-wrap>
              <button type="button" class="gtb-icon-btn gtb-header-icon-btn${state.showMoreMenu ? " is-active" : ""}" data-gtb-more-toggle aria-expanded="${state.showMoreMenu ? "true" : "false"}" title="${escapeHtml(t("header.moreTools"))}" aria-label="${escapeHtml(t("header.moreTools"))}">${MORE_ICON_SVG}</button>
              ${
                state.showMoreMenu
                  ? `<div class="gtb-more-menu" role="menu">
                      <button type="button" class="gtb-more-item" role="menuitem" data-gtb-open-help>
                        <span class="gtb-more-item-title">${escapeHtml(t("header.help"))}</span>
                        <span class="gtb-more-item-desc">${escapeHtml(t("header.helpDesc"))}</span>
                      </button>
                      ${
                        state.mode === "group" && state.room
                          ? `<button type="button" class="gtb-more-item" role="menuitem" data-gtb-open-role-groups>
                              <span class="gtb-more-item-title">${escapeHtml(t("roleGroup.manageBtn"))}</span>
                              <span class="gtb-more-item-desc">${escapeHtml(t("roleGroup.manageTitle"))}</span>
                            </button>`
                          : ""
                      }
                      <button type="button" class="gtb-more-item" role="menuitem" data-gtb-copy-guide>
                        <span class="gtb-more-item-title">${escapeHtml(t("header.copyGuide"))}</span>
                        <span class="gtb-more-item-desc">${escapeHtml(t("header.copyGuideDesc"))}</span>
                      </button>
                      <button type="button" class="gtb-more-item" role="menuitem" data-gtb-copy-brief>
                        <span class="gtb-more-item-title">${escapeHtml(t("header.copyBrief"))}</span>
                        <span class="gtb-more-item-desc">${escapeHtml(t("header.copyBriefDesc"))}</span>
                      </button>
                    </div>`
                  : ""
              }
            </div>
          </div>
        </header>

        <div class="gtb-collapsible-section gtb-controls-top" data-gtb-controls-top${controlsExpanded ? "" : " hidden"}>
          ${
            showReturnToBound
              ? `<div class="gtb-return-bar">
                  <button type="button" class="gtb-btn-subtle is-accent gtb-btn-xs" data-gtb-return-bound>↩ ${escapeHtml(t("header.backToBoundRoom"))}</button>
                </div>`
              : ""
          }

          ${renderCollabModeBar()}

          ${renderGroupHud()}
        </div>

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

        <div class="gtb-update-banner" data-gtb-update-banner${state.pendingExternalVersion === null ? " hidden" : ""}>
          <span data-gtb-update-text>${
            state.pendingExternalVersion !== null
              ? escapeHtml(t("banner.externalUpdate", { version: state.pendingExternalVersion }))
              : ""
          }</span>
          <button type="button" class="gtb-btn-ghost" data-gtb-refresh>${escapeHtml(t("banner.applyUpdate"))}</button>
        </div>

        ${handoffAlertBanner}

        ${state.error ? `<div class="gtb-error" role="alert">${escapeHtml(state.error)}</div>` : ""}

        <div class="gtb-body">${bodyHtml}</div>

        ${renderRoleGroupsModal()}
        ${renderHandoffModal()}
        ${
          state.showHelpModal
            ? renderHelpGuideModal({
                locale: state.locale,
                activeTab: state.helpTab,
                closeIconSvg: CLOSE_ICON_SVG,
              })
            : ""
        }

        <div class="gtb-toast${state.toast && typeof state.toast === "object" && state.toast.actionLabel ? " has-action" : ""}" data-gtb-toast role="status" aria-live="polite"${state.toast ? "" : " hidden"}>${renderToastContent(state.toast)}</div>
      </div>
    `;

    bindEvents(filtered);
    bindToastAction();

    const nextViewKey = state.artifactPreview
      ? `viewer:${state.artifactPreview.taskId}:${state.artifactPreview.index}:${state.artifactPreview.overridePath || ""}`
      : selectedTask
        ? `detail:${selectedTask.id}`
        : `list:${state.scopeId || ""}`;

    const nextListEl = root.querySelector(".gtb-list");
    if (nextListEl && lastListScrollTop > 0) {
      nextListEl.scrollTop = lastListScrollTop;
    }
    if (nextViewKey === lastViewKey) {
      const nextDetailEl = root.querySelector(".gtb-detail");
      if (nextDetailEl && prevDetailScrollTop > 0) {
        nextDetailEl.scrollTop = prevDetailScrollTop;
      }
      const nextViewerStageEl = root.querySelector(".gtb-viewer-stage");
      if (nextViewerStageEl && prevViewerScrollTop > 0) {
        nextViewerStageEl.scrollTop = prevViewerScrollTop;
      }
    }
    lastViewKey = nextViewKey;
  }

  function applyMutationResponse(res) {
    const scopeId = res.scopeId ?? res.roomId ?? res.board.scopeId;
    if (disposed || scopeId !== state.scopeId || res.board.boardVersion < state.board.boardVersion) return false;
    loadSeq += 1;
    state.loading = false;
    state.confirmDeleteTaskId = null;
    state.confirmClearDone = null;
    state.board = res.board;
    if (Array.isArray(res.roleGroups)) state.roleGroups = res.roleGroups;
    if (res.memberAvailability && typeof res.memberAvailability === "object") {
      state.memberAvailability = res.memberAvailability;
    }
    if (res.handoffNeeds && typeof res.handoffNeeds === "object") {
      state.handoffNeeds = res.handoffNeeds;
    }
    if (res.counts) state.counts = res.counts;
    if (typeof res.brief === "string") state.brief = res.brief;
    if (res.sourceMessages && typeof res.sourceMessages === "object") {
      state.sourceMessages = res.sourceMessages;
    }
    state.pendingExternalVersion = null;
    state.error = null;
    notifyHostTitle();
    onBoardChanged?.(res);
    return true;
  }

  function handleDetailError(error, draft) {
    if (disposed || !draft || state.detailDraft !== draft) return;
    if (/TASK_CONFLICT:|Task not found:/u.test(String(error))) {
      state.detailDirty = true;
      draft.conflict = true;
      state.error = null;
    } else {
      state.error = actionError(error, t);
    }
    render();
    if (draft.conflict) root.querySelector("[data-gtb-detail-pane]")?.scrollTo?.(0, 0);
  }

  async function updateArtifacts(task, patch) {
    const draft = state.detailDraft;
    if (!draft || draft.taskId !== task.id || draft.saving || draft.conflict) return;
    captureDetailDraftFromDom();
    try {
      const res = await invoke("task.update", {
        scopeId: state.scopeId,
        taskId: task.id,
        patch: { ...patch, expectedRevision: draft.revision, actor: "human" },
      });
      if (!applyMutationResponse(res)) return;
      if (state.detailDraft === draft) draft.revision = res.task.revision;
      render();
    } catch (error) {
      handleDetailError(error, draft);
    }
  }

  async function pushToHostArtifacts({ taskId, mode = "artifact", path = null, label = null }) {
    if (!state.scopeId || !taskId || state.pushingHostArtifactKey) return;
    const key = mode === "summary" ? `summary:${taskId}` : `artifact:${taskId}:${path ?? ""}`;
    if (state.selectedTaskId === taskId) captureDetailDraftFromDom();
    state.pushingHostArtifactKey = key;
    render();
    const copyCliOpts = (cmd) =>
      cmd
        ? {
            actionLabel: t("hostArtifact.copyCliCmd"),
            durationMs: 6500,
            onAction: async () => {
              const ok = await copyToClipboard(cmd);
              showToast(ok ? t("header.copied") : t("header.copyFailed"));
            },
          }
        : null;
    let lastCliFallback = null;
    try {
      const prepared = await invoke("artifact.prepareHostPush", {
        scopeId: state.scopeId,
        taskId,
        mode,
        ...(path ? { path } : {}),
        ...(label ? { label } : {}),
        locale: state.locale,
      });
      if (disposed) return;
      lastCliFallback = prepared?.cliFallbackCommand || null;
      if (!prepared?.supported) {
        const reason = prepared?.reason;
        const msgKey =
          reason === "missing"
            ? "hostArtifact.missingToast"
            : reason === "too_large"
              ? "hostArtifact.tooLargeFallbackToast"
              : reason === "directory"
                ? "hostArtifact.dirFallbackToast"
                : "hostArtifact.binaryFallbackToast";
        showToast(t(msgKey), copyCliOpts(lastCliFallback));
        return;
      }

      let pushedDetail = null;
      let wasUpdated = false;
      const existingId =
        typeof prepared.existingArtifactId === "string" && prepared.existingArtifactId.trim()
          ? prepared.existingArtifactId.trim()
          : null;

      if (existingId) {
        try {
          const existing = await callHostArtifactsRpc(
            "codexhost/artifacts/get",
            { artifactId: existingId },
            signal,
          );
          if (existing?.artifact && !existing.artifact.deletedAt) {
            pushedDetail = await callHostArtifactsRpc(
              "codexhost/artifacts/updateUserEdit",
              {
                artifactId: existingId,
                baseVersion: existing.artifact.headVersion,
                content: prepared.content,
                ...(prepared.note ? { note: prepared.note } : {}),
              },
              signal,
            );
            wasUpdated = true;
          }
        } catch (err) {
          if (err?.code === "HOST_ARTIFACTS_RPC_UNAVAILABLE") throw err;
          // Deleted or missing in host library -> fall through to create a fresh copy.
        }
      }

      if (!pushedDetail) {
        pushedDetail = await callHostArtifactsRpc(
          "codexhost/artifacts/createUser",
          {
            kind: prepared.kind,
            title: prepared.title,
            entryPath: prepared.entryPath,
            content: prepared.content,
            projectPath: prepared.projectPath ?? null,
            ...(prepared.note ? { note: prepared.note } : {}),
          },
          signal,
        );
      }

      const nextArtifactId = pushedDetail?.artifact?.id ?? existingId;
      const nextVersion =
        pushedDetail?.artifact?.headVersion ?? pushedDetail?.version?.version ?? 1;
      if (!nextArtifactId) {
        throw new Error("Host Artifacts RPC returned no artifact ID");
      }

      const recorded = await invoke("artifact.recordHostPush", {
        scopeId: state.scopeId,
        taskId,
        mode,
        ...(path ? { path } : {}),
        artifactId: nextArtifactId,
        version: nextVersion,
        actor: "human",
      });
      if (disposed) return;
      if (recorded?.board) {
        applyMutationResponse(recorded);
        if (state.detailDraft && state.detailDraft.taskId === taskId && recorded.task) {
          state.detailDraft.revision = recorded.task.revision;
        }
      }
      const toastKey = wasUpdated
        ? "hostArtifact.updatedToast"
        : prepared.wrapped
          ? "hostArtifact.wrappedToast"
          : "hostArtifact.createdToast";
      showToast(t(toastKey, { version: nextVersion }));
    } catch (error) {
      if (disposed) return;
      if (error?.code === "HOST_ARTIFACTS_RPC_UNAVAILABLE") {
        showToast(t("hostArtifact.rpcUnsupportedToast"), copyCliOpts(lastCliFallback));
      } else {
        state.error = t("hostArtifact.pushError", {
          message: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      if (!disposed) {
        state.pushingHostArtifactKey = null;
        render();
      }
    }
  }

  function bindEvents(filtered) {
    const search = root.querySelector("[data-gtb-search]");
    let selection = search && !state.loading ? updateSearchResults(filtered) : null;
    const updateQuery = () => {
      if (state.query === search.value) return;
      state.query = search.value;
      state.confirmClearDone = null;
      selection = updateSearchResults(filtered, true);
    };
    search?.addEventListener("input", (event) => {
      if (!event.isComposing) updateQuery();
    });
    search?.addEventListener("compositionend", updateQuery);
    search?.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !event.isComposing && search.value) {
        event.preventDefault?.();
        event.stopPropagation?.();
        event.stopImmediatePropagation?.();
        search.value = "";
        updateQuery();
      }
    });
    root.querySelector("[data-gtb-scope-select]")?.addEventListener("change", (e) => {
      const nextScope = e.target.value;
      if (!nextScope) return;
      state.scopeId = nextScope;
      state.manualScopeOverride = nextScope !== state.boundSessionScopeId;
      state.memberFilterId = null;
      state.selectedTaskId = null;
      state.artifactPreview = null;
      state.showMoreMenu = false;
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
      state.artifactPreview = null;
      state.showMoreMenu = false;
      state.detailDraft = null;
      state.detailDirty = false;
      resetCreateDraft();
      void loadBoard();
    });

    root.querySelector("[data-gtb-toggle-controls]")?.addEventListener("click", () => {
      captureCreateDraftFromDom();
      state.controlsExpanded = !state.controlsExpanded;
      state.showMoreMenu = false;
      render();
    });

    for (const btn of root.querySelectorAll("[data-gtb-refresh]")) {
      btn.addEventListener("click", () => {
        if (state.detailDirty) captureDetailDraftFromDom();
        state.showMoreMenu = false;
        void loadBoard();
      });
    }

    root.querySelector("[data-gtb-more-toggle]")?.addEventListener("click", (e) => {
      e.stopPropagation();
      state.showMoreMenu = !state.showMoreMenu;
      render();
    });

    if (state.showMoreMenu) {
      const moreWrap = root.querySelector("[data-gtb-more-wrap]");
      const onDocClick = (e) => {
        if (disposed || !state.showMoreMenu) return;
        const path = typeof e.composedPath === "function" ? e.composedPath() : [];
        if (moreWrap && (path.includes(moreWrap) || moreWrap.contains(e.target))) return;
        state.showMoreMenu = false;
        render();
      };
      document.addEventListener("click", onDocClick);
      removeDocClickListener = () => document.removeEventListener("click", onDocClick);
    }

    root.querySelector("[data-gtb-copy-guide]")?.addEventListener("click", async () => {
      state.showMoreMenu = false;
      render();
      const text = buildGroupMemoryProtocol({
        room: state.room,
        roomId: state.room?.roomId ?? state.scopeId,
        roomTitle: state.room?.title ?? "",
        locale: state.locale,
        autoCollabEnabled: state.autoDispatchOnIdle === true,
        backgroundEnabled: state.backgroundDelegation === true,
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
      state.showMoreMenu = false;
      render();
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
        if (res?.blockedByLocalCli) {
          if (res.bridge) state.bridge = res.bridge;
          state.error = t("hud.localCliPostBlockedHint");
          render();
          return;
        }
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

    root.querySelector("[data-gtb-clear-done]")?.addEventListener("click", async (event) => {
      if (!state.scopeId || !selection?.taskIds.length || selection.scopeId !== state.scopeId) return;
      captureCreateDraftFromDom();
      if (!state.confirmClearDone) {
        state.confirmClearDone = selection;
        state.confirmDeleteTaskId = null;
        render();
        armConfirmReset();
        return;
      }
      state.confirmClearDone = null;
      event.currentTarget.disabled = true;
      try {
        const res = await invoke("tasks.clearCompleted", selection);
        if (!applyMutationResponse(res)) return;
        render();
        showToast(t("summary.clearedDone", { count: res.removedCount ?? 0 }));
      } catch (error) {
        if (disposed || selection.scopeId !== state.scopeId) return;
        state.error = actionError(error, t);
        render();
      }
    });

    for (const btn of root.querySelectorAll("[data-gtb-member-filter]")) {
      btn.addEventListener("click", (e) => {
        if (e.target.closest?.("[data-gtb-open-thread]")) return;
        const memberId = btn.getAttribute("data-gtb-member-filter") || "";
        state.confirmClearDone = null;
        captureCreateDraftFromDom();
        state.memberFilterId = memberId || null;
        state.selectedTaskId = null;
        state.artifactPreview = null;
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

    for (const el of root.querySelectorAll("[data-gtb-open-room]")) {
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        const roomId = el.getAttribute("data-gtb-open-room");
        if (roomId && onNavigateRoom) {
          void Promise.resolve(onNavigateRoom(roomId)).catch(() => undefined);
        }
      });
    }

    for (const btn of root.querySelectorAll("[data-gtb-filter]")) {
      btn.addEventListener("click", () => {
        state.filter = btn.getAttribute("data-gtb-filter") || "all";
        state.confirmClearDone = null;
        captureCreateDraftFromDom();
        state.selectedTaskId = null;
        state.artifactPreview = null;
        state.detailDraft = null;
        state.detailDirty = false;
        render();
      });
    }

    root.querySelector("[data-gtb-toggle-auto-failover]")?.addEventListener("click", async () => {
      const nextVal = !state.autoFailoverOnUnavailable;
      try {
        const res = await invoke("settings.apply", { autoFailoverOnUnavailable: nextVal });
        state.autoFailoverOnUnavailable = res?.settings?.autoFailoverOnUnavailable === true;
        render();
        showToast(t(state.autoFailoverOnUnavailable ? "failover.onToast" : "failover.offToast"));
      } catch (error) {
        state.error = t("error.action", {
          message: error instanceof Error ? error.message : String(error),
        });
        render();
      }
    });

    // Role Groups & Member Availability Intervention modal bindings
    for (const btn of root.querySelectorAll("[data-gtb-open-help]")) {
      btn.addEventListener("click", () => {
        state.showMoreMenu = false;
        state.showRoleGroupsModal = false;
        state.handoffModal = null;
        state.showHelpModal = true;
        render();
      });
    }
    root.querySelector("[data-gtb-close-help]")?.addEventListener("click", () => {
      state.showHelpModal = false;
      render();
    });
    root.querySelector("[data-gtb-help-backdrop]")?.addEventListener("click", (e) => {
      if (e.target === e.currentTarget) {
        state.showHelpModal = false;
        render();
      }
    });
    for (const btn of root.querySelectorAll("[data-gtb-help-tab]")) {
      btn.addEventListener("click", () => {
        const nextTab = btn.getAttribute("data-gtb-help-tab") || "quickstart";
        if (HELP_TABS.includes(nextTab)) {
          state.helpTab = nextTab;
          render();
        }
      });
    }

    for (const btn of root.querySelectorAll("[data-gtb-open-role-groups]")) {
      btn.addEventListener("click", () => {
        state.showMoreMenu = false;
        state.showRoleGroupsModal = true;
        state.roleGroupDraft = null;
        state.drainDraft = null;
        render();
      });
    }
    root.querySelector("[data-gtb-close-rg]")?.addEventListener("click", () => {
      state.showRoleGroupsModal = false;
      state.roleGroupDraft = null;
      state.drainDraft = null;
      render();
    });
    root.querySelector("[data-gtb-rg-backdrop]")?.addEventListener("click", (e) => {
      if (e.target === e.currentTarget) {
        state.showRoleGroupsModal = false;
        state.roleGroupDraft = null;
        state.drainDraft = null;
        render();
      }
    });
    root.querySelector("[data-gtb-rg-new]")?.addEventListener("click", () => {
      state.roleGroupDraft = { id: "", name: "", memberIds: [] };
      render();
      root.querySelector("[data-gtb-rg-name]")?.focus();
    });
    for (const btn of root.querySelectorAll("[data-gtb-rg-edit]")) {
      btn.addEventListener("click", () => {
        const gid = btn.getAttribute("data-gtb-rg-edit");
        const found = (state.roleGroups ?? []).find((g) => g.id === gid && !g.implicit);
        if (!found) return;
        state.roleGroupDraft = {
          id: found.id,
          name: found.name,
          memberIds: [...(found.memberIds ?? [])],
        };
        render();
        root.querySelector("[data-gtb-rg-name]")?.focus();
      });
    }
    root.querySelector("[data-gtb-rg-cancel]")?.addEventListener("click", () => {
      state.roleGroupDraft = null;
      render();
    });
    root.querySelector("[data-gtb-rg-add-btn]")?.addEventListener("click", () => {
      if (!state.roleGroupDraft) return;
      const nameEl = root.querySelector("[data-gtb-rg-name]");
      if (nameEl) state.roleGroupDraft.name = nameEl.value;
      const sel = root.querySelector("[data-gtb-rg-add-select]");
      const mid = sel?.value;
      if (!mid || state.roleGroupDraft.memberIds.includes(mid)) return;
      state.roleGroupDraft.memberIds.push(mid);
      render();
    });
    for (const btn of root.querySelectorAll("[data-gtb-rg-move]")) {
      btn.addEventListener("click", () => {
        if (!state.roleGroupDraft) return;
        const nameEl = root.querySelector("[data-gtb-rg-name]");
        if (nameEl) state.roleGroupDraft.name = nameEl.value;
        const [idxStr, deltaStr] = (btn.getAttribute("data-gtb-rg-move") || "").split(":");
        const idx = Number.parseInt(idxStr, 10);
        const delta = Number.parseInt(deltaStr, 10);
        const targetIdx = idx + delta;
        const list = state.roleGroupDraft.memberIds;
        if (targetIdx < 0 || targetIdx >= list.length) return;
        [list[idx], list[targetIdx]] = [list[targetIdx], list[idx]];
        render();
      });
    }
    for (const btn of root.querySelectorAll("[data-gtb-rg-remove-member]")) {
      btn.addEventListener("click", () => {
        if (!state.roleGroupDraft) return;
        const nameEl = root.querySelector("[data-gtb-rg-name]");
        if (nameEl) state.roleGroupDraft.name = nameEl.value;
        const idx = Number.parseInt(btn.getAttribute("data-gtb-rg-remove-member") || "", 10);
        if (Number.isInteger(idx) && idx >= 0) {
          state.roleGroupDraft.memberIds.splice(idx, 1);
          render();
        }
      });
    }
    root.querySelector("[data-gtb-rg-form]")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!state.roleGroupDraft || !state.scopeId) return;
      const nameEl = root.querySelector("[data-gtb-rg-name]");
      const name = (nameEl ? nameEl.value : state.roleGroupDraft.name || "").trim();
      if (!name) return;
      try {
        const res = await invoke("roleGroups.save", {
          scopeId: state.scopeId,
          group: {
            ...(state.roleGroupDraft.id ? { id: state.roleGroupDraft.id } : {}),
            name,
            memberIds: state.roleGroupDraft.memberIds,
          },
        });
        applyMutationResponse(res);
        state.roleGroupDraft = null;
        render();
        showToast(t("roleGroup.savedToast", { name: res.group?.name || name }));
      } catch (error) {
        state.error = actionError(error, t);
        render();
      }
    });
    for (const btn of root.querySelectorAll("[data-gtb-rg-delete]")) {
      btn.addEventListener("click", async () => {
        const gid = btn.getAttribute("data-gtb-rg-delete");
        if (!gid || !state.scopeId) return;
        try {
          const res = await invoke("roleGroups.delete", { scopeId: state.scopeId, groupId: gid });
          applyMutationResponse(res);
          render();
          showToast(t("roleGroup.deletedToast", { name: res.deleted?.name || gid }));
        } catch (error) {
          state.error = actionError(error, t);
          render();
        }
      });
    }

    // Member Availability Override & Batch Drain bindings
    for (const btn of root.querySelectorAll("[data-gtb-member-pause]")) {
      btn.addEventListener("click", async () => {
        const mid = btn.getAttribute("data-gtb-member-pause");
        const member = activeMembers().find((m) => m.memberId === mid);
        if (!mid || !state.scopeId) return;
        try {
          const res = await invoke("member.setAvailability", {
            scopeId: state.scopeId,
            memberId: mid,
            available: false,
            actor: "human",
          });
          applyMutationResponse(res);
          render();
          showToast(t("member.markedUnavailableToast", { name: member?.displayName || mid }));
        } catch (error) {
          state.error = actionError(error, t);
          render();
        }
      });
    }
    for (const btn of root.querySelectorAll("[data-gtb-member-restore]")) {
      btn.addEventListener("click", async () => {
        const mid = btn.getAttribute("data-gtb-member-restore");
        const member = activeMembers().find((m) => m.memberId === mid);
        if (!mid || !state.scopeId) return;
        try {
          const res = await invoke("member.setAvailability", {
            scopeId: state.scopeId,
            memberId: mid,
            available: true,
            actor: "human",
          });
          applyMutationResponse(res);
          render();
          showToast(t("member.restoredAvailableToast", { name: member?.displayName || mid }));
        } catch (error) {
          state.error = actionError(error, t);
          render();
        }
      });
    }
    for (const btn of root.querySelectorAll("[data-gtb-member-drain-open]")) {
      btn.addEventListener("click", () => {
        const mid = btn.getAttribute("data-gtb-member-drain-open");
        state.drainDraft = state.drainDraft?.memberId === mid ? null : { memberId: mid, reason: "" };
        render();
        root.querySelector("[data-gtb-drain-reason]")?.focus();
      });
    }
    root.querySelector("[data-gtb-drain-cancel]")?.addEventListener("click", () => {
      state.drainDraft = null;
      render();
    });
    const executeDrain = async (mid, actionMode) => {
      if (!mid || !state.scopeId) return;
      const reasonEl = root.querySelector("[data-gtb-drain-reason]");
      const reason = reasonEl ? reasonEl.value.trim() : state.drainDraft?.reason || "";
      try {
        const res = await invoke("member.drain", {
          scopeId: state.scopeId,
          memberId: mid,
          reason: reason || null,
          action: actionMode,
          actor: "human",
          locale: state.locale,
        });
        applyMutationResponse(res);
        state.drainDraft = null;
        render();
        const skippedCount = res.skipped?.length ?? 0;
        showToast(
          t("member.drainedToast", {
            name: res.memberName || mid,
            done: res.handedOff?.length ?? 0,
            skipped: skippedCount > 0 ? t("member.drainedSkippedSuffix", { count: skippedCount }) : "",
          }),
        );
      } catch (error) {
        state.error = actionError(error, t);
        render();
      }
    };
    root.querySelector("[data-gtb-drain-form]")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const mid = e.currentTarget.getAttribute("data-gtb-drain-form");
      void executeDrain(mid, "wake");
    });
    for (const btn of root.querySelectorAll("[data-gtb-drain-queue]")) {
      btn.addEventListener("click", () => {
        const mid = btn.getAttribute("data-gtb-drain-queue");
        void executeDrain(mid, "queue");
      });
    }

    // Structured Handoff Modal bindings
    for (const btn of root.querySelectorAll("[data-gtb-open-handoff]")) {
      btn.addEventListener("click", () => {
        const taskId = btn.getAttribute("data-gtb-open-handoff");
        const task = state.board.tasks.find((item) => item.id === taskId);
        if (!task) return;
        const candidates = buildHandoffCandidates(task);
        state.handoffModal = {
          taskId,
          toMemberId: candidates[0]?.member.memberId ?? "",
          note: "",
          busy: false,
        };
        state.showRoleGroupsModal = false;
        render();
      });
    }
    root.querySelector("[data-gtb-close-handoff]")?.addEventListener("click", () => {
      state.handoffModal = null;
      render();
    });
    root.querySelector("[data-gtb-handoff-backdrop]")?.addEventListener("click", (e) => {
      if (e.target === e.currentTarget) {
        state.handoffModal = null;
        render();
      }
    });
    root.querySelector("[data-gtb-handoff-target]")?.addEventListener("change", (e) => {
      if (!state.handoffModal) return;
      const noteEl = root.querySelector("[data-gtb-handoff-note]");
      if (noteEl) state.handoffModal.note = noteEl.value;
      state.handoffModal.toMemberId = e.target.value;
      render();
    });
    const submitHandoff = async (actionMode) => {
      const modal = state.handoffModal;
      if (!modal || modal.busy || !state.scopeId) return;
      const targetEl = root.querySelector("[data-gtb-handoff-target]");
      const noteEl = root.querySelector("[data-gtb-handoff-note]");
      const toMemberId = targetEl ? targetEl.value : modal.toMemberId;
      const note = noteEl ? noteEl.value.trim() : modal.note || "";
      if (!toMemberId) return;
      modal.toMemberId = toMemberId;
      modal.note = note;
      modal.busy = true;
      render();
      try {
        const res = await invoke("task.handoff", {
          scopeId: state.scopeId,
          taskId: modal.taskId,
          toMemberId,
          note: note || null,
          action: actionMode,
          actor: "human",
          locale: state.locale,
        });
        applyMutationResponse(res);
        state.handoffModal = null;
        if (state.selectedTaskId === modal.taskId && res.task && !state.detailDirty) {
          initDetailDraft(res.task);
        }
        render();
        const shortId = res.task?.shortId ?? "?";
        const name = res.toName || "";
        if (res.wake?.blockedByLocalCli && res.wake?.handoffPrompt) {
          const promptText = res.wake.handoffPrompt;
          showToast(t("handoff.doneCopyToast", { shortId, name }), {
            actionLabel: t("handoff.copyPrompt"),
            onAction: async () => {
              const ok = await copyToClipboard(promptText);
              showToast(ok ? t("header.copied") : t("header.copyFailed"));
            },
          });
        } else if (res.wake?.backgroundStarted) {
          showToast(t("handoff.doneBgToast", { shortId, name }));
        } else if (res.wake?.sent) {
          showToast(t("handoff.doneWakeToast", { shortId, name }));
        } else {
          showToast(t("handoff.doneQueueToast", { shortId, name }));
        }
      } catch (error) {
        if (state.handoffModal) state.handoffModal.busy = false;
        state.error = actionError(error, t);
        render();
      }
    };
    root.querySelector("[data-gtb-handoff-form]")?.addEventListener("submit", (e) => {
      e.preventDefault();
      void submitHandoff("wake");
    });
    for (const btn of root.querySelectorAll('[data-gtb-handoff-submit="queue"], [data-gtb-handoff-submit="background"]')) {
      btn.addEventListener("click", () => {
        const mode = btn.getAttribute("data-gtb-handoff-submit");
        void submitHandoff(mode);
      });
    }

    root.querySelector("[data-gtb-set-collab-manual]")?.addEventListener("click", async () => {
      if (!state.autoDispatchOnIdle && !state.backgroundDelegation) return;
      try {
        const res = await invoke("settings.apply", {
          autoDispatchOnIdle: false,
          backgroundDelegation: false,
        });
        const wasAuto = state.autoDispatchOnIdle;
        state.autoDispatchOnIdle = res?.settings?.autoDispatchOnIdle === true;
        state.backgroundDelegation = res?.settings?.backgroundDelegation === true;
        if (res?.dispatcher) state.dispatcher = res.dispatcher;
        state.createDraft.notifyGroup = false;
        if (state.filter === "queued") state.filter = "all";
        render();
        showToast(t("collab.modeManualToast"));
        if (wasAuto !== state.autoDispatchOnIdle && typeof onAutoCollabChange === "function") {
          onAutoCollabChange(state.autoDispatchOnIdle);
        }
      } catch (error) {
        state.error = t("error.action", {
          message: error instanceof Error ? error.message : String(error),
        });
        render();
      }
    });

    root.querySelector("[data-gtb-toggle-background]")?.addEventListener("click", async () => {
      const nextVal = !state.backgroundDelegation;
      try {
        const res = await invoke("settings.apply", { backgroundDelegation: nextVal });
        const wasAuto = state.autoDispatchOnIdle;
        state.backgroundDelegation = res?.settings?.backgroundDelegation === true;
        state.autoDispatchOnIdle = res?.settings?.autoDispatchOnIdle === true;
        if (!state.autoDispatchOnIdle) {
          state.createDraft.notifyGroup = false;
          if (state.filter === "queued") state.filter = "all";
        }
        render();
        showToast(t(state.backgroundDelegation ? "bg.onToast" : "bg.offToast"));
        if (wasAuto !== state.autoDispatchOnIdle && typeof onAutoCollabChange === "function") {
          onAutoCollabChange(state.autoDispatchOnIdle);
        }
      } catch (error) {
        state.error = t("error.action", {
          message: error instanceof Error ? error.message : String(error),
        });
        render();
      }
    });

    const runBackgroundAction = async (taskId, action, readOnly = false) => {
      try {
        const res = await invoke("task.delegate", {
          scopeId: state.scopeId,
          taskId,
          action,
          readOnly,
          locale: state.locale,
        });
        if (!applyMutationResponse(res)) return;
        if (state.selectedTaskId === taskId && res.task && !state.detailDirty) initDetailDraft(res.task);
        render();
        showToast(
          t(action === "cancel" ? "bg.stoppedToast" : "bg.startedToast", { shortId: res.task?.shortId ?? "?" }),
        );
      } catch (error) {
        if (state.selectedTaskId) captureDetailDraftFromDom();
        state.error = t("error.action", {
          message: error instanceof Error ? error.message : String(error),
        });
        render();
      }
    };
    for (const btn of root.querySelectorAll("[data-gtb-background-start]")) {
      btn.addEventListener("click", () => {
        btn.disabled = true;
        void runBackgroundAction(
          btn.getAttribute("data-gtb-background-start"),
          "start",
          btn.hasAttribute("data-gtb-read-only"),
        );
      });
    }
    for (const btn of root.querySelectorAll("[data-gtb-background-stop]")) {
      btn.addEventListener("click", () => {
        btn.disabled = true;
        void runBackgroundAction(btn.getAttribute("data-gtb-background-stop"), "cancel");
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
        state.backgroundDelegation = res?.settings?.backgroundDelegation === true;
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
        state.artifactPreview = null;
        state.showMoreMenu = false;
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
      const request = ++messageSeq;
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
          if (disposed || request !== messageSeq) return;
          state.recentMessages = Array.isArray(res?.messages) ? res.messages : [];
        } catch {
          if (disposed || request !== messageSeq) return;
          state.recentMessages = [];
        } finally {
          if (request === messageSeq) state.recentMessagesLoading = false;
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
      const roleGroupId = state.createDraft.roleGroupId || undefined;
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
          roleGroupId,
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
        if (!applyMutationResponse(res)) return;
        state.showCreateOptions = false;
        state.showRecentMessages = false;
        state.pickedSourceMessageSeq = null;
        state.pickedAttachments = [];
        resetCreateDraft();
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
        const task = state.board.tasks.find((item) => item.id === taskId);
        if (!task || !state.scopeId) return;
        const prevStatus = task?.status ?? null;
        const nextStatus = sel.value;
        sel.disabled = true;
        try {
          const res = await invoke("task.update", {
            scopeId: state.scopeId,
            taskId,
            patch: { status: nextStatus, actor: "human", expectedRevision: task.revision },
          });
          if (!applyMutationResponse(res)) return;
          render();
          const undoOpts =
            prevStatus && prevStatus !== nextStatus && task
              ? {
                  actionLabel: t("toast.undo"),
                  onAction: () => restoreTaskStatus(taskId, task.shortId, prevStatus, res.task.revision),
                }
              : null;
          if (Array.isArray(res.newlyUnblocked) && res.newlyUnblocked.length > 0) {
            const labels = res.newlyUnblocked.map((u) => `#${u.shortId}`).join(", ");
            showToast(t("card.unblockedToast", { tasks: labels }), undoOpts);
          } else if (undoOpts) {
            showToast(
              t("toast.statusChanged", { shortId: task.shortId, status: t(`status.${nextStatus}`) }),
              undoOpts,
            );
          }
        } catch (error) {
          state.error = actionError(error, t);
          render();
        }
      });
    }

    root.querySelector("[data-gtb-reset-filters]")?.addEventListener("click", () => {
      captureCreateDraftFromDom();
      state.query = "";
      state.filter = "all";
      state.memberFilterId = null;
      lastListScrollTop = 0;
      render();
    });

    for (const btn of root.querySelectorAll("[data-gtb-toggle-needs]")) {
      btn.addEventListener("click", async () => {
        const taskId = btn.getAttribute("data-gtb-toggle-needs");
        const task = state.board.tasks.find((item) => item.id === taskId);
        if (!task || !state.scopeId) return;
        btn.disabled = true;
        try {
          const res = await invoke("task.update", {
            scopeId: state.scopeId,
            taskId,
            patch: { needsHuman: !task.needsHuman, actor: "human", expectedRevision: task.revision },
          });
          if (!applyMutationResponse(res)) return;
          render();
        } catch (error) {
          state.error = actionError(error, t);
          render();
        }
      });
    }

    for (const btn of root.querySelectorAll("[data-gtb-open-detail]")) {
      btn.addEventListener("click", () => {
        const nextId = btn.getAttribute("data-gtb-open-detail");
        const task = state.board.tasks.find((item) => item.id === nextId) ?? null;
        state.artifactPreview = null;
        state.selectedTaskId = nextId;
        initDetailDraft(task);
        state.detailMode = "edit";
        state.detailDirty = false;
        state.confirmDeleteTaskId = null;
        render();
      });
    }

    for (const btn of root.querySelectorAll("[data-gtb-preview-artifact]")) {
      btn.addEventListener("click", () => {
        const spec = btn.getAttribute("data-gtb-preview-artifact") || "";
        const sep = spec.lastIndexOf("|");
        if (sep <= 0) return;
        const taskId = spec.slice(0, sep);
        const idx = Number.parseInt(spec.slice(sep + 1), 10) || 0;
        const fromDetail = btn.getAttribute("data-gtb-preview-from") === "detail";
        if (fromDetail) {
          captureDetailDraftFromDom();
        }
        void openArtifactPreview(taskId, idx, { fromDetail });
      });
    }

    root.querySelector("[data-gtb-viewer-close]")?.addEventListener("click", () => {
      state.artifactPreview = null;
      render();
    });

    for (const btn of root.querySelectorAll("[data-gtb-viewer-tab]")) {
      btn.addEventListener("click", () => {
        const pv = state.artifactPreview;
        if (!pv) return;
        const idx = Number.parseInt(btn.getAttribute("data-gtb-viewer-tab") || "0", 10) || 0;
        void openArtifactPreview(pv.taskId, idx, { fromDetail: pv.fromDetail });
      });
    }

    for (const btn of root.querySelectorAll("[data-gtb-viewer-step]")) {
      btn.addEventListener("click", () => {
        const pv = state.artifactPreview;
        if (!pv) return;
        const delta = Number.parseInt(btn.getAttribute("data-gtb-viewer-step") || "0", 10) || 0;
        void openArtifactPreview(pv.taskId, pv.index + delta, { fromDetail: pv.fromDetail });
      });
    }

    for (const btn of root.querySelectorAll("[data-gtb-viewer-md-mode]")) {
      btn.addEventListener("click", () => {
        if (!state.artifactPreview) return;
        state.artifactPreview.mdRaw = btn.getAttribute("data-gtb-viewer-md-mode") === "raw";
        render();
      });
    }

    for (const el of root.querySelectorAll("[data-gtb-viewer-zoom]")) {
      el.addEventListener("click", () => {
        if (!state.artifactPreview) return;
        state.artifactPreview.imageZoom = !state.artifactPreview.imageZoom;
        render();
      });
    }

    for (const btn of root.querySelectorAll("[data-gtb-viewer-entry]")) {
      btn.addEventListener("click", () => {
        const pv = state.artifactPreview;
        const entryPath = btn.getAttribute("data-gtb-viewer-entry");
        const entryLabel = btn.getAttribute("data-gtb-viewer-entry-label") || null;
        if (!pv || !entryPath) return;
        void openArtifactPreview(pv.taskId, pv.index, {
          fromDetail: pv.fromDetail,
          overridePath: entryPath,
          overrideLabel: entryLabel,
        });
      });
    }

    root.querySelector("[data-gtb-viewer-up]")?.addEventListener("click", () => {
      const pv = state.artifactPreview;
      if (!pv) return;
      void openArtifactPreview(pv.taskId, pv.index, { fromDetail: pv.fromDetail });
    });

    for (const btn of root.querySelectorAll("[data-gtb-jump-short]")) {
      btn.addEventListener("click", () => {
        const shortId = Number.parseInt(btn.getAttribute("data-gtb-jump-short") || "", 10);
        const target = state.board.tasks.find((item) => item.shortId === shortId);
        if (target) {
          state.artifactPreview = null;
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
          if (!applyMutationResponse(res)) return;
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
        const prevStatus = task.status;
        btn.disabled = true;
        try {
          const res = await invoke("task.update", {
            scopeId: state.scopeId,
            taskId,
            patch: { status: "in_progress", actor: "human", expectedRevision: task.revision },
          });
          if (!applyMutationResponse(res)) return;
          render();
          showToast(
            t("queue.claimedToast", { shortId: task.shortId }),
            prevStatus && prevStatus !== "in_progress"
              ? {
                  actionLabel: t("toast.undo"),
                  onAction: () => restoreTaskStatus(taskId, task.shortId, prevStatus, res.task.revision),
                }
              : null,
          );
        } catch (error) {
          state.error = actionError(error, t);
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
        sel.disabled = true;
        state.reassigningTaskId = null;
        try {
          const res = await invoke("task.update", {
            scopeId: state.scopeId,
            taskId,
            patch: { assignee: val || null, actor: "human", expectedRevision: task.revision },
          });
          if (!applyMutationResponse(res)) return;
          render();
          if (res.task?.assignee) {
            showToast(t("queue.reassignedToast", { shortId: task.shortId, target: res.task.assignee }));
          } else {
            showToast(t("queue.unassignedToast", { shortId: task.shortId }));
          }
        } catch (error) {
          state.error = actionError(error, t);
          render();
        }
      });
    }

    for (const btn of root.querySelectorAll("[data-gtb-send-followup]")) {
      btn.addEventListener("click", async () => {
        const taskId = btn.getAttribute("data-gtb-send-followup");
        if (!taskId || !state.scopeId) return;
        btn.disabled = true;
        try {
          const res = await invoke("group.postFollowUp", {
            scopeId: state.scopeId,
            taskId,
            locale: state.locale,
          });
          if (res?.blockedByLocalCli) {
            if (res.bridge) state.bridge = res.bridge;
            state.error = t("hud.localCliPostBlockedHint");
            render();
            return;
          }
          if (res?.board) {
            if (!applyMutationResponse(res)) return;
            render();
          } else {
            btn.disabled = false;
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
        btn.disabled = true;
        try {
          const res = await invoke("group.postFollowUp", {
            scopeId: state.scopeId,
            taskId,
            targetMode: "leader",
            locale: state.locale,
          });
          btn.disabled = false;
          if (res?.blockedByLocalCli) {
            if (res.bridge) state.bridge = res.bridge;
            state.error = t("hud.localCliPostBlockedHint");
            render();
            return;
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
        const task = state.board.tasks.find((item) => item.id === taskId);
        if (!task || !state.scopeId) return;
        if (state.confirmDeleteTaskId !== taskId) {
          if (state.selectedTaskId) {
            captureDetailDraftFromDom();
          }
          state.confirmDeleteTaskId = taskId;
          state.confirmClearDone = null;
          render();
          armConfirmReset();
          return;
        }
        state.confirmDeleteTaskId = null;
        try {
          const res = await invoke("task.delete", {
            scopeId: state.scopeId,
            taskId,
            expectedRevision: state.detailDraft?.taskId === taskId ? state.detailDraft.revision : task.revision,
          });
          if (!applyMutationResponse(res)) return;
          if (state.selectedTaskId === taskId) {
            state.selectedTaskId = null;
            state.detailDraft = null;
            state.detailDirty = false;
          }
          if (state.artifactPreview?.taskId === taskId) {
            state.artifactPreview = null;
          }
          render();
        } catch (error) {
          state.error = actionError(error, t);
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
        await updateArtifacts(task, { addArtifacts: [raw] });
      });
    }

    root.querySelector("[data-gtb-copy-draft]")?.addEventListener("click", async () => {
      captureDetailDraftFromDom();
      const { title, status, priority, assignee, needsHuman, blockedByItems, progressNote, detail } = state.detailDraft;
      const text = JSON.stringify({ title, status, priority, assignee, needsHuman, blockedBy: parseBlockedByRows(blockedByItems), progressNote, detail }, null, 2);
      showToast(t(await copyToClipboard(text) ? "header.copied" : "header.copyFailed"));
    });
    root.querySelector("[data-gtb-discard-draft]")?.addEventListener("click", () => {
      void loadBoard({ discardDraft: true });
    });

    const detailForm = root.querySelector("[data-gtb-detail-form]");
    if (detailForm) {
      const markEdited = () => {
        state.detailDirty = true;
        captureDetailDraftFromDom();
      };
      detailForm.addEventListener("input", markEdited);
      detailForm.addEventListener("change", markEdited);
      detailForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const task = state.board.tasks.find((item) => item.id === state.selectedTaskId);
        if (!task || !state.scopeId) return;
        captureDetailDraftFromDom();
        const draft = state.detailDraft;
        if (!draft || draft.saving || draft.conflict) return;
        const title = (draft?.title ?? task.title).trim() || task.title;
        const status = draft?.status ?? task.status;
        const priority = draft?.priority ?? task.priority ?? "normal";
        const assigneeVal = draft?.assigneeMemberId || draft?.assignee || "";
        const blockedBy = parseBlockedByRows(draft?.blockedByItems ?? [], task.shortId);
        const needsHuman = draft?.needsHuman === true;
        const progressNote = draft?.progressNote ?? "";
        const detail = draft?.detail ?? "";
        const saveBtn = root.querySelector("[data-gtb-detail-save]");
        draft.saving = true;
        if (saveBtn) {
          saveBtn.disabled = true;
          saveBtn.textContent = t("detail.saving");
        }
        detailForm.inert = true;
        try {
          const res = await invoke("task.update", {
            scopeId: state.scopeId,
            taskId: task.id,
            patch: {
              expectedRevision: draft.revision,
              title,
              status,
              priority,
              blockedBy,
              assignee: assigneeVal || null,
              roleGroupId: draft?.roleGroupId || null,
              needsHuman,
              progressNote: progressNote.trim() || null,
              detail: detail.trim() || null,
              actor: "human",
            },
          });
          draft.saving = false;
          if (state.detailDraft !== draft) return;
          if (!applyMutationResponse(res)) {
            handleDetailError(new Error("TASK_CONFLICT:"), draft);
            return;
          }
          state.detailDirty = false;
          initDetailDraft(res.task);
          render();
          if (Array.isArray(res.newlyUnblocked) && res.newlyUnblocked.length > 0) {
            const labels = res.newlyUnblocked.map((u) => `#${u.shortId}`).join(", ");
            showToast(t("card.unblockedToast", { tasks: labels }));
          } else {
            showToast(t("detail.saved"));
          }
        } catch (error) {
          draft.saving = false;
          handleDetailError(error, draft);
        }
      });
    }

    root.querySelector("[data-gtb-artifact-form]")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const task = state.board.tasks.find((item) => item.id === state.selectedTaskId);
      const input = root.querySelector("[data-gtb-artifact-input]");
      const raw = input?.value.trim() ?? "";
      if (!task || !raw || !state.scopeId) return;
      await updateArtifacts(task, { addArtifacts: [raw] });
    });

    for (const btn of root.querySelectorAll("[data-gtb-copy-path]")) {
      btn.addEventListener("click", async () => {
        const p = btn.getAttribute("data-gtb-copy-path") ?? "";
        const ok = await copyToClipboard(p);
        showToast(ok ? t("header.copied") : t("header.copyFailed"));
      });
    }

    for (const btn of root.querySelectorAll("[data-gtb-push-artifact]")) {
      btn.addEventListener("click", () => {
        const spec = btn.getAttribute("data-gtb-push-artifact") || "";
        const sep = spec.lastIndexOf("|");
        if (sep <= 0) return;
        const taskId = spec.slice(0, sep);
        const idx = Number.parseInt(spec.slice(sep + 1), 10) || 0;
        const task = state.board.tasks.find((item) => item.id === taskId) ?? null;
        const artifact = task?.artifacts?.[idx] ?? null;
        if (!task || !artifact) return;
        void pushToHostArtifacts({
          taskId: task.id,
          mode: "artifact",
          path: artifact.path,
          label: artifact.label ?? null,
        });
      });
    }

    for (const btn of root.querySelectorAll("[data-gtb-push-summary]")) {
      btn.addEventListener("click", () => {
        const taskId = btn.getAttribute("data-gtb-push-summary");
        if (!taskId) return;
        void pushToHostArtifacts({ taskId, mode: "summary" });
      });
    }

    for (const btn of root.querySelectorAll("[data-gtb-remove-artifact]")) {
      btn.addEventListener("click", async () => {
        const p = btn.getAttribute("data-gtb-remove-artifact") ?? "";
        const task = state.board.tasks.find((item) => item.id === state.selectedTaskId);
        if (!task || !p || !state.scopeId) return;
        await updateArtifacts(task, { removeArtifactPaths: [p] });
      });
    }
  }

  const onVisibilityChange = () => {
    if (!disposed && document.visibilityState === "visible") {
      void loadBoard({ silent: true });
    }
  };
  document.addEventListener("visibilitychange", onVisibilityChange);

  const onDocumentKeyDown = (e) => {
    if (disposed || e.defaultPrevented || e.isComposing) return;
    const active = root.getRootNode?.()?.activeElement ?? document.activeElement;
    const isInsideRoot = Boolean(active && root.contains(active));
    const activeTag = active?.tagName?.toUpperCase() || "";
    const isTyping = activeTag === "INPUT" || activeTag === "TEXTAREA" || activeTag === "SELECT" || active?.isContentEditable;

    // Cmd/Ctrl + Enter inside detail form submits changes immediately
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && isInsideRoot) {
      const detailForm = active?.closest?.("[data-gtb-detail-form]");
      if (detailForm) {
        e.preventDefault();
        if (typeof detailForm.requestSubmit === "function") {
          detailForm.requestSubmit();
        } else {
          detailForm.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
        }
        return;
      }
    }

    // Artifact viewer: ArrowLeft / ArrowRight to switch artifacts
    if (state.artifactPreview && !isTyping && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const pv = state.artifactPreview;
      if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && !pv.overridePath) {
        const task = state.board.tasks.find((item) => item.id === pv.taskId) ?? null;
        const total = Array.isArray(task?.artifacts) ? task.artifacts.length : 0;
        if (total > 1) {
          const delta = e.key === "ArrowLeft" ? -1 : 1;
          const nextIdx = pv.index + delta;
          if (nextIdx >= 0 && nextIdx < total) {
            e.preventDefault();
            void openArtifactPreview(pv.taskId, nextIdx, { fromDetail: pv.fromDetail });
          }
          return;
        }
      }
    }

    if (e.key !== "Escape") return;

    const consumeEscape = () => {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation?.();
    };

    if (state.showHelpModal) {
      consumeEscape();
      state.showHelpModal = false;
      render();
      return;
    }

    if (state.handoffModal) {
      consumeEscape();
      state.handoffModal = null;
      render();
      return;
    }

    if (state.showRoleGroupsModal) {
      consumeEscape();
      state.showRoleGroupsModal = false;
      state.roleGroupDraft = null;
      state.drainDraft = null;
      render();
      return;
    }

    if (state.showMoreMenu) {
      consumeEscape();
      state.showMoreMenu = false;
      render();
      root.querySelector("[data-gtb-more-toggle]")?.focus();
      return;
    }

    if (state.artifactPreview) {
      consumeEscape();
      const pv = state.artifactPreview;
      if (pv.overridePath) {
        void openArtifactPreview(pv.taskId, pv.index, { fromDetail: pv.fromDetail });
      } else {
        state.artifactPreview = null;
        render();
      }
      return;
    }

    if (state.reassigningTaskId) {
      consumeEscape();
      state.reassigningTaskId = null;
      render();
      return;
    }

    if (state.selectedTaskId && (isInsideRoot || !isTyping)) {
      consumeEscape();
      if (isInsideRoot && isTyping && state.detailDirty) {
        active?.blur?.();
        return;
      }
      state.selectedTaskId = null;
      state.detailDraft = null;
      state.detailDirty = false;
      state.confirmDeleteTaskId = null;
      render();
    }
  };
  const ownerDoc = root.ownerDocument || document;
  // Use capture phase so Escape closes inner menus/previews/detail drawers before CodexHost v0.49+ dismisses standalone main panels.
  ownerDoc.addEventListener("keydown", onDocumentKeyDown, true);

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    signal?.removeEventListener("abort", dispose);
    if (pollTimer) clearInterval(pollTimer);
    if (toastTimer) clearTimeout(toastTimer);
    if (confirmTimer) clearTimeout(confirmTimer);
    if (removeDocClickListener) {
      removeDocClickListener();
      removeDocClickListener = null;
    }
    document.removeEventListener("visibilitychange", onVisibilityChange);
    ownerDoc.removeEventListener("keydown", onDocumentKeyDown, true);
    root.replaceChildren();
  };

  if (signal?.aborted) {
    dispose();
  } else {
    signal?.addEventListener("abort", dispose, { once: true });
    void loadBoard();
  }

  return {
    setScope(nextScopeId, options = null) {
      const nextTask =
        options && typeof options === "object" && (options.taskId ?? options.task)
          ? String(options.taskId ?? options.task).trim() || null
          : null;
      if (nextScopeId === state.scopeId && nextTask) {
        this.selectTask(nextTask);
        return;
      }
      state.scopeId = nextScopeId;
      state.manualScopeOverride = true;
      state.memberFilterId = null;
      state.selectedTaskId = null;
      state.artifactPreview = null;
      state.showMoreMenu = false;
      state.detailDraft = null;
      state.detailDirty = false;
      pendingSelectTaskSelector = nextTask;
      lastListScrollTop = 0;
      resetCreateDraft();
      void loadBoard();
    },
    selectTask(taskSelector) {
      const normalized =
        taskSelector !== null && taskSelector !== undefined ? String(taskSelector).trim() : "";
      if (!normalized) return false;
      const found = findTaskBySelector(state.board.tasks, normalized);
      if (found) {
        if (state.detailDirty && state.selectedTaskId && state.selectedTaskId !== found.id) {
          return false;
        }
        pendingSelectTaskSelector = null;
        state.selectedTaskId = found.id;
        state.detailDirty = false;
        state.artifactPreview = null;
        state.showMoreMenu = false;
        initDetailDraft(found);
        render();
        return true;
      }
      pendingSelectTaskSelector = normalized;
      if (!state.loading) {
        void loadBoard({ silent: true });
      }
      return false;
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
        state.scopeId = resolvedScope;
        state.memberFilterId = null;
        state.selectedTaskId = null;
        state.artifactPreview = null;
        state.showMoreMenu = false;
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
          state.artifactPreview = null;
          state.showMoreMenu = false;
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
    refresh(options = null) {
      const silent = Boolean(options && typeof options === "object" && options.silent === true);
      void loadBoard({ silent });
    },
    dispose,
  };
}
