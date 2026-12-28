# 统一日志系统（Unified Logging）

## 概述

MyAgents 通过统一日志系统汇聚三端日志：

- **React**：前端 `console.log / warn / error / debug`；
- **NODE**：Node.js Sidecar 后端日志；
- **Rust**：Tauri 原生层日志。

`frontendLogger` 维护窗口级界面日志缓冲，`TabProvider` 接入 Session SSE 日志，`UnifiedLogsPanel` 负责展示。Node 与 Rust 各自直接落盘，React 日志经批量接口交给 Global Sidecar 写入。

## 架构与持久化

```text
┌─────────────────────────────────────────────────────────────┐
│                Renderer 窗口诊断日志缓冲                    │
│                                                             │
│  React console ──► frontendLogger ──► 有界 UI 缓冲          │
│                           └─► 批量 ──► /api/unified-log      │
│                                                             │
│  Node 日志 ──► TabProvider SSE chat:log ──► 同一 UI 缓冲     │
│                (服务端经 UnifiedLogger 直接写盘)            │
│                                                             │
│  Rust 日志 ──► 窗口唯一 Tauri 监听 ──► 同一 UI 缓冲          │
│                (Rust 侧直接写盘，不回送前端 API)            │
│                                                             │
│  打开的 UnifiedLogsPanel ──► useFrontendLogs 订阅           │
└─────────────────────────────────────────────────────────────┘
```

- **窗口缓冲**：由 `frontendLogger.ts` 持有，单窗口上限 5,000 条（Chat / Settings 不再各存日志数组）。`initFrontendLogger()` 建立本窗口唯一的 Rust 日志监听并在还原 logger 时通过 `AbortSignal` 释放；Node Session SSE 仍由 `TabProvider` 接收，但仅写入日志缓冲而不进入聊天主 Context。
- **面板订阅**：`UnifiedLogsPanel` 仅在打开时通过 `useFrontendLogs` 订阅，关闭即退订。Chat 视图按日志 `sessionId` 优先匹配当前 Session，缺 `sessionId` 时按 `tabId` 匹配，两者皆无视为全局日志；Settings 为全局视图。单面板“清空”仅推进该面板的展示游标（每面板最多显示最新 3,000 条），不影响其他面板或磁盘日志。历史 `chat:logs` 字符串快照不再写入 Chat 状态，实时旧字符串格式继续转为 Node 条目显示。

### 持久化机制

| 来源 | 持久化路径 | 说明 |
|------|------------|------|
| React | 前端缓冲 → Rust 代理 → Global Sidecar `POST /api/unified-log` | 500 ms 批量窗口，累计 50 条提前发送 |
| NODE | 服务端 `UnifiedLogger.ts` 有界队列 + 100 ms 定时刷新 | 批量同步落盘，队列上限 1,000，单文件 50 MB 轮转，溢出计数告警 |
| Rust | `logger.rs` 有界 mpsc + `BufWriter` | 异步有界写入，200 ms 刷新，溢出计数告警；启动早期支持同步写入 |

关键不变量：

- **单一落盘责任**：Rust 直接写盘（`log:rust` 仅用于 UI 展示，防止日志回环）。Sidecar logger 初始化后，`console.log / info / warn / error / debug` 与 `sendLog()` 均由 Node `UnifiedLogger.ts` 落盘。已被 Node 落盘的 `console.warn / error` 不再镜像到 stderr（避免 Rust 侧重复写入 `[bun-err]`），Rust 仅捕获原生/运行时崩溃及 logger 初始化前输出；stdout 仅用于启动握手，Rust 检测到 `[Logger] Unified logging initialized` 后即停止捕获。Plugin Bridge 不初始化 Node UnifiedLogger，其 stdout / stderr 仍由 Rust 桥接管理方落盘。
- **测试隔离**：Rust 单元测试进程不写入真实的 `~/.myagents/logs/unified-*.log`，避免合成故障污染本机排障日志。
- **关联字段**：统一日志支持 `sessionId / tabId / ownerId / requestId / turnId / runtime` 关联过滤。Renderer HTTP 请求通过 `x-myagents-log-session-id` 传递界面关联 Session（不参与 Global / Session 路由或 CLI 权限校验）；CLI 请求继续使用 `x-myagents-session-id` 作为执行身份与日志关联回退，禁止把界面关联写入该身份头。

## 核心组件与日志类型

Renderer 与 Server 共享 [`LogEntry`](../../src/shared/types/log.ts)（`src/renderer/types/log.ts` 为纯类型转发）。

1. **`frontendLogger.ts`（React 拦截）**：在 `main.tsx` 初始化，拦截 `console.log / info / warn / error / debug`，分发至窗口缓冲与持久化队列，未就绪时有界缓存、失败退避；内部诊断走原始 `console` 防递归。
2. **`UnifiedLogger.ts`（Node 持久化）**：提供 `appendUnifiedLog()` 与 `appendUnifiedLogBatch()`，按本地日期写入统一日志；Global Sidecar 启动及运行期间按 [`log-retention.ts`](../../src/server/log-retention.ts) 清理统一日志与会话日志。
3. **`AgentLogger.ts`（会话日志）**：首次写入时创建 `{YYYY-MM-DD}-{sessionId}.log`，独立于统一日志。
4. **崩溃日志（`~/.myagents/logs/crash/*.log`，不属于统一日志）**：仅在 `uncaughtException`、`unhandledRejection` 或异常 stdio 时懒创建（文件名含时间戳 + PID + nonce，单文件上限 50 MB，30 天轮转）；正常启动与退出不创建 crash 目录。目录清理由常驻 Tauri 进程统一在启动及每小时执行：最长保留 30 天、最多 20 个 `.log`、删除超 50 MB 历史文件、目录总上限 200 MB（超限从最旧文件删起）。

## API 端点

### `POST /api/unified-log`

接收前端日志批次并持久化：

```ts
// Request
{ entries: LogEntry[] }

// Response
{ success: true }
```

## 最佳实践

### 1. 使用标准 console 方法

```ts
// ✅ 自动被拦截并持久化
console.log('[MyComponent] info');
console.info('[MyComponent] info');
console.warn('[MyComponent] warning');
console.error('[MyComponent] error');
console.debug('[MyComponent] debug');

// ❌ 不要直接调 frontendLogger 内部方法
```

### 2. 日志前缀与关键诊断标签

统一使用 `[ModuleName]` 前缀（如 `[TabProvider]`、`[Chat]`）。

- **`[builtin-input]`**：记录 Claude Agent SDK（`builtin`）的 Query 替换、resolver 挂起/唤醒/清理、消费者取下一项、等待与提交快照，字段限于代次、Session 关联、布尔状态与队列计数（不含正文、路径或配置）。排查“上轮已结束但下条输入未消费”时，保留同一 Sidecar 原始顺序核对最后的 `consumer-next`、`terminal-ready`、`resolver-parked / received` 与 `sdk-yield`。
- **避免递归**：日志模块内部使用 `getOriginalConsole()` 输出诊断，避免自触发拦截。
- **退出刷新**：App 卸载时调用 `forceFlushLogs()` 尽力提交剩余 React 日志批次；Sidecar 退出排空由 Rust 停机流程协调。
- **批量通道分工**：普通前端诊断走拦截后的 `console.*`；Rust 事件与 Session SSE 日志经 `appendFrontendLog()` 直接进 UI 缓冲，避免二次落盘。

### 3. 含凭据传输层与语音隐私边界

- **含凭据 URL 脱敏**：若协议将密钥放在 URL 中（如 Telegram Bot API 的 `/bot{token}/...`），传输层严禁把 `reqwest::Error`、`Request` 或完整 URL 格式化进产品错误或日志，须先映射为 `timeout / connection / request / body / decode` 等无 URL 类别，不依赖事后正则清洗。
- **Record / 录音 / 语音识别边界**：统一使用 `[record]`、`[recording]`、`[speech]` 前缀，仅记录操作、受控 ID、代次、公开资源字节数、阶段与稳定错误码。严禁写入音频/PCM、转写正文、笔记、Mark、说话人姓名、声纹向量、完整本地路径、下载原始响应或 Worker 原始 stderr（stderr 仅允许 `bytes + truncated` 摘要）。

## 文件结构与格式

```text
~/.myagents/logs/
├── unified-2025-01-25.log      # 统一日志（React / NODE / Rust）
├── unified-2025-01-24.log
├── 2025-01-25-abc123.log       # Agent 会话日志
└── crash/                      # 仅异常崩溃事件；Tauri 应用级清理
    └── 2025-01-25T10-30-45.000Z-12345-a1b2c3d4.log
```

统一日志格式（时间戳为**本地时间** `YYYY-MM-DD HH:MM:SS.mmm`，非 UTC）：

```text
2026-03-26 10:30:45.123 [REACT] [INFO ] [TabProvider] SSE connected
2026-03-26 10:30:45.234 [NODE ] [INFO ] Server started on port 31415
2026-03-26 10:30:45.345 [RUST ] [INFO ] Sidecar process spawned
```

> **历史源标识兼容**：`LogEntry.source` 在协议 wire 字段中仍沿用 `'bun'` 以兼容历史格式；`UnifiedLogger.ts` 在落盘格式化时即转为 `[NODE ]`，UI 同样显示 `NODE`（历史已写入的 `[BUN  ]` 文件继续可读）。

会话日志格式为本地时间戳 + 原始 JSON 行。

## 启动自检与白屏阶段（Boot Banner）

应用启动输出 Rust `[boot]` 自检，每个 Session Sidecar 完成 Runtime 初始化后输出 Node `[boot]` 自检（Global Sidecar 无 Session Runtime 自检）。可用 `rg -F '[boot]' ~/.myagents/logs/unified-*.log` 快速定位。

### 会话索引与退出快照

- 过滤 `[session-index]`。启动记录 `action=startup`，`unchanged json_read=false` 表示旧索引特征未变，未读 JSON 内容。`digest_match` 表示文件特征变了但内容相同。`reconciled` 的 `imported` 是本次提交的新增行数，`complete=false` 表示仍有待核对的输入。首次迁移记录 `activated`。局部异常查看 `stage=import` 的行号、原因与恢复、保留和跳过数量。启动失败查看 `category`、`reason` 和进度。诊断不打印原始会话行。
- `action=snapshot` 的 `seeded` 表示缺失旧索引时已从当前库补建，`published` 表示已原子替换并提交快照记录。两者都带提交序号和行数。`unchanged` 只表示提交序号没有变化。异常时结合 `[sessions]`、`app_lifecycle event=cleanup_complete` 和 [会话兼容规则](session_architecture.md#session-index) 判断。
- 退出时缓冲队列可能来不及刷新，快照结果和清理完成事件复用统一日志的同步追加路径。排查时按事件时间核对，勿依赖行的物理顺序。快照校验只需比较索引序号、摘要与记录数，不向日志输出会话正文或标题。

### 主窗口启动阶段

主窗口白屏排查统一使用带 `window=<label>` 的 `[boot] stage=...` 标签：

| 阶段 | 负责模块 | 说明 |
|------|----------|------|
| `native-page-load-started` / `finished` | Rust `on_page_load` | WebView 导航开始 / 完成 |
| `native-init-script` | Tauri initialization script | HTML 模块执行前的最早 JS 证据 |
| `renderer-entry-evaluated` | Renderer | `main.tsx` 开始执行 |
| `theme-native-bootstrap-*` / `theme-renderer-bootstrap-*` | 原生桥接 / `ThemeRuntime` | 首帧快照与渲染进程主题预激活 |
| `react-root-created` / `react-commit` | Renderer | React root 创建与入口 effect 提交（不代表懒加载 `App` 已挂载） |
| `renderer-uncaught-error` / `renderer-unhandled-rejection` | initialization script | 模块加载或早期 Promise 有界异常 |
| `renderer-react-error` | `AppErrorBoundary` | React 捕获的渲染/启动异常（含 Tauri 字符串 rejection） |

Rust 侧直接调用 `ulog_*!`；在 App / Sidecar logger 尚未挂载前，initialization script、`main.tsx` 与 `AppErrorBoundary` 调用受限 Tauri 命令 `cmd_record_renderer_boot_event` 写入同一 `unified-*.log`。该命令仅接受白名单 `stage`、有界单行 `detail` 与合法 `windowLabel`，不是通用日志 API（禁止绕回 raw `plugin:log|log` 导致日志分裂到系统 LogDir）。同时，`tauri_plugin_log::Builder::default()` 自带 `Stdout + LogDir`，注册自定义 target 前必须先 `clear_targets()` 避免原生日志成倍重复。启动观测仅作诊断证据，观测失败必须静默且禁止触发自动刷新、重试或主题切换。

## 日志降噪策略

遵循“传输层高频流不落盘，语义边界只记有界摘要”原则：

| 层级 | 位置 | 过滤规则 |
|------|------|----------|
| L1 | `sse.ts`（`SILENT_EVENTS`）+ `claude-code.ts` NDJSON 读取器 | 静默全部 text / thinking / tool / subagent 流式增量、V2 `transcript-operation` 与 `transcript-save-status`，以及 MCP / 工具目录 / 上下文用量 / 计划等高频 UI 快照，与 Claude Code raw stream-json（不采样或缓存正文）。非静默 SSE 仅记事件名与整载荷 `{ present, chars, hash }` 摘要（replay 的受控消息 ID/角色/范围除外）；传输优先级不受静默影响 |
| L2 | `src/server/http-log-policy.ts` + `src-tauri/src/sse_proxy.rs` | `http-log-policy.ts` 在路由前静默白名单路径（`/health{,/live,/ready,/functional}`、`/api/unified-log`、`/api/session-state`、`/agent/dir`、`/sessions`、`/api/commands`、`/api/agents/enabled`、`/api/git/branch`）的 `GET` 轮询与 `POST /api/unified-log` 日志。Rust 代理省略 1 秒内的普通本地成功响应，保留慢响应、非 2xx 和大载荷落盘诊断，响应摘要不含查询串或引用凭据 |
| L3 | `sidecar/stdio.rs` + `session_lifecycle.rs` / `instances.rs` | 检测到 `[Logger] Unified logging initialized` 后停止捕获 Node stdout |
| L4 | `src/server/logger.ts` | 接管后的 `console.warn / error` 仅由 Node logger 落盘，不再重复写入 stderr |
| L5 | `src-tauri/src/im/bridge.rs` + `src/server/plugin-bridge/compat-api.ts` | 过滤 IM 高频心跳日志与插件逐次 `onPartialReply` 调试快照 |
| L6 | `src/server/agent-session.ts` | SDK 消息以轻量摘要（如 `type=assistant model=opus`）替代完整 JSON |

- Sidecar 与 Plugin Bridge 的 stderr 共用分级。Node 带进程号的 `ExperimentalWarning` 与标准追踪提示行记为 WARN，未知错误仍为 ERROR。
- V2 搜索索引使用启动总计和监听批次摘要，单次重建仅记录耗时达到 500 ms 或文件尾异常的情况。耗时不足 500 ms 且无变更、删除或错误的空批次静默。
- 通用代理仅在首次选择或切换路由类型时记录。Space 连续空轮询仅在首次进入空闲且服务端指定非默认间隔时记录，非空投递和失败仍保留。

关键脱敏与摘要规则：

- **助手输出摘要（`[assistant-output]`）**：在回合/内容完成边界输出（V1 在持久化后，V2 不等待落盘，保存状态另由 `TranscriptWriter` 报告），Task 与会话 Goal 轮次按执行归属只记录 Runtime、状态与 `chars`，其他轮次保留归一为单行后的前 100 个 Unicode 码点与原始 `chars`。后台执行的 HTTP 响应仅记录状态、大小和受控诊断字段，解析失败不输出响应或解析器回显的值。
- **Plugin Bridge 与外部 Runtime**：Plugin Bridge 待派发终态仅记终稿的 `count / chars / hash`。Codex `thread/start|resume` 的 `developerInstructions`、`cwd`、thread ID 以及通知中的命令、路径、工具值、Provider 错误与 stderr 均属敏感载荷，日志仅允许计数、协议枚举与 `{ present, chars, hash }`（不打前缀）；`external-session.ts` 写日志前同样将 Runtime 错误转为不可逆元数据，面向 Chat / IM 的原始产品错误保持不变。
- **SDK 用户消息与 Antigravity**：SDK 用户消息摘要用 `contentKind`、`textLength`、`isEmptyContent` 与 `isReplay` 区分字符串、内容块、空值与缺失（`contentBlockCount=0` 不等于字符串消息为空，纯图片数组也不算空消息），关联 `queueId / requestId` 不记正文。Antigravity 工具与审批日志仅记稳定工具类别。

## 故障排查

排查前先确认报告机器、应用版本与故障发生地的本地时间窗口，优先读取用户提供的日志包；未指定来源时读取本机 `~/.myagents/logs/unified-{YYYY-MM-DD}.log`（跨日读相邻日期），按 `sessionId / Record / job` 过滤。

### 日志不显示或不持久化

- **界面不显示**：依次核查 `main.tsx` 是否调用 `initFrontendLogger()`、窗口有界缓冲与 `TabProvider` 的 `chat:log` 接入、`UnifiedLogsPanel` 的打开订阅、Session/Tab 过滤范围与清空游标。
- **未写入磁盘**：React 侧查发送缓冲、`logServerReady` 与 Global Sidecar `/api/unified-log`；Node / Rust 侧查 `UnifiedLogger.ts` / `logger.rs` 队列、flush、溢出告警以及日志目录权限与空间。
- **Rust 日志缺失**：确认 `isTauri()` 为 `true`、Rust 已 emit `log:rust` 且窗口 Tauri 监听器未被提前清理。

### 录音或转写失败

```bash
grep -E '\[(record|recording|speech)\]|RECORDING_|SPEECH_' ~/.myagents/logs/unified-*.log | tail -80
```

按 `RECORDING_*`（权限/采集设备）、`SPEECH_RESOURCE_*` / `SPEECH_MODEL_*`（随包资源/模型包）与 `SPEECH_JOB_NOT_FOUND`（需在原 Session 执行 `myagents speech list`）分类定位；切勿将用户音频、转写正文或 `~/.myagents/records/` 打包进日志附件。详细错误码见 [录音与本地语音识别](./recording_and_speech_recognition.md#排障顺序与错误码)。

### 前端整页崩溃（「界面渲染出错」/ 白屏）

`AppErrorBoundary`（`src/renderer/components/AppErrorBoundary.tsx`）挂载在 `main.tsx` 根部、所有 Provider 之外且无局部子边界，任意组件渲染抛错都会整页回退为错误卡片，并通过 `cmd_record_renderer_boot_event` 记录 `renderer-react-error`（同时输出 `console.error('[AppErrorBoundary] ...')`）：

```bash
rg '\[AppErrorBoundary\]|renderer-react-error|\[REACT\] \[ERROR\]' ~/.myagents/logs/unified-*.log | tail -30
```

- 错误文本同时保留 `Error.message` 与 Tauri 字符串 rejection；release 包的 `componentStack` 经混淆压缩，勿凭单字母符号硬猜。
- 若此前出现 `[WebView] content process terminated`，先核查终止原因，再追踪新 WebView 的启动阶段链。小助理侧的问题分流与报 Bug 流程见 `bundled-agents/myagents_helper/.claude/skills/support/SKILL.md` 的 `Step 7 - Issue 或建议升级`。

### 主界面内存增长排查

主窗口 `frontendLogger` 在初始化及每 5 分钟输出一条 `[renderer-health]`（约 288 条/天，受 WebKit 后台定时器节流），仅读取现有容器的 `size / length`（`appTabs`、`mountedChats`、`tauriCallbacks`、`logEntries`、`logSubscribers`、`pendingLogs`）及 `uptimeSec`、`visibility`，不遍历消息或 DOM、不触发 GC（`tauriCallbacks` 不可用时为 `null`，不表示零）。

排查时将其与同时段 macOS `com.apple.WebKit:MemoryPressure` 日志对齐：Tab 稳定而 `tauriCallbacks` 持续增长指向 IPC/监听泄漏；日志缓冲涨至上限属正常行为。若计数稳定但进程内存上涨，通过 Safari 开发菜单对开启了 `devtools` 的 MyAgents 主界面（避免选网页预览或浮窗）在 Timelines / JavaScript Allocations 手动拍摄前后两份 JS Heap Snapshot 对比引用路径（参考 [WebKit 堆快照说明](https://webkit.org/blog/6425/memory-debugging-with-web-inspector/) 与 [Timelines 操作说明](https://webkit.org/web-inspector/timelines-tab/)）。

## 相关文件

| 文件 | 说明 |
|------|------|
| `src/renderer/utils/frontendLogger.ts` | React `console` 拦截、窗口缓冲、Rust 日志监听与健康计数 |
| `src/renderer/context/TabProvider.tsx` | Session SSE 实时日志接入 |
| `src/renderer/hooks/useFrontendLogs.ts` | 面板订阅、过滤范围与清空游标 |
| `src/renderer/components/UnifiedLogsPanel.tsx` | 日志诊断面板 UI |
| `src/shared/types/log.ts` | Renderer / Server 共用的 `LogEntry` 定义 |
| `src/renderer/types/log.ts` | Renderer 纯类型转发 |
| `src/server/logger.ts` | Node.js `console` 拦截与 stderr 去重 |
| `src/server/http-log-policy.ts` | HTTP `GET` 轮询静默策略 |
| `src/server/UnifiedLogger.ts` | 统一日志队列、格式化（`'bun' → [NODE ]`）与轮转 |
| `src/server/AgentLogger.ts` | 单会话日志写入 |
| `src/server/logUtils.ts` | 日志目录与初始化 |
| `src/server/log-retention.ts` | 统一日志与会话日志保留策略 |
| `src-tauri/src/logger.rs` | Rust 异步有界日志写入、启动阶段记录与 crash 目录清理 |
| `src-tauri/src/sse_proxy.rs` | 静默 `POST /api/unified-log` 代理噪声 |
