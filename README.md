# Group Task Board (MCP) — CodexHost 群聊任务协同看板插件

面向 [CodexHost](https://github.com/BytePioneer-AI/codex-host) 多 Agent 群聊的独立统一 Host 扩展（`manifestVersion: 2`，支持 **Codex Desktop** 与 **CH Web**），零侵入主干代码。

将多 Agent 群聊中的**过程流（消息时间线）**与**执行状态面（共享任务看板）**彻底解耦——显著降低人类审阅的信息密度占用，并通过标准本地 **MCP Server** 让所有群成员 Agent 实时共享任务归属、阻塞卡点与交付产物。

## 效果预览

| 群聊右侧工作区栏原地任务看板 | 任务详情与 Markdown 预览 / 关联产物 | 跨端多群指挥台与 MCP 一键接入 |
| --- | --- | --- |
| ![群聊右侧栏任务看板](assets/screenshot-sidebar.png) | ![任务详情与产物](assets/screenshot-detail.png) | ![跨群指挥台与 MCP 接入](assets/screenshot-page.png) |

## 核心特性

- **单实例共享 Host 后端 + 本地标准 MCP 服务（零第三方依赖）**：
  - 随 CodexHost 共享 Host 自动拉起单实例后端，按群聊 `roomId`（只读发现 `$CODEXHOST_DATA_DIR/mapping-store/groups/`）将任务看板原子持久化在扩展私有数据目录 `$CODEXHOST_DATA_DIR/host-extension-data/group-task-board/boards/`。
  - 默认在 `127.0.0.1:39741` 启动标准 MCP Server：同时支持 **Streamable HTTP (`POST/GET /mcp`)**、**Legacy SSE (`GET /sse` + `POST /messages`)**，并自动生成零依赖 `mcp-stdio-bridge.mjs` 兼容 stdio 客户端。
  - 仅绑定本机回环地址，校验 `Host`/`Origin` 防 DNS Rebinding，支持可选 `Bearer Token` 鉴权与插件内热修改端口。
- **群聊右侧工作区栏原生控件（`web` 入口）**：
  - 通过 `api.rightSidebar.registerTab({ pinInStrip: true })` 常驻群聊右侧工作区栏顶栏快捷区，自动反查当前群聊房间与成员列表。
  - 支持态势统计条、`待你协助 (Needs you)` 琥珀高亮与筛选、回车快建、内联状态切换、XSS-safe Markdown 详情预览、产物路径原子增删、一键复制 `@TA` 跟进文案与群记忆协作规则。
- **跨端多群指挥台（`page` 入口，Desktop & Web 通用）**：
  - 聚合全部群聊中待人类决策的 `Needs you` 任务队列，提供 MCP 实时状态监控与 Codex CLI / Claude Code / 通用 JSON / Stdio / 群记忆规则一键复制配置。

## 安装方式

1. **从插件市场安装**：在 CodexHost Web「插件」中心或 Desktop「设置 → 插件」搜索 **群聊任务协同看板 (MCP)** 一键安装。
2. **手动导入 Release 包**：从 [Releases](https://github.com/lonehsigle/codexhost-group-task-board/releases/latest) 下载 `group-task-board-v1.0.0.zip`，在插件中心点击「导入插件」上传即可自动启用。

## MCP 接入方式

启用插件后，在顶部 **「群聊任务看板」** 页签可一键复制配置：

- **Codex CLI（`~/.codex/config.toml`）**：
  ```toml
  [mcp_servers.group-task-board]
  url = "http://127.0.0.1:39741/mcp"
  ```
- **Claude Code**：
  ```bash
  claude mcp add --transport http group-task-board "http://127.0.0.1:39741/mcp"
  ```

## 已暴露的 MCP 工具（7 个）与资源

| 工具名 | 作用 |
| --- | --- |
| `group_rooms_list` | 列出本机所有群聊房间、成员 `@handle` 与当前待办 / 待协助计数 |
| `group_task_list` | 按 `roomId`（或 `threadId` 自动反查群）列出任务与紧凑 Markdown 态势简报 |
| `group_task_get` | 读取单个任务的完整 Markdown 详情、进展备注、交接链路与产物路径 |
| `group_task_create` | 新建任务并记录创建者、指派链路、`needsHuman` 标记与交付产物 |
| `group_task_update` | 更新状态、负责人、进展/摘要，或锁内原子增删附件（`addArtifacts` / `removeArtifactPaths`） |
| `group_task_delete` | 按 UUID 或 `#shortId` 删除任务 |
| `group_board_brief` | 生成极简 `<board>` Markdown 态势摘要 |

- **MCP Resources**：`group-task-board://rooms`、`group-task-board://room/<roomId>/brief`

## 本地开发与验证

```bash
npm test      # 运行存储、群聊只读发现、MCP Streamable HTTP / 鉴权 / 7 工具全套单测
npm run pack  # 打包 dist/package/ 与 dist/group-task-board-v1.0.0.zip
```
