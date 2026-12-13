# MyAgents — Desktop AI Agent

MyAgents 是内置 Claude Agent SDK 与 Integrated DSH、支持外部 CLI 的桌面 AI Agent，采用 Apache-2.0 许可。严禁提交密钥、令牌或用户隐私数据。

## 文档分工与查询顺序

根目录 `AGENTS.md` 是本文件的符号链接。只保留跨任务、难从局部代码推断且出错代价高的约定和文档入口。

- API、版本、脚本和静态规则以源码、类型、测试、工具配置及 `package.json` 为准。
- 模块归属与数据流查 `specs/ARCHITECTURE.md`，子系统约束查 `specs/tech_docs/`，界面规范查 `specs/DESIGN.md` 及其页面索引。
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
| `src/server/plugin-bridge/`、`src/cli/` | 独立 OpenClaw 桥进程与 `myagents` CLI。用户目录下的 `~/.myagents/bin/` 只放启动脚本 |
| `src-tauri/document-worker/`、`src-tauri/media-worker/` | 独立计算进程，由宿主管理队列和持久化 |
| `src-tauri/src/agent_network/`、`src/server/agent-network/` | AgentNet 客户端。Rust 管理设备身份和连接，Node 对接 Inbox 和 `SessionEngine` |
| `bundled-agents/myagents_helper/`、`bundled-workspaces/` | 内置小助理及只读工作区模板，模板更新不覆盖用户副本 |
| `bundled-skills/`、`bundled-guides/` | 内置技能和使用指南 |

安装版为 Sidecar、Plugin Bridge、MCP Server 和 CLI 提供内置 Node。版本见 `scripts/node-runtime.json`，各入口的查找与回退策略见下表「内置 Node」。

## 核心架构约定

### 状态归属与职责边界

区分用户期望的默认配置、Session 持有的配置快照、进程实际生效状态和界面展示。执行结果不能自行改写上游配置。用户操作涉及多层时，走各自已有的写入入口。

改动前确认**谁创建、谁持久化、谁能改、谁释放、并发时谁为准**。跨进程判断优先复用 `src/shared/`，跨语言等无法共用的实现补双向一致性测试。

### Session、Sidecar 与 Tab

- 每个 Session 同时最多一个 Session Sidecar，也可没有活跃进程。Tab、Task、Agent 等通过 owner token 共享进程，各自对称释放。关闭一个 Tab 不代表后台任务结束。是否新建以 Rust `SidecarManager` 锁内的 `ensure` 结果为准，前端不猜端口或进程状态。
- 按请求归属选 API。Chat 的会话请求用 `useTabState()` 或 `useTabApi()` 提供的 `apiGet` / `apiPost` 等。修改已打开会话的配置快照须带 Tab owner 发给对应 Session Sidecar，仅写 Global 会漏掉活跃绑定。全局模型目录等请求仍走 Global API。
- Agent 默认值用于新对话。会话已有 `configSnapshotAt` 时按自身快照恢复，缺失字段不回填当前 Agent 默认值。MCP 实际可用范围还受全局开关和服务定义约束。

### 通信分为控制面和大载荷数据面

- WebView 与 Sidecar 的控制面 HTTP / SSE 经 Rust 转发（`invoke → reqwest → Sidecar`）。Rust 访问 localhost 使用 `crate::local_http`，避免继承系统代理。
- 仅已登记的大载荷端点（`/refs/:id`、`/api/attachment/tool/*`）允许 WebView 直连，须同时满足 CORS、CSP、大小限制和路径安全约束。
- 新增 Sidecar → Renderer SSE 事件须按载荷类型登记到 `src/renderer/api/SseConnection.ts` 白名单，否则前端不会订阅。会话级事件携带并校验 `sessionId`。

### Runtime 分流只有一个入口

会话操作统一走 `src/server/session-engine/`，由 selector 选择适配层。路由处理器不自行分流。区分 Agent 的 `runtimePreference` 和会话的 `runtimeBinding`，托管 Codex 与系统 Codex CLI 不可混用。执行结果以适配层终态为准，`idle` 只表示当前没有活跃轮次。

### 持久化数据源

- 定时自动化以 Rust `TaskStore` 为唯一数据源，创建、状态流转和运行编排走 `TaskApplication`。Cron 仅作兼容入口，启动迁移只读旧数据。
- 配置变更须在锁内重读磁盘、合并并写回，再刷新前端状态。禁止用旧 React 状态覆盖磁盘。前端写 `config.json` 用 `withConfigLock`（跨进程约定见 `specs/tech_docs/pit_of_success.md#withconfiglock`），写 `projects.json` 用 `withProjectsLock`。
- 前端改 Agent 默认值复用 `agentConfigService.ts`。需要同时传入 Agent 和 Project 两份变更时用 `patchAgentProjectConfig`，避免分开提交造成镜像不一致。
- 前端工作区文件 IO 走 `useWorkspaceFileService(workspacePath)` 与 Rust `cmd_workspace_*`，不依赖 Sidecar。

### 静态检查优先于口头约束

静态边界见 `eslint.config.js`、`.dependency-cruiser.cjs`、`src-tauri/clippy.toml`。优先修复根因，确需豁免时注释原因。通用 Helper、代码注释与 lint 提示统一引用 `specs/tech_docs/pit_of_success.md` 对应章节。

## 按任务加载文档

方案设计、重构、跨模块或进程改动、修改 Sidecar / Session / pre-warm、新增通信方式 / Runtime / MCP / Channel 或归属不明时，先读 `specs/ARCHITECTURE.md` 的「项目定位」「全景架构」「核心抽象」及相关章节。

下表按实际改动选择，可同时命中多项。只读相关章节和相邻源码。

| 任务范围 | 必读文档 |
|----------|----------|
| 通用 Helper、文件 IO、静态检查、跨语言边界、测试分层 | `specs/tech_docs/pit_of_success.md` |
| Sidecar 冷启动与 pre-warm | `specs/tech_docs/sidecar_cold_start.md` |
| Session 生命周期、Tab 请求归属、配置快照、工作 Agent、Inbox 与跨会话协作 | `specs/tech_docs/session_architecture.md`。读写或回放 transcript 再读 `specs/tech_docs/session_transcript_v2.md` |
| 系统提示词组装、场景 Prompt、工作区指令注入 | `specs/tech_docs/system_prompt_architecture.md`。逐轮隐藏消息再读 `specs/tech_docs/system_reminder_protocol.md` |
| Agent Runtime、托管 Codex 与外部 CLI | `specs/tech_docs/multi_agent_runtime.md`。Integrated DSH 再读 `specs/tech_docs/myagents_dsh_integrated_runtime.md` |
| Task / Thought / Goal / Cron | `specs/tech_docs/task_center.md`。涉及模型路由再读 `specs/tech_docs/task_provider_routing.md` |
| Cloud Space、Space Issue、Registered Agent | `specs/tech_docs/space_cloud.md`。云端 API、鉴权或配额另查 MyAgents_space 仓库的 `specs/ARCHITECTURE.md` |
| Space Issue 投递与 Prompt 协议 | 另查 `specs/tech_docs/space_issue_delivery_protocol.md` 和 `specs/tech_docs/system_reminder_protocol.md` |
| 跨设备 AgentNet、设备身份、连接、协议更新 | `specs/tech_docs/agent_network.md`。协议源码在 MyAgents-Agenthub，本仓库导入锁定产物并核对 Rust 绑定。会话投递另读 Session 文档 |
| IM 渠道 / Agent 助理主对话 / Team AI | `specs/tech_docs/im_integration_architecture.md` |
| Plugin Bridge / OpenClaw / SDK shim | `specs/tech_docs/plugin_bridge_architecture.md` |
| Claude Plugin 加载与安装 | `specs/tech_docs/plugin_loading.md` |
| Claude Agent SDK 权限 Hook | `specs/tech_docs/sdk_canUseTool_guide.md` |
| 自定义进程内 MCP 工具 | `specs/tech_docs/sdk_custom_tools_guide.md` |
| `myagents` CLI、Admin API、内置小助理、System Skill | `specs/tech_docs/cli_architecture.md` |
| Cuse 桌面操作 Skill 打包与集成 | `specs/tech_docs/cuse_bundle.md` |
| 本地文档转换 / AnyDoc / OCR / Document Worker | `specs/tech_docs/document_processing.md` |
| Record / 桌面录音 / 本地语音转写 / Media Worker | `specs/tech_docs/recording_and_speech_recognition.md` |
| 前端视觉、布局、交互、字号 | 从 `specs/DESIGN.md` 第 1 节定位对应页面规范。主题工作再读 `specs/tech_docs/theme_system.md` |
| Chat 滚动与窗口呈现 | `specs/tech_docs/chat_scroll_presentation_lifecycle.md` |
| React 状态、Effect 与引用稳定性 | `specs/tech_docs/react_stability_rules.md` |
| Tool Attachment / 富媒体 / 外部 URL 读取 | `specs/tech_docs/tool_attachment_pipeline.md` |
| 工作区 Markdown 编辑、预览与保存 | `specs/tech_docs/workspace_markdown_editor.md` |
| 托管浏览器工具、登录持久化、MCP 重连 | `specs/tech_docs/managed_browser.md`（区别于 UI BrowserPanel 与普通 Playwright preset） |
| Windows 路径、进程 / CSP / WebView2 | `specs/tech_docs/windows_platform.md`。按需追加 `specs/tech_docs/windows_ai_review_traps.md` 或 `specs/tech_docs/windows_cross_platform_review.md` |
| 内置 Node、npm 与运行时查找 | `specs/tech_docs/bundled_node.md` |
| 第三方 Provider | `specs/tech_docs/third_party_providers.md` |
| 托管 CLIProxy | `specs/tech_docs/managed_cliproxy.md` |
| 网络代理 | `specs/tech_docs/proxy_config.md` |
| 搜索 | `specs/tech_docs/search_architecture.md` |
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
