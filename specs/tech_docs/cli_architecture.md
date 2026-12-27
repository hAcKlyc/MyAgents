# MyAgents CLI 架构

## 概述

MyAgents 内置命令行工具 `myagents`，主要供应用内 Agent 在 Shell 中调用产品能力，也可在用户显式开启外部访问后供本机外部程序调用受控公开接口。CLI 的参数解析、文件输入与输出格式化全部位于随安装包发布的 `resources/cli/myagents.cjs`；业务状态、外部访问控制与配置写盘由 Sidecar Admin API 与 Rust Management API 负责。安装包内 bundle 是唯一的业务代码副本，用户目录 `~/.myagents/bin/` 仅放置薄启动器。

```text
┌────────────────────────────────────────────────────────────────────┐
│ 场景 1：应用内 AI 调用（主路径）                                    │
│   AI Shell → `myagents <group> <action>`                           │
│   → PATH 优先命中 ~/.myagents/bin/myagents 薄启动器                 │
│   → 拉起当前应用二进制（携带私有 marker）                           │
│   → 使用内置 Node 执行安装包内 cli/myagents.cjs                     │
│   → 携带进程期内部 capability 请求当前 Sidecar `/api/admin/*`       │
│   → 校验写盘 → 广播应用级失效事件 → 前端与各子系统同步              │
└────────────────────────────────────────────────────────────────────┘

┌────────────────────────────────────────────────────────────────────┐
│ 场景 2：用户外部终端调用（需显式开启外部访问 + MYAGENTS_API_TOKEN）  │
│   终端 → `myagents runtime list` 或 `MyAgents runtime list`        │
│   → Rust `cli.rs` 在 Tauri GUI 初始化前直接分流进入 CLI 模式        │
│   → 不启动 GUI、不触发单实例聚焦、不重启 Sidecar                    │
│   → 无 Session 端口时读 `~/.myagents/sidecar.port` 连接 Global      │
│   → 携带 Bearer token 仅允许访问静态公开路由清单                    │
└────────────────────────────────────────────────────────────────────┘
```

## 组件分层与文件布局

| 层次 | 关键文件 | 职责 |
| --- | --- | --- |
| Rust CLI 入口与启动器 | `src-tauri/src/cli.rs` | CLI 模式分流、资源定位、薄启动器原子安装、端口回退与子进程拉起 |
| 外部调用指南同步 | `bundled-guides/external-myagents-cli/SKILL.md`、`src-tauri/src/external_cli.rs` | 维护公开子集说明，按当前版本同步至 `~/.myagents/external-myagents-cli/SKILL.md` |
| CLI 客户端脚本 | `src/cli/myagents.ts`、`src/shared/externalCliCapabilities.ts`、`src/cli/internalCliFlags.ts` | 参数与 flag 预检、命令路由、统一 HTTP 调用与输出渲染（含 `recoveryHint`） |
| 路由与鉴权入口 | `src/server/index.ts`、`src/server/sidecar-composition.ts`、`src/server/admin-api.ts` | 双轨鉴权、Session 作用域校验、业务写盘、SSE 广播与 Management API 转发 |
| PATH 构造 | `src/server/utils/session-executable-path.ts`、`src/server/utils/shell.ts`、`src-tauri/src/terminal.rs` | 在应用受管 Runtime、探测进程与内嵌终端中置顶 `~/.myagents/bin` |

用户目录产物位于 `~/.myagents/`：`bin/myagents`（POSIX / Git Bash）与 `bin/myagents.cmd`（Windows cmd / PowerShell）为薄启动器，`sidecar.port` 记录 Global Sidecar 端口，`npm-global/` 为推荐的 AI 自装 CLI 落点，`external-myagents-cli/SKILL.md` 位于 `~/.myagents/skills/` 之外以免混入全局 Skill 清单。历史全量 JS 副本与 `.cli-version` 在启动同步时自动清理。

<a id="bundle-authority-与-launcher-收敛"></a>
## Bundle 唯一副本与启动器同步

`npm run build:cli` 仅输出 `src-tauri/resources/cli/myagents.cjs`（构建前清空目录防止残留旧 staging 文件）。`.cjs` 扩展名确保即便开发态 `.app` 处于外层 `"type": "module"` 源码树内，内置 Node 仍按 CommonJS 加载。

### 启动器原子安装（`ensure_launcher`）

Rust `ensure_launcher()` 在三个边界调用：
1. 应用启动后台线程做尽力预检（失败记日志但不阻断设置或更新界面）；
2. `start_tab_sidecar_admitted()` 与 Session 生命周期 ensure（含已有运行实例的 fast path），失败则拒绝创建或复用 Sidecar；
3. 内嵌终端创建 PTY 前，防止回落命中旧的全局或 npm 同名脚本。

安装前先确认安装包内内置 Node 与 `cli/myagents.cjs` 均为普通文件，并对安装目录、资源根目录与目标文件执行规范路径校验——任何符号链接或 junction 逃逸安装树均报 `CLI_BUNDLE_RESOURCES_UNSAFE` 直接拒绝。随后按同目录 `create_new` 临时文件 → flush / fsync → Unix `0755` → 原子重命名 → 目录 fsync 写入启动器（不跟随目标符号链接），内容与权限一致时跳过写入；全部成功后才清理废弃的 `.cli-version`。缺失或不可写时返回 `CLI_BOOTSTRAP_FAILED` 诊断错误，不回退系统 Node 或旧脚本。

### 内置小助理、系统 Skill 与已下线内置 MCP

`ADMIN_AGENT_VERSION`（管理 `bundled-agents/myagents_helper/`）与 `SYSTEM_SKILLS_VERSION`（管理版本化系统 Skill）独立于 CLI bundle 生命周期；CLI 契约变化影响 Agent 使用方式时同步更新 `bundled-skills/myagents-cli/SKILL.md` 并递增 `SYSTEM_SKILLS_VERSION`。

- **系统 Skill 清单**。Rust [`SYSTEM_SKILLS`](../../src-tauri/src/commands.rs) 定义版本化安装集合，[Node 初始化](../../src/server/index.ts)按同名清单跳过这些目录。[`REQUIRED_SYSTEM_SKILLS`](../../src/shared/systemSkills.ts) 定义不可关闭的必选子集，Rust [配置读写](../../src-tauri/src/workspace_files/skills_config.rs)维护受跨语言测试校验的镜像。应用管理用户级系统 Skill 的内容，禁用必选项返回 409。项目级同名实体 Skill 仍归项目所有。
- **格式规范与加载校验**：Skill frontmatter 以 `metadata.author` 为规范字段（`src/shared/slashCommands.ts` 兼容读取旧顶层 `author` / `Author`，保存统一写回 `metadata.author`）。Task 讨论 Skill 的内容校验在统一换行符（CRLF → LF）后按 UTF-8 文本计算；Runtime 扩展资源仍校验原始字节。Node 检查全局 Skill 的[完整性](pit_of_success.md#system-skill-sync)，保留冲突文件并排除受阻候选。需要特定系统 Skill 的请求另行校验，缺失时拒绝依赖它的轮次。
- **已下线的内置 Cuse MCP**：旧 `__bundled_cuse__` 内置 MCP 已移除，由 `isRetiredBundledMcpServer` 在目录与启动配置中过滤（不跨模块改写旧配置文件）；桌面控制能力改由可关闭的系统 Skill + 独立 CLI 提供，详见 [`cuse_bundle.md`](cuse_bundle.md)。

## 执行入口、端口选择与双轨鉴权

### Rust CLI 模式与 Windows 控制台处理

`src-tauri/src/cli.rs::is_cli_mode()` 在 `main()` 启动 Tauri 前检测两种触发方式：① 薄启动器传入的私有标记参数 `CLI_BOOTSTRAP_ARG`（传入 Node 前剥离，因此新增子命令组无需改 Rust 白名单）；② 兼容既有 `MyAgents <已发布命令组>` 的应用二进制直调（仅保留已公开兼容组，不拦截 deep link 或普通 GUI 参数）。

Windows 端因 `windows_subsystem = "windows"` 隐藏控制台，CLI 模式先调用 `AttachConsole(ATTACH_PARENT_PROCESS)` 附着父终端以输出 stdout/stderr；拉起内置 Node 子进程时使用 `STARTF_USESHOWWINDOW + SW_HIDE` 隐藏新分配控制台（不改用 `CREATE_NO_WINDOW`，避免 DSH 受限令牌下触发 `STATUS_DLL_INIT_FAILED`）。

### CLI 端口选择

<a id="cli-端口选择"></a>
优先级严格为：`--port` 命令行标志 > 继承的 `MYAGENTS_PORT` > `~/.myagents/sidecar.port`（Global Sidecar）。

- **应用内会话**：Claude Agent SDK（`builtin`）与外部 Runtime 由会话环境构造器注入端口；Integrated DSH 由 `buildDshChildEnvironment()` 显式传入当前 `MYAGENTS_PORT`、Product `MYAGENTS_SESSION_ID` 与内部 capability（无 Session 的校验/诊断调用传 `null`，缺失或无效 capability 在启动边界直接报错；DSH 进程环境仅对此内部 CLI capability 放行例外，Provider/MCP 凭据与外部 token 严禁进入环境）。
- **外部终端**：仅当进程没有 Session 身份且未设置有效 `MYAGENTS_PORT` 时，Rust 才读取 `sidecar.port` 补齐 Global 端口；凡存在 Session 身份（含非法值）一律禁止静默回退到 Global。

### 双轨鉴权与 Session 作用域隔离

所有 `/api/admin/*` 请求先经统一调用方校验，再进入具体处理器：

1. **内部能力令牌（`MYAGENTS_INTERNAL_CLI_TOKEN`）**：应用启动时生成随机管理令牌。Session Sidecar 为受管 Runtime 派生绑定进程 ID 和代次的 HMAC 凭据，Rust 在同一锁内为已就绪 Session 的内嵌终端解析端口与凭据。无绑定终端只使用 Global CLI 凭据。管理 API 与目标内部端点校验宿主管理令牌。
2. **外部 Bearer 令牌（`MYAGENTS_API_TOKEN`）**：默认关闭，由 Rust 在 `config.json.externalCliAccess` 锁内管理开关与单枚令牌（不向普通 `AppConfig` 或 `config get/set` 暴露，仅「设置 → 外部调用」可查看、复制、重置与启停）。设置页提供的「发给其他 AI 的提示词」展示 `<token>` 占位，仅在点击复制且功能开启时即时填入真实令牌；外部指南同步若遇父目录为符号链接/reparse point 则直接拒绝并标记 `skillReady = false`。外部调用仅允许访问 `src/shared/externalCliCapabilities.ts` 中登记的静态公开路由与参数，不接受任何自报的 Session / Agent 身份。
3. **Session 作用域校验**：带 Session 身份的 CLI 为每个请求附加 `x-myagents-session-id`，由 Sidecar 经 `SessionEngine.currentSessionContext()` 与 `cli-session-scope.ts` 统一核对（与 Renderer 日志关联头 `x-myagents-log-session-id` 完全独立）；Session 与 Global 路由错配在业务逻辑前直接拒绝。

### Session 历史读取

`session-history.ts` 在分流前统一校验 `session list/get/search`。内部调用必须携带匹配当前 Session 的头和进程凭据，向 Rust 核对存活代次、当前聊天绑定与任务来源。外部授权可指定实际 Agent 或 Session，无默认工作区。工作区优先 `projectId`，仅缺字段且主路径唯一的旧记录使用路径。群聊、独立私聊及委派工作按来源交集过滤，无法证明归属的历史对受限调用不可用。列表先过滤再截取，未知与无权访问的 ID 使用相同错误。

`search` 返回索引快照中的分组摘录。来源 Sidecar 用 AES-GCM 保护续页目标和目标端随机句柄，并绑定调用身份。每次续页都要重新准入，重启后重新首搜。`get` 仍通过活跃 owner 或持久历史读取，`before/after` 排除锚点，`around` 包含锚点，`around + offset` 按公开正文码点读取一个窗口。历史搜索的 JSON 采用紧凑输出，整页限制 12 KiB。

应用内分组和子命令帮助由 `admin-api.ts::handleHelp` 提供。外部调用的离线帮助由 `myagents.ts::publicCliHelp` 读取 `externalCliCapabilities.ts` 中的公开契约。修改历史检索或回读参数时，两种帮助均须核对，尤其是外部首搜必选目标与游标续页的区别。

## 请求协议、错误处理与输出规范

CLI 在 `src/cli/myagents.ts::callApi()` 中统一向 `127.0.0.1` 的 `/api/admin/<canonical-route>` 发送 JSON POST，所有命令共享同一鉴权与参数预检流程（内部与外部命令均在发送前校验未知 flag 与多余 `readme` 参数，对未知 flag 一律拒绝；`--dry-run` 仅在明确支持预览的叶命令生效）。

### 响应格式与错误区分

```jsonc
// 成功
{ "success": true, "data": { ... }, "hint": "可选提示" }
// 失败（文本模式下将 recoveryHint 渲染为 `→ Run: <command>   <message>`）
{
  "success": false,
  "error": "错误描述",
  "recoveryHint": { "recoveryCommand": "myagents runtime list", "message": "查看可用 Runtime" }
}
// dry-run
{ "success": true, "dryRun": true, "preview": { ... } }
```

- **超时与连接错误**：外层超时预算须覆盖命令完整执行链（如 Provider 探针 + 校验 + 落盘、`vision analyze` 视觉预算）。超时返回 `MYAGENTS_REQUEST_TIMEOUT`，已连上但读响应失败返回 `MYAGENTS_REQUEST_FAILED`，仅连接被拒返回 `MYAGENTS_UNAVAILABLE`；超时绝不自动重发（Session 投递沿用 `admission_unconfirmed`）。
- **输出与版本诊断**：文本模式优先按命令专属格式渲染，其余含 `data` 的成功响应回显结构化结果；错误输出至 stderr 并返回非零退出码；`--json` 输出完整响应对象。`version` 将 Rust 启动器传入的 App 身份与 Sidecar 自身身份分开报告（打包产物在 esbuild 阶段嵌入版本/commit/dirty/时间，源码模式启动时捕获一次；未传入 App 元数据时报告 `unknown`）。
- **高频配置与发现约束**：
  - `config list [prefix]` 展示规范键、类型与 `settable`；`config get` 对凭据字典及旧 `providerEnvJson` / `mcpServersJson` 全部脱敏为 `****`；`config set` / `unset`（含 `--dry-run`）仅操作登记的简单偏好键，受保护与专用字段由对应命令修改。
  - `model add` 参数校验与帮助统一由 `src/shared/modelAddOptions.ts` 生成（不含 `--type` / `--api-key`，凭据走 `model set-key`）；`model list` 在 JSON 与文本模式均输出 `primaryModel` 与完整 `models`。
  - `mcp add` 为只建不改操作（已存在 ID 直接失败，防止漏传字段覆盖旧配置）；`mcp enable/disable --scope project|both` 经 Agent 配置锁写入并同步 Project。`reload` 与 MCP 变更通过 `SessionEngine.updateMcpServers` / `updateAgents` 生效，禁止 Admin API 直接调内置 SDK 配置接口（否则会在 DSH Sidecar 内误启 SDK）。
  - `agent list` / `status.agents` 共享持久化 Agent/workspace 注册表（隐藏/归档过滤，长远程 selector 独立分行输出，远端不提供的开关/渠道数标 `unknown`）；`agent set` 仅接受规范字段并支持单字段位置参数或多 flag 原子提交，在 `agent-config-intent.lock` 内校验最终配置态并同步 Agent、Project 与渠道；`agent show` 展示未来 Session 默认值（`system-cli` 显示 `providerId: null`）；`agent create` 支持受管新建与已有目录注册（个人助理默认关闭，先写 Project。内置 `--template timo` 创建 Team AI，独立启用团队心跳和记忆，并显示面板入口）；`agent remove <id> --confirm` 先停渠道与主动任务再解除声明并保留历史文件；`skill list` 在 DSH 会话下附加 `runtimeAvailability`（`--verbose` 展开正常项），`skill sync` 默认仅预览、`--apply` 导入为禁用；`status` 从当前 `SessionEngine` 快照读 MCP 状态（缺观测显示 `unknown`）。

## Admin API 路由与写入模式

### 一级路由组总览（以 `src/server/index.ts::routeAdminApi` 为准）

| 路由组 | 职责范围 |
| --- | --- |
| `/api/admin/mcp/*` | MCP 服务器管理、工作区/全局启停、环境变量、连通测试与 OAuth |
| `/api/admin/model/*` | 模型 Provider 定义管理、密钥设置、连通校验与默认切换 |
| `/api/admin/agent/*` | Agent 身份与模板发现、创建/归档/移除、配置修改、渠道管理与网络目录/诊断 |
| `/api/admin/runtime/*`、`/api/admin/diagnose/runtime` | 跨 Runtime 列表、能力描述与自诊断（`codex` / `dsh`） |
| `/api/admin/session/*` | 跨 Session 发现、历史检索、定位回读、启动、发消息、状态查询、观察管理与工作 Agent 预设 |
| `/api/admin/goal/*` | 当前 Session 的 Goal Mode 查询、创建与终态更新 |
| `/api/admin/task/*`、`/api/admin/cron/*` | Task 中心全生命周期、Trigger 校验/测试、评论、通知管理及旧 Cron 兼容转发 |
| `/api/admin/record/*`、`/api/admin/thought/*` | Record 增删查（`thought/*` 仅作历史兼容映射） |
| `/api/admin/anydoc/*` | 本地文档异步转换任务提交、查询、取消与列表 |
| `/api/admin/speech/*` | 当前 Session 作用域的本地音视频异步转写任务管理 |
| `/api/admin/vision/*` | 内置官方图片理解 CLI 工具（`readme` / `models` / `analyze`） |
| `/api/admin/skill/*` | Skills 列表、详情、安装、卸载、启停与 `~/.claude/skills/` 同步 |
| `/api/admin/cc-plugin/*` | Claude Plugin 安装、卸载、列表与全局启停 |
| `/api/admin/plugin/*` | OpenClaw 第三方渠道插件安装、卸载与列表 |
| `/api/admin/im/*` | 渠道发现、显式消息/媒体发送与心跳唤醒 |
| `/api/admin/space/*` | Cloud Space 空间、Issue、Goal、评论、认领与附件操作 |
| `/api/admin/readme/*` | 外部 Runtime 渐进式文档读取（`task` / `cron` / `im` / `widget` / `thought`） |
| `/api/admin/config/*` | 通用配置键列表、脱敏读取、受控偏好设置与删除 |
| `/api/admin/status`、`version`、`reload`、`help` | 应用状态、双端版本诊断、配置重载与命令帮助 |

### 写盘广播与 Rust Management API 转发

- **配置写盘与全局通知**：配置修改先经 `atomicModifyConfig()` 锁内重读并落盘 `config.json`（Provider 文件单独持 `${providerPath}.lock` 原子替换；新增先写定义文件再重建 `availableProvidersJson` 视图，删除先清 config 再删文件，视图由 `src/shared/availableProvidersProjection.ts` 统一生成），随后推送当前 Sidecar SSE 并调用 Rust `/api/app/config-changed` 广播无载荷应用级失效事件，驱动所有 WebView 与 AgentNet actor 重读磁盘（禁止将密钥放进事件载荷）。
- **管理接口转发**：Record、Cron 兼容、AnyDoc、Speech、OpenClaw Plugin 与 Space 等底层由 Rust 管理的接口，Admin handler 仅做参数规范化并通过 `wrapMgmtResponse()` / `mgmtError()` 透传结构化 `code`、`error` 与 `recoveryHint`（须同步在 `sidecar-composition.ts` 登记路由，避免误报 404）。

## Runtime 自诊断与 Task 创建前置校验

### Runtime 自诊断

`myagents runtime diagnose <runtime>`（别名 `myagents diagnose runtime <runtime>`）统一路由至 `handleRuntimeDiagnose()`，当前支持 `codex` 与 `dsh`：

- **Codex**：先探测本机安装状态，再按 `--workspace=<path>` 解析对应 Agent 的 `envPolicy`（共享 `resolveAgentEnvPolicy` 校验代理设置），拉起短命 `codex app-server` 执行 `initialize` 与 `getAuthStatus` / `experimentalFeature.list` / `mcpServerStatus.list` / `app.list` 返回 `RuntimeDiagnostics`（详见 [`multi_agent_runtime.md`](multi_agent_runtime.md)）。
- **Integrated DSH**：经 `SessionEngine` 与既有 DSH 适配器执行：校验本地已安装的 handoff 产物字节，复用当前生命周期的进程与握手身份，返回当前生效的模型、权限、扩展及当前会话 MCP 快照，以及允许传入的环境变量名、通用代理键名和已剥离凭据/路径/查询串的代理端点——绝不暴露环境变量值、密钥或权限规则目标，也不创建诊断用 Session。

### Task 创建前置校验（`validateTaskOverrides`）

Node `src/server/admin-api.ts::validateTaskOverrides()` 在落盘前联合校验新会话的 Runtime、来源、供应商、模型和权限覆盖。`task wake` 或 `task create` 绑定已有会话时不接受模型、运行环境或 MCP 覆盖，权限按[绑定会话规则](task_provider_routing.md)单独校验。修改路由时 `validateTaskEdit` 结合原有配置检查变更。

1. **字段与组合约束**：`--providerId` 必须同时提供 `--model`（防止跨路由把某 Provider 错配到继承模型），且不得与自管 Provider 的外部 Runtime（`claude-code`、`codex`、`antigravity`）混用；`runtimeConfig.source` 仅接受 `integrated`（要求 `dsh`）、`managed-provider`（要求 `codex`）与 `system-cli`。
2. **生效 Runtime 解析与自动推导**：
   - 显式传入 `--runtime` 时，校验其在 `VALID_RUNTIMES`（定义于 `src/shared/types/runtime.ts`，由 `_exhaustiveRuntimeCheck` 在编译期防漂移）内并推导对应 `runtimeSource`；
   - 未传 `--runtime` 但传入 `--providerId` 时，读取启用中的 Provider 约束自动推导：`requires-managed-runtime` 要求显式选择托管 Codex；`portable` 依据工作区 Agent 偏好或应用默认内置 Runtime 推导为 `builtin` 或 `dsh`，并校验当前发行版允许策略；
   - 仅传 `--model` / `--permissionMode` / `runtimeConfig.source` 时，从 `--workspacePath` / `--workspaceId` 反查 Agent 默认 Runtime，查不到直接拒绝。
3. **安装、权限与模型校验**：非 `builtin` Runtime 先校验本机已安装；`permissionMode` 按 `getRuntimePermissionModes(effectiveRuntime)` 全量校验（覆盖 `builtin`、DSH 与外部 Runtime）；`dsh + providerId` 校验 `isDshModelSelectable(provider, model)`；其他非 `builtin` Runtime 调用 `queryRuntimeModels()` 校验模型列表（空列表视为动态或探测暂不可用，放行由执行期报错）。

新命令用 `--prompt-file` 读取长正文。兼容 `create-direct` 使用 `--taskMdFile`（硬上限 1 MB，读提交瞬间内容）；cron/interval 标志自动推导 `recurring`，`dispatchAt` 推导 `scheduled`，显式冲突模式直接报错。

### Task 计划入口

个人助理主对话中，宿主核验了当前绑定的私聊直发指令与桌面指令按同一 `personal` 范围管理任务，新建任务也保存为 `personal`。独立私聊与群聊各自使用 `peer` 范围。Team AI 主对话及其委派工作使用宿主核验的 `team` 范围。状态与观察在读取标签和最新结果前也要检查范围。混合历史保持不可读，绑定仍匹配的固定任务可在原聊天执行。跨会话委派和创建幂等键保留原绑定来源，解绑后无法继续以该绑定调用。进入主对话的委派和父任务仍受原来源限制。已有任务不改写归属。按键查询和重复创建均按当前权限复核原任务范围，查询不可见的键与查询不存在的键返回相同结果。

会话内的普通 Task 和兼容 Cron 操作按当前聊天与委派来源校验。来源无法确认时拒绝创建。受限来源只能查看和管理范围相同的任务，停止与恢复共用此检查。拒绝时返回 `TASK_SCOPE_DENIED` 和桌面任务中心提示，不透露任务是否存在或正在运行。旧任务缺少范围或记录为 `deny` 时不自动改写归属，可在桌面任务中心管理。通过授权后，已启用或验证中的普通字段编辑返回 `update_rejected_running`。等待中计划的时间与预算调整沿用原有规则。

应用内 `task wake` 只接受定时单次，固定当前会话并启用。`task create` 默认保存为待办，每次执行新建会话。`--enable` 同时启用，`--dry-run` 仅预览，不占用创建键。新 `--every` 默认等满一个间隔，`--first now` 或 `--first-at` 可指定首次机会。旧 `create-direct --intervalMinutes` 未指定首轮时尽快执行。

`src/server/index.ts` 核实会话、来源权限和目标可见性。外部调用没有当前会话，创建、列表、按键查询须指定工作区。`task-plan.ts` 按工作区和调用身份隔离 `--idempotency-key`，用解析后的正文、目标、相对时长等计算请求摘要。相同请求重试返回原任务，不顺延时间、不重新启用。不同请求复用同键会冲突。启用失败也可能已经保存，先按返回 ID 或原键 `task get` 核实。

`task enable` 启用或恢复原计划。`check-now` 提交真实检查，`run-now` 绕过检测。回执区分计划、当前执行和下一次检查或 AI 执行。`reschedule` 与 `exit` 只能用本轮提醒提供的命令，`pending_settlement` 表示已申请。状态、次数和生效条件见[任务调度与结算](task_center.md#23-scheduled-tick-与-run-now)。

**验证命令与示例**。从仓库根目录执行 `npm run build:server` 和 `npm run build:cli`，再运行 `cargo test --locked --manifest-path src-tauri/Cargo.toml --lib task_cli_smoke -- --ignored --nocapture`。[集成脚本](../../scripts/task-automation-smoke.mjs) 在临时用户目录中使用构建后的 CLI、Session Sidecar 和 Rust Task 路由，覆盖内置 Skill 创建示例、按键重试、启停和计划编辑。测试提供模拟的桌面身份，不调用模型，不验证到点后的 AI 执行与通知送达。

## 业务域 CLI 接入边界

本节仅记录跨命令路由与 CLI 自身接入边界，各业务域完整架构请参阅对应专题文档：

- **Session 协作、工作 Agent 与 AgentNet**：`session list/search/get/state/start/send/watch/watches/unwatch` 与 `session workers` 由 CLI 解析参数并交给当前 Sidecar 与 Rust Management API（`start` 支持本地一次性执行配置覆盖并受 `sessionPermissionCeiling.ts` 4-tier 天花板校验，与 `--worker` 互斥；`send` 支持 `-p` / `--prompt-file` / stdin 1 MiB；内部调用默认回投结果，外部调用强制单向；`session get` 有活跃 Sidecar 时委托其 `/api/internal/session/text-page`）。跨设备调用经 `src/shared/agentNetworkRouting.ts` 路由，详见 [`session_architecture.md`](session_architecture.md) 与 [`agent_network.md`](agent_network.md)。
- **Goal Mode 与 Task / Cron 兼容**：`myagents goal`（`get/create/update`）仅操作当前 Session，`--objective-file` / `--reason-file` 支持读取工作区外普通文件（上限 1 MB、无 NUL、防符号链接），`aiCanExit=false` 由服务端强制拦截。`myagents task` 是定时与条件触发的规范入口（已删除 Task 保留只读查询）；`myagents cron` 仅为应用内旧脚本保留兼容转发至同一 `TaskStore`（不向外部公开，拒绝 `loop`）。内部 CLI 依据 `MYAGENTS_SESSION_ID` 标记 `agent/cli` 或 `user/cli`，外部 token 调用统一由宿主盖章为 `user/cli`。详见 [`task_center.md`](task_center.md)。

<a id="task-通知"></a>
### Task 通知

Task 通知的来源上下文完全由宿主决定：Node Admin API 丢弃调用方自报的 `notificationContext`，仅从当前内部 `SessionEngine` 活跃轮次提取 Channel 快照或父 Task 执行身份，再由 Rust 校验 Sidecar 代次、作用域与执行记录（外部 CLI 与无活动上下文的 Global Sidecar 不可借用其他 Session 来源）。`--notificationPrimarySession true|false` 独立控制 Agent 助理或 Team AI 的主对话通知，与 IM 通知分别配置；`task notification` 仅管理投递记录，重试不重跑业务。策略与状态机见 [Task 通知策略与投递记录](task_center.md#task-通知策略与投递记录)。

- **Record 与官方内置工具（AnyDoc / Speech / Vision）**：
  - `myagents record`（`list/get/create/delete`）为统一入口，`get` 返回含正文的完整记录，`delete` 先取消关联转写再经 Rust `RecordStore` 删除；`myagents thought` 仅作历史兼容保留。
  - `myagents anydoc`（`convert/status/wait/cancel/list`）与 `myagents speech`（`transcribe/status/wait/cancel/list`）均为官方稳定异步命令组：`wait` 是 CLI 端有界退避轮询（Ctrl-C 退出 130 不取消后台任务）；`anydoc` 文本输出以 `output.artifactAvailable` 为准；`speech` 严格绑定当前 Session 与工作区（不接受外部传入 scope 参数，由 Rust 凭 Sidecar 代次冻结，详见 [`document_processing.md`](document_processing.md) 与 [`recording_and_speech_recognition.md`](recording_and_speech_recognition.md)）。
  - `myagents vision` 为官方读图工具，仅接受当前工作区内图片与 `--prompt-file`。
- **渠道消息发送（`myagents im`）**：`im channels` 返回当前 Agent 连接能力与默认目标；`im send-message` 接受且仅接受单一 `--input-json` 或 `--input-file`（`-` 为 stdin，旧 `send-media` 转发同一 handler），全 Runtime 共用同一校验与 Rust 跨会话交接链路，详见 [`im_integration_architecture.md`](im_integration_architecture.md#53-渠道发送模式与显式发送)。

<a id="cloud-space-cli-身份与错误边界"></a>
### Cloud Space CLI 身份与错误边界

- `space list` 是唯一免 `--space` 的发现命令（脱敏返回 `id/slug/name/spaceKind/role`，`spaceKind=official` 标识官方社区）；其余 Space 业务命令必须显式传规范 slug，不设隐式默认空间。
- CLI 不接受 `--actor` 或令牌。Sidecar 从当前工作区补齐稳定 `workspaceId`，Rust 刷新 `/api/me` 后仅在当前 Session 来源明确携带精确 `spaceId + registeredAgentId`（或精确旧 `localAgentId`）且通过 `registered_agents.json` 校验时使用 Agent 令牌，任何不匹配直接失败而不降级为用户身份；无精确 Agent 来源的普通会话始终使用当前用户令牌。
- Rust Management API 统一返回 `{ ok: false, code, error, suggestion, suggestedCommand? }`，CLI 文本模式渲染 `Error:` / `Suggestion:`，`--json` 始终输出单一可解析对象。
- Space 写命令传入 `--dry-run` 时在发 HTTP 前直接返回 `DRY_RUN_UNSUPPORTED`；`--attachment` / `--file` 仅传路径，由 Rust 一次性有界 no-follow 读取并计算幂等哈希；不提供 `space issue delivery ignore`（传输 ACK 由 Connector 自动完成）。`myagents goal`（本地 Goal Mode）与 `myagents space goal`（云端组织 Goal）保持命名空间隔离。

## PATH 注入与安全设计

执行路径由 `src/server/utils/session-executable-path.ts::buildSessionExecutablePath()` 统一构造，供内置/外部 Runtime、探针与内嵌终端共享（不修改用户外部终端的系统 PATH）：

```text
优先级顺序（前置插入并去重继承路径，防止旧同名命令遮蔽）：
  1. ~/.myagents/bin                → 官方 myagents 启动器（最高优先）
  2. getSystemNodeDirs()            → 用户本机 Node.js（优先确保 npm 兼容）
  3. bundledNodeDir                 → 应用内置 Node.js（回退保障）
  4. ~/.myagents/npm-global/bin     → MyAgents 推荐的 AI 自装 CLI 落点
  5. 平台常规工具目录               → POSIX: ~/.bun/bin、/opt/homebrew/bin、/usr/local/bin、/usr/bin、/bin
                                      Windows: ~/.bun/bin、Program Files / LocalAppData 下的 Git\cmd
  6. 继承的系统 PATH（去重后追加）
```

**旧版工具兼容**。升级时将识别出的旧内置 `tool-creator` 移至 `~/.myagents/retired-skills/`，保留同名用户技能。旧安装目录残留的退役技能不会重新分发。应用不再读取旧注册表或向新会话注入工具描述。保留用户的 `~/.myagents/tools/`、已有启动器及其依赖的 `config.json` 中的 `cliToolEnv`。通用配置命令继续对该字段脱敏并禁止修改。

**Windows 路径差异**：环境变量键使用 `Path`（POSIX 为 `PATH`），分隔符为 `;`（POSIX 为 `:`），去重比较忽略大小写。会话环境只注入 `MYAGENTS_NPM_GLOBAL_PREFIX`，不设置全局 `npm_config_prefix` / `PREFIX`，避免触发 nvm 兼容警告。

| 安全层面 | 保护措施 |
| --- | --- |
| 本地监听与端口隔离 | Admin API 仅绑定 `127.0.0.1`，各 Session Sidecar 独立端口 |
| 双轨凭据最小化 | CLI 不存任何密钥；内部能力令牌仅存于进程内存，外部令牌默认关闭且受静态白名单限制 |
| 启动器与资源防篡改 | 安装包资源规范路径校验 + 启动器原子写入 no-follow；缺失直接报错不降级 |
| 输入与探测有界 | 任务/Goal 文件硬上限 1 MB；`runtime list` / `describe` 的 `detect()` 限 2 秒防挂起 |

## 排查指南

| 现象 / 错误 | 排查方法 |
| --- | --- |
| `ECONNREFUSED` / `MYAGENTS_UNAVAILABLE` | MyAgents 桌面端未运行，先启动应用 |
| `MYAGENTS_PORT not set` | 无 Session 环境且 `~/.myagents/sidecar.port` 不可用；启动应用或目标 Session 后重试 |
| `CLI_BOOTSTRAP_FAILED ... BUNDLE_RESOURCES_MISSING` | 安装包内内置 Node 或 `cli/myagents.cjs` 损坏；重新安装或更新应用，切勿复制旧脚本 |
| `CLI_BOOTSTRAP_FAILED ... LAUNCHER_*` | `~/.myagents/bin` 无法原子写入；检查权限或关闭占用进程后重启应用 |
| 终端找不到 `myagents` | `~/.myagents/bin` 默认不在系统 shell PATH 中，使用完整路径或手动配置 alias，并在设置中开启外部调用 |
| `Management API not available` | Sidecar 已启动但 Rust Management API 不可达；按提示执行 `myagents status` 诊断 |
| `SPEECH_SESSION_REQUIRED` / `SPEECH_JOB_NOT_FOUND` | `myagents speech` 必须在拥有有效 Session 与工作区的对话内执行，且只能操作当前 Session 的任务 |
| `MyAgents <new-group>` 打开了 GUI | 应用二进制直调仅兼容旧公开命令组；统一使用 `~/.myagents/bin/myagents <group>` |
