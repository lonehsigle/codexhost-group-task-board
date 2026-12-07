# Group Task Board (MCP) — CodexHost 群聊任务协同看板插件

面向 [CodexHost](https://github.com/BytePioneer-AI/codex-host) 多 Agent 群聊（v0.37+ 含领队模式、共享群记忆、Slim `<codexhost_group>` 信封与右侧工作区栏）的独立统一 Host 扩展（`manifestVersion: 2`，支持 **Codex Desktop** 与 **CH Web**），零第三方依赖、零侵入主干代码。

将多 Agent 群聊中的**过程流（消息时间线）**与**执行状态面（共享任务看板）**彻底解耦——显著降低人类审阅的信息密度占用，并通过标准本地 **MCP Server** 与官方本机群聊接口让人类和所有群成员 Agent 实时共享任务归属、串行依赖、阻塞卡点与交付产物。

## 效果预览

| 群聊右侧工作区栏原地任务看板 | 任务详情与 Markdown 预览 / 关联产物 | 跨端多群指挥台与 MCP 一键接入 |
| --- | --- | --- |
| ![群聊右侧栏任务看板](assets/screenshot-sidebar.png) | ![任务详情与产物](assets/screenshot-detail.png) | ![跨群指挥台与 MCP 接入](assets/screenshot-page.png) |

## 核心特性（v1.1.2 群聊协同与稳定性打磨）

- **深度对齐 CodexHost 群聊协议与领队模式**：
  - **领队模式默认指派 & 接力状态感知**：自动读取群聊 `leaderMemberId`、`relayPaused`、`unmentionedPolicy`、`memoryVersion`、`memoryMaxBytes`、成员 `roleSnapshot`（角色名与 6 色徽标）与 `note`；开启领队模式时，成员列表置顶展示领队，新建任务与展开「选项」默认选中当前领队（可随时改选未分配或其他成员，也可在插件设置关闭 `defaultAssignLeader`），并支持勾选「创建后立即 @派发」、详情页一键「指派领队 / @领队协调」及 MCP 参数 `assignee: "leader"` / `"领队"` 别名解析。
  - **零误唤醒（`@`-free）态势简报**：严格遵守 CodexHost 群聊去 `@` 汇报规则——看板简报与 MCP 文本输出全部使用纯 `displayName`（不带前导 `@`），即使 Agent 直接引用或粘贴看板简报到群聊也绝不会意外唤醒队友；同时在发送/复制跟进文案时精准使用原生 `[@displayName](group-member://<memberId>)` 或 Name-first `@displayName`。
  - **Slim `<codexhost_group>` 智能房间定位**：适配 CodexHost 新版精简唤醒信封（仅含 `room="<群名>"` 与 `you="<显示名>"`，省略 `room_id`），所有 MCP 工具同时支持按 `roomId`、`roomTitle` / `room`、`threadId`（含 `codex://threads/` 链接）、`cwd` 与 `you` 自动定位目标群聊，杜绝把群名误当自定义 scope 建出幽灵看板。
  - **实时成员运行态与一键跳转 Thread**：对接共享 Host 官方 `ctx.activity.read()` 与 `ctx.harnesses.describe()`，在成员筛选条与任务卡片上实时显示 `working`（运行中）与 `waiting`（等待审批/回复）脉冲状态，支持点击直接通过 `api.navigate.openThread()` 跳转成员原生 Thread 处理审批或查看过程。
- **官方本机群聊 API 双向联动（离线/无监听器优雅降级）**：
  - **一键同步协作规则到共享群记忆**：通过官方 `/v1/group/memory/read` 与 `/v1/group/memory/update`（乐观锁 `expectedVersion` + `memoryMaxBytes` 字节校验），使用 `<!-- group-task-board:start/end -->` 区块幂等写入当前群定制的协作规范（自动区分领队模式 / 自由群聊），绝不覆盖已有记忆。
  - **一键直发 `@跟进` 与 0-Token 系统公告**：在任务卡片直接向群聊发送带标准 `group-member://` 提及链接与 `replyToSeq` 的跟进消息（无本地桥接时无缝降级为复制 `@displayName` 文案）；支持一键将去 `@` 精简态势以 `notice: true` 发至群时间线（消耗 0 Token，不唤醒任何成员）。
  - **群消息原文联动**：只读读取 `<roomId>.messages.jsonl`，支持新建任务时从最近群消息快速关联 `sourceMessageSeq` 并自动带入附件，在任务详情中直接预览来源消息原文。
- **串行依赖、优先级与右侧栏体验打磨**：
  - 支持任务优先级（`high` / `normal` / `low`）与多行前置依赖编辑器（右侧 `+` 图标快速新增多条 `#任务号` 或自定义文字前置条件、实时回显任务标题与状态、底部快捷关联未完成任务、卡片逐条分行展示），完成前置任务时自动提示刚刚解锁的下游可接力任务（契合 CodexHost 群聊串行步骤规则）。
  - 右侧工作区栏支持动态 Tab 标题角标（`context.setTitle`）、智能跟随当前群聊（同群内点击不同成员文件预览绝不打断编辑态，切群自动跟随且提供「回到当前群」快捷按钮）、内联二次确认防误删与一键清理已完成任务。
- **单实例共享 Host 后端 + 本地标准 MCP 服务（零第三方依赖）**：
  - 默认监听 `127.0.0.1:39741`，同时支持 **Streamable HTTP (`POST/GET /mcp`)**、**Legacy SSE (`GET /sse` + `POST /messages`)** 及自动生成的 `mcp-stdio-bridge.mjs`。
  - 严格回环地址绑定、`Host`/`Origin` 防 DNS Rebinding 校验与可选 `Bearer Token` 鉴权。

## 安装方式

1. **从插件市场安装**：在 CodexHost Web「插件」中心或 Desktop「设置 → 插件」搜索 **群聊任务协同看板 (MCP)** 一键安装。
2. **手动导入 Release 包**：从 [Releases](https://github.com/lonehsigle/codexhost-group-task-board/releases/latest) 下载 `group-task-board-v1.1.2.zip`，在插件中心点击「导入插件」上传即可自动启用。

## MCP 接入方式

启用插件后，在顶部 **「群聊任务看板」** 页签可一键复制配置或一键写入群共享记忆：

- **Codex CLI（`~/.codex/config.toml`）**：
  ```toml
  [mcp_servers.group-task-board]
  url = "http://127.0.0.1:39741/mcp"
  ```
- **Claude Code**：
  ```bash
  claude mcp add --transport http group-task-board "http://127.0.0.1:39741/mcp"
  ```

## 已暴露的 MCP 工具（8 个）与资源

| 工具名 | 作用 |
| --- | --- |
| `group_rooms_list` | 列出本机所有群聊房间、Leader/P2P 模式、接力暂停态、成员实时忙闲态与看板统计 |
| `group_room_context` | 单次调用获取群聊协同全貌：针对调用者的 Leader 规则、成员花名册与忙闲态、去 `@` 简报、可选共享记忆与最近消息 |
| `group_task_list` | 支持 `roomId`/`roomTitle`/`threadId`/`cwd` 智能定位并按状态、优先级、负责人、待协助过滤任务 |
| `group_task_get` | 读取单任务完整 Markdown 详情、优先级、依赖就绪状态、来源群消息原文摘要与交付产物 |
| `group_task_create` | 新建任务并记录优先级、前置依赖 `blockedBy`、归属、待协助标记、来源消息与交付产物 |
| `group_task_update` | 更新状态/优先级/依赖/负责人/进展或锁内原子增删产物；完成任务时自动返回解锁下游任务与 Leader 汇报提示 |
| `group_task_delete` | 按 UUID 或 `#shortId` 删除任务 |
| `group_board_brief` | 生成极简、绝对无 `@` 的 Markdown / compact 态势简报（可直接引用至群聊不误唤醒队友） |

- **MCP Resources**：`group-task-board://rooms`、`group-task-board://room/<roomId>/brief`、`group-task-board://room/<roomId>/context`

## 本地开发与验证

```bash
npm test      # 运行存储、群聊解析、官方桥接、MCP 8 工具与后端 RPC 全套单测
npm run pack  # 打包 dist/package/ 与 dist/group-task-board-v1.1.2.zip
```
