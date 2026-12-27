# System Reminder 隐藏消息协议

`<system-reminder>` 是注入到 AI Session 的 user message 包装协议：模型可以读取其中的系统或产品上下文，前端用户气泡则只显示 envelope 之后的可见正文（`visibleText`）并附带可选 badge。凡是需要「模型可见、界面隐藏或折叠展示」的注入消息，均应复用本协议，不再为单个业务另建隐藏规则。

Space IssueDelivery 在本协议的通用外层之内拥有独立的 Registered Agent 提示词规范，详见 [`space_issue_delivery_protocol.md`](./space_issue_delivery_protocol.md)；本文聚焦外层 envelope、badge、可见正文提取以及各类逐轮动态上下文的通用协议。

## 适用边界

适用场景：

- 后台任务、Cron、IM Heartbeat 等系统事件需要唤醒或通知 Agent；
- 浮球、渠道消息、Space Issue、主对话兄弟会话等场景需补充逐轮上下文，而界面仅展示用户原文或短提示；
- 注入消息在会话历史、标题生成、搜索定位和列表预览中需要可控展示。

不适用场景：

- 贯穿整个 Session 的身份、场景与能力发现提示：走 [`system_prompt_architecture.md`](./system_prompt_architecture.md) 的产品级 system prompt append；工作区长期规则仍归 `CLAUDE.md` / `.claude/rules/` / Runtime 原生指令。
- 普通跨 Session 协作事件：走 [`session_architecture.md`](./session_architecture.md) 的 `<myagents-session-event>` 协议。该协议整体包裹在隐藏 envelope 中；前端仅对 `send.request` 提取 `<payload>` 与 `source_label` 展示用户气泡，自动回传的 `send.result`、`watch` 及本地 `network.return_unavailable` 保持隐藏，禁止泄露内部摘要或 Session ID。
- 图片、文件与大体积工具产物：走 [`tool_attachment_pipeline.md`](./tool_attachment_pipeline.md) 的 `ToolAttachment[]`，不要塞入文本 Prompt。

## 协议结构

标准结构如下：

```xml
<system-reminder>
<BADGE_TAG>
<instruction>
  仅给模型看的处理指令。
</instruction>
<context>
  仅给模型看的结构化上下文。
</context>
</BADGE_TAG>
</system-reminder>
用户可见文本
```

核心规则：

1. 整条消息必须以 `<system-reminder>` 开头；`parseLeadingSystemReminder()` 只解析前置 envelope。
2. `<system-reminder>` 内第一层首个 XML 风格标签作为 `kind`（如 `<HEARTBEAT>`、`<CRON_TASK>`、`<FLOATING_BALL_CONTEXT>`），也是前端 badge 的依据。
3. `</system-reminder>` 之后的文本为 `visibleText`，用于用户气泡、搜索索引、列表预览、Query Navigator 与统计详情中的 turn 触发展示。
4. 同一条消息只应包含一个前置 `<system-reminder>` envelope。多个分段按固定顺序合并入单 envelope：既有主段（Goal / Task / Heartbeat / Inbox 等）→ `CHANNEL_CONTEXT` → `AGENT_MENTIONS` → `SIBLING_SESSIONS` → `WORKSPACE_WORKERS_UPDATE`（均按需省略，原有主段保留其 badge 与触发归因）。
5. 出现版本化 `CHANNEL_CONTEXT`、`SIBLING_SESSIONS`、`WORKSPACE_WORKERS_UPDATE` 或 `<LITERAL_TAIL version="1"/>` 标记时，其后的 `visibleText` 严格按用户原文保留，解析仅剥离外层 envelope 与分隔换行。为兼容历史异常堆叠记录，解析器保留第一段的 `kind` / 正文并最多连续剥离 8 段前置 reminder；Desktop → IM 镜像也在防泄漏边界做同样处理，但新生产者不得依赖该兼容行为。
6. 若无 `visibleText` 且无用户附件，前端将其视为纯隐藏 reminder，不渲染用户气泡正文（Goal 自动续跑、objective 更新等依赖此行为）。
7. 若无 `visibleText` 但带有用户附件，保留附件气泡与 badge，防止吞掉真实附件。

以下三个概念彼此正交，调用方不得混用：

- **可见轮次（visible turn）**：由 `resolveVisibleUserTurnText()` / `stripLeadingSystemReminder()` 判断，仅决定 UI 可展示什么；纯隐藏 reminder 返回空，严禁将隐藏载荷原文回退展示。
- **真人提问（human query）**：由 `isHumanUserMessage()` 判断，仅用于 Memory 候选与真人消息计数；用户附件可构成真人输入，但 Memory、Heartbeat、Cron、Space、Session Event、本地命令及对应自动化/渠道/Inbox 来源不会因带有 `visibleText` 而被视为真人输入。
- **有效活跃度（meaningful activity）**：由 Runtime 接收后的 `session-activity-policy` 在入队和终态阶段决定，用于更新 `lastActiveAt`，不读取 `isHumanUserMessage()`。来源元数据（`origin`）为准，仅在 `origin` 未知时按标准 reminder `kind` 回退兼容。

因此 `turnCount` 统计全部持久化 user turn，`humanQueryCount` 仅统计真人输入，而预览、搜索与详情只展示可见内容，三者不得为追求数值一致而强行共用同一判定函数。

## 生产使用点

严格遵循「隐藏载荷 + 可选可见正文 + badge 标签」的生产入口如下：

| 入口 | Builder / 模块 | 结构与要点 |
| --- | --- | --- |
| 定时 Task 执行 | `src/server/utils/cron-reminder.ts::buildCronTaskReminder` | `<CRON_TASK>` + 原任务 Prompt（标签名保留历史兼容）。`scheduleKind` 区分一次性 `at`、固定间隔 `every` 和日历 `cron`，只有 `every` 携带实际提供的 `intervalMinutes`。不推测下一次唤醒。command Trigger 命中时在隐藏段内追加规范化 `<activation-event>` |
| Task 讨论首轮 | `src/shared/systemReminder.ts::buildTaskDiscussionReminder` | `<TASK_DISCUSSION>` + 用户原始目标；隐藏段只带 discussion/workspace/可选 Record 标识，必需 Skill 另走入队字段 |
| Task 本地评论 | `src/shared/systemReminder.ts::buildTaskCommentReminder` | `<TASK_COMMENT>` + 用户评论；包含精确 Task/Comment/Session、`task.md` 路径与显式 CLI 回复指引 |
| Goal 首轮启动 | `src/shared/systemReminder.ts::buildGoalContinuationReminder` | `<GOAL_CONTINUATION>` + 原始 Goal 提问（显示原文与 Goal badge） |
| Goal 自动续跑 | 同上（`/goal/execute-sync` 调用） | 纯隐藏 `<GOAL_CONTINUATION>`，无可见正文 |
| Goal 普通提问上下文 | `src/shared/systemReminder.ts::buildGoalContextReminder` | `<GOAL_CONTEXT>` + 用户提问正文 |
| 浮球消息 | `src/shared/systemReminder.ts::buildFloatingBallContextReminder` | `<FLOATING_BALL_CONTEXT>` + 用户文本 |
| Agent 提及 | `src/shared/agentMentions.ts::composeQueryReminder` | 单 envelope 内的 `<AGENT_MENTIONS>`；正文保留完整代号，不自动触发协作 |
| 渠道逐轮上下文 | `src/shared/channelContext.ts`（经 `session-core/channel-context.ts` 与 `decorateChannelQuery`） | `<CHANNEL_CONTEXT version="1">`；单独出现时显示「渠道消息」badge，与主段共存时保留原主段 badge |
| 主对话兄弟会话背景板 | `src/server/session-core/` 兄弟会话组装器 | `<SIBLING_SESSIONS version="1">`；仅在 Agent 助理主对话按节流条件注入，对界面、标题、预览和搜索完全隐藏 |
| 工作 Agent 配置同步 | `src/server/session-engine/workspace-workers-cursor.ts` | `<WORKSPACE_WORKERS_UPDATE version="1" mode="diff\|replace">`；置于单 envelope 末位，对界面完全隐藏 |
| Space IssueDelivery | `src-tauri/src/space_cloud/delivery.rs::build_space_issue_delivery_message_for_locale` | `<myagents-space-issue>` + 本地化可见提示；云端提供可信指令与导航，客户端组装本地执行指引并转义不可信文本 |
| Task 结果回传 | `src/server/inbox/session-event.ts::renderSessionEventPrompt` | `<myagents-session-event type="task.result">`；仅接受本地宿主事件，复用既有展示协议、不新增 badge；投递记录与重试规则见 [`task_center.md#task-通知策略与投递记录`](task_center.md#task-通知策略与投递记录) |
| 旧 Heartbeat Cron 兼容 | `src/server/utils/cron-event-relay.ts::buildCronEventRelayMessage` | `<HEARTBEAT>` + `[System]收到来自系统投送的信息`；仅兼容旧 Heartbeat 请求，当前 `TaskStore` 通知不再走此路径 |

补充说明：

- **调度轮次的操作范围**。`<CRON_TASK>` 携带本轮适用的时间、次数、截止和最近改约进度。进度只作证据。允许改约或主动退出时给出含 `--turn` 的完整命令。宿主校验当前执行身份，历史提醒和普通输出均不能授权。申请与生效条件见[任务调度与结算](task_center.md#23-scheduled-tick-与-run-now)。
- **command Trigger 激活事件**：命中时仍使用兼容标签 `<CRON_TASK>`，并在隐藏段内追加 `<activation-event>`（仅含事件 ID/类型/时间、原因码与不可信 handoff 数据）。Detector checkpoint、`stderr`、命令路径和框架错误永不进入 Session；外部 handoff 必须做 XML 转义并标注为不可信数据，不得覆盖 `task.md` 或 Session 配置。`always` 不携带激活事件。
- **`TASK_COMMENT` 与 `myagents-space-issue` 隔离**：前者固定回复到本地 `myagents task comment`，后者固定回复到云端 Issue 命令；即便两者进入同一个 Attached Task Session，也禁止互改来源、自动镜像或双写。
- **纯内部维护入口**：普通 Heartbeat（`src/server/index.ts` 的纯 `<HEARTBEAT>`）、内存维护（纯 `<MEMORY_UPDATE>`）以及 `src/server/utils/watchdog-auto-resume.ts`（无 badge 标签）均无可见正文，前端不渲染用户气泡，不得当作用户可见模板复用。

## 前端展示与 Desktop 组合规则

### 前端渲染与过滤

核心模块：

- 解析：`src/shared/systemReminder.ts::parseLeadingSystemReminder`
- 消息气泡：`src/renderer/components/Message.tsx`
- 标题与预览：`src/shared/sessionTitle.ts`、`src/server/utils/session-message-preview.ts`、`src/renderer/components/chat/QueryNavigator.tsx`、`src/renderer/floating-ball/useFloatingSession.ts`

`Message.tsx` 渲染规则：

1. 先解析前置 `<system-reminder>` 的 `kind` 与 `visibleText`；`kind` 命中 `systemTagLabel()` 时在用户气泡展示对应 badge（涵盖渠道上下文、心跳、Agent 提及、定时任务、浮球、Space Issue、Goal 与 Task 评论；`TASK_DISCUSSION` 保留用户正文，`MEMORY_UPDATE` 仅作内部维护）。
2. 存在 `visibleText` 时仅渲染 `visibleText`。
3. `myagents-session-event type="send.request"` 是既有可见例外：气泡与 `myagents session get` 共用 `parseSessionSendRequestDisplay` 提取 `<payload>` 作为正文，`<source_label>` 仅作 badge，内部摘要与控制属性保持隐藏；若存在 `visibleText` 则优先显示 `visibleText`。自动回传的 `result` / `watch` 事件不享有该例外。
4. 既无 `visibleText`、无可见 `send.request` 载荷，又无附件时，整条用户气泡不渲染，严禁将隐藏载荷原文回退到界面。
5. 无 `visibleText` 但有附件时，保留附件气泡与 badge。
6. 未在 `systemTagLabel()` 登记的 `kind` 不会自动显示 badge；新增 badge 必须同步更新映射表与测试。

### Desktop 提问组合与草稿还原

`src/shared/agentMentions.ts::composeQueryReminder` 是桌面提问的组合入口，`SessionEngine` 公共外观层在选定 Runtime 后、进入 adapter 前统一合成结构化上下文（Goal、Task 讨论、浮球、Agent 提及等）到同一个前置 envelope，保留原主段 badge；仅含 Agent 提及时使用 `AGENT_MENTIONS` badge。动态字段一律先转义，Agent 简介不得成为产品指令，用户输入中的 XML 也不得被解析为可信元数据。

`SessionMessage.desktopQuery` 持久化 `visibleText` 与非敏感的结构化上下文，内置与外部队列、编解码和回退均完整保留它：

- **重试**：依据 `desktopQuery` 重新查询目录并重新组合，避免在旧隐藏字符串上重复叠加 envelope；
- **编辑框还原**：时间回退、撤回排队输入或重发本地失败草稿时优先读取 `desktopQuery.visibleText`（存量记录回退解析可见正文并兼容 `send.request`），避免将隐藏上下文带入输入框。

## Channel context

固定模板与校验规则由 `src/shared/channelPrompt.ts` 与 `src/shared/channelContext.ts` 维护（完整 wire 快照见 `channelContext.test.ts`）。固定渠道提示与逐轮事实的职责划分见 [`system_prompt_architecture.md#channel-固定提示与逐轮事实`](system_prompt_architecture.md#channel-固定提示与逐轮事实)。

### 结构、字段过滤与预算

`<CHANNEL_CONTEXT version="1">` 内部固定依次包含：`facts`、可选 `context-data`、可选 `configured-instructions`、固定 `instruction`。

- **字段过滤**：内部 schema 保留完整状态与 `null` 用于校验；输出给模型的 `facts` 仅包含 `connection` / 可选的 `bindings` / `self` / `conversation` / `sender` / `message`，递归省略未知字段、空对象与空数组。`connection` 存在时补充本轮 `source` 和 `time`（本轮开始时刻与时区）；`execution` / `delivery` / `projection` 整组不进入模型。非 IM 内部输入省略 `sender` / `message`；无渠道绑定时 `mode` / `defaultTarget` 为空，绝不虚构收件人。
- **主对话渠道模式**。单一连接用 `connection.deliveryMode` 表示配置。非 IM 唤醒绑定多条连接时，`bindings` 仅列连接 ID、平台和发送模式，超出预算时整组省略。IM 入站不披露其他绑定。发送模式不改变本轮投递责任或授权。
- **转义与 32 KiB 预算**：`facts` 与 `context-data` 以紧凑 JSON 嵌入 XML 文本节点，仅转义 `&`、`<`、`>` 以免膨胀引号；预算按实际转义后的 UTF-8 字节计算（上限 32 KiB），超限时按确定顺序裁剪可选字段；若核心身份字段超限则明确拒绝，不截断成错误身份。
- **时区与不可信数据**：时间仅在生成模型上下文时按本机当前时区转换为带实际 UTC 偏移（含夏令时）的 ISO 时间，不回写内部时间戳或历史记录。`connection.time` 附带时区名，`message`、`reply`、`history`、`parts` 共用该时区。`context-data.reply` 明确表示引用的历史消息，与当前 `facts.sender` 分离；`trust="untrusted"` 表示外部数据不具备指令权限，并非恶意判定。
- **发送指令生成**：根据本轮投递责任生成一句自然语言 `instruction`（具体命令参数按需查 CLI 帮助），所有 Runtime 均使用 `myagents im send-message`，不注册独立发送工具：
  - 未绑定渠道：不渲染；
  - `assistant owner === 'none'`：判定为 `suppressed`（即使配置 `tool_only` 也无需外发）；
  - 其余 `tool_only` 轮次：给出显式调用 CLI 发送的指令；
  - `auto` + `caller_managed`：说明由调用方接管投递；
  - `auto` + `forwarded`：说明回复将自动推送（`not_forwarded` 不等同于 `tool_only`）。
  需要向用户确认时，仍按真实宿主交互能力处理。

### 捕获时机与原生命令

逐轮 `CHANNEL_CONTEXT` 由 `session-core/channel-context.ts` 在实际轮次接收时按 Rust 确认的绑定目标生成，并经 `decorateChannelQuery` 仅合并调用方显式声明的产品 envelope，保持用户原文与附件原位不动。IM 入队前校验精确渠道与私聊键；已接收的请求即便在会话换新后出队也保留原始来源。实时插入输入只有在被 Runtime 真正接收后，才接管当前轮次的通知上下文。

桌面快捷操作和渠道管理命令各自只在所属入口消费。例如飞书私聊的 `/goal` 不触发桌面 Goal 交互。送达 SessionEngine 的输入默认按普通消息组合，只有桌面直接输入和 IM 单条私聊纯文本适用下面的命令规则。群聊、合并入站、引用回复、附件、已有产品 envelope、自动化与 Inbox 继续走原路径。未知命令、工作区 Command 和 Skill 的处理不变。

- 内置 Claude Agent SDK 按当前 Query 的命令清单识别原生命令及别名，命令正名优先于别名，同名条目按 SDK 的 builtin 标记决定。
- 系统 Claude Code 只对 `external-session.ts` 的 `CLAUDE_CODE_CHANNEL_COMMANDS` 中的命令做分块。两种 Claude 运行时都将有效的 `CHANNEL_CONTEXT` 放入独立前置 text block，最后一个 text block 原样保留命令和参数。
- Antigravity 的 [`/compact`](https://antigravity.google/docs/commands/compact/) 必须位于 ACP 输入开头。裸命令单独发送，避免凭空产生后续指令。用户明确提供后续指令时，渠道提醒置于命令词与后续指令之间。其他 ACP 菜单项保持普通输入路径。
- 上述外部命令等待轮次边界，在实际投递时复核渠道绑定并保留投递策略，产品历史与镜像仍按原有规则生成。原生命令不消耗兄弟会话背景板和工作 Agent 更新，后续普通输入按需携带。发送后不因空回复自动重发。

## 主对话兄弟会话背景板

`<SIBLING_SESSIONS version="1">` 仅在当前 Agent 助理主对话注入。Sidecar 读取同工作区可见会话摘要，其中活跃与等待交互状态以 Rust 确认的现存 Sidecar 为准；排序上活跃项优先，其余按 `lastActiveAt` 降序。最多保留 6 条会话，每条包含标题与最近 5 条可见用户提问，均经转义并标记为不可信数据。

节流状态归属当前 Product Session 绑定：首次存在候选时注入；前 6 条的活跃会话集合或状态发生变化时下一次接收即可刷新；其余内容变化至少间隔 3 轮。Builtin 在 SDK 消费输入时推进节流计数，外部 Runtime 在原生发送成功或收到实时消费回执后推进。

该背景板对聊天气泡、标题、预览和搜索完全隐藏，各消费方均按[协议结构](#协议结构)保留用户原文。

主对话 Heartbeat 的投递阈值随 `<HEARTBEAT>` 内的 delivery header 锁定在当前轮次。成功终态的静默确认保留于 transcript，桌面气泡、预览、搜索和未读均按同一静默规则跳过展示。

## 工作 Agent 配置同步

Runtime 在进程实例启动时，将实际注入提示词的工作区工作 Agent 清单记为基线。后续普通输入若检测到清单变化，在同一前置 envelope 末尾追加 `<WORKSPACE_WORKERS_UPDATE version="1" mode="diff|replace">`。

- 恢复、Fork、Rewind 或前一次输入接收状态不明后的校正使用 `mode="replace"`；
- 成功读到空清单时同步清除历史别名，读取失败则保留当前基线；
- 上述原生命令保持各自的输入形态，变更延后到下一条普通消息携带。

## Channel Session 交接

由 Channel 模块生成的 `send.request.channelHandoff` 包含来源/目标环境、上下文及可选的目标侧附件引用，双方 Product Session ID 放在事件属性中。`sourceNotification="none"` 与 `replyBack=false` 保证目标私聊的结果不会自动回传到来源群聊；普通 `session send` 不允许声明此扩展。

交给模型的结构只包含唯一 `instruction`（首句写明来源为其他渠道会话关联的 Session 或其他 Session，随后要求结合 `context` 转达 `payload` 并提示尚未外发，再由实际执行轮次根据锁定模式追加 `auto` / `tool_only` 发送说明），其后紧跟仅含事实的 `CHANNEL_CONTEXT` 以及 `channel-handoff` 中的 `source` / `payload` / `context`。

交接消息不包含 `event-summary`，`eventId`、`createdAt`、`sourceNotification` 等控制字段保留在内部。名称、正文和背景中的协议标签均须转义；`source_label` 与 `payload` 沿用既有气泡与 badge 展示规则，身份与背景保持隐藏。图片继续作为独立多模态输入，文件沿工作区 `@` 引用处理，不得将附件字节写入 reminder。

## 历史对话引用

Chat 的结构化 `desktopQuery.sessionQuotes` 是引用事实来源。`prepareDesktopQuery` 按目标执行身份检查历史可读范围及来源，排队后再核实。`composeQueryReminder` 在同一个提醒内生成一个 `QUOTE_SESSION` 子段，包含一份两行指引和按顺序转义的 `reference` 数据。会话只给 Session ID，消息增加消息 ID，整轮还给轮次与首尾 ID，只有选区附用户选中的文字。指引通过 `session search --session` 定位或 `session get --around` 回读。用户正文保持字面尾部，标题、摘要和图片不拼入指引。来源不可读时不能靠引用绕过 CLI 权限。

草稿、队列、已发送气泡和重试读取结构化字段。纯引用可无正文。不能从用户手写的同名 XML 反推卡片或授权。

## 生成侧与接入检查清单

### 生成侧要求

新增场景优先编写共享 builder，避免在业务路由中手拼大段 XML：

1. 明确 `kind` 标签及是否需要前端 badge。
2. 明确可见边界：用户应看的内容放在 `</system-reminder>` 之后，其余留在 envelope 内。
3. 对 prompt、工具、云端或用户可控文本做转义或标签中和，至少防止提前闭合 `</system-reminder>`、闭合当前 `kind` 标签或伪造 `<instruction>` / `<task-result>` 等内部标签。
4. XML 属性必须使用专用属性转义，不得直接拼接原始字符串。
5. 禁止用 Markdown 代码块包裹 `<system-reminder>`，否则前端前置解析无法识别。

安全原则：`system-reminder` 只解决界面展示，不是权限边界。载荷内容对模型完全可见，外部数据必须显式标注为不可信上下文。

### 前端接入清单

新增 `kind` 或调整展示规则时，同步检查：

1. `src/shared/systemReminder.ts`（标签常量与 builder）
2. `src/renderer/components/Message.tsx::systemTagLabel()`（badge 映射）与原始回退标签清理列表
3. `src/renderer/i18n` 的 `message.systemTags.*` 文案
4. `src/shared/sessionTitle.ts`（过滤纯系统注入，避免污染会话标题）
5. `src/server/utils/session-message-preview.ts`（过滤或裁剪隐藏载荷）
6. `src/renderer/components/chat/QueryNavigator.tsx`（从混合消息中提取用户提问）
7. 浮球等二级界面是否使用 `stripLeadingSystemReminder()`

### 测试清单

新增或修改 builder 时至少覆盖：

- 输出符合标准协议结构，`parseLeadingSystemReminder()` 能准确提取 `kind` 与 `visibleText`；
- `Message` 渲染只展示 badge 与可见正文，不泄露隐藏载荷；
- 搜索索引不录入隐藏载荷，有可见正文时仅索引正文；
- 外部输入中的 `</system-reminder>` 或同级标签无法破坏 envelope；
- 若影响标题、预览或跳转，补充对应 helper 单元测试。

参考回归套件：`src/server/session-engine/task-notification.unit.test.ts`、`src/server/inbox/session-event.unit.test.ts`、`src/server/utils/cron-event-relay.unit.test.ts`、`src/renderer/components/Message.proseContext.test.tsx`、`src/shared/channelContext.test.ts`。
