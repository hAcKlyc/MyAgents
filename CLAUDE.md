# MyAgents — Desktop AI Agent

内置 Claude Agent SDK 与 Integrated DSH，并支持外部 Runtime 的桌面端通用 Agent 产品。开源（AGPL-3.0-only）并提供商业授权；提交遵循 Conventional Commits；严禁提交密钥、令牌或用户隐私数据。

## 文档分工与查询顺序

本文件只放跨任务常用、难以就近推断、违反代价高的核心约定与文档入口，不重复收录代码、lint、测试或子模块文档中已有的细则。

发生冲突时按以下优先级核实并修正过期文档：

1. **当前实现**（API、版本、脚本、文件名、静态规则）：以代码、类型、测试、lint 配置和 `package.json` 为准。
2. **模块边界与主数据流**：以 `specs/ARCHITECTURE.md` 为准。
3. **子系统规则与常用 Helper**：以对应的 `specs/tech_docs/` 文档为准。
4. **历史背景**：PRD / RFC、issue 与 CHANGELOG 仅说明动机，不代表现行规范。

## 开发方式

1. 动工前先确认改动涉及的模块、进程边界与数据源，只按需加载下文「按任务加载文档」中命中的文档。
2. 用 `rg` 搜索同类实现、调用方和既有 Helper，沿既有路径扩展，不为单点需求另造抽象。
3. 对接外部 SDK 或插件前先核对已安装版本的源码与类型定义；涉及 Claude Agent SDK 时至少检查 `node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts`、`sdk-tools.d.ts` 及官方文档，不凭记忆猜接口。
4. 先修模块归属和作用域错位，再考虑加缓存、标记位、重试或包装层。优先保证清晰的体验、正确的架构和更少的抽象概念，不为了最小 diff 打补丁。
5. 需要新增通信模式、状态管理方或进程类型时，先与用户确认方案。

## 项目地图

| 区域 | 技术与职责 |
|------|------------|
| `src/renderer/` | React 19 + TypeScript + Vite + TailwindCSS 桌面 WebView UI |
| `src/server/` | Node.js v24 Sidecar（Global Sidecar + 每活跃 Session 独立进程）；`SessionEngine` 与各 Runtime 适配层 |
| `src/server/plugin-bridge/` | 独立 Node 进程；OpenClaw Plugin Bridge |
| `src/cli/` | `myagents` CLI 源码；业务 bundle 随应用发布，`~/.myagents/bin/` 仅放薄启动脚本 |
| `src/shared/` | renderer / server 共用的纯类型与纯逻辑 |
| `src-tauri/` | Tauri v2 Rust 壳、进程与持久化管理、HTTP/SSE 代理、工作区文件 IO |
| `src-tauri/document-worker/` | 独立 Rust 文档转换 Worker（单次计算，无队列与持久化） |
| `src-tauri/media-worker/`、`src-tauri/media-worker-protocol/` | 独立 Rust 音频推理 Worker 与共享协议（单次计算，无队列与持久化） |
| `src-tauri/src/agent_network/`、`src/server/agent-network/` | AgentNet（跨设备 Agent 网络）客户端：Rust 负责设备身份、连接与 TLS，Node 适配到 Inbox / `SessionEngine`；中转服务在 `MyAgents-Agenthub`，官方组合在私有 `MyAgents_AgentNet` |
| `vendor/agent-network-protocol/`、`src-tauri/agent-network-protocol/` | 锁定版本的 AgentNet 协议包及 Rust 绑定；协议源码不在本仓库，更新见 `specs/tech_docs/agent_network.md` |
| `bundled-agents/myagents_helper/` | 内置 MA 小助理 |
| `bundled-workspaces/` | 随应用发布的只读工作区模板源码（不会覆盖已复制的用户工作区） |
| `bundled-skills/`、`bundled-guides/` | 内置 Skills、产品用法文档与外部 CLI 指南 |
| `specs/` | 架构文档、设计规范、子系统技术文档与构建发布指南 |

Sidecar、Plugin Bridge、MCP Server 与 CLI 共用应用内置的 Node.js v24，不依赖用户本机 Node。

## 核心架构约定

### 状态归属与职责边界

先分清数据的归属与阶段：配置期望值（`config.json`）、会话创建时锁定的运行身份（Session snapshot）、当前进程实际状态和前端展示状态各自独立，不能互相覆盖。

执行层后产生的数据不能反过来改写上游产品状态；状态修改一律走对应模块的既有入口。跨进程或跨语言共用同一判断逻辑时，优先抽到 `src/shared/`，无法共用则补双向一致性测试。改动前确认五件事：**谁创建、谁持久化、谁能改、谁释放、并发时谁为准**。

### Session、Sidecar 与 Tab

- `Session : Session Sidecar = 1 : 0..1`。持久化 Session 可以没有活跃进程；Tab、Companion、Task、Goal、BackgroundCompletion、Agent 通过持有标记（owner token）共享同一 Sidecar，全部释放后才停进程。
- 每个 Chat Tab 独立隔离。Tab 内请求必须走 `useTabState()` 提供的 `apiGet` / `apiPost`，不能误发到 Global Sidecar。
- 已有 Session 保持自己的 Runtime 与 MCP 配置。Sidecar 是否新建只由 Rust `SidecarManager` 锁内的 `ensure` 结果决定，前端不能靠端口探测或本地缓存猜测。

### 通信分为控制面和大载荷数据面

- 前端与 Sidecar 的控制面 HTTP / SSE 必须经 Rust 转发：`invoke → reqwest → Sidecar`；Rust 侧访问 localhost 必须用 `crate::local_http`。
- 仅已登记的大载荷端点（`/refs/:id`、`/api/attachment/tool/*`）允许 WebView 直接 fetch，且必须同时满足 CORS、CSP、大小限制和路径安全约束，不可扩展到普通 API。
- 新增 Sidecar → 前端 SSE JSON 事件时，必须同步加入 `src/renderer/api/SseConnection.ts` 白名单，否则前端会静默丢弃。

### Runtime 分流只有一个入口

Claude Agent SDK（`builtin`）、Integrated DSH 与 Claude Code / Codex / Antigravity 等外部 Runtime 的会话操作，统一经过 `src/server/session-engine/` 入口并由 selector 选择适配层。Route handler 不得自行写 Runtime 分支；“等待 idle”不等于执行成功，终态必须读取对应适配层的真实结果。

### 持久化数据源

- 定时自动化以 Rust `TaskStore` 为唯一数据源；Cron 仅作兼容入口，旧数据只在启动迁移时只读。
- `config.json` 写盘前必须在锁内重读磁盘并合并（见 `specs/tech_docs/pit_of_success.md#withconfiglock`），不能用可能过期的 React state 直接覆盖；写盘后再刷新前端状态。
- 工作区文件 IO 归属 Rust / Tauri 层，统一走 `cmd_workspace_*` 与 `useWorkspaceFileService(workspacePath)`，不依赖 Sidecar。

### 静态检查优先于口头约束

`eslint.config.js`、`.dependency-cruiser.cjs`、`src-tauri/clippy.toml` 负责能静态判定的边界。默认修复根因，不随手 suppress；确有合理例外须附原因注释。完整的通用 Helper 与规则索引见 `specs/tech_docs/pit_of_success.md`，代码注释与 lint 提示统一指向该文档锚点。

## 按任务加载文档

涉及以下情况时，先读 `specs/ARCHITECTURE.md`（先看「项目定位 / 全景架构 / 核心抽象」，再看命中章节）：方案设计或重构、跨模块/跨进程改动、修改 Sidecar / Session / pre-warm、新增通信方式 / Runtime / MCP / Channel，或不确定代码应落在哪条路径。

以下按任务范围补充对应模块文档（与上条可叠加，只读命中项和相邻源码）：

| 任务范围 | 必读文档 |
|----------|----------|
| 通用 Helper、静态检查、跨语言边界、测试分层 | `specs/tech_docs/pit_of_success.md` |
| Sidecar 冷启动与 pre-warm | `specs/tech_docs/sidecar_cold_start.md` |
| Session 生命周期、配置快照、工作 Agent、Inbox 与跨会话协作 | `specs/tech_docs/session_architecture.md`；transcript 读写与回放再读 `specs/tech_docs/session_transcript_v2.md` |
| 系统提示词组装、场景 Prompt、工作区指令注入 | `specs/tech_docs/system_prompt_architecture.md`；逐轮隐藏消息再读 `specs/tech_docs/system_reminder_protocol.md` |
| Agent Runtime（多 Runtime 与外部 CLI） | `specs/tech_docs/multi_agent_runtime.md`；Integrated DSH 再读 `specs/tech_docs/myagents_dsh_integrated_runtime.md` |
| Task / Thought / Goal / Cron 与模型路由 | `specs/tech_docs/task_center.md`、`specs/tech_docs/task_provider_routing.md` |
| Cloud Space / Space Issue / Registered Agent | `specs/tech_docs/space_cloud.md`；涉及云端 API/鉴权/配额再读 `../MyAgents_space/specs/ARCHITECTURE.md` |
| Space Issue 投递与 Prompt 协议 | `specs/tech_docs/space_issue_delivery_protocol.md`、`specs/tech_docs/space_cloud.md`、`specs/tech_docs/system_reminder_protocol.md` |
| 跨设备 AgentNet、设备身份/连接、协议包更新 | `specs/tech_docs/agent_network.md`；涉及 Session 投递再读 `specs/tech_docs/session_architecture.md` |
| IM 渠道 / Agent 助理主对话 / Team AI | `specs/tech_docs/im_integration_architecture.md` |
| Plugin Bridge / OpenClaw / SDK shim | `specs/tech_docs/plugin_bridge_architecture.md` |
| Claude Plugin 加载与安装 | `specs/tech_docs/plugin_loading.md` |
| SDK 权限 Hook / 自定义进程内 MCP 工具 | `specs/tech_docs/sdk_canUseTool_guide.md`、`specs/tech_docs/sdk_custom_tools_guide.md` |
| `myagents` CLI、Admin API、内置小助理、System Skill | `specs/tech_docs/cli_architecture.md` |
| Cuse 桌面操作 Skill 打包与集成 | `specs/tech_docs/cuse_bundle.md` |
| 本地文档转换 / AnyDoc / OCR / Document Worker | `specs/tech_docs/document_processing.md` |
| Record / 桌面录音 / 本地语音转写 / Media Worker | `specs/tech_docs/recording_and_speech_recognition.md` |
| 前端视觉、布局、交互、字号 | `specs/DESIGN.md` 与 `specs/design/` 对应文档；主题工作再读 `specs/tech_docs/theme_system.md` |
| Chat 滚动与窗口呈现 / React 状态稳定性 | `specs/tech_docs/chat_scroll_presentation_lifecycle.md`、`specs/tech_docs/react_stability_rules.md` |
| Tool Attachment / 富媒体 / 外部 URL 读取 | `specs/tech_docs/tool_attachment_pipeline.md` |
| 工作区 Markdown 编辑、预览与保存 | `specs/tech_docs/workspace_markdown_editor.md`；通用文件 IO 查 `specs/tech_docs/pit_of_success.md` |
| 托管浏览器工具、登录持久化、MCP 重连 | `specs/tech_docs/managed_browser.md`（区别于 UI BrowserPanel 与普通 Playwright preset） |
| Windows 路径、进程 / CSP / WebView2 | `specs/tech_docs/windows_platform.md`；按需追加 `specs/tech_docs/windows_ai_review_traps.md` 或 `specs/tech_docs/windows_cross_platform_review.md` |
| 内置 Node / 第三方 Provider / 托管 CLIProxy / 网络代理 | `specs/tech_docs/bundled_node.md`、`specs/tech_docs/third_party_providers.md`、`specs/tech_docs/managed_cliproxy.md`、`specs/tech_docs/proxy_config.md` |
| 搜索 / 国际化 / 埋点 / 统一日志 | `specs/tech_docs/search_architecture.md`、`specs/tech_docs/i18n_architecture.md`、`specs/tech_docs/analytics_design.md`、`specs/tech_docs/unified_logging.md` |
| setup / build / 构建资源准备与 DSH 集成来源 | `specs/tech_docs/build_resource_preparation.md`（更新 `MyAgents-dsh` 本身须先切到该仓库按其开发集成指南构建 handoff） |
| 自动更新与各平台发布 | `specs/tech_docs/auto_update.md` 与 `specs/guides/` 下对应平台指南 |

## 验证与排障

- 改动后运行与影响面匹配的最小确定性检查（命令以 `package.json`、`vitest.config.ts` 和 Rust workspace 为准）；修 Bug 须补回归测试，纯文档改动不要求代码测试。
- 默认测试不得依赖外网、真实密钥或真实用户目录（允许本地 loopback 服务）；真实 Provider / SDK smoke 测试只在显式运行 `test:credentialed` 时执行。
- 排障先看用户提供的日志，按机器与时间定位；未指定来源时查本机对应日期日志（路径与字段见 `specs/tech_docs/unified_logging.md`）。

## Git 与共享工作区

- 共享工作区可能有其他人的未提交改动。动工和交付前都先看 `git status`，只改任务涉及的文件，不回滚或误清他人的改动。
- 提交时显式列出文件，禁止用 `git add -A`、`git add .` 或 `git add -f`。不把 `.gitignore` 忽略的 `specs/prd/`、`specs/research/` 草稿纳入 Git。
- 不在 `main` 分支直接提交；合并、发布、打 tag 等动作须经用户明确授权。
- Commit 须使用 Conventional Commits 标题，并附说明改动原因与取舍的非空 body（`git commit -m "<subject>" -m "<reason>"`）。
- Rust 工具链版本以根目录 `rust-toolchain.toml` 为准，避免浮动工具链引入无关格式化 diff。
