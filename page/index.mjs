import { mountTaskBoardView } from "../shared/board-view.mjs";
import {
  buildGroupMemoryProtocol,
  buildMcpSnippets,
  copyToClipboard,
  escapeHtml,
  formatRelativeTime,
} from "../shared/format.mjs";
import { createTranslator } from "../shared/i18n.mjs";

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

export async function mount(root, api) {
  const invoke = (method, params) =>
    api.backend.invoke(method, params === undefined ? undefined : cleanJson(params));

  const state = {
    locale: api.locale || "en",
    selectedNav: "needsHuman", // "needsHuman" | roomId
    showMcpPanel: true,
    snippetTab: "codex", // codex | claude | json | stdio | memoryRule
    overview: null,
    error: null,
    toast: null,
  };

  let boardController = null;
  let toastTimer = null;
  let disposed = false;

  const t = (key, vars) => createTranslator(state.locale)(key, vars);

  function showToast(message) {
    state.toast = message;
    const el = root.querySelector("[data-gtbp-toast]");
    if (el) {
      el.textContent = message;
      el.hidden = false;
    }
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      state.toast = null;
      const cur = root.querySelector("[data-gtbp-toast]");
      if (cur) cur.hidden = true;
    }, 2200);
  }

  async function refreshOverview() {
    if (disposed) return;
    try {
      const overview = await invoke("board.overview");
      if (disposed) return;
      state.overview = overview;
      state.error = null;
      if (
        state.selectedNav !== "needsHuman" &&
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
    const settings = overview?.settings ?? { mcpEnabled: true, mcpPort: 39741, hasToken: false };
    const snippets = buildMcpSnippets({
      url: mcp.url,
      sseUrl: mcp.sseUrl,
      stdioBridgePath: overview?.stdioBridgePath,
      hasToken: settings.hasToken,
    });
    const activeRoom =
      state.selectedNav !== "needsHuman"
        ? (overview?.rooms ?? []).find((r) => r.roomId === state.selectedNav) ?? null
        : (overview?.rooms ?? [])[0] ?? null;

    const snippetMap = {
      codex: snippets.codex,
      claude: snippets.claude,
      json: snippets.json,
      stdio: snippets.stdio,
      memoryRule: buildGroupMemoryProtocol({
        roomId: activeRoom?.roomId,
        roomTitle: activeRoom?.title,
        locale: state.locale,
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

    return `
      <section class="gtbp-mcp-card">
        <div class="gtbp-mcp-head">
          <div class="gtbp-mcp-head-left">
            <strong>${escapeHtml(t("page.mcpPanel"))}</strong>
            <span class="gtb-mcp-badge ${badgeClass}">
              <span class="gtb-dot"></span>${escapeHtml(badgeText)}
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
                  <button type="button" class="gtb-btn-primary gtbp-copy-snippet" data-gtbp-copy-snippet>${escapeHtml(t("detail.artifactCopy").replace("路径", "").trim() || "Copy")}</button>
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

  function renderNeedsHumanQueue(overview) {
    const items = overview?.needsHumanTasks ?? [];
    if (items.length === 0) {
      return `
        <div class="gtbp-queue-empty">
          <div class="gtb-empty-title">${escapeHtml(t("page.allNeedsHumanTitle"))}</div>
          <p class="gtb-empty-body">${escapeHtml(t("page.allNeedsHumanEmpty"))}</p>
        </div>
      `;
    }
    return `
      <div class="gtbp-queue">
        <h3 class="gtbp-queue-title">${escapeHtml(t("page.allNeedsHumanTitle"))} (${items.length})</h3>
        <div class="gtbp-queue-list">
          ${items
            .map(
              (task) => `
                <article class="gtb-card is-needs-human">
                  <div class="gtb-card-top">
                    <span class="gtb-meta-chip">${escapeHtml(task.roomTitle)}</span>
                    <span class="gtb-short-id">#${task.shortId}</span>
                    <span class="gtb-meta-chip">${escapeHtml(t(`status.${task.status}`))}</span>
                    <span class="gtb-meta-time">${escapeHtml(formatRelativeTime(task.updatedAt, t))}</span>
                  </div>
                  <div class="gtbp-queue-task-title">${escapeHtml(task.title)}</div>
                  ${task.progressNote ? `<p class="gtb-card-note">${escapeHtml(task.progressNote)}</p>` : ""}
                  <div class="gtb-card-actions">
                    <button type="button" class="gtb-btn-secondary" data-gtbp-open-room="${escapeHtml(task.scopeId)}">${escapeHtml(t("page.openRoom"))}</button>
                    <button type="button" class="gtb-btn-ghost" data-gtbp-clear-needs="${escapeHtml(task.scopeId)}" data-gtbp-task-id="${escapeHtml(task.id)}">${escapeHtml(t("page.resolveNeedsHuman"))}</button>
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
    if (boardController) {
      boardController.dispose();
      boardController = null;
    }

    const overview = state.overview;
    const rooms = overview?.rooms ?? [];
    const totalNeedsHuman = overview?.needsHumanTasks?.length ?? 0;

    root.innerHTML = `
      <div class="gtbp-wrap">
        <header class="gtbp-top">
          <div>
            <h1 class="gtbp-title">${escapeHtml(t("page.title"))}</h1>
            <p class="gtbp-subtitle">${escapeHtml(t("page.subtitle"))}</p>
          </div>
          <button type="button" class="gtb-btn-secondary" data-gtbp-refresh>${escapeHtml(t("header.refresh"))}</button>
        </header>

        ${state.error ? `<div class="gtb-error" role="alert">${escapeHtml(state.error)}</div>` : ""}

        ${renderMcpSection(overview)}

        <div class="gtbp-main">
          <aside class="gtbp-sidebar">
            <button type="button" class="gtbp-nav-item${state.selectedNav === "needsHuman" ? " is-active" : ""}" data-gtbp-nav="needsHuman">
              <span>${escapeHtml(t("page.navNeedsHuman"))}</span>
              ${totalNeedsHuman > 0 ? `<span class="gtbp-badge-warn">${totalNeedsHuman}</span>` : ""}
            </button>
            <div class="gtbp-nav-section">${escapeHtml(t("page.navRooms"))} (${rooms.length})</div>
            ${
              rooms.length === 0
                ? `<div class="gtb-muted gtbp-no-rooms">${escapeHtml(t("page.noRooms"))}</div>`
                : rooms
                    .map(
                      (r) => `
                        <button type="button" class="gtbp-nav-item${state.selectedNav === r.roomId ? " is-active" : ""}" data-gtbp-nav="${escapeHtml(r.roomId)}">
                          <span class="gtbp-nav-title">${escapeHtml(r.title)}</span>
                          <span class="gtbp-nav-badges">
                            ${r.counts.needsHuman > 0 ? `<span class="gtbp-badge-warn">${r.counts.needsHuman}</span>` : ""}
                            ${r.counts.open > 0 ? `<span class="gtbp-badge-open">${r.counts.open}</span>` : ""}
                          </span>
                        </button>
                      `,
                    )
                    .join("")
            }
          </aside>

          <main class="gtbp-content" data-gtbp-content>
            ${state.selectedNav === "needsHuman" ? renderNeedsHumanQueue(overview) : ""}
          </main>
        </div>

        <div class="gtb-toast" data-gtbp-toast hidden></div>
      </div>
    `;

    // Bind page events
    root.querySelector("[data-gtbp-refresh]")?.addEventListener("click", () => {
      void refreshOverview();
    });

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

    for (const btn of root.querySelectorAll("[data-gtbp-nav]")) {
      btn.addEventListener("click", () => {
        state.selectedNav = btn.getAttribute("data-gtbp-nav") || "needsHuman";
        render();
      });
    }

    for (const btn of root.querySelectorAll("[data-gtbp-open-room]")) {
      btn.addEventListener("click", () => {
        state.selectedNav = btn.getAttribute("data-gtbp-open-room") || "needsHuman";
        render();
      });
    }

    for (const btn of root.querySelectorAll("[data-gtbp-clear-needs]")) {
      btn.addEventListener("click", async () => {
        const scopeId = btn.getAttribute("data-gtbp-clear-needs");
        const taskId = btn.getAttribute("data-gtbp-task-id");
        if (!scopeId || !taskId) return;
        await invoke("task.update", { scopeId, taskId, patch: { needsHuman: false, actor: "human" } });
        await refreshOverview();
      });
    }

    for (const btn of root.querySelectorAll("[data-gtbp-mark-done]")) {
      btn.addEventListener("click", async () => {
        const scopeId = btn.getAttribute("data-gtbp-mark-done");
        const taskId = btn.getAttribute("data-gtbp-task-id");
        if (!scopeId || !taskId) return;
        await invoke("task.update", { scopeId, taskId, patch: { status: "done", actor: "human" } });
        await refreshOverview();
      });
    }

    // Mount reusable board view for selected room
    if (state.selectedNav !== "needsHuman") {
      const contentEl = root.querySelector("[data-gtbp-content]");
      if (contentEl) {
        boardController = mountTaskBoardView({
          root: contentEl,
          invoke,
          getLocale: () => state.locale,
          signal: api.signal,
          compact: false,
          initialScopeId: state.selectedNav,
          allowScopeSwitch: false,
          onBoardChanged: () => {
            // Keep sidebar counts updated after mutations.
            void invoke("board.overview")
              .then((next) => {
                if (!disposed) state.overview = next;
              })
              .catch(() => undefined);
          },
        });
      }
    }
  }

  const stopLocale = api.onLocaleChange((nextLocale) => {
    state.locale = nextLocale;
    boardController?.setLocale(nextLocale);
    render();
  });

  const stopStorage = api.storage.onChange((values) => {
    void invoke("settings.apply", values)
      .then(() => refreshOverview())
      .catch(() => undefined);
  });

  await refreshOverview();

  return () => {
    disposed = true;
    if (toastTimer) clearTimeout(toastTimer);
    stopLocale();
    stopStorage();
    boardController?.dispose();
    root.replaceChildren();
  };
}
