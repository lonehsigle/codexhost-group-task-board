# Group Task Board (MCP) — CodexHost 群聊任务协同看板插件

面向 [CodexHost](https://github.com/BytePioneer-AI/codex-host) 多 Agent 群聊（兼容 v0.37 至最新 v0.70+，含角色组与不可用替补交接干预、持久化成员回复故障态、轻量协作模式 `lightweightMode` 与定向收信 `recipientMemberIds`、领队模式、原生子智能体运行态、交互式问答回执、共享群记忆、私聊密语可见性隔离、无项目工作区、成员独立 Worktree、会话重置/重绑、实时群聊推送、Slim `<codexhost_group>` 信封与右侧工作区栏）的独立统一 Host 扩展（`manifestVersion: 2`，支持 **Codex Desktop** 与 **CH Web**），零第三方依赖、零侵入主干代码。

将多 Agent 群聊中的**过程流（消息时间线）**与**执行状态面（共享任务看板）**彻底解耦——显著降低人类审阅的信息密度占用，并通过标准本地 **MCP Server** 与官方本机群聊接口让人类和所有群成员 Agent 实时共享任务归属、串行依赖、阻塞卡点与交付产物。

## 效果预览

| 群聊右侧工作区栏原地任务看板 | 任务详情与 Markdown 预览 / 关联产物 | 跨端多群指挥台与 MCP 一键接入 |
| --- | --- | --- |
| ![群聊右侧栏任务看板](assets/screenshot-sidebar.png) | ![任务详情与产物](assets/screenshot-detail.png) | ![跨群指挥台与 MCP 接入](assets/screenshot-page.png) |

## v1.11.0 角色组、成员不可用干预与结构化接力交接

为多 Agent 群聊提供插件内完整的故障恢复与协作接力机制（零改动 CodexHost 本体），避免任务分配给某个成员后因配额耗尽、限流、连续回复失败或移出/禁言导致任务卡死：

- **有序自定义角色组 + 隐式同 `roleSlug` 自动替补池**：按群聊独立维护主力 → 替补顺位的自定义角色组，同时自动识别同 `roleSlug`（≥2 名成员）作为零配置替补池；新建/编辑任务可绑定角色组，未指定具体成员时自动选组内最健康成员。
- **成员可用性干预与一键批量排空**：综合 CodexHost 原生状态（`removed`、`muted`、`v0.70` `replyFailure >= 2`、`isRemote`）与看板内手动标记「暂不可用 / 恢复可用」；支持「停用并批量转交（`member.drain`）」将故障成员名下未完成任务批量移交给替补角色。
- **结构化接力交接与交接轨迹**：跨群指挥台新增「待交接干预」队列，群看板顶部浮出待交接横幅与卡片「需交接 / 转交替补」入口；交接单自动附带前任进展、失败报错、已有产物、跨工作区（`cwd`）核对提醒与补充说明，转交前自动取消原活跃后台运行防双写，支持「转交并立即唤醒 / 后台续跑」与「仅改派置回待办」，遇 `v0.65+` `local-cli` 发群受限时保留改派并提供一键复制交接消息；详情页完整保留交接轨迹。
- **可选自动故障转移（`autoFailoverOnUnavailable`，默认关闭）**：在开启「自动派发协作」或「后台委派」时可选开启，严格限定在同角色组内健康替补间自动切换（单任务最多 2 次，超限自动标 `blocked` + `needsHuman` 防死循环），后台失败切换时自动将交接上下文注入新会话 Prompt。
- **MCP 协议零工具膨胀**：保持 8/9/10 工具总数不变，`group_room_context` 透出角色组与待交接清单，`group_task_create` 支持 `roleGroup`，`group_task_update` 支持 `handoff: true` 执行安全交接，`group_task_get` 透出 `handoffHistory`。

## v1.10.0 CodexHost v0.70.0 适配

- 解析 CodexHost v0.70.0 持久化成员回复故障态（`replyFailure`），自动派发与候选推荐优先选择健康成员。
- 适配 Desktop 表面背景继承并精简清单摘要至 160 字以内。

## v1.9.0 后台委派正式发布 & CodexHost v0.65+ 轻量协作全面适配

### 1. 后台委派（Background Delegation）

在右侧栏或跨群指挥台顶部打开「后台委派」后，可以把任务派到群外的独立会话执行。过程不进群聊，全部结束后看板只唤醒领队一次，由领队在群里汇总。默认关闭，与「自动派发协作」二选一。

- **怎么用**：在任务卡点「后台执行」或「后台只读执行」，或由领队调用 MCP 工具 `group_task_delegate`（开启后才出现）。任务须先指派给本机的在群成员。
- **沿用什么**：成员的 Harness、角色和工作目录。新会话看不到群聊内容，请把所需信息写进任务详情；前置任务的结论和产物路径会自动带上。
- **权限**：CodexHost 以完全访问权限运行这类会话，不逐项请求批准，也不受成员自身权限模式约束。「只读」是写给 Agent 的要求，不是强制限制。
- **并行**：同一工作目录（含上下级目录）一次只运行一个可写任务，只读任务不受此限；最多同时运行 4 个。前置任务未完成或群接力已暂停时，任务会排队。
- **结果**：会话写明「完成」时任务标为已完成，写明「受阻」时标为阻塞并提示待你协助，没有说明时保持进行中等待核对。卡片只留结论，完整报告自动存入同机外脑知识库（`group-knowledge-base`）的暂存区；未安装、离线或开启 Token 保护时自动降级存到本插件的 `reports/` 目录。
- **提问和失败**：显示在卡片上，可直接打开会话处理。等待你回答的任务不会拖住其他任务的回执。
- **重启**：运行状态保存在任务中，插件或 Host 重启后以幂等 `requestId` 继续跟踪，不会重复启动会话。关闭开关不影响正在运行的任务。

暂不支持：远端成员、沿用成员的模型与权限、返修时继续原会话。

### 2. CodexHost v0.65+ 轻量协作模式与外部客户端契约适配

- **轻量协作模式（`lightweightMode` / `recipientMemberIds`）**：完整解析 CodexHost PR `#2901`/`#2902` 引入的轻量协作模式开关与定向收信列表；群聊 HUD 与跨群侧栏显示「轻量协作」标识，待唤醒推断（`derivePendingWakeMemberIds`）严格忽略未路由给非领队成员的群消息，`group_rooms_list` / `group_room_context` 与同步进群记忆的协作协议自动附带轻量模式协作指引。
- **结构化群消息兼容**：安全解析 v0.56–v0.65+ 新增的 `systemNotice`、`schedule`、`uiCardId`、`source: "direct_turn"`、`createdByThreadId` 及 `custom:<filename>` 群头像，并将系统通知排除在待唤醒判断之外。
- **v0.65+ 显式具名 `dispatch` 客户端令牌（`hostClientToken`）**：CodexHost v0.65+ 出于安全边界禁止默认 `local-cli` 凭据调用 `/v1/group/post`（发群跟进、发群公告、自动派发与后台委派领队回执）。本版本正式支持官方具名外部客户端鉴权：
  ```sh
  codexhost client add group-task-board --scope dispatch
  ```
  将生成的 `chc_...` 令牌填入扩展设置 `hostClientToken`、跨群指挥台「发群令牌」表单或环境变量 `CODEXHOST_CLIENT_TOKEN` 即可恢复全部群发能力（同步群记忆、启动/读取/取消后台委派仍可继续零配置通过本机凭据完成；旧版宿主保持免配置兼容）。

## v1.8.0 对照 CodexHost v0.55.0 源码修正协作行为

- **空闲判断修正**：宿主会话在一轮结束后是 `completed` 或 `failed`，不是 `idle`。此前刚完成工作的成员因此不会出现在空闲候选人中，现已计为空闲；上一轮失败的成员会在成员提示和 `group_room_context`（`last_turn_failed`）中标出。
- **待唤醒感知真正生效**：宿主只在内存中保存 `pendingWakes`，不写入群文件，v1.7.0 的读取始终为空。现改为根据「已提及但尚未送达」的群消息推断，并排除领队模式、接力暂停、`[[NO_REPLY]]`、私聊和已插话等不会唤醒的情况。成员空闲时只看 2 分钟内的消息，避免已取消的唤醒一直占位。
- **任务文字不再误唤醒他人**：标题、备注或派发留言中的 `group-member://` 链接和 `@!成员` 会在派单和简报中转为普通文字，只有派发目标会被唤醒。邮箱和 `@types/node` 这类包名保持原样。
- **CH Web 页内跳转修正**：用手机或其他电脑打开管理页时，「过程 ↗」「打开群聊 ↗」改为在当前浏览器内跳转，不再到宿主电脑上弹出窗口。独立 Desktop Shell 内仍为免刷新切换。
- **接力上限语义对齐**：`relayHopLimit: 0` 表示不限次数，RPC 返回的 `maxAgentHops` 现为 `0`，不再显示为 20。
- **暂不使用 `ctx.notifications`**：订阅通知须在清单中声明 `permissions`，不识别该字段的旧宿主会拒绝安装整个插件，因此继续使用轮询。

## v1.7.1 顶部工具栏与搜索区默认折叠

- **默认折叠释放任务列表视野**：顶栏（`MCP` 徽章与刷新按钮之间）新增折叠/展开按钮，将顶部辅助操作（`发群公告` / `回到当前群`、`自动派发协作`开关、群领队与成员筛选 HUD、统计汇总栏）以及新建任务与搜索框设为**默认折叠**，让打开群聊右侧栏或跨群看板时直接聚焦筛选条与任务列表；收起时完整保留未提交草稿与搜索/成员筛选条件，并在按钮右上角通过指示圆点提示存在激活筛选。

## v1.7.0 适配最新版 CodexHost (v0.50–v0.55.0，兼容 v0.45–v0.55+)

- **原生子智能体（Subagent）活动态聚合与防过早派发**：接入 CodexHost v0.52+ `ctx.activity.read()` 的 `parentThreadId` / `agentNickname` / `agentRole` 身份信息，自动将成员派发出的活跃子智能体聚合到父成员运行态（父 Turn 结束但子代理仍在运行/等待审批时准确保持忙/待审批态，前端成员胶囊展示 `+N` 子代理徽章与角色详情，MCP `group_room_context` 同步呈现 `subagents:N`）；同时感知群聊 `pendingWakes`，避免自动派发器向宿主待唤醒队列中的成员重复发 `@`。
- **v0.50+ 群交互式问答回执与多 Worktree 工作区回退**：`readGroupMessages` 完整解析 `interactionAnswer` 问题卡片回执并生成可读摘要（防止来源消息摘录与「从群消息建单」空白），同时解析 `avatar`、`pendingWakes`、`steeredSeqs`、`triggerSeq`、`mentionAll`；`cwd` 群聊定位与 `artifact.preview` 相对路径预览自动纳入任务负责人与群成员的独立 `member.cwd`（Worktree / `cwdPinned`）。
- **Desktop Shell 免刷新原地导航（`ctx.windows.showHost`）**：后端新增 `host.navigate` RPC 与安全路由构造器（严格限定 `/?session=...` / `/?room=...`），在独立管理页（`page`）自动作为成员「过程 ↗」与群看板「打开群聊 ↗」的页内免刷新跳转能力，并探测暴露 `hasWatchUnreadApi` / `hasNotificationsApi` / `canOpenHostRoute`。
- **反色主题嵌套修复与 CH Web / 移动端布局精修**：彻底修复操作系统深色 + CodexHost 显式亮色（`data-cx-color-scheme="light"` / `data-color-scheme="light"`）时内部 `.gtb-shell` 被误覆写为暗色的 CSS 优先级缺陷；收敛 CH Web 独立页（`data-host-target="web"`）双重外边距，增强 `<780px` 与触控设备（`pointer: coarse`）响应式排版；`scripts/pack.mjs` 门禁同步对齐 CodexHost v0.55.0 官方 `hostExtensionManifestV2Schema`（含可选 `permissions` 校验）。

## v1.6.0 适配最新版 CodexHost (v0.49.0，兼容 v0.45–v0.49+)

- **严格 JSON 清洗、2 MiB IPC 载荷守卫与 `<1s` 快速关停**：统一通过 `guardIpcResponse` 守卫全部后端 RPC 返回值（加固 `toJsonSafe` 防 `undefined`/`NaN`/`Infinity`/`bigint`/环引用，并自动优雅裁剪超大响应或将超限媒体降级为 `too_large`）；将内联媒体预览上限收敛至 ~1.31 MiB（Base64 后安全低于 2 MiB 硬上限）；`McpTaskServer.stop()` 增加 `closeIdleConnections`/`closeAllConnections` 与 500ms 兜底超时，确保在 CodexHost v0.49.0 `1000ms` 关停时限内快速无阻塞退出。
- **有界并发 `ctx.harnesses.describe` 保护**：在 `HostGroupBridge` 内置并发槽位队列（上限 8，严格低于宿主 v0.49.0 `harness` 车道 16 并发限制），多群大花名册并发刷新绝不撞穿宿主 IPC 并发限流。
- **v0.49 群私聊密语隔离（`visibleToMemberIds`）与无项目群（`projectlessWorkspace`）**：`readGroupMessages` 新增严格对齐宿主的 `viewerMemberId` 可见性校验，MCP 工具（`group_room_context`、`group_task_get`、`group_task_claim`）与自动派发去重均仅读取公开消息及目标成员可见密语，防止跨成员信息泄露；完整解析 `projectlessWorkspace`、`member.cwd` / `projectless` 与 `memorySha256`，支持按无项目工作区目录匹配群聊及解析相对路径交付产物。
- **CH Web 亮暗主题同步、Desktop 顶部安全区与 `Escape` 捕获防误关**：右侧栏与跨群主面板全面适配 CH Web v0.49.0 `data-cx-color-scheme` 属性及 `--cx-page-surface`/`--cx-page-border` 变量（修复系统与宿主主题反色时的暗色误触发与深色下拉框白底）；跨群页面适配 Desktop 沉浸式标题栏 `var(--dsh-frame-top-clearance, 0px)` 顶部安全区；内层 `Escape` 快捷键升级为捕获阶段监听并阻止冒泡，避免关闭弹窗/预览/详情时误关 CodexHost v0.49.0 独立主面板。
- **打包校验门禁与官方 `hostExtensionManifestV2Schema` 完全对齐**：`npm run pack` 新增 Windows 保留名、可移植相对路径与 32 层深度校验、大小写/NFC 路径去重、官方扩展包文件后缀白名单、禁止 `.host-extension-generation.json`、`backend.entry` 与前端入口互斥、单脚本 2 MiB 与总截图 2 MiB 上限及去注释静态安全扫描。

## v1.5.0 适配最新版 CodexHost (v0.45–v0.48+)

- **成员重置/重绑会话兼容（`formerThreadIds`）**：群成员在最新版 CodexHost 执行原地重置会话（`groups/member/reset`）或重绑（`groups/member/rebind`）后，后端 `findGroupRoomByThreadId` 与 MCP 工具支持按四级优先级（活跃当前会话 → 活跃历史 `formerThreadIds` → 已移出当前会话 → 已移出历史 `formerThreadIds`）精准归属原群与成员，避免切换旧会话时掉出群看板；同时 `GroupTaskDispatcher` 在检测到成员 `threadId` 变更时自动重置空闲防抖窗口，防止重置瞬间误派发。
- **远端镜像群与远端 Peer 成员防碰撞隔离**：自动识别并跳过远端镜像群（`remote`）以及远端 Peer 成员（`hostId` / `remote`），不在本机活动态与空闲候选人计算中混用远端 `threadId`，彻底杜绝跨机 `threadId` 碰撞。
- **实时群聊快照推送（`api.threads.watchGroups`）**：CH Web 右侧栏接入 v0.47.1+ 官方 `api.threads.watchGroups` 订阅（120ms 防抖静默刷新），建群、改名、增删成员、切换领队或重置成员会话即时同步，无需等待轮询；老版本宿主自动平滑降级。
- **右侧栏直达定位（`context.params` / `context.onParamsChange`）**：支持通过 `api.rightSidebar.openTab("task-board", { params: { roomId, taskId } })` 直达指定群聊或具体任务详情（兼容 UUID、短编号 `#12` 与 `group:<uuid>` 引用）；设置弹窗改动同步后即时静默刷新已挂载看板。
- **跨端主题与深色表单同步（`api.colorScheme` / `api.onColorSchemeChange`）**：跨群管理页显式订阅宿主的亮/暗主题与 `api.hostTarget`，同步 `data-color-scheme` 与 `color-scheme`（覆盖仅依赖系统 `prefers-color-scheme` 的偏差），并在右侧栏与管理页统一补充原生表单 `color-scheme: inherit`，消除深色模式下下拉框白底问题。
- **发布级静态安全与契约校验门禁**：`npm run pack` 新增版本一致性、图片魔数与体积上限、运行时静态安全扫描（禁 `eval` / `new Function` / `child_process`、禁 Desktop 链接器不支持的动态 `import()` 与裸包名、禁 CSS `@import`）及 SHA-256 校验输出。

## v1.4.0 搜索与多人协作

- 在群聊侧栏或指挥台打开单群看板，输入 `#12` 精确定位任务，或输入 `@lin 周报 .md` 查找负责人、报告名和文件路径同时匹配的任务。空格分隔的词需要全部命中，英文忽略大小写。支持标题、进展、详情、负责人、产物标签和路径，不读取文件内容。搜索可叠加状态和成员筛选，按 `Esc` 清空搜索，切群后重置。
- 「清理已结束」仅移除当前列表中已完成或已取消的任务。按钮显示数量，点击两次确认。确认期间看板变化会取消清理，请刷新后核对。清理会删除看板记录，原始交付文件保留。
- 若队友先保存了同一任务，详情页会保留当前草稿。点「复制草稿」保存一份文本，再点「放弃草稿并刷新」核对最新内容。草稿只在当前详情页保留，关闭页面或离开任务前请先复制。编辑其他任务不会导致这项保存冲突。
- 旧任务首次读取时 `revision` 默认为 `0`，无需迁移。若文件无法解析或包含无效的空任务，后台会阻止覆盖。请先备份并检查对应看板的 JSON 文件。

### MCP 查询和更新

调用 `group_task_list` 时可传 `{"roomTitle":"研发群","query":"@lin 周报","limit":10,"offset":0}`。`total` 是匹配总数，`count` 是本页数量，`counts` 仍是全群统计。用返回的 `nextOffset` 继续查询，值为 `null` 时结束。每页可取 1 至 200 项，省略分页参数保持原有返回范围。若 `boardVersion` 变化，请从第一页重新查询。

通过 `group_task_get` 或 `group_task_list` 读取 `task.revision` 后，建议把它作为 `expectedRevision` 传给 `group_task_update` 或 `group_task_delete`。例如 `{"roomTitle":"研发群","task":"#12","expectedRevision":3,"progressNote":"周报已复核"}`。遇到 `TASK_CONFLICT` 时先重新读取任务，核对后再提交。旧客户端仍可省略该参数，此时不会检查写入冲突。

## 核心特性

- **视觉工艺重构、交互连续性与无障碍体验升级（v1.3.1 新增）**：
  - **视觉秩序与排版精修**：全面贯彻留白优先分组、零卡片套娃、极细描边、同心紧凑圆角（8/6/4px 体系）、克制单一强调色、同色明暗阶与三层明暗对比；统一使用语义状态小圆点配中性文字、等宽数字（`tabular-nums`）、基线对齐与标题平衡断行（`text-wrap: balance`），让右侧栏与跨群总览页视觉更利落。
  - **交互连续性与容错反馈**：重绘期间自动保持列表/详情/预览器/总览页滚动位置不跳动；状态变更、接单认领与跨群快速完成/解除卡点均提供可**撤销（Undo）轻提示**；筛选无匹配任务时提供「查看全部任务」一键救援；所有写操作增加防重复提交与错误横幅提示，并修复成员对象缺少 `handle` 时的空值边界异常。
  - **键盘快捷键、容器自适应与无障碍**：支持分层 `Escape`（依次关闭更多菜单并归还焦点 → 产物预览器返回上级/退出 → 取消改派 → 详情返回列表）、预览器 `←`/`→` 切换多产物、`Cmd/Ctrl + Enter` 快捷提交；引入 `@container` 窄栏自适应、`overscroll-behavior: contain`、统一 `:focus-visible` 焦点环、`aria-pressed`/`aria-current` 状态标记及 `prefers-reduced-motion` 降级支持。

- **已完成界面交付产物直达与内置只读预览器（v1.3.0 新增）**：
  - **卡片直达交付入口**：已完成任务卡片取消整体灰暗淡化，改为绿色语义左边框；卡片内直接展示带类型图标的**产物芯片**（最多 3 个 + `+N 项`）与绿色主按钮 **「查看产物」/「查看产物 (N)」**，切换到「已完成」筛选时同步呈现已完成任务数与交付产物总数统计横幅。
  - **内置安全只读预览器（`artifact.preview` RPC）**：支持按群聊 `defaultCwd`（及 v0.49+ 无项目群 `projectlessWorkspace`）自动解析相对路径（兼容 `~/` 与 `file://`），支持 **Markdown（渲染/源码一键切换）、代码/纯文本（256 KiB 截断提示）、图片（点击原图/适应缩放）、音频/视频播放、目录浏览（逐级下钻与返回上层）、外部 HTTP(S) 链接**，以及缺失/超大（> 1.31 MiB 媒体受宿主 2 MiB IPC 安全上限约束）/二进制文件友好提示；SVG 按纯文本安全展示避免脚本执行风险。
  - **详情页产物置顶高亮**：已完成/已取消任务的详情页自动将交付产物卡片置顶高亮，支持多产物标签页与分页器连续浏览。
- **右侧栏整体视觉优化与跨群总览页一致体验（v1.3.0 新增）**：
  - 顶部工具栏减负：将「复制协作规则」「复制简报」收拢进右上角 **「更多工具」** 下拉菜单（附说明文案，兼容 Shadow DOM 点击外部关闭），刷新按钮图标化；筛选胶囊补齐「待办」与「已完成」实时计数徽章；全面微调卡片层次、圆角轻阴影及浅色/深色主题对比度。

- **双协作模式一键热切换（默认人工协作，按需开启自动派发）**：
  - **默认人工协作模式（`autoDispatchOnIdle: false`）**：开箱保持传统轻量人工协作体验——后台自动派发器关闭、界面不展示多余的排队/自动派发控件、群共享记忆规范简洁轻量、MCP 仅暴露 **8 个核心工具**（`group_task_claim` 与 `group_task_dispatch` 默认隐藏并拒绝调用），完全不打扰日常人工编排节奏。
  - **看板顶部一键开启重度自动派发协作**：在群聊右侧栏顶部与跨群指挥台顶部均提供显眼的 **「自动派发协作」** 开关（两侧实时联动，且支持在设置中通过 `autoDispatchOnIdle` 同步调整），切换时**无需重启本地 MCP 服务**即可热生效，即时切换 MCP 工具集（8 ↔ 10 个）与界面协作视图。
- **按需启用：忙碌成员看板排队 & 空闲自动派发闭环**（开启「自动派发协作」后生效）：
  - **挂在看板安全排队**：当领队拆解任务分配给**正在工作中**（`running`）或**待审批**（`waiting`）的成员、对方无法立即认领时，支持通过 UI（「创建后 `@派发`（忙则自动排队）」/ 卡片「⏳ 排队等空闲」）或 MCP（`group_task_create(..., dispatch: "queue"|"auto")` / `group_task_dispatch`）将任务以 `dispatchState: "queued"` 稳妥挂入群任务看板，并实时展示排队原因（`member_busy` / `member_waiting` / `deps_pending` / `relay_paused` / `member_muted`），绝不硬 `@` 打断正在工作的成员。
  - **空闲自动唤醒派发 + 完工主动接力双保险**：后端内置零空闲开销的 `GroupTaskDispatcher`，在检测到成员稳定空闲且前置依赖就绪时自动向群聊发送原生 `[@成员](group-member://...)` 认领通知（内置稳定空闲防抖、单成员冷却与近期群消息去重防重复唤醒）；同时成员在调用 `group_task_update(status: "done")` 完工时会立即在返回中收到名下挂起的下一项就绪任务（`nextClaimableForActor`），可直接调用 `group_task_claim` 原子认领无缝续跑。
  - **原子认领与一键改派空闲队友**：动态暴露 `group_task_claim` 锁内校验归属冲突与依赖就绪（防多 Agent 并发抢单）；负责人下拉框实时标注每个成员的忙闲态与在手任务数，任务卡片支持一键「改派」「接单开工」「待审批 ↗」；跨群指挥台同步呈现「跨群待认领 / 排队」汇总视图。
- **深度对齐 CodexHost 群聊协议与领队模式**：
  - **领队模式默认指派 & 精准会话定位**：自动读取群聊 `leaderMemberId`、`relayPaused`、`unmentionedPolicy`、`memoryVersion`、`memoryMaxBytes`、成员 `roleSnapshot` 与 `note`；右侧栏 `session.scope` 全面兼容直接传入群 `roomId`、`group:<roomId>`、`codex://groups/<roomId>` 与成员 `threadId`，并对未保存 `draft-*` 会话给出友好一键切群提示；修复 `relayHopLimit: 0` 回退正整数 `maxAgentHops` 及同名旧成员 `handle` 过滤。
  - **零误唤醒（`@`-free）态势简报 & 群消息一键转任务**：严格遵守 CodexHost 群聊去 `@` 汇报规则；顶部新增「从群消息」直达入口，挑选群消息建单时自动剥离标题前导 `@成员名`、关联来源消息与附件，并智能预选被提及的活跃成员。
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
2. **手动导入**。使用本地构建的 `dist/group-task-board-v1.8.0.zip` 或从 [Releases](https://github.com/lonehsigle/codexhost-group-task-board/releases/latest) 下载已发布的插件 ZIP，在插件中心选择「导入插件」，核对版本并启用。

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

## 已暴露的 MCP 工具（默认 8 个核心 + 开启自动派发协作后扩展至 10 个）与资源

| 工具名 | 生效模式 | 作用 |
| --- | --- | --- |
| `group_rooms_list` | 始终可用 | 列出本机所有群聊房间、Leader/P2P 模式、接力暂停态、成员实时忙闲态与看板统计 |
| `group_room_context` | 始终可用 | 单次调用获取群聊协同全貌：针对调用者的 Leader 规则、花名册忙闲负载、去 `@` 简报、可选共享记忆与最近消息（开启自动派发协作时额外返回你名下待认领任务与全群排队队列） |
| `group_task_list` | 始终可用 | 支持 `roomId`/`roomTitle`/`threadId`/`cwd` 智能定位并按状态、优先级、负责人、待协助过滤任务（开启自动派发协作时支持 `dispatchState` 与 `claimableOnly`） |
| `group_task_get` | 始终可用 | 读取单任务完整 Markdown 详情、优先级、依赖就绪状态、来源群消息原文摘要与交付产物（开启自动派发协作时含排队/派发与认领态） |
| `group_task_create` | 始终可用 | 新建任务并记录优先级、前置依赖 `blockedBy`、归属、待协助标记、来源消息与交付产物（开启自动派发协作时支持 `dispatch` 排队/派发策略与空闲替代人选） |
| `group_task_update` | 始终可用 | 更新状态/优先级/依赖/负责人/进展或锁内原子增删产物；完成任务时自动返回解锁下游任务与 Leader 汇报提示（开启自动派发协作时附带 `nextClaimableForActor` 接力提示） |
| `group_task_delete` | 始终可用 | 按 UUID 或 `#shortId` 删除任务，可用 `expectedRevision` 检查版本 |
| `group_board_brief` | 始终可用 | 生成极简、绝对无 `@` 的 Markdown / compact 态势简报（可直接引用至群聊不误唤醒队友） |
| `group_task_claim` | 仅开启自动派发协作 | 原子认领指定任务或自动认领调用者名下最高优先级的就绪任务（防并发抢单并校验前置依赖） |
| `group_task_dispatch` | 仅开启自动派发协作 | 智能派发或挂起排队：成员空闲且依赖就绪时立即发原生 `@` 唤醒认领，成员忙碌/等待审批/依赖未就绪时自动挂看板排队待空闲派发 |

- **MCP Resources**：`group-task-board://rooms`、`group-task-board://room/<roomId>/brief`、`group-task-board://room/<roomId>/context`

## 本地开发与验证

```bash
npm test      # 运行存储、群聊解析、产物预览、官方桥接、双模式开关、空闲自动派发、MCP 工具与后端 RPC 全套单测
npm run pack  # 静态安全校验、v0.55 Schema 审计并打包 dist/package/ 与 dist/group-task-board-v1.8.0.zip
```

## 开源许可

自 v1.4.0 起，本项目采用 **GNU Lesser General Public License v3.0 only**（`LGPL-3.0-only`）。完整条款见 [LICENSE](LICENSE)，其引用的 GNU GPL v3 正文见 [licenses/COPYING.txt](licenses/COPYING.txt)。源码、构建脚本及测试随对应 GitHub 标签公开，运行 `npm run pack` 可重新构建插件安装包。

原作者的版权声明与原 MIT 许可全文保留在 [licenses/LICENSE-MIT.txt](licenses/LICENSE-MIT.txt)。v1.3.1 及之前已经发布的 MIT 版本继续遵循其原有许可。
