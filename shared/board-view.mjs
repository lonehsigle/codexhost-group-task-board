import {
  buildFollowUpPrompt,
  buildGroupMemoryProtocol,
  copyToClipboard,
  escapeHtml,
  formatRelativeTime,
  renderSafeMarkdown,
} from "./format.mjs";
import { createTranslator } from "./i18n.mjs";

const STATUS_ORDER = ["todo", "in_progress", "blocked", "done", "cancelled"];
const FILTERS = ["all", "needsHuman", "active", "todo", "done"];

function filterTasks(tasks, filter) {
  if (filter === "needsHuman") {
    return tasks.filter(
      (t) => t.needsHuman && t.status !== "done" && t.status !== "cancelled",
    );
  }
  if (filter === "active") {
    return tasks.filter((t) => t.status === "in_progress" || t.status === "blocked");
  }
  if (filter === "todo") {
    return tasks.filter((t) => t.status === "todo");
  }
  if (filter === "done") {
    return tasks.filter((t) => t.status === "done" || t.status === "cancelled");
  }
  return tasks;
}

function sortTasks(tasks) {
  const rank = (t) => {
    if (t.status === "done") return 4;
    if (t.status === "cancelled") return 5;
    if (t.needsHuman) return 0;
    if (t.status === "blocked") return 1;
    if (t.status === "in_progress") return 2;
    return 3;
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
}) {
  const state = {
    locale: getLocale(),
    mode: "group",
    scopeId: initialScopeId,
    sessionId: initialSessionId,
    manualScopeOverride: Boolean(initialScopeId),
    room: null,
    rooms: [],
    board: { scopeId: initialScopeId ?? "", boardVersion: 0, tasks: [] },
    counts: { total: 0, open: 0, todo: 0, inProgress: 0, blocked: 0, done: 0, needsHuman: 0 },
    brief: "",
    mcp: { running: false, port: null, url: null, error: null },
    pollIntervalSec: 2,
    filter: "all",
    showCreateOptions: false,
    selectedTaskId: null,
    detailMode: "edit",
    detailDirty: false,
    pendingExternalVersion: null,
    loading: true,
    busy: false,
    toast: null,
    error: null,
  };

  let toastTimer = null;
  let pollTimer = null;
  let disposed = false;

  const t = (key, vars) => createTranslator(state.locale)(key, vars);

  function showToast(message) {
    state.toast = message;
    renderToastOnly();
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      state.toast = null;
      renderToastOnly();
    }, 2200);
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

  function isUserEditing() {
    const active = root.getRootNode?.()?.activeElement ?? document.activeElement;
    if (active && root.contains(active)) {
      const tag = active.tagName?.toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
        // Allow refresh if the quick-add input is completely empty and unfocused options are closed.
        if (active.hasAttribute("data-gtb-quick-title") && !active.value.trim()) {
          return false;
        }
        return true;
      }
    }
    return state.detailDirty;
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
        ...(!state.manualScopeOverride && state.sessionId ? { sessionId: state.sessionId } : {}),
      });
      if (disposed) return;
      const incomingVersion = payload?.board?.boardVersion ?? 0;
      const sameScope = payload?.scopeId === state.scopeId;
      if (
        silent &&
        sameScope &&
        incomingVersion === state.board.boardVersion &&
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
      state.room = payload.room ?? null;
      state.rooms = Array.isArray(payload.rooms) ? payload.rooms : [];
      state.board = payload.board ?? { scopeId: state.scopeId, boardVersion: 0, tasks: [] };
      state.counts = payload.counts ?? state.counts;
      state.brief = payload.brief ?? "";
      state.mcp = payload.mcp ?? state.mcp;
      state.pollIntervalSec = payload.pollIntervalSec ?? state.pollIntervalSec;
      state.pendingExternalVersion = null;
      state.loading = false;
      state.error = null;
      if (
        state.selectedTaskId &&
        !state.board.tasks.some((item) => item.id === state.selectedTaskId)
      ) {
        state.selectedTaskId = null;
        state.detailDirty = false;
      }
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
    return (state.room?.members ?? []).filter((m) => m.status !== "removed");
  }

  function renderMemberOptions(selectedValue) {
    const members = activeMembers();
    const opts = [`<option value="">${escapeHtml(t("new.unassigned"))}</option>`];
    let matched = !selectedValue;
    for (const m of members) {
      const val = `@${m.handle}`;
      const isSelected =
        selectedValue &&
        (selectedValue === val ||
          selectedValue === m.memberId ||
          selectedValue.toLowerCase() === m.handle.toLowerCase());
      if (isSelected) matched = true;
      opts.push(
        `<option value="${escapeHtml(val)}"${isSelected ? " selected" : ""}>${escapeHtml(
          m.displayName !== m.handle ? `${m.displayName} (@${m.handle})` : `@${m.handle}`,
        )}</option>`,
      );
    }
    if (!matched && selectedValue) {
      opts.push(
        `<option value="${escapeHtml(selectedValue)}" selected>${escapeHtml(selectedValue)}</option>`,
      );
    }
    return opts.join("");
  }

  function renderDetailView(task) {
    const statusOpts = STATUS_ORDER.map(
      (st) =>
        `<option value="${st}"${task.status === st ? " selected" : ""}>${escapeHtml(t(`status.${st}`))}</option>`,
    ).join("");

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

    return `
      <div class="gtb-detail" data-gtb-detail-pane>
        <div class="gtb-detail-top">
          <button type="button" class="gtb-btn-ghost" data-gtb-detail-back>← ${escapeHtml(t("detail.back"))}</button>
          <span class="gtb-short-id">#${task.shortId}</span>
          <span class="gtb-muted gtb-detail-meta">${escapeHtml(formatRelativeTime(task.updatedAt, t))}</span>
          <button type="button" class="gtb-btn-ghost gtb-danger-text" data-gtb-delete="${escapeHtml(task.id)}" data-gtb-short="${task.shortId}">${escapeHtml(t("card.delete"))}</button>
        </div>

        <form class="gtb-detail-form" data-gtb-detail-form>
          <label class="gtb-field">
            <span>${escapeHtml(t("detail.titleLabel"))}</span>
            <input type="text" class="gtb-input" data-gtb-detail-title value="${escapeHtml(task.title)}" maxlength="200" required />
          </label>

          <div class="gtb-detail-grid">
            <label class="gtb-field">
              <span>${escapeHtml(t("detail.statusLabel"))}</span>
              <select class="gtb-select" data-gtb-detail-status>${statusOpts}</select>
            </label>
            <label class="gtb-field">
              <span>${escapeHtml(t("detail.assigneeLabel"))}</span>
              <select class="gtb-select" data-gtb-detail-assignee>${renderMemberOptions(task.assignee)}</select>
            </label>
          </div>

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
            <button type="button" class="gtb-btn-secondary" data-gtb-followup="${escapeHtml(task.id)}">${escapeHtml(t("card.followUp"))}</button>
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

  function renderTaskCard(task) {
    const isActiveNeedsHuman =
      task.needsHuman && task.status !== "done" && task.status !== "cancelled";
    const statusOptions = STATUS_ORDER.map(
      (st) =>
        `<option value="${st}"${task.status === st ? " selected" : ""}>${escapeHtml(t(`status.${st}`))}</option>`,
    ).join("");
    const handoffText = task.assignee
      ? task.assignedBy && task.assignedBy !== task.assignee
        ? t("card.handoff", { assigner: task.assignedBy, assignee: task.assignee })
        : task.assignee
      : t("new.unassigned");

    return `
      <article class="gtb-card gtb-status-${escapeHtml(task.status)}${isActiveNeedsHuman ? " is-needs-human" : ""}" data-gtb-task-id="${escapeHtml(task.id)}">
        <div class="gtb-card-top">
          <span class="gtb-short-id">#${task.shortId}</span>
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
          <span class="gtb-meta-chip">${escapeHtml(handoffText)}</span>
          ${task.sourceMessageSeq ? `<span class="gtb-meta-chip">${escapeHtml(t("card.sourceSeq", { seq: task.sourceMessageSeq }))}</span>` : ""}
          ${task.detail ? `<span class="gtb-meta-chip">${escapeHtml(t("card.hasDetail"))}</span>` : ""}
          ${task.artifacts.length > 0 ? `<span class="gtb-meta-chip">${escapeHtml(t("card.artifactsCount", { count: task.artifacts.length }))}</span>` : ""}
          <span class="gtb-meta-time">${escapeHtml(formatRelativeTime(task.updatedAt, t))}</span>
        </div>

        <div class="gtb-card-actions">
          <button type="button" class="gtb-btn-ghost" data-gtb-open-detail="${escapeHtml(task.id)}">${escapeHtml(t("card.detail"))}</button>
          <button type="button" class="gtb-btn-ghost" data-gtb-followup="${escapeHtml(task.id)}">${escapeHtml(t("card.followUp"))}</button>
          <button type="button" class="gtb-btn-ghost gtb-danger-text" data-gtb-delete="${escapeHtml(task.id)}" data-gtb-short="${task.shortId}">${escapeHtml(t("card.delete"))}</button>
        </div>
      </article>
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

    const filtered = sortTasks(filterTasks(state.board.tasks, state.filter));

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
                  `<option value="${escapeHtml(r.roomId)}"${r.roomId === state.scopeId ? " selected" : ""}>${escapeHtml(r.title)}${r.counts.open > 0 ? ` (${r.counts.open})` : ""}</option>`,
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

    const bodyHtml = selectedTask
      ? renderDetailView(selectedTask)
      : `
        <form class="gtb-create-box" data-gtb-create-form>
          <div class="gtb-create-row">
            <input type="text" class="gtb-input" data-gtb-quick-title placeholder="${escapeHtml(t("new.placeholder"))}" maxlength="200"${state.loading ? " disabled" : ""} />
            <button type="button" class="gtb-btn-ghost" data-gtb-toggle-create-opts${state.loading ? " disabled" : ""}>${escapeHtml(t("new.more"))}</button>
            <button type="submit" class="gtb-btn-primary"${state.loading ? " disabled" : ""}>${escapeHtml(t("new.add"))}</button>
          </div>
          ${
            state.showCreateOptions
              ? `<div class="gtb-create-extra">
                  <select class="gtb-select" data-gtb-create-assignee>${renderMemberOptions("")}</select>
                  <input type="text" class="gtb-input" data-gtb-create-note placeholder="${escapeHtml(t("new.notePlaceholder"))}" maxlength="500" />
                  <label class="gtb-checkbox-row">
                    <input type="checkbox" data-gtb-create-needs-human />
                    <span>${escapeHtml(t("new.needsHuman"))}</span>
                  </label>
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
                : filtered.map(renderTaskCard).join("")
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
            <button type="button" class="gtb-btn-ghost" data-gtb-copy-guide>${escapeHtml(t("header.copyGuide"))}</button>
            <button type="button" class="gtb-btn-ghost" data-gtb-copy-brief>${escapeHtml(t("header.copyBrief"))}</button>
            <button type="button" class="gtb-btn-ghost" data-gtb-refresh>${escapeHtml(t("header.refresh"))}</button>
          </div>
        </header>

        <div class="gtb-summary-bar">
          <span>${escapeHtml(t("summary.counts", state.counts))} · v${state.board.boardVersion}</span>
          ${
            state.counts.needsHuman > 0
              ? `<button type="button" class="gtb-needs-summary-btn" data-gtb-filter="needsHuman">${escapeHtml(t("summary.needsHuman", { count: state.counts.needsHuman }))}</button>`
              : ""
          }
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

  function bindEvents() {
    root.querySelector("[data-gtb-scope-select]")?.addEventListener("change", (e) => {
      const nextScope = e.target.value;
      if (!nextScope) return;
      state.scopeId = nextScope;
      state.manualScopeOverride = true;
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
        roomId: state.room?.roomId ?? state.scopeId,
        roomTitle: state.room?.title ?? "",
        locale: state.locale,
      });
      const ok = await copyToClipboard(text);
      showToast(ok ? t("header.copied") : t("header.copyFailed"));
    });

    root.querySelector("[data-gtb-copy-brief]")?.addEventListener("click", async () => {
      const ok = await copyToClipboard(state.brief || "");
      showToast(ok ? t("header.copied") : t("header.copyFailed"));
    });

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
      render();
      const nextInput = root.querySelector("[data-gtb-quick-title]");
      if (nextInput) {
        nextInput.value = existingTitle;
        nextInput.focus();
      }
    });

    root.querySelector("[data-gtb-create-form]")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (state.busy || !state.scopeId) return;
      const titleEl = root.querySelector("[data-gtb-quick-title]");
      const title = titleEl?.value.trim() ?? "";
      if (!title) return;
      const assignee = root.querySelector("[data-gtb-create-assignee]")?.value ?? "";
      const progressNote = root.querySelector("[data-gtb-create-note]")?.value.trim() ?? "";
      const needsHuman = root.querySelector("[data-gtb-create-needs-human]")?.checked === true;
      state.busy = true;
      try {
        const res = await invoke("task.create", {
          scopeId: state.scopeId,
          title,
          assignee: assignee || undefined,
          progressNote: progressNote || undefined,
          needsHuman,
          actor: "human",
        });
        state.board = res.board;
        state.counts = res.counts;
        state.showCreateOptions = false;
        state.error = null;
        onBoardChanged?.(res);
        render();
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
          state.board = res.board;
          state.counts = res.counts;
          onBoardChanged?.(res);
          render();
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
          state.board = res.board;
          state.counts = res.counts;
          onBoardChanged?.(res);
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
        render();
      });
    }

    for (const btn of root.querySelectorAll("[data-gtb-followup]")) {
      btn.addEventListener("click", async () => {
        const taskId = btn.getAttribute("data-gtb-followup");
        const task = state.board.tasks.find((item) => item.id === taskId);
        if (!task) return;
        const ok = await copyToClipboard(buildFollowUpPrompt({ task, locale: state.locale }));
        showToast(ok ? t("card.followUpCopied") : t("header.copyFailed"));
      });
    }

    for (const btn of root.querySelectorAll("[data-gtb-delete]")) {
      btn.addEventListener("click", async () => {
        const taskId = btn.getAttribute("data-gtb-delete");
        if (!taskId || !state.scopeId) return;
        try {
          const res = await invoke("task.delete", {
            scopeId: state.scopeId,
            taskId,
          });
          state.board = res.board;
          state.counts = res.counts;
          if (state.selectedTaskId === taskId) {
            state.selectedTaskId = null;
            state.detailDirty = false;
          }
          onBoardChanged?.(res);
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
        const assigneeVal = root.querySelector("[data-gtb-detail-assignee]")?.value ?? "";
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
              assignee: assigneeVal || null,
              needsHuman,
              progressNote: progressNote.trim() || null,
              detail: detail.trim() || null,
              actor: "human",
            },
          });
          state.board = res.board;
          state.counts = res.counts;
          state.detailDirty = false;
          onBoardChanged?.(res);
          render();
          showToast(t("detail.saved"));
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
        state.board = res.board;
        state.counts = res.counts;
        onBoardChanged?.(res);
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
          state.board = res.board;
          state.counts = res.counts;
          onBoardChanged?.(res);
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
    document.removeEventListener("visibilitychange", onVisibilityChange);
    root.replaceChildren();
  };

  signal?.addEventListener("abort", dispose, { once: true });
  void loadBoard();

  return {
    setScope(nextScopeId) {
      state.scopeId = nextScopeId;
      state.manualScopeOverride = true;
      state.selectedTaskId = null;
      state.detailDirty = false;
      void loadBoard();
    },
    setSession(nextSessionId) {
      if (state.manualScopeOverride) return;
      if (nextSessionId === state.sessionId) return;
      state.sessionId = nextSessionId;
      state.selectedTaskId = null;
      state.detailDirty = false;
      void loadBoard();
    },
    setLocale(nextLocale) {
      if (nextLocale === state.locale) return;
      state.locale = nextLocale;
      render();
    },
    refresh() {
      void loadBoard();
    },
    dispose,
  };
}
