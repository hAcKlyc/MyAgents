# MyAgents IM 集成架构

> 本文定义 Agent Channel / IM 的传输边界、Session 路由、回复投递、交互与生命周期规则。OpenClaw 插件加载、SDK shim、加载期兼容补丁、回复协议重试、Bridge MCP 预热及飞书卡片适配的完整实现见 [`plugin_bridge_architecture.md`](plugin_bridge_architecture.md)；系统提示词与逐轮隐藏消息见 [`system_prompt_architecture.md`](system_prompt_architecture.md) 与 [`system_reminder_protocol.md`](system_reminder_protocol.md)。

## 1. 核心边界

IM 模块遵循「Rust 持有平台连接，Node Runtime 负责 AI 执行」的分层设计：

| 层次 | 负责模块 | 职责 |
| --- | --- | --- |
| 原生传输层 | Rust `src-tauri/src/im/` | 平台连接、入站/出站、重连、访问控制、群激活 |
| 插件传输层 | 独立 Node Plugin Bridge | 加载 OpenClaw 渠道插件并执行插件侧回复渲染 |
| Session 路由层 | Rust `SessionRouter` + `SidecarManager` | peer 到 Product Session 映射、Sidecar 启停租约与消息缓冲 |
| AI 执行层 | Node Sidecar `SessionEngine` | Runtime 调度、提示词组装、工具调用、记录持久化与终态上报 |
| 界面层 | Renderer | 配置编辑提交、运行状态与交互展示（不持有连接或 Session） |

传输层与 AI 进程生命周期相互独立：Sidecar 崩溃时 Rust 可保持平台连接并缓冲新入站消息；渠道停止时必须释放其持有的 Sidecar 租约与 Bridge 资源，不得仅靠刷新配置处理。

当前产品模型为「单个 Agent 拥有多个独立 Channel」。旧版独立 IM Bot 仅保留兼容读取与转发，新能力统一进入 Agent Channel 体系。

## 2. Agent、Project 与 Channel 期望状态

`Project.agentId` 指定关联的 `AgentConfig`，`Project.path` 提供工作区实际目录；`Agent.workspacePath` 仅用于旧数据兼容修复或孤立 Agent。

一条 Channel 是否应当运行由三个条件共同决定：

```text
channel.enabled
  && 凭据与配置就绪
  && 所属 Project 未归档
```

- `agent.enabled` 控制个人助理模式。Team AI 按 `Project.purpose` 识别，心跳、记忆更新和长期记忆进化各自读取子开关。两种模式都不影响 Channel 开关；关闭主动能力不得隐式停掉渠道。
- 工作区归档在持久化归档意图后显式停止全部 Channel 与托管任务；取消归档不修改 `channel.enabled`，由标准自动启动与监控循环恢复符合条件的渠道。
- 启动、停止、热配置、监控重启、代理重建与删除共用按 `{ agentId, channelId }` 定位的生命周期锁；取锁后必须重读磁盘最新配置，防止凭过期快照并发拉起重复实例。
- 历史数据兼容迁移在配置锁内幂等执行，迁移标记只记录已提交状态，不得在后续读取时覆盖用户对主动能力或渠道开关的修改。
- **Agent 模式与主对话绑定**：`Project.purpose === 'team-ai'` 优先进入 Team AI 模式，其余工作区按 `AgentConfig.enabled` 区分 Agent 助理（个人主动）与普通项目工作区模式。Agent 助理模式的 `primarySessionId`、`primarySessionImBindings`、`primaryImAutoBindState` 持久化于 `config.json`，由 Rust 同步至在线 Router 与离线状态。旧主动 Agent 迁移有效的 `lastActivePrivateTarget`；新开启且待首次绑定的 Agent 只自动绑定首个全新私聊，其余由用户手动调整。切到项目工作区时清空指针，保留绑定配置和最近活跃的一路普通私聊关联。进入 Team AI 时停用所有旧绑定，不把原主对话投影到任何私聊。
- **团队主对话**与个人共用主指针和创建锁。Rust 在发布时把 `teamPrimary` 与 `primarySessionId` 一起提交，旧指针按个人处理。先核对当前用途，跨角色时先清旧指针。团队会话创建时持久化 `team:` 范围，换新后仍与个人历史分开。Team AI 主对话没有渠道绑定、镜像和兄弟会话背景板。联系成员复用指定目标与背景的渠道交接，咨询沿用 `session send`。

### 2.1 Project 归属冲突与旧 Bot 迁移

同一 Agent 被多个 Project 声明时（包含隐藏或已归档的 Project），运行视图拒绝加载该 Agent，但不波及其他健康 Agent。所有发现入口必须同时返回冲突诊断，禁止把不可安全运行的冲突伪装成「未配置」。

旧 `imBotConfigs` 迁移由 Renderer 启动维护在既有 `intent → projects → config` 锁序内执行，归属解析统一复用 `reconcileAgentWorkspaceIdentities`：不得按历史 `Agent.workspacePath` 强行认领已被其他 Project 占用的 Agent；无法明确映射或凭据归属模糊的旧 Bot 原样保留，不再按凭据指纹全局清理。

界面仅提供「多个有效 Project 声明同一 Agent」的单一修复动作：用户选定保留方并提交快照，服务端持锁重读校验后，先对「持久化渠道 ID ∪ 运行中实例 ID」并集调用 Rust 停止渠道（避免漏掉尚未发布完成的启动实例），再更新 Project 归属。保留方配置与渠道不动，其余 Project 撤销冲突声明后走标准初始化（可复用独立旧 Agent，不复制原渠道），目录与历史 Session 不变；重复 ID / 重复路径等其他损坏仅报诊断，不做通用合并。

## 3. Channel 生命周期

用户启停渠道经 `cmd_set_agent_channel_enabled`：先在 Agent 意图锁与配置锁内校验并写盘 `enabled`（显式启用时必须校验本次 `enabled=true` 的候选配置，不可拿旧停用态的运行视图误拒），释放文件锁后再获取 Channel 生命周期锁按已提交意图执行启停。配置已落盘但连接启停失败时明确报错并刷新配置，不可静默宣称完成。只要渠道处于「已启用或仍在线/连接中」即提供停止入口，确保用户随时可终止重连；内部临时重连与删除走运行期入口，不改写 `enabled`。群授权的批准、拒绝与移除在渠道停用时也可离线提交，在线实例再同步更新状态或通知。

### 3.1 启动

1. 获取 Channel 生命周期锁并重读磁盘中的 Agent / Project / Channel 配置；
2. 校验工作区路径、凭据、平台能力与未归档状态；
3. 创建 Health、缓冲队列、`SessionRouter` 与平台适配器；
4. OpenClaw 渠道启动独立 Plugin Bridge 并等待插件就绪探针通过；
5. 发布运行实例，随后启动入站循环、事件消费者、监控协程与可选 Heartbeat；
6. 仅当当前实例代次仍为期望实例时，向 Renderer 报告 `Online`。

启动中途若被停止、删除或归档抢占，新实例不得发布，已创建的适配器、Bridge、消费者与 Sidecar 租约在同一次生命周期中清理干净。

### 3.2 停止与恢复

停止按以下顺序执行：停止接收新消息 → 等待或中止当前渠道工作 → 持久化可恢复的 health / buffer / binding → 停止平台连接与 Bridge → 释放全部 `Agent(sessionKey)` 租约 → 按精确代次从运行表移除。

健康检查区分三个正交维度：
- **进程/循环存活**：决定是否重启替换实例；
- **上游网关功能状态**：仅产生 degraded / recovered 诊断，不因短暂上游抖动反复重启进程；
- **AI Sidecar 健康度**：由 `SidecarManager` 独立负责。

### 3.3 通用代理变更

原生适配器与 Plugin Bridge 均消费应用通用代理设置。生效代理变更时，等待当前模型工作门控进入空闲边界后，复用标准 stop/start 按磁盘配置重建传输层；连续变更按代次合并至最终意图，不另建代理专用进程管理器。

## 4. 入站消息与 SessionRouter

<a id="41-并发与-backpressure"></a>
### 4.1 并发与背压

每条入站消息先获取按 peer 隔离的串行锁（`per-peer fence`），再获取 App 级有界并发许可。`SessionRouter` 内部锁仅覆盖短暂的绑定读写，严禁跨 Sidecar 启动就绪、AI 执行或平台回复持有——恢复中的 Sidecar 会通过 Management API 回查同一 Router，持锁等待就绪将造成死锁。普通入站、命令与 Heartbeat 统一走 `SessionRouter::ensure_sidecar` 的「准备 → 锁外创建 → 提交」三段式流程。

```text
平台 / Plugin Bridge 入站
  → 访问控制与群激活校验
  → per-peer fence
  → 解析 Product Session 绑定
  → ensure Session Sidecar 与事件消费者
  → 注册 requestId 对应的 ReplySlot
  → POST /api/im/enqueue
  → SessionEngine 调度目标 Runtime
  → /api/im/events 推送
  → ReplyRouter → 平台发送
```

- **入站串行边界**：IM 渠道的串行等待只持续到消息进入 Rust 有界入站通道，不等待模型终态或平台回复完成；执行排队与追加输入统一由 `SessionEngine` 负责。OpenClaw 飞书、企微、微信与 QQ 插件私有队列的加载期释放机制见 [Plugin Bridge：阶段 4 消息流转](plugin_bridge_architecture.md#阶段-4消息流转)。
- **离线缓冲限制**：Sidecar 短暂不可用时，原生渠道普通入站可进入有界持久化缓冲并按 peer 顺序重放；OpenClaw 携带 `requestId` / `deliveryProtocol` 的协议请求严禁落盘缓冲（其 dispatcher 仅存于当前 Bridge 进程），准备失败或明确拒绝必须立即以终态结束，入队 ACK 不确定时保留原请求按 §5.1 核对。
- **多输入合并与终态归属**：普通桌面与 IM 手动输入共用 `AppConfig` 的 `chatQueueResponseMode` 与 Runtime 实际追加能力（Goal、工具面重建等显式 `turnBoundaryOnly` 优先，Inbox 固定实时）。外部 Runtime 的后续 IM 输入仅在拿到原生消费回执后才并入当前轮次：首条请求保留唯一可见回复，其余并入请求在同一终态收到空 `finalPayloads` 后释放各自的 `ReplySlot` 与租约，不发送第二条占位消息。未确认消费的输入不获取回复权，取消由未消费队列处理，明确未消费则保留原队列项等待下一轮。实时输入在尚未开始原生投递前可按 `requestId` 撤销；Runtime 停止时先结束未确认消费的请求再释放上下文（DSH 的 input journal 仅用于恢复消息展示，不延续已停止请求的回复占用）。

### 4.2 Session Key、绑定与空闲回收

私聊与群聊使用稳定且独立的 peer `sessionKey`。执行租约采用 `SidecarOwner::Agent("{channel_id}:{session_key}")`，确保同平台多个 Bot 服务同一联系人时租约互不干扰。IM 与桌面可共享同一 Product Session，双方各自持有并释放自己的租约。

- **私聊 `/new` 换新**（仅私聊支持，在 `per-peer fence` 内执行）：
  1. 读取源 Session 元数据（已有完整快照原样保留，活跃旧版会话由其 Sidecar 冻结当前有效配置）；
  2. 经 `team_ai::birth_for_peer` 调用 Global `POST /sessions` 创建新 Session（Team AI 优先采用聊天专属配置，否则使用 Agent 最新模板，权限档位固定为该 Runtime 最高无人值守档）；
  3. 在短锁内校验旧绑定后切换持久化绑定（失败仅回滚本次未提交绑定）；
  4. 若旧消费者仍有未结束请求，借 `BackgroundCompletion` 留存至原请求终态后退出并释放旧租约，保留历史与其他界面租约；
  5. `/new` 不预启动新 Runtime，待首条普通消息到达时按需唤醒。
- **主对话聚合与多私聊绑定**：普通会话保持一对一交接；仅当前 Agent 助理的主对话支持聚合多条显式绑定的私聊（入站任务保留精确 `(channel_id, session_key)`）。主对话的桌面换新、私聊 `/new` 或切换 Runtime 先发布新 Session，再由 `primary_session.rs` 提交主指针并同步绑定视图。解绑先准备可重建的持久路由再撤销在线路由与旧租约；退出助理模式时先停共享路由并保护旧历史，待普通私聊关联落盘后再释放指针，降级时按真实私聊活动时间保留最近活跃一路。桌面端主动的不兼容配置切换允许将当前渠道绑定迁移至新 Session（确认框需明确告知）。
- **未完成请求保活与 30 分钟空闲回收**：每个 `ReplySlot` 注册前须按精确 Session 与进程代次向 `SidecarManager` 申请独立 `BackgroundCompletion(im-reply:UUID)` 租约（失败即拒绝入队），覆盖排队、推理、工具调用与等待回答全过程，终态或消费者退出时释放。30 分钟空闲计时只产生候选，回收前在锁外取 `per-peer fence` 复核活动时间与 `ReplySlot`（仍有未完成请求则跳过），先将其他界面的已接收执行移交无头 `BackgroundCompletion`，再释放 Agent 租约并停止空消费者。
- **消费者退出收尾**：取消、代次丢失或任务异常共用退出逻辑——短锁摘取 slots、逐条清理待答交互、向原 dispatcher 交付中断终态、释放独立租约并通知存活 Sidecar 取消。真实终态在执行平台发送前即保存在 `ReplySlot` 中，途中退出时仅对幂等的 OpenClaw 终态重交，原生平台投递结果未知时不重复发消息；短暂 SSE 断线只重连，不当作执行终态。

<a id="43-session-配置与默认变更"></a>
### 4.3 Session 配置与默认变更

IM 与桌面共享「Session 拥有自身快照」策略：`configSnapshotAt` 之后，模型、Runtime/source、推理强度、权限、MCP、插件与官方工具均以该 Session 快照为准，恢复、普通消息与 Heartbeat 不再读取最新 Agent 模板覆盖它；`SidecarManager` 拒绝与持久化执行身份冲突的覆盖请求。

- **默认变更与「全部同步」**：修改 Agent 默认配置仅更新未来新建会话的模板，不自动向普通或 Team AI 渠道推送变更。桌面端「全部同步」为显式本地操作：仅按本次变更字段生成目标值，提交前由 Rust 核对当前路由与 Team AI 专属配置（在线渠道走 Router 与 `per-peer fence`，停用渠道在生命周期锁内读 `state.json`）；兼容更新写入 SessionStore 并应用至活跃 `SessionEngine`，不兼容项经用户确认后新建并持久换绑（主对话走主指针入口）。
- **跨文件锁序**。在线加入主对话、普通路由修改与 Rust Health 写入按 `projects.json.lock → config.json.lock → 渠道 state.json.lock` 的顺序取得所需锁。涉及会话配置同步时，SessionStore 在这些锁内开启 [SQLite 索引写事务](./session_architecture.md#session-index)，重新核对绑定后提交，拦截过期写入。配置保存与 Runtime 应用结果分开反馈。
- **旧数据兼容**：已有完整快照原样使用；活跃旧版会话由对应 Sidecar 冻结有效配置；离线数据无法证明完整配置时拒绝恢复并提示 `/new`，绝不拿当前默认模板伪造旧快照。

### 4.4 私聊模型命令

`/new`、`/model`、`/status`、`/help`、`/start` 仅在私聊生效（群聊命中后静默结束，不入 AI 也不改绑定）；`/provider` 与 `/mode` 已下线，仅返回迁移提示。

`/model` 从 Node 读取与桌面同源的 Provider 顺序、模型清单与就绪状态（含托管 Codex 目录；本机系统 CLI 会话仅展示对应 CLI 模型），按供应商分组并连续编号，不提供 Runtime 或权限选项。每个 peer 仅缓存最近一次成功展示的临时菜单，数字选择绑定该菜单快照；提交前重查可用性并在 SessionStore 写锁内做 CAS 校验：

- **兼容模型**：先写 Session 快照再经 `SessionEngine` 应用（繁忙时下一轮生效）；普通 Agent 随后在配置锁内同步更新 Agent 默认配置并在释放 `per-peer fence` 后刷新 Rust 模板；Team AI 仅更新该私聊的专属配置，不改 Agent 默认值。
- **不兼容模型**（标注「会启用新会话」）：直接创建完整新 Session 并复用标准交接切换该私聊，不二次确认、不修改旧快照。
- 变更后发出仅含 Session ID 的 `chat:session-config-changed`，打开同一会话的桌面 Tab 自行回读刷新。

## 5. ReplyRouter 与渠道投递

### 5.1 请求级回复（ReplyRouter）

`/api/im/events` 提供单调递增序号的可重连事件流：`ImEventConsumer` 持 `since=<lastSeq>` 断线重连，`ReplyRouter` 维护 `requestId → ReplySlot` 映射。

- **原生适配器**：`partial` 节流创建或编辑草稿并做平台分片；`block-end` 定稿当前文本块；终态收尾消息并清理交互与槽位。
- **OpenClaw 渠道**：`ReplyRouter` 按同一 `requestId` 有序透传至 Bridge，由插件渲染并最终投递；终态固定在 `ReplySlot` 中，每轮最多 3 次交接与 15 秒周期重试、5 分钟渲染上限及 `protocol_dispatch_missing` 规则详见 [Plugin Bridge：回复协议与终态投递边界](plugin_bridge_architecture.md#openclaw-回复协议与终态投递边界)。渠道详情页直接从活跃 `ReplySlot` 派生「回复投递待恢复」提示，不新建持久化投递状态，也不篡改 WebSocket 在线状态。
- **Producer 终态核对（`ImRequestRegistry`）**：独立于 20,000 条 delta 环形缓冲，保留最多 200 条、最长 6 小时的终态回执（运行中、排队中及取消未完成项不按沉默时长淘汰）。消费者重连、发现序号缺口或每 15 秒核对周期通过 `/api/im/requests` 查询（状态查询与取消入口位于 `src/server/routes/im-request-lifecycle.ts`）。仅对已返回或回执不确定的 enqueue 允许封闭缺失 ID 并阻止迟到 POST 再次执行；先于 enqueue 到达的显式取消也会留下取消回执。enqueue 遭遇网络异常或 5xx 时不得触发缓冲重放（可能已在 Runtime 入队），需保留槽位与租约核对原 `requestId`。

### 5.2 跨界面会话投递与主对话镜像

`ReplySlot` 仅服务触发它的单次 IM 用户请求；请求结束后，桌面端、Inbox 或后台触发的新轮次不得复用旧槽位，而是通过 `TurnChannelDelivery` 明确决定投递路径：

| 轮次来源 | 用户消息方向 | 助手回复方向 |
| --- | --- | --- |
| Desktop | 绑定渠道 | 绑定渠道 |
| IM 用户请求 | 无 | `ReplyRouter`（主对话同步镜像至其他绑定） |
| Session Inbox / 普通后台消息 | 无 | 绑定渠道 |
| Heartbeat / Agent Channel Goal | 无 | 发起方自行投递 |
| Task 结果 Inbox | 无 | IM 目标走绑定渠道；仅投主对话时无 |
| Memory 或显式静默轮次 | 无 | 无 |

内置与外部 Runtime 各自捕获完整文本块，成功终态后交给 `src/server/utils/im-mirror.ts`（V1 等写盘完成再发，V2 在内存入队保存后即可发，写盘失败不阻断有效回复）。失败、停止、重试撤回、空文本、思考/工具/子 Agent 块及 `NO_REPLY` 均不投递。

**主对话多渠道镜像**：桌面发出的消息按在线绑定逐路分发；某路 IM 入站及成功回复镜像到其余在线绑定（来源私聊自身仍由原 `ReplySlot` 回复，按精确 `(channel_id, session_key)` 排除回环）。镜像的 IM 用户消息带前缀 `[From: <来源渠道名>的用户消息]`（按当前 Agent 配置的 `channelId` 查渠道名，未命名则取平台标识）。每条绑定独立遵循自身的 `auto` / `tool_only` 设置，单路失败不影响其余在线目标；缺少类型化目标的社区插件仍可接收自动镜像。

### 5.3 渠道发送模式与显式发送

`ChannelConfig.messageDeliveryMode` 支持 `auto`（默认）与 `tool_only`，通过配置写入口更新，下一轮生效且不重建 Session。模式在轮次实际开始执行时从 Rust 能力视图读取并冻结（实时追加复用当前轮，排队项在自身轮次开始时冻结），不可凭提示词或全局最近请求推断。

- **规则区分**：自动推送（流式、终态、输入占位、失败提示、桌面镜像、Heartbeat、Goal 待投递）仅在 `auto` 模式发送；显式工具调用、用户明确指定的同会话 Task IM 结果回报与必要控制流（管理命令、权限审批、必答提问）在两种模式下均放行（仍须过权限与目标校验）。`tool_only` 仍正常结束请求流、消费 Heartbeat 待发快照与 Goal outbox，不把执行失败改写为成功。
- **显式发送工具（`myagents im send-message`）**：统一走 Node handler → Rust Management API。Rust 校验调用 Sidecar 代次，按精确在线绑定（离线才读持久绑定）解析默认目标（有歧义即拒绝）；高级 `target` 仅限本 Agent 渠道且已绑定会话不可借 `channelId` 跨连接切换；无绑定会话仅经 `Project.agentId` 找所属 Agent，不凭工作目录反查认领其他 Agent 的 Bot。钉钉显式文本走单次 `send_text_message`（不误用流式开流接口），因无上传能力，`mediaTypes` 为空，混合媒体请求在发送前直接拒绝。附件先过工作区/临时目录规范路径、类型与体积校验；当前会话顺序发送、遇错即停；跨会话先导入目标工作区副本再交给目标 Session，不直接外发。工具能力与 Runtime 生命周期见 [自定义工具指南](sdk_custom_tools_guide.md#统一渠道消息工具)。

### 5.4 跨会话发送与协议身份归一化

跨会话发送由 Rust `src-tauri/src/im/channel_handoff.rs` 编排，复用 `SessionRouter`、`per-peer fence`、模型工作门控与 Inbox：Management API 校验调用方代次、Agent 归属、参数与附件后，按平台规范化目标——命中当前会话直接发送，命中其他会话则携带正文与上下文交给目标 Session（`accepted` 仅表示 Inbox 入队确认，不代表平台已发成功），后续用户回复继续走原入站 Router。

- **平台目标严格解析（禁止按名字猜测）**：原生飞书 `open_id` 经只读接口换取入站 `p2p chat_id`（失败直接报错，不先发试探消息）；Telegram 经 `getChat` 校验（原生适配器尚不支持 `channel_post`，公开频道直接拒绝）；Bridge 飞书发送地址为 `user:open_id` / `chat:chat_id`，入站 Router 键剥离前缀，目录查询使用无前缀原始 ID，新群须有精确 directory 证据；钉钉、企微、微信、QQ 遵守各自 `type` / `idType` 与 `transport_target` 规范。
- **协议身份统一与历史键迁移**：在线渠道的路由键、能力视图与跨会话交接流程统一取自适配器已验证的协议身份（OpenClaw 取自 `/status` / `/capabilities` 的 `pluginId`，安装目录 ID 不再参与新 peer 键）。跨会话投递在 `per-peer fence` 内重读当前 Session，不缓存解析期 ID。启动恢复在取得协议身份后、开放入站前统一将历史安装 ID 键与飞书发送前缀归正为规范键（真实入站键优先；仅存旧别名时保留原 Session 改键；多别名无真实入站键可判定时报错不猜测），归正写入 Health 持久化后才放行入站，不删改 Session 历史。Inbox 校验核对 Product Session、连接 UUID、peer ID/类型与私聊/群聊归属，`platform` 仅作环境描述。

## 6. 权限与结构化提问

Node 侧消息、Heartbeat 与 Memory 路由只能用 `engine.kind === 'builtin'` 区分 Claude Agent SDK 专属逻辑，其余引擎（含 `kind === 'integrated'` 的 Integrated DSH 与外部 Runtime）统一走 `SessionEngine` 非 builtin 路径，禁止再以 `engine.kind === 'external'` 判断，以免丢失 DSH 配置或误入 builtin 入队。

### 6.1 权限审批

新创建的 IM Session 固定采用该 Runtime 的最高无人值守权限档位（DSH 为 `full-autonomous`），已有 Session 保留其快照。在非全自动模式下，权限请求经 IM 事件流交由 `ReplyRouter` 登记独立 pending（支持多条并发，不以单槽覆盖）：Telegram 与原生飞书渲染按钮卡片，钉钉与 Bridge 使用明确的「允许」「始终允许」「拒绝」文本指令（不交给模型猜测）。仅当 Sidecar 返回 HTTP 成功且 `success: true` 后才删除 pending 并刷新界面；停止、重置、终态或超时精确作废对应项。

### 6.2 同步提问能力

`hostInteraction.askUserQuestion` 声明当前渠道宿主承接 Runtime 同步结构化提问的能力：

| 值 | 语义 |
| --- | --- |
| `none` | 缺省值；拒绝并结束同步提问工具调用，不发 IM 错误也不中断轮次，模型改用普通文字澄清 |
| `native-card` | 原生飞书 / Telegram 优先发送按钮卡片，同时兼容文字回答同一 pending 请求 |
| `text` | 钉钉与 OpenClaw Bridge 保证纯文本题目/选项投递与原请求回传（官方飞书插件可用时优先走卡片，详见 [Plugin Bridge：Runtime 同步问答卡片](plugin_bridge_architecture.md#runtime-同步问答卡片官方飞书插件)） |

**约束与安全**：
- 宿主能力不覆盖 Runtime 自身限制：托管 Codex（`managed-provider`）在 IM 渠道下仍禁用结构化输入，由 `external-session` 策略决定改走文字澄清（系统 CLI Codex 无此限制）。
- `PendingQuestions` 在调用平台发送前登记以防快速回调丢失；卡片失败降级文字，全部发送失败则通知 Sidecar 取消提问。Telegram `callback_data` 仅放短 ID 与选项序号以避开 64 字节上限；钉钉走单次 `send_message`。
- 敏感问题在 IM 中一律拒绝，禁止引导用户在普通聊天中发送密钥；所有回调须校验原请求者、有效期并在 Sidecar 确认后才清理 pending。

## 7. 群聊

### 7.1 激活模式与平台能力

| 模式 | 语义 |
| --- | --- |
| `Mention` | 默认模式；仅明确 `@bot` 或 `/ask` 触发 AI，其余消息进入有界群历史 |
| `Always` | 每条消息均触发；模型可回复 `NO_REPLY` 保持静默 |

群消息默认 `isMention = false`，须由适配器或插件提供明确证据。`src/shared/imPlatformCapabilities.json` 是群接收能力的唯一事实表（设置页、Bridge 与 Rust 共用）：微信插件仅私聊；企微、QQ 与钉钉 Stream 平台仅下发 `@` 事件，界面与运行期必须将 `Always` 标为不可用（不改写旧配置，实际生效始终按 `Mention`）；Telegram 与飞书支持全量消息但受平台隐私/权限设置制约。显式入站 `isMention = false` 不会被默认值覆盖。

### 7.2 Prompt 上下文

Rust 管理群激活、待注入群历史与群元数据；原生 `inbound_metadata.rs` 与 Bridge `channel-context.ts` 提取可验证来源事实传入 Sidecar，实际轮次开始时渲染 `CHANNEL_CONTEXT version="1"`（私聊与群聊逐条捕获，桌面直接输入与单条私聊纯文本按 [Runtime 原生命令规则](system_reminder_protocol.md#捕获时机与原生命令) 投递）。群名称按「用户配置 → 平台/插件提示 → chat ID」降级解析。`groupToolsDeny` 仅作附加禁用层，不替代权限模式或工具自身校验。模板、转义与预算见 [System Reminder：Channel Context](system_reminder_protocol.md#channel-context)。

原生渠道在接收时用 `sourceMetadata.isPlainText` 保留消息是否为纯文本，避免媒体下载失败或缓冲重放丢失附件后把说明文字识别成命令。Bridge 与旧数据缺少该字段时沿用已有结构化信息。即使没有引用正文，明确的回复标记也会让消息走普通路径。

## 8. OpenClaw Plugin Bridge 集成边界

OpenClaw 第三方渠道运行在独立 Node 进程中，绝不加载进 Rust 或 AI Sidecar：Rust `BridgeAdapter` 负责进程树、健康探针、发送方注册表与本地 HTTP 通信；Bridge 负责插件加载、OpenClaw 兼容层、按渠道隔离的状态目录（禁用共享 `~/.openclaw`）以及回复渲染。

安装、SDK shim、加载期补丁、回复协议重试、MCP 工具面预热（10 秒软预算 / 30 秒 live map 保护 / 300 秒调用超时）与请求级 `ImBridgeTurnContext` 隔离的完整规范集中在 [`plugin_bridge_architecture.md`](plugin_bridge_architecture.md)。

## 9. Heartbeat、Task 通知与 Goal

### 9.1 Heartbeat 路由与执行

- **Agent 助理与 Team AI** 均由 `AgentInstance` 持有单一 Heartbeat 运行器。定时 tick 与 `/api/im/wake` 取得已发布的主对话，经 `SessionEngine` 唤醒，携带预期 Session、Sidecar 代次与手动文本。就绪后由 Rust 复核工作区可见性、角色、开关与代次。无在线 IM 绑定时仍可执行。非静默成功回复按各在线绑定渠道的发送设置分发。接纳前重新核对工作区和指针，已接纳轮次继续归属原 Session。隐藏、归档或切到项目工作区时停止运行器。隐藏的 Project 保留身份占用，恢复可见后按原配置重新协调。单纯的可见性变化在写锁释放后调用 `cmd_reconcile_agent_heartbeat`，只协调心跳运行器，保留已有 IM 绑定。
- **团队心跳**由 `heartbeat.enabled` 独立控制。新建默认开启，首次升级按旧总开关与子开关的交集写入，`teamHeartbeatIndependent` 标记已迁移。进入团队时重新计算切换前的有效值。只允许当前团队主对话的直接轮次手动唤醒。无回退私聊。显式选择最近私聊的 Task 继续使用 `lastActivePrivateTarget`。

### 9.2 Task 通知

Task / Cron 通知已迁出 Heartbeat 内存队列，统一由 `TaskStore` 持久化待发记录并由 `src-tauri/src/im/task_notification.rs` 按目标选择直接发送或经 Inbox / `SessionEngine` 转述（状态机与重试策略见 [Task 通知策略与投递记录](task_center.md#task-通知策略与投递记录)）：

- **稳定地址解析**：自动回报使用 `ConversationRef { channelId, sessionKey }`。固定渠道的 `recent-private` 仅在该连接内选私聊，Agent 范围允许跨连接并复用 §9.1 的最近私聊规则（均不经 Heartbeat 队列）。首次解析后由 `TaskStore` 锁定聊天地址与连接归属：目标离线时等待，归属变化时失败，不改投其他联系人。
- **同会话结果**。执行 Session 与目标相同时，渠道在绑定校验后直接发送 Task 结果，不广播给其他绑定，不再发起 Inbox 自我转述。工具发送模式仅放行显式配置的回报。既有显式发送回执按执行轮、准确目标和正文匹配，单独的进度更新不影响结果通知。
- **交接与版本校验**：交接前在 `ChannelOwner` 的 `per-peer fence` 内准备目标 Session 并复用 Inbox 租约；排队与执行前按同一投递授权核对当前配置、Router 与主对话 `PrimaryPeerSessions`（回调复检期间不重取交接方 `per-peer fence`）。换绑使旧队列项失效并由通知作业重新解析同一聊天；`auto` / `tool_only` 均允许交接输入，仅控制外发方式。
- **绑定文件版本一致性**：Task 与个人 Heartbeat 的最终 Rust 授权附带本地绑定文件版本，Sidecar 入队前比对版本；DSH 准备完原生输入后按 §4.3 文件锁序核对版本并写恢复日志（Rust 授权调用在文件锁外，Native RPC 在提交后发出）。Task 遇未确认原生回执一律按 `unknown` 结束，即便进程随后停止。

### 9.3 Goal 续跑与投递

在 IM / Agent Channel 会话创建的 Goal 仍归属当前 Product Session：通过统一 Goal 门面创建（不建 Task/Cron），续跑恢复原交互场景，仅 `agent-channel` 续跑将成功文本写入 Goal delivery outbox，按稳定 delivery ID 至少一次投递（缺绑定不 ACK，`NO_REPLY` 静默）。主对话下的 Goal 结果按在线绑定分发，普通私聊沿用单目标 outbox。独立新会话 Goal 需另行设计父/回程归属，不混入当前会话 Goal。

<a id="10-配置与持久化"></a>
## 10. 配置与持久化

`config.json` 持久化 Agent 新会话模板、Team AI 聊天专属配置与 Channel 连接配置。Channel 级不再拥有独立的模型/Provider/Runtime/权限覆盖（旧字段仅只读保留，运行期忽略），但实时拥有凭据、白名单、群规则与 `groupToolsDeny`。所有写入须在配置锁内重读磁盘后合并，Renderer 提交类型化意图并在成功后刷新完整快照。运行时文件（health、有界缓冲、去重记录、peer 绑定）均为可重建派生状态，不得反向覆盖配置或 `SessionStore`；在线时长以当前实例 `started_at` 实时计算。

### 10.1 展示名持久化与启动补查

群聊与绑定用户展示名存于同一渠道配置的 `groupPermissions[].groupName` 与 `userDisplayNames[userId]`，仅作展示（授权、去重与路由始终按 ID，不再拿群名做 ID 迁移）。设置页显示 `名称（ID）`，未知或与 ID 相同则仅示 ID（群聊留空名称示 `（ID）`）。Rust 在配置锁内仅对最新已有 ID 合并名称，不新建授权，不降级群状态，空值或查询失败不清除旧名，变更经 `im:bot-config-changed` 刷新界面。

- 原生 Telegram 昵称与 `username` 严格区分（仅 `username` / 数值 ID 参与白名单）；Telegram `chat.title`、钉钉 `conversationTitle` 与飞书接口返回真实群名进入 `hint_group_name`，空名不生成占位。
- 启动补查统一经 `adapter.peer_names` 仅查已配置 ID：原生渠道总预算 4 秒（Telegram `getChat`、原生飞书接口）；OpenClaw 渠道经 Bridge `/peer-names` 查询（企微受上游接口限制仅返回最近 20 个会话、无分页，不可见旧会话保留已有名称待后续入站补齐，详见 [Plugin Bridge：名称查询](plugin_bridge_architecture.md#渠道上下文身份发送策略与名称查询)）。微信与 QQ 缺失的昵称不猜测；补查不建 Session、不发消息、不改授权。

### 10.2 权限模式与黑名单边界

`src-tauri/src/im/access.rs` 在配置锁内重读最新配置、判定入站权限并合并自动登记：

- **白名单（`review`）与自由模式（`open`）**：字段缺失等价 `review`（含钉钉与空名单 Bridge；打开设置不补写）。`review` 要求私聊绑定、群批准或已绑定成员例外；`open` 在首条真实有效使用中自动将稳定 sender ID 写入 `allowedUsers`（群有效触发同步批准该群；普通群发言、仅发现群与 `/help`/`/start` 不自动登记）。切换模式只改模式字段，不清空已有资格、封禁或会话。
- **黑名单优先级**：`blockedUserIds` 对本渠道私聊及全部群生效，`blockedGroupIds` 对该群所有成员生效；命中黑名单先于绑定、群批准与自动登记直接拒绝（Bridge 静默发终态，不入群历史、命令或 AI）。黑名单与白名单资格正交，互不连锁解除；群发现事件不能将已批准群降回待审核。未知模式或损坏集合直接报错拒绝，不放行。
- **判定时机与防串话**：访问判定发生在分流、媒体聚合与 Session 准备之前，结果写入 `ImMessage.access_admission`（随 `BufferedMessage` 保留），后续缓冲重放、Node 队列与 Runtime 不再复查黑名单。新增封禁只拦截锁序在后的新请求，不撤回已入队请求；旧交互文本回复须精确复核 `pending request ID`、请求者与有效期；Telegram 长消息分片聚合要求发送者 ID 一致。
- **微信扫码豁免**：`openclaw:weixin` / `openclaw:openclaw-weixin` 在能力表声明 `accessControl: false`，仅展示扫码连接，跳过通用模式/黑白名单判定，也不清除历史配置（普通插件支持扫码不自动获得此豁免）。模式与黑名单均支持离线保存，新入站直接读盘生效。

<a id="team-ai-管理投影"></a>
## 11. Team AI 会话管理

Team AI 复用既有 Project、Agent、Channel 与 Session，不另建执行器或数据库。Project 服务在 `projects.json` 写锁内维护 `purpose = 'team-ai'`，以内置 Timo 新建时直接设置团队用途。同名用户模板不推断用途，之后切换模式以当前 Project 为准。桌面端创建团队后打开管理面板并选中新工作区。面板入口默认在侧栏「更多」中，位置由用户的[侧栏布局](../design/app_shell.md#4-全局侧栏)决定。创建工作区不修改布局，调整布局也不影响后台执行。界面规范见 [Team AI](../design/app_shell.md#team-ai)。

### 11.1 聊天身份与历史

- 管理操作以 `(agentId, channelId, sessionKey)` 精确定位（`sessionKey` 仅在单连接内唯一）。`src-tauri/src/im/team_ai.rs` 从配置枚举渠道并合并在线 Router / Health 或离线持久化快照，停用渠道也可只读浏览。
- 联系人名单聚合已绑定用户、已发现群与历史会话（尚无真实路由时 `sessionKey` 为空，仅展身份与空态，不可配置或选为任务通知目标）。私聊 `userId` / `userUsername` 来自真实入站并存于 `peer_history` 以便与配置用户精确配对（群成员不写入私聊身份；原生飞书 `open_id` 与 `p2p chat_id` 不同，缺证据时不按名称猜测）。
- 面板活动期间监听配置与权限事件，窗口激活时补读并配合 8 秒轮询；每工作区同时至多一个在途读取，连续事件合并为尾随补读。群审批通过 `cmd_approve_group` / `cmd_reject_group` 携带 `onlyPending`，在配置锁内核对最新待审核状态防止过期页面覆盖他人处理结果（拒绝仅清当前申请与临时群历史，不永久封禁也不删 Session）。前端在写入确认后推进本地版本防止旧读取覆盖新按钮。
- `peer_history` 持久化为 health 快照中的 `peerSessionHistory`，仅作可重建历史索引（未提交候选不入历史，删除 Session 后保留失效引用不重建）。状态观测按进程代次限量读取且优先当前 Session，浏览不启动 Sidecar 或注册 Tab 租约，明确区分「未运行」与「观测失败」；最近活动时间取 Session 元数据 `lastActiveAt`（Router 的 `last_active` 仅用于进程内 Heartbeat 选择）。

### 11.2 聊天专属配置

聊天历史按来源隔离。同一团队 Bot 从各自的业务对话中积累工作区记忆，回复时核对受众与分享范围。记忆内容不赋予消息发送权或其他聊天的历史读取权。详见[系统记忆维护](./task_center.md#4-managed-task系统记忆维护)。

仅 Team AI 使用 `config.json` 中的 `agents[].channels[].peerProfiles[sessionKey]` 定义该聊天未来新建 Session 的配置（不替代已有 Session 快照，也不修改 Agent 默认值；普通渠道写入受 `channelExecutionConfigChangeError` 保护不可修改该字段）。数据结构定义于 `src/shared/teamAi.ts::TeamPeerProfile`，由 `src/server/utils/peer-profile.ts` 验证与组合（含 Runtime/source、Provider、模型、推理强度与工具，不含权限）。

所有写入统一经 Rust `team_ai::write_peer_profile` 在配置锁内完成：
- **管理页修改**：`UpdateConfig` 在 `per-peer fence` 内调用 Global `/api/im/peer-config/compose` 组合新配置，先保存再尝试应用兼容改动至当前 Session（Runtime 或不兼容模型返回 `sessionApply: skipped` 提示是否新建，本身不创建 Session）。
- **当前会话同步**：`sync_peer_profile` 核实工作区为 Team AI 且该 Session 仍为当前绑定后，经 `/api/im/peer-profile` 读取完整快照写回（私聊 `/model` 与对话页配置更新共用）。在线同步须在 `per-peer fence` 内非阻塞尝试取 Channel 生命周期锁（禁止持生命周期锁反等 `per-peer fence`，防死锁）；离线同步在生命周期锁内核对持久绑定后写入。
- **新建会话与失效清理**：首条消息、私聊 `/new` 与管理页新建共用 `team_ai::birth_for_peer`。遇 Runtime 缺失、Provider 删除停用或模型移除等永久失效时，自动回退 Agent 默认模板创建并返回 `peerProfile: rejected`，Rust 仅在存储值仍匹配时删除失效配置；凭据或就绪类暂时故障不清除配置，缺失 MCP / 插件仅过滤。`clearProfile` 删除专属配置恢复继承；移出 Team AI 后忽略但保留配置，重新加入可恢复。

### 11.3 管理操作与回复

新建、设为当前、改配与恢复均遵循模型工作门控、`per-peer fence` 与 `expectedSessionId` 校验（历史切换仅限本聊天已关联 Session）。换绑不停止旧任务：已入队 IM 请求仍经原 `ReplySlot` 回复，交接的持久化状态、平台通知与新建未绑定结果各自独立反馈，不把后续步骤失败误报为整体回滚。

## 12. 安全不变量

- 私聊管理命令与普通消息统一经 `access::admit_input` 校验，原生适配器仅提供可信平台身份（Telegram 旧用户名仅读 `sender_username`，昵称不授权）。
- 群聊默认 `Mention`，未提供提及证据的事件不得触发 AI。
- 新建 IM Session 固定为 Runtime 最高无人值守权限档位；已有快照保持原值，恢复或执行期不得隐式提权。
- 凭据、Prompt 正文、工具参数、群历史与平台原始载荷严禁写入常规日志。
- 平台请求统一受代理、超时、限流与重试策略约束；401 或无效凭据立即停止或降级，不无限重试。
- 二维码凭据获取仅由 Rust 访问 HTTPS 白名单并归一化响应，Renderer 只持短期不透明 handle；handle 仅校验长度与控制字符（不按字母数字白名单过滤，企微与飞书按各自参数编码保持原值）；企微轮询禁止跟随重定向，会话码不入日志或错误文本；失败提示区分生成、查询、拒绝与过期，绝不覆盖已有有效凭据。
- Plugin Bridge 进程按受管 `ChildTree` 停止，不按进程名扫描或误删未校验目录；所有工作区与附件路径均过规范路径校验，不扩大 Runtime 文件权限。

## 13. 关键实现

| 路径 | 职责 |
| --- | --- |
| `src-tauri/src/im/agent_channel.rs` | Channel 生命周期、锁协调与入站编排 |
| `src-tauri/src/im/access.rs` | 白名单/自由模式、黑名单、绑定与群审批入站校验 |
| `src-tauri/src/im/router.rs` | peer 到 Session 绑定管理与 Sidecar 租约 |
| `src-tauri/src/im/enqueue.rs` | Rust 到 Node Sidecar 的入队转发 |
| `src-tauri/src/im/event_consumer.rs` | `/api/im/events` 断线重连、终态核对与分发 |
| `src-tauri/src/im/reply_router.rs` | 请求级 `ReplySlot` 回复路由与交互管理 |
| `src-tauri/src/im/session_delivery.rs` | 跨界面会话投递与主对话多渠道绑定分发 |
| `src-tauri/src/im/channel_handoff.rs` | 跨会话发送目标解析、协议身份核对与 Inbox 交接 |
| `src-tauri/src/im/task_notification.rs` | Task 通知稳定地址解析、绑定版本校验与交接 |
| `src-tauri/src/im/team_ai.rs`、`team_ai/sync_defaults.rs` | Team AI 会话名单、专属配置读写与默认设置显式同步 |
| `src-tauri/src/im/primary_session.rs` | Agent 助理与 Team AI 主对话发布、角色核对，以及 Agent 助理的私聊绑定与路由同步 |
| `src-tauri/src/im/model_commands.rs` | 私聊 `/model` 菜单缓存、选择与会话切换 |
| `src-tauri/src/im/{telegram,feishu,dingtalk}.rs` | 原生平台适配器 |
| `src-tauri/src/im/bridge.rs` | OpenClaw Plugin Bridge 进程与 HTTP 传输管理 |
| `src-tauri/src/im/{buffer,group_history,handover,health,heartbeat,runtime_change}.rs` | 离线缓冲、群历史、交接、健康快照、心跳与离线配置兼容校验 |
| `src/server/session-engine/` | Runtime 无关的 IM 入队调度与终态输出 |
| `src/server/routes/im-request-lifecycle.ts` | IM 请求状态核对与取消接口 |
| `src/server/routes/im-model-selection.ts`、`agent-im-sync.ts` | 同源模型选择、默认同步与 Session 写入 |
| `src/server/utils/peer-profile.ts` | Team AI 聊天专属配置校验、组合与转换 |
| `src/server/utils/im-mirror.ts` | 跨界面助手/用户消息镜像传输 |
| `src/server/tools/im-bridge-tools.ts`、`im-bridge/mcp-server.ts` | Bridge MCP 工具面预热、代理与请求上下文 |
| `src/renderer/components/AgentSettings/channels/` | 渠道配置表单、状态与访问控制界面 |

Product Session 的创建、删除、恢复与配置快照规则详见 [`session_architecture.md`](session_architecture.md)。
