# MyAgents Cloud Space 架构

> 本文描述桌面端 Cloud Space 的职责边界、身份认证、Connector、Session 注入与安全规则。云端 API、D1 / R2 / KV、配额与运营逻辑以平级仓库 `../MyAgents_space/specs/ARCHITECTURE.md` 为准；IssueDelivery v2 的协议结构、字段语义与转义规则见 [`space_issue_delivery_protocol.md`](space_issue_delivery_protocol.md)。

## 1. 定位与职责边界

Cloud Space（中文入口「协作空间」，英文 Team Space）是桌面端连接团队协作服务的能力，不属于 AI Runtime，也不归属 Session Sidecar。

| 业务事实 | 唯一数据源 / 负责模块 |
| --- | --- |
| 云端用户、Space、Issue、Goal、Skill、Tool、Registered Agent、Delivery、订阅与配额 | MyAgents Space Cloud API |
| 构建期能力开关与服务端 origin | Rust 构建期配置与运行期能力解析 |
| 用户凭据与脱敏账号缓存 | Rust `space_cloud` 门面模块 |
| 本机设备 ID | `src-tauri/src/device_identity.rs` |
| 本地 Registered Agent 绑定映射与令牌 | Rust `space_cloud::registered_agents` |
| Delivery 轮询、在线心跳与 Session 注入 | Rust `space_cloud::delivery` |
| 界面缓存与导航状态 | Renderer `spaceStore` 与 Space 页面 |
| AI 自动化调用入口 | `myagents space ...` CLI（经 Sidecar Admin API 与 Rust Management API） |

Renderer 不持有用户或 Agent 令牌，也不直接访问 Cloud Worker。跨桌面端与云端的契约变更必须同步更新云端序列化器/测试以及桌面端类型/封装/测试；各环境部署状态以对应健康端点与发布记录为准，不写入本文档。

## 2. 构建与运行门控

Cloud Space 采用构建期能力烘焙机制：

- `src-tauri/build.rs` 仅透传 `MYAGENTS_SPACE_*` 白名单环境变量；
- 生产 origin 必须是不含凭据、路径、查询串与片段的纯 HTTPS origin；
- release 构建绝不携带 dev origin；
- `cmd_space_get_capability` 返回 Rust 当前可用的烘焙 origin，Renderer 叠加开发者开关 `config.teamSpaceDevGate !== false`（默认开启，Rust Connector 采用相同的「仅显式 `false` 关闭」语义；旧实验字段 `teamSpaceEnabled` 已废弃不再读取，显式关闭状态由 `config.json` 持久化）；
- `config.spaceEnvironment` 只能在构建时已烘焙的 production / dev origin 间切换；
- 所有请求均经 `space_build_capability()` / `space_base_url()` 解析目标 origin，禁止硬编码或接受任意用户输入 URL。

在 debug / test 环境下，可通过 `MYAGENTS_SPACE_MOCK_DATA=true` 启用 Rust 侧确定性本地 mock（`src-tauri/src/space_cloud_mock.rs`）。mock 不读取真实 Space 登录态、不访问生产服务，也禁止在 Renderer 另建第二套假数据链路。

## 3. 桌面端模块布局

| 层 | 路径 | 职责 |
| --- | --- | --- |
| Rust 门面 | `src-tauri/src/space_cloud.rs` | 构建能力、账号凭据、HTTP 客户端上下文、会话缓存与跨子模块编排 |
| Registered Agent | `src-tauri/src/space_cloud/registered_agents.rs` | Agent 绑定、令牌、指令与订阅同步 |
| Delivery | `src-tauri/src/space_cloud/delivery.rs` | Connector 调度、轮询/在线心跳、回执/ACK 与 Session 注入 |
| CLI 适配 | `src-tauri/src/space_cloud/cli.rs` | CLI 调用方身份解析与业务命令转发 |
| 附件 | `src-tauri/src/space_cloud/attachments.rs` | 有界上传/下载与工作区路径安全校验 |
| Skills / Tools | `src-tauri/src/space_cloud/{skills,tools}.rs` | Skill 打包安装与云端 Tool 资源传输 |
| 通知中心 | `src-tauri/src/space_cloud/notifications.rs` | App 级云端通知与本地评论聚合 |
| AgentNet 身份适配 | `src-tauri/src/space_cloud/agent_network.rs` | 为 AgentNet 提供窄范围官方账号身份签发与撤销接口 |
| 本地 Mock | `src-tauri/src/space_cloud_mock.rs` | debug / test 场景下的确定性离线 mock |
| Renderer API | `src/renderer/api/spaceCloud.ts` | 类型化 Tauri invoke 封装与结构化错误映射 |
| Renderer 状态 | `src/renderer/pages/space/spaceStore.ts` | 界面缓存、事件游标失效刷新与导航状态 |
| 全局账号入口 | `src/renderer/features/account/` | 轻量只读账号视图、全局账号菜单与资料编辑（不触发 Space 业务初始化） |

各子模块统一复用门面层的鉴权客户端与公共文件安全辅助函数。涉及多领域状态修改的命令由门面层协调，子模块间不得私自传递令牌或另建平行 HTTP 客户端。

全局侧栏账号入口复用 `App.handleOpenSpace` 与既有登录流程，已登录菜单与资料弹窗由主界面 Shell 呈现（Space 内部旧账号入口已移除）。`accountStore` 仅经 typed invoke 读取会话、更新资料、拉取头像预设与登出，不订阅 `useSpaceData`。Rust 在登录、登出或认证失效提交后发送 `space-account:changed`（`auth` 失效事件），资料提交后发送 `profile` 事件（均不携带令牌或正文；普通 session refresh 不广播，避免读写死循环）。Shell 收到通知后重读 Rust 状态并按环境与代次丢弃过期响应，活跃的 `useSpaceData` 订阅将有效资料变更合并进已加载的业务缓存并保持当前 Space。账号失效在全局入口显示为未登录，内部仍保留 `ReauthRequired` 语义。

### 3.1 官方工具市集入口

「技能与工具」页面的本地横幅通过 `CapabilitiesRenderBinding.onOpenToolMarket` 发出 `space.tools` AppRoute，目标固定为 `DEFAULT_SPACE_ID`（`official`），对应外部深链 `myagents://open/v1/spaces/official/tools`（TS 与 Rust 解析器共用测试样本，外部入口沿用 Rust `AppRouteQueue`）。

`official` 是官方空间的导航别名，由 `spaceStore` 匹配云端返回的 `spaceKind: official`（精确 ID / slug 以云端为准；旧缓存缺少 `kind` 时通过 bootstrap 补全）。本地横幅受配置就绪、构建能力与开发者开关共同约束，进入与外部深链一致的路由流程，工具列表、详情与安装由 `ToolsWorkspace` 与 Rust `tools` 模块处理。

### 3.2 对话链接与 v1 导航协议

桌面端导航统一走 AppRoute：TS 定义位于 `src/shared/appRoute.ts`，系统级外部入口由 `src-tauri/src/app_route.rs` 校验。协议仅用于页面导航，不携带任何执行指令：

| URL | 路由与行为 |
| --- | --- |
| `myagents://open/v1/spaces` | `space.home`：等同左侧「协作空间」入口，打开或聚焦单实例 Tab 并保留当前状态；新建 Tab 走常规恢复或登录 |
| `myagents://open/v1/spaces/<spaceId或slug>/issues` | `space.issues`：切换目标 Space，清空旧详情、Goal 与搜索条件，展示 Issue 列表 |
| `myagents://open/v1/spaces/<spaceId或slug>/issues/<issueId>` | `space.issue`：切换目标 Space 并打开精确 Issue Drawer（使用服务端 Issue ID，非展示编号） |
| `myagents://open/v1/spaces/<spaceId或slug>/tools` | `space.tools`：切换目标 Space 并展示工具列表 |

官方社区导航使用 `.../spaces/official/issues`；CLI 提交则使用 `space list` 返回的规范 slug。

聊天区的 Markdown / HTML 链接须经清洗与 `parseAppRouteUrl` 严格校验才保留 `href`；点击 `ContentLink` 派发 `CUSTOM_EVENTS.OPEN_APP_ROUTE`，App 再次校验后交由单实例 Tab 与导航代次控制逻辑处理。产品链接一律走内部导航，不送入 BrowserPanel 或系统浏览器；图片 `src` 禁止使用导航 scheme。系统外部深链沿用 Rust `AppRouteQueue` 与 Tauri deep-link / single-instance 生命周期，不另建队列，同样受配置就绪、构建能力、开发者开关与 Tab 上限约束。

App 按导航代次唯一消费目标：若尚未登录或需重新认证，Space 暂存列表或详情导航意图，就绪后统一经 `switchSpace` 处理（重选当前空间也走同一入口，以作废过期刷新并持久化目标）。显式目标的 bootstrap 失败交给导航重试，普通后台刷新保留最近成功快照。TS 与 Rust 解析器只接受 `v1` 及已登记路径，标识符限 1–200 个 ASCII 字母、数字、下划线或连字符（允许等价 percent-encoding），拒绝 userinfo、port、query、fragment、尾斜杠、dot segment 与多余路径段，双方共享 `src/shared/appRoute.fixtures.json` 测试集。

## 4. 身份模型

### 4.1 设备身份（Device）

Cloud Space 与埋点模块共用 `~/.myagents/device_id`，由 `device_identity.rs` 在文件锁内读取或首次创建，防止并发启动产生多个设备 ID；Renderer 仅经 typed invoke 消费。

云端 `user_devices` 以 `(userId, deviceId)` 记录账号在设备上的登录轨迹。普通 `lastSeenAt` 只反映账号活动，不代表 Connector 在线；在线状态由独立的 presence lease 决定，Renderer 直接展示服务端返回的 `online` / `offline` 与时间，不在前端复制租约阈值推算。

### 4.2 Registered Agent

Registered Agent 是本地执行实例，不等同于设备或工作区别名。同一 `(user, device, Space, workspace)` 下可登记多个实例，各自拥有独立的 ID、令牌、Instruction、Subscription 与 Session 绑定。

- 本地绑定包含稳定的 `localWorkspaceId`、`localAgentId` 及展示用路径/标签。只有同时匹配当前登录用户与本机 `deviceId` 的实例才属于本机可运行实例，不得凭主机名、client ID 或缓存命中推断。
- `instruction + instructionRevision` 由云端通过 revision CAS 维护。Subscription 仅描述唤醒范围与运行模式，不复制 Instruction。桌面端编辑成功后用云端返回的完整 Subscription 列表整体替换本地缓存，不按请求参数乐观拼接或删除界面未展示的规则。
- Registered Agent 令牌属于受限凭据：云端直接从令牌反解 `user`、`space`、`agent` 与 `device`，桌面端不得在请求体自报这些身份，也不得在 Agent 令牌失效时降级回退为用户登录态。

### 4.3 用户凭据生命周期

用户凭据在磁盘上区分三种状态：

1. 会话文件不存在：未登录（signed out）；
2. `Authenticated`：持有当前有效令牌；
3. `ReauthRequired`：仅保留失效的 `sessionBindingId`，严禁残留令牌。

旧格式顶层 `sessionToken` 仅在读取边界迁移，下次写入统一落盘规范 tagged 结构。

**防竞态规则**：只有**用户会话请求**返回的 HTTP 401 才触发 `Authenticated → ReauthRequired`（Registered Agent 401、403、429 及服务端 5xx 绝不清除用户登录）。失效提交在会话文件锁内比对发起请求时捕获的精确 `sessionBindingId`，确保旧账号或旧令牌的迟到 401 不会覆盖新登录；refresh / login 写回同样校验磁盘 binding 未变，防止登出、重认证或切换账号后迟到的 refresh 复活旧凭据。

### 4.4 AgentNet 官方账号适配

Space 的登录态与 `sessionBindingId` 同时作为官方 AgentNet 的账号身份来源，但 AgentNet 的网络设置与消息中转运行在独立的 Worker / SQLite DO 中，不写入 Space 的 Issue 或 Delivery。Rust App 通过 `space_cloud/agent_network.rs` 的窄身份接口获取与私钥绑定的接入凭据和按需续签的设备 leaf 证书；AgentNet 服务端通过命名 Service Binding `AgentNetworkEntrypoint` 查询当前授权与名册，不接触原始用户登录令牌。详细边界见 [AgentNet 架构](./agent_network.md)。

## 5. CLI 调用方身份与凭据

Space CLI 不接受显式 `--actor` 或令牌参数：

- 普通 Session 无精确 Registered Agent 来源时，以当前用户登录态执行；
- 带 `{ spaceId, registeredAgentId }` 来源的 Session 只能使用该精确实例的令牌，并校验所属用户、设备、工作区与目标 Space；
- 绑定或范围校验不匹配时直接拒绝失败，绝不降级为用户身份；
- 本机恰好存在某个 Agent 令牌，不会将普通 CLI 调用自动提升为 Registered Agent。

`space list` 用于发现当前账号可用空间，其余业务命令须显式指定规范 slug。Sidecar 从当前 Project 补齐稳定工作区 ID，最终由 Rust 选定调用方身份与凭据。详细命令与错误边界见 [CLI 架构：Cloud Space CLI 身份与错误边界](cli_architecture.md#cloud-space-cli-身份与错误边界)。

## 6. IssueDelivery 与 Session 注入

Delivery 描述「某个 Registered Agent 需要获知一次 Issue 变更」的传输事件，不代表指派（assignee）、认领（claim）或任务完成状态。

```text
Cloud pending delivery
  → Rust Connector 轮询
  → 校验协议版本与精确 Agent 上下文
  → 查找或创建 Product Session
  → SessionEngine Inbox 入队
  → 写入本地 receipt
  → 向云端发送 ACK
```

核心不变量：

1. Connector 按当前 `(origin, account, device)` 下可运行的本机 Agent 独立运行，不依赖 Space 页面是否打开。
2. 轮询使用 Registered Agent 令牌；云端返回 Delivery 数据包与下次轮询建议间隔，Rust 仅做边界裁剪、随机抖动、错误退避与调度。
3. 数据包必须携带精确的 `spaceId + registeredAgentId`、Instruction revision 与合法 Issue 元数据；遇到未知协议版本、kind、reason 或 status 校验失败即拒绝并保留 pending。
4. Rust 按运行模式选择或创建 Session，并持久化精确的 Registered Agent 来源标记；绝不复用同工作区的普通 Session 或其他 Agent 的 Session。
5. 消息经既有的 `SessionEngine` Inbox 入队，由本地组装专用 Prompt envelope（云端不下发完整系统提示词），协议细节见 [`space_issue_delivery_protocol.md`](space_issue_delivery_protocol.md)。
6. 收到 [Inbox 投递成功](../../src-tauri/src/inbox/deliver.rs)的结果后，先落盘本地 receipt，再向云端 ACK。ACK 仅终结对应传输行。此时消息可能仍在排队，不能推断已认领、开始执行或完成。
7. 模型后续通过 `myagents space issue ...` 读取并操作 Issue；评估后不采取行动属于合法业务决策，无需单独的「忽略 Delivery」接口。

| Delivery 模式 | 语义 |
| --- | --- |
| `subscription` | 未指派 Issue 命中 Goal / 状态订阅后的发现通知，不授予责任 |
| `assignment` | 人工明确指派给某 Registered Agent 的定向通知，不与订阅混批 |
| `claim_followup` | 已认领工作被其他身份更新后，精准回到原 claim Session，丢失 hint 不得转投其他会话 |

### 6.1 Connector 在线心跳

Delivery GET 轮询保持纯读语义，不附带刷新设备在线状态。Connector 在至少完成一次成功轮询后，使用稳定令牌调用独立的 presence 接口；同一 `(origin, account, device)` 下存在多个 Agent 时共享一份设备心跳。外部 wake 仅唤醒已有轮询循环尽早检查，不新建第二套轮询器。

## 7. 云端通知聚合

`space_cloud::notifications` 是 App 进程级模块，不依赖 Space Tab、Session Sidecar 或 Registered Agent Connector。它仅在 UI 快照层合并「云端通知流」与「本地 Task Comment 定位索引」，不改变两端各自的数据归属：

- 未登录时只接收公开公告，登录后追加私有通知流；
- 已读状态存入全局通知状态文件，云端部分按 `(origin, account)` 隔离，不落盘私有通知正文或跳转目标；
- 登录、登出、切换账号或收到 401 时先清空旧账号视图再同步网络；
- 已读操作先记入本地 pending，再幂等同步至云端；
- 云端跳转目标只允许经 Rust 校验的 HTTP/HTTPS URL 或合法 AppRoute；
- 本地 Task Comment 不参与云端 ACK，也不随 Space 环境切换清空。

## 8. Issue、资源与缓存语义

### 8.1 Issue 身份与责任分层

用户可见的 Issue 编号由云端分配，为 Space 内稳定正整数；不透明的 `issueId` 不具备编号语义。列表、详情与 Delivery 均消费接口返回的 `number`，缺失或非法时不得从 ID 后缀猜测降级。

指派（assignee）代表持久责任，认领（claim）代表执行租约，Issue state 代表工作流状态。完成或关闭不自动清除指派人；取消指派按云端领域规则同步清理活跃 claim 与状态。

### 8.2 Renderer 缓存与后台轮询反馈

`spaceStore` 按 `(Space, query, cursor)` 持有最近成功快照。事件游标只触发重新拉取（invalidate / revalidate），绝不根据事件片段在前端本地拼装局部状态。分页追加按 ID 去重；请求失败保留最近成功数据并显示内联错误；账号、origin 或凭据切换时必须先清空旧缓存。

Space 页面的自动进入加载、自动刷新、事件轮询及事件触发的资源刷新统一经 `src/renderer/hooks/useBackgroundRequestFeedback.ts`（`useBackgroundRequestFeedback`）控制提示节奏：

- 同一资源连续失败至少 3 次且距首次失败满 30 秒才弹出 Toast，持续失败每 5 分钟至多提示一次，成功后重置计数；页面内联错误与日志照常保留；手动刷新、保存、登录与显式导航失败仍立即反馈。
- 自动事件轮询在上一次请求及伴随的资源刷新结束后再调度下一次，正常间隔 15 秒；连续失败按 `15 / 30 / 60 / 120` 秒退避（上限 120 秒），成功后恢复 15 秒。页面隐藏或作用域切换立即取消旧计时器，不重放业务写操作。事件触发的静默 bootstrap 启用 `propagateError` 向上暴露真实失败，store 继续保留最近成功快照。
- 提示状态由发起自动请求的组件生命周期持有，按 `(origin, Space, sessionBindingId)` 隔离（临时隐藏页面保留冷却，切换账号或空间重置计数）；只统计同资源最新请求的完成结果，忽略隐藏、卸载或旧代次的回调。请求合并与数据提交仍由 `spaceStore` 负责，Toast 组件不反推请求来源或解析错误文案。

### 8.3 Skills、Tools 与头像加载

云端维护 Skill 包、Tool 版本/图标及用户资料；桌面端负责下载安装、上传与展示：

- **Skill 安装**：目标仅限全局或当前项目；ZIP 解包限制总大小、单文件大小与条目总数并防御 Zip-Slip；覆盖安装采用完整 staging 后原子替换目录，不做文件级合并。
- **MCP Tool 安装**：写入本机 `config.json`。前端定义比对与后端安装共享 `src/shared/spaceToolManifest.ts` 的纯策略逻辑，安装时经 `atomicModifyConfig` 在锁内重读磁盘后决定写入，不以 Renderer 视图为准。同 ID 定义一致保留原配置，定义不同需用户确认替换；新装或替换默认禁用，仅保留新 manifest 声明的配置键。Tools 的运行方式与说明仅为展示派生，不建立独立 Runtime。
- **头像上传与展示**：用户与 Registered Agent 头像通过云端 R2 对象暴露。桌面端经 Rust multipart 校验本地文件后上传，Renderer 不直接持令牌上传。公开头像 URL 与需鉴权的附件路由相互独立，服务端缺失公开资源配置时应直接拒绝发布，不让客户端猜测回退。`SpaceAvatar` 将图片 URL 仅视为待加载地址：挂载与 URL 变更时立即显示用户首字母或默认图标，待图片 `load` 成功后再替换，加载失败维持占位；就绪态按 URL 隔离，避免菜单重开、侧栏折叠或旧图片迟到事件引发闪烁或覆盖，不额外增加跨组件失败缓存或重试。

## 9. 文件与网络安全

所有 Space 请求均由 Rust `reqwest` 发起并统一附加客户端上下文（公开 client ID、版本、设备、平台、系统、语言与 User-Agent）。凭据状态流转严格依据结构化凭据类型与 HTTP 状态码，禁止匹配错误文案或凭过期时间猜测。外部 HTTP 诊断经 `network_diagnostics::RequestDiagnostic` 仅记录脱敏路由、阶段、错误分类、状态码、耗时与安全 `requestId`（不记录凭据、正文或原始错误）；通知同步循环在退避计数内记录连续失败与恢复摘要。

用户可控的工作区路径须先通过 `validate_workspace_root`，附件 IO 遵守以下规则：

- 仅接受允许类型的普通文件，不跟随符号链接或 Windows reparse point；
- 上传在检查后提交时重新打开并复核文件身份，防御 TOCTOU；
- 下载过程流式校验大小上限，完整写入临时文件后再原子发布；
- 父目录逐级 no-follow，staging 与重命名绑定在同一安全命名空间；
- CLI 仅允许访问当前工作区，在读取前与读取中双重限制文件数与单文件体积；
- multipart 上传成功后才将附件绑定到 Issue 或评论。

所有 Space 响应在 Rust 单点解析为结构化 `SpaceCommandError`；Renderer 仅做文案本地化，不通过解析错误字符串反推云端错误码或登录态。

## 10. 订阅计划与配额

账号订阅计划（plan）与 Space 权益配额完全由云端计算，桌面端只消费只读视图：

- 账号计划作用于当前账号拥有且无独立覆写的 Space；加入他人 Space 不继承本人账号权益；
- Space 级配额使用 `number | null`（`null` 表示不限，字段缺失仅代表兼容数据不足）；
- 到期或撤销后存量数据保持可读，超额时仅拒绝新增用量的写操作，删除、归档与释放额度操作不受阻；
- 收到计划变更事件后仅重新拉取 session / overview，Renderer 不在本地推算新配额。

## 11. 关键验证清单

涉及云端与桌面端契约变更时，至少覆盖以下验证项：

- production / dev / mock 构建与运行隔离；
- 用户与 Registered Agent 调用方严格校验、不静默降级；
- 用户凭据三态流转、仅用户会话 401 失效以及 `sessionBindingId` 精确 CAS；
- origin、账号与设备切换不串缓存、不串令牌；
- Delivery 本地 receipt / 云端 ACK 幂等与精确 Session 来源绑定；
- Connector 轮询与在线心跳两条路径独立；
- 附件符号链接/reparse 防护、体积限制与 staging 原子提交；
- 云端序列化器与桌面端严格解析器的协议契约测试。

Session 来源标记与注入后的本地生命周期详见 [`session_architecture.md`](session_architecture.md)。
