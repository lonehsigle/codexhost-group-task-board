import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildTaskSummaryArtifact, prepareHostArtifactPush } from "../backend/artifacts.mjs";
import { resolveRoleGroups } from "../backend/handoff.mjs";
import { formatFallbackHarnessLabel, HostGroupBridge } from "../backend/host-bridge.mjs";
import { activate } from "../backend/index.mjs";
import { getGroupRoom, parseRolesSummaryMarkdown, readRolesSummaryMap } from "../backend/rooms.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

test("manifest.json v1.12.0 satisfies CodexHost v0.71+ summary budget", async () => {
  const manifest = JSON.parse(await readFile(path.join(rootDir, "manifest.json"), "utf8"));
  assert.equal(manifest.version, "1.12.0");
  assert.equal("permissions" in manifest, false);
  assert.ok(manifest.description["zh-CN"].length <= 160);
});

test("rooms.mjs parses CodexHost v0.71.0 cache/roles-summary.md and enriches implicit role groups & members", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "gtb-v112-"));
  const groupsDir = path.join(tmpRoot, "mapping-store", "groups");
  const cacheDir = path.join(tmpRoot, "cache");
  await mkdir(groupsDir, { recursive: true });
  await mkdir(cacheDir, { recursive: true });

  const summaryMd = [
    "# Roles summary (read-only)",
    "",
    "> Generated: 2027-01-01T10:00:00.000Z | Total: 2",
    "> Status: 未安装 | 已安装 | 可更新",
    "",
    "- **后端架构师** (backend) | harness: claude-code | status: 已安装 | 负责接口与数据一致性",
    "- **前端视觉专家** (frontend) | harness: muse | status: 可更新 | 负责交互动效与设计系统",
    "",
  ].join("\n");
  await writeFile(path.join(cacheDir, "roles-summary.md"), summaryMd, "utf8");

  const parsed = parseRolesSummaryMarkdown(summaryMd);
  assert.equal(parsed.get("backend")?.name, "后端架构师");
  assert.equal(parsed.get("frontend")?.harnessId, "muse");

  const roomId = "22222222-3333-4444-8555-666666666666";
  await writeFile(
    path.join(groupsDir, `${roomId}.json`),
    JSON.stringify({
      roomId,
      title: "v0.71 Role Summary Room",
      leaderMemberId: "m-1",
      lastSeq: 1,
      members: [
        { memberId: "m-1", handle: "be1", displayName: "BE One", threadId: "thr-1", harnessId: "muse", status: "active", roleSlug: "backend" },
        { memberId: "m-2", handle: "be2", displayName: "BE Two", threadId: "thr-2", harnessId: "command-code", status: "active", roleSlug: "backend" },
        { memberId: "m-peer", handle: "peer-dev", displayName: "Remote Peer", threadId: "peer:host-b:thr-9", status: "active", roleSlug: "frontend" },
      ],
    }),
    "utf8",
  );

  try {
    const rolesMap = await readRolesSummaryMap(tmpRoot);
    assert.equal(rolesMap.size, 2);

    const room = await getGroupRoom(tmpRoot, roomId);
    assert.ok(room);
    assert.equal(room.members[0].roleName, "后端架构师");
    assert.equal(room.members[1].roleName, "后端架构师");
    // Peer-prefixed threadId is marked remote and isolated from implicit local role groups
    assert.equal(room.members[2].isRemote, true);

    const groups = resolveRoleGroups(room, { roleGroups: [], memberAvailability: {}, tasks: [] });
    assert.equal(groups.length, 1);
    assert.equal(groups[0].id, "role:backend");
    assert.equal(groups[0].name, "后端架构师");

    // HostGroupBridge fallback harness labels + peer: threadId isolation in activity snapshot
    assert.equal(formatFallbackHarnessLabel("muse"), "Muse Code");
    assert.equal(formatFallbackHarnessLabel("command-code"), "Command Code");
    const bridge = new HostGroupBridge({
      hostDataDir: tmpRoot,
      ctx: {
        activity: {
          read: async () => ({
            epoch: "e1",
            revision: 1,
            running: 1,
            waiting: 0,
            sessions: [
              { threadId: "peer:host-b:thr-9", title: "Remote", state: "running", updatedAt: Date.now() },
              { threadId: "thr-1", title: "Local BE", state: "idle", updatedAt: Date.now() },
            ],
            notifications: [],
          }),
        },
      },
    });
    const rt = await bridge.getThreadRuntimeMap();
    assert.equal(rt.has("peer:host-b:thr-9"), false);
    const enriched = await bridge.enrichRoom(room);
    assert.equal(enriched.members[0].harnessName, "Muse Code");
    assert.equal(enriched.members[1].harnessName, "Command Code");
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test("prepareHostArtifactPush & buildTaskSummaryArtifact cover native formats, markdown wrapping, and CLI fallbacks", async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), "gtb-host-art-"));
  const room = { roomId: "room-1", title: "AI助理群", defaultCwd: workDir };
  const task = {
    id: "t-1",
    shortId: 7,
    title: "重构产物交付链路",
    status: "done",
    priority: "high",
    assignee: "总控工程师",
    progressNote: "已完成联调并验证通过",
    detail: "## 方案\n- 支持一键推送至 CodexHost 产物库",
    artifacts: [{ path: "docs/report.md", label: "交付报告", kind: "file" }],
    handoffHistory: [
      {
        at: "2027-01-01T10:00:00.000Z",
        fromName: "杂工小C",
        toName: "总控工程师",
        reason: "manual",
        note: "接力收尾",
      },
    ],
    completedAt: "2027-01-01T12:00:00.000Z",
  };

  try {
    await mkdir(path.join(workDir, "docs"), { recursive: true });
    await writeFile(path.join(workDir, "docs", "report.md"), "# 交付报告\n\n一切顺利。\n", "utf8");
    await writeFile(
      path.join(workDir, "arch.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><rect width="120" height="40"/></svg>',
      "utf8",
    );
    await writeFile(path.join(workDir, "demo.html"), "<!doctype html><h1>Demo</h1>", "utf8");
    await writeFile(path.join(workDir, "app.ts"), "export const ok: boolean = true;\n", "utf8");
    await writeFile(
      path.join(workDir, "preview.png"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );

    const mdRes = await prepareHostArtifactPush({
      rawPath: "docs/report.md",
      label: "交付报告",
      task,
      room,
      defaultCwd: workDir,
      locale: "zh-CN",
    });
    assert.equal(mdRes.supported, true);
    assert.equal(mdRes.kind, "document");
    assert.equal(mdRes.wrapped, false);
    assert.equal(mdRes.entryPath, "report.md");
    assert.equal(mdRes.projectPath, workDir);
    assert.match(mdRes.content, /交付报告/u);

    const svgRes = await prepareHostArtifactPush({
      rawPath: "arch.svg",
      task,
      room,
      defaultCwd: workDir,
    });
    assert.equal(svgRes.supported, true);
    assert.equal(svgRes.kind, "diagram");
    assert.equal(svgRes.entryPath, "arch.svg");

    const htmlRes = await prepareHostArtifactPush({
      rawPath: "demo.html",
      task,
      room,
      defaultCwd: workDir,
    });
    assert.equal(htmlRes.supported, true);
    assert.equal(htmlRes.kind, "web");
    assert.equal(htmlRes.entryPath, "demo.html");

    const tsRes = await prepareHostArtifactPush({
      rawPath: "app.ts",
      task,
      room,
      defaultCwd: workDir,
    });
    assert.equal(tsRes.supported, true);
    assert.equal(tsRes.kind, "document");
    assert.equal(tsRes.wrapped, true);
    assert.equal(tsRes.entryPath, "app.ts.md");
    assert.match(tsRes.content, /```ts\nexport const ok: boolean = true;\n```/u);

    const urlRes = await prepareHostArtifactPush({
      rawPath: "https://example.com/spec/v1",
      label: "在线规范",
      task,
      room,
      defaultCwd: workDir,
    });
    assert.equal(urlRes.supported, true);
    assert.equal(urlRes.kind, "document");
    assert.equal(urlRes.mode, "url");
    assert.match(urlRes.content, /https:\/\/example\.com\/spec\/v1/u);

    const pngRes = await prepareHostArtifactPush({
      rawPath: "preview.png",
      task,
      room,
      defaultCwd: workDir,
    });
    assert.equal(pngRes.supported, false);
    assert.equal(pngRes.reason, "binary");
    assert.match(pngRes.cliFallbackCommand, /^codexhost artifact create --file /u);

    const dirRes = await prepareHostArtifactPush({
      rawPath: "docs",
      task,
      room,
      defaultCwd: workDir,
    });
    assert.equal(dirRes.supported, false);
    assert.equal(dirRes.reason, "directory");
    assert.match(dirRes.cliFallbackCommand, /^codexhost artifact create --dir /u);

    const missingRes = await prepareHostArtifactPush({
      rawPath: "does-not-exist.md",
      task,
      room,
      defaultCwd: workDir,
    });
    assert.equal(missingRes.supported, false);
    assert.equal(missingRes.reason, "missing");

    const summaryRes = buildTaskSummaryArtifact({ task, room, defaultCwd: workDir, locale: "zh-CN" });
    assert.equal(summaryRes.supported, true);
    assert.equal(summaryRes.kind, "document");
    assert.equal(summaryRes.entryPath, "task-7.md");
    assert.match(summaryRes.content, /# #7 重构产物交付链路/u);
    assert.match(summaryRes.content, /杂工小C → 总控工程师/u);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("artifact.prepareHostPush and artifact.recordHostPush persist host artifact IDs across updates", async () => {
  const hostDataDir = await mkdtemp(path.join(os.tmpdir(), "gtb-v112-rpc-"));
  const groupsDir = path.join(hostDataDir, "mapping-store", "groups");
  const extensionDataDir = path.join(hostDataDir, "host-extension-data", "group-task-board");
  const projectDir = path.join(hostDataDir, "project");
  const roomId = "33333333-4444-4555-8666-777777777777";
  await mkdir(groupsDir, { recursive: true });
  await mkdir(extensionDataDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await writeFile(path.join(projectDir, "spec.md"), "# Spec\nInitial content\n", "utf8");
  await writeFile(
    path.join(groupsDir, `${roomId}.json`),
    JSON.stringify({
      roomId,
      title: "产物联调群",
      defaultCwd: projectDir,
      leaderMemberId: "m-1",
      lastSeq: 1,
      members: [
        { memberId: "m-1", handle: "lead", displayName: "总控工程师", threadId: "thr-1", status: "active" },
      ],
    }),
    "utf8",
  );

  const handlers = new Map();
  const dispose = await activate({
    dataDir: extensionDataDir,
    handle: (name, fn) => handlers.set(name, fn),
    readSettings: async () => ({ mcpEnabled: false }),
    writeSettings: async () => {},
  });
  try {
    const created = await handlers.get("task.create")({
      scopeId: roomId,
      title: "沉淀设计稿到产物库",
      detail: "包含完整方案与架构图",
      artifacts: [{ path: "spec.md", label: "设计文档", kind: "file" }],
    });
    const taskId = created.task.id;

    // 1. Prepare single artifact push
    const prep1 = await handlers.get("artifact.prepareHostPush")({
      scopeId: roomId,
      taskId,
      mode: "artifact",
      path: "spec.md",
      locale: "zh-CN",
    });
    assert.equal(prep1.supported, true);
    assert.equal(prep1.kind, "document");
    assert.equal(prep1.existingArtifactId, null);

    // 2. Record pushed artifact ID & version
    const artId = "art_01J00000000000000000000001";
    const rec1 = await handlers.get("artifact.recordHostPush")({
      scopeId: roomId,
      taskId,
      mode: "artifact",
      path: "spec.md",
      artifactId: artId,
      version: 1,
    });
    assert.equal(rec1.task.artifacts[0].hostArtifactId, artId);
    assert.equal(rec1.task.artifacts[0].hostArtifactVersion, 1);

    // 3. Re-preparing returns existingArtifactId for in-place version update
    const prep2 = await handlers.get("artifact.prepareHostPush")({
      scopeId: roomId,
      taskId,
      mode: "artifact",
      path: "spec.md",
    });
    assert.equal(prep2.existingArtifactId, artId);
    assert.equal(prep2.existingVersion, 1);

    // 4. Updating task artifacts preserves existing hostArtifactId for matching paths
    const upd = await handlers.get("task.update")({
      scopeId: roomId,
      taskId,
      patch: {
        artifacts: [{ path: "spec.md", label: "设计文档 v2", kind: "file" }],
      },
    });
    assert.equal(upd.task.artifacts[0].hostArtifactId, artId);

    // 5. Prepare & record summary push
    const sumPrep = await handlers.get("artifact.prepareHostPush")({
      scopeId: roomId,
      taskId,
      mode: "summary",
      locale: "zh-CN",
    });
    assert.equal(sumPrep.supported, true);
    assert.equal(sumPrep.entryPath, "task-1.md");
    assert.match(sumPrep.content, new RegExp(artId));

    const sumArtId = "art_01J00000000000000000000002";
    const sumRec = await handlers.get("artifact.recordHostPush")({
      scopeId: roomId,
      taskId,
      mode: "summary",
      artifactId: sumArtId,
      version: 2,
    });
    assert.equal(sumRec.task.hostSummaryArtifact.artifactId, sumArtId);
    assert.equal(sumRec.task.hostSummaryArtifact.version, 2);
  } finally {
    await dispose();
    await rm(hostDataDir, { recursive: true, force: true });
  }
});

test("rebuilt board CSS fixes HUD margin-left:auto drift and gives roster chips visible light-mode boundaries", async () => {
  const webCss = await readFile(path.join(rootDir, "web", "style.css"), "utf8");
  const pageCss = await readFile(path.join(rootDir, "page", "style.css"), "utf8");
  for (const css of [webCss, pageCss]) {
    const hudActionBlock = /\.gtb-hud-action\s*\{[^}]*\}/u.exec(css)?.[0] ?? "";
    assert.ok(hudActionBlock.length > 0);
    assert.doesNotMatch(hudActionBlock, /margin-left\s*:\s*auto/u);
    assert.match(css, /--gtb-chip-bg:/u);
    assert.match(css, /\.gtb-mode-seg\s*\{/u);
    assert.match(css, /\.gtb-btn-subtle\s*\{/u);
  }
});
