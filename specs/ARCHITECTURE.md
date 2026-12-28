# MyAgents 架构总览

先确定要改的对象和它的状态由谁维护，再沿对应链路查代码。只找实现位置时直接查[模块地图](#模块地图)，术语有歧义时查[核心术语约定](#核心术语约定)。

- **定位边界**　[全景架构](#全景架构) · [配置与运行态](#1-状态按阶段和职责划分) · [持有与回收](#2-sessionsidecar-与持有标记) · [运行身份](#3-product-session-与-runtime-身份) · [持久化](#6-持久化数据源)
- **处理会话**　[设置与快照](#agent-设置与会话配置) · [对话与恢复](#对话与断线恢复) · [历史查询与委派](#产品-cli历史查询与工作委派) · [技能与插件](#技能与插件如何进入会话)
- **追踪业务结果**　[自动化与聊天](#taskgoal-与-im-渠道) · [记录与文件](#工作区附件与本地计算) · [Space 投递](#cloud-space-与-issue-投递) · [AgentNet](#agentnet-与跨仓库协议)

## 项目定位

MyAgents 是基于 Tauri v2 的桌面 AI Agent 客户端。React 前端提供多 Tab 工作区。Rust / Tauri 负责应用生命周期、本地持久化与系统能力。Node.js Sidecar 通过 `SessionEngine` 接入 Claude Agent SDK、Integrated DSH 以及外部 CLI Runtime。

处理跨入口请求时，分别追踪业务对象、产品会话、实际轮次和接收方。一次任务执行结束时，通知仍可能等待投递。

### 核心术语约定

- **Project 与 Agent** 通过 `Project.agentId` 关联。Project 管理工作区目录和用途，Agent 管理默认配置与渠道。路径可变，按[工作区身份](../src/shared/agentWorkspaceIdentity.ts)核对归属。
- **Agent 模式** 由[共享策略](../src/shared/proactiveAgentPolicy.ts)判定。Project 的 `purpose` 为 `team-ai` 时优先使用 Team AI。其他工作区按 Agent 的 `enabled` 区分项目工作区（`standard`）和 Agent 助理（`personal-proactive`）。Team AI 与 Agent 助理按需创建桌面**主对话**，只有后者可绑定私聊。模式切换保留原会话历史，按新角色重新建立主对话。
- **工作 Agent** 是工作区内的专家预设，派发后在独立会话执行。**内置小助理**使用自己的内部工作区，其当前会话和默认配置属于小助理自己。
- **Record** 保存文字和录音。**Task** 跟踪可独立调度的工作。**会话 Goal** 复用当前会话续跑。**Space Goal** 在云端组织 Issue。
- **AgentNet** 让设备上的 Agent 即时协作。**Space** 管理成员、Issue 与注册身份。开放 Agent 与在 Space 注册 Agent 各自授权。
- **Runtime** 执行会话，**Provider** 提供模型访问和认证方式。产品调用系统 CLI 执行会话与外部程序调用 `myagents` 操作产品，入口和授权方向不同。

界面术语与交互约定见[设计系统](./DESIGN.md)，统一使用「技能与工具」和「转写」。

## 技术与进程边界

| 层级 | 当前职责 |
|------|----------|
| React 19 + TypeScript + Vite + TailwindCSS | WebView UI、Tab 内展示状态与用户交互 |
| Tauri v2 / Rust | 应用生命周期、Sidecar 与 Worker 进程管理、持久化 Store、文件与系统 IO、HTTP/SSE 代理 |
| 内置 Node.js | Global / Session Sidecar、Plugin Bridge、CLI 与应用随附的 Node 工具 |
| Runtime 与计算进程 | 通过 `SessionEngine` 接入的 AI 执行环境，以及由 Rust 独立调度的浏览器、文档与音频 Worker |

安装版随附 Node，版本由 [运行时清单](../scripts/node-runtime.json)锁定。各入口的定位、PATH 与回退策略见[内置 Node](./tech_docs/bundled_node.md)。

## 全景架构

```text
React WebView  ⇄  Rust / Tauri     （invoke 与事件）
                   ├─ 应用与系统资源    配置协调、任务、录音、文件、搜索、浏览器与终端
                   ├─ 跨设备与云端      AgentNet、Cloud Space、IM
                   ├─ HTTP / SSE 代理
                   │   ├─ Global Sidecar    全局目录、跨会话管理
                   │   └─ Session Sidecar   单个会话的执行与实时事件
                   │       ├─ SessionEngine → 对应适配层 → Runtime
                   │       └─ 托管浏览器 MCP → 按分配授权的本机 HTTP → Browser Worker
                   ├─ 托管浏览器池 → Browser Worker → 每组一套 Chromium，每会话独立 Context
                   ├─ 本机 HTTP ⇄ Plugin Bridge（OpenClaw）
                   └─ 私有 IPC  ⇄ Document Worker / Media Worker

myagents CLI → Sidecar Admin API → 按操作调用本机服务
Sidecar → Rust Management API → 宿主能力或目标会话
```

Global Sidecar 可发布未打开的会话。当前会话绑定由按需启动的 Session Sidecar 建立。跨进程改动先沿[主数据流](#主数据流)确认请求和结果经过哪些进程，再核对[状态归属](#核心抽象)与[通信边界](#5-控制面与大载荷数据面)。

## 核心抽象

### 1. 状态按阶段和职责划分

同一概念在不同阶段由不同模块维护。排查状态不一致时，先定位要回答的问题。

| 状态类型 | 回答的问题 | 典型管理方 |
|----------|------------|------------|
| 期望配置 | 用户希望后续如何运行 | `config.json` 中的用户与 Agent 配置、`TaskStore`、`SessionGoalManager` |
| 会话快照 | 恢复时沿用哪套身份、目录和执行配置 | Product Session 元数据，创建时确定身份，后续可显式修改受支持的选项 |
| 生效运行态 | 当前进程实际采用什么配置 | `SessionEngine` 适配层 / Runtime 进程 |
| 界面展示态 | 当前窗口展示什么、正在编辑什么 | `App`、`TabProvider` 或页面 store |

运行结果不能自行改写上游配置。用户明确更改设置时才按业务策略更新对应层。跨进程共用的判断优先放入 `src/shared/`，无法共用时补跨实现一致性测试。

### 2. Session、Sidecar 与持有标记

一个持久化 Session 可以没有进程，同一时间最多对应一个活动 Session Sidecar。Tab、Companion、Task、Goal、BackgroundCompletion 和 Agent 通过 [SidecarOwner](../src-tauri/src/sidecar/types.rs) 持有它。关闭 Tab 只释放自己的持有标记，其他持有者仍可继续工作。

- **复用和换代**。Rust [SidecarManager](../src-tauri/src/sidecar/manager.rs) 管理持有者、进程代次与 Global 常驻意图。普通 Chat 首次接管时按锁内 `ensure` 返回的 `isNew` 决定[配置同步方向](./tech_docs/session_architecture.md#71-sidecarconfigdisposition)。新建时推入会话配置，加入已有进程时采纳其配置。替换进程时保留逻辑持有者，旧代次的事件或清理不能影响新实例。
- **正常回收**。最后一个持有者释放后，停止接收新请求，等待在途请求结束，核对代次后移除对应实例，在管理器锁外关闭进程。Sidecar 和 Plugin Bridge 使用创建时记录的进程树句柄清理。
- **后台休眠**。独占进程的已发布 Chat Tab 长时间处于后台且持续空闲时，可在确认无待处理工作后释放进程，保留 Tab 和会话。休眠唤醒后先采纳并核对恢复的会话状态，再允许写入。

详见 [Session 生命周期](./tech_docs/session_architecture.md)、[后台休眠](./tech_docs/session_architecture.md#后台-chat-tab-休眠)和 [Sidecar 冷启动](./tech_docs/sidecar_cold_start.md)。

### 3. Product Session 与 Runtime 身份

Product Session ID 用于路由、持久化和事件隔离。底层 session/thread ID 用于原生历史读取、续接和归属校验，不能代替产品路由身份。打开历史对话由 `App` 聚焦已打开的 Tab，或新建首帧绑定目标会话的 Tab，再同步 Rust 持有标记。

| 需要判断的问题 | 依据 |
| --- | --- |
| 新对话默认用什么 | Agent 的 `runtimePreference` 及供应商和分发策略。开发者设置仅在创建工作区时初始化该偏好。发起时的显式选择仍须满足可用性约束 |
| 已有对话实际绑定什么 | 会话的 `runtimeBinding`。缺失绑定的旧数据按兼容规则解析。已有绑定不兼容时保留历史读取，禁止静默改用当前默认 Runtime |
| 同名 Runtime 来自哪里 | [Runtime 类型与来源](../src/shared/types/runtime.ts)共同判定。托管 Codex 与系统 Codex CLI 都是 `codex`，分别来自 `managed-provider` 和 `system-cli` |
| 操作交给谁执行 | 路由经 [SessionEngine](../src/server/session-engine/index.ts) 调用，由 [selector](../src/server/session-engine/selector.ts) 选择执行适配层。路由处理器不自行分流 |

`SessionEngine.kind` 区分 `builtin`（Claude Agent SDK）、`integrated`（Integrated DSH）和 `external`（托管 Codex 与系统 CLI）。[selector](../src/server/session-engine/selector.ts) 为后两者复用同一适配器工厂，DSH 仍有自己的原生进程与协议。执行成败以适配层终态为准，`idle` 仅表示当前无活跃轮次。

**模型与凭据**。集成引擎按[会话路由](../src/shared/providerExecution.ts)解析模型和执行凭据。Codex 订阅在界面上属于 Provider 选项，实际交给托管 Runtime 执行，登录与运行目录独立于系统 Codex CLI。详见[供应商与认证](./tech_docs/third_party_providers.md)。

Rewind（回退）、Fork 与 Retry 由 `SessionEngine` 适配层协调原生历史与产品历史联合完成，`SessionStore` 负责产品记录提交，前端按结果刷新视图。Retry 的回退与重发在同一变更入口内完成，不能拆成两次前端请求。边界与失败处理见 [Session 架构 §4.4](./tech_docs/session_architecture.md#44-rewindforkretry-与-reload-anchor)。

适配接口见[多 Runtime 适配](./tech_docs/multi_agent_runtime.md)。

### 4. App Shell 与 Tab 管理

`App` 统一管理顶部 Tab 工作区、当前激活 Tab、持久化恢复与打开/关闭流程。`Tab` 是按 `view` 区分的闭合联合类型，各功能模块在统一注册表中声明渲染入口、持久化编解码和关闭清理逻辑。

打开资源时，侧栏、搜索和通知把导航意图交给 `App`。重命名、删除等资源操作由对应服务处理，入口组件不维护第二份当前页面状态。

请求按目标资源选择通道。复用 Chat 组件不会自动获得 Session 的持有权。

| 目标 | 调用路径 |
| --- | --- |
| 当前会话 | `TabProvider` 提供 `useTabState()` / `useTabApi()`，按对应 Tab 访问 Session Sidecar |
| 全局模型目录、未打开会话的标题或收藏修改 | Global API，即使发起操作的组件位于 Chat 内 |
| 工作区文件、Task、Record、Cloud Space | 各自的 Tauri 命令、Rust Store 或连接器 |

见 [Tab 注册表](../src/renderer/tab-workspace/builtinComposition.ts)、[App Shell 与 Agent 设置](./design/app_shell.md)、[Chat 滚动与呈现](./tech_docs/chat_scroll_presentation_lifecycle.md)。

### 5. 控制面与大载荷数据面

前端与 Sidecar 的控制面 HTTP / SSE 流量一律经 Rust 转发。

```text
Tab API / Global API
  → Tauri invoke
  → SidecarManager 按逻辑持有者解析当前进程实例
  → crate::local_http reqwest client
  → 当前 Sidecar
```

仅已登记的大载荷端点允许 WebView 直接读取，当前为 `/refs/:id` 与 `/api/attachment/tool/*`。这些端点必须同时满足 CORS、CSP、体积上限和路径安全校验，不得扩展到普通控制接口。

Rust SSE supervisor 按逻辑订阅和持有者管理连接。重新建连时解析当前进程实例，旧连接回调不得覆盖新连接。新增事件须按载荷类型登记到 [SseConnection](../src/renderer/api/SseConnection.ts)，会话级事件携带并校验 `sessionId`。

Sidecar 的 Admin API 按 [进程角色](../src/server/sidecar-composition.ts)区分全局、会话和共用路由。Sidecar 反向调用 Rust 管理能力时走本机 Management API。应用级资源由 Rust 协调，避免各 Session 进程独立计数。

### 6. 持久化数据源

| 数据域 | 权威数据与写入边界 |
| --- | --- |
| 用户和 Agent 配置 | `config.json`，各进程按[配置锁协议](./tech_docs/pit_of_success.md#withconfiglock)读改写 |
| 工作区与 Agent 关联、目录、用途 | `projects.json`，有独立的项目锁。涉及 Agent 默认值和 Project 兼容镜像的变更由同一写入流程协调 |
| Product Session 元数据与对话记录 | [SQLite 元数据](./tech_docs/session_architecture.md#session-index)由 Rust 宿主激活，Node 与 Rust 共享提交版本。正文由 `SessionStore` 管理，旧会话在执行绑定时[按需升级](./tech_docs/session_transcript_v2.md#存量会话按需升级)，保留 V1 原件。新建和 Fork 目标使用 V2 |
| DSH 原生对话与协调记录 | DSH 官方 JSONL 持久化与 Runtime 协调存储（Host 不直接写原生事件） |
| Custom MCP OAuth 凭据 | Node `mcp-oauth` 状态存储（Global Sidecar 独占定时刷新，版本号 CAS 防止并发覆盖） |
| 自动化任务与通知 | Rust `TaskStore` 持久化任务和需恢复的通知投递记录，调度器跟踪当前执行轮次。Cron 仅作兼容入口 |
| Session Goal | Rust [SessionGoalManager](../src-tauri/src/session_goal/manager.rs) 按产品会话管理目标与续跑，可与 Task 共存 |
| Record、录音与语音转写 | `RecordStore` / `RecordingManager` / `SpeechRecognitionManager` |
| 工作区文件 | Tauri `cmd_workspace_*` 与 `useWorkspaceFileService()`（见 [Markdown 编辑器](./tech_docs/workspace_markdown_editor.md)） |
| 会话检索 | Rust [SearchEngine](../src-tauri/src/search/mod.rs) 维护可重建的索引，正文以产品历史为准 |
| Cloud Space | 云端保存 Space Goal、Issue 和注册身份。本地 Rust 连接器维护登录、注册绑定、投递回执 |

各数据域通过自己的管理入口写入。`config.json` 和 `projects.json` 在各自锁内重读、合并并提交，随后刷新界面。兼容镜像、索引和 UI 缓存均不能代替原始记录。

## 主数据流

### Agent 设置与会话配置

| 用户操作 | 写入与生效范围 |
| --- | --- |
| 修改 Agent 的「新对话配置」 | [Agent 配置服务](../src/renderer/config/services/agentConfigService.ts)更新默认值，涉及 Project 兼容镜像时协调两份写入。已有快照的会话不跟随默认值变化 |
| 在启动页或 Chat 选择模型、权限或工具 | [输入选项写入逻辑](../src/renderer/api/persistInputOption.ts)分别决定是否修改会话快照、默认值和运行态。Team AI 会话修改不写回共享 Agent 默认值 |
| 继续已有对话 | 沿用会话的运行身份、配置与目录。有 `configSnapshotAt` 时，未指定字段不以最新工作区默认值补齐。MCP 选择还要与全局启用范围及现有服务定义取交集 |

修改已打开会话的快照时，[会话客户端](../src/renderer/api/sessionClient.ts)携带 Tab 持有标记访问对应 Session Sidecar，同步更新持久化元数据和活跃绑定。仅经 Global 写盘会遗漏活跃绑定，下一轮可能仍读到旧值。切换模型时依据会话的运行身份与[供应商历史兼容规则](../src/shared/providerExecution.ts)判断能否续用原会话，不能单凭模型名或当前可选列表判断。

详见[配置快照](./tech_docs/session_architecture.md#31-配置快照)及[输入区配置范围](./design/launcher_and_composer.md#4-composer-结构)。

### 对话与断线恢复

1. **确定目标**。新 Tab 可以先持有临时标识，首条消息受理时或显式创建时再绑定正式 Product Session。已有会话复用自己的 ID。Agent 助理与 Team AI 共用[主对话协调器](../src-tauri/src/im/primary_session.rs)，先发布正式会话，再一起提交主对话指针与角色。只有 Agent 助理同步私聊绑定。
2. **受理与执行**。Chat 经 Tab API 和 Rust 代理进入目标 Session Sidecar，由 `SessionEngine` 协调排队和执行。本地气泡或排队条接管输入、Runtime 受理、轮次完成和历史落盘是不同阶段，分别处理失败。
3. **同步视图**。V2 历史通过分页 REST 建立基线。SSE 经 Rust 转发状态、实时行和增量操作，`TabProvider` 按会话身份和版本应用。建连时的快照版本用于对账，连接建立与历史读取可重叠。
4. **断线恢复**。同一会话、同一代次的基线与重连快照一致时继续接收增量。基线缺失、版本断档或进程换代时重新对账，必要时用 REST 补齐历史。旧订阅的迟到结果不能覆盖新会话。

详见 [Session 创建与恢复](./tech_docs/session_architecture.md)和 [V2 展示同步](./tech_docs/session_transcript_v2.md#sse-回放分页与展示同步)。

### 产品 CLI、历史查询与工作委派

`myagents` 通过 Sidecar Admin API 操作产品。会话内调用携带当前会话身份，外部调用受 [Rust 授权策略](../src-tauri/src/external_cli.rs)与[公开能力清单](../src/shared/externalCliCapabilities.ts)限制。[CLI 鉴权](./tech_docs/cli_architecture.md#双轨鉴权与-session-作用域隔离)通过后，具体操作仍有各自的范围约束。

| 操作 | 处理路径和判断依据 |
|---|---|
| 桌面查找对话 | WebView → Rust [桌面查询](../src-tauri/src/search/session_query.rs)。桌面可跨工作区检索，沿用自己的可见性与排序规则 |
| CLI 列表、检索、回读 | [Admin 路由](../src/server/index.ts) → [历史准入](../src/server/session-history.ts) → 本机或远端。`list` 过滤可见会话。`search` 经 Rust Management API [查询与桌面共用的索引](../src-tauri/src/search/session_history.rs)，按会话返回摘录。`get` 从活跃会话或持久历史回读可见内容 |
| 发起或继续工作 | `start` 新建会话，`send` 续用会话。请求经目标 Inbox 进入 `SessionEngine`。接纳后可能仍在排队，结果归实际消费请求的轮次 |

**可读范围**。会话内默认搜当前工作区，含当前会话的历史，排除正在执行的本轮。外部首搜须明确 Agent 或 Session。[宿主](../src-tauri/src/management_api/channel_messaging.rs)复核聊天绑定。按聊天、委派和任务来源的限制取交集，尤其注意群聊、Team AI 和独立私聊。受限来源无法证明归属时拒绝访问，续页重新校验。本机 CLI 的列表、检索和回读均排除 Registered Agent 会话。索引可能滞后，核实原话应按会话和消息 ID 回读。见[历史读取权限](./tech_docs/cli_architecture.md#session-历史读取)与[检索和索引](./tech_docs/search_architecture.md#cli-历史检索)。

**跨设备调用**。使用完整 [AgentNet](#agentnet-与跨仓库协议) 引用。受限聊天不能跨设备读历史，获准的读取由[目标端](../src/server/agent-network/target.ts)复核并执行，不触发 AI 轮次。委派的工作使用目标运行环境与权限。应用内来源会话默认接收结果回传，外部 CLI 单向投递。接纳未知时先查目标状态或历史，避免重复执行。见[Inbox 与回传](./tech_docs/session_architecture.md#52-session-inbox-与跨设备协作)。

### 技能与插件如何进入会话

1. **谁写入文件**。普通安装走 [Node 安装器](../src/server/skills/installer.ts)。Space 共享技能由 [Rust 连接器](../src-tauri/src/space_cloud/skills.rs)安装到全局或目标工作区。[Rust 分别同步](../src-tauri/src/commands.rs)小助理工作区与系统技能，各有版本。[必选技能](../src/shared/systemSkills.ts)是安装集合中不可停用的子集。
2. **同名时选哪份**。[项目能力解析](../src/server/project-capabilities.ts)在全局与项目间先确定同名来源，再判断启停。项目技能优先，停用后不会自动改用同名全局技能。
3. **目标会话能用什么**。依赖指定系统技能的轮次需核对加载结果，缺失时拒绝该轮请求。Claude Agent SDK 接收 Claude Plugin 目录。托管 Codex 与 DSH 通过[产品扩展编译器](../src/server/runtimes/product-extensions/compiler.ts)转换各自支持的组件。MCP 另查全局开关、服务定义、会话选择和连接状态。代查工作区清单时，调用会话的运行状态不能代表目标会话。见[插件适配](./tech_docs/plugin_loading.md#各-runtime-适配路径)。

### Task、Goal 与 IM 渠道

这些入口需要 AI 执行时复用 Product Session 和 `SessionEngine`。设置[命令检测条件](./tech_docs/task_center.md#24-activation-trigger-与-detector)的任务按时触发后，调度器先运行本地 Detector。静默或重复事件不创建 AI 轮次，新的激活事件先持久化再派发。

| 入口 | 状态归属与执行边界 |
| --- | --- |
| [Task](./tech_docs/task_center.md) | `TaskApplication` 编排任务，`TaskStore` 持久化计划、预算消耗和本轮决定，`TaskSchedulerController` 重建调度并跟踪执行。启用计划、排队、`SessionEngine` 接纳和结果送达各自确认。停止时按 `queueId` 确认终态后释放持有标记 |
| [会话 Goal](./tech_docs/session_architecture.md#51-goal) | Rust `SessionGoalManager` 与 Node 编排器协作，管理会话目标、续跑、截止时间和当前轮次保护。Goal 不创建 Task |
| [IM 渠道](./tech_docs/im_integration_architecture.md) | Rust 管理连接、绑定和投递。Agent 助理的主对话指针与私聊绑定写入 `config.json`，桌面、已绑定私聊与 Heartbeat 共享该会话。渠道在线、是否绑定及会话运行状态相互独立 |
| [Team AI](./tech_docs/im_integration_architecture.md#team-ai-管理投影) | Project 标记工作区用途，Rust 持久化聊天专属配置。兼容修改通过会话接口同步，不能反向覆盖共享 Agent 默认值 |

**后台保活**。前台 Tab 关闭后，`BackgroundCompletion` 可保留未完成的工作。IM 的每个 `ReplySlot` 持有独立租约，避免空闲回收打断生成。进程空闲不代表业务状态已提交或通知已送达。

**任务通知**。启用的桌面通知在提交后即时发出，不持久重放。符合策略的 IM 和主对话投递记录随任务结果持久化。[通知处理器](../src-tauri/src/task/notification_worker.rs)按渠道聊天绑定解析 IM 目标，按 Agent 身份、主对话角色和当前指针解析主对话目标。角色切换后不把旧回报转投新角色。仅投主对话不自动镜像到 IM。[目标会话接纳](../src/server/session-engine/task-notification.ts)与平台送达分开判断，重试通知不重跑任务。见[投递记录](./tech_docs/task_center.md#7-task-通知策略与投递记录)。

### 工作区、附件与本地计算

- **工作区**。设置页和侧栏按稳定 ID 确认归属。已知 Project ID 时不因路径相同改绑其他工作区。切换主目录影响新会话，恢复、重试和 Fork 沿用原目录快照。见[设置目标解析](../src/renderer/components/AgentSettings/useWorkspaceSettingsTarget.ts)和[目录快照](./tech_docs/session_architecture.md#31-配置快照)。
- **工作 Agent**。预设保存在工作区 `AgentConfig`。Fresh Inbox 校验预设、创建独立 Session 并记录来源。运行适配层落实人工交互限制，见[工作 Agent 创建与运行](./tech_docs/session_architecture.md#工作-agent-出生与运行)。
- **文件与附件**。前端工作区文件操作经 Rust / Tauri 完成，不要求 Session Sidecar 在线。工具产物走 [Tool Attachment](./tech_docs/tool_attachment_pipeline.md) 保存与读取流程，普通工具事件传递引用与元数据。用户文件导入、预览及录音播放使用各自的受控读取接口。
- **本地计算**。Rust 的 `DocumentProcessingManager` 与 `SpeechRecognitionManager` 管理队列、进程、取消和结果发布。Document / Media Worker 只执行单次计算。`LocalInferenceRuntimeRegistry` 校验共享 ONNX Runtime，`LocalComputeCoordinator` 调度 OCR 和语音的算力名额。
- **记录**。文字与音频同属 [RecordStore](../src-tauri/src/record.rs)。保存记录不启动任务。从记录派发时，[TaskApplication](../src-tauri/src/task_application.rs)先创建任务，再更新来源关联。关联写入失败时先核对已创建的任务，避免重复派发。见[任务数据归属](./tech_docs/task_center.md#1-数据归属)。
- **录音**。`RecordingManager` 管理音轨与媒体时钟。Media Worker 按声源处理回声消除、转写和说话人识别。`SpeechRecognitionManager` 协调识别与历史标注匹配，`RecordStore` 在锁内合并最新人工修改并发布正文和说话人。说话人身份仅在当前 Record 内有效。

详见[文档转换](./tech_docs/document_processing.md)和[录音与语音识别](./tech_docs/recording_and_speech_recognition.md)。

### Cloud Space 与 Issue 投递

云端持有 Space Goal、Issue 和 Registered Agent 等业务数据。注册身份有独立的凭据和会话绑定，同一工作区可关联多个注册身份。桌面 Rust [连接器](../src-tauri/src/space_cloud/delivery.rs)负责核验并投递 Issue 事件。

```text
云端待投递事件 → Rust 校验目标身份 → 查找或创建 Product Session
              → SessionEngine Inbox 接纳 → 本地记录回执 → 云端 ACK
```

ACK 只确认投递。消息可以仍在排队，不能据此推断模型已开始执行、Agent 已认领或 Issue 已解决。详见 [Cloud Space](./tech_docs/space_cloud.md)和[投递协议](./tech_docs/space_issue_delivery_protocol.md)。

### AgentNet 与跨仓库协议

本仓库实现 AgentNet 客户端。官方网络沿用 Space 账号，自部署网络受[多网络实验开关](./tech_docs/agent_network.md#多网络连接与自部署身份)控制并单独管理身份。设备在线、Agent 开放和会话可读分别核验。`src/server/agent-network/` 是本机 Node Sidecar 适配层。Cloudflare 通用中转、网络设置与自部署身份在 `MyAgents-Agenthub`，官方服务组合在私有 `MyAgents_AgentNet`，官方账号与签发在 `MyAgents_space`。Rust 管理全部启用的连接并共享应用级字节预算，界面选中项只控制展示。

协议源码在 `MyAgents-Agenthub/packages/agent-network-protocol/` 维护，客户端仅提交锁定版本的 `vendor/agent-network-protocol/` 包与清单。TypeScript 通过锁定 npm 依赖消费，Rust 构建时校验同一包的 SHA-256 并将 Schema / fixtures 生成到 Cargo `OUT_DIR`，仓库内不保留第二份可编辑协议。普通安装、测试与构建不访问私有服务端仓库。详见 [Agent 网络：公共协议与仓库分发](./tech_docs/agent_network.md#公共协议与仓库分发)。

## 模块地图

[界面与工作区](#界面与工作区) · [会话执行与模型服务](#会话执行与模型服务) · [任务、消息与协作](#任务消息与协作) · [工具与本地计算](#工具与本地计算) · [日志与埋点](#日志与埋点)

### 界面与工作区

| 模块 | 归属与职责边界 | 详细文档 |
|------|----------------|----------|
| Tab Workspace | `App` + 功能模块，Tab 联合类型、导航、持久化恢复与关闭清理 | [DESIGN](./DESIGN.md)、[Chat 呈现](./tech_docs/chat_scroll_presentation_lifecycle.md) |
| Agent 设置 | 前端按工作区身份读取 Agent 与 Project，配置写入、任务和渠道状态由各自服务维护 | [App Shell](./design/app_shell.md#10-agent-设置)、[配置快照](./tech_docs/session_architecture.md#31-配置快照) |
| Floating Companion | Rust 独立悬浮窗 + 轻量 WebView，以 `Companion` 标记共享 Product Session | [Session](./tech_docs/session_architecture.md) |
| Workspace IO | Rust，路径安全校验、文件 CRUD、watcher 与系统打开 | [工程规范](./tech_docs/pit_of_success.md)、[Markdown 编辑](./tech_docs/workspace_markdown_editor.md) |
| Search | Rust `SearchEngine` 索引会话、Record 和工作区文件，桌面与 CLI 的会话入口见[历史查询与委派](#产品-cli历史查询与工作委派) | [搜索](./tech_docs/search_architecture.md)、[CLI](./tech_docs/cli_architecture.md#session-历史读取) |
| Terminal / BrowserPanel | Rust 原生资源按 Tab 与实例管理，侧栏预览和 AI 托管浏览器各有生命周期 | [浏览器边界](./tech_docs/managed_browser.md#侧栏-browserpanel-边界)、[工程规范](./tech_docs/pit_of_success.md) |
| Theme | 前端应用级主题管理，Appearance 仅控制明暗模式 | [Theme](./tech_docs/theme_system.md) |
| i18n | 共享语言策略 + 前端文案资源 + Rust 原生菜单镜像 | [i18n](./tech_docs/i18n_architecture.md) |

### 会话执行与模型服务

| 模块 | 归属与职责边界 | 详细文档 |
|------|----------------|----------|
| Sidecar Manager | Rust，Session 持有者集合、进程代次、恢复、Global 常驻状态与请求租约 | [Session](./tech_docs/session_architecture.md)、[冷启动](./tech_docs/sidecar_cold_start.md) |
| SessionEngine | Node 为会话操作提供统一入口，按运行身份选择适配层 | [多 Runtime 适配](./tech_docs/multi_agent_runtime.md) |
| Builtin Session | Node，Claude Agent SDK Query、排队、轮次、transcript 与配置管理 | [Session](./tech_docs/session_architecture.md) |
| Integrated DSH | Session Sidecar 适配层 + 独立 DSH 进程，DSH 管原生会话/工具/子 Agent，Host 管产品状态与权限交互 | [DSH 集成](./tech_docs/myagents_dsh_integrated_runtime.md) |
| External Runtime | Node 负责托管 Codex 与外部 CLI（Claude Code、Codex、Antigravity）的执行适配和事件归一化 | [多 Runtime 适配](./tech_docs/multi_agent_runtime.md) |
| Provider / OpenAI Bridge | Node + Rust 凭据管理，供应商路由解析与协议转换 | [第三方 Provider](./tech_docs/third_party_providers.md) |
| 网络代理 | 区分供应商请求与通用网络。DSH 模型请求由 Host 提供请求级策略，Shell 与 Web 走通用策略 | [代理配置](./tech_docs/proxy_config.md) |
| System Prompt | Node，产品基础提示、工作区指令与逐轮隐藏消息分层组装 | [Prompt](./tech_docs/system_prompt_architecture.md)、[Reminder](./tech_docs/system_reminder_protocol.md) |

### 任务、消息与协作

| 模块 | 归属与职责边界 | 详细文档 |
|------|----------------|----------|
| Task Center | Rust [TaskApplication](../src-tauri/src/task_application.rs) 编排业务，`TaskStore` 保存任务，[TaskSchedulerController](../src-tauri/src/task_scheduler.rs) 管理运行状态 | [任务中心](./tech_docs/task_center.md)、[模型路由](./tech_docs/task_provider_routing.md) |
| 会话 Goal | Rust `SessionGoalManager` 与 Node [编排器](../src/server/session-engine/goal-orchestrator.ts)协调当前会话的续跑 | [会话 Goal](./tech_docs/session_architecture.md#51-goal) |
| Agent / IM | Rust 管渠道、绑定与心跳，Node 执行会话 | [IM 集成](./tech_docs/im_integration_architecture.md) |
| 记忆维护 | Rust 通过隐藏的系统 Task 调度自动更新与维护，复用任务执行机制 | [系统记忆维护](./tech_docs/task_center.md#4-managed-task系统记忆维护) |
| Cloud Space | Rust 连接器管理登录、Space Goal 与 Issue 的云端请求、Registered Agent 绑定和投递 | [Cloud Space](./tech_docs/space_cloud.md)、[投递协议](./tech_docs/space_issue_delivery_protocol.md) |
| AgentNet | Rust 管设备身份、连接与 TLS，Node 区分只读请求与 Inbox 工作投递 | [Agent 网络](./tech_docs/agent_network.md)、[调用链路](#产品-cli历史查询与工作委派) |
| Plugin Bridge | 独立 Node 进程，OpenClaw 插件运行与 SDK 兼容层 | [Plugin Bridge](./tech_docs/plugin_bridge_architecture.md) |

### 工具与本地计算

| 模块 | 归属与职责边界 | 详细文档 |
|------|----------------|----------|
| CLI / Admin API | 会话内使用对应 Session 端口，外部调用受独立授权与公开命令范围约束 | [调用方向与权限](#产品-cli历史查询与工作委派)、[CLI](./tech_docs/cli_architecture.md) |
| 内置小助理 | [内置指令与技能](../bundled-agents/myagents_helper/)在专用工作区运行，使用普通 Chat、[产品知识库](../bundled-skills/myagents-docs/SKILL.md)和会话内 CLI | [资源同步与加载](#技能与插件如何进入会话) |
| Custom MCP OAuth | Node 状态存储，Global Sidecar 定时刷新，Session Sidecar 感知版本变化 | [冷启动](./tech_docs/sidecar_cold_start.md) |
| Claude Plugin | Node 安装和配置，按目标 Runtime 加载插件或转换受支持的组件。OpenClaw 渠道插件走独立 Plugin Bridge | [Plugin 加载](./tech_docs/plugin_loading.md) |
| Skill | 按来源区分安装、同步与工作区启用范围 | [加载路径](#技能与插件如何进入会话)、[普通安装](./guides/skill_marketplace.md)、[Space 共享](./tech_docs/space_cloud.md) |
| 托管浏览器工具 | Session Sidecar 提供 MCP 入口，Rust 管资源、进程池、归属与登录。每个 Browser Worker 共享一套 Chromium，按会话隔离 Context 与执行线程 | [托管浏览器](./tech_docs/managed_browser.md) |
| Tool Attachment | Node / Rust 数据面，统一附件协议、持久化引用与安全读取 | [Tool Attachment](./tech_docs/tool_attachment_pipeline.md) |
| Document Processing | Rust 调度器 + 独立 Document Worker | [文档转换](./tech_docs/document_processing.md) |
| Record / Speech | `RecordStore` 保存记录，`TaskApplication` 关联任务。Rust 管录音与转写队列，Media Worker 执行计算 | [记录与派发](#工作区附件与本地计算)、[记录交互](./design/records_and_recording.md)、[语音识别](./tech_docs/recording_and_speech_recognition.md) |

### 日志与埋点

| 模块 | 归属与职责边界 | 详细文档 |
|------|----------------|----------|
| Logging | 前端、Node 和 Rust 汇入本地统一日志，各调用方在输出前限制体积并脱敏 | [统一日志](./tech_docs/unified_logging.md) |
| Analytics | [Renderer](../src/renderer/analytics/queue.ts) 与 [Sidecar](../src/server/analytics.ts) 分别维护内存队列，按批次确认上报 | [埋点设计](./tech_docs/analytics_design.md) |

## 跨模块不变量

跨模块 Helper、锁协议、进程清理、静态检查与测试分层统一查[工程规范目录](./tech_docs/pit_of_success.md#目录)。

### 资源生命周期

- 创建资源必须拿到确切的资源 ID 或进程代次。迟到的回调、关闭事件和清理只能作用于同一代实例。
- 停止或替换进程先停止接收新请求，再等待在途请求完成。不得在管理器锁内等待进程退出、网络请求或阻塞文件 IO。
- Task、Goal、Agent、Tab、Browser、Terminal、Plugin Bridge 与 Worker 必须由各自的申请方对称释放。React 组件卸载不代表后台任务结束。
- 应用退出时先关闭各类资源创建入口，等待初始化中的资源完成，再按句柄逐一清理。

### 安全边界

- Rust 访问 localhost 一律使用 `crate::local_http`，不继承系统代理。
- 文件读写复用既有的路径规范化、防符号链接跟随、有界读取和敏感路径黑名单 Helper，禁止在业务代码里手写路径判断。
- 内嵌 Browser WebView 使用[独立权限配置](../src-tauri/capabilities/browser.json)，不授予 Tauri IPC 权限。产品导航入口应限于 HTTP(S) 网页和经 Rust 校验的本地预览。检查[浏览器实现](../src-tauri/src/browser.rs)时分别核对应用传入的地址与页面后续导航，不能把入口校验当成全程协议白名单。
- 密钥与令牌只通过显式凭据链路传递，禁止写入日志、新会话快照、Tauri 事件或错误详情。读取旧会话兼容字段时按[供应商规则](./tech_docs/third_party_providers.md)脱敏，前端不把密钥存作独立状态源。
- 大载荷先写入受控存储再传递引用。抓取外部 URL 必须校验协议、DNS/IP、重定向和响应体大小。

### 跨平台

平台差异统一收在 Rust 策略 Helper 或显式适配层中，前端不按操作系统分支复制进程、路径、WebView 和系统 UI 逻辑。Windows 的路径、联接点、进程树、控制台窗口抑制和 WebView2 限制见 [Windows 平台](./tech_docs/windows_platform.md)。构建与发布参数以 `package.json`、`rust-toolchain.toml` 和 `specs/guides/` 为准。

### 日志与诊断

高频流式分片不逐条落盘，终态只记录有界摘要，含密钥请求的错误在边界脱敏为固定错误类别。排障前先核对机器、版本和时间范围，字段与排查顺序见 [统一日志](./tech_docs/unified_logging.md)。

## 文档维护原则

- 本文只在模块归属、进程边界、数据源或主数据流变化时更新。
- `tech_docs/` 只描述子系统当前如何工作，保留仍在生效的兼容行为，不写发布流水账。提案性质的 PRD / RFC 不作为现行规范接入导航。
- 精确版本号、命令枚举、字段列表和平台产物以代码、类型、测试、`package.json` 及构建脚本为准。
- 文档与代码不一致时，先核对代码、测试与 git 历史，再同步修正受影响的文档。
