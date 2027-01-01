import { open, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ARTIFACT_MAX_TEXT_BYTES = 256 * 1024; // 256 KiB
// Bounded so Base64 data URL + JSON envelope stays strictly under CodexHost's 2 MiB backend IPC frame limit.
export const ARTIFACT_MAX_MEDIA_BYTES = 1344 * 1024; // ~1.31 MiB raw (~1.75 MiB base64)
export const ARTIFACT_MAX_DIR_ENTRIES = 80;
// Bounded strictly under CodexHost's ARTIFACT_INLINE_FILE_MAX_BYTES (1.5 MiB) and 2 MiB IPC frame limit.
export const HOST_ARTIFACT_MAX_BYTES = 1_000_000;
const HOST_ARTIFACT_TITLE_MAX_CHARS = 120;
const HOST_ARTIFACT_NOTE_MAX_CHARS = 200;

const HOST_USER_DOCUMENT_EXTS = new Set([".md", ".markdown"]);
const HOST_USER_DIAGRAM_EXTS = new Set([".excalidraw", ".mmd", ".mermaid", ".svg"]);
const HOST_USER_WEB_EXTS = new Set([".html", ".htm"]);

const CODE_FENCE_LANG_BY_EXT = new Map([
  [".js", "js"],
  [".mjs", "js"],
  [".cjs", "js"],
  [".ts", "ts"],
  [".tsx", "tsx"],
  [".jsx", "jsx"],
  [".json", "json"],
  [".jsonl", "json"],
  [".ndjson", "json"],
  [".yml", "yaml"],
  [".yaml", "yaml"],
  [".toml", "toml"],
  [".xml", "xml"],
  [".css", "css"],
  [".scss", "scss"],
  [".less", "less"],
  [".py", "python"],
  [".rb", "ruby"],
  [".go", "go"],
  [".rs", "rust"],
  [".java", "java"],
  [".kt", "kotlin"],
  [".swift", "swift"],
  [".c", "c"],
  [".h", "c"],
  [".cpp", "cpp"],
  [".cs", "csharp"],
  [".sql", "sql"],
  [".sh", "bash"],
  [".zsh", "zsh"],
  [".bash", "bash"],
  [".diff", "diff"],
  [".patch", "diff"],
  [".csv", "csv"],
  [".ini", "ini"],
  [".vue", "vue"],
  [".svelte", "svelte"],
  [".graphql", "graphql"],
  [".mdx", "markdown"],
]);

const IMAGE_MIMES = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".bmp", "image/bmp"],
  [".ico", "image/x-icon"],
  [".avif", "image/avif"],
]);

const AUDIO_MIMES = new Map([
  [".mp3", "audio/mpeg"],
  [".wav", "audio/wav"],
  [".ogg", "audio/ogg"],
  [".m4a", "audio/mp4"],
  [".flac", "audio/flac"],
  [".aac", "audio/aac"],
]);

const VIDEO_MIMES = new Map([
  [".mp4", "video/mp4"],
  [".mov", "video/quicktime"],
  [".webm", "video/webm"],
  [".m4v", "video/mp4"],
]);

const MARKDOWN_EXTS = new Set([".md", ".mdx", ".markdown"]);

const TEXT_EXTS = new Set([
  ".txt",
  ".log",
  ".json",
  ".jsonl",
  ".ndjson",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".jsx",
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".html",
  ".htm",
  ".xml",
  ".svg",
  ".yml",
  ".yaml",
  ".toml",
  ".ini",
  ".cfg",
  ".conf",
  ".env",
  ".properties",
  ".sh",
  ".zsh",
  ".bash",
  ".fish",
  ".py",
  ".rb",
  ".php",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".kts",
  ".swift",
  ".c",
  ".h",
  ".cc",
  ".cpp",
  ".hpp",
  ".cs",
  ".sql",
  ".graphql",
  ".gql",
  ".csv",
  ".tsv",
  ".diff",
  ".patch",
  ".vue",
  ".svelte",
  ".astro",
  ".dockerfile",
  ".gitignore",
  ".gitattributes",
  ".editorconfig",
  ".npmrc",
  ".lock",
]);

const TEXT_BASENAMES = new Set([
  "readme",
  "license",
  "makefile",
  "dockerfile",
  "procfile",
  "gemfile",
  "rakefile",
  "cmakelists.txt",
  ".gitignore",
  ".env",
  ".env.example",
  ".env.local",
]);

async function readHeadBuffer(filePath, maxBytes) {
  const handle = await open(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await handle.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function looksLikeTextBuffer(buf) {
  if (!buf || buf.length === 0) return true;
  const sampleLen = Math.min(buf.length, 4096);
  let suspicious = 0;
  for (let i = 0; i < sampleLen; i += 1) {
    const b = buf[i];
    if (b === 0) return false;
    if (b < 7 || (b > 13 && b < 32 && b !== 27)) {
      suspicious += 1;
    }
  }
  return suspicious / sampleLen < 0.05;
}

export function resolveArtifactLocalPath(rawPath, defaultCwd = null) {
  const trimmed = String(rawPath ?? "").trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error("Invalid artifact path.");
  }
  if (/^file:\/\//iu.test(trimmed)) {
    return fileURLToPath(trimmed);
  }
  let expanded = trimmed;
  if (expanded === "~") {
    expanded = homedir();
  } else if (expanded.startsWith("~/") || expanded.startsWith("~\\")) {
    expanded = path.join(homedir(), expanded.slice(2));
  }
  if (path.isAbsolute(expanded)) {
    return path.normalize(expanded);
  }
  if (typeof defaultCwd === "string" && defaultCwd.trim()) {
    return path.resolve(defaultCwd.trim(), expanded);
  }
  return path.resolve(expanded);
}

/**
 * Safely inspect and build a read-only preview payload for a task artifact.
 * Supports remote http(s) URLs, images, audio/video, Markdown, text/code, and directories.
 */
export async function previewArtifact({
  rawPath,
  kind = null,
  label = null,
  defaultCwd = null,
  fallbackCwds = null,
}) {
  const trimmed = typeof rawPath === "string" ? rawPath.trim() : "";
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error("path is required");
  }

  if (/^https?:\/\//iu.test(trimmed)) {
    let urlName = label || trimmed;
    try {
      const parsed = new URL(trimmed);
      if (!label) {
        const seg = parsed.pathname.split("/").filter(Boolean).pop();
        urlName = seg || parsed.host;
      }
    } catch {
      // Keep raw string fallback.
    }
    return {
      exists: true,
      previewType: "url",
      rawPath: trimmed,
      resolvedPath: trimmed,
      url: trimmed,
      fileName: urlName,
      ext: "",
      mime: null,
      size: null,
      mtime: null,
      truncated: false,
    };
  }

  let resolvedPath = resolveArtifactLocalPath(trimmed, defaultCwd);
  let info;
  let lastStatError = null;
  try {
    info = await stat(resolvedPath);
  } catch (error) {
    lastStatError = error;
    // For relative paths in CodexHost v0.49+ projectless rooms, also probe projectlessWorkspace directories.
    const isRelativeInput =
      !/^file:\/\//iu.test(trimmed) &&
      trimmed !== "~" &&
      !trimmed.startsWith("~/") &&
      !trimmed.startsWith("~\\") &&
      !path.isAbsolute(trimmed);
    if (isRelativeInput && Array.isArray(fallbackCwds)) {
      for (const altCwd of fallbackCwds) {
        if (typeof altCwd !== "string" || !altCwd.trim()) continue;
        const candidatePath = resolveArtifactLocalPath(trimmed, altCwd);
        if (candidatePath === resolvedPath) continue;
        try {
          info = await stat(candidatePath);
          resolvedPath = candidatePath;
          lastStatError = null;
          break;
        } catch {
          // Keep trying remaining fallback directories.
        }
      }
    }
  }
  const fileName = path.basename(resolvedPath) || label || trimmed;
  const ext = path.extname(resolvedPath).toLowerCase();

  if (!info) {
    return {
      exists: false,
      previewType: "missing",
      rawPath: trimmed,
      resolvedPath,
      fileName,
      ext,
      mime: null,
      size: null,
      mtime: null,
      truncated: false,
      errorCode: typeof lastStatError?.code === "string" ? lastStatError.code : "ENOENT",
    };
  }

  const mtime = Number.isFinite(info.mtimeMs) ? new Date(info.mtimeMs).toISOString() : null;

  if (info.isDirectory()) {
    const dirents = await readdir(resolvedPath, { withFileTypes: true });
    const sorted = [...dirents].sort((a, b) => {
      const dirDiff = (b.isDirectory() ? 1 : 0) - (a.isDirectory() ? 1 : 0);
      if (dirDiff !== 0) return dirDiff;
      return a.name.localeCompare(b.name);
    });
    const entries = sorted.slice(0, ARTIFACT_MAX_DIR_ENTRIES).map((entry) => ({
      name: entry.name,
      isDir: entry.isDirectory(),
      fullPath: path.join(resolvedPath, entry.name),
    }));
    return {
      exists: true,
      previewType: "directory",
      rawPath: trimmed,
      resolvedPath,
      fileName,
      ext: "",
      mime: null,
      size: null,
      mtime,
      entries,
      totalEntries: sorted.length,
      truncated: sorted.length > ARTIFACT_MAX_DIR_ENTRIES,
    };
  }

  if (!info.isFile()) {
    return {
      exists: true,
      previewType: "binary",
      rawPath: trimmed,
      resolvedPath,
      fileName,
      ext,
      mime: null,
      size: info.size,
      mtime,
      truncated: false,
    };
  }

  const size = info.size;

  // Image preview (SVG intentionally handled as text below to avoid any script execution risk).
  const imageMime = IMAGE_MIMES.get(ext);
  if (imageMime) {
    if (size > ARTIFACT_MAX_MEDIA_BYTES) {
      return {
        exists: true,
        previewType: "too_large",
        mediaCategory: "image",
        rawPath: trimmed,
        resolvedPath,
        fileName,
        ext,
        mime: imageMime,
        size,
        mtime,
        maxBytes: ARTIFACT_MAX_MEDIA_BYTES,
        truncated: false,
      };
    }
    const buf = await readFile(resolvedPath);
    return {
      exists: true,
      previewType: "image",
      rawPath: trimmed,
      resolvedPath,
      fileName,
      ext,
      mime: imageMime,
      size,
      mtime,
      dataUrl: `data:${imageMime};base64,${buf.toString("base64")}`,
      truncated: false,
    };
  }

  // Audio preview
  const audioMime = AUDIO_MIMES.get(ext) || (ext === ".webm" && kind === "audio" ? "audio/webm" : null);
  if (audioMime) {
    if (size > ARTIFACT_MAX_MEDIA_BYTES) {
      return {
        exists: true,
        previewType: "too_large",
        mediaCategory: "audio",
        rawPath: trimmed,
        resolvedPath,
        fileName,
        ext,
        mime: audioMime,
        size,
        mtime,
        maxBytes: ARTIFACT_MAX_MEDIA_BYTES,
        truncated: false,
      };
    }
    const buf = await readFile(resolvedPath);
    return {
      exists: true,
      previewType: "audio",
      rawPath: trimmed,
      resolvedPath,
      fileName,
      ext,
      mime: audioMime,
      size,
      mtime,
      dataUrl: `data:${audioMime};base64,${buf.toString("base64")}`,
      truncated: false,
    };
  }

  // Video preview
  const videoMime = VIDEO_MIMES.get(ext);
  if (videoMime) {
    if (size > ARTIFACT_MAX_MEDIA_BYTES) {
      return {
        exists: true,
        previewType: "too_large",
        mediaCategory: "video",
        rawPath: trimmed,
        resolvedPath,
        fileName,
        ext,
        mime: videoMime,
        size,
        mtime,
        maxBytes: ARTIFACT_MAX_MEDIA_BYTES,
        truncated: false,
      };
    }
    const buf = await readFile(resolvedPath);
    return {
      exists: true,
      previewType: "video",
      rawPath: trimmed,
      resolvedPath,
      fileName,
      ext,
      mime: videoMime,
      size,
      mtime,
      dataUrl: `data:${videoMime};base64,${buf.toString("base64")}`,
      truncated: false,
    };
  }

  // Markdown preview
  if (MARKDOWN_EXTS.has(ext)) {
    const truncated = size > ARTIFACT_MAX_TEXT_BYTES;
    const buf = await readHeadBuffer(resolvedPath, Math.min(size, ARTIFACT_MAX_TEXT_BYTES));
    return {
      exists: true,
      previewType: "markdown",
      rawPath: trimmed,
      resolvedPath,
      fileName,
      ext,
      mime: "text/markdown",
      size,
      mtime,
      text: buf.toString("utf8"),
      truncated,
      maxBytes: ARTIFACT_MAX_TEXT_BYTES,
    };
  }

  // Known text/code extensions or heuristic plain-text detection
  const lowerBase = fileName.toLowerCase();
  const isKnownText = TEXT_EXTS.has(ext) || TEXT_BASENAMES.has(lowerBase);
  const readLen = Math.min(size, ARTIFACT_MAX_TEXT_BYTES);
  const buf = readLen > 0 ? await readHeadBuffer(resolvedPath, readLen) : Buffer.alloc(0);

  if (isKnownText || looksLikeTextBuffer(buf)) {
    return {
      exists: true,
      previewType: "text",
      rawPath: trimmed,
      resolvedPath,
      fileName,
      ext,
      mime: "text/plain",
      size,
      mtime,
      text: buf.toString("utf8"),
      truncated: size > ARTIFACT_MAX_TEXT_BYTES,
      maxBytes: ARTIFACT_MAX_TEXT_BYTES,
    };
  }

  return {
    exists: true,
    previewType: "binary",
    rawPath: trimmed,
    resolvedPath,
    fileName,
    ext,
    mime: "application/octet-stream",
    size,
    mtime,
    truncated: false,
  };
}

function clipText(raw, maxChars) {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  if (s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(1, maxChars - 1))}…`;
}

function shellQuoteSingle(value) {
  return `'${String(value ?? "").replace(/'/gu, `'\\''`)}'`;
}

function sanitizeHostEntryName(rawName, requiredExt, fallbackBase = "artifact") {
  const cleaned = String(rawName ?? "")
    .replace(/[\\/\0\x00-\x1f\x7f]+/gu, "-")
    .replace(/^\.+|\.+$/gu, "")
    .replace(/\s+/gu, "-")
    .replace(/-+/gu, "-")
    .trim();
  const extLower = requiredExt.toLowerCase();
  const hasSameExt = cleaned.toLowerCase().endsWith(extLower);
  const rawStem = hasSameExt ? cleaned.slice(0, -extLower.length) : cleaned;
  const stem = (rawStem.replace(/^\.+|\.+$/gu, "") || fallbackBase).slice(
    0,
    Math.max(1, 96 - extLower.length),
  );
  return `${stem}${extLower}`;
}

function wrapContentInMarkdownFence(text, lang = "") {
  const body = String(text ?? "");
  const fence = body.includes("```") ? "````" : "```";
  return `${fence}${lang}\n${body}${body.endsWith("\n") ? "" : "\n"}${fence}`;
}

async function resolveAndStatArtifactPath(trimmed, defaultCwd, fallbackCwds) {
  let resolvedPath = resolveArtifactLocalPath(trimmed, defaultCwd);
  let info = null;
  let lastStatError = null;
  try {
    info = await stat(resolvedPath);
  } catch (error) {
    lastStatError = error;
    const isRelativeInput =
      !/^file:\/\//iu.test(trimmed) &&
      trimmed !== "~" &&
      !trimmed.startsWith("~/") &&
      !trimmed.startsWith("~\\") &&
      !path.isAbsolute(trimmed);
    if (isRelativeInput && Array.isArray(fallbackCwds)) {
      for (const altCwd of fallbackCwds) {
        if (typeof altCwd !== "string" || !altCwd.trim()) continue;
        const candidatePath = resolveArtifactLocalPath(trimmed, altCwd);
        if (candidatePath === resolvedPath) continue;
        try {
          info = await stat(candidatePath);
          resolvedPath = candidatePath;
          lastStatError = null;
          break;
        } catch {
          // Continue probing fallback directories.
        }
      }
    }
  }
  return { resolvedPath, info, lastStatError };
}

function buildCliImportCommand({ resolvedPath, title, isDirectory = false }) {
  const flag = isDirectory ? "--dir" : "--file";
  const parts = ["codexhost", "artifact", "create", flag, shellQuoteSingle(resolvedPath)];
  if (title) {
    parts.push("--title", shellQuoteSingle(clipText(title, HOST_ARTIFACT_TITLE_MAX_CHARS)));
  }
  return parts.join(" ");
}

function buildPushNote({ task, room, locale = "zh-CN" }) {
  const isZh = typeof locale === "string" && locale.toLowerCase().startsWith("zh");
  const roomPart = room?.title ? (isZh ? `（${room.title}）` : ` (${room.title})`) : "";
  const taskPart = task?.shortId
    ? isZh
      ? `任务 #${task.shortId}`
      : `Task #${task.shortId}`
    : isZh
      ? "任务看板"
      : "Task Board";
  const raw = isZh
    ? `来自群聊任务看板 · ${taskPart}${roomPart}`
    : `Synced from Group Task Board · ${taskPart}${roomPart}`;
  return clipText(raw, HOST_ARTIFACT_NOTE_MAX_CHARS);
}

/**
 * Prepare a task artifact payload suitable for CodexHost's user-level Web Artifacts RPC
 * (`codexhost/artifacts/createUser` & `codexhost/artifacts/updateUserEdit`), with clean
 * CLI fallback commands for binary files, directories, or oversized files.
 */
export async function prepareHostArtifactPush({
  rawPath,
  label = null,
  task = null,
  room = null,
  defaultCwd = null,
  fallbackCwds = null,
  locale = "zh-CN",
}) {
  const trimmed = typeof rawPath === "string" ? rawPath.trim() : "";
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error("path is required");
  }
  const projectPath =
    typeof room?.defaultCwd === "string" && room.defaultCwd.trim()
      ? room.defaultCwd.trim()
      : typeof defaultCwd === "string" && defaultCwd.trim()
        ? defaultCwd.trim()
        : null;
  const note = buildPushNote({ task, room, locale });
  const isZh = typeof locale === "string" && locale.toLowerCase().startsWith("zh");

  // External HTTP(S) URLs are packaged into a clean Markdown reference document.
  if (/^https?:\/\//iu.test(trimmed)) {
    let urlDisplay = label && label.trim() ? label.trim() : trimmed;
    let urlSlug = "link";
    try {
      const parsed = new URL(trimmed);
      const seg = parsed.pathname.split("/").filter(Boolean).pop();
      if (!label || !label.trim()) urlDisplay = seg || parsed.host;
      urlSlug = seg || parsed.host || "link";
    } catch {
      // Keep raw fallback.
    }
    const title = clipText(
      task?.shortId ? `#${task.shortId} ${urlDisplay}` : urlDisplay,
      HOST_ARTIFACT_TITLE_MAX_CHARS,
    );
    const entryPath = sanitizeHostEntryName(urlSlug, ".md", "reference");
    const lines = [
      `# ${urlDisplay}`,
      "",
      isZh ? `- **外部链接**：[${trimmed}](${trimmed})` : `- **External Link**: [${trimmed}](${trimmed})`,
    ];
    if (task?.shortId) {
      lines.push(
        isZh
          ? `- **所属任务**：#${task.shortId} ${task.title ?? ""}`.trim()
          : `- **Task**: #${task.shortId} ${task.title ?? ""}`.trim(),
      );
    }
    if (room?.title) {
      lines.push(isZh ? `- **所属群聊**：${room.title}` : `- **Group Room**: ${room.title}`);
    }
    const content = `${lines.join("\n")}\n`;
    return {
      supported: true,
      mode: "url",
      wrapped: true,
      kind: "document",
      title,
      entryPath,
      content,
      projectPath,
      note,
      resolvedPath: trimmed,
      byteLength: Buffer.byteLength(content, "utf8"),
      truncated: false,
      cliFallbackCommand: null,
    };
  }

  const { resolvedPath, info } = await resolveAndStatArtifactPath(
    trimmed,
    defaultCwd,
    fallbackCwds,
  );
  const fileName = path.basename(resolvedPath) || label || trimmed;
  const ext = path.extname(resolvedPath).toLowerCase();
  const baseTitle = label && label.trim() ? label.trim() : fileName;
  const title = clipText(
    task?.shortId && !baseTitle.startsWith(`#${task.shortId}`)
      ? `#${task.shortId} ${baseTitle}`
      : baseTitle,
    HOST_ARTIFACT_TITLE_MAX_CHARS,
  );

  if (!info) {
    return {
      supported: false,
      reason: "missing",
      resolvedPath,
      fileName,
      ext,
      cliFallbackCommand: null,
    };
  }

  if (info.isDirectory()) {
    return {
      supported: false,
      reason: "directory",
      resolvedPath,
      fileName,
      ext: "",
      cliFallbackCommand: buildCliImportCommand({ resolvedPath, title, isDirectory: true }),
    };
  }

  if (!info.isFile()) {
    return {
      supported: false,
      reason: "binary",
      resolvedPath,
      fileName,
      ext,
      cliFallbackCommand: buildCliImportCommand({ resolvedPath, title }),
    };
  }

  const size = info.size;
  const cliFallbackCommand = buildCliImportCommand({ resolvedPath, title });

  // Binary media types (images other than SVG, audio, video) require Agent CLI upload.
  if (IMAGE_MIMES.has(ext) || AUDIO_MIMES.has(ext) || VIDEO_MIMES.has(ext)) {
    return {
      supported: false,
      reason: "binary",
      resolvedPath,
      fileName,
      ext,
      size,
      cliFallbackCommand,
    };
  }

  if (size > HOST_ARTIFACT_MAX_BYTES) {
    return {
      supported: false,
      reason: "too_large",
      resolvedPath,
      fileName,
      ext,
      size,
      maxBytes: HOST_ARTIFACT_MAX_BYTES,
      cliFallbackCommand,
    };
  }

  // Native CodexHost user-create kinds: document (.md/.markdown), diagram (.svg/.mmd/.mermaid/.excalidraw), web (.html/.htm).
  const nativeKind = HOST_USER_DOCUMENT_EXTS.has(ext)
    ? "document"
    : HOST_USER_DIAGRAM_EXTS.has(ext)
      ? "diagram"
      : HOST_USER_WEB_EXTS.has(ext)
        ? "web"
        : null;

  if (nativeKind) {
    const content = await readFile(resolvedPath, "utf8");
    const byteLength = Buffer.byteLength(content, "utf8");
    if (byteLength > HOST_ARTIFACT_MAX_BYTES) {
      return {
        supported: false,
        reason: "too_large",
        resolvedPath,
        fileName,
        ext,
        size: byteLength,
        maxBytes: HOST_ARTIFACT_MAX_BYTES,
        cliFallbackCommand,
      };
    }
    return {
      supported: true,
      mode: "file",
      wrapped: false,
      kind: nativeKind,
      title,
      entryPath: sanitizeHostEntryName(fileName, ext, nativeKind),
      content,
      projectPath,
      note,
      resolvedPath,
      byteLength,
      truncated: false,
      cliFallbackCommand,
    };
  }

  // Other UTF-8 text / source code files: wrap into a Markdown document so CodexHost Artifacts accepts & renders them cleanly.
  const lowerBase = fileName.toLowerCase();
  const isKnownText =
    MARKDOWN_EXTS.has(ext) || TEXT_EXTS.has(ext) || TEXT_BASENAMES.has(lowerBase);
  const headBuf = size > 0 ? await readHeadBuffer(resolvedPath, Math.min(size, 4096)) : Buffer.alloc(0);
  if (!isKnownText && !looksLikeTextBuffer(headBuf)) {
    return {
      supported: false,
      reason: "binary",
      resolvedPath,
      fileName,
      ext,
      size,
      cliFallbackCommand,
    };
  }

  const rawText = await readFile(resolvedPath, "utf8");
  const lang = CODE_FENCE_LANG_BY_EXT.get(ext) ?? "";
  const headerLines = [
    `# ${baseTitle}`,
    "",
    isZh ? `> 来源路径：\`${resolvedPath}\`` : `> Source path: \`${resolvedPath}\``,
  ];
  if (task?.shortId) {
    headerLines.push(
      isZh
        ? `> 所属任务：#${task.shortId} ${task.title ?? ""}`.trim()
        : `> Task: #${task.shortId} ${task.title ?? ""}`.trim(),
    );
  }
  const wrappedContent = `${headerLines.join("\n")}\n\n${wrapContentInMarkdownFence(rawText, lang)}\n`;
  const wrappedBytes = Buffer.byteLength(wrappedContent, "utf8");
  if (wrappedBytes > HOST_ARTIFACT_MAX_BYTES) {
    return {
      supported: false,
      reason: "too_large",
      resolvedPath,
      fileName,
      ext,
      size: wrappedBytes,
      maxBytes: HOST_ARTIFACT_MAX_BYTES,
      cliFallbackCommand,
    };
  }

  return {
    supported: true,
    mode: "wrapped_text",
    wrapped: true,
    kind: "document",
    title,
    entryPath: sanitizeHostEntryName(fileName, ".md", "snippet"),
    content: wrappedContent,
    projectPath,
    note,
    resolvedPath,
    byteLength: wrappedBytes,
    truncated: false,
    cliFallbackCommand,
  };
}

/**
 * Assemble a complete task delivery summary into a structured Markdown document
 * ready to be pushed to CodexHost Artifacts as a `document`.
 */
export function buildTaskSummaryArtifact({
  task,
  room = null,
  defaultCwd = null,
  locale = "zh-CN",
}) {
  if (!task || typeof task !== "object") {
    throw new Error("task is required");
  }
  const isZh = typeof locale === "string" && locale.toLowerCase().startsWith("zh");
  const projectPath =
    typeof room?.defaultCwd === "string" && room.defaultCwd.trim()
      ? room.defaultCwd.trim()
      : typeof defaultCwd === "string" && defaultCwd.trim()
        ? defaultCwd.trim()
        : null;
  const title = clipText(`#${task.shortId} ${task.title}`, HOST_ARTIFACT_TITLE_MAX_CHARS);
  const entryPath = `task-${task.shortId}.md`;
  const note = buildPushNote({ task, room, locale });

  const statusLabels = isZh
    ? {
        todo: "待办",
        in_progress: "进行中",
        blocked: "阻塞中",
        done: "已完成",
        cancelled: "已取消",
      }
    : {
        todo: "Todo",
        in_progress: "In Progress",
        blocked: "Blocked",
        done: "Done",
        cancelled: "Cancelled",
      };
  const priorityLabels = isZh
    ? { high: "高优", normal: "普通", low: "低优" }
    : { high: "High", normal: "Normal", low: "Low" };

  const lines = [`# #${task.shortId} ${task.title}`, ""];
  const metaRows = [];
  if (room?.title) {
    metaRows.push(isZh ? `- **所属群聊**：${room.title}` : `- **Group Room**: ${room.title}`);
  }
  metaRows.push(
    isZh
      ? `- **当前状态**：${statusLabels[task.status] ?? task.status}（优先级：${priorityLabels[task.priority] ?? task.priority ?? "普通"}）`
      : `- **Status**: ${statusLabels[task.status] ?? task.status} (Priority: ${priorityLabels[task.priority] ?? task.priority ?? "Normal"})`,
  );
  if (task.assignee) {
    metaRows.push(isZh ? `- **负责人**：${task.assignee}` : `- **Assignee**: ${task.assignee}`);
  }
  if (task.completedAt) {
    metaRows.push(isZh ? `- **完成时间**：${task.completedAt}` : `- **Completed At**: ${task.completedAt}`);
  } else if (task.updatedAt) {
    metaRows.push(isZh ? `- **最近更新**：${task.updatedAt}` : `- **Updated At**: ${task.updatedAt}`);
  }
  lines.push(...metaRows);

  if (task.progressNote) {
    lines.push("", isZh ? "## 进展与结论" : "## Progress & Summary", "", task.progressNote);
  }

  if (task.detail) {
    lines.push("", isZh ? "## 任务详情" : "## Details", "", task.detail);
  }

  if (Array.isArray(task.artifacts) && task.artifacts.length > 0) {
    lines.push("", isZh ? "## 关联交付物" : "## Deliverables", "");
    for (const item of task.artifacts) {
      const display = item.label ? `${item.label} (\`${item.path}\`)` : `\`${item.path}\``;
      const hostTag = item.hostArtifactId
        ? isZh
          ? ` — 已入库 \`${item.hostArtifactId}\` v${item.hostArtifactVersion ?? 1}`
          : ` — Artifact \`${item.hostArtifactId}\` v${item.hostArtifactVersion ?? 1}`
        : "";
      lines.push(`- ${display}${hostTag}`);
    }
  }

  if (Array.isArray(task.handoffHistory) && task.handoffHistory.length > 0) {
    lines.push("", isZh ? "## 交接轨迹" : "## Handoff History", "");
    for (const h of task.handoffHistory) {
      const from = h.fromName || (isZh ? "未分配" : "Unassigned");
      const to = h.toName || "-";
      const reason = h.reason ? ` (${h.reason})` : "";
      const noteSuffix = h.note ? `：${h.note}` : "";
      lines.push(`- ${h.at}: ${from} → ${to}${reason}${noteSuffix}`);
    }
  }

  const content = `${lines.join("\n")}\n`;
  return {
    supported: true,
    mode: "summary",
    wrapped: false,
    kind: "document",
    title,
    entryPath,
    content,
    projectPath,
    note,
    resolvedPath: entryPath,
    byteLength: Buffer.byteLength(content, "utf8"),
    truncated: false,
    cliFallbackCommand: null,
  };
}
