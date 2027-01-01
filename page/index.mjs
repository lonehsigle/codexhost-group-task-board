import { mountTaskBoardView } from "../shared/board-view.mjs";
import {
  buildGroupMemoryProtocol,
  buildMcpSnippets,
  copyToClipboard,
  escapeHtml,
  formatRelativeTime,
} from "../shared/format.mjs";
import { HELP_TABS, renderHelpGuideModal } from "../shared/help-guide.mjs";
import { createPageNavigation } from "../shared/host-navigation.mjs";
import { actionError, createTranslator } from "../shared/i18n.mjs";

function cleanJson(value) {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.map(cleanJson);
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      out[k] = cleanJson(v);
    }
    return out;
  }
  return value;
}

function normalizeColorScheme(raw) {
  if (raw === "dark" || raw === "light") return raw;
  return null;
}

export async function mount(root, api) {
  const invoke = (method, params) =>
    api.backend.invoke(method, params === undefined ? undefined : cleanJson(params));

  const hostTarget =
    typeof api.hostTarget === "string" && api.hostTarget.trim() ? api.hostTarget.trim() : "";

  const state = {
    locale: api.locale || "en",
    colorScheme: normalizeColorScheme(api.colorScheme),
    selectedNav: "needsHuman", // "needsHuman" | "active" | roomId
    showMcpPanel: true,
    showHelpModal: false,
    helpTab: "quickstart",
    snippetTab: "codex", // codex | claude | json | stdio | memoryRule
    overview: null,
    error: null,
    toast: null,
  };

  function syncHostAttributes() {
    const scheme = state.colorScheme;
    const hostEl = root && typeof root === "object" && root.host ? root.host : root;
    if (hostEl && typeof hostEl.setAttribute === "function") {
      if (scheme) {
        hostEl.setAttribute("data-color-scheme", scheme);
        if (hostEl.style) hostEl.style.colorScheme = scheme;
      } else {
        hostEl.removeAttribute("data-color-scheme");
        if (hostEl.style) hostEl.style.colorScheme = "";
      }
      if (hostTarget) {
        hostEl.setAttribute("data-host-target", hostTarget);
      }
    }
    const wrap = root.querySelector?.(".gtbp-wrap");
    if (wrap) {
      if (scheme) {
        wrap.setAttribute("data-color-scheme", scheme);
        wrap.style.colorScheme = scheme;
      } else {
        wrap.removeAttribute("data-color-scheme");
        wrap.style.colorScheme = "";
      }
      if (hostTarget) {
        wrap.setAttribute("data-host-target", hostTarget);
      }
    }
  }

  syncHostAttributes();

  let boardController = null;
  let toastTimer = null;
  let lastRenderedNav = null;
  let disposed = false;

  const t = (key, vars) => createTranslator(state.locale)(key, vars);

  function renderToastContent(toast) {
    if (!toast) return "";
    const msg = typeof toast === "string" ? toast : toast.message;
    const actionLabel = typeof toast === "object" && toast.actionLabel ? toast.actionLabel : null;
    return `<span class="gtb-toast-msg">${escapeHtml(msg ?? "")}</span>${
      actionLabel
        ? `<button type="button" class="gtb-toast-action" data-gtbp-toast-action>${escapeHtml(actionLabel)}</button>`
        : ""
    }`;
  }

  function bindToastAction() {
    const actionBtn = root.querySelector("[data-gtbp-toast-action]");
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

  function renderToastOnly() {
    const el = root.querySelector("[data-gtbp-toast]");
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
    const duration = typeof options?.durationMs === "number" ? options.durationMs : hasAction ? 4600 : 2400;
    toastTimer = setTimeout(() => {
      state.toast = null;
      renderToastOnly();
    }, duration);
  }

  function findOverviewTask(scopeId, taskId) {
    const lists = [
      state.overview?.needsHumanTasks,
      state.overview?.needsReassignTasks,
      state.overview?.queuedTasks,
      state.overview?.activeTasks,
    ];
    for (const list of lists) {
      if (!Array.isArray(list)) continue;
      const found = list.find(
        (item) => item && item.scopeId === scopeId && (item.id === taskId || item.task?.id === taskId),
      );
      if (found) return found.task ?? found;
    }
    return null;
  }

  function isAutoCollabEnabled(overview = state.overview) {
    return overview?.settings?.autoDispatchOnIdle === true;
  }

  function isBackgroundEnabled(overview = state.overview) {
    return overview?.settings?.backgroundDelegation === true;
  }

  function isAutoFailoverEnabled(overview = state.overview) {
    return overview?.settings?.autoFailoverOnUnavailable === true;
  }

  function renderSidebarMarkup(overview) {
    const rooms = overview?.rooms ?? [];
    const autoCollab = isAutoCollabEnabled(overview);
    const totalNeedsHuman = overview?.needsHumanTasks?.length ?? 0;
    const totalNeedsReassign = overview?.needsReassignTasks?.length ?? 0;
    const totalQueued = overview?.queuedTasks?.length ?? 0;
    const totalActive = overview?.activeTasks?.length ?? 0;
    return `
      <button type="button" class="gtbp-nav-item${state.selectedNav === "needsHuman" ? " is-active" : ""}" data-gtbp-nav="needsHuman"${state.selectedNav === "needsHuman" ? ' aria-current="page"' : ""}>
        <span>${escapeHtml(t("page.navNeedsHuman"))}</span>
        ${totalNeedsHuman > 0 ? `<span class="gtbp-badge-warn">${totalNeedsHuman}</span>` : ""}
      </button>
      ${
        totalNeedsReassign > 0 || state.selectedNav === "needsReassign"
          ? `<button type="button" class="gtbp-nav-item${state.selectedNav === "needsReassign" ? " is-active" : ""}" data-gtbp-nav="needsReassign"${state.selectedNav === "needsReassign" ? ' aria-current="page"' : ""}>
              <span>${escapeHtml(t("page.navNeedsReassign"))}</span>
              ${totalNeedsReassign > 0 ? `<span class="gtbp-badge-danger">${totalNeedsReassign}</span>` : ""}
            </button>`
          : ""
      }
      ${
        autoCollab
          ? `<button type="button" class="gtbp-nav-item${state.selectedNav === "queued" ? " is-active" : ""}" data-gtbp-nav="queued"${state.selectedNav === "queued" ? ' aria-current="page"' : ""}>
              <span>${escapeHtml(t("page.navQueued"))}</span>
              ${totalQueued > 0 ? `<span class="gtbp-badge-queued">${totalQueued}</span>` : ""}
            </button>`
          : ""
      }
      <button type="button" class="gtbp-nav-item${state.selectedNav === "active" ? " is-active" : ""}" data-gtbp-nav="active"${state.selectedNav === "active" ? ' aria-current="page"' : ""}>
        <span>${escapeHtml(t("page.navActive"))}</span>
        ${totalActive > 0 ? `<span class="gtbp-badge-open">${totalActive}</span>` : ""}
      </button>
      <div class="gtbp-nav-section">${escapeHtml(t("page.navRooms"))} (${rooms.length})</div>
      ${
        rooms.length === 0
          ? `<div class="gtb-muted gtbp-no-rooms">${escapeHtml(t("page.noRooms"))}</div>`
          : rooms
              .map((r) => {
                const isRunning = (r.liveActivity?.runningCount ?? 0) > 0;
                const isWaiting = (r.liveActivity?.waitingCount ?? 0) > 0;
                return `
                  <button type="button" class="gtbp-nav-item${state.selectedNav === r.roomId ? " is-active" : ""}" data-gtbp-nav="${escapeHtml(r.roomId)}"${state.selectedNav === r.roomId ? ' aria-current="page"' : ""}>
                    <span class="gtbp-nav-title-wrap">
                      ${isWaiting ? '<span class="gtb-rt-dot is-waiting"></span>' : isRunning ? '<span class="gtb-rt-dot is-running"></span>' : ""}
                      ${r.leaderMemberId ? `<span class="gtb-leader-star" title="${escapeHtml(t("hud.leaderBadge"))}">★</span>` : ""}
                      <span class="gtbp-nav-title">${escapeHtml(r.title)}</span>
                      ${r.lightweightActive ? `<span class="gtbp-lightweight-tag" title="${escapeHtml(t("hud.lightweightTitle"))}">${escapeHtml(t("hud.lightweightBadge"))}</span>` : ""}
                      ${r.relayPaused ? '<span class="gtbp-paused-mark" title="Relay paused">⏸</span>' : ""}
                    </span>
                    <span class="gtbp-nav-badges">
                      ${r.counts.needsHuman > 0 ? `<span class="gtbp-badge-warn">${r.counts.needsHuman}</span>` : ""}
                      ${autoCollab && (r.counts.queued ?? 0) > 0 ? `<span class="gtbp-badge-queued"><span class="gtb-status-dot is-queued"></span>${r.counts.queued}</span>` : ""}
                      ${r.counts.open > 0 ? `<span class="gtbp-badge-open">${r.counts.open}</span>` : ""}
                    </span>
                  </button>
                `;
              })
              .join("")
      }
    `;
  }

  function renderTopCollabToggle(overview) {
    const isOn = isAutoCollabEnabled(overview);
    const bgOn = isBackgroundEnabled(overview);
    const failoverOn = isAutoFailoverEnabled(overview);
    const titleAttr = isOn ? t("hud.autoCollabTitleOn") : t("hud.autoCollabTitleOff");
    return `
      <div class="gtbp-top-switches">
        <button
          type="button"
          class="gtb-collab-toggle gtbp-collab-toggle${isOn ? " is-on" : ""}"
          data-gtbp-toggle-auto-dispatch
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
        <button
          type="button"
          class="gtb-collab-toggle gtbp-collab-toggle${bgOn ? " is-on" : ""}"
          data-gtbp-toggle-background
          role="switch"
          aria-checked="${bgOn ? "true" : "false"}"
          title="${escapeHtml(t("bg.toggleTitle"))}"
        >
          <span class="gtb-collab-toggle-left">
            <span class="gtb-collab-dot"></span>
            <span class="gtb-collab-name">${escapeHtml(t("bg.label"))}</span>
          </span>
          <span class="gtb-collab-toggle-right">
            <span class="gtb-collab-action">${escapeHtml(t(bgOn ? "hud.autoCollabActionDisable" : "hud.autoCollabActionEnable"))}</span>
            <span class="gtb-switch-track" aria-hidden="true"><span class="gtb-switch-thumb"></span></span>
          </span>
        </button>
        ${
          isOn || bgOn
            ? `<button
                type="button"
                class="gtb-collab-toggle gtbp-collab-toggle${failoverOn ? " is-on" : ""}"
                data-gtbp-toggle-auto-failover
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
            : ""
        }
      </div>
    `;
  }

  function bindTopCollabToggle() {
    root.querySelector("[data-gtbp-toggle-auto-dispatch]")?.addEventListener("click", async () => {
      const nextVal = !isAutoCollabEnabled();
      try {
        await invoke("settings.apply", { autoDispatchOnIdle: nextVal });
        showToast(nextVal ? t("hud.autoDispatchOnToast") : t("hud.autoDispatchOffToast"));
        await refreshOverview();
      } catch (error) {
        state.error = t("error.action", {
          message: error instanceof Error ? error.message : String(error),
        });
        render();
      }
    });
    root.querySelector("[data-gtbp-toggle-background]")?.addEventListener("click", async () => {
      const nextVal = !isBackgroundEnabled();
      try {
        await invoke("settings.apply", { backgroundDelegation: nextVal });
        showToast(nextVal ? t("bg.onToast") : t("bg.offToast"));
        await refreshOverview();
      } catch (error) {
        state.error = t("error.action", {
          message: error instanceof Error ? error.message : String(error),
        });
        render();
      }
    });
    root.querySelector("[data-gtbp-toggle-auto-failover]")?.addEventListener("click", async () => {
      const nextVal = !isAutoFailoverEnabled();
      try {
        await invoke("settings.apply", { autoFailoverOnUnavailable: nextVal });
        showToast(t(nextVal ? "failover.onToast" : "failover.offToast"));
        await refreshOverview();
      } catch (error) {
        state.error = t("error.action", {
          message: error instanceof Error ? error.message : String(error),
        });
        render();
      }
    });
  }

  function bindMcpEvents() {
    root.querySelector("[data-gtbp-toggle-mcp]")?.addEventListener("click", () => {
      state.showMcpPanel = !state.showMcpPanel;
      render();
    });

    for (const btn of root.querySelectorAll("[data-gtbp-snippet-tab]")) {
      btn.addEventListener("click", () => {
        state.snippetTab = btn.getAttribute("data-gtbp-snippet-tab") || "codex";
        render();
      });
    }

    root.querySelector("[data-gtbp-copy-snippet]")?.addEventListener("click", async () => {
      const code = root.querySelector("[data-gtbp-snippet-code]")?.textContent ?? "";
      const ok = await copyToClipboard(code);
      showToast(ok ? t("header.copied") : t("header.copyFailed"));
    });

    root.querySelector("[data-gtbp-sync-room-memory]")?.addEventListener("click", async (e) => {
      const roomId = e.currentTarget.getAttribute("data-gtbp-sync-room-memory");
      if (!roomId) return;
      try {
        const res = await invoke("group.syncMemoryProtocol", {
          scopeId: roomId,
          locale: state.locale,
        });
        showToast(
          res.updated
            ? t("header.memorySyncedToast", { version: res.memoryVersion })
            : t("header.memoryUpToDate"),
        );
        await refreshSidebarCountsOnly();
      } catch (error) {
        state.error = t("error.action", {
          message: error instanceof Error ? error.message : String(error),
        });
        render();
      }
    });

    root.querySelector("[data-gtbp-port-form]")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const portInput = root.querySelector("[data-gtbp-port-input]");
      const port = Number.parseInt(portInput?.value ?? "", 10);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) return;
      try {
        await invoke("settings.apply", { mcpEnabled: true, mcpPort: port });
        showToast(t("page.mcpRestarted"));
        await refreshOverview();
      } catch (error) {
        state.error = t("error.action", {
          message: error instanceof Error ? error.message : String(error),
        });
        render();
      }
    });

    root.querySelector("[data-gtbp-client-token-form]")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const tokenInput = root.querySelector("[data-gtbp-client-token-input]");
      const value = typeof tokenInput?.value === "string" ? tokenInput.value.trim() : "";
      if (!value) return;
      try {
        await invoke("settings.apply", { hostClientToken: value });
        showToast(t("page.hostClientTokenSaved"));
        await refreshOverview();
      } catch (error) {
        state.error = t("error.action", {
          message: error instanceof Error ? error.message : String(error),
        });
        render();
      }
    });

    root.querySelector("[data-gtbp-client-token-clear]")?.addEventListener("click", async () => {
      try {
        await invoke("settings.apply", { hostClientToken: "" });
        showToast(t("page.hostClientTokenCleared"));
        await refreshOverview();
      } catch (error) {
        state.error = t("error.action", {
          message: error instanceof Error ? error.message : String(error),
        });
        render();
      }
    });
  }

  async function refreshOuterShellOnly() {
    if (disposed) return;
    try {
      const next = await invoke("board.overview");
      if (disposed) return;
      state.overview = next;
      if (!isAutoCollabEnabled(next) && state.selectedNav === "queued") {
        state.selectedNav = "needsHuman";
        render();
        return;
      }
      const topCollabEl = root.querySelector("[data-gtbp-top-collab]");
      if (topCollabEl) {
        topCollabEl.innerHTML = renderTopCollabToggle(next);
        bindTopCollabToggle();
      }
      const mcpSlotEl = root.querySelector("[data-gtbp-mcp-slot]");
      if (mcpSlotEl) {
        mcpSlotEl.innerHTML = renderMcpSection(next);
        bindMcpEvents();
      }
      const sidebarEl = root.querySelector("[data-gtbp-sidebar]");
      if (sidebarEl) {
        sidebarEl.innerHTML = renderSidebarMarkup(next);
        bindSidebarNavEvents();
      }
    } catch {
      // Non-fatal background sync.
    }
  }

  function bindSidebarNavEvents() {
    for (const btn of root.querySelectorAll("[data-gtbp-nav]")) {
      btn.addEventListener("click", () => {
        state.selectedNav = btn.getAttribute("data-gtbp-nav") || "needsHuman";
        render();
      });
    }
  }

  async function refreshSidebarCountsOnly() {
    if (disposed) return;
    try {
      const next = await invoke("board.overview");
      if (disposed) return;
      state.overview = next;
      const sidebarEl = root.querySelector("[data-gtbp-sidebar]");
      if (sidebarEl) {
        sidebarEl.innerHTML = renderSidebarMarkup(next);
        bindSidebarNavEvents();
      }
    } catch {
      // Non-fatal background sync.
    }
  }

  async function refreshOverview() {
    if (disposed) return;
    try {
      const overview = await invoke("board.overview");
      if (disposed) return;
      state.overview = overview;
      state.error = null;
      if (!isAutoCollabEnabled(overview) && state.selectedNav === "queued") {
        state.selectedNav = "needsHuman";
      }
      if (
        state.selectedNav !== "needsHuman" &&
        state.selectedNav !== "needsReassign" &&
        state.selectedNav !== "queued" &&
        state.selectedNav !== "active" &&
        !overview.rooms.some((r) => r.roomId === state.selectedNav)
      ) {
        state.selectedNav = overview.rooms[0]?.roomId ?? "needsHuman";
      }
      render();
    } catch (error) {
      if (disposed) return;
      state.error = t("error.load", {
        message: error instanceof Error ? error.message : String(error),
      });
      render();
    }
  }

  function renderMcpSection(overview) {
    const mcp = overview?.mcp ?? { running: false, port: null, url: null, sseUrl: null, error: null };
    const bridge = overview?.bridge ?? { available: false };
    const settings = overview?.settings ?? { mcpEnabled: true, mcpPort: 39741, hasToken: false };
    const snippets = buildMcpSnippets({
      url: mcp.url,
      sseUrl: mcp.sseUrl,
      stdioBridgePath: overview?.stdioBridgePath,
      hasToken: settings.hasToken,
    });
    const activeRoom =
      state.selectedNav !== "needsHuman" &&
      state.selectedNav !== "needsReassign" &&
      state.selectedNav !== "queued" &&
      state.selectedNav !== "active"
        ? (overview?.rooms ?? []).find((r) => r.roomId === state.selectedNav) ?? null
        : (overview?.rooms ?? [])[0] ?? null;

    const snippetMap = {
      codex: snippets.codex,
      claude: snippets.claude,
      json: snippets.json,
      stdio: snippets.stdio,
      memoryRule: buildGroupMemoryProtocol({
        room: activeRoom,
        roomId: activeRoom?.roomId,
        roomTitle: activeRoom?.title,
        locale: state.locale,
        autoCollabEnabled: isAutoCollabEnabled(overview),
        backgroundEnabled: isBackgroundEnabled(overview),
      }),
    };
    const activeSnippet = snippetMap[state.snippetTab] ?? snippets.codex;
    const tools = overview?.tools ?? [];

    const badgeClass = mcp.running ? "is-online" : mcp.error ? "is-error" : "is-offline";
    const badgeText = mcp.running
      ? t("header.mcpOnline", { port: mcp.port })
      : mcp.error
        ? `${t("header.mcpError")}: ${mcp.error}`
        : t("header.mcpOffline");

    const bridgeBadgeClass = !bridge.available
      ? "is-offline"
      : bridge.groupPostBlockedByLocalCli
        ? "is-error"
        : "is-online";
    const bridgeBadgeText = !bridge.available
      ? t("page.bridgeOffline")
      : bridge.hasNamedClientToken
        ? t("page.bridgeNamedClient")
        : bridge.authMode === "local-cli"
          ? t("page.bridgeLocalCli")
          : t("page.bridgeOnline");

    const showMemorySyncBtn =
      state.snippetTab === "memoryRule" && bridge.available && activeRoom !== null;

    return `
      <section class="gtbp-mcp-card">
        <div class="gtbp-mcp-head">
          <div class="gtbp-mcp-head-left">
            <strong>${escapeHtml(t("page.mcpPanel"))}</strong>
            <span class="gtb-mcp-badge ${badgeClass}">
              <span class="gtb-dot"></span>${escapeHtml(badgeText)}
            </span>
            <span class="gtb-mcp-badge ${bridgeBadgeClass}">
              <span class="gtb-dot"></span>${escapeHtml(bridgeBadgeText)}
            </span>
          </div>
          <div class="gtbp-mcp-head-right">
            <form class="gtbp-port-form" data-gtbp-port-form>
              <label class="gtbp-port-label">
                <span>${escapeHtml(t("page.mcpPort"))}</span>
                <input type="number" class="gtb-input gtbp-port-input" data-gtbp-port-input min="1024" max="65535" value="${escapeHtml(settings.mcpPort)}" />
              </label>
              <button type="submit" class="gtb-btn-secondary">${escapeHtml(t("page.mcpSavePort"))}</button>
            </form>
            <button type="button" class="gtb-btn-ghost" data-gtbp-toggle-mcp>
              ${escapeHtml(state.showMcpPanel ? t("page.mcpToggleHide") : t("page.mcpToggleShow"))}
            </button>
          </div>
        </div>

        ${
          state.showMcpPanel
            ? `<div class="gtbp-mcp-body">
                <div class="gtbp-endpoints">
                  <div>
                    <span class="gtb-muted">${escapeHtml(t("page.mcpEndpoint"))}:</span>
                    <code>${escapeHtml(mcp.url ?? `http://127.0.0.1:${settings.mcpPort}/mcp`)}</code>
                  </div>
                  <div>
                    <span class="gtb-muted">${escapeHtml(t("page.mcpSseEndpoint"))}:</span>
                    <code>${escapeHtml(mcp.sseUrl ?? `http://127.0.0.1:${settings.mcpPort}/sse`)}</code>
                  </div>
                </div>

                <form class="gtbp-token-form" data-gtbp-client-token-form>
                  <label class="gtbp-token-label">
                    <span class="gtb-muted">${escapeHtml(t("page.hostClientTokenLabel"))}:</span>
                    <input
                      type="password"
                      autocomplete="off"
                      class="gtb-input gtbp-token-input"
                      data-gtbp-client-token-input
                      placeholder="${escapeHtml(
                        settings.hasHostClientToken
                          ? t("page.hostClientTokenConfiguredPlaceholder")
                          : t("page.hostClientTokenPlaceholder"),
                      )}"
                    />
                  </label>
                  <button type="submit" class="gtb-btn-secondary">${escapeHtml(t("page.hostClientTokenSave"))}</button>
                  ${
                    settings.hasHostClientToken
                      ? `<button type="button" class="gtb-btn-ghost" data-gtbp-client-token-clear>${escapeHtml(t("page.hostClientTokenClear"))}</button>`
                      : ""
                  }
                </form>
                <div class="gtb-muted gtbp-token-hint">${escapeHtml(t("page.hostClientTokenHint"))}</div>

                <div class="gtbp-tabs">
                  ${[
                    ["codex", "page.tabCodex"],
                    ["claude", "page.tabClaude"],
                    ["json", "page.tabJson"],
                    ["stdio", "page.tabStdio"],
                    ["memoryRule", "page.tabMemoryRule"],
                  ]
                    .map(
                      ([key, labelKey]) =>
                        `<button type="button" class="gtb-filter-pill${state.snippetTab === key ? " is-active" : ""}" data-gtbp-snippet-tab="${key}">${escapeHtml(t(labelKey))}</button>`,
                    )
                    .join("")}
                  <div class="gtbp-tabs-actions">
                    ${
                      showMemorySyncBtn
                        ? `<button type="button" class="gtb-btn-secondary" data-gtbp-sync-room-memory="${escapeHtml(activeRoom.roomId)}">${escapeHtml(t("header.syncMemory"))}</button>`
                        : ""
                    }
                    <button type="button" class="gtb-btn-primary" data-gtbp-copy-snippet>${escapeHtml(t("page.copySnippet"))}</button>
                  </div>
                </div>

                <pre class="gtbp-code" data-gtbp-snippet-code><code>${escapeHtml(activeSnippet)}</code></pre>

                <details class="gtbp-tools-details">
                  <summary>${escapeHtml(t("page.mcpToolsTitle", { count: tools.length }))}</summary>
                  <ul class="gtbp-tools-list">
                    ${tools
                      .map(
                        (tool) =>
                          `<li><code>${escapeHtml(tool.name)}</code> — <span>${escapeHtml(tool.description)}</span></li>`,
                      )
                      .join("")}
                  </ul>
                </details>
              </div>`
            : ""
        }
      </section>
    `;
  }

  function formatQueueReason(reason) {
    const key = reason ? `queue.reason.${reason}` : "queue.reason.manual_queue";
    const translated = t(key);
    return translated === key ? t("queue.reason.manual_queue") : translated;
  }

  function renderTaskQueue(items, { titleKey, emptyKey, isNeedsHumanQueue, isQueuedQueue = false }) {
    const canSendDirect = state.overview?.bridge?.available === true;
    const autoCollab = isAutoCollabEnabled();
    if (items.length === 0) {
      return `
        <div class="gtbp-queue-empty">
          <div class="gtb-empty-title">${escapeHtml(t(titleKey))}</div>
          <p class="gtb-empty-body">${escapeHtml(t(emptyKey))}</p>
        </div>
      `;
    }
    return `
      <div class="gtbp-queue">
        <h3 class="gtbp-queue-title">
          <span>${escapeHtml(t(titleKey))}</span>
          <span class="gtbp-queue-count">${items.length}</span>
        </h3>
        <div class="gtbp-queue-list">
          ${items
            .map(
              (task) => `
                <article class="gtb-card${task.needsHuman ? " is-needs-human" : ""}${autoCollab && task.dispatchState === "queued" ? " is-queued" : ""}${task.priority === "high" ? " is-high-priority" : ""}">
                  <div class="gtb-card-top">
                    <span class="gtb-meta-chip">${task.roomMode === "leader" ? "★ " : ""}${escapeHtml(task.roomTitle)}</span>
                    <span class="gtb-short-id">#${task.shortId}</span>
                    <span class="gtb-status-inline is-static">
                      <span class="gtb-status-dot is-${escapeHtml(task.status)}"></span>
                      <span>${escapeHtml(t(`status.${task.status}`))}</span>
                    </span>
                    ${task.priority === "high" ? `<span class="gtb-prio-badge is-high"><span class="gtb-status-dot is-danger"></span>${escapeHtml(t("priority.high"))}</span>` : ""}
                    ${
                      task.assigneeDisplayName
                        ? `<span class="gtb-meta-chip">
                            ${escapeHtml(task.assigneeDisplayName)}
                            ${task.assigneeRuntimeState === "running" ? '<span class="gtb-rt-dot is-running"></span>' : ""}
                            ${task.assigneeRuntimeState === "waiting" ? '<span class="gtb-rt-dot is-waiting"></span>' : ""}
                          </span>`
                        : ""
                    }
                    ${task.roomRelayPaused ? `<span class="gtb-hud-pill is-danger"><span class="gtb-status-dot is-danger"></span>${escapeHtml(t("hud.relayPaused"))}</span>` : ""}
                    <span class="gtb-meta-time">${escapeHtml(formatRelativeTime(task.updatedAt, t))}</span>
                  </div>
                  <div class="gtbp-queue-task-title">${escapeHtml(task.title)}</div>
                  ${
                    autoCollab && task.status === "todo" && task.dispatchState === "queued"
                      ? `<div class="gtb-dispatch-banner is-queued"><span class="gtb-status-dot is-queued"></span><span>${escapeHtml(t("queue.badgeQueued", { reason: formatQueueReason(task.queueReason) }))}</span></div>`
                      : autoCollab && task.status === "todo" && task.dispatchState === "dispatched"
                        ? `<div class="gtb-dispatch-banner is-dispatched"><span class="gtb-status-dot is-accent"></span><span>${escapeHtml(
                            task.dispatchMessageSeq
                              ? t("queue.badgeDispatched", { seq: task.dispatchMessageSeq })
                              : t("queue.badgeDispatchedNoSeq"),
                          )}</span></div>`
                        : ""
                  }
                  ${task.progressNote ? `<p class="gtb-card-note">${escapeHtml(task.progressNote)}</p>` : ""}
                  <div class="gtb-card-actions">
                    <button type="button" class="gtb-btn-secondary" data-gtbp-open-room="${escapeHtml(task.scopeId)}">${escapeHtml(t("page.openRoom"))}</button>
                    ${
                      task.handoffNeed?.recommendedTarget && task.isGroup
                        ? `<button type="button" class="gtb-btn-ghost gtb-handoff-cta" data-gtbp-quick-handoff="${escapeHtml(task.scopeId)}" data-gtbp-task-id="${escapeHtml(task.id)}" data-gtbp-to-member="${escapeHtml(task.handoffNeed.recommendedTarget.memberId)}">${escapeHtml(t("handoff.actionBtn"))} → ${escapeHtml(task.handoffNeed.recommendedTarget.displayName)}</button>`
                        : ""
                    }
                    ${
                      autoCollab && isQueuedQueue && task.dispatchState === "queued"
                        ? `<button type="button" class="gtb-btn-ghost" data-gtbp-cancel-queue="${escapeHtml(task.scopeId)}" data-gtbp-task-id="${escapeHtml(task.id)}">${escapeHtml(t("queue.actionCancelQueue"))}</button>`
                        : ""
                    }
                    ${
                      canSendDirect && task.isGroup
                        ? `<button type="button" class="gtb-btn-ghost gtb-accent-text" data-gtbp-send-followup="${escapeHtml(task.scopeId)}" data-gtbp-task-id="${escapeHtml(task.id)}">${escapeHtml(
                            autoCollab && isQueuedQueue
                              ? t("queue.actionDispatchNow")
                              : !task.assigneeDisplayName && task.roomMode === "leader"
                                ? t("card.sendFollowUpLeader")
                                : t("card.sendFollowUp"),
                          )}</button>`
                        : ""
                    }
                    ${
                      isNeedsHumanQueue || task.needsHuman
                        ? `<button type="button" class="gtb-btn-ghost" data-gtbp-clear-needs="${escapeHtml(task.scopeId)}" data-gtbp-task-id="${escapeHtml(task.id)}">${escapeHtml(t("page.resolveNeedsHuman"))}</button>`
                        : ""
                    }
                    <button type="button" class="gtb-btn-ghost" data-gtbp-mark-done="${escapeHtml(task.scopeId)}" data-gtbp-task-id="${escapeHtml(task.id)}">${escapeHtml(t("page.markDone"))}</button>
                  </div>
                </article>
              `,
            )
            .join("")}
        </div>
      </div>
    `;
  }

  function render() {
    if (disposed) return;
    const prevContentScrollTop = root.querySelector("[data-gtbp-content]")?.scrollTop ?? 0;
    const sameNav = lastRenderedNav === state.selectedNav;
    if (boardController) {
      boardController.dispose();
      boardController = null;
    }

    const overview = state.overview;

    const mainContent =
      state.selectedNav === "needsHuman"
        ? renderTaskQueue(overview?.needsHumanTasks ?? [], {
            titleKey: "page.allNeedsHumanTitle",
            emptyKey: "page.allNeedsHumanEmpty",
            isNeedsHumanQueue: true,
          })
        : state.selectedNav === "needsReassign"
          ? renderTaskQueue(overview?.needsReassignTasks ?? [], {
              titleKey: "page.navNeedsReassign",
              emptyKey: "page.needsReassignEmpty",
              isNeedsHumanQueue: false,
            })
          : state.selectedNav === "queued"
          ? renderTaskQueue(overview?.queuedTasks ?? [], {
              titleKey: "page.allQueuedTitle",
              emptyKey: "page.allQueuedEmpty",
              isNeedsHumanQueue: false,
              isQueuedQueue: true,
            })
          : state.selectedNav === "active"
            ? renderTaskQueue(overview?.activeTasks ?? [], {
                titleKey: "page.allActiveTitle",
                emptyKey: "page.allActiveEmpty",
                isNeedsHumanQueue: false,
              })
            : "";

    const schemeAttr = state.colorScheme ? ` data-color-scheme="${escapeHtml(state.colorScheme)}"` : "";
    const hostTargetAttr = hostTarget ? ` data-host-target="${escapeHtml(hostTarget)}"` : "";

    root.innerHTML = `
      <div class="gtbp-wrap"${schemeAttr}${hostTargetAttr}>
        <header class="gtbp-top">
          <div>
            <h1 class="gtbp-title">${escapeHtml(t("page.title"))}</h1>
            <p class="gtbp-subtitle">${escapeHtml(t("page.subtitle"))}</p>
          </div>
          <div class="gtbp-top-actions">
            <div data-gtbp-top-collab>${renderTopCollabToggle(overview)}</div>
            <button type="button" class="gtb-btn-secondary" data-gtbp-open-help>${escapeHtml(t("page.helpBtn"))}</button>
            <button type="button" class="gtb-btn-secondary" data-gtbp-refresh>${escapeHtml(t("header.refresh"))}</button>
          </div>
        </header>

        ${state.error ? `<div class="gtb-error" role="alert">${escapeHtml(state.error)}</div>` : ""}

        <div data-gtbp-mcp-slot>${renderMcpSection(overview)}</div>

        <div class="gtbp-main">
          <aside class="gtbp-sidebar" data-gtbp-sidebar>
            ${renderSidebarMarkup(overview)}
          </aside>

          <main class="gtbp-content" data-gtbp-content>
            ${mainContent}
          </main>
        </div>

        ${
          state.showHelpModal
            ? renderHelpGuideModal({
                locale: state.locale,
                activeTab: state.helpTab,
                closeIconSvg: "×",
                dataPrefix: "gtbp",
              })
            : ""
        }

        <div class="gtb-toast${state.toast && typeof state.toast === "object" && state.toast.actionLabel ? " has-action" : ""}" data-gtbp-toast role="status" aria-live="polite"${state.toast ? "" : " hidden"}>${renderToastContent(state.toast)}</div>
      </div>
    `;

    bindToastAction();
    bindTopCollabToggle();

    root.querySelector("[data-gtbp-refresh]")?.addEventListener("click", () => {
      void refreshOverview();
    });

    root.querySelector("[data-gtbp-open-help]")?.addEventListener("click", () => {
      state.showHelpModal = true;
      render();
    });
    root.querySelector("[data-gtbp-close-help]")?.addEventListener("click", () => {
      state.showHelpModal = false;
      render();
    });
    root.querySelector("[data-gtbp-help-backdrop]")?.addEventListener("click", (e) => {
      if (e.target === e.currentTarget) {
        state.showHelpModal = false;
        render();
      }
    });
    for (const btn of root.querySelectorAll("[data-gtbp-help-tab]")) {
      btn.addEventListener("click", () => {
        const nextTab = btn.getAttribute("data-gtbp-help-tab") || "quickstart";
        if (HELP_TABS.includes(nextTab)) {
          state.helpTab = nextTab;
          render();
        }
      });
    }

    bindMcpEvents();

    bindSidebarNavEvents();

    for (const btn of root.querySelectorAll("[data-gtbp-open-room]")) {
      btn.addEventListener("click", () => {
        state.selectedNav = btn.getAttribute("data-gtbp-open-room") || "needsHuman";
        render();
      });
    }

    for (const btn of root.querySelectorAll("[data-gtbp-quick-handoff]")) {
      btn.addEventListener("click", async () => {
        const scopeId = btn.getAttribute("data-gtbp-quick-handoff");
        const taskId = btn.getAttribute("data-gtbp-task-id");
        const toMemberId = btn.getAttribute("data-gtbp-to-member");
        if (!scopeId || !taskId || !toMemberId) return;
        btn.disabled = true;
        try {
          const res = await invoke("task.handoff", {
            scopeId,
            taskId,
            toMemberId,
            action: "wake",
            actor: "human",
            locale: state.locale,
          });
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
          } else {
            showToast(t("handoff.doneWakeToast", { shortId, name }));
          }
          await refreshOverview();
        } catch (error) {
          state.error = actionError(error, t);
          render();
        }
      });
    }

    for (const btn of root.querySelectorAll("[data-gtbp-cancel-queue]")) {
      btn.addEventListener("click", async () => {
        const scopeId = btn.getAttribute("data-gtbp-cancel-queue");
        const taskId = btn.getAttribute("data-gtbp-task-id");
        if (!scopeId || !taskId) return;
        btn.disabled = true;
        try {
          const res = await invoke("task.dispatch", {
            scopeId,
            taskId,
            mode: "cancel",
            locale: state.locale,
          });
          showToast(t("queue.cancelledToast", { shortId: res.task?.shortId ?? "?" }));
          await refreshOverview();
        } catch (error) {
          state.error = t("error.action", {
            message: error instanceof Error ? error.message : String(error),
          });
          render();
        }
      });
    }

    for (const btn of root.querySelectorAll("[data-gtbp-send-followup]")) {
      btn.addEventListener("click", async () => {
        const scopeId = btn.getAttribute("data-gtbp-send-followup");
        const taskId = btn.getAttribute("data-gtbp-task-id");
        if (!scopeId || !taskId) return;
        btn.disabled = true;
        try {
          const res = await invoke("group.postFollowUp", { scopeId, taskId, locale: state.locale });
          if (res?.blockedByLocalCli) {
            state.error = t("hud.localCliPostBlockedHint");
            await refreshOverview();
            return;
          }
          if (res.targetName && res.targetMuted) {
            showToast(t("card.followUpSentMuted", { target: res.targetName, seq: res.seq ?? "?" }));
          } else if (res.targetName) {
            showToast(t("card.followUpSent", { target: res.targetName, seq: res.seq ?? "?" }));
          } else {
            showToast(t("card.followUpSentRoom", { seq: res.seq ?? "?" }));
          }
          await refreshOverview();
        } catch (error) {
          state.error = t("error.action", {
            message: error instanceof Error ? error.message : String(error),
          });
          render();
        }
      });
    }

    for (const btn of root.querySelectorAll("[data-gtbp-clear-needs]")) {
      btn.addEventListener("click", async () => {
        const scopeId = btn.getAttribute("data-gtbp-clear-needs");
        const taskId = btn.getAttribute("data-gtbp-task-id");
        if (!scopeId || !taskId) return;
        const task = findOverviewTask(scopeId, taskId);
        if (!task) return;
        btn.disabled = true;
        try {
          const updated = await invoke("task.update", { scopeId, taskId, patch: { needsHuman: false, actor: "human", expectedRevision: task.revision } });
          await refreshOverview();
          showToast(
            task ? `#${task.shortId} · ${t("card.clearNeedsHuman")}` : t("card.clearNeedsHuman"),
            {
              actionLabel: t("toast.undo"),
              onAction: async () => {
                try {
                  await invoke("task.update", { scopeId, taskId, patch: { needsHuman: true, actor: "human", expectedRevision: updated.task.revision } });
                  await refreshOverview();
                } catch (err) {
                  state.error = actionError(err, t);
                  render();
                }
              },
            },
          );
        } catch (error) {
          state.error = actionError(error, t);
          render();
        }
      });
    }

    for (const btn of root.querySelectorAll("[data-gtbp-mark-done]")) {
      btn.addEventListener("click", async () => {
        const scopeId = btn.getAttribute("data-gtbp-mark-done");
        const taskId = btn.getAttribute("data-gtbp-task-id");
        if (!scopeId || !taskId) return;
        const task = findOverviewTask(scopeId, taskId);
        if (!task) return;
        const prevStatus = task?.status ?? null;
        btn.disabled = true;
        try {
          const updated = await invoke("task.update", { scopeId, taskId, patch: { status: "done", actor: "human", expectedRevision: task.revision } });
          await refreshOverview();
          if (task) {
            showToast(
              t("toast.statusChanged", { shortId: task.shortId, status: t("status.done") }),
              prevStatus && prevStatus !== "done"
                ? {
                    actionLabel: t("toast.undo"),
                    onAction: async () => {
                      try {
                        await invoke("task.update", {
                          scopeId,
                          taskId,
                          patch: { status: prevStatus, actor: "human", expectedRevision: updated.task.revision },
                        });
                        await refreshOverview();
                        showToast(
                          t("toast.statusRestored", {
                            shortId: task.shortId,
                            status: t(`status.${prevStatus}`),
                          }),
                        );
                      } catch (err) {
                        state.error = actionError(err, t);
                        render();
                      }
                    },
                  }
                : null,
            );
          }
        } catch (error) {
          state.error = actionError(error, t);
          render();
        }
      });
    }

    if (sameNav && prevContentScrollTop > 0) {
      const nextContent = root.querySelector("[data-gtbp-content]");
      if (nextContent) nextContent.scrollTop = prevContentScrollTop;
    }
    lastRenderedNav = state.selectedNav;
    syncHostAttributes();

    // Mount reusable board view for selected room
    if (
      state.selectedNav !== "needsHuman" &&
      state.selectedNav !== "needsReassign" &&
      state.selectedNav !== "queued" &&
      state.selectedNav !== "active"
    ) {
      const contentEl = root.querySelector("[data-gtbp-content]");
      if (contentEl) {
        const navigation = createPageNavigation({
          api,
          invoke,
          canOpenHostRoute: state.overview?.bridge?.canOpenHostRoute === true,
        });
        boardController = mountTaskBoardView({
          root: contentEl,
          invoke,
          getLocale: () => state.locale,
          signal: api.signal,
          compact: false,
          initialScopeId: state.selectedNav,
          allowScopeSwitch: false,
          onNavigateThread: navigation.openThread,
          onNavigateRoom: navigation.openRoom,
          onBoardChanged: () => {
            void refreshSidebarCountsOnly();
          },
          onAutoCollabChange: () => {
            void refreshOuterShellOnly();
          },
        });
      }
    }
  }

  const stopLocale =
    typeof api.onLocaleChange === "function"
      ? api.onLocaleChange((nextLocale) => {
          state.locale = nextLocale;
          boardController?.setLocale(nextLocale);
          render();
        })
      : () => {};

  const stopColorScheme =
    typeof api.onColorSchemeChange === "function"
      ? api.onColorSchemeChange((nextScheme) => {
          const normalized = normalizeColorScheme(nextScheme);
          if (normalized === state.colorScheme) return;
          state.colorScheme = normalized;
          syncHostAttributes();
        })
      : () => {};

  let syncingSettings = false;
  let lastSyncedSettingsJson = null;
  let pendingSettingsValues = null;
  const flushSettingsSync = () => {
    if (disposed || syncingSettings || pendingSettingsValues === null) return;
    const nextValues = pendingSettingsValues;
    pendingSettingsValues = null;
    const normalized = JSON.stringify(cleanJson(nextValues ?? {}));
    if (normalized === lastSyncedSettingsJson) return;
    lastSyncedSettingsJson = normalized;
    syncingSettings = true;
    void invoke("settings.sync", nextValues)
      .then((res) => {
        if (disposed || !state.overview || !res) return;
        const prevMcp = state.overview.mcp;
        const prevSettings = state.overview.settings;
        const mcpChanged =
          prevMcp?.running !== res.mcp?.running ||
          prevMcp?.port !== res.mcp?.port ||
          prevSettings?.mcpEnabled !== res.settings?.mcpEnabled ||
          prevSettings?.hasToken !== res.settings?.hasToken;
        const collabChanged =
          prevSettings?.autoDispatchOnIdle !== res.settings?.autoDispatchOnIdle ||
          prevSettings?.backgroundDelegation !== res.settings?.backgroundDelegation ||
          prevSettings?.autoFailoverOnUnavailable !== res.settings?.autoFailoverOnUnavailable;
        state.overview = {
          ...state.overview,
          mcp: res.mcp ?? state.overview.mcp,
          settings: res.settings ?? state.overview.settings,
        };
        if (collabChanged) {
          void refreshOverview();
        } else if (mcpChanged) {
          render();
        }
      })
      .catch(() => {
        if (lastSyncedSettingsJson === normalized) {
          lastSyncedSettingsJson = null;
        }
      })
      .finally(() => {
        syncingSettings = false;
        if (pendingSettingsValues !== null && !disposed) {
          flushSettingsSync();
        }
      });
  };
  let groupsRefreshTimer = null;
  let sawInitialGroupsPush = false;
  const stopWatchGroups =
    api.threads && typeof api.threads.watchGroups === "function"
      ? api.threads.watchGroups(() => {
          if (disposed) return;
          if (!sawInitialGroupsPush) {
            sawInitialGroupsPush = true;
            return;
          }
          if (groupsRefreshTimer) clearTimeout(groupsRefreshTimer);
          groupsRefreshTimer = setTimeout(() => {
            groupsRefreshTimer = null;
            if (disposed) return;
            if (boardController) {
              void refreshOuterShellOnly();
              boardController.refresh({ silent: true });
            } else {
              void refreshOverview();
            }
          }, 120);
        })
      : () => {};

  const stopStorage =
    api.storage && typeof api.storage.onChange === "function"
      ? api.storage.onChange((values) => {
          if (disposed) return;
          pendingSettingsValues = values ?? {};
          flushSettingsSync();
        })
      : () => {};

  const ownerDoc = root?.ownerDocument || document;
  const onPageKeyDown = (e) => {
    if (disposed || e.defaultPrevented || e.key !== "Escape") return;
    if (state.showHelpModal) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation?.();
      state.showHelpModal = false;
      render();
    }
  };
  ownerDoc?.addEventListener?.("keydown", onPageKeyDown, true);

  await refreshOverview();

  return () => {
    disposed = true;
    ownerDoc?.removeEventListener?.("keydown", onPageKeyDown, true);
    if (toastTimer) clearTimeout(toastTimer);
    if (groupsRefreshTimer) clearTimeout(groupsRefreshTimer);
    stopLocale();
    stopColorScheme();
    if (typeof stopWatchGroups === "function") stopWatchGroups();
    stopStorage();
    boardController?.dispose();
    root.replaceChildren();
  };
}
