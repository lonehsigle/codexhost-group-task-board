import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  ARTIFACT_MAX_DIR_ENTRIES,
  ARTIFACT_MAX_MEDIA_BYTES,
  ARTIFACT_MAX_TEXT_BYTES,
  previewArtifact,
  resolveArtifactLocalPath,
} from "../backend/artifacts.mjs";
import { activate } from "../backend/index.mjs";
import { createTranslator } from "../shared/i18n.mjs";

const ROOM_ID = "55555555-5555-4555-8555-555555555555";

test("resolveArtifactLocalPath expands ~, file:// URLs, relative paths with defaultCwd, and rejects invalid inputs", () => {
  assert.equal(resolveArtifactLocalPath("~"), os.homedir());
  assert.equal(
    resolveArtifactLocalPath("~/docs/report.md"),
    path.join(os.homedir(), "docs/report.md"),
  );
  const absPath = path.join(os.tmpdir(), "gtb-test-file.txt");
  assert.equal(resolveArtifactLocalPath(pathToFileURL(absPath).href), absPath);
  assert.equal(
    resolveArtifactLocalPath("reports/summary.md", "/tmp/project-root"),
    path.resolve("/tmp/project-root", "reports/summary.md"),
  );
  assert.throws(() => resolveArtifactLocalPath(""), /Invalid artifact path/);
  assert.throws(() => resolveArtifactLocalPath("foo\0bar.txt"), /Invalid artifact path/);
});

test("previewArtifact supports URLs, Markdown, truncated text, SVG-as-text, media, too_large, directories, binary, and missing files", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gtb-artifacts-"));
  try {
    // 1. Remote URL
    const urlRes = await previewArtifact({
      rawPath: "https://example.com/releases/v1.2.0/changelog.md",
    });
    assert.equal(urlRes.exists, true);
    assert.equal(urlRes.previewType, "url");
    assert.equal(urlRes.fileName, "changelog.md");
    assert.equal(urlRes.url, "https://example.com/releases/v1.2.0/changelog.md");

    // 2. Markdown file (normal + truncated)
    const mdPath = path.join(dir, "release-notes.md");
    await writeFile(mdPath, "# Release v1.2\n\n- Built artifact viewer\n", "utf8");
    const mdRes = await previewArtifact({ rawPath: mdPath });
    assert.equal(mdRes.exists, true);
    assert.equal(mdRes.previewType, "markdown");
    assert.equal(mdRes.truncated, false);
    assert.match(mdRes.text, /Built artifact viewer/);

    const bigMdPath = path.join(dir, "huge.md");
    await writeFile(bigMdPath, "a".repeat(ARTIFACT_MAX_TEXT_BYTES + 2048), "utf8");
    const bigMdRes = await previewArtifact({ rawPath: bigMdPath });
    assert.equal(bigMdRes.previewType, "markdown");
    assert.equal(bigMdRes.truncated, true);
    assert.equal(Buffer.byteLength(bigMdRes.text, "utf8"), ARTIFACT_MAX_TEXT_BYTES);

    // 3. Code/text + SVG rendered safely as text (never inline image/script) + extensionless heuristic text
    const svgPath = path.join(dir, "diagram.svg");
    await writeFile(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', "utf8");
    const svgRes = await previewArtifact({ rawPath: svgPath });
    assert.equal(svgRes.previewType, "text");
    assert.equal(svgRes.ext, ".svg");
    assert.match(svgRes.text, /<svg/);

    const plainNoExt = path.join(dir, "NOTES");
    await writeFile(plainNoExt, "Plain text without extension\nLine 2\n", "utf8");
    const plainRes = await previewArtifact({ rawPath: plainNoExt });
    assert.equal(plainRes.previewType, "text");
    assert.match(plainRes.text, /Plain text without extension/);

    // 4. Image / Audio / Video + too_large guard
    const pngPath = path.join(dir, "shot.png");
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
      "base64",
    );
    await writeFile(pngPath, tinyPng);
    const pngRes = await previewArtifact({ rawPath: pngPath });
    assert.equal(pngRes.previewType, "image");
    assert.equal(pngRes.mime, "image/png");
    assert.ok(pngRes.dataUrl.startsWith("data:image/png;base64,"));

    const audioPath = path.join(dir, "clip.mp3");
    await writeFile(audioPath, Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00]));
    const audioRes = await previewArtifact({ rawPath: audioPath });
    assert.equal(audioRes.previewType, "audio");
    assert.ok(audioRes.dataUrl.startsWith("data:audio/mpeg;base64,"));

    const videoPath = path.join(dir, "demo.mp4");
    await writeFile(videoPath, Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]));
    const videoRes = await previewArtifact({ rawPath: videoPath });
    assert.equal(videoRes.previewType, "video");
    assert.ok(videoRes.dataUrl.startsWith("data:video/mp4;base64,"));

    const hugePngPath = path.join(dir, "huge.png");
    await writeFile(hugePngPath, Buffer.alloc(1));
    await truncate(hugePngPath, ARTIFACT_MAX_MEDIA_BYTES + 1024);
    const hugePngRes = await previewArtifact({ rawPath: hugePngPath });
    assert.equal(hugePngRes.previewType, "too_large");
    assert.equal(hugePngRes.mediaCategory, "image");
    assert.equal(hugePngRes.maxBytes, ARTIFACT_MAX_MEDIA_BYTES);

    // 5. Directory listing (folders first, sorted, truncated above ARTIFACT_MAX_DIR_ENTRIES)
    const subDir = path.join(dir, "bundle");
    await mkdir(path.join(subDir, "z-folder"), { recursive: true });
    await mkdir(path.join(subDir, "a-folder"), { recursive: true });
    for (let i = 0; i < ARTIFACT_MAX_DIR_ENTRIES + 5; i += 1) {
      await writeFile(path.join(subDir, `file-${String(i).padStart(3, "0")}.txt`), "ok", "utf8");
    }
    const dirRes = await previewArtifact({ rawPath: subDir });
    assert.equal(dirRes.previewType, "directory");
    assert.equal(dirRes.entries.length, ARTIFACT_MAX_DIR_ENTRIES);
    assert.equal(dirRes.totalEntries, ARTIFACT_MAX_DIR_ENTRIES + 7);
    assert.equal(dirRes.truncated, true);
    assert.equal(dirRes.entries[0].name, "a-folder");
    assert.equal(dirRes.entries[0].isDir, true);
    assert.equal(dirRes.entries[1].name, "z-folder");
    assert.equal(dirRes.entries[1].isDir, true);
    assert.equal(dirRes.entries[2].isDir, false);

    // 6. Binary file
    const binPath = path.join(dir, "archive.bin");
    await writeFile(binPath, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01, 0x02]));
    const binRes = await previewArtifact({ rawPath: binPath });
    assert.equal(binRes.previewType, "binary");
    assert.equal(binRes.exists, true);

    // 7. Missing file
    const missingRes = await previewArtifact({ rawPath: path.join(dir, "does-not-exist.md") });
    assert.equal(missingRes.exists, false);
    assert.equal(missingRes.previewType, "missing");
    assert.equal(missingRes.errorCode, "ENOENT");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("backend artifact.preview RPC resolves relative paths via room defaultCwd and exposes complete zh/en i18n keys", async () => {
  const hostDataDir = await mkdtemp(path.join(os.tmpdir(), "gtb-artifact-rpc-"));
  const extDataDir = path.join(hostDataDir, "host-extension-data", "group-task-board");
  const groupsDir = path.join(hostDataDir, "mapping-store", "groups");
  const projectDir = path.join(hostDataDir, "workspace-repo");
  const handlers = new Map();
  let dispose;
  try {
    await mkdir(groupsDir, { recursive: true });
    await mkdir(path.join(projectDir, "dist"), { recursive: true });
    await writeFile(path.join(projectDir, "dist", "output.md"), "## Build OK\n", "utf8");
    await writeFile(
      path.join(groupsDir, `${ROOM_ID}.json`),
      JSON.stringify({
        roomId: ROOM_ID,
        title: "Artifact QA Room",
        defaultCwd: projectDir,
        members: [],
      }),
    );

    let savedSettings = { mcpEnabled: false, mcpPort: 0, mcpToken: "", pollIntervalSec: 2 };
    dispose = await activate({
      extensionId: "group-task-board",
      extensionDir: path.resolve("."),
      dataDir: extDataDir,
      readSettings: async () => savedSettings,
      writeSettings: async (next) => {
        savedSettings = next;
        return savedSettings;
      },
      handle: (method, fn) => {
        handlers.set(method, fn);
      },
    });

    const previewHandler = handlers.get("artifact.preview");
    assert.equal(typeof previewHandler, "function");

    const res = await previewHandler({
      scopeId: ROOM_ID,
      path: "dist/output.md",
      kind: "doc",
      label: "Build Report",
    });
    assert.equal(res.exists, true);
    assert.equal(res.previewType, "markdown");
    assert.equal(res.resolvedPath, path.join(projectDir, "dist", "output.md"));
    assert.match(res.text, /Build OK/);

    await assert.rejects(() => previewHandler({ scopeId: ROOM_ID, path: "   " }), /path is required/);

    // Verify every static t("...") key referenced in shared/board-view.mjs exists in both zh-CN and en
    const boardViewSrc = await readFile(path.resolve("shared/board-view.mjs"), "utf8");
    const usedKeys = [...new Set([...boardViewSrc.matchAll(/\bt\(\s*"([a-zA-Z0-9._-]+)"/g)].map((m) => m[1]))];
    assert.ok(usedKeys.includes("header.moreTools"));
    assert.ok(usedKeys.includes("card.viewArtifacts"));
    assert.ok(usedKeys.includes("artifact.backToList"));
    for (const locale of ["zh-CN", "en"]) {
      const t = createTranslator(locale);
      for (const k of usedKeys) {
        const val = t(k, {
          n: 2,
          count: 2,
          tasks: 3,
          artifacts: 5,
          size: "10 MB",
          limit: "8 MB",
          shown: 80,
          total: 100,
          shortId: "a1b2c3",
          message: "err",
        });
        assert.notEqual(val, k, `Missing i18n key "${k}" for locale ${locale}`);
        assert.ok(val.trim().length > 0);
      }
    }
  } finally {
    if (dispose) await dispose();
    await rm(hostDataDir, { recursive: true, force: true });
  }
});
