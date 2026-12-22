// `page` and `web` entries run in the same CH Web document, but Relay No-SW mode loads each
// module graph from its own Blob URLs, so module state is not shared: keep it on the window.
const WEB_NAVIGATION_KEY = Symbol.for("codexhost.group-task-board.openThread");

/** Let this extension's `page` reuse the `web` entry's native `api.navigate.openThread`. */
export function publishWebNavigation(win, openThread) {
  if (!win || typeof openThread !== "function") return () => {};
  win[WEB_NAVIGATION_KEY] = openThread;
  return () => {
    if (win[WEB_NAVIGATION_KEY] === openThread) delete win[WEB_NAVIGATION_KEY];
  };
}

/** Reload into CodexHost's own `?session=` / `?room=` deep link, keeping base path, query and hash. */
function openDeepLink(win, key, value) {
  const url = new URL(win.location.href);
  url.searchParams.delete("session");
  url.searchParams.delete("room");
  url.searchParams.set(key, value);
  win.location.assign(url.href);
}

/**
 * Resolve how the overview page opens a member session or group room.
 * `ctx.windows.showHost` always drives the Desktop Shell on the Host machine, so a browser or
 * phone viewing CH Web must navigate itself instead.
 */
export function createPageNavigation({ api, invoke, canOpenHostRoute, win = globalThis.window }) {
  if (typeof api?.navigate?.openThread === "function") {
    return {
      openThread: (threadId) => api.navigate.openThread(threadId),
      openRoom: canOpenHostRoute ? (roomId) => invoke("host.navigate", { roomId }) : null,
    };
  }
  const isBrowser =
    api?.hostTarget === "web" &&
    typeof win?.location?.assign === "function" &&
    typeof win.__codexhostHostNavigation?.onRoute !== "function";
  if (isBrowser) {
    return {
      openThread: async (threadId) => {
        const openThread = win[WEB_NAVIGATION_KEY];
        if (openThread) return openThread(threadId);
        return openDeepLink(win, "session", threadId);
      },
      openRoom: async (roomId) => openDeepLink(win, "room", roomId),
    };
  }
  return {
    openThread: canOpenHostRoute ? (threadId) => invoke("host.navigate", { threadId }) : null,
    openRoom: canOpenHostRoute ? (roomId) => invoke("host.navigate", { roomId }) : null,
  };
}
