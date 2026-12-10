import { mountTaskBoardView } from "../shared/board-view.mjs";
import { createTranslator } from "../shared/i18n.mjs";

const STRIP_ICON_SVG =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none">' +
      '<rect x="2.5" y="3" width="19" height="18" rx="4" fill="#3b5bfd" fill-opacity="0.14" stroke="#3b5bfd" stroke-width="1.8"/>' +
      '<circle cx="7.5" cy="8.5" r="1.4" fill="#10b981"/>' +
      '<rect x="10.8" y="7.5" width="7.2" height="2" rx="1" fill="#3b5bfd"/>' +
      '<circle cx="7.5" cy="12.5" r="1.4" fill="#f59e0b"/>' +
      '<rect x="10.8" y="11.5" width="5.8" height="2" rx="1" fill="#3b5bfd"/>' +
      '<circle cx="7.5" cy="16.5" r="1.4" fill="#3b82f6"/>' +
      '<rect x="10.8" y="15.5" width="4.8" height="2" rx="1" fill="#3b5bfd" fill-opacity="0.7"/>' +
      "</svg>",
  );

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

function detectContainerLocale(container) {
  return (
    container.closest?.("[lang]")?.getAttribute("lang") ||
    document.documentElement.lang ||
    navigator.language ||
    "en"
  );
}

export function activate(api) {
  const invoke = (method, params) =>
    api.backend.invoke(method, params === undefined ? undefined : cleanJson(params));

  const openThread =
    api.navigate && typeof api.navigate.openThread === "function"
      ? (threadId) => api.navigate.openThread(threadId)
      : null;

  // Keep backend MCP server in sync when users change settings in the extension detail modal.
  // Use `settings.sync` (read-only / no writeSettings) and deduplicate identical payloads so
  // `storage.onChange` can never trigger a `writeSettings -> extensions-changed` feedback loop.
  let syncingSettings = false;
  let lastSyncedSettingsJson = null;
  let pendingSettingsValues = null;
  const flushSettingsSync = () => {
    if (syncingSettings || api.signal.aborted || pendingSettingsValues === null) return;
    const nextValues = pendingSettingsValues;
    pendingSettingsValues = null;
    const normalized = JSON.stringify(cleanJson(nextValues ?? {}));
    if (normalized === lastSyncedSettingsJson) return;
    lastSyncedSettingsJson = normalized;
    syncingSettings = true;
    void invoke("settings.sync", nextValues)
      .catch(() => {
        if (lastSyncedSettingsJson === normalized) {
          lastSyncedSettingsJson = null;
        }
      })
      .finally(() => {
        syncingSettings = false;
        if (pendingSettingsValues !== null && !api.signal.aborted) {
          flushSettingsSync();
        }
      });
  };
  const stopStorage = api.storage.onChange((values) => {
    if (api.signal.aborted) return;
    pendingSettingsValues = values ?? {};
    flushSettingsSync();
  });
  api.track(stopStorage);

  if (api.rightSidebar && typeof api.rightSidebar.registerTab === "function") {
    const disposeTab = api.rightSidebar.registerTab({
      id: "task-board",
      title: { en: "Task Board", "zh-CN": "任务看板" },
      description: {
        en: "Group Chat shared task board synced with agents via local MCP",
        "zh-CN": "与群成员 MCP 实时联动的群聊共享任务协同看板",
      },
      icon: STRIP_ICON_SVG,
      keepMounted: true,
      showInGuide: true,
      pinInStrip: true,
      render(container, context) {
        const host = container.ownerDocument.createElement("div");
        host.className = "gtb-rightbar-root";
        container.replaceChildren(host);

        const resolveSessionRef = (sessionObj) => {
          if (!sessionObj) return null;
          if (typeof sessionObj === "string") return sessionObj.trim() || null;
          const candidate =
            sessionObj.roomId ||
            sessionObj.groupId ||
            sessionObj.threadId ||
            sessionObj.id ||
            "";
          return typeof candidate === "string" && candidate.trim() ? candidate.trim() : null;
        };

        const view = mountTaskBoardView({
          root: host,
          invoke,
          getLocale: () => detectContainerLocale(container),
          signal: context.signal,
          compact: true,
          initialSessionId: resolveSessionRef(context.roomId || context.groupId || context.sessionId),
          allowScopeSwitch: true,
          onNavigateThread: openThread,
          onTitleChange: ({ counts, locale }) => {
            if (typeof context.setTitle !== "function") return;
            const tr = createTranslator(locale);
            if ((counts?.needsHuman ?? 0) > 0) {
              context.setTitle(tr("tab.titleNeedsHuman", { count: counts.needsHuman }));
            } else if ((counts?.open ?? 0) > 0) {
              context.setTitle(tr("tab.titleCount", { count: counts.open }));
            } else {
              context.setTitle(null);
            }
          },
        });

        const stopSession = context.onSessionChange((nextSession) => {
          const ref = resolveSessionRef(nextSession);
          if (ref) {
            void view.setSession(ref);
          }
        });

        const langSource = container.closest?.("[lang]") ?? document.documentElement;
        const langObserver = new MutationObserver(() => {
          view.setLocale(detectContainerLocale(container));
        });
        langObserver.observe(langSource, { attributes: true, attributeFilter: ["lang"] });

        return () => {
          langObserver.disconnect();
          stopSession();
          view.dispose();
          if (typeof context.setTitle === "function") {
            context.setTitle(null);
          }
        };
      },
    });
    api.track(disposeTab);
  }
}
