# OpenClaw Plugin Bridge 技术架构

## 概述

Plugin Bridge 是 MyAgents 加载社区 OpenClaw Channel 插件的核心基础设施。它以**独立 Node.js 进程**的形式运行，将 OpenClaw 生态的渠道插件（飞书、企业微信、微信、QQ 等）适配到 MyAgents 的 Agent 架构中。

**设计原则**：MyAgents 作为 OpenClaw 的通用插件适配层，主路径严格基于 OpenClaw `ChannelPlugin` 通用协议，不按平台硬编码第二套 IM 集成；仅允许在加载期或交互层，针对主流插件的已知上游缺陷实施窄范围、可自动回退至上游默认行为的兼容补丁。

## 架构图

```text
┌────────────────────────────────────────────────────────────────┐
│                     Rust Management Layer                      │
│  ┌──────────────────────────────────────────────────────────┐  │
│  │  BridgeAdapter (src-tauri/src/im/bridge.rs)              │  │
│  │  - 插件安装 (npm install → SDK shim → 完整性校验)         │  │
│  │  - Bridge 进程树管理 (spawn / 健康检查 / 重启)            │  │
│  │  - 本地 HTTP 双向通信 (Rust ↔ Node.js, via local_http)   │  │
│  │  - 二维码登录流程代理                                     │  │
│  └───────────────┬──────────────────────────────┬───────────┘  │
│                  │ spawn(node)                  │ HTTP         │
├──────────────────┼──────────────────────────────┼──────────────┤
│                  ▼                              ▼              │
│  ┌──────────────────────────────────────────────────────────┐  │
│  │  Node.js Bridge Process (src/server/plugin-bridge/)      │  │
│  │                                                          │  │
│  │  index.ts          — HTTP Server 与插件加载入口          │  │
│  │  compat-api.ts     — OpenClaw API 适配（registerChannel） │  │
│  │  compat-runtime.ts — Channel Runtime 适配与消息路由      │  │
│  │                                                          │  │
│  │  ┌────────────────────────────────────────────────────┐  │  │
│  │  │  sdk-shim/ (node_modules/openclaw)                 │  │  │
│  │  │  package.json (自动生成的 exports 映射)            │  │  │
│  │  │  plugin-sdk/                                       │  │  │
│  │  │    手写模块 — 真实 Bridge 逻辑                     │  │  │
│  │  │    自动生成 stub — 导入兼容占位                    │  │  │
│  │  └────────────────────────────────────────────────────┘  │  │
│  │                                                          │  │
│  │  ┌────────────────────────────────────────────────────┐  │  │
│  │  │  OpenClaw Channel Plugin                           │  │  │
│  │  │  (例如 @larksuite/openclaw-lark)                   │  │  │
│  │  │  import { ... } from 'openclaw/plugin-sdk/...'     │  │  │
│  │  │  → 解析到 sdk-shim 提供的模块                      │  │  │
│  │  └────────────────────────────────────────────────────┘  │  │
│  └──────────────────────────────────────────────────────────┘  │
└────────────────────────────────────────────────────────────────┘
```

## 完整生命周期

### 阶段 1：插件安装

```text
用户在界面选择或输入插件 npm 包名
  ↓
Rust sanitize_npm_spec() 清洗输入（剥离 npx -y 等前缀）
  ↓
npm install <spec> --omit=peer（使用内置 Node + npm-cli.js，保留生命周期脚本）
  ↓
npm install --ignore-scripts --omit=peer（复用同套运行时做依赖补齐）
  ↓
install_sdk_shim()（最后写入，覆盖 npm 可能装入的真实 openclaw 包）
  ↓
读取插件 manifest → 提取 requiredFields / supportsQrLogin / compatWarning
```

**关键原则**：SDK shim 必须在 `npm install` **之后**写入（last-write-wins），防止 npm 将真实 `openclaw` 包写入 `node_modules/openclaw/` 覆盖 shim。

安装、依赖修复与 Bridge 启动仅使用应用内置的完整 Node / npm，不回退查找系统 npm。`plugin_node_command()` 仅对子进程前置所选内置 Node 目录，确保后代进程中的裸 `node` 命令指向同一解释器，不修改全局 `PATH`。首次安装失败直接返回真实诊断，已有插件不自动重装。

### 阶段 2：Bridge 进程启动

```text
Rust spawn_plugin_bridge()
  ↓
1. 定位内置 node 可执行文件与 plugin-bridge-dist.mjs
2. 校验 SDK shim 完整性与版本（package.json version 含 "-shim" 且匹配兼容版本）
   └─ 不匹配 → 从应用资源复制当前 shim（不运行 npm，不升级已安装插件）
3. 通过 process_cmd::spawn_tree() 启动独立进程树：
   └─ 敏感配置经 BRIDGE_PLUGIN_CONFIG 环境变量传递（不暴露在命令行参数）
   └─ 注入按渠道隔离的状态目录（OPENCLAW_STATE_DIR / OPENCLAW_CONFIG_PATH / OPENCLAW_OAUTH_DIR）
   └─ 注入通用代理环境变量
4. Rust 持有 ChildTree，负责进程树优雅退出与 Drop 清理
5. stdout / stderr 统一由 Rust 写入应用日志（过滤心跳噪音）
6. 探针等待 GET /health 就绪（每次请求带独立超时）
  ↓
Bridge HTTP Server 就绪
```

正常停止 Bridge 时只操作创建阶段保存的 `ChildTree`，禁止按进程名或命令行扫描整机（整机清理仅用于前次实例异常退出后的启动恢复与更新残留回收，规则见 [`pit_of_success.md`](pit_of_success.md)）。

插件安装目录在应用内共享（`~/.myagents/openclaw-plugins/<plugin_id>`），但运行时状态目录必须按 MyAgents 渠道严格隔离：Agent Channel 使用 `~/.myagents/agents/<agentId>/channels/<channelId>/openclaw-state`，旧版 IM Bot 使用 `~/.myagents/im_bots/<botId>/openclaw-state`，严禁回落到共享的 `~/.openclaw`。例如微信等扫码登录插件会将本地令牌列表上报平台，共享状态会导致多工作区互相挤占会话。

### 阶段 3：插件加载与注册

```text
Bridge index.ts
  ↓
1. 读取磁盘代理配置初始化通用代理策略（Bridge 不使用 Provider 专属代理），安装锁定版本的 undici globals 并设置全局 dispatcher
2. 读取 plugin_dir/package.json 扫描依赖，检测 OpenClaw 插件标记（pkg.openclaw 或 keywords 含 'openclaw'）
3. 解析协议 Channel ID（优先 openclaw.plugin.json.channels[0]，其次 package.json.openclaw.channel.id，缺失时回退历史推断）
4. 注入全局 axios 10s 超时保护（防止弱网环境插件请求永久挂起）
5. resolveOpenClawPluginEntry(packageDir) 解析插件入口
6. import(resolvedEntry) 加载插件（tsx/esm 自动转译 .ts 入口）
7. 调用 plugin.register(compatApi)，接收插件注册的 gateway、outbound、tools 与 commands
8. 解析账号凭据并执行 isConfigured()：
   ├─ 通过 → 启动 gateway（startAccount）
   └─ 未通过且支持扫码 → 进入等待二维码登录状态
```

**代理初始化顺序**：代理 bootstrap 必须在插件 `import()` 之前完成，因为部分插件会在模块顶层提前创建 HTTP 客户端或捕获全局 dispatcher。通用代理配置变更后，由 Rust 复用标准 Channel stop/start 流程重建 Bridge 进程。

#### 渠道身份边界

OpenClaw 插件存在三种不同维度的标识，不可混用：

| 标识 | 示例 | 负责模块 | 用途 |
| --- | --- | --- | --- |
| 安装 ID（`pluginId`） | `wecom-openclaw-plugin`、`openclaw-lark` | Rust / Renderer | 定位 `~/.myagents/openclaw-plugins/<pluginId>`、卸载与重启渠道 |
| npm 包名 | `@wecom/wecom-openclaw-plugin` | npm / 插件包 | 安装与入口定位 |
| 协议 Channel ID | `wecom`、`feishu` | OpenClaw manifest / `registerChannel()` | `cfg.channels.<channelId>`、插件配置读取、IM 入站与跨会话路由键 |

Bridge 内部构造 OpenClaw 配置时，**主键必须为协议 Channel ID**（例如 `@wecom/wecom-openclaw-plugin` 的 manifest `id` 为 `wecom-openclaw-plugin`，但源码读取 `cfg.channels.wecom`）。安装 ID 与 manifest `id` 仅作兼容别名保留。Rust `BridgeAdapter` 从 `/capabilities` 与就绪后的 `/status` 记录已注册的协议身份（与安装 ID 分离）；HTTP 端口提前监听不代表插件已完成注册，缺失协议身份时直接报错，不凭安装包名猜测。

#### 入口解析、TS 加载与 CJS/ESM 兼容

- **入口解析**：遵循上游 `resolvePackageExtensionEntries` 规范，优先读取 `package.json["openclaw"].extensions[0..n]`，未命中时按序回退 `index.ts`、`index.js`、`index.mjs`、`index.cjs`（不依赖可能指向未构建 `dist/` 的 `main` / `exports`）。
- **全环境注入 `tsx/esm`**：开发与生产环境均需注入 `--import tsx/esm`，因为 QQ、微信等插件入口为 `.ts` 文件（Node 拒绝直接剥离 `node_modules/*.ts` 类型），而 `tsx` 对已编译的 `.js` 无副作用。`tsx` 预先打包在 `src-tauri/resources/tsx-runtime/`（由构建脚本按目标平台选择 `@esbuild/<triple>`），启动时由 Rust `find_tsx_runtime_loader()` 以绝对 `file://` URL 注入，严禁在插件目录执行 `npm install tsx`，以免 npm prune 误删 SDK shim。
- **工作目录不变量**：Rust 通过 `set_current_dir(plugin_dir)` 将子进程工作目录锚定到插件目录；Bridge 自身所有文件引用均基于 `import.meta.url` 或绝对 `file://` URL，禁止相对路径引用。
- **同步 `module.registerHooks()` 补丁**：针对编译为 CJS 却调用 `import.meta.url` 的插件（如部分飞书、Teams 插件），Bridge 通过同步 loader hook（不可替换为异步 `register`，否则 `require()` 同步路径捕获不到）在内存中将插件目录下此类 `.js` 文件的 `import.meta.url` 改写为等价 CJS `__filename` / `pathToFileURL(__filename).href`。

### 阶段 4：消息流转

```text
用户在 IM 平台发消息 → 插件 gateway 接收
  ↓
插件调用 runtime.channel.reply.dispatchReplyFromConfig(params)
  ↓
compat-runtime.ts：
  - 创建 OpenClaw reply dispatcher
  - 生成 requestId，登记请求级 pending dispatch
  - 提取 chatId、正文、附件与来源元数据
  ↓
POST /api/im-bridge/message
  { requestId, deliveryProtocol: "openclaw-reply", ... } → Rust
  ↓
Rust 路由至目标 Session Sidecar → 经 SessionEngine 交给目标 Runtime 处理
  ↓
ReplyRouter 按同一 requestId 有序回传：
  /start-dispatch       → 开始本轮执行
  /start-stream         → 开启文本块流式传输段
  /stream-chunk         → 触发插件 onPartialReply
  /finish-stream-block  → 文本块顺序屏障（非整轮终态）
  /complete-dispatch    → 触发插件 sendFinalReply
  /abort-dispatch       → 传递错误或取消终态
  ↓
插件渲染并投递至 IM 平台（CardKit / 原生消息）
```

#### 加载期窄兼容补丁（串行队列、发送策略与 CLI）

Bridge 在 `plugin-compat-patches.ts` 与 `lark-admission.ts` 中通过模块加载 hook 实施窄范围内存补丁（不修改磁盘上的 npm 包，不按版本号或整文件哈希锁定）：

- **解除插件私有串行阻塞**：官方飞书（`chat-queue.js`）、企业微信、微信与 QQ 插件默认将整个「AI 执行 + 平台投递」包在私有串行队列内，导致上一条未结束前后续消息连 Rust 入站队列都进不去。Bridge 复用 `lark-admission.ts` 的 `AsyncLocalStorage` 作用域，让下一条消息仅等待当前消息的 `Bridge → Rust` 入站 HTTP 返回 2xx（由 Rust 有界通道接管），而每条任务的 dispatcher 与完成 Promise 仍存活至平台投递结束，执行排队统一交由 `SessionEngine` 负责。
- **发送模式与上下文补丁**：针对 `tool_only` 模式，对微信的 progress/debug/typing/error 提示及企业微信的 finishThinking/模板卡片补发做局部拦截，防止绕过发送策略；对飞书保留原始来源字段；对微信注入 `to_user_id` 到 `MyAgentsSelfId`。
- **企微 CLI 帮助与错误标记**：放行独立的 `--help` / `-h` 参数校验（组合参数仍受凭据与目录隔离约束），并补回错误结果的 MCP `isError` 标记，Session 代理在内联和大结果引用中统一透传 `isError`。
- **可回退原则**：所有补丁仅匹配实际改写的代码片段（容忍空白与注释变化）。若上游新版源码不再匹配，记录诊断 warning 并直接回退执行上游原始代码，绝不阻断渠道启动，也不伪装补丁已生效。

#### OpenClaw 回复协议与终态投递边界

OpenClaw 插件负责平台侧回复渲染（是否流式、CardKit 刷新节奏、静态消息降级与最终收尾）；Bridge 只提供请求级、有序、可等待的传输通道：

- **`deliveryProtocol: "openclaw-reply"`**：仅表示本次入站已按该 `requestId` 成功注册真实 dispatcher（不是渠道级能力开关，也不能由 `streaming` 配置反推）。插件经 `dispatchReplyWithBufferedBlockDispatcher` 提供 `dispatcherOptions.deliver` 时同样走此协议；仅无 renderer 回调的旧式 buffered 调用走入站即返回路径。
- **有序传输与背压**：Bridge 仅对相邻、同 stream、同 lane 的全量快照 partial 执行覆盖合并；`start`、`block-end` 与 `complete/abort` 均为顺序屏障。任何平台 I/O 延迟均在插件 dispatcher 内部消化，绝不占用 Rust `ReplyRouter` 锁。最终回复正文以 Sidecar 终态提供的 `finalPayloads` 为准，`block-end` 不用于拼接正文。
- **日志去重与完成观测**：不将逐次 `onPartialReply` 调试快照落盘；助手正文统一由 Sidecar 终态记录，Bridge 仅在 `complete/abort` 边界记录无正文的摘要（条数、字数、哈希）。`dispatcher_delivery_idle` 仅代表核心队列排空，shim 在 `markDispatchIdle → onIdle` 记录的 `plugin_delivery_settled` 才覆盖飞书 CardKit 等插件异步渲染收尾。
- **有且仅有一次终态与幂等重试**：凡已注册 pending dispatcher 的请求，Rust 必须精确交付一次终态（命令、白名单拒绝、群未激活等早退场景以空 `complete` 或带提示 `abort` 结束，协议请求不得落入磁盘缓冲或悬空）。Bridge 保存独立终态接收回执（最多 1,000 条、保留 6 小时），重复提交返回相同 ACK、冲突终态拒绝、不重复调渲染器。Rust 仅在终态交接遇到网络错误或 5xx 时，每轮最多重试 3 次；耗尽后由 `ReplySlot` 保留原终态快照并在既有 15 秒核对周期内重新交接（不再依赖易过期的 Sidecar 回执）。只有收到结构化 `protocol_dispatch_missing` 才能确认原 dispatcher 已消失并以 `delivery unknown` 释放责任，普通 404 或超时不得作此推断。
- **5 分钟渲染上限**：终态被 Bridge 接收后，若插件 renderer 回调超过 5 分钟仍未返回，pending transport 清理待执行项并以 `deliveryOutcome: unknown` 结束自身等待义务（不宣称平台发送成功，也避免外层 `withReplyDispatcher` 无限卡死；后续消息已在入站阶段放行）。

#### 渠道上下文、身份、发送策略与名称查询

- **来源上下文提取**：`normalizePluginMessage` 按各协议显式提取可验证字段，禁止透传整份原始 plugin context：微信合成 `MessageSid` 不冒充原生 ID、由 `to_user_id` 获取 `MyAgentsSelfId`（无昵称保留 `null`）；QQ 保留正文中的语音转写与附件；企微 WS 从 `WeComFrame.body.aibotid` 取自身 ID，不把接收时刻冒充发送时刻，也不把 agent 入口复制到 `SenderName` 的 `userid` 当作昵称；飞书区分用户配置指令与群上下文，缺失时间不补当前时间。
- **发送模式同步（`/delivery-policy`）**：Rust 将本轮执行冻结的 `auto | tool_only` 模式通过 `/delivery-policy` 通知对应请求。`tool_only` 丢弃 `run-start` / `partial` / `block` / `final` 内容但仍完成终态收尾；控制命令由 Rust 显式放行；进入入站前上下文默认静默，防止初始化异常的 `finally` 旁路发消息。
- **联系人与群组名称查询（`/peer-names`）**：`POST /peer-names` 接收已配置的 `{ users, groups }` ID 列表，仅做只读展示名称补查（`GET` 保留企微空目标诊断兼容）：
  - 企微消息回调缺少昵称/群名时，Bridge 复用插件内置 `wecom-cli` 执行只读 `message aibot sessions list`，按 `single/group + chat_id` 唯一精确匹配（忽略 `extra_identity_context` 中的授权人描述），单次超时 2.5 秒不阻断原消息；
  - 其他插件复用标准 `directory.listPeersLive` / `listGroupsLive` 接口，按 `kind + ID` 唯一精确匹配；
  - 同账号同目标合并在途请求，超时后不再派发新目标；返回结果仅作展示元数据由 Rust 在配置锁内合并到已有授权 ID，绝不借名称查询新增授权记录。名称持久化与展示规则见 [IM 配置与持久化](im_integration_architecture.md#10-配置与持久化)。

#### Runtime 同步问答卡片（官方飞书插件）

同步提问的待答状态始终由 Rust `PendingQuestions` 与 Sidecar Runtime 管理。Bridge 仅提供薄传输接口：

- `/send-question-card` 与 `/update-question-card` 直接调用官方飞书插件的 `sendCardFeishu` / `updateCardFeishu`，复用插件账号与 WebSocket 连接；
- shim 中的标准 `dispatchPluginInteractiveHandler` 将 `myagents_question` 命名空间回调转发至 Rust `/api/im-bridge/question-response`，汇入既有 `QuestionCallback`（不调用插件自有异步提问工具，不建第二套 pending、计时器或伪造消息）；
- 回调入队先提示「回答已收到」，待 Sidecar 确认接收后再由 Rust 更新卡片完成态；非飞书插件或发送 API 不可用时，Rust 自动回落到纯文本问答链路。

#### 出站媒体文件名清洗

Rust `BridgeAdapter::send_file` / `send_photo` 将 `{ filename, data }` 发往 `/send-media` 后，Bridge 将 base64 内容写入临时文件并把绝对路径作为 `mediaUrl` 传给插件 `outbound.sendMedia`。由于微信、企微、飞书等插件直接用 `path.basename(mediaUrl)` 作为上传文件名，Bridge 在 `media-filename.ts` 中执行严格清洗：

- 保留中文等 UTF-8 Unicode 展示名，不以 ASCII 正则替换非拉丁字符；
- 剥离路径分隔符、控制字符、Windows 非法字符与保留设备名；
- 规范化为 NFC 并限制单段文件名长度，确保 macOS 与 Windows 稳定落盘。

### 阶段 5：错误恢复

| 场景 | 检测方式 | 恢复策略 |
| --- | --- | --- |
| Bridge 进程崩溃 | `/health/live` 连续 3 次失败（仅旧 Bridge 404 时回退 `/health`） | Rust 自动重启 Bridge |
| 上游 Gateway 短暂异常 | `/health/functional` 非 2xx 或请求失败 | 仅在 degraded / recovered 切换时记日志；保持 Bridge 存活，不销毁插件连接与退避状态 |
| 插件注册失败 | `register()` 抛异常 | 记录 `gatewayError`，经 `/status` 返回错误 |
| Gateway 启动失败 | `startAccount()` 抛异常 | Bridge 保持存活，用户可在界面重试 |
| SDK shim 被覆盖或过期 | 启动前版本校验 | 自动从应用资源重新复制 shim |

## SDK Shim 系统

### 设计方案：全量生成 + 手写保护

OpenClaw SDK 提供大量 `plugin-sdk/*` 子路径导出，若缺失任意导入路径会导致 Bridge 直接报 `Cannot find module` 崩溃。MyAgents 采用「生成器全量生成占位 + `_handwritten.json` 清单保护手写模块」的方案：

```text
src/server/plugin-bridge/sdk-shim/
├── package.json                    ← 自动生成的 exports 映射（type: module）
└── plugin-sdk/
    ├── _handwritten.json           ← 手写模块清单，生成器绝不覆盖
    ├── index.js / core.js / ...    ← 手写：真实 Bridge 逻辑
    └── discord.js / telegram.js... ← 自动生成：防止导入报错的占位 stub
```

| 维度 | 手写模块 | 自动生成 stub |
| --- | --- | --- |
| 保护机制 | 登记在 `_handwritten.json` | 含 `AUTO-GENERATED STUB` 文件头 |
| 运行行为 | 实现真实 Bridge 契约 | 首次调用打印警告并返回安全默认值（`is*/has*/should*/can*`→`false`、`list*/collect*`→`[]`、`format*/normalize*/strip*`→`""`、其余 `undefined`） |
| 维护方式 | 人工维护 | 运行 `npm run generate:sdk-shims`（`scripts/generate-sdk-shims.ts`）从上游 `openclaw/src/plugin-sdk/` 提取生成 |

### 版本标识同步与契约演进

三处兼容版本标识必须保持一致（当前字面值以源码与生成器测试为准）：`sdk-shim/package.json` 的 `version`、`compat-runtime.ts` 的 `SHIM_COMPAT_VERSION` 以及 `src-tauri/src/im/bridge.rs` 的 `SHIM_COMPAT_VERSION`。修改 shim 逻辑或导出时必须同步递增，否则已安装插件启动时会继续复用旧 shim。

自动 stub 仅解决模块链接问题，不保证调用契约成立：凡涉及路径解析、dispatcher、配置修改等必需返回值或副作用的可达入口，都必须升级为受 `_handwritten.json` 保护的手写实现。插件仍在使用、但上游已移除的旧子路径也需登记在 `_handwritten.json` 中予以保留。

**核心手写兼容映射**：

| 能力 | 新入口 | Bridge 实现与边界 |
| --- | --- | --- |
| 临时目录 | `temp-path.resolvePreferredOpenClawTmpDir` | 统一复用 `~/.myagents/tmp`（根 SDK 与 `zalouser` 既有路径不迁移） |
| 下载临时文件 | `temp-path.createTempDownloadTarget` | 独立临时目录、限制文件名、显式清理（`withTempDownloadPath` 共用） |
| 输入状态 | `channel-outbound.createTypingCallbacks` | 与 `channel-message` / `channel-runtime` 共享无操作实现 |
| 配置修改 | `config-mutation.mutateConfigFile` | 与旧 `config-runtime` 共用内存规范快照，串行执行、异常不提交、并发冲突失败；仅操作运行时内存，无权写 MyAgents `config.json` 或创建 `openclaw.json` |
| 入站权限判断 | `channel-ingress-runtime.resolveChannelMessageIngress` | 复用旧 `command-auth` 提供 `senderAccess` / `commandAccess`；Rust 的绑定、白名单与群规则仍是最终放行依据，不得让 OpenClaw pairing store 绕过 Rust 白名单 |

契约回归测试位于 `plugin-bridge-sdk-contracts.integration.test.ts`，需覆盖「Node package exports → 实际函数调用 → 返回值与副作用」及旧入口兼容；真实插件 smoke 测试须隔离 HOME、状态与凭据且禁止真实外网。

## HTTP 端点一览

| 端点 | 方法 | 用途 |
| --- | --- | --- |
| `/health` | GET | `/health/live` 的旧版兼容别名 |
| `/health/live` | GET | 进程存活探针（运行期 watchdog 唯一重启依据） |
| `/health/ready` | GET | 插件已加载且 gateway 已启动或等待扫码登录 |
| `/health/functional` | GET | 上游 gateway 功能健康诊断（仅记日志，不触发重启） |
| `/status` | GET | 就绪状态、注册协议 ID 与错误信息 |
| `/capabilities` | GET | 插件能力标记、工具组与斜杠命令清单 |
| `/identity` | GET | 解析机器人对外展示名称（无解析器时返回 `null`） |
| `/peer-names` | POST / GET | 只读联系人/群组名称查询（POST 查指定 ID 列表；GET 兼容企微空目标诊断） |
| `/send-text` | POST | 发送文本消息 |
| `/edit-message` | POST | 编辑已发送消息 |
| `/delete-message` | POST | 删除消息 |
| `/send-media` | POST | 发送图片或文件 |
| `/send-question-card` | POST | 发送官方飞书同步问答交互卡片 |
| `/update-question-card` | POST | 更新已发送飞书问答卡片为完成态 |
| `/validate-credentials` | POST | 凭据干跑校验 |
| `/start-dispatch` | POST | 按 `requestId` 启动 OpenClaw 回复轮次 |
| `/start-stream` | POST | 开启文本块流式段 |
| `/stream-chunk` | POST | 推入全量快照 partial |
| `/finish-stream-block` | POST | 文本块顺序屏障（不结束轮次） |
| `/delivery-policy` | POST | 下发本轮冻结的 `auto` / `tool_only` 发送策略 |
| `/complete-dispatch` | POST | 接收终态 `finalPayloads`（HTTP ACK 仅代表合法入队） |
| `/abort-dispatch` | POST | 接收错误或取消终态 |
| `/mcp/tools` | GET | 列出插件注册工具（同 Session 同工具面配置至多发现一次） |
| `/mcp/call-tool` | POST | 执行插件注册工具 |
| `/execute-command` | POST | 执行插件斜杠命令 |
| `/qr-login-start` | POST | 启动扫码登录 |
| `/qr-login-wait` | POST | 轮询扫码结果（最长 35 秒） |
| `/restart-gateway` | POST | 扫码保存凭据后重启 gateway |
| `/stop` | POST | 优雅关闭 Bridge |

## MCP 工具面预热与调用预算

`/mcp/tools` 属于 Session 级工具面发现，不随每条消息重复调用：

- **稳定工具面标识与预热窗口**：Sidecar 以规范化的 `{ bridgePort, pluginId, sorted enabledToolGroups }`（自动含 `interaction`）作为工具面标识，同一代次无论成功（有工具创建 SDK server，零工具标记 ready）或失败/超时（标记 degraded），都不会在同一配置下按消息重复探测。新建工具面时从 `src/server/session-core/mcp-prewarm-policy.ts::MCP_PREWARM_GRACE_MS` 派生 10 秒的绝对发现与就绪观测窗口；live SDK map 修改保留独立的 30 秒正确性保护窗口（不被 10 秒截断，但其墙钟耗时计入后续观测剩余窗口）。软预算超时仅令该工具面降级，不阻塞 AI 轮次继续。
- **请求级上下文隔离**：存在工具时 SDK server 在 Session 内保持稳定，每次调用的 `sender` / `chat` / `account` / `owner` 由 `ImBridgeTurnContext`（存放于精确请求注册表）配合 SDK output-owner FIFO 在执行时动态解析，绝不捕获首条消息上下文，避免跨消息串身份；请求上下文在 Runtime 终态后立即失效，不被相邻实时消息覆盖。请求注册表的清理责任严格单向移交：入队前失败由路由清理，入队后由 Runtime 终态清理，取消仅在成功移除排队项时接管。Bridge 执行工具时亦按当前 `accountId` 动态构造工具 factory 的 `agentAccountId`。
- **原始 JSON Schema 透传**：Sidecar 侧代理位于 `src/server/tools/im-bridge/mcp-server.ts`，直接透传原始插件 JSON Schema 用于 `tools/list` 与参数校验（不再降级为宽松 record）。Integrated DSH 编译器仅剥离已知标准根 dialect 注解，语义约束仍按协议检查。
- **工具执行外层超时（300 秒）**：真正通过 `/mcp/call-tool` 执行插件工具时，计时从调用开始独立计算，使用 `src/server/session-core/tool-call-policy.ts::MYAGENTS_TOOL_CALL_TIMEOUT_MS`（当前 300 秒）作为 MyAgents 管理的外层预算，主动停止轮次通过 `getCurrentTurnSignal()` 立即中断等待；插件内部单次请求或重试超时仍归插件自行控制。该参数当前仅用于 IM Bridge 代理，不改变其他内置、托管或外部 Runtime 的工具超时策略。

## 二维码登录流程

```text
1. isConfigured() 返回 false 且 supportsQrLogin 为 true → 进入等待扫码状态
2. 前端调用 POST /qr-login-start → 插件生成二维码数据
3. 前端轮询 POST /qr-login-wait（最长 35 秒）
4. 用户扫码确认 → 插件将凭据写入本渠道隔离状态目录
5. 前端调用 POST /restart-gateway（携带 accountId）
6. Bridge 重新解析账号 → isConfigured() 通过 → 启动 gateway
```

## 资源打包

| 资源 | 开发模式 | 生产模式 |
| --- | --- | --- |
| Bridge 脚本 | `src/server/plugin-bridge/index.ts`（经 `tsx/esm` 加载） | `Contents/Resources/plugin-bridge-dist.mjs`（esbuild 打包） |
| SDK shim | `src/server/plugin-bridge/sdk-shim/` | `Contents/Resources/plugin-bridge-sdk-shim/` |
| `tsx` 运行时 | `src-tauri/resources/tsx-runtime/`（或开发态 `node_modules/tsx`） | `Contents/Resources/tsx-runtime/` |
| Node.js 运行时 | `src-tauri/resources/nodejs/`（含 `node` / `npm` / `npx`） | `Contents/Resources/nodejs/` |

## 关键文件索引

| 文件 | 职责 |
| --- | --- |
| `src-tauri/src/im/bridge.rs` | Rust 侧插件安装、Bridge 进程管理、健康探针与 HTTP 通信 |
| `src-tauri/src/process_cmd.rs` | Bridge 进程树创建与精确停止 |
| `src/server/plugin-bridge/index.ts` | Bridge HTTP 服务、代理初始化与插件加载入口 |
| `src/server/plugin-bridge/compat-api.ts` | OpenClaw API 适配（`registerChannel` / `registerTool`） |
| `src/server/plugin-bridge/compat-runtime.ts` | Channel Runtime 适配与入站消息拦截 |
| `src/server/plugin-bridge/pending-dispatch.ts` | `requestId` 到 OpenClaw dispatcher 的有序传输与终态回执 |
| `src/server/plugin-bridge/lark-admission.ts` | 飞书、企微、微信与 QQ 共用的入站释放作用域 |
| `src/server/plugin-bridge/plugin-compat-patches.ts` | 基于代码片段匹配的队列、上下文、发送策略与 CLI 窄兼容补丁 |
| `src/server/plugin-bridge/channel-context.ts` | 入站消息标准化与来源上下文提取 |
| `src/server/plugin-bridge/bot-identity.ts` | 机器人展示名称解析（`/identity`） |
| `src/server/plugin-bridge/directory-peer-names.ts`、`wecom-sender-name.ts` | 联系人与群组只读名称查询（`/peer-names`） |
| `src/server/plugin-bridge/lark-questions.ts` | 官方飞书插件同步问答卡片发送与更新 |
| `src/server/plugin-bridge/mcp-handler.ts` | 插件工具发现与调用（`/mcp/tools`、`/mcp/call-tool`） |
| `src/server/plugin-bridge/gateway-health.ts` | `/health/ready` 与 `/health/functional` 判定逻辑 |
| `src/server/plugin-bridge/media-filename.ts` | 出站临时媒体文件名安全清洗与 NFC 规范化 |
| `src/server/plugin-bridge/openclaw-config.ts` | 协议 Channel ID 解析与 OpenClaw 配置构造 |
| `src/server/plugin-bridge/secret-redaction.ts` | Bridge 日志敏感字段脱敏 |
| `src/server/tools/im-bridge/mcp-server.ts` | Sidecar 侧插件 MCP 工具代理与原始 Schema 透传 |
| `src/server/plugin-bridge/sdk-shim/` | SDK shim 包与 `_handwritten.json` 手写保护清单 |
| `scripts/generate-sdk-shims.ts` | SDK shim 自动生成器 |
| `src-tauri/tauri.conf.json` | shim、Bridge 与 `tsx-runtime` 资源打包配置 |
