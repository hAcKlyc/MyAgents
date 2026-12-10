# MyAgents 架构总览

> 本文是项目的分层架构图，只记录当前的模块归属、进程边界、数据源和主数据流。具体协议、字段、状态机和排障步骤由对应的 `tech_docs/` 或源码维护；版本变更记录见 CHANGELOG。

## 项目定位

MyAgents 是基于 Tauri v2 的桌面 AI Agent 客户端。React 前端提供多 Tab 工作区；Rust / Tauri 负责应用生命周期、本地持久化与系统能力；Node.js Sidecar 通过 `SessionEngine` 接入 Claude Agent SDK、Integrated DSH 以及外部 CLI Runtime。

主要产品域包括对话与 Goal、Task 自动化、Agent Channel（IM 渠道）、Record 与本地语音转写、文档转换、MCP / Skill / Plugin、内嵌终端与浏览器、Cloud Space（协作空间）以及 AgentNet（跨设备 Agent 网络）。

### 核心术语约定

全仓文档统一使用以下叫法，与当前代码和界面文案对齐：

- **Agent 模式**：工作区分为**项目工作区**（`standard`）与**Agent 助理**（`personal-proactive`）；后者拥有跨桌面与绑定私聊共享的**主对话**。
- **工作 Agent**（`Worker Agent`）：保存在工作区内的独立预设专家，由主 Agent 通过 Fresh Inbox 派发子任务。
- **AgentNet**：基于登录账号的跨设备 Agent 私有中转网络（非局域网）。
- **Claude Agent SDK**（代码标识 `builtin`）、**Integrated DSH**（`dsh`）、**托管 Codex**（`Managed Codex`）、**外部 CLI Runtime**（Claude Code / Codex / Antigravity）。
- **技能与工具**（原 `Capabilities` Tab）、**转写**（语音转文字，统一不用“转录”）。

## 技术与进程边界

| 层级 | 当前职责 |
|------|----------|
| React 19 + TypeScript + Vite + TailwindCSS | WebView UI、Tab 内展示状态与用户交互 |
| Tauri v2 / Rust | 应用生命周期、Sidecar 与 Worker 进程管理、持久化 Store、文件与系统 IO、HTTP/SSE 代理 |
| 内置 Node.js v24 | Global / Session Sidecar、Plugin Bridge、MCP Server、CLI 及随应用运行的 Node 工具 |
| Claude Agent SDK / Integrated DSH / 外部 CLI Runtime | 具体模型对话与工具执行；一律经 `SessionEngine` 接入产品 Session |

安装版内置统一的 Node.js v24，用户无需安装系统 Node。各服务的资源定位与 PATH 优先级见 [内置 Node](./tech_docs/bundled_node.md)。SDK native binary、Codex、Claude Code、Antigravity、CLIProxy、Document Worker 与 Media Worker 都是独立进程，不共享 Node 内存状态。

## 全景架构

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ React Renderer                                                               │
│ App Shell / Tab Workspace / Chat / Settings / Task Center / Space / Record  │
└──────────────────────┬───────────────────────────────────────────────────────┘
                       │ Tauri invoke + Tauri events
┌──────────────────────▼───────────────────────────────────────────────────────┐
│ Rust / Tauri                                                                 │
│ SidecarManager · TaskStore/Scheduler · SessionGoalManager · RecordStore      │
│ Workspace IO · Search · Browser/Terminal · Cloud Connector · Local Workers   │
└──────────────┬───────────────────────┬───────────────────────┬───────────────┘
               │ HTTP/SSE proxy        │ Bridge local HTTP      │ private IPC
┌──────────────▼──────────────┐  ┌─────▼────────────────┐  ┌──▼───────────────┐
│ Node.js Sidecars            │  │ Plugin Bridge        │  │ Document / Media │
│ Global × 1                  │  │ OpenClaw plugins     │  │ Workers          │
│ Session × active Session    │  │ independent process  │  │ one workload     │
└──────────────┬──────────────┘  └──────────────────────┘  └──────────────────┘
               │ SessionEngine facade
┌──────────────▼───────────────────────────────────────────────────────────────┐
│ Claude Agent SDK (builtin) · Integrated DSH · Claude Code · Codex · Antigravity │
└──────────────────────────────────────────────────────────────────────────────┘
```

应用常驻一个 Global Sidecar；每个活跃 Product Session 最多对应一个 Session Sidecar。Session Sidecar 可同时被 Tab、Companion、Task、Goal、BackgroundCompletion 和 Agent 共享，全部释放后才停止进程。

## 核心抽象

### 1. 状态按阶段和职责划分

同一产品概念在不同阶段有独立的状态表示，不能互相替代：

| 状态类型 | 回答的问题 | 典型管理方 |
|----------|------------|------------|
| 期望配置（desired state） | 用户希望后续如何运行 | `config.json` 中的用户与 Agent 配置、`TaskStore`、`SessionGoalManager` |
| 创建快照（birth snapshot） | 当前 Session 以什么身份创建 | Session metadata |
| 生效运行态（effective state） | 当前进程实例实际采用什么配置 | `SessionEngine` 适配层 / Runtime 进程 |
| 界面展示态（UI state） | 当前窗口如何展示 | `App`、`TabProvider` 或页面 store |

下游执行层产生的数据不能反过来改写上游产品状态。跨层写回必须走对应模块的既有入口；多个进程或语言层需要执行同一判断逻辑时，优先抽到 `src/shared/` 共用，无法共用则补一致性测试。

### 2. Session、Sidecar 与持有标记

`Session : Session Sidecar = 1 : 0..1`。Sidecar 是 Session 的执行容器，不是某个 Tab 的私有后端；Tab 只是持有者之一。独占 Sidecar 的已发布 Chat Tab 在后台连续空闲满 1 小时后可自动休眠，Tab 与会话保留，重新聚焦时通过同一 `ensure/reconcile` 入口恢复 Runtime（见 [Session 架构](./tech_docs/session_architecture.md)）。

```rust
pub enum SidecarOwner {
    Tab(String),
    Companion(String),
    Task(String),
    Goal(String),
    BackgroundCompletion(String),
    Agent(String),
}
```

Rust `SidecarManager` 统一管理持有者集合、进程代次（`generation`）、崩溃恢复以及 Global Sidecar 的常驻状态（`Stopped | DesiredRunning`）。进程替换不改变逻辑持有者；旧进程实例的请求、事件或清理回调不得影响新进程实例。

停止进程统一按四步执行：**停止接收新请求 → 等待在途请求结束 → 从管理器移除 → 锁外关闭进程**。Sidecar 与 Plugin Bridge 的子进程通过创建时记录的进程树句柄管理，普通停止与退出不依赖全机 `argv` 扫描。

详细状态机见 [Session 架构](./tech_docs/session_architecture.md)；启动与恢复见 [Sidecar 冷启动](./tech_docs/sidecar_cold_start.md)。

### 3. Product Session 与 Runtime 身份

Product Session 管理产品层的对话记录、元数据、配置快照、事件作用域和 Sidecar 标识。底层 SDK 的 session/thread ID 只用于续接底层会话，不能替代 Product Session，也不能用于前端路由。

打开已有 Session 由 `App` 统一调度：已打开则聚焦，未打开则新建首帧即绑定目标 Session 的 Chat Tab，再由 Rust 同步 Tab 持有标记。普通历史导航不会把一个已有 Session Tab 原地热切换成另一个 Session。

`builtin`、Integrated DSH 与外部 CLI Runtime 的所有会话操作统一经过 `src/server/session-engine/`。Route handler 只负责参数校验与响应映射，不直接引入具体 Runtime 实现，也不自行区分内外部 Runtime。终态必须读取对应适配层的真实结果，`idle` 仅表示当前无活跃轮次。

Runtime 分为三类：内置（Claude Agent SDK、Integrated DSH）、托管供应商（托管 Codex）与外部 CLI（Claude Code、Codex、Antigravity）。Agent 的 `runtimePreference` 表示后续新会话的默认偏好，Channel 只管传输与实时渠道规则，Session 的 `runtimeBinding` 锁定该会话的实际运行身份（旧字段 `runtime/runtimeSource` 仅作兼容读取）。新建 Session 按分发策略与供应商约束解析：未显式指定时使用通用设置中的默认 Runtime，显式指定优先；已有会话不受后续默认值修改影响。DSH 子进程归属对应 Session Sidecar 并通过生成协议客户端通信：DSH 负责原生会话、工具与工作树，Host 负责产品状态、权限交互和界面展示。

Rewind（回退）、Fork 与 Retry 由 `SessionEngine` 适配层协调原生历史与产品历史联合完成，`SessionStore` 负责产品记录提交，前端按结果刷新视图。Retry 的回退与重发在同一变更入口内完成，不能拆成两次前端请求。边界与失败处理见 [Session 架构 §4.4](./tech_docs/session_architecture.md#44-rewindforkretry-与-reload-anchor)。

详细协议见 [多 Runtime 适配](./tech_docs/multi_agent_runtime.md)。

### 4. App Shell 与 Tab 管理

`App` 统一管理顶部 Tab 工作区、当前激活 Tab、持久化恢复与打开/关闭流程。`Tab` 是按 `view` 区分的闭合联合类型，各功能模块在统一注册表中声明渲染入口、持久化编解码和关闭清理逻辑。

Chat Tab 由 `TabProvider` 维护会话视图状态，并通过 `useTabState()` / `useTabApi()` 访问绑定到该 Session 的 API。Settings、技能与工具和 Launcher 使用 Global Sidecar；Record、Task Center、Space 等按各自的 Rust Store 或连接器工作，不因复用组件而获得 Session Sidecar 持有权。

全局侧栏、搜索和通知只发送强类型导航意图，由 `App` 聚焦或新建目标 Tab，不维护第二份“当前页面”状态，也不直接修改 Tab / Session 状态。

交互规范见 [设计系统](./DESIGN.md)；Chat 滚动与呈现见 [Chat 滚动与窗口呈现](./tech_docs/chat_scroll_presentation_lifecycle.md)。

### 5. 控制面与大载荷数据面

前端与 Sidecar 的控制面 HTTP / SSE 流量一律经 Rust 转发：

```text
Tab API / Global API
  → Tauri invoke
  → SidecarManager 按逻辑持有者解析当前进程实例
  → crate::local_http reqwest client
  → 当前 Sidecar
```

仅已登记的大载荷端点允许 WebView 直接读取，当前为 `/refs/:id` 与 `/api/attachment/tool/*`。这些端点必须同时满足 CORS、CSP、体积上限和路径安全校验，不得扩展到普通控制接口。

Rust SSE supervisor 绑定稳定的 `connectionKey + SidecarOwner`，每次建连前重新解析当前进程实例。会话历史通过分页 REST 快照建立基线，SSE 按连续 `revision` 增量推进；出现版本缺口时走 REST 重新拉取，不通过 SSE 重发全量冷历史（见 [V2 Transcript](./tech_docs/session_transcript_v2.md)）。新增 JSON 事件须同步加入前端白名单，Session 级事件须携带并校验 `sessionId`。

Node → Rust 的反向调用只走 localhost Management API。应用级全局资源由 Rust 统一管理，不放在单个 Session Sidecar 内存中计数。

### 6. 持久化数据源

| 数据域 | 唯一写入方 |
|--------|------------|
| 应用配置 | `config.json`（锁内重读合并后再写盘，写完刷新前端状态） |
| Product Session 元数据与对话记录 | `SessionStore`（旧会话沿用原格式，新建/Fork 固定 V2，与 AI 执行解耦；见 [V2 Transcript](./tech_docs/session_transcript_v2.md)） |
| DSH 原生对话与协调记录 | DSH 官方 JSONL 持久化与 Runtime 协调存储（Host 不直接写原生事件） |
| Custom MCP OAuth 凭据 | Node `mcp-oauth` 状态存储（Global Sidecar 独占定时刷新，版本号 CAS 防止并发覆盖） |
| 定时自动化任务 | Rust `TaskStore`（Cron 仅作兼容入口） |
| Session Goal | `SessionGoalManager` |
| Record、录音与语音转写 | `RecordStore` / `RecordingManager` / `SpeechRecognitionManager` |
| 工作区文件 | Tauri `cmd_workspace_*` 与 `useWorkspaceFileService()`（见 [Markdown 编辑器](./tech_docs/workspace_markdown_editor.md)） |
| Cloud 登录与 Registered Agent 本地状态 | Rust Space 连接器 |

兼容旧格式的读取与启动迁移不构成第二个写入方。具体文件格式、锁顺序与恢复细节由对应模块文档维护。

## 主数据流

### 对话与断线恢复

```text
用户输入
  → Chat Tab Session-scoped API
  → Rust 进程代次感知代理
  → SessionEngine
  → builtin / integrated / external 适配层
  → Runtime
  → 统一事件模型
  → Node SSE
  → Rust SSE supervisor
  → TabProvider 视图更新
```

首屏恢复先拉取 REST 快照，再接入连续 `revision` 的 SSE；仅在版本断档、缺少基线或 Sidecar 重启替换时重建快照基线。窗口切后台或传输层重连不改变 Session 归属。

### Task、Goal 与 IM 渠道

三者都复用 Product Session 和同一 Runtime 执行队列，但业务状态各自独立：

- **Task**：`TaskStore` / `TaskScheduler` 管理调度、执行锁、状态与审计，只在运行期持有 `SidecarOwner::Task`。IM 与主对话的通知记录随执行结果原子写入；通知任务分别按渠道/聊天或工作区主对话指针路由，共用 Inbox 与 `SessionEngine`，独立于业务重跑和 Heartbeat。
- **Goal**：`SessionGoalManager` 管理目标状态、续跑、截止时间与当前轮次保护；Goal 不创建 Task。
- **IM 渠道与主对话**：Rust Agent / IM 模块管理渠道绑定与消息投递。Agent 助理的主对话是一个已发布的 Product Session，主对话指针和私聊绑定由 Rust 协调并写入 `config.json`，桌面端、已绑定私聊和 Heartbeat 共用该会话。Team AI 的工作区用途保存在 Project 中，聊天专属配置由 Rust 持久化；已有 Session 以自身配置快照为准，兼容改动通过 Session 接口实时生效。详见 [IM 集成](./tech_docs/im_integration_architecture.md)。
- **BackgroundCompletion**：保活已接收但尚未完成的工作——前台标签页关闭时接管保活；IM `ReplySlot` 从接收消息起持有独立租约，避免聊天空闲回收打断正在生成的回复。

等待 Runtime 变为 `idle` 不等于业务完成；状态提交、通知发送和租约释放必须按各自业务的终态协议执行。详见 [任务中心](./tech_docs/task_center.md)、[Session 架构](./tech_docs/session_architecture.md) 和 [IM 集成](./tech_docs/im_integration_architecture.md)。

### 工作区、附件与本地计算

Agent 与 Project 通过稳定 ID 关联。Project 维护当前主目录和关联目录，Session 创建时保存自己的目录快照；之后切换主目录只影响新会话，恢复、重试和 Fork 仍沿用原快照（见 [Session 架构 §3.1](./tech_docs/session_architecture.md#31-配置快照)）。

工作 Agent 预设由工作区 `AgentConfig` 管理。Fresh Inbox 校验并读取预设执行配置创建独立 Session，记录预设来源，并由 `SessionEngine` 各 Runtime 适配层处理人工交互限制（见 [工作 Agent 出生与运行](./tech_docs/session_architecture.md#工作-agent-出生与运行)）。

工作区文件 IO 由 Rust / Tauri 负责，不依赖 Sidecar。Runtime 产出的富媒体统一转为 Tool Attachment 引用；用户附件、Tool Attachment 与录音媒体均经受控资源协议提供给 WebView，二进制数据不进入普通控制面 JSON。

`DocumentProcessingManager` 与 `SpeechRecognitionManager` 各自管理全局队列、Worker 进程实例、取消与结果发布；Document / Media Worker 只负责单次计算，不持有队列或持久化。共享 ONNX Runtime 与本地算力优先级由 Rust 应用级调度器统一协调。

Record 的原始音轨与媒体时钟由 `RecordingManager` 管理；Media Worker 按声源处理回声消除、语音转写与说话人识别。`SpeechRecognitionManager` 把 ASR、说话人识别和历史标注匹配绑定为同一次处理，`RecordStore` 在锁内合并最新人工修改并一次性发布正文和说话人。说话人仅在当前 Record 内稳定有效，不跨 Record 建立声纹库。

详见 [工程规范与 Helper](./tech_docs/pit_of_success.md)、[Tool Attachment](./tech_docs/tool_attachment_pipeline.md)、[文档转换](./tech_docs/document_processing.md) 和 [录音与语音识别](./tech_docs/recording_and_speech_recognition.md)。

### AgentNet 与跨仓库协议

本仓库只包含客户端实现，`src/server/agent-network/` 是本机 Node Sidecar 适配层。Cloudflare 通用中转、网络设置与自部署身份在 `MyAgents-Agenthub`，官方服务组合在私有 `MyAgents_AgentNet`，官方账号与签发在 `MyAgents_space`。Rust 侧的连接管理器持有全部网络连接（界面选中项只控制展示），各连接复用原 actor 并共享应用级字节预算。

协议源码在 `MyAgents-Agenthub/packages/agent-network-protocol/` 维护，客户端仅提交锁定版本的 `vendor/agent-network-protocol/` 包与清单。TypeScript 通过锁定 npm 依赖消费，Rust 构建时校验同一包的 SHA-256 并将 Schema / fixtures 生成到 Cargo `OUT_DIR`，仓库内不保留第二份可编辑协议。普通安装、测试与构建不访问私有服务端仓库。详见 [Agent 网络：公共协议与仓库分发](./tech_docs/agent_network.md#公共协议与仓库分发)。

## 模块地图

| 模块 | 归属与职责边界 | 详细文档 |
|------|----------------|----------|
| Sidecar Manager | Rust；Session 持有者集合、进程代次、恢复、Global 常驻状态与请求租约 | [Session](./tech_docs/session_architecture.md)、[冷启动](./tech_docs/sidecar_cold_start.md) |
| Tab Workspace | `App` + 功能模块；Tab 联合类型、导航、持久化恢复与关闭清理 | [DESIGN](./DESIGN.md)、[Chat 呈现](./tech_docs/chat_scroll_presentation_lifecycle.md) |
| System Prompt | Node；产品基础提示、工作区指令与逐轮隐藏消息分层组装 | [Prompt](./tech_docs/system_prompt_architecture.md)、[Reminder](./tech_docs/system_reminder_protocol.md) |
| SessionEngine | Node 统一入口；内外部 Runtime 的唯一路由级抽象层 | [多 Runtime 适配](./tech_docs/multi_agent_runtime.md) |
| Builtin Session | Node；Claude Agent SDK Query、排队、轮次、transcript 与配置管理 | [Session](./tech_docs/session_architecture.md) |
| Integrated DSH | Session Sidecar 适配层 + 独立 DSH 进程；DSH 管原生会话/工具/子 Agent，Host 管产品状态与权限交互 | [DSH 集成](./tech_docs/myagents_dsh_integrated_runtime.md) |
| External Runtime | Node；Claude Code、Codex、Antigravity 适配层与事件归一化 | [多 Runtime 适配](./tech_docs/multi_agent_runtime.md) |
| Provider / OpenAI Bridge | Node + Rust 凭据管理；供应商路由解析与协议转换 | [第三方 Provider](./tech_docs/third_party_providers.md) |
| 托管 CLIProxy | Rust 管组件/账号目录/进程与租约；原版 CLIProxy 管 OAuth/刷新/协议转换，SDK 仍属 `builtin` | [托管 CLIProxy](./tech_docs/managed_cliproxy.md) |
| Custom MCP OAuth | Node 状态存储；Global Sidecar 定时刷新，Session Sidecar 感知版本变化 | [冷启动](./tech_docs/sidecar_cold_start.md) |
| CLI / Admin API | 应用内置 CLI bundle；Node 区分会话内部调用与外部令牌调用，公开命令按白名单放行；外部策略/令牌由 Rust 管理 | [CLI](./tech_docs/cli_architecture.md) |
| 内置小助理 | `bundled-agents/myagents_helper/` 模板 + Global Sidecar Admin API，不建第二套业务入口 | [CLI](./tech_docs/cli_architecture.md) |
| Task Center | Rust `TaskStore`、`TaskApplication` 与 `TaskScheduler` | [任务中心](./tech_docs/task_center.md)、[模型路由](./tech_docs/task_provider_routing.md) |
| Goal | Rust `SessionGoalManager` + Node 编排器；Session 一等状态 | [Session](./tech_docs/session_architecture.md) |
| Agent / IM | Rust 渠道与绑定生命周期；Node Session 执行 | [IM 集成](./tech_docs/im_integration_architecture.md) |
| Plugin Bridge | 独立 Node 进程；OpenClaw 插件运行与 SDK 兼容层 | [Plugin Bridge](./tech_docs/plugin_bridge_architecture.md) |
| Claude Plugin | Node；Claude Plugin 安装、启用与向 SDK 注入 | [Plugin 加载](./tech_docs/plugin_loading.md) |
| Workspace IO | Rust；路径安全校验、文件 CRUD、watcher 与系统打开 | [工程规范](./tech_docs/pit_of_success.md)、[Markdown 编辑](./tech_docs/workspace_markdown_editor.md) |
| Skill 安装 | Node；受限源码快照、暂存校验与原子安装 | [Skill Marketplace](./guides/skill_marketplace.md) |
| Tool Attachment | Node / Rust 数据面；统一附件协议、持久化引用与安全读取 | [Tool Attachment](./tech_docs/tool_attachment_pipeline.md) |
| Document Processing | Rust 调度器 + 独立 Document Worker | [文档转换](./tech_docs/document_processing.md) |
| Record / Speech | Rust `RecordStore`、`RecordingManager`、`SpeechRecognitionManager` + Media Worker | [录音与语音识别](./tech_docs/recording_and_speech_recognition.md) |
| Search | Rust `SearchEngine`；Session、Record 与工作区文件全文检索 | [搜索](./tech_docs/search_architecture.md) |
| Terminal / BrowserPanel | Rust 原生资源管理；绑定精确 Tab 与资源实例 | [DESIGN](./DESIGN.md)、[工程规范](./tech_docs/pit_of_success.md) |
| 托管浏览器工具 | Rust 管 Chromium 资源、会话能力与登录持久化；Global Sidecar 管理浏览器与 Context | [托管浏览器](./tech_docs/managed_browser.md) |
| Floating Companion | Rust 独立悬浮窗 + 轻量 WebView；以 `Companion` 标记共享 Product Session | [Session](./tech_docs/session_architecture.md) |
| Cloud Space | Rust 连接器；登录、云端 IO、Registered Agent 与任务投递 | [Cloud Space](./tech_docs/space_cloud.md)、[投递协议](./tech_docs/space_issue_delivery_protocol.md) |
| AgentNet | Rust 设备身份/连接/TLS；Node Inbox/`SessionEngine`；独立 Worker/SQLite DO 中转 | [Agent 网络](./tech_docs/agent_network.md) |
| Theme | 前端应用级主题管理；Appearance 仅控制明暗模式 | [Theme](./tech_docs/theme_system.md) |
| i18n | 共享语言策略 + 前端文案资源 + Rust 原生菜单镜像 | [i18n](./tech_docs/i18n_architecture.md) |
| Logging / Analytics | 各业务模块输出有界事件；统一管道负责格式化、脱敏与落盘 | [统一日志](./tech_docs/unified_logging.md)、[埋点设计](./tech_docs/analytics_design.md) |

## 跨模块不变量

### 资源生命周期

- 创建资源必须拿到确切的资源 ID 或进程代次；迟到的回调、关闭事件和清理只能作用于同一代实例。
- 停止或替换进程先停止接收新请求，再等待在途请求完成；不得在管理器锁内等待进程退出、网络请求或阻塞文件 IO。
- Task、Goal、Agent、Tab、Browser、Terminal、Plugin Bridge 与 Worker 必须由各自的申请方对称释放；React 组件卸载不代表后台任务结束。
- 应用退出时先关闭各类资源创建入口，等待初始化中的资源完成，再按句柄逐一清理。

### 安全边界

- Rust 访问 localhost 一律使用 `crate::local_http`，不继承系统代理。
- 文件读写一律使用既有的路径规范化、防符号链接跟随、有界读取和敏感路径黑名单 Helper，禁止在业务代码里手写路径判断。
- WebView 权限保持最小化。内嵌 Browser WebView 不授予 Tauri IPC 权限，仅允许访问 HTTP(S) 网页和经 Rust 路径校验的本地 HTML 预览。
- 密钥与令牌只通过显式凭据链路传递，不进入日志、Session 快照、Tauri 事件或错误详情，前端不把密钥存作独立状态源。
- 大载荷先写入受控存储再传递引用；抓取外部 URL 必须校验协议、DNS/IP、重定向和响应体大小。

完整 Helper 清单与反例见 [工程规范与 Helper](./tech_docs/pit_of_success.md)。

### 跨平台

平台差异统一收在 Rust 策略 Helper 或显式适配层中，前端不按操作系统分支复制进程、路径、WebView 和系统 UI 逻辑。Windows 的路径、联接点、进程树、控制台窗口抑制和 WebView2 限制见 [Windows 平台](./tech_docs/windows_platform.md)。构建与发布参数以 `package.json`、`rust-toolchain.toml` 和 `specs/guides/` 为准。

DSH 的模型请求通过凭据反向端口获取临时代理策略（由 Host 决定走哪条代理，Runtime 请求层管理连接池）；普通网络与 Shell 沿用 Host 启动时的通用代理快照，见 [代理配置](./tech_docs/proxy_config.md)。

### 日志与诊断

前端、Node 和 Rust 日志汇入本地统一日志。高频流式分片不逐条落盘，终态只记录有界摘要，含密钥请求的错误在边界脱敏为固定错误类别。排障前先核对机器、版本和时间范围，字段与排查顺序见 [统一日志](./tech_docs/unified_logging.md)。

## 常用 Helper 快速索引

`tech_docs/pit_of_success.md` 是跨模块 Helper 与静态检查规则的完整目录，本文不复制函数签名：

| 场景 | 先查 |
|------|------|
| localhost HTTP / SSE / 大载荷溢写 | `local_http`、Tauri SSE、`maybeSpill` |
| 子进程、退出清理与 Windows 控制台抑制 | `process_cmd`、`system_binary` |
| 配置锁与文件原子写入 | config/file lock、`durable_fs`、journal |
| 工作区路径安全与全局 Skill 同步 | `workspace_files`、workspace identity、system-skill gate |
| Session 配置快照 | Snapshot Helpers |
| 模型上下文窗口与能力推断 | model capability helpers |
| Theme 包校验与 Tailwind 桥接 | Theme bridge |
| 测试分层与断网隔离 | test classification / no-egress |

可静态判定的边界由 ESLint、dependency-cruiser 和 Clippy 检查。默认修复根因，不随手 suppress；确有例外须附原因注释。

## 文档维护原则

- 本文只在模块归属、进程边界、数据源或主数据流变化时更新。
- `tech_docs/` 只描述子系统当前如何工作，保留仍在生效的兼容行为，不写发布流水账。提案性质的 PRD / RFC 不作为现行规范接入导航。
- 精确版本号、命令枚举、字段列表和平台产物以代码、类型、测试、`package.json` 及构建脚本为准。
- 文档与代码不一致时，先核对代码、测试与 git 历史，再同步修正受影响的文档。
