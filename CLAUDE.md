# MyAgents — Desktop AI Agent

MyAgents 是以本地工作区为中心的桌面 AI Agent 应用（Apache-2.0）。桌面、IM 渠道和自动化任务共用一套会话执行机制。严禁提交密钥、令牌或用户隐私数据。

## 先分清操作对象

- **工作区**。Project 管理主目录、关联目录和用途，通过 `Project.agentId` 关联 Agent。Agent 提供新对话默认配置和渠道设置。已知归属以稳定 ID 为准，路径可变。
- **会话与角色**。一个工作区可有多个 Session。工作 Agent 是在独立会话中执行的专家预设。内置小助理在专用工作区提供产品支持。
- **模式与历史**。项目工作区、Agent 助理、Team AI 是三种工作区模式。Agent 助理和 Team AI 复用主对话与心跳。仅 Agent 助理的桌面主对话与已绑定私聊共享上下文。Team AI 主对话独立于所有渠道，模式切换时核对主指针和任务回报的角色归属。从群聊、Team AI 或独立私聊调用 `myagents` 读历史时，按聊天绑定和委派来源限权，不能凭工作区相同放行。
- **记录与工作**。Record 保存文字或录音。Task 持久跟踪任务并支持调度。Session Goal 在会话内持续推进目标。Space Goal 在协作空间组织 Issue。

## 文档分工与查询顺序

根目录 `AGENTS.md` 是本文件的符号链接。常驻内容只保留跨任务且易误判的关键约定与文档入口。

- API、版本、脚本和静态规则以源码、类型、测试、工具配置及 `package.json` 为准。
- 术语与归属不明时查 `specs/ARCHITECTURE.md`「核心术语约定」和「模块地图」。子系统与界面规范按任务索引定位。
- PRD、RFC、issue 和 CHANGELOG 提供背景。发现冲突先核实当前行为与设计约束，再修正过期说明。

## 开发方式

1. 先确认涉及的模块、进程和数据归属，按任务索引查阅相关章节。用 `rg` 查同类实现、调用方和既有 Helper。
2. 先解决职责或作用域错位，避免为单点需求另加抽象、缓存、标记或重试。新增通信模式、状态管理方或进程类型前，先与用户确认方案。
3. 对接外部 SDK 或插件先核对已安装版本的源码和类型。涉及 Claude Agent SDK 时至少检查 `node_modules/@anthropic-ai/claude-agent-sdk/` 下的 `sdk.d.ts`、`sdk-tools.d.ts` 及官方文档。

## 项目地图

| 目录 | 职责 |
| --- | --- |
| `src/renderer/` | React / TypeScript 桌面 WebView，负责展示与交互 |
| `src-tauri/` | Rust / Tauri 壳，负责进程、持久化、系统 IO 和 HTTP/SSE 代理 |
| `src/server/` | Global 与 Session Sidecar、`SessionEngine` 及 Runtime 适配层 |
| `src/shared/` | renderer 与 server 共享的纯类型和逻辑 |
| `src/server/plugin-bridge/`、`src/cli/` | 独立 OpenClaw 桥进程与产品 CLI。`~/.myagents/bin/` 只放启动脚本 |
| `src-tauri/document-worker/`、`src-tauri/media-worker/` | 独立计算进程，由宿主管理队列和持久化 |
| `src-tauri/src/agent_network/`、`src/server/agent-network/` | AgentNet 客户端。Rust 管理设备身份和连接，Node 对接 Inbox 和 `SessionEngine` |
| `bundled-agents/myagents_helper/`、`bundled-workspaces/` | 内置小助理及只读工作区模板，模板更新不覆盖用户副本 |
| `bundled-skills/`、`bundled-guides/` | 内置技能和使用指南。核对面向用户的产品说明见 `bundled-skills/myagents-docs/` |

## 核心架构约定

### 状态归属与职责边界

区分默认配置、会话快照、进程生效状态与界面展示。按各层入口写入，执行结果不能自行改写上游配置。

改动前确认**谁创建、谁持久化、谁能改、谁释放、并发时谁为准**。跨进程判断优先复用 `src/shared/`，跨语言等无法共用的实现补双向一致性测试。

### Session、Sidecar 与 Tab

- Tab 承载视图。用产品 Session ID 路由和持久化，用 Runtime 的 session/thread ID 续接原生上下文。
- 每个 Session 同时最多一个 Session Sidecar，也可没有活跃进程。Tab、Task、Agent 等按 owner token 分别持有和释放，关闭 Tab 不代表后台工作结束。是否新建由 Rust `SidecarManager` 锁内的 `ensure` 决定，前端不猜端口或进程状态。
- 按请求归属选 API。Chat 的会话请求用 `useTabState()` 或 `useTabApi()` 提供的 `apiGet` / `apiPost` 等。修改已打开会话的配置快照须带 Tab owner 发给对应 Session Sidecar，仅写 Global 会漏掉活跃绑定。全局模型目录等请求仍走 Global API。
- 工作区会话优先按 `projectId` 归组。恢复、重试与 Fork 沿用来源会话的主目录和关联目录快照。有 `configSnapshotAt` 时，缺失字段不回填当前 Agent 默认值。MCP 实际可用范围还受全局开关和服务定义约束。

### 通信分为控制面和大载荷数据面

- WebView 与 Sidecar 的控制面 HTTP / SSE 经 Rust 转发（`invoke → reqwest → Sidecar`）。Rust 访问 localhost 使用 `crate::local_http`，避免继承系统代理。
- WebView 直连 Sidecar 限于架构文档「控制面与大载荷数据面」登记的端点，须同时满足 CORS、CSP、大小限制和路径安全约束。
- 新增 Sidecar → Renderer SSE 事件须按载荷类型登记到 `src/renderer/api/SseConnection.ts` 白名单，否则前端不会订阅。会话级事件携带并校验 `sessionId`。

### Runtime 分流只有一个入口

应用可调用系统 CLI 执行会话，外部程序也可调用 `myagents` 操作应用。先分清调用方向。

会话执行、控制与运行态读取统一走 `src/server/session-engine/`，由 selector 选择适配层。路由处理器不自行分流。区分 Agent 的 `runtimePreference` 和会话的 `runtimeBinding`，托管 Codex 与系统 Codex CLI 不可混用。投递接纳、轮次完成和结果送达分别确认。执行成败看适配层终态，`idle` 只表示当前没有活跃轮次。

### 持久化数据源

- 自动化任务以 Rust `TaskStore` 为唯一数据源，`TaskApplication` 编排创建、状态流转与运行，调度器管理执行轮次。Cron 仅作兼容入口，启动迁移只读旧数据。
- 锁内重读磁盘、合并并写回配置，再刷新前端，禁止用旧 React 状态覆盖磁盘。前端写 `config.json` 用 `withConfigLock`（跨进程约定见 `specs/tech_docs/pit_of_success.md#withconfiglock`），写 `projects.json` 用 `withProjectsLock`。
- 前端改 Agent 默认值用 `agentConfigService.ts`，联动 Project 镜像时用 `patchAgentProjectConfig`。
- 前端工作区文件 IO 走 `useWorkspaceFileService(workspacePath)` 与 Rust `cmd_workspace_*`，不依赖 Sidecar。

### 静态检查优先于口头约束

静态边界见 `eslint.config.js`、`.dependency-cruiser.cjs`、`src-tauri/clippy.toml`。优先修复根因，确需豁免时注释原因。通用 Helper、代码注释与 lint 提示统一引用 `specs/tech_docs/pit_of_success.md` 对应章节。

## 按任务加载文档

按改动范围组合查阅下表，只读相关章节和相邻源码。设计、重构、跨模块或进程改动、改 Sidecar / Session / pre-warm、新增通信方式 / Runtime / MCP / Channel 时，先看 `specs/ARCHITECTURE.md`「全景架构」，沿对应「主数据流」核对相关「核心抽象」。

| 任务范围 | 必读文档 |
|----------|----------|
| 工作区与 Agent 身份、通用 Helper、文件 IO、静态检查、跨语言边界、测试分层 | `specs/tech_docs/pit_of_success.md` |
| Sidecar 冷启动与 pre-warm | `specs/tech_docs/sidecar_cold_start.md` |
| Session 生命周期、Tab 请求归属、目录与配置快照、工作 Agent、Inbox 与跨会话协作、会话 Goal | `specs/tech_docs/session_architecture.md`。读写或回放 transcript 再读 `specs/tech_docs/session_transcript_v2.md` |
| 系统提示词组装、场景 Prompt、工作区指令注入 | `specs/tech_docs/system_prompt_architecture.md`。逐轮隐藏消息再读 `specs/tech_docs/system_reminder_protocol.md` |
| 会话 Runtime（Claude Agent SDK、托管 Codex、系统 CLI 等） | `specs/tech_docs/multi_agent_runtime.md`。Integrated DSH 再读 `specs/tech_docs/myagents_dsh_integrated_runtime.md` |
| Task、Cron、任务通知、记忆维护调度、Record 存储与任务关联、Thought 兼容 | `specs/tech_docs/task_center.md`。涉及模型路由再读 `specs/tech_docs/task_provider_routing.md` |
| Cloud Space、Space Goal、Issue、Registered Agent | `specs/tech_docs/space_cloud.md`。云端 API、鉴权或配额另查 MyAgents_space 仓库的 `specs/ARCHITECTURE.md` |
| Space Issue 投递与 Prompt 协议 | 另查 `specs/tech_docs/space_issue_delivery_protocol.md` 和 `specs/tech_docs/system_reminder_protocol.md` |
| AgentNet 跨设备协作与历史读取、设备身份、连接与协议 | `specs/tech_docs/agent_network.md`。协议源码在 MyAgents-Agenthub，本仓库导入锁定产物并核对 Rust 绑定。会话投递另读 Session 文档 |
| IM 渠道、Agent 模式与主对话、私聊绑定、心跳、Team AI | `specs/tech_docs/im_integration_architecture.md` |
| Plugin Bridge / OpenClaw / SDK shim | `specs/tech_docs/plugin_bridge_architecture.md` |
| Claude Plugin 加载与安装 | `specs/tech_docs/plugin_loading.md` |
| Claude Agent SDK 权限 Hook | `specs/tech_docs/sdk_canUseTool_guide.md` |
| 自定义进程内 MCP 工具 | `specs/tech_docs/sdk_custom_tools_guide.md` |
| 会话内或外部调用 `myagents` CLI、Admin API、历史读取权限、内置小助理、系统技能 | `specs/tech_docs/cli_architecture.md` |
| Cuse 桌面操作 Skill 打包与集成 | `specs/tech_docs/cuse_bundle.md` |
| 本地文档转换 / AnyDoc / OCR / Document Worker | `specs/tech_docs/document_processing.md` |
| 音频 Record、录音、语音转写、Media Worker | `specs/tech_docs/recording_and_speech_recognition.md` |
| 前端视觉、布局、交互、字号 | 从 `specs/DESIGN.md` 第 1 节定位对应页面规范。主题工作再读 `specs/tech_docs/theme_system.md` |
| Chat 滚动与窗口呈现 | `specs/tech_docs/chat_scroll_presentation_lifecycle.md` |
| React 状态、Effect 与引用稳定性 | `specs/tech_docs/react_stability_rules.md` |
| Tool Attachment / 富媒体 / 外部 URL 读取 | `specs/tech_docs/tool_attachment_pipeline.md` |
| 工作区 Markdown 编辑、预览与保存 | `specs/tech_docs/workspace_markdown_editor.md` |
| 托管浏览器工具、登录持久化、MCP 重连 | `specs/tech_docs/managed_browser.md`（区别于 UI BrowserPanel 与普通 Playwright preset） |
| Windows 路径、进程 / CSP / WebView2 | `specs/tech_docs/windows_platform.md`。按需追加 `specs/tech_docs/windows_ai_review_traps.md` 或 `specs/tech_docs/windows_cross_platform_review.md` |
| 内置 Node、npm、各进程的查找与回退 | `specs/tech_docs/bundled_node.md` |
| 第三方 Provider | `specs/tech_docs/third_party_providers.md` |
| 网络代理 | `specs/tech_docs/proxy_config.md` |
| 桌面搜索、会话历史检索与索引 | `specs/tech_docs/search_architecture.md` |
| 国际化 | `specs/tech_docs/i18n_architecture.md` |
| 埋点 | `specs/tech_docs/analytics_design.md` |
| 统一日志 | `specs/tech_docs/unified_logging.md` |
| setup、构建资源与 DSH 集成 | `specs/tech_docs/build_resource_preparation.md`（更新 `MyAgents-dsh` 本身须先切到该仓库按其开发集成指南构建 handoff） |
| 自动更新 | `specs/tech_docs/auto_update.md` |
| 各平台构建与发布 | 按 `specs/guides/build_and_release_guide.md` 的平台索引查阅 |

## 验证与排障

- 按影响范围运行最小确定性检查，命令查 `package.json`、`vitest.config.ts` 和 Rust workspace。修 Bug 补回归测试。纯文档无需代码测试，更新本文件或所引规范后运行 `npm run verify:agent-docs`。
- 默认测试不得依赖外网、真实密钥或真实用户目录（允许本地 loopback 服务）。真实 Provider / SDK smoke 测试只在显式运行 `test:credentialed` 时执行。
- 排障先看用户提供的日志，核对机器、版本和时间范围。未指定来源时按「统一日志」查本机对应日期的日志。

## Git 与共享工作区

- 共享工作区可能有其他人的未提交改动。动工和交付前都先看 `git status`，只改任务涉及的文件，不回滚或误清他人的改动。
- 提交时显式列出文件，禁止用 `git add -A`、`git add .` 或 `git add -f`。不把 `.gitignore` 忽略的 `specs/prd/`、`specs/research/` 草稿纳入 Git。
- 不在 `main` 分支直接提交。合并、发布、打 tag 等动作须经用户明确授权。
- Commit 须使用 Conventional Commits 标题，并附说明改动原因与取舍的非空 body（`git commit -m "<subject>" -m "<reason>"`）。
- Rust 工具链版本以根目录 `rust-toolchain.toml` 为准，避免浮动工具链引入无关格式化 diff。
