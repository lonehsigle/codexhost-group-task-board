import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const KNOWLEDGE_BASE_ID = "group-knowledge-base";
const KNOWLEDGE_BASE_TIMEOUT_MS = 5_000;
const MAX_REPORT_BYTES = 2 * 1024 * 1024;

/**
 * Stores full background reports. The knowledge base's staging area is preferred because it makes
 * them searchable; without it they stay in this extension's own data directory.
 */
function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export class ReportStore {
  #hostDataDir;
  #reportsDir;
  #fetch;

  constructor({ hostDataDir, dataDir, fetchImpl = fetch }) {
    this.#hostDataDir = hostDataDir;
    this.#reportsDir = path.join(dataDir, "reports");
    this.#fetch = fetchImpl;
  }

  async save({ roomId, task, conclusion, content }) {
    const bytes = Buffer.from(content, "utf8");
    const text = bytes.length > MAX_REPORT_BYTES ? bytes.subarray(0, MAX_REPORT_BYTES).toString("utf8") : content;
    const fileName = `background-report-${task.background.attempt}.md`;
    const label = `#${task.shortId} report ${task.background.attempt}`;
    const staged = await this.#saveToKnowledgeBase({ roomId, task, conclusion, text, fileName }).catch(() => null);
    if (staged) return { path: staged, label };
    const dir = path.join(this.#reportsDir, roomId, `task-${task.shortId}`);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const filePath = path.join(dir, fileName);
    await writeFile(filePath, text, { encoding: "utf8", mode: 0o600 });
    return { path: filePath, label };
  }

  async #saveToKnowledgeBase({ roomId, task, conclusion, text, fileName }) {
    const runtimePath = path.join(
      this.#hostDataDir,
      "host-extension-data",
      KNOWLEDGE_BASE_ID,
      "mcp-runtime.json",
    );
    const runtime = JSON.parse(await readFile(runtimePath, "utf8"));
    if (runtime.running !== true || runtime.hasToken === true) return null;
    if (runtime.pid !== undefined && !isPidAlive(runtime.pid)) return null;
    const url = new URL(runtime.url);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") return null;
    const res = await this.#fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "kb_task_staging",
          arguments: {
            action: "write",
            roomId,
            taskShortId: task.shortId,
            fileName,
            title: task.title,
            content: text,
            summary: conclusion,
            actor: "group-task-board",
          },
        },
      }),
      signal: AbortSignal.timeout(KNOWLEDGE_BASE_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const payload = await res.json();
    const filePath = payload?.result?.isError ? null : payload?.result?.structuredContent?.filePath;
    return typeof filePath === "string" && path.isAbsolute(filePath) ? filePath : null;
  }
}
