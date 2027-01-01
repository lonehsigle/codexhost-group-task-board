import { escapeHtml } from "./format.mjs";
import { isChineseLocale } from "./i18n.mjs";

export const HELP_TABS = ["quickstart", "modes", "handoff", "artifacts", "faq"];

const GUIDE_ZH = {
  title: "任务看板使用说明",
  subtitle: "不讲技术黑话，按真实使用场景 1 分钟上手",
  closeLabel: "关闭使用说明",
  tabs: [
    { id: "quickstart", label: "快速上手" },
    { id: "modes", label: "协作模式" },
    { id: "handoff", label: "替补交接" },
    { id: "artifacts", label: "产物入库" },
    { id: "faq", label: "常见问题" },
  ],
  sections: {
    quickstart: {
      intro:
        "群里人多、聊得快，消息一刷屏就容易忘「谁在干嘛、做到哪一步了、结果文件在哪」。任务看板就是挂在群聊旁边的一块公共白板：讨论留在聊天区，分工、进度和成果文件都收在看板里。",
      items: [
        {
          badge: "第 1 步",
          tone: "accent",
          title: "先让群里的 AI 认识这块看板",
          scene: "每个新群聊只需要点一次",
          body: "点顶栏的 ⌄ 展开工具栏，再点一下「同步规则到群记忆」（变成绿点「记忆 vN」就成功了）。之后群里的 AI 干活时会自动来看板认领任务、汇报进度、挂上交付文件，不用每次在群里重复叮嘱。",
        },
        {
          badge: "第 2 步",
          tone: "accent",
          title: "随手记一条任务，或直接从群聊转过来",
          scene: "想到什么需求就立刻记下来",
          body: "在顶部输入框写一句标题按回车就能建好任务卡（领队群会默认指派给领队，点「选项」可改负责人、优先级和前置依赖）。如果需求刚在群聊里提过，点「从群消息」选中那条消息，标题、负责人和附件会自动帮你填好。",
        },
        {
          badge: "第 3 步",
          tone: "green",
          title: "盯进度、及时拍板、原地验收文件",
          scene: "不用翻几百条聊天记录找结果",
          body: "需要你拿主意的任务会亮出「待我协助」并自动置顶提醒；做完的任务点「查看产物」就能直接在侧边栏看 Markdown 报告、图片、代码和网页，满意还能一键存到官方产物库。",
        },
      ],
      tip: "小贴士：如果觉得顶部工具栏占地方，点右上角 ⌃ 可以随时收起，只留清爽的任务列表；需要新建或筛选时再展开即可。",
    },
    modes: {
      intro:
        "工具栏最上面的三选一切换条用来决定「看板怎么配合 AI 干活」。三种模式随时可以热切换，按当下的工作场景选最顺手的就行：",
      items: [
        {
          badge: "默认 · 最省心",
          tone: "accent",
          title: "人工协作",
          scene: "日常杂活、需要边聊边改、不想 AI 自己乱 @ 刷屏",
          body: "看板只当一块安安静静的共享进度板，不会自动派单也不会后台起新会话。由你和领队手动分配或点「发 @跟进」提醒对应成员，最贴近传统群聊习惯。",
        },
        {
          badge: "流水线接力",
          tone: "green",
          title: "自动派发",
          scene: "一口气拆出好多任务，想让 AI 们依次忙完自动接下一单",
          body: "如果某位成员手里正忙着（或还有前置任务没做完），新任务先安安静静排在看板队列里，绝不半路打断他；等他彻底空闲下来，看板会自动 @ 他认领下一条任务。",
        },
        {
          badge: "清净拿结果",
          tone: "purple",
          title: "后台委派",
          scene: "调研资料、写长报告、巡检代码等不需要在群里讨论的独立活",
          body: "点卡片上的「后台执行」或「后台只读执行」，AI 会在群外独立会话里默默做完，整个过程不进群聊刷屏；等这批后台任务全部结束后，看板只唤醒领队汇总一次结果。",
        },
      ],
      tip: "开启「自动派发」或「后台委派」后，下方会出现「不可用自动切换替补」开关：打开它之后，如果干活的成员突然故障或停用，看板会自动在同角色组里换下一位健康队友顶上（单任务最多自动切 2 次，防止来回折腾）。",
    },
    handoff: {
      intro:
        "多 Agent 协作最怕某个角色干到一半突然限流、额度用光、连续报错或被移出群聊。用「角色组」和「转交替补」，不用推倒重来，直接把半成品无缝交给下一位继续做：",
      items: [
        {
          badge: "提前备好替补",
          tone: "accent",
          title: "建「角色组」排好主力与替补顺序",
          scene: "群里有多个能互相顶班的 AI（比如两个写代码的、两个做调研的）",
          body: "点顶部「角色组」→「+ 新建角色组」，把同职能成员按「1 号主力 → 2 号替补 → 3 号替补」排好队。如果成员本身配置了相同的角色模板，看板也会自动把他们归为一组隐式替补池。",
        },
        {
          badge: "单条任务接力",
          tone: "warn",
          title: "点「转交替补」把上下文打包交给下家",
          scene: "某个成员卡住、报错，或你想临时换个更合适的成员接着做",
          body: "一旦负责人异常，顶部会出现醒目红条，卡片也会标出「需交接」。点「转交替补」，挑一位系统按健康度排好的替补（还能补一句交代），看板会自动把前任的进度、产出文件和报错一并交接过去。",
        },
        {
          badge: "一键下线排空",
          tone: "danger",
          title: "停用并批量转交（一次把活全分出去）",
          scene: "某个账号彻底没额度了，名下还挂着好几条没做完的任务",
          body: "在「角色组」面板最下方的成员列表里，对故障成员点「停用并批量转交」。看板会先把它标为「暂不可用」（只影响看板，不会改动你的群聊设置），再把它名下所有未完成任务一次性转交给健康替补；等以后恢复了点「恢复可用」即可。",
        },
      ],
      tip: "如果接班成员的工作目录和原负责人不一样，交接弹窗会自动提醒你，并在交接说明里提示接班 AI 先核对原目录里的改动。",
    },
    artifacts: {
      intro:
        "任务做完后留下的好报告、流程图、网页或代码片段，不用散落在聊天记录里，可以直接在看板里一键推送到 CodexHost 官方「产物库」长期保存和版本管理：",
      items: [
        {
          badge: "单文件直推",
          tone: "accent",
          title: "点「推至产物库」一键归档成果",
          scene: "任务详情页的交付产物区，或打开产物预览器时",
          body: "Markdown 报告（.md）、架构/流程图（.svg / .mmd / .excalidraw）、网页（.html）会按原格式直接入库；常见代码文件（.ts / .py / .json 等）和外部网址会自动包装成清爽的 Markdown 文档存进产物库。",
        },
        {
          badge: "整单复盘归档",
          tone: "green",
          title: "点「推总结至产物库」打包整张任务",
          scene: "任务本身没有附件，或想把背景、结论和交接记录一起沉淀下来",
          body: "点开任务「详情」，在产物区标题栏右侧点「推总结至产物库」，看板会自动把任务标题、状态、负责人、进展结论、详情正文、关联产物路径和交接轨迹汇总成一篇完整的文档存入产物库。",
        },
        {
          badge: "原地升级版本",
          tone: "green",
          title: "内容修改后再点一次，直接升 v2 / v3",
          scene: "报告或代码又改了一版，不想在产物库留一堆重复文件",
          body: "推过的产物会显示绿色「产物库 v1」标签，按钮自动变成「更新产物库」。改完内容再点一下，会在原产物上直接追加新版本（v2、v3…），版本历史清清楚楚。",
        },
      ],
      tip: "图片（PNG/JPG）、PDF、音视频、整个文件夹或超过 1 MB 的大文件暂不支持网页直接推送；点击后底部会给出一条现成命令，点「复制入库命令」发给群里的 AI 即可帮你整包导入产物库。",
    },
    faq: {
      intro: "平时用看板最常遇到的几个小问题和顺手技巧，都整理在这里：",
      items: [
        {
          badge: "看个人进度",
          tone: "accent",
          title: "怎么只看某个成员的活，或看他在忙什么？",
          scene: "顶部成员胶囊栏",
          body: "点任意成员名字胶囊，列表立即只显示他的任务（再点「全部成员」恢复）；点成员名字右侧的小 ↗ 箭头，可以直接跳到该成员的会话里看他实时在干什么。",
        },
        {
          badge: "安全清理",
          tone: "green",
          title: "「清理已结束」会不会误删正在做的任务？",
          scene: "搜索框右侧的清理按钮",
          body: "不会。它只清理当前筛选和搜索结果里「已完成」和「已取消」的任务，而且必须连点两下确认才会执行；未完成的任务永远不会被清掉。",
        },
        {
          badge: "发群权限",
          tone: "warn",
          title: "为什么点「发 @跟进」或「发公告」提示需要发群令牌？",
          scene: "CodexHost v0.65+ 安全策略提示",
          body: "新版 CodexHost 为了安全，默认不让插件直接往群聊发消息。按提示在终端运行一行 `codexhost client add group-task-board --scope dispatch`，把生成的 chc_... 令牌粘到插件设置（或跨群页面）里的「发群令牌」即可恢复自动发群；不配也可以正常建任务、看进度，或点「复制」自己粘贴进群聊。",
        },
        {
          badge: "搜索与快捷键",
          tone: "purple",
          title: "快速找任务与键盘小技巧",
          scene: "任务多了怎么秒找",
          body: "搜索框支持按任务标题、产物文件名、#编号 或 @负责人 组合搜索（多个关键词用空格隔开）。预览产物时按 ← / → 切换上一份或下一份；在详情页编辑时按 ⌘/Ctrl + Enter 直接保存；按 Esc 可随时关掉弹窗或退回列表。",
        },
      ],
      tip: "想同时看多个群的待办与「待我协助」汇总？可以在左侧「插件」页直接点开「群聊任务看板」独立页面，一站式统管本机所有群聊任务。",
    },
  },
};

const GUIDE_EN = {
  title: "Task Board User Guide",
  subtitle: "Plain-language scenarios and step-by-step tips — zero jargon",
  closeLabel: "Close user guide",
  tabs: [
    { id: "quickstart", label: "Quick Start" },
    { id: "modes", label: "Collab Modes" },
    { id: "handoff", label: "Backups & Handoff" },
    { id: "artifacts", label: "Artifacts Library" },
    { id: "faq", label: "Tips & FAQ" },
  ],
  sections: {
    quickstart: {
      intro:
        "Group chats move fast — once messages scroll past, it's easy to lose track of who is doing what and where the final files live. Think of Task Board as a shared whiteboard next to your chat: discussion stays in chat, while ownership, progress, and deliverables stay organized here.",
      items: [
        {
          badge: "Step 1",
          tone: "accent",
          title: "Introduce the board to your group teammates",
          scene: "Just once per new group room",
          body: "Expand the top bar with ⌄ and click \"Sync to Memory\" (it turns green as \"Memory vN\"). From then on, agents in the room know to check the board, claim tasks, post progress notes, and attach files automatically.",
        },
        {
          badge: "Step 2",
          tone: "accent",
          title: "Add a task directly or turn a chat message into one",
          scene: "Whenever a new request comes up",
          body: "Type a title in the top input and press Enter (Leader rooms assign the leader by default; click \"Options\" to pick another owner, priority, or prerequisites). Or click \"From chat\" to turn a recent group message into a task with owner and attachments pre-filled.",
        },
        {
          badge: "Step 3",
          tone: "green",
          title: "Review blockers and preview files right in place",
          scene: "No more scrolling through hundreds of messages",
          body: "Tasks that need your decision are pinned with a \"Needs you\" badge. Finished tasks show a \"View artifact\" button so you can read Markdown reports, images, and code right in the sidebar — and push keepers into Artifacts in one click.",
        },
      ],
      tip: "Tip: Want a cleaner view? Click ⌃ in the header anytime to collapse the top controls and leave more room for your task list.",
    },
    modes: {
      intro:
        "The 3-way switch at the top lets you choose how actively the board coordinates agents. You can switch modes anytime without restarting anything:",
      items: [
        {
          badge: "Default · Relaxed",
          tone: "accent",
          title: "Manual",
          scene: "Everyday tasks, back-and-forth chats, no automated @mentions",
          body: "The board works purely as a clean shared tracker. Nothing gets auto-dispatched or run in the background — you and the leader stay in full manual control.",
        },
        {
          badge: "Queue & Auto-Run",
          tone: "green",
          title: "Auto-Dispatch",
          scene: "You have a batch of tasks and want agents to work through them smoothly",
          body: "If a teammate is currently busy (or waiting on prerequisite tasks), new tasks wait patiently in the board queue instead of interrupting them. As soon as they become idle, the board @mentions them to pick up the next task.",
        },
        {
          badge: "Quiet Results",
          tone: "purple",
          title: "Background",
          scene: "Independent research, report writing, or checks that don't need chat noise",
          body: "Click \"Run in background\" (or \"Run read-only\") on a task card. The agent works in an isolated session outside the group chat, keeping the room quiet, and wakes the leader once when the whole batch finishes.",
        },
      ],
      tip: "When Auto-Dispatch or Background is active, an \"Auto-failover to role group\" switch appears below: turn it on to automatically move a task to the next healthy teammate in the same role group if an owner becomes unavailable or fails (capped at 2 auto hops per task).",
    },
    handoff: {
      intro:
        "When an agent hits a rate limit, runs out of quota, keeps failing replies, or leaves the room mid-task, you don't have to start over — hand the half-finished work cleanly to a backup:",
      items: [
        {
          badge: "Plan Backups",
          tone: "accent",
          title: "Set up Role Groups (Primary → Backup order)",
          scene: "Multiple teammates can cover the same kind of work",
          body: "Click \"Role Groups\" → \"+ New Role Group\" and order interchangeable teammates from primary to fallback. Teammates sharing the same role template are also grouped automatically as a built-in fallback pool.",
        },
        {
          badge: "Single-Task Handoff",
          tone: "warn",
          title: "Click \"Hand off\" to pass full context to a backup",
          scene: "One owner is stuck, failing, or you want another agent to take over",
          body: "Affected tasks show a red \"Needs handoff\" alert. Click \"Hand off\" to pick a ranked healthy backup (with an optional note) — the board bundles previous progress, attached files, and errors so the incoming agent can pick right up.",
        },
        {
          badge: "Bulk Reassign",
          tone: "danger",
          title: "Drain & hand off all open tasks at once",
          scene: "An agent is completely unavailable and owns several open tasks",
          body: "Open \"Role Groups\", find the member in the availability list, and click \"Drain & hand off\". They are paused on this board only (your group settings stay untouched) and all their open tasks move to healthy backups. Click \"Restore available\" once they're back.",
        },
      ],
      tip: "If the incoming teammate uses a different workspace folder, the handoff dialog warns you and instructs the new agent to inspect prior changes in the previous workspace.",
    },
    artifacts: {
      intro:
        "Keep valuable reports, diagrams, HTML demos, and code snippets from your group tasks by pushing them straight into CodexHost's official Artifacts Library:",
      items: [
        {
          badge: "One-Click Push",
          tone: "accent",
          title: "Push individual task deliverables",
          scene: "Inside a task's Details view or the Artifact Previewer",
          body: "Click \"Push to Artifacts\" next to any file. Markdown (.md), diagrams (.svg / .mmd / .excalidraw), and web pages (.html) are stored in their native format; source code files and web links are neatly wrapped into readable Markdown documents.",
        },
        {
          badge: "Whole-Task Summary",
          tone: "green",
          title: "Click \"Push Summary\" to archive the whole task",
          scene: "Great for wrapping up a task's context, outcome, and handoff trail",
          body: "In the deliverables header of a task's Details view, click \"Push Summary\" to compile the title, status, owner, progress note, Markdown summary, deliverable paths, and handoff history into one clean document.",
        },
        {
          badge: "In-Place Versioning",
          tone: "green",
          title: "Push again to bump v1 → v2 without duplicates",
          scene: "You revised a report or code file and want the library updated",
          body: "Already-pushed items display a green \"Artifact v1\" badge and switch to \"Update Artifact\". Clicking again appends a new version (v2, v3…) on the same artifact instead of creating clutter.",
        },
      ],
      tip: "Binary files (PNG/JPG, PDF, audio/video), folders, or files over 1 MB cannot be pushed directly from the browser. Clicking shows a ready-to-run CLI command — click \"Copy CLI Cmd\" and paste it to an agent to import the whole file or folder.",
    },
    faq: {
      intro: "Quick answers and handy shortcuts for everyday use:",
      items: [
        {
          badge: "Filter by Person",
          tone: "accent",
          title: "How do I focus on one teammate's tasks or check what they're doing?",
          scene: "Member chips in the top HUD",
          body: "Click any teammate's chip to filter the list to their tasks (click \"All\" to reset). Click the small ↗ icon on the right side of a chip to jump straight into their live session.",
        },
        {
          badge: "Safe Cleanup",
          tone: "green",
          title: "Will \"Clear closed\" delete active or todo tasks?",
          scene: "Button next to the search box",
          body: "Never. It only removes Completed and Cancelled tasks currently shown in your filtered/searched list, and always requires a second confirmation click.",
        },
        {
          badge: "Group Posting",
          tone: "warn",
          title: "Why does posting @follow-ups or notices ask for a group post token?",
          scene: "CodexHost v0.65+ security boundary",
          body: "Newer CodexHost versions restrict extensions from posting directly into group chats by default. Run `codexhost client add group-task-board --scope dispatch` in your terminal and paste the chc_... token into extension settings (or the command page). Without it, creating tasks, tracking progress, and copying @prompts still work seamlessly.",
        },
        {
          badge: "Search & Keys",
          tone: "purple",
          title: "Fast search and keyboard shortcuts",
          scene: "Navigating busy boards effortlessly",
          body: "Combine keywords separated by spaces in the search box (titles, filenames, #IDs, or @owners). Use ← / → to flip between artifacts in the previewer, ⌘/Ctrl + Enter to save task details, and Esc anytime to close dialogs or step back.",
        },
      ],
      tip: "Managing several groups at once? Open the standalone \"Group Task Board\" page from the Plugins tab to see every room's \"Needs you\", active, and queued work in one place.",
    },
  },
};

export function renderHelpGuideModal({
  locale = "zh-CN",
  activeTab = "quickstart",
  closeIconSvg = "×",
  dataPrefix = "gtb",
}) {
  const guide = isChineseLocale(locale) ? GUIDE_ZH : GUIDE_EN;
  const tabId = HELP_TABS.includes(activeTab) ? activeTab : "quickstart";
  const section = guide.sections[tabId] ?? guide.sections.quickstart;
  const p = escapeHtml(dataPrefix);

  const tabsHtml = guide.tabs
    .map(
      (tab) =>
        `<button type="button" role="tab" aria-selected="${tab.id === tabId ? "true" : "false"}" class="gtb-help-tab${
          tab.id === tabId ? " is-active" : ""
        }" data-${p}-help-tab="${escapeHtml(tab.id)}">${escapeHtml(tab.label)}</button>`,
    )
    .join("");

  const cardsHtml = section.items
    .map(
      (item) => `<article class="gtb-help-card">
        <div class="gtb-help-card-head">
          <span class="gtb-help-badge is-${escapeHtml(item.tone || "accent")}">${escapeHtml(item.badge)}</span>
          <h4 class="gtb-help-card-title">${escapeHtml(item.title)}</h4>
        </div>
        ${item.scene ? `<div class="gtb-help-card-scene">${escapeHtml(item.scene)}</div>` : ""}
        <p class="gtb-help-card-body">${escapeHtml(item.body)}</p>
      </article>`,
    )
    .join("");

  return `
    <div class="gtb-modal-backdrop" data-${p}-help-backdrop>
      <div class="gtb-modal-card gtb-help-modal" role="dialog" aria-modal="true" aria-label="${escapeHtml(guide.title)}" data-${p}-help-modal>
        <div class="gtb-modal-head gtb-help-head">
          <div class="gtb-help-title-wrap">
            <h3>${escapeHtml(guide.title)}</h3>
            <p class="gtb-help-subtitle">${escapeHtml(guide.subtitle)}</p>
          </div>
          <button type="button" class="gtb-icon-btn" data-${p}-close-help aria-label="${escapeHtml(guide.closeLabel)}">${closeIconSvg}</button>
        </div>
        <div class="gtb-help-tabs" role="tablist">${tabsHtml}</div>
        <div class="gtb-modal-body gtb-help-body">
          <div class="gtb-help-intro">${escapeHtml(section.intro)}</div>
          <div class="gtb-help-cards">${cardsHtml}</div>
          ${section.tip ? `<div class="gtb-help-tip">${escapeHtml(section.tip)}</div>` : ""}
        </div>
      </div>
    </div>
  `;
}
