import { open, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ARTIFACT_MAX_TEXT_BYTES = 256 * 1024; // 256 KiB
// Bounded so Base64 data URL + JSON envelope stays strictly under CodexHost's 2 MiB backend IPC frame limit.
export const ARTIFACT_MAX_MEDIA_BYTES = 1344 * 1024; // ~1.31 MiB raw (~1.75 MiB base64)
export const ARTIFACT_MAX_DIR_ENTRIES = 80;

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
