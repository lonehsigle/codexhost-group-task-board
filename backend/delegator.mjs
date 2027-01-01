import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import path from "node:path";
import {
  buildHandoffPacket,
  evaluateMemberAvailability,
  findFallbackCandidates,
  MAX_AUTO_FAILOVER_PER_TASK,
} from "./handoff.mjs";
import {
  formatMemberLabel,
  getGroupRoom,
  getRoomLeader,
  neutralizeMentions,
  readGroupMessages,
} from "./rooms.mjs";
import {
  computeTaskDependencyState,
  isBackgroundActive,
  MAX_NOTE_LENGTH,
  resolveTaskAssigneeDisplay,
} from "./store.mjs";

const DEFAULT_POLL_INTERVAL_MS = 3_000;
const DEFAULT_WAKE_BACKOFF_MS = 30_000;
/** Bounds quota use: later starts stay queued until a slot frees up. */
export const MAX_ACTIVE_BACKGROUND_RUNS = 4;
export const MAX_DELEGATE_TASKS = 8;
const ACTOR = "background-delegation";
const WAKE_CONCLUSION_LENGTH = 300;
const MAX_PROMPT_LENGTH = 100_000;

const isTerminalTask = (task) => task.status === "done" || task.status === "cancelled";
const isLive = (state) => state === "starting" || state === "running" || state === "waiting";
const isZhLocale = (locale) => typeof locale === "string" && locale.toLowerCase().startsWith("zh");

/** Codes that mean the Host processed the request, so repeating it cannot help. */
function isPermanentApiError(error) {
  return error?.permanent === true;
}

function errorText(error) {
  return (error instanceof Error ? error.message : String(error)).slice(0, MAX_NOTE_LENGTH);
}

/** Two workspaces conflict when they are the same directory or one contains the other. */
export function workspacesOverlap(a, b) {
  if (!a || !b) return false;
  const inside = (child, parent) => {
    const rel = path.relative(parent, child);
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
  };
  return inside(a, b) || inside(b, a);
}

/**
 * Split a child's final reply into the short conclusion kept on the card and the full report
 * stored elsewhere. `outcome` is null when the child did not state one, so the card never
 * claims success on its behalf.
 */
export function parseDelegateReply(rawText) {
  const text = typeof rawText === "string" ? rawText.replace(/\r\n?/gu, "\n").trim() : "";
  const lines = text.split("\n");
  const marker = /^[*_`#\s]*(?:RESULT|结果)[*_`\s]*[:：][*_`\s]*(DONE|BLOCKED|完成|受阻)[*_`\s。.]*$/iu;
  const markerIdx = lines.slice(0, 5).findIndex((line) => marker.test(line));
  let outcome = null;
  let body = text;
  if (markerIdx !== -1) {
    const value = marker.exec(lines[markerIdx])[1].toLowerCase();
    outcome = value === "done" || value === "完成" ? "done" : "blocked";
    body = [...lines.slice(0, markerIdx), ...lines.slice(markerIdx + 1)].join("\n").trim();
  }
  const separator = /^\s*-{3,}\s*$/mu.exec(body);
  let conclusion = separator ? body.slice(0, separator.index).trim() : body;
  let report = separator ? body.slice(separator.index + separator[0].length).trim() : "";
  if (conclusion.length > MAX_NOTE_LENGTH) {
    report = body;
    conclusion = `${conclusion.slice(0, MAX_NOTE_LENGTH - 1).trimEnd()}…`;
  }
  return { outcome, conclusion, report };
}

export function buildDelegatePrompt({ task, board, room, readOnly, message = null, locale = "zh-CN" }) {
  const zh = isZhLocale(locale);
  const byShortId = new Map(board.tasks.map((item) => [item.shortId, item]));
  const inputs = (task.blockedBy ?? [])
    .map((dep) => (typeof dep === "number" ? byShortId.get(dep) : null))
    .filter((dep) => dep?.status === "done")
    .map((dep) => {
      const files = dep.artifacts.map((item) => item.path).join(", ");
      return `- #${dep.shortId} ${dep.title}${dep.progressNote ? `: ${dep.progressNote}` : ""}${files ? ` [${files}]` : ""}`;
    });
  const files = task.artifacts.map((item) => `- ${item.path}`);
  const latestHandoff =
    Array.isArray(task.handoffHistory) && task.handoffHistory.length > 0
      ? task.handoffHistory[task.handoffHistory.length - 1]
      : null;
  const handoffBlock = latestHandoff
    ? (() => {
        const lines = [];
        if (zh) {
          lines.push("# 交接上下文（接替前任继续推进）");
          if (latestHandoff.fromName) lines.push(`- 原负责人：${latestHandoff.fromName}`);
          if (latestHandoff.reason) lines.push(`- 移交原因：${latestHandoff.reason}`);
          if (task.progressNote) lines.push(`- 前任进展：${task.progressNote}`);
          if (latestHandoff.note) lines.push(`- 交接说明：${latestHandoff.note}`);
          if (latestHandoff.fromCwd && latestHandoff.toCwd && latestHandoff.fromCwd !== latestHandoff.toCwd) {
            lines.push(`- 工作区差异：前任目录为 \`${latestHandoff.fromCwd}\`，当前目录为 \`${latestHandoff.toCwd}\`，请先核对是否需要衔接前任变更。`);
          }
        } else {
          lines.push("# Handoff Context (Resuming from Previous Owner)");
          if (latestHandoff.fromName) lines.push(`- Previous owner: ${latestHandoff.fromName}`);
          if (latestHandoff.reason) lines.push(`- Handoff reason: ${latestHandoff.reason}`);
          if (task.progressNote) lines.push(`- Prior progress: ${task.progressNote}`);
          if (latestHandoff.note) lines.push(`- Handoff note: ${latestHandoff.note}`);
          if (latestHandoff.fromCwd && latestHandoff.toCwd && latestHandoff.fromCwd !== latestHandoff.toCwd) {
            lines.push(`- Workspace difference: previous owner used \`${latestHandoff.fromCwd}\` while your workspace is \`${latestHandoff.toCwd}\`.`);
          }
        }
        return lines.join("\n");
      })()
    : "";
  const parts = zh
    ? [
        `你在后台独立完成群聊「${room.title}」任务看板上的任务 #${task.shortId}。你看不到群聊内容，以下是全部已知信息。`,
        `# 任务\n${task.title}`,
        task.detail ? `# 说明\n${task.detail}` : "",
        handoffBlock,
        message ? `# 补充要求\n${message}` : "",
        inputs.length ? `# 前置任务结论\n${inputs.join("\n")}` : "",
        files.length ? `# 相关文件\n${files.join("\n")}` : "",
        [
          "# 边界",
          readOnly
            ? "- 本任务只读：不要修改、新建或删除工作区文件。"
            : "- 只改动完成本任务必需的文件。",
          "- 除非上面明确要求，不要提交、推送、部署、发布或对外发送内容。",
          "- 不要向群里发消息，不要再委派其他会话，也不要更新任务看板；结果会自动写回。",
          "- 缺少必须由人决定的信息时直接提问。",
        ].join("\n"),
        [
          "# 最后一条回复的格式",
          "第一行写「结果：完成」或「结果：受阻」。受阻包括未完成或未验证的情况。",
          "接着写不超过 200 字的结论：做了什么、改了哪些文件、如何验证、还有什么问题。",
          "如需附详细报告，另起一行写 ---，再写报告全文。",
        ].join("\n"),
      ]
    : [
        `You are completing task #${task.shortId} from the task board of group chat "${room.title}" on your own, in the background. You cannot see the chat; everything known is below.`,
        `# Task\n${task.title}`,
        task.detail ? `# Details\n${task.detail}` : "",
        handoffBlock,
        message ? `# Additional instructions\n${message}` : "",
        inputs.length ? `# Results of prerequisite tasks\n${inputs.join("\n")}` : "",
        files.length ? `# Related files\n${files.join("\n")}` : "",
        [
          "# Boundaries",
          readOnly
            ? "- This task is read-only: do not modify, create, or delete workspace files."
            : "- Change only the files this task needs.",
          "- Unless requested above, do not commit, push, deploy, publish, or send anything externally.",
          "- Do not post to the group, delegate to other sessions, or update the task board; your result is recorded automatically.",
          "- Ask a question when you need a decision only a human can make.",
        ].join("\n"),
        [
          "# Format of your last reply",
          'First line: "RESULT: DONE" or "RESULT: BLOCKED". Use BLOCKED for unfinished or unverified work.',
          "Then a conclusion of at most 120 words: what you did, files changed, how it was verified, open issues.",
          "For a detailed report, add a line containing only --- and put the full report after it.",
        ].join("\n"),
      ];
  return neutralizeMentions(parts.filter(Boolean).join("\n\n"), room).slice(0, MAX_PROMPT_LENGTH);
}

/** One message per finished batch; the receipt lets a retry detect that it was already posted. */
export function buildWakeMessage({ tasks, room, locale = "zh-CN" }) {
  const zh = isZhLocale(locale);
  const receipt = createHash("sha256")
    .update(tasks.map((task) => `${task.id}:${task.background.attempt}`).sort().join("|"))
    .digest("hex")
    .slice(0, 8);
  const label = (task) => {
    if (task.background.state === "failed") return zh ? "运行失败" : "run failed";
    if (task.background.outcome === "done") return zh ? "完成" : "done";
    if (task.background.outcome === "blocked") return zh ? "受阻" : "blocked";
    return zh ? "已结束，未说明结果" : "ended without a stated result";
  };
  const lines = tasks.map((task) => {
    const { name } = resolveTaskAssigneeDisplay(task, room);
    const raw = task.background.state === "failed" ? task.background.error : task.background.conclusion;
    const flat = (raw ?? "").replace(/\s+/gu, " ").trim();
    const conclusion =
      flat.length > WAKE_CONCLUSION_LENGTH ? `${flat.slice(0, WAKE_CONCLUSION_LENGTH - 1)}…` : flat;
    const report = task.background.reportPath
      ? zh
        ? `（完整报告：${task.background.reportPath}）`
        : ` (full report: ${task.background.reportPath})`
      : "";
    return `- #${task.shortId} ${task.title}${name ? ` · ${name}` : ""} · ${label(task)}${conclusion ? `\n  ${conclusion}` : ""}${report}`;
  });
  const content = zh
    ? [
        `[后台任务回执 ${receipt}] ${tasks.length} 个任务已结束：`,
        ...lines,
        "请核对结论并向用户汇总；只有需要细节时再打开完整报告。",
      ]
    : [
        `[Background receipt ${receipt}] ${tasks.length} task(s) finished:`,
        ...lines,
        "Check the conclusions and summarize for the user; open a full report only when you need the details.",
      ];
  return { receipt, content: neutralizeMentions(content.join("\n"), room) };
}

/**
 * Runs board tasks in child Threads outside the group, so their process never enters the room
 * timeline or teammates' context. State lives on the task, so tracking resumes after a restart.
 */
export class BackgroundDelegator {
  #store;
  #hostDataDir;
  #bridge;
  #reports;
  #isEnabled;
  #getAutoFailoverEnabled;
  #getLocale;
  #pollIntervalMs;
  #wakeBackoffMs;
  #timer = null;
  #disposed = false;
  #sweep = null;
  #launches = new Map();
  #wakeRetryAt = new Map();
  #lastWakeError = null;
  #wakeBlockedByLocalCli = false;

  constructor({
    store,
    hostDataDir,
    bridge,
    reports,
    isEnabled = () => false,
    getAutoFailoverEnabled = () => false,
    getLocale = () => "zh-CN",
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    wakeBackoffMs = DEFAULT_WAKE_BACKOFF_MS,
  }) {
    this.#store = store;
    this.#hostDataDir = hostDataDir;
    this.#bridge = bridge;
    this.#reports = reports;
    this.#isEnabled = isEnabled;
    this.#getAutoFailoverEnabled = getAutoFailoverEnabled;
    this.#getLocale = getLocale;
    this.#pollIntervalMs = Math.max(200, pollIntervalMs);
    this.#wakeBackoffMs = Math.max(0, wakeBackoffMs);
  }

  getStatus() {
    return {
      enabled: Boolean(this.#isEnabled()),
      autoFailoverEnabled: Boolean(this.#getAutoFailoverEnabled()),
      watching: this.#timer !== null,
      lastWakeError: this.#lastWakeError,
      wakeBlockedByLocalCli: this.#wakeBlockedByLocalCli,
    };
  }

  clearWakeBackoff() {
    this.#wakeRetryAt.clear();
    this.#lastWakeError = null;
    this.#wakeBlockedByLocalCli = false;
  }

  /** Children keep running: they belong to the Host, and the next start picks them up again. */
  stop() {
    this.#disposed = true;
    this.#stopTimer();
  }

  #stopTimer() {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** Wait for launches that a sweep left running. */
  async settle() {
    while (this.#launches.size > 0) await Promise.all(this.#launches.values());
  }

  async syncWatcher() {
    if (this.#disposed) return;
    const boards = await this.#store.listAllBoards();
    if (this.#disposed) return;
    const pending = boards.some((board) => board.tasks.some((task) => this.#needsSweep(task)));
    if (!pending) {
      this.#stopTimer();
    } else if (this.#timer === null) {
      this.#timer = setInterval(() => {
        void this.sweepOnce().catch(() => undefined);
      }, this.#pollIntervalMs);
      this.#timer.unref?.();
    }
  }

  #needsSweep(task) {
    const run = task.background;
    if (!run) return false;
    return isBackgroundActive(task) || this.#awaitsWake(task);
  }

  #awaitsWake(task) {
    const run = task.background;
    return Boolean(run && (run.state === "completed" || run.state === "failed") && !run.notifiedAt);
  }

  /** Queue tasks for background execution. Launching happens in the sweep, never in the caller's RPC. */
  async start({ scopeId, tasks, readOnly = false, message = null, actor = "human" }) {
    if (!this.#isEnabled()) {
      throw new Error("Background delegation is off. Turn it on from the task board first.");
    }
    const selectors = [...new Set((Array.isArray(tasks) ? tasks : [tasks]).map((item) => String(item ?? "").trim()))]
      .filter(Boolean);
    if (selectors.length === 0) throw new Error("Pass at least one task to delegate.");
    if (selectors.length > MAX_DELEGATE_TASKS) {
      throw new Error(`Delegate at most ${MAX_DELEGATE_TASKS} tasks at a time.`);
    }
    const room = await getGroupRoom(this.#hostDataDir, scopeId);
    if (!room) throw new Error("Background delegation is only available for local Group Chat rooms.");

    // Validate the whole batch first so a bad selector never leaves half of it running.
    let initialBoard = null;
    const found = [];
    for (const selector of selectors) {
      const item = await this.#store.getTask(scopeId, selector);
      if (!item) throw new Error(`Task not found: ${selector}`);
      initialBoard = item.board;
      if (!found.some((task) => task.id === item.task.id)) found.push(item.task);
    }
    for (const task of found) this.#assertStartable(task, room, initialBoard);

    const now = new Date().toISOString();
    let board = null;
    const started = [];
    for (const task of found) {
      const res = await this.#store.updateTask(
        scopeId,
        task.id,
        { dispatchState: "none", needsHuman: false, actor },
        {
          background: (run, current) => {
            this.#assertStartable(current, room, initialBoard);
            return {
              state: "queued",
              attempt: (run?.attempt ?? 0) + 1,
              readOnly: readOnly === true,
              message,
              requestedBy: actor,
              queuedAt: now,
              queueReason: null,
            };
          },
        },
      );
      board = res.board;
      started.push(res.task);
    }
    await this.syncWatcher();
    void this.sweepOnce().catch(() => undefined);
    return { board, room, tasks: started };
  }

  #assertStartable(task, room, board = null) {
    if (isTerminalTask(task)) throw new Error(`Task #${task.shortId} is already ${task.status}.`);
    if (isBackgroundActive(task)) throw new Error(`Task #${task.shortId} is already running in the background.`);
    const problem = this.#memberProblem(task, room, board);
    if (problem) throw new Error(`Task #${task.shortId}: ${problem}`);
  }

  #memberProblem(task, room, board = null) {
    const { member } = resolveTaskAssigneeDisplay(task, room);
    if (!member) return "assign it to a group member first; the run uses that member's agent and workspace.";
    const avail = evaluateMemberAvailability(member, board);
    if (!avail.available) {
      if (avail.unavailableReason === "member_remote") {
        return `${member.displayName} runs on another host, which background delegation does not support yet.`;
      }
      if (avail.unavailableReason === "member_unavailable") {
        return `${member.displayName} is marked unavailable on this board${avail.manualReason ? ` (${avail.manualReason})` : ""}. Reassign to a fallback member first.`;
      }
      if (avail.unavailableReason === "member_reply_failure") {
        return `${member.displayName} has ${avail.replyFailureCount} consecutive reply failures. Reassign to a healthy fallback member first.`;
      }
      return `${member.displayName} is ${member.status}. Assign an active member.`;
    }
    if (!member.harnessId) return `${member.displayName} has no known agent type.`;
    if (!(member.cwd ?? room.defaultCwd)) return `${member.displayName} has no workspace directory.`;
    return null;
  }

  async cancel({ scopeId, task: selector, actor = "human" }) {
    const found = await this.#store.getTask(scopeId, selector);
    if (!found) throw new Error(`Task not found: ${String(selector)}`);
    if (!isBackgroundActive(found.task)) {
      return { board: found.board, task: found.task, cancelled: false };
    }
    const { threadId } = found.task.background;
    // Stop the child first: if the Host refuses, the card must not claim that it stopped.
    if (threadId) {
      const res = await this.#bridge.cancelThread(threadId).catch((error) => {
        if (error?.code === "THREAD_NOT_FOUND") return null;
        throw error;
      });
      // Nothing was running: the child just ended, so record its result instead of discarding it.
      if (res?.cancelled === false && !isTerminalTask(found.task)) {
        await this.#observe(scopeId, found.task, new Map());
      }
    }
    const saved = await this.#store.updateTask(
      scopeId,
      found.task.id,
      { ...(isTerminalTask(found.task) ? {} : { status: "todo", needsHuman: false }), actor },
      {
        background: (run, current) =>
          isBackgroundActive(current) && run.attempt === found.task.background.attempt
            ? { ...run, state: "cancelled", finishedAt: new Date().toISOString() }
            : undefined,
      },
    );
    return { board: saved.board, task: saved.task, cancelled: saved.changed };
  }

  sweepOnce() {
    if (this.#disposed) return Promise.resolve();
    this.#sweep ??= this.#runSweep().finally(() => {
      this.#sweep = null;
    });
    return this.#sweep;
  }

  async #runSweep() {
    const boards = (await this.#store.listAllBoards()).filter((board) =>
      board.tasks.some((task) => this.#needsSweep(task)),
    );
    const runtime = boards.length > 0 ? await this.#bridge.getThreadRuntimeMap() : new Map();
    await Promise.all(
      boards.flatMap((board) =>
        board.tasks
          .filter((task) => isBackgroundActive(task))
          .map((task) => this.#observe(board.scopeId, task, runtime).catch(() => undefined)),
      ),
    );
    await this.#launchQueued();
    for (const board of boards) await this.#wakeLeader(board.scopeId).catch(() => undefined);
    await this.syncWatcher();
  }

  async #observe(scopeId, task, runtime) {
    const run = task.background;
    if (task.status === "cancelled") {
      await this.cancel({ scopeId, task: task.id, actor: ACTOR });
      return;
    }
    if (run.state === "starting") {
      // No launch in this process means the plugin restarted mid-request; the same requestId
      // returns the Thread that request created instead of starting a second one.
      if (!this.#launches.has(task.id)) this.#launch(scopeId, task);
      return;
    }
    if (!run.threadId) return;
    let snapshot;
    try {
      snapshot = await this.#bridge.readThreadResult(run.threadId);
    } catch (error) {
      if (error?.code !== "THREAD_NOT_FOUND") throw error;
      await this.#fail(scopeId, task, "The background session no longer exists.");
      return;
    }
    if (snapshot?.status === "completed") {
      await this.#complete(scopeId, task, snapshot);
    } else if (snapshot?.status === "failed" || snapshot?.status === "interrupted") {
      const reason =
        snapshot.result?.message ||
        (snapshot.status === "interrupted" ? "The background session was stopped." : "The background session failed.");
      await this.#fail(scopeId, task, reason);
    } else {
      const waiting =
        (snapshot?.pendingQuestions?.length ?? 0) > 0 || runtime.get(run.threadId)?.state === "waiting";
      const state = waiting ? "waiting" : "running";
      if (state === run.state) return;
      await this.#transition(scopeId, task, { needsHuman: waiting }, { state });
    }
  }

  /** Apply a change only while this exact attempt is still in the state it was read in. */
  #transition(scopeId, task, patch, change) {
    const { attempt, state } = task.background;
    return this.#store.updateTask(
      scopeId,
      task.id,
      { ...patch, actor: ACTOR },
      {
        background: (run) =>
          run && run.attempt === attempt && run.state === state ? { ...run, ...change } : undefined,
      },
    );
  }

  async #fail(scopeId, task, reason) {
    const error = String(reason).slice(0, MAX_NOTE_LENGTH);
    if (
      this.#isEnabled() &&
      this.#getAutoFailoverEnabled() &&
      !isTerminalTask(task) &&
      (task.autoFailoverCount ?? 0) < MAX_AUTO_FAILOVER_PER_TASK
    ) {
      const [room, board] = await Promise.all([
        getGroupRoom(this.#hostDataDir, scopeId).catch(() => null),
        this.#store.getBoard(scopeId).catch(() => null),
      ]);
      if (room && board) {
        const candidates = findFallbackCandidates(task, room, board, { sameGroupOnly: true });
        const picked = candidates.find((c) => {
          if (c.previouslyHandedOff) return false;
          const m = room.members.find((item) => item.memberId === c.memberId);
          return Boolean(m && m.harnessId && (m.cwd ?? room.defaultCwd));
        });
        if (picked) {
          const toMember = room.members.find((item) => item.memberId === picked.memberId);
          const { member: fromMember } = resolveTaskAssigneeDisplay(task, room);
          const packet = buildHandoffPacket({
            task: { ...task, background: { ...task.background, error } },
            room,
            fromMember,
            fromName: task.assignee,
            toMember,
            reason: "background_failed",
            note: error,
            locale: this.#getLocale(),
          });
          const now = new Date().toISOString();
          const retried = await this.#transition(
            scopeId,
            task,
            {
              status: "todo",
              needsHuman: false,
              assignee: formatMemberLabel(toMember),
              assigneeMemberId: toMember.memberId,
              roleGroupId: task.roleGroupId || picked.groupId || null,
              autoFailoverCount: (task.autoFailoverCount ?? 0) + 1,
              handoffEntry: {
                at: now,
                fromMemberId: fromMember?.memberId ?? task.assigneeMemberId ?? null,
                fromName: fromMember?.displayName ?? task.assignee ?? null,
                toMemberId: toMember.memberId,
                toName: formatMemberLabel(toMember),
                reason: "background_failed",
                note: error,
                actor: "board-failover",
                mode: "background",
                fromCwd: packet.fromCwd,
                toCwd: packet.toCwd,
                auto: true,
              },
            },
            {
              state: "queued",
              attempt: (task.background?.attempt ?? 1) + 1,
              threadId: null,
              prompt: null,
              error: null,
              outcome: null,
              conclusion: null,
              finishedAt: null,
              notifiedAt: null,
              queuedAt: now,
              queueReason: null,
            },
          );
          if (retried?.changed) {
            await this.syncWatcher();
            return retried;
          }
        }
      }
    }
    return this.#transition(
      scopeId,
      task,
      isTerminalTask(task) ? {} : { status: "blocked", needsHuman: true, progressNote: error },
      { state: "failed", error, finishedAt: new Date().toISOString() },
    );
  }

  async #complete(scopeId, task, snapshot) {
    const text = snapshot.result?.availability === "available" ? snapshot.result.text : "";
    const { outcome, conclusion, report } = parseDelegateReply(text);
    const saved = report
      ? await this.#reports.save({ roomId: scopeId, task, conclusion, content: report }).catch(() => null)
      : null;
    const note =
      conclusion ||
      (isZhLocale(this.#getLocale()) ? "会话已结束，但没有返回文字结论。" : "The session ended without a text conclusion.");
    const patch = isTerminalTask(task)
      ? {}
      : {
          progressNote: note,
          needsHuman: outcome === "blocked",
          ...(outcome === "done" ? { status: "done" } : outcome === "blocked" ? { status: "blocked" } : {}),
        };
    if (saved) patch.addArtifacts = [{ path: saved.path, label: saved.label }];
    await this.#transition(scopeId, task, patch, {
      state: "completed",
      outcome,
      conclusion: note,
      reportPath: saved?.path ?? null,
      finishedAt: new Date().toISOString(),
    });
  }

  async #workspaceOf(room, member) {
    const cwd = member.cwd ?? room.defaultCwd;
    return realpath(cwd).catch(() => path.resolve(cwd));
  }

  async #launchQueued() {
    if (!this.#isEnabled()) return;
    const boards = await this.#store.listAllBoards();
    const live = boards.flatMap((board) => board.tasks).filter((task) => isLive(task.background?.state));
    const locked = live.filter((task) => !task.background.readOnly).map((task) => task.background.cwd);
    let active = live.length;
    const queued = boards
      .flatMap((board) => board.tasks.map((task) => ({ board, task })))
      .filter(({ task }) => task.background?.state === "queued" && !isTerminalTask(task))
      .sort((a, b) => a.task.background.queuedAt.localeCompare(b.task.background.queuedAt) || a.task.shortId - b.task.shortId);

    for (const { board, task } of queued) {
      const room = await getGroupRoom(this.#hostDataDir, board.scopeId);
      const problem = room ? this.#memberProblem(task, room, board) : "the group no longer exists.";
      if (problem) {
        await this.#fail(board.scopeId, task, problem);
        continue;
      }
      const { member } = resolveTaskAssigneeDisplay(task, room);
      const cwd = await this.#workspaceOf(room, member);
      const byShortId = new Map(board.tasks.map((item) => [item.shortId, item]));
      const reason = !computeTaskDependencyState(task, byShortId).ready
        ? "deps_pending"
        : room.relayPaused
          ? "relay_paused"
          : active >= MAX_ACTIVE_BACKGROUND_RUNS
            ? "capacity"
            : !task.background.readOnly && locked.some((other) => workspacesOverlap(other, cwd))
              ? "workspace_busy"
              : null;
      if (reason) {
        if (reason !== task.background.queueReason) {
          await this.#transition(board.scopeId, task, {}, { queueReason: reason });
        }
        continue;
      }
      const saved = await this.#transition(
        board.scopeId,
        task,
        { status: "in_progress" },
        {
          state: "starting",
          queueReason: null,
          cwd,
          harnessId: member.harnessId,
          roleSlug: member.roleSlug,
          parentThreadId: member.threadId,
          startedAt: new Date().toISOString(),
          prompt: buildDelegatePrompt({
            task,
            board,
            room,
            readOnly: task.background.readOnly,
            message: task.background.message,
            locale: this.#getLocale(),
          }),
        },
      );
      if (!saved.changed) continue;
      active += 1;
      if (!task.background.readOnly) locked.push(cwd);
      this.#launch(board.scopeId, saved.task);
    }
  }

  #launch(scopeId, task) {
    const launch = this.#runLaunch(scopeId, task)
      .catch(() => undefined)
      .finally(() => this.#launches.delete(task.id));
    this.#launches.set(task.id, launch);
  }

  async #runLaunch(scopeId, task) {
    const run = task.background;
    let started;
    try {
      started = await this.#bridge.startDelegate({
        harnessId: run.harnessId,
        ...(run.roleSlug ? { roleSlug: run.roleSlug } : {}),
        task: run.prompt,
        taskName: `#${task.shortId} ${task.title}`.slice(0, 120),
        cwd: run.cwd,
        parentThreadId: run.parentThreadId,
        requestId: `gtb-${task.id}-${run.attempt}`,
      });
      if (!started?.threadId) throw Object.assign(new Error("The Host returned no session."), { permanent: true });
    } catch (error) {
      // An unanswered request may still have created the Thread. Leave the run "starting" so the
      // next sweep repeats the same requestId rather than reporting a failure that did not happen.
      if (isPermanentApiError(error)) await this.#fail(scopeId, task, errorText(error));
      return;
    }
    const saved = await this.#transition(scopeId, task, {}, {
      state: "running",
      threadId: started.threadId,
      prompt: null,
    });
    // Cancelled or deleted while the request was in flight: nothing tracks this child any more.
    if (!saved.changed) await this.#bridge.cancelThread(started.threadId);
  }

  /**
   * Wake the leader once everything still progressing has finished. A run waiting for the user does
   * not hold the receipt back, since the answer may take hours; it gets its own receipt later.
   */
  async #wakeLeader(scopeId) {
    if ((this.#wakeRetryAt.get(scopeId) ?? 0) > Date.now()) return;
    const board = await this.#store.getBoard(scopeId);
    const finished = board.tasks.filter((task) => this.#awaitsWake(task));
    if (finished.length === 0) return;
    const holding = board.tasks.some((task) => {
      const run = task.background;
      if (!run || !isBackgroundActive(task)) return false;
      if (run.state === "waiting") return false;
      if (run.state !== "queued") return true;
      return this.#isEnabled() && run.queueReason !== "deps_pending" && run.queueReason !== "relay_paused";
    });
    if (holding) return;
    const room = await getGroupRoom(this.#hostDataDir, scopeId);
    if (!room) return;
    const leader = getRoomLeader(room);
    const { receipt, content } = buildWakeMessage({ tasks: finished, room, locale: this.#getLocale() });
    try {
      const recent = await readGroupMessages(this.#hostDataDir, scopeId, { limit: 30 });
      if (!recent.messages.some((item) => (item.excerpt ?? "").includes(receipt))) {
        // Without an active leader the receipt is a notice, which wakes nobody.
        const target = leader?.status === "active" ? leader : null;
        await this.#bridge.postGroupMessage({
          roomId: scopeId,
          content: target ? content : content.slice(0, 1_950),
          targetMemberIds: target ? [target.memberId] : undefined,
          notice: !target,
        });
      }
    } catch (error) {
      this.#lastWakeError = errorText(error);
      this.#wakeBlockedByLocalCli = error?.code === "LOCAL_CLI_GROUP_POST_FORBIDDEN";
      this.#wakeRetryAt.set(scopeId, Date.now() + this.#wakeBackoffMs);
      return;
    }
    this.#wakeRetryAt.delete(scopeId);
    this.#lastWakeError = null;
    this.#wakeBlockedByLocalCli = false;
    const notifiedAt = new Date().toISOString();
    for (const task of finished) await this.#transition(scopeId, task, {}, { notifiedAt });
  }
}
