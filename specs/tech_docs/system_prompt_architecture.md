# MyAgents 系统提示词架构

## 文档职责

本文说明 MyAgents 对话 Session 的系统上下文由哪些部分组成、各自归属与生效时机，以及内置与外部 Runtime 如何接收同一套产品指令。

本文涵盖：

- MyAgents 产品级 system prompt append 的分层、场景选择和预设片段矩阵；
- 工作区指令文件与产品级 Prompt 的边界；
- 各 Runtime 的投送方式和 Session 生命周期约定；
- CLI 能力提示、用户注册工具与真实工具/Skill 接口的边界。

以下协议的正文由各自专篇维护，本文不重复复制：

- 每轮隐藏消息的 envelope、badge、可见正文（visible tail）与逐轮 `CHANNEL_CONTEXT` 细节，见 [`system_reminder_protocol.md`](./system_reminder_protocol.md)；
- Space IssueDelivery 内部的 Registered Agent 提示词规范，见 [`space_issue_delivery_protocol.md`](./space_issue_delivery_protocol.md)；
- 各 Runtime 原生协议与启动参数，见 [`multi_agent_runtime.md`](./multi_agent_runtime.md)；
- `myagents` CLI 命令规范、工具注册表与实验开关，见 [`cli_architecture.md`](./cli_architecture.md)。

模板原文、注入条件和 Runtime 参数以当前代码、类型与测试为准；本文聚焦职责划分、边界与数据流。

## 总体模型

模型最终收到的「系统上下文」由四类来源共同构成：

```text
Runtime 原生 base / preset
        +
MyAgents 产品级 Prompt append
        +
Workspace 指令（CLAUDE.md / rules / AGENTS.md）
        +
每轮动态 system-reminder（user message envelope，非 system role）
```

四类来源的维护方和生命周期彼此独立：

| 来源 | 维护模块 | 生命周期 | 典型内容 |
| --- | --- | --- | --- |
| Runtime 原生 Prompt | 各 Runtime 及其 adapter | Runtime 进程或 thread 创建时 | 工具协议、安全规则、Runtime 自身约定 |
| MyAgents 产品级 append | `src/server/system-prompt.ts`、`system-prompt-cli-tools.ts` | Session Query / external thread 创建或重建时 | MyAgents 身份、入口场景、产品能力发现提示 |
| Workspace 指令 | 工作区文件；兼容读取层为 `src/server/runtimes/workspace-instructions.ts` | Runtime 启动时读取，或由 Runtime 原生发现 | `CLAUDE.md`、`.claude/rules/*.md`、`AGENTS.md` |
| 动态 Reminder | 对应业务模块 + `src/shared/systemReminder.ts` | 每个需要补充上下文的 Turn | Goal、Task、浮球、渠道上下文、Space、Heartbeat 等动态事实 |

不应把四者混为一谈：`system-reminder` 在传输上属于 user message，工作区指令常由 Runtime 原生加载，Codex 的产品级 append 则通过 `developerInstructions` 传入。产品层追求语义一致，而非强迫所有 Runtime 复用同一个底层字段。

## 产品级 Prompt 组装

### 中央入口

`src/server/system-prompt.ts` 是产品级 Prompt 的唯一组装入口。内部先由 `buildProductSessionPrompt()` 生成通用的场景与能力正文，再通过两个公开函数输出：

- `buildSystemPromptAppend()`：为内置 Claude Agent SDK（代码标识 `builtin`）和外部 CLI 生成整段文本 append；
- `buildDshSystemContext()`：为 Integrated DSH 返回带 ID、顺序和作用域的 `DshSystemContextSnapshot`，避免把易变的产品文案硬编码进 Runtime。

调用方通过 `SystemPromptOptions` 传入：

- `InteractionScenario`：当前 Session 的交互入口与场景；
- `runtime`：用于生成准确的当前 Runtime 身份说明；
- `channelBound` / `isPrimarySession`：由 Rust 精确绑定结果提供的渠道绑定标记与主对话标记；
- `workspaceDirectories` / `workspaceWorkersPrompt`：主目录与关联目录快照、工作区工作 Agent（Worker Agent）清单；
- `cliToolsEnabled`：是否追加稳定的 MyAgents CLI 能力提示（当前内置与外部 Runtime 均传 `true`）；
- `userCliToolsEnabled`：是否注入用户注册的 CLI 工具（受实验开关控制）；
- `enabledOfficialToolIds`：当前 Session 实际启用的官方 CLI 工具集合。

所有模板直接内联在 TypeScript 源码中，不从运行时文件系统读取，确保单文件打包产物与源码保持一致。

受管浏览器的登录态保存不属于 Prompt 约定。应用级 Browser Host 会在工具调用成功与 Context 释放边界自动保存 Cookie，无需也不应在 Prompt 中要求模型调用存储工具。该 headed Context 不使用 Playwright `storageState()`，以免创建用户可见的临时页面；`localStorage` 与 `IndexedDB` 不跨 Product Session 恢复。标准 `playwright` 保持上游 MCP 的参数与 `storageState` 行为，不用隐藏 Prompt 改写。

### 场景模型

`InteractionScenario` 分为五类：

| 场景 | 关键属性 | 说明 |
| --- | --- | --- |
| `desktop` | `surface: chat \| floating-ball` | 桌面主聊天窗或浮球小窗 |
| `im` | `platform`、`private/group`、`botName`、`hostInteraction` | 内置 IM 入口 |
| `agent-channel` | 任意 `platform`、`private/group`、Agent/Bot 信息、`hostInteraction` | OpenClaw 等扩展渠道入口 |
| `cron` | `taskId`、`intervalMinutes`、`aiCanExit` | Task/Cron 后台执行（枚举名保留兼容） |
| `registeredAgent` | `spaceId`、`registeredAgentId` | Space IssueDelivery 入口 |

`hostInteraction` 主要用于决定工具可用性与交互策略，不会自动转为通用 Prompt 片段；仅当模型确实需要知晓某项 Runtime 或渠道限制时，才显式追加对应提示。

### 组装层次

产品级 append 按职责分为四层：

| 层次 | 职责 | 组合方式 |
| --- | --- | --- |
| L1 基础身份 | MyAgents 身份、当前 Runtime、`~/.myagents` 目录、时间校验要求 | 始终包含 |
| L2 交互渠道 | 静态渠道概念与固定发送规则；逐轮事实由 `CHANNEL_CONTEXT` 提供 | 仅在精确渠道绑定存在时加载，不按桌面 Tab 猜测 |
| L3 场景与产品交互 | Task、Heartbeat、主对话、Registered Agent、浮球、Widget、Session 协作、工作 Agent | 按场景与条件叠加 |
| L4 CLI 能力发现 | Task、Goal、Record、Vision、Speech、用户注册工具 | 按场景与功能开关叠加 |

### 当前预设片段矩阵

下表列出各 XML 风格片段的职责与注入条件（不复制正文原文）：

| 片段标签 | 主要内容 | 注入条件 |
| --- | --- | --- |
| `<myagents-identity>` | 产品身份、当前 Runtime 名称、`~/.myagents`、日期时间查询提醒 | 全部场景 |
| `<myagents-channel>` | 渠道身份概念、`auto` / `tool_only` 发送模式、当前直发与跨会话交接、CLI 帮助入口 | Rust 确认当前 Session 存在渠道绑定（无论从桌面还是后台打开） |
| `<myagents-cron-task-instructions>` | Task ID、触发间隔、可选自结束说明 | `cron` |
| `<myagents-registered-agent-instructions>` | Registered Agent 身份、Issue 行动边界与读取最新状态要求 | `registeredAgent` |
| `<myagents-primary-session>` | 工作区主对话职责、委派耗时任务与心跳静默约定 | Rust 确认当前 Session 为 Agent 助理主对话 |
| `<myagents-heartbeat-instructions>` | 周期 Heartbeat 消息的处理指引 | `im`、`agent-channel` 或 Agent 助理主对话 |
| `<myagents-floating-ball-instructions>` | 小窗回复简洁要求、桌面相邻上下文说明 | `desktop.surface === 'floating-ball'` |
| `<myagents-generative-ui>` | Widget 触发时机与按需读取设计规范命令 | 未绑定渠道的 `desktop`（含浮球） |
| `<myagents-session-events>` | Agent/Session 身份模型、用 `search` 定位历史并用 `get --around` 核实原文、`start` / `send` / `watch` 协作方式 | 全部场景 |
| `<myagents-workspace-workers>` | 工作区工作 Agent 预设列表、数据边界说明与派发命令 | 有本地 Project 归属的项目工作区或 Agent 助理会话（排除团队 Agent、Registered Agent、系统维护和工作 Agent 派生会话） |
| `<myagents-cli-task-automation>` | 延时、定时或条件触发工作统一使用 Task Skill 与 CLI，禁用系统 cron | 全部场景 |
| `<myagents-cli-goal>` | Goal 模式仅在用户明确要求时创建 | `desktop` 以及私聊 `im` / `agent-channel` |
| `<myagents-cli-task-exit>` | 目标完成后通过 CLI 提前结束 Task | `cron && aiCanExit` |
| `<myagents-cli-record>` | 仅在用户明确要求「记一下」时保存文字 Record | `desktop` 以及私聊 `im` / `agent-channel` |
| `<myagents-cli-vision>` | 当前模型不支持读图时调用图片理解 CLI | Session 启用 `image-understanding` 官方工具 |
| `<myagents-cli-speech>` | 本地音视频附件转写及 `myagents-speech-recognition` Skill 路由 | Session 启用 `speech-recognition` 官方工具 |
| `<myagents-user-tools>` | 用户注册 CLI 工具名称、摘要与发现命令 | 实验开关开启且注册表存在已启用工具 |

`cron` 与 `registeredAgent` 保持各自场景边界：即便存在渠道绑定，也不会注入 Widget、Record 或 Goal 的桌面能力提示。

### 渐进披露与工具边界

System Prompt 的职责是让模型在合适时机意识到可用能力，而非承载每项能力的完整手册：

1. 稳定产品能力仅注入触发条件、高代价边界和发现命令。
2. 完整参数与文档由模型按需运行 `myagents <topic> readme` 或 `--help` 获取。
3. 用户注册工具只注入已启用工具的名称与简介；实际执行由 `~/.myagents/bin` 轻量启动器和工具目录负责。
4. 用户工具最多展开 `CLI_TOOL_PROMPT_MAX_TOOLS` 项，超出部分降级为 `myagents tool list` 指引；每条简介也设长度上限，防止挤占上下文。
5. 注册表读取基于 `mtime + size` 缓存。开关或注册表变更只影响下一次 Session 创建或 pre-warm，不回改运行中 Session 的 Prompt。

Prompt 中提及某项能力并不代表对应工具已注册或已授权：

- SDK 内置工具、MCP 工具与 Codex dynamic tools 的 schema 由各自 Runtime 和 Session 配置提供。
- 工具是否可见、能否执行，由工具注册表、权限策略、hook 与 adapter 共同校验，不能仅靠 Prompt 文案充当权限控制。
- Skill 正文由 Runtime 的 Skill 机制按需加载；Prompt 可引导调用必需的 system Skill，但不得复制整份 `SKILL.md`。
- `.claude/agents/*.md` 的正文是委派子 Agent 时的角色 Prompt，不属于本节的全局产品 append。

<a id="channel-固定提示与逐轮事实"></a>
## Channel 固定提示与逐轮事实

固定渠道提示与逐轮动态上下文严格分层：

- **固定段（`src/shared/channelPrompt.ts`）**：保存静态的 S1 渠道身份原则、S2 统一 CLI 发送能力（`myagents im send-message`，已取代原 `myagents-cli-im-media`）、渠道澄清方式，以及 S3 托管 Codex（Managed Codex）在无原生卡片时的提问规则。固定段中严禁写入本轮模式、发言者、会话 ID 或当前时间。
- **加载判定**：固定 Channel 段仅由 Rust `/api/im/channel-context` 返回的精确会话绑定（`channelBound`）决定，不以 Agent 能力列表或桌面 Tab 形态推断；内置与外部/DSH 共用同一判断入口。已绑定渠道的会话不注入 Widget 指南；从桌面打开或输入不会改变既有发送模式。
- **主对话与指纹刷新**：`isPrimarySession` 来自同一份 Rust 渠道范围结果（即便没有私聊绑定也可为 `true`）。`channelBound` 与 `isPrimarySession` 共同计入 `channelPromptFingerprint()`，发生变化时 Runtime 在安全的轮次边界刷新，同一原生 Session 历史继续沿用。
- **身份与诊断**：产品身份按需通过 `myagents agent current --json` 查询，构建诊断通过 `myagents version --json` 查询，不逐轮注入内部 Runtime ID 或构建指纹。
- **逐轮事实与交接**：每轮实际的连接信息、发送模式（`auto` / `tool_only`）、时间时区、引用消息、32 KiB 预算裁剪与跨会话交接指令，统一通过 `session-core/channel-context.ts` 与共享渲染器写入每轮 `CHANNEL_CONTEXT` reminder；详见 [`system_reminder_protocol.md#channel-context`](./system_reminder_protocol.md#channel-context)、[`#主对话兄弟会话背景板`](./system_reminder_protocol.md#主对话兄弟会话背景板) 与 [`#channel-session-交接`](./system_reminder_protocol.md#channel-session-交接)。

## 工作区指令文件与工作 Agent

<a id="workspace-指令文件"></a>
### 工作区指令文件

设置界面的「系统提示词」面板管理工作区下的 `CLAUDE.md` 和 `.claude/rules/*.md`。它们属于具体工作区的项目指令，不属于 `buildSystemPromptAppend()` 的产品模板。各 Runtime 采用最贴合自身机制的加载方式：

| Runtime | 产品级 Prompt 投送 | 工作区指令加载 |
| --- | --- | --- |
| Builtin Claude Agent SDK | Claude Code preset + `systemPrompt.append` | `settingSources: ['project']` 原生读取项目配置；全局启用 Skill 同步至项目目录 |
| Claude Code CLI | 临时文件 + `--append-system-prompt-file` | Claude Code 原生发现 `CLAUDE.md` 与 rules |
| Antigravity CLI | ACP 建连或恢复时传入 `_meta.antigravity.systemPrompt.append` | Host 补充根目录 `CLAUDE.md`（若 `AGENTS.md` / `GEMINI.md` 已原生加载则去重跳过）、`.claude/CLAUDE.md`、`.claude/rules/`，以及去重后的 `<myagents-skills>` 渐进披露索引 |
| Codex | `thread/start` / `thread/resume` 的 `developerInstructions` | Codex 原生发现 `AGENTS.md` 并将 `CLAUDE.md` 设为回退；MyAgents 额外格式化并追加 `.claude/rules/*.md` |
| Integrated DSH | `DshSystemContextSnapshot`（`sections` / `contexts`） | DSH 每层目录互斥加载首个非空 `CLAUDE.md` → `AGENTS.override.md` → `AGENTS.md`；Host 仅补充 `.claude/CLAUDE.md` 与 rules companion |

外部 Runtime 的兼容读取器拒绝符号链接，并对递归深度、文件数量、单文件大小和总大小设置上限，防止将工作区外文件或无界内容带入上下文。

工作区 Skill 走独立的渐进披露管线，不混入工作区指令正文。Host 默认按 `.claude/skills` 优先于 `.agents/skills` 的顺序合并有效候选（同名有效目录以前者为准，resolver/adapter API 可传入有序子集）。初始 Prompt 仅提供有效的 `name` 和 `description`；Integrated DSH 在调用 Skill 时经 `resourceBase` 暴露包目录，Codex 与 Claude 继续使用原生解析器；`references/`、`scripts/`、`assets/` 只在模型需要时由常规工具按需读取。

### 工作区工作 Agent

对于有本地 Project 归属的项目工作区或 Agent 助理会话，Runtime 在进程实例启动时读取工作区工作 Agent 清单，并将有界的配置数据交给提示词组装器生成 `<myagents-workspace-workers>`。团队 Agent、Registered Agent、系统维护会话及工作 Agent 派生会话省略该清单（通用 `<myagents-session-events>` 仍照常提供）。后续轮次的增量或全量变更按 [`system_reminder_protocol.md#工作-agent-配置同步`](./system_reminder_protocol.md#工作-agent-配置同步) 同步。

## Runtime 投送与生命周期

通用提示词组装同时写入当前 Session 的主目录、关联目录与不可用目录快照：主目录作为相对路径和项目指令基准，不可用路径显式标明。DSH 复用同一段产品提示词；各 Runtime 按已校验的目录与当前权限执行。

### Builtin Claude Agent SDK

`src/server/agent-session.ts` 在创建 Query 时传入：

```text
systemPrompt = { type: 'preset', preset: 'claude_code', append: MyAgentsPrompt, snapshot: false }
```

Claude Code preset 继续负责底层工具约定，MyAgents 仅追加产品身份、场景与能力提示。`currentScenario` 必须在 Query 创建前就绪；常驻 Query 建立后，普通变量改动不会原地改写已生效的 system prompt。

SDK 默认会快照并跨 resume 复用 system prompt。Builtin 显式设置 `snapshot: false`，确保同一原生 Session 的 Query 重建能立即生效最新产品配置，而不必等到下一次压缩。此配置属于产品生效边界，不得为追求缓存命中率擅自移除。

### 外部 Runtime

`src/server/runtimes/external-session.ts` 统一调用 `buildSystemPromptAppend()`，叠加必要的工作区指令与特定 Runtime 限制后交给 adapter：

- **Claude Code**：写入受控生命周期的临时文件，通过 `--append-system-prompt-file` 传入，保留默认 preset 与 OAuth/Keychain 行为；
- **Codex**：通过 `developerInstructions` 传入，新建与恢复 thread 共用该字段；托管 Codex 在禁用结构化问答工具的 IM / Agent Channel 场景中，由中央组装器之后追加 `myagents-managed-codex-interaction-limits`（提醒模型按当前发送方式以普通文本澄清）；
- **Antigravity**：建立或恢复会话前校验 ACP 是否支持指令追加；需要投送但 CLI 不支持时直接报错。

### Integrated DSH

DSH 不使用单体字符串 append。`external-session.ts` 在 Session 创建、恢复与配置应用边界调用 `buildDshSystemContext()`，生成 `DshSystemContextSnapshot`，按以下固定顺序投送：

1. `myagents:identity`（`scope: global`，`order: -80`）：MyAgents 产品身份；
2. `myagents:capability-routing`（`scope: global`，`order: -70`）：渐进披露原则（说明 Prompt 不构成工具权限）；
3. `myagents:session`（`scope: root`，`order: 10`）：当前场景与产品会话正文（由 `buildProductSessionPrompt()` 生成，含固定渠道段）；
4. `runtime:workspace`（`order: 90`，由 Runtime 按 `initialize` 确认的执行环境注册）：受管工作区规范路径的动态 context，自动传给新建子 Agent，但不扩大文件或进程权限；
5. `workspace-supplement`（`scope: global`，`order: 100`，可选）：`.claude/CLAUDE.md` 与按码点排序的 `.claude/rules/**/*.md`（受符号链接、深度、数量与体积上限约束）。

Runtime 自身维护稳定的操作规范与压缩连续性，Host 维护随产品演进的身份、场景与补充指令。正文按字面 Markdown 传递，不做 `{{...}}` 变量展开。快照的内容指纹参与 DSH 配置身份判定：内容一致时不触发无意义重建，已接收的轮次保持初始冻结值。

### Pre-warm 与场景变化

Pre-warm 创建的是后续直接复用的真实 Session/Query，Prompt 在 pre-warm 时即已锁定。新增场景或能力时需核对：

- pre-warm 阶段是否已掌握正确的 `InteractionScenario` 与能力快照；
- 开关变更后是否走既有的延迟重建 / 重启路径，而非期待原地修改；
- 会随每轮变化的上下文是否放入 `system-reminder`，避免膨胀常驻 Prompt。

浮球是典型的双层组合：Session 初始化时追加小窗交互约束，每条消息再携带 `FLOATING_BALL_CONTEXT` reminder，既承载当前应用/窗口/选中文本等即时事实，也覆盖预热 Session 无法重建 Prompt 的场景。

## 与 System Reminder 的边界

`<system-reminder>` 是前置在 user message 中的隐藏 envelope，模型可见其载荷，UI 只展示可见正文或 badge。完整规范见 [`system_reminder_protocol.md`](./system_reminder_protocol.md)。两者的选型边界如下：

| 需求 | 选用机制 |
| --- | --- |
| 贯穿整个 Session 的产品身份、场景约束或能力发现 | 产品级 system prompt append |
| 用户为单个工作区维护的长期项目规则 | `CLAUDE.md` / `.claude/rules/` / Runtime 原生指令 |
| 每轮变化、唤醒会话或仅需模型看到的动态上下文 | `system-reminder` |
| 图片、文件、大体积工具输出 | `ToolAttachment[]`（禁止塞入 Prompt 字符串） |

安全上，`system-reminder` 仅作展示隔离，不构成信任边界。来自用户、群聊、云端、插件或工具的数据仍需结构化标记、转义并声明为不可信上下文。

Task 智能讨论遵循「薄 reminder + 应用内置 Skill」的分工：`TASK_DISCUSSION` 仅传递 discussion/workspace/可选 Record 标识与用户原文，`InitialMessage.requiredSystemSkill` 要求加载经精确校验的 `myagents-task-alignment` Skill。澄清步骤与 `task.md` 模板留在 Skill 中，Task 参数则由 `myagents-task-automation` 与 CLI 帮助按需披露，不在应用层重复拷贝问卷或模板。

## 其它独立 Prompt

以下专用 Prompt 有意独立于对话 Session 组装器，不应并入 `buildSystemPromptAppend()`：

- 标题生成器的一次性分类 Prompt；
- Provider 连通性校验的最小测试 Prompt；
- `image-understanding` 官方工具内部的读图 Prompt；
- `.claude/agents/*.md` 的子 Agent 角色定义；
- Plugin / Command 展开后仅作用于单轮的 Runtime 输入。

## 修改指南

### 新增或调整常驻 Prompt 片段

1. 确认信息在整个 Session 周期稳定；若按轮变化，改用 `system-reminder`。
2. 在 `system-prompt.ts` 或 `system-prompt-cli-tools.ts` 中新增自包含片段，不在 route handler 内另拼一套。
3. 明确场景矩阵（desktop / floating-ball / private / group / cron / registeredAgent）及各 Runtime 差异。
4. 仅保留触发条件和高代价边界，具体参数下沉到 `readme`、`--help`、Skill 或工具 schema。
5. 检查 pre-warm、resume、重建和运行期不可变约定。
6. 同步更新本文片段矩阵与 `system-prompt*.unit.test.ts` 的正反断言；若涉及 DSH，同时校验 `DshSystemContextSnapshot` 的 contribution ID、order、scope 与字面正文。

### 新增动态 Reminder 或 Runtime

- **新增 Reminder**：遵守 [`system_reminder_protocol.md`](./system_reminder_protocol.md) 的 builder、转义、UI 过滤与测试清单。
- **新增 Runtime**：在 adapter 中明确原生 base prompt 保留方式、产品 append 投送字段、工作区指令兼容策略、生命周期刷新时机，以及需显式声明的真实能力限制。

## 文件索引

| 文件 | 职责 |
| --- | --- |
| `src/server/system-prompt.ts` | 场景类型、基础/场景模板、`buildSystemPromptAppend()` 与 `buildDshSystemContext()` |
| `src/server/system-prompt-cli-tools.ts` | 稳定 CLI 能力、Widget、Session 协作等 Prompt 片段 |
| `src/shared/channelPrompt.ts` | 固定渠道身份原则、统一发送与澄清提示模板 |
| `src/server/session-engine/workspace-workers-cursor.ts` | 工作区工作 Agent 初始清单生成与续轮增量同步 |
| `src/server/utils/cli-tools-registry.ts` | 用户 CLI 工具注册表的 Prompt 生成与缓存 |
| `src/server/agent-session.ts` | Builtin SDK `systemPrompt.append` 投送与常驻 Query 生命周期 |
| `src/server/runtimes/external-session.ts` | 外部与集成 Runtime 的统一组装、工作区指令合并及专属补充 |
| `src/server/runtimes/workspace-instructions.ts` | Codex / Antigravity 指令兼容去重、DSH companion 收集与安全上限 |
| `src/server/runtimes/antigravity.ts` | Antigravity ACP `_meta.antigravity.systemPrompt.append` 能力校验与投送 |
| `src/server/runtimes/antigravity-skills.ts` | Antigravity 启用 Skill 渐进披露索引生成与原生发现去重 |
| `src/server/runtimes/claude-code.ts` | Claude Code `--append-system-prompt-file` 临时文件投送 |
| `src/server/runtimes/codex.ts` | Codex `developerInstructions` 投送 |
| `src/shared/systemReminder.ts` | 通用 reminder 解析、转义与共享 builder |
| `src/renderer/components/SystemPromptsPanel.tsx` | 工作区 `CLAUDE.md` / rules 用户编辑界面 |
| `src/server/system-prompt.unit.test.ts` | 场景级产品 Prompt 与 DSH snapshot 回归测试 |
| `src/server/system-prompt-cli-tools.unit.test.ts` | CLI 能力条件矩阵回归测试 |
| `src/server/utils/cli-tools-registry.unit.test.ts` | 用户工具注册表生成与预算上限测试 |
