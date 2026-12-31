# Session 架构

> 本文说明 Product Session 的身份模型、职责边界、持久化、Runtime 绑定、恢复、配置快照与协作机制。具体字段、接口与事件以源码和类型定义为准；Sidecar 进程拓扑见 [`../ARCHITECTURE.md`](../ARCHITECTURE.md)。

## 1. 职责与数据源边界

Session 不是单一内存对象，而是同一产品会话在不同生命周期阶段的几组事实：

| 事实 | 负责模块 / 数据源 | 说明 |
| --- | --- | --- |
| Product Session 身份与元数据 | `SessionStore` | 稳定 `sessionId`、工作区、标题、Runtime 绑定、配置快照等 |
| 当前 Product Session 绑定 | `session-engine/product-session-binding.ts` | 当前 Sidecar 正在服务的 Product Session |
| Runtime 执行身份 | 各 `SessionEngine` adapter | `builtin` 的 SDK Session UUID；DSH / 外部 Runtime 的 session 或 thread ID |
| Sidecar 生命周期与持有者 | Rust `SidecarManager` | 进程创建、复用、替换、owner token 附着与释放 |
| 产品历史（transcript） | `SessionStore` | 桌面展示、全文搜索与历史恢复使用的产品记录 |
| 当前轮次与执行队列 | 各 `SessionEngine` adapter | 请求接收、排队、停止与终态确认 |
| Goal 状态 | Rust `SessionGoalManager` | 独立于 Session 元数据与 Task 的持久化状态 |
| 前端展示视图 | `TabProvider` / `useTabState()` | 仅展示当前 Tab 对应 Session，不反写业务数据源 |

执行层后产生的数据不会自动获得上游写权限：Runtime 返回的 SDK UUID 只更新执行身份，不能替换 Product Session ID；IM 实时配置也不会覆盖已有 Session 锁定的配置快照。

## 2. Product Session 与 Runtime 身份

每个 Product Session 拥有稳定的 `SessionMetadata.id`，用于关联历史、Tab/Sidecar 作用域、工作区、配置快照和产品级状态。底层 Runtime 各自维护独立的执行身份：

- `builtin`（Claude Agent SDK）使用 `sdkSessionId` 作为 create / resume 候选；
- Integrated DSH、Codex、Claude Code 与 Antigravity 使用 `runtimeSessionId`；
- Rewind、Fork 或历史截断边界可以更换底层执行身份，但绝不替换 Product Session ID。

普通新建会话中两者可能数值相同，这只是初始化结果而非不变量。读写元数据以 `src/server/types/session.ts` 为准。

`runtimeBinding` 是已有 Session 的唯一执行身份依据（Agent 的 `runtimePreference` 与 Team AI 聊天设置仅作创建输入）。新建会话同步写入合法 `runtimeBinding` 及兼容字段 `runtime / runtimeSource`；启动迁移在索引锁内补全合法历史行，无法识别的旧组合保留证据并标记 `runtimeBindingCompatibility`，只读历史而不静默回退。Fork 与快照复制完整保留 `runtimeBinding` 或兼容标记。

### 2.1 创建、恢复与 SDK transcript 探测

已有 Session 的主目录不可用时，Sidecar 仍可服务已保存的历史；真正启动 Runtime、执行轮次或读取原生历史时再校验持久主目录。全局技能与命令仅在已存在的主目录下建立子目录；主目录恢复后，首次启动 `builtin` 会重新执行 SDK transcript 探测并保留原有原生身份。

内置小助理以应用数据目录 `~/.myagents` 为主目录，允许操作系统目录重定向（目标必须存在且为目录）；旧版内置受管工作区可沿同一数据目录重定向访问，且须解析到实际数据目录下的同名 `projects` 子目录；其余 Session 主目录与关联目录按保存路径逐项校验。macOS 路径校验允许文件系统大小写差异，并逐组件拒绝符号链接，同时保留原 `agentDir` 供 SDK 查找历史；跨存储路径标识比较继续沿用词法规则。

`builtin` 启动前先解析持久 `sdkSessionId` 候选，再探测对应 SDK transcript：

1. 探测成功且 transcript 存在：以 `resume` 恢复；
2. 探测成功但 transcript 不存在：以同一候选执行全新创建；
3. 探测异常：直接拒绝启动，绝不回退到 Product Session ID 或随机新 ID。

普通创建/恢复中 `sessionId` 与 `resume` 互斥；旧 lazy fork 兼容路径允许 `forkSession: true` 同时携带来源 `resume` 与目标 `sessionId`。`resumeSessionAt` 只限定已选定 SDK 历史的截断点，不证明该历史存在；显式回退与旧 lazy fork 按 [§4.4](#44-rewindforkretry-与-reload-anchor) 保留边界，启动失败时不降级为全新创建或完整历史。

### 2.2 pending 转为正式会话

`pending-{tabId}` 是尚未落盘的新 Tab 临时标识：

- **惰性创建**：普通新 Tab 在首条消息被 Runtime 接收时转为正式 Product Session；
- **显式提前创建**：桌面可在首轮前经 `POST /api/session/birth` 完成 `prepare → owner rekey → commit` 绑定正式会话（起始页发送到系统 Codex / Antigravity 前也走此事务，将模型、推理强度、权限与工具选择写入快照，使首轮与重试共用配置）。已提交的空 V2 会话属于有效会话，不按旧版空草稿规则隐藏。

pending 阶段聊天菜单展示本次启动解析的 Runtime 意图；`chat:system-init` 完成 `pending → real` 升级并被 App 接收后，`TabProvider` 从当前 Session Sidecar 拉取元数据（元数据未落盘时可暂用同一 Session 的实时 Runtime 上报，并按当前 Session ID 过滤迟到回包）。真实 Session 在自身元数据或实时上报到达前，绝不借用 Agent 默认值或其他 Session 的配置。

身份切换由 `product-session-binding.ts` 串行控制，避免分叉出两个会话：V2 通过绑定 CAS 更新内存元数据并由 `TranscriptWriter` 后台落盘；V1 由 `SessionStore` 在历史锁与索引锁内完成元数据发布、历史重命名与失败回滚。后台预创建的草稿以 `materializationState: 'prepared'` 隐藏，提交/首轮接收与回滚经同一 CAS 决定胜负。

Agent 助理工作区的主对话使用已发布的正式 Session：Rust `im/primary_session.rs` 统一协调首次打开、私聊入站、Heartbeat、桌面换新与切换 Runtime，先经 Global Sidecar 发布带完整快照的新 Session，再向 `config.json` 写入 `primarySessionId`。旧 Session 保留既有历史与已接收工作（活跃轮次交由 `BackgroundCompletion` 承接，Goal 保持原持有关系）。

### 2.3 删除

用户删除由 Rust `cmd_delete_session_if_unowned` 统一把关（禁止前端或裸 HTTP 直接删除），必须在单 Session 生命周期锁内同时满足：

1. 无 Task、Goal、IM 绑定或其他非 Tab 持有者，且该 Session 已非主对话；
2. 活跃或恢复中的 Sidecar 不存在未授权持有者；
3. 活跃 Runtime 明确处于空闲（运行中或无法确认状态一律拒绝）；
4. 原写入进程已退出，Global Sidecar 已确认删除或目标已不存在。

到达最终存储结果后，Rust 才释放调用方提交且校验通过的 Tab owner；任何拒绝或失败均保留原 owner。严禁以前端 `isGenerating`、端口探测或列表缓存代替上述校验。

### 2.4 DSH 原生存储

DSH 原生历史使用官方 JSONL codec 持久化，其 `coordination.sqlite` 仅保存 locator、变更日志与文件恢复快照；Host `SessionStore` 维护独立的产品列表、产品历史与恢复日志，两者通过原生 receipt 对账。每个 Product Session 的目录由 `dshSessionOwnedPaths()` 派生，进程换代沿用同一目录；详细规范见 [DSH 集成指南 §4](myagents_dsh_integrated_runtime.md#4-数据与持久化)。

## 3. Session 元数据语义

<a id="31-配置快照"></a>
### 3.1 配置快照

Project 持有 Agent 当前的主目录 `path` 与关联目录 `relatedWorkspacePaths`（变更在 Project 锁内提交）。更换主目录前，`SessionStore` 为可确认归属的旧会话补写 `projectId` 并保留原 `agentDir`。新建会话冻结 `projectId`、`agentDir` 与关联目录快照：继续、恢复、重试与 Fork 沿用原快照，新会话读取 Project 最新值。侧栏与搜索按 `projectId` 归组（尚未读到已发布会话归属时，主对话可用 Agent 关联 Project；缺失 `projectId` 的旧会话仅按唯一本地路径匹配；显式无归属或 Registered Agent 会话不归入本地工作区），打开历史按 `agentDir` 执行。

已打开聊天窗修改配置快照时，必须经 `sessionSidecarFetch` 携带 Tab owner 调用该 Session Sidecar 的 `PATCH /sessions/:id`，同时落盘并更新活跃 V2 绑定（禁止只写 Global Sidecar 再推 runtime config，否则下一轮读取快照会覆盖新选择）。生产 Session Sidecar 只接受自身 Session ID 的 PATCH；未打开会话的标题、收藏等管理修改仍走 Global Sidecar。

单独修改推理强度时，仅当来源会话的 Runtime / source、Provider 与模型与 Agent 一致时才在配置事务内写回 Agent 默认；显式切模时，Session 与 Agent 各自按目标模型保留兼容推理档位或恢复默认，权限保持原作用域不变。

托管 Codex 和系统 Codex CLI 的桌面速度由 `Agent.runtimeConfig.codexServiceTier` 提供新对话默认值。启动页的选择随首条消息创建快照，Chat 只通过对应 Tab 更新 `SessionMetadata.codexServiceTier`。预热先返回真实 UUID 时，只有 `chat:system-init` 中的 `info.pendingProductSessionId` 与当前会话一致且尚无元数据，才沿用待创建会话的默认值与首次配置写入流程。旧会话缺失该字段即标准，升级快照和 Fork 均不从 Agent 补入高速。切换模型时按各自的原有选择检查兼容性，切换来源清除偏好。IM 和自动化执行不读取桌面加速偏好。队列与逐轮覆盖见[多 Runtime 适配](multi_agent_runtime.md#53-codex)。

一旦存在 `configSnapshotAt`，即表示该 Session 独立持有自己的执行配置快照，缺失字段代表产品默认或未固定，不再回退读取 Agent / Project 当前配置。Agent / Project 配置仅用于：新会话模板、尚未建立快照的旧兼容会话、以及独立的 Cloud Registered Agent 跟随场景。IM / Agent Channel 同样拥有完整配置快照，私聊 `/model` 与「全部同步」规则见 [IM 集成 §4.3](im_integration_architecture.md#43-session-配置与默认变更)。

`providerRoute` 为 `builtin` 与 Integrated DSH 持久化产品侧 Provider 类型、ID 与模型；连接参数与凭据在运行时按当前配置动态解析，不写入历史（`providerEnvJson` 仅作旧会话只读兼容输入，新快照移除它）。

MCP 采用分层生效规则——Session 快照锁定所选 ID，`config.json` 维护服务定义与全局开关总闸：

```text
生效集合 = Session 已选 ID ∩ 全局启用 ID ∩ 当前服务定义
```

服务定义变更会刷新 Runtime MCP，但 Project 默认变更不改写已有 Session；新会话与无快照旧会话优先读取 Agent 选择（Agent 存在时不回落到旧 Project 镜像）。MCP 构建失败时由 Query/map 模块保存有界错误码并进入生效快照与 pre-warm 判断，不从期望集合静默消失。

系统 Codex CLI 与 Antigravity CLI 在桌面菜单中将模型、推理强度与权限写入当前 Session 快照。系统 Codex 聊天支持修改工具选择并在下一轮前换代生效（新建会话带 `systemCodexMcpSelectionVersion` 标记可执行，旧无标记会话待用户显式修改后启用）；Antigravity 已有聊天工具选择保持只读。

<a id="32-活跃时间置顶与-tag"></a>
### 3.2 活跃时间、置顶与 Tag

`lastActiveAt` 仅反映有效业务活动，在被轮次生命周期接收的可见工作入队与终态时更新；pre-warm、重放、静默 Heartbeat、Memory 维护和纯历史重写不更新它。`pinnedAt` 仅决定工作区列表置顶顺序，置顶与 Tag 操作均不推进 `lastActiveAt`。

Tag 绑定 Product Session ID（pending 转正式会话时保留，新建与 Fork 各自独立），所有变更由 `SessionStore` 在索引锁内以结构化意图提交，前端不提交全量覆盖数组。

`lastTurnPreview`（最近可见输入或成功助手终态）与 `recentUserQueries`（最近 5 条可见用户提问）由 V1 / V2 `SessionStore` 统一维护，回退、重试、Fork 与历史变更同步重算，供主对话侧栏与兄弟会话背景板共用（旧行可用 `lastMessagePreview` 补足）。工作区迁移后，变更事件同时通知旧记录路径与 `projectId` 当前路径。

### 侧栏会话活动

`projectSidebarActivity` 按产品 Session ID 合并活动。已同步且未挂起的 Tab 以本地状态为准，待确认优先，已确认空闲可排除过期的后台结果。没有 Tab、Tab 挂起或 SSE 尚未同步时，可用后台快照补足。未读、渠道绑定和[定时计划](task_center.md#桌面列表的职责)各有来源，只有被折叠或隐藏的会话才需把提示汇总到工作区。

`useSidebarActivity` 在侧栏展开或浮层打开且页面可见时刷新，监听后台完成、任务关联与执行状态变化，查询完成后约两秒再查。Rust `cmd_sidebar_session_activity` 只查询有持久 owner 的现存 Sidecar，读取 `/api/session-state`，不扫描历史或启动进程。返回前复核会话、进程代次和持有关系，只报告运行或等待用户操作的会话。只有运行中的会话与正在停止的 Task 持有关系匹配时才显示收尾中。查询缺失不能作为轮次结束的证据。

## 4. Runtime 与轮次生命周期

### 4.1 统一入口与角色隔离

所有 Runtime 会话操作统一经 `src/server/session-engine/` 分发，route handler 不自行判断 builtin / integrated / external。`product-session-binding.ts` 串行管理 `prepare / commit / rollback`，仅在 adapter 完成底层准备后发布新绑定。Global Sidecar 严禁建立当前 Product Session 绑定：桌面 pending 创建走当前 Session Sidecar 的 `POST /api/session/birth`，Global 的 `POST /sessions` 仅创建未打开目标；生产角色门禁须纳入回归测试。

版本化（V2）会话不适用旧版空草稿隐藏启发式：已提交的空 V2 会话正常可见，Node 与 Rust 共用 `session-history-visibility.json` 规则表；`prepared` 草稿与系统维护会话独立隐藏。

### 4.2 Builtin Claude Agent SDK

`src/server/agent-session.ts` 是公共外观层，内部状态按职责拆分到 `src/server/builtin-session/`：

| 模块 | 职责 |
| --- | --- |
| `lifecycle.ts` | SDK `Query`、pre-warm、abort、进程代次与 Query 级资源管理 |
| `queue.ts` | 桌面 `realtime` / `turn-boundary` 队列、在途项与入队凭据 |
| `turn.ts` / `turn-lifecycle.ts` | 当前轮次状态、用量求差与 `complete / stopped / error` 终态处理 |
| `config.ts` | 模型、权限、推理强度、Provider、MCP 与延迟重建 |
| `transcript.ts` / `transcript-persistence.ts` | 实时历史、游标、SDK UUID 追踪与持久化变更 |
| `interrupt.ts` | 精确 Query 与排队项中断协调、回执超时与强制关闭保护 |
| `capabilities.ts` | SDK 斜杠命令与 Skill 白名单兼容解析 |
| `message-codec.ts` | 消息 wire 转换与 Playwright 大结果剥离 |

`session-core/` 只放纯策略；`session-engine/` 与 routes 只调用公共外观层。核心不变量如下：

- **Query 身份与热更新**：常驻 `messageGenerator()` 复用单个 Query，每次启动绑定专属 Query 实例身份；`system_init` 仅在身份有效、Product 绑定未变且 SDK Session ID 匹配时才更新元数据，迟到事件一律丢弃。Claude 推理强度支持热更新（按精确 Query 串行调用 `applyFlagSettings({ effortLevel })`：空闲立等回执，忙时延至下轮前，`default` 显式传 `null`；控制失败或 Query 重建不将旧回执当生效；OpenAI bridge 继续逐请求解析）。
- **用量基线与后台通知过滤**：SDK 合并后台任务通知时可能产生 `origin.kind=task-notification`、成功且 `num_turns=0` 的空回执，iterator 在终态、用量、队列晋级或回退边界处理前精确过滤该形态。SDK `result.modelUsage` 为累计快照，`turn-lifecycle.ts` 结合上一快照求差得到本轮增量并持久化；新 Query 从最近一轮快照恢复基线（含 `/compact`），Rewind 自然裁剪基线，`conversation_reset` 记空基线；旧历史首次恢复以扁平 `result.usage` 近似并建立新基线；空通知回执与自动重试不推进基线。
- **队列、停止与中断**：`realtime` 与 `turn-boundary` 共用同一队列；无活跃轮次时，Stop 按精确队列取消本地排队项与未提交项并等待完成（已提交给 SDK 的后续项不纳入取消快照；若输入停在旧 Query 退出等待中，Stop 同步中止旧 Query）。强制发送在有活跃轮次时走中断并晋级，无活跃轮次时直接交接给就绪入口（找不到目标才报 stale）。`interrupt.ts` 按请求与 Query 绑定中断状态：目标一旦被 `turn-lifecycle` 终结即刻释放，迟到回执不可误关新 Query；仅未终结目标适用 5 秒回执超时与 ACK 后 3 秒强关。普通 Stop 不等同关闭 Query，SDK iterator 在停后退出时按本 Query 产生的停止记录收尾而不改判为错误（Windows 无明确根因的 exit 1 仅展示退出事实，stderr 留日志）。
- **后台子任务与 MCP 门禁**：后台 Agent / Bash 与父轮次共享 Query；活跃性严格以该 Query 的 `background_tasks_changed.tasks` 整表为准（排除 `ambient`），用于延迟重建与 Goal 门禁；同一 `task_id` 恢复时通过递增 `run_id` 区分不同运行并防止旧 run 迟到事件覆盖新状态。MCP pre-warm 是软观察（不阻断业务轮次），MCP 表面替换则是轮次边界的串行栅栏。

### 4.3 外部 Runtime

外部与集成 Runtime 的进程、队列、配置、历史与终态分别由 `src/server/runtimes/external-session/` 管理（经 `external-session.ts` 暴露）。配置操作与消息共享同一队列，传输写入开始后的异常视为回执不明，进程 idle 不代表轮次成功，详见 [`multi_agent_runtime.md`](multi_agent_runtime.md) §6。

<a id="44-rewindforkretry-与-reload-anchor"></a>
### 4.4 Rewind、Fork、Retry 与 reload anchor

Rewind、Fork 与 Retry 统一由 `SessionEngine` 入口编排：adapter 负责原生历史操作与执行顺序，`SessionStore` 负责产品历史、元数据与提交结果，前端不自行拆分请求或补发。

| 操作 | Product Session 身份 | 跨 Runtime 通用语义 |
| --- | --- | --- |
| **Rewind（回退）** | 保持原 ID | 产品历史截断至目标用户消息之前，原生续接对齐同一边界 |
| **Fork（分叉）** | 创建新 ID | 先建立精确原生分支，再发布完整产品历史与独立附件副本 |
| **Retry（重试）** | 保持原 ID | 在同一 mutation 作用域内先完成 Rewind，再按普通桌面输入重新入队（入队成功 ≠ 轮次成功） |

#### Builtin SDK 锚点与 Rewind 边界

- **输入关联与恢复锚点分离**：SDK 输入队列 UUID（`sdkInputUuid`）仅作提交关联，不是恢复锚点；Replay、assistant-start、result handoff、`tool_result`、子 Agent、本地命令与 `isQueuedCommand` 均不得写入 `sdkUuid` 锚点。恢复锚点只能来自真实原生 user / assistant 内容事件或经 SDK 历史核验的普通 root user 记录。文件 checkpoint 同样仅使用经核验的 root user UUID。
- **截断边界规则**：Builtin Rewind 以保留前缀末条原生内容的精确 chain UUID 为边界（可跳过显式标记 `messageKind: 'diagnostic'` 且无原生锚点的纯产品诊断；第一条真实内容缺锚点时在文件操作前直接报错，不向前猜测；原生前缀为空或全为诊断时才分配新 SDK 执行身份）。
- **回溯后停止**。停止保留已提交的输入和已完成的工具结果。服务商临时错误触发的隐藏重试在实际提交时按顺序关联到原用户行（`sdkRetryInputUuids`），只用于核验同一轮的原生输入，文件检查点仍以首次输入为准。下次 Query 启动时，若显式回溯点之后已有停止轮次，按产品轮次和 SDK 原生输入核对这轮的实际末端。回溯、重试保留该轮时复用同一规则。紧随助手工具调用的对应结果可作为上下文截断点，不写入产品消息的 `sdkUuid`，也不充当文件检查点。下一轮预先展示的用户消息不参与计算。原生预检通过后，按当前会话绑定和原值更新显式恢复点，后续发送失败时保留该位置。普通冷启动推导的恢复点仍是临时提示。
- **可恢复性判定**：仅靠 UUID 出现在产品历史、原始 JSONL 或 `getSessionMessages()` 中，不能证明它位于当前可恢复分支——由原生 Query 决定。Builtin 回溯和重试在修改文件、终止原 Query 和截断历史之前，用空输入、不落盘的临时 Fork 验证同一来源与精确 UUID。预检失败或超时返回 `rewind_unavailable`，界面保留原对话及草稿并提示。预检后若原生记录再变化，或旧版本已提交坏锚点，实际启动拒绝时保留显式边界并报错（不清除锚点、不恢复更长历史、不自动重放；遇 `No message found with message.uuid` 展示恢复提示，用户可通过从更早合法消息重新 Rewind / Retry 覆盖坏锚点）。显式边界随 `sdkResumeSessionAt` 提交，新一轮成功后先正常结束该 Query 让 CLI 发布新 selected head，再解除边界并发布产品终态（配置重启仅可在此之后）。
- **显式边界失效**。SDK 启动抛错或零轮失败明确指向本次发出的 Rewind / Fork UUID 时，停止在本次加载期间重试这个位置。先终止输入准备，再统一结算未派发的消息。已经展示的用户输入保留一份，尚未展示的桌面排队输入在当前 Tab 保留为可重试消息。空预热失败没有权限改变上一轮终态。回溯到其他位置后可继续，冷启动由 SDK 重新验证原边界。
- **文件回退与 `reloadAnchor`**：文件恢复经现有 Query `rewindFiles` 完成（独立 Fork 只重映射对话 UUID，不继承源会话文件检查点，分支内新消息支持新检查点）。旧记录加载时推导的 `reloadAnchor` 优先级低于显式边界；若 SDK 在零模型轮次明确拒绝该临时推导锚点，清掉临时锚点后以 bare resume 重试（宽松兼容策略，严禁用于显式 `sdkResumeSessionAt` 或 Fork 边界）。

#### Fork、Retry 与响应确认

- **Fork**：新 Fork 先完成原生历史分支（`builtin` 同步映射 SDK UUID），完整配置复用 `snapshotForForkedSession`，不继承来源的 Agent 身份、Goal、置顶或 Tag。旧 lazy fork 仍可按记录的 binding/source 解析源历史并继续 Fork，新请求不再产生 lazy fork。调用方携带稳定 `targetSessionId`（元数据 `forkOrigin` 关联来源），丢响应后重复查询/重试已发布目标返回既有结果；打开 Tab 失败不删除已发布分支。V2 发布与附件复制见 [`session_transcript_v2.md#生命周期与显式操作`](session_transcript_v2.md#生命周期与显式操作)。
- **Retry**：统一经 `POST /chat/retry`（`/chat/external-retry` 为同义别名）进入 adapter，可选携带当前 `model` / `reasoningEffort` 发送意图（不依赖预热默认模型，也不反写展示模型）。`builtin` 使用可重入串行 mutation scope，外部 Runtime 持 mutation lease 保留期间新入队消息并将重放排至队首。不支持精确原生回退的 Runtime 返回明确能力错误，不以只截断产品历史冒充。Codex 与 DSH 的原生分支差异分别见 [Runtime §5.3](multi_agent_runtime.md#53-codex) 与 [DSH §10](myagents_dsh_integrated_runtime.md#10-forkrewindretry-与-delete)。
- **分项结果与 Stop**：响应必须区分会话提交、重发接收与文件恢复结果；传输失败时前端回读历史，不拿旧快照覆盖也不自动重发。Stop 结果由 `SessionEngine` 确定：回执或超时不代表轮次结束，前端等待执行事件并在缺失时拉取 `/api/session-state`，丢弃过期代次的结果。

#### 桌面「新对话」与接续会话

- **新对话 / 切换 Runtime**：经 Rust `cmd_new_desktop_session` 校验来源 Tab owner。主对话由主对话协调器发布新 Session 并同步主指针与 IM 绑定；普通对话由 App 经 Global Sidecar 发布新目标。主按钮继承最新 Agent 配置，运行环境菜单显式指定 Runtime 并更新 Agent 默认（Team AI 保持隔离）。连接目标实时基线后释放旧 Tab owner，并通过 `BackgroundCompletion` 承接旧会话已接收的工作；清空展示视图（`pending → real` 与同会话重连不清空）。
- **接续当前会话**：来源须有正式 Session ID；App 将一条可见接续请求绑定到新发布目标，引导目标 AI 用 `myagents session get` 读取来源历史，目标保持独立的产品历史与原生 Runtime 身份。

## 5. Goal 与跨 Session 协作

### 5.1 Goal

Goal 是当前 Session 的独立持久化状态（存于 `session_goals.json`），不嵌入 Session 元数据，也不复用 Task / Cron。`SessionGoalManager` 为唯一管理方，同一 Session 最多存在一个未完结 Goal。

Goal 只管理 `objective`、状态、结束条件、权限策略、当前轮次门禁、统计与投递 outbox；Runtime、模型、Provider 与 MCP 仍归当前 Session。Goal 轮次复用现有 `SessionEngine` 队列，在真实轮次晋级边界按 `goalId + queueId + sidecarGeneration` 认领并拦截旧实例迟到回写；Pause、Cancel 与终态先持久化再精确停止对应轮次；关闭 Tab 只释放 Tab owner，不停止 Goal。

自动续跑为单次调度，仅在上一轮终结后安排，由 `SessionGoalManager` 线性判定截止时间、次数上限、用户控制与 `aiCanExit`。续跑准备与真实晋级前后均复核会话忙碌与后台任务活跃性（`builtin` 在最后一次异步等待后做同步检查），存在未结束后台工作时返回 `goal_work_pending` 并以 5 秒间隔重试（不调模型、不计轮次或失败，仍做状态与结束条件校验）。产品规则见 [`task_center.md`](task_center.md) 与 [`task_provider_routing.md`](task_provider_routing.md)。

<a id="52-session-inbox-与事件"></a>
### 5.2 Session Inbox 与跨设备协作

`historyScope` 记录宿主核实的历史归属。普通聊天以 Agent、连接、会话键、聊天类型和目标的摘要做等值核对。IM 首条入队前已创建快照，首次确权须同时核实当下绑定与无消息、无轮次、无恢复异常的 V2 渠道会话，不能以 metadataBirthPending 判断。出现混用或存量独占归属不可证实时不授予聊天访问权。Inbox 在实际消费时合并来源限制，含无需回执的请求，工作会话在创建时持久化限制。委派消息在产品消息来源中保存原始范围，桌面重试将其带入新的执行轮并重新核验，不重放回执。重试 send.request 时只从可见载荷构建单向事件，重新组合当前环境上下文。自动回执和观察通知在回退历史前拒绝重试。缺少可信来源的旧协作请求在重试时禁止读取历史。DSH 恢复时从原生操作对应的产品输入及同轮插话重新取交集。已消费但尚无轮次 ID 的插话按原生会话与操作 ID 匹配，恢复中无法核实目标时禁止读取。TaskStore 在创建时保存发起范围，执行、改回 running 与结果通知均通过当前任务记录重新校验。任务派发时将 TaskStore 核实的范围写到该条输入，供重试和 DSH 恢复使用，不改变复用的桌面会话默认范围。未保留来源的旧任务输入在重放时禁止读取历史。来源交集为空时拒绝读取，提示词和客户端参数均不能声明权限。

来源随普通回执、观察结果和延迟任务传递。通知默认目标不代表 IM 发起者，只有实际入站消息携带的连接和聊天键参与私聊委派校验。任务历史关联不改变后续桌面轮的发起者。混用会话本身不可供受限聊天回读，同一聊天仍可从已核实的独立轮次搜索其他有明确归属的历史。受限来源只能触发授权一致的已有任务，向已归属某个聊天的工作会话注入其他来源前须撤销该聊天对整段历史的访问。已绑定私聊发起的本地委派记录主会话和绑定摘要，读取时由 Rust 按当前配置复核，解绑后失效。跨设备可以在本机复核后直接查询，远端委派无法复核本地绑定时按受限来源处理。


`myagents session start / send / watch` 使用结构化 `<myagents-session-event>` 经管理接口进入目标 Session 的 Inbox 与 `SessionEngine`，包裹在隐藏 `<system-reminder>` 中（外部正文须中和协议标签）。协议以 `sourceKind` 显式区分 `internal-session`（要求真实 `fromSessionId` 且支持回传）与 `external-cli`（无来源 Session 且不注册回传）。

- `send.request` 派发工作（界面仅将可见 payload 展示为用户气泡），`send.result` 在终态后回传；
- `watch` 按注册时真实活跃度返回 `already-idle` / `completed` / `error`，未确认投递前不清理 pending watch；`session watches / unwatch` 仅管理调用方自身观察（单 ID 缺失报 `WATCH_NOT_FOUND`，未确认取消报 `WATCH_NOT_CANCELLED`，取消不停止目标轮次，也不撤回已入箱通知）；
- 后台创建目标仅在 Runtime 派发认领成功后才取消 `prepared` 隐藏；各层外层超时均大于内层确认超时，传输异常、不可解析 ACK 与外层超时统一视为 `admission_unconfirmed`（不自动重试），仅明确拒绝才算失败。

#### 新会话启动覆盖与权限天花板

本地与跨设备新建 Inbox 共用同一创建入口。本地 `session start` 可携带一次性 `SessionBirthOverrides`（定义于 `src/shared/sessionPermissionCeiling.ts`，支持 `workerOrigin`、`runtime`、`runtimeSource`、`providerId`、`model`、`reasoningEffort`、`permissionMode`），经 4-tier 权限天花板校验且绝不改写 Agent 默认配置：在写入 `prepared` 快照前按当前持久化状态复检并写入新快照（跨 Runtime 切换时按目标 Runtime 清洗 `providerId / model / reasoningEffort`）。创建完成后，各 adapter 在 Inbox 接收时必须从已写入的 Session 快照捕获权限、模型、Provider 与推理配置，不沿用引导期空状态；`builtin` 创建 Query 时若尚未收到显式 MCP 配置，同样从目标元数据解析并应用全局开关。DSH 原生 Plan 状态只更新 Plan 模块，不改写 Session 权限快照。

#### 实时投递、只读分页与跨设备传输

- **Inbox 固定 `realtime`**：不读取手动输入偏好 `chatQueueResponseMode`；原队列可在当前轮次安全消费点接入 Inbox 请求，并以原生消费回执确认上屏与同轮多请求结果关联（`reply` / `watch` 通知不触发自动回复）。
- **`myagents session get` 只读读取**：不进 Inbox、不唤醒 Runtime；合并持久快照、活跃内存与流式视图，按协商格式提取可见正文与顶层工具名后再分页（新版保留纯工具消息，疑似结构化 assistant 解析失败即拒绝，绝不回退原始 JSON）。活跃状态共用 `projectSessionActivity` 三态；当前 Session 的分页经 Rust 发往 owner Sidecar 的 `POST /api/internal/session/text-page`（须登记为 Session 角色路由），传输或响应异常时释放旧句柄重试一次，区分 `SESSION_OWNER_UNAVAILABLE` 与 `SESSION_OWNER_INVALID_RESPONSE`。
- **跨设备传输**：经 Rust `agent_network` 接入同一 Inbox，不另建 Store 或队列。冷准备释放生命周期锁并保留临时持有者，取得网络 permit 后复核身份再交 Node，以 Node 收据为准（远端 ACK 丢失返回 `Unconfirmed`）。`networkReturn` 关联存于原 turn / watch 模块，经身份作用域 return registry 回传，协商恢复能力后支持断线窗口内恢复终态投递，详见 [`agent_network.md`](agent_network.md)。

<a id="工作-agent-出生与运行"></a>
### 5.3 工作 Agent 创建与运行

工作 Agent（Worker Agent）预设保存在工作区 `AgentConfig` 中。Fresh Inbox 在转为正式会话前核对预设执行指纹，并在 Session 元数据写入不可变的 `workerOrigin`。运行时沿用既有权限模式，同时由各 Runtime 直接拒绝需要人工原生交互的请求（打开其 Chat Tab 或恢复 Session 均不解除该约束；Builtin 细节见 [`sdk_canUseTool_guide.md`](sdk_canUseTool_guide.md)）。Fork 复制执行快照，但以独立普通会话身份创建，不继承 `workerOrigin`。

### 5.4 Channel 跨会话交接

`myagents im send-message` 指向其他渠道会话时，由 Rust Channel 模块解析目标 Router peer key（同会话直接外发）。目标尚无绑定 Session 时复用 `ensure_peer_snapshot` 与 `ensure_sidecar` 建立正常绑定及快照，不伪造入站消息也不修改授权；持有 peer fence 与 model-work gate 完成 `prepare_existing_delivery` 与 Inbox ACK。

`send.request.channelHandoff` 为宿主可信数据，目标在入队与派发前均核验实际 Product Session、连接 UUID、peer ID 及私聊/群聊归属（不从 XML 推导）。目标按常规 `realtime` Inbox 消费（图片走 `SessionEngine.images`，文件沿工作区引用保留），发送模式由目标本轮锁定，不建立 `replyBack` 也不自动回传整个私聊结果。

<a id="task-结果事件"></a>
### 5.5 Task 结果事件

`task.result` 是本地 Inbox 类型化事件（不走 `replyBack` 或跨设备网络），IM 目标按固定 `ConversationRef` 寻址，主对话经主对话协调器寻址。`admitTaskNotification` 复用 `enqueueInboxMessage` 与精确 `dispatchAcceptance`，被目标 Session 真正接纳后即向 `TaskStore` 回报 `handed-off`（执行 Session 即目标时不自我转述，IM 执行结果由渠道直接投递，纯状态仅追加记录；`automation/task_notification` 不触发二次桌面通知）。完整的通知策略、合并规则、投递状态机与重试机制见 [`task_center.md#task-通知策略与投递记录`](task_center.md#task-通知策略与投递记录)。

### 5.6 Registered Agent 来源

Space Issue Delivery 复用 Inbox 接收，使用专用 `<myagents-space-issue>` reminder 与持久化来源标识。Registered Agent 身份必须同时绑定精确 `spaceId` 与 `registeredAgentId`：缺失、畸形或普通桌面来源一律校验失败即拒绝，绝不因同工作区或单次投递把普通 Session 提升为 Registered Agent；Fork 始终重置为普通桌面来源。详见 [`space_issue_delivery_protocol.md`](space_issue_delivery_protocol.md)。

<a id="6-持久化与恢复"></a>
## 6. 持久化、连接恢复与窗口生命周期

### 6.1 MyAgents 历史与原生存储

<a id="session-index"></a>
#### Session 元数据与升降级兼容

[Rust 启动入口](../../src-tauri/src/session_index.rs)在单实例检查后、创建会话读写者前激活 `~/.myagents/sessions.sqlite/`。只有宿主可以创建库。首次正常升级检查原宿主 PID 和带原生启动标识的 Sidecar，等待退出并取得原 `sessions.lock`。只有仍有写入者、无法建立可信索引或无法完成持久化等整库问题才显示重试与退出。启动检查在后台线程与日志等初始化并行。创建 WebView、启动 Sidecar、恢复任务与渠道绑定前必须等检查完成，避免用暂未补入的会话做缺失判断。

1. 以原始字节保存旧索引。BOM 只在解析时去除。逐条核对 ID、目录、格式、字段原文和 SQLite 完整性。正文冲突不影响导入已确认的元数据。若旧行缺少格式标记且同 ID 已存在可核验的 V2，优先登记 V2。首次导入不转换 V1 正文。重复 ID（含大小写冲突）、重复字段、未知格式和不能无损往返的数字仅隔离相关行。[恢复逻辑](../../src-tauri/src/session_index/recovery.rs)只接受边界确定的完整顶层元素，较新的完整 `sessions.json.tmp` 仅在与已确认记录一致时补缺，采用时另存 `recovered.tmp.json`。损坏列表中没有可信行时不建空库。旧预览截断留下的孤立 UTF-16 代理项仅在 Rust 显示投影中替换，库与备份保留原文。
   [恢复表](../../src-tauri/src/session_recovery.sql)中的 `unresolved_sessions` 保留待核对的 ID。对这些 ID 的存在性查询返回错误，阻止任务和渠道因误判会话已删除而换绑。正文文件名仅能用于阻止 ID 复用，不能证明工作区归属。
2. 提交并清空候选 WAL，关闭连接并同步目录。复核原件及进程后，以不覆盖目标的目录改名发布。保留原路径 `sessions.json`，另行原子发布独立的 `sessions.json.pre-sqlite` 作为激活标记和首次原件，全新安装时为 `[]`。库内 `original.json` 用于核对中断的发布，`identity` 对应库内 `store_id`。业务只打开已激活的 `index.db`。丢库、损坏、身份或版本不符均不能建空库或回读归档。
3. [共享表结构](../../src-tauri/src/session_index.sql)保存产品 ID、整行 JSON 与提交版本。单条、批查和变更读取走索引。工作区筛选按稳定 ID 取候选，目录与权限仍由调用者复核。[Node 存储入口](../../src/server/session-index.ts)使用内置 SQLite，Rust 通过 rusqlite 读写。使用 WAL、FULL 和 fullfsync。普通写入在短事务内读取最新行，实际改动推进一次 `catalog.seq`。删除和换 ID 同时更新 `last_delete`。正文与索引分别加锁。Node 只在获取事务前异步等待写锁。
4. 删除元数据与登记 `pending_removals` 一起提交。Node 在原会话文件锁内清理指定格式正文及该操作拥有的附件，成功才释放文件名。提交失败不会删正文。清理中断时 Global 启动后在后台逐条尝试，遇锁跳过。清理前核对同事务登记的正文和附件文件身份、大小和时间。涉及附件时在会话文件锁内、索引事务外遍历对应子目录，库内只保留目录摘要。缺少证据或文件变化时保留现存文件及 ID，未完成前拒绝同名新建。回退快照只列出存活会话，不等待物理清理。换 ID 仍按原迁移协议核对两端文件身份，不能套用普通删除。
5. 切换后备份和恢复必须先停写。完整保留数据目录、库与 WAL、正文及附件的同一时点副本，在副本上验证身份、完整性、正文格式、待恢复意图和删除结果。无可证实的最新副本时保留现场，向用户说明能确认的时点。禁止用迁移前归档覆盖生效库。详见[更新排障](auto_update.md#session-upgrade)。

**与 0.6.3 交替使用**

- [兼容逻辑](../../src-tauri/src/session_index/compatibility.rs)只在宿主运行。日常会话只写 SQLite。全新空库由已有的元数据监听线程在首个可见会话出现后尝试生成首份快照。缺少旧索引的已激活库从当前有效行补建，保留其他文件和归档。
- 正常退出和 Windows 安装更新前，关闭新进程入口并确认相关写入进程已退出。`catalog.seq` 有变化或成功处理过旧版改动时，持旧版锁，从 SQLite 一致视图按原文导出。复核文件身份，临时文件同步后同卷原子替换，再登记已发布版本。中断或停写未确认时，旧版只能依赖最近一次成功的快照。未处理的旧文件不能被覆盖。
- 再次启动先核对文件身份、大小和高精度时间。没有旧写入迹象且特征未变时跳过旧索引内容。特征变化或不可靠时，在确认停写、取得旧版锁后核对 SHA-256，等内容只更新文件特征。内容变化时按 ID 查重，只对候选新增项核对元数据、目录、正文和待恢复操作。新行与提交版本一起落库。无冲突时同事务登记已处理输入，冲突或缺失正文时保留原件供重试，不影响其余有效新增项。V2 已确认的有效前缀允许末行写入中断，完整行校验失败仍待核对。
- [兼容表](../../src-tauri/src/session_compatibility.sql)为 v1 追加。`deleted_sessions` 由删除触发器同事务登记被移除或换号的旧 ID，只保存 ID，清理正文后仍保留。只有旧索引补导会排除这些 ID。早期开发库可从原始归档核对已移除的 ID，缺少可信基线且发生过删除时保留不明来源的差集。
- 0.6.3 会把同 ID 的 V1、V2 并存判为冲突。按需升级后仍保留 V1 原件的会话，在 0.6.3 中可能无法打开或续聊。请使用当前版本继续，不要为回退而删除原件。
- 两版必须先退出再切换。已有 ID 的标题、权限、运行绑定和删除状态不通过旧文件覆盖。两版共用正文和附件，旧版续聊可能改变正文，预览、统计和原生续接状态不保证同步。旧版删除正文后，SQLite 仍可能留有索引，不能据此还原消息。该兼容范围不覆盖其他业务数据或任意版本的双向同步。

可用 `cargo test --manifest-path src-tauri/Cargo.toml --locked --lib --no-run` 构建测试程序，再运行 `node scripts/check-session-compatibility.mjs <测试程序路径>`。脚本从本地 v0.6.3 标签读取旧版代码，使用临时主目录和独立进程往返验证。

**正文锁与旧锁恢复**

- V1 和 V2 都通过 [会话正文锁](../../src/server/session-transcript/lock.ts) 串行访问同一会话。每个会话在 `session-locks/guards/<id>.db` 上用独立 SQLite 连接执行 `BEGIN IMMEDIATE`，不写业务数据。关闭连接或进程被强制终止时，操作系统释放文件锁。保留空文件，运行中删除或替换会导致不同写入者锁住不同文件。正文锁内可以提交短索引事务，多会话操作按稳定 ID 顺序获取锁。
- Rust 在启动时通过 `sessions-upgrade.guard` 串行化旧锁恢复和首次迁移。核实旧写入者已退出后，只对旧版 `sessions.lock` 和 `session-locks/<id>.jsonl.lock` 检查 Node 持有者。PID 已退出，或可读取的进程信息确认该 PID 已被无 Sidecar 标识的进程复用时，复核完整持有者标识再回收。缺少 owner 文件的旧正文目录锁沿用超龄回收规则。已确认无旧写入者且旧索引未变时，无须获取旧列表锁。仍有持有者且身份不明时保留保护。Node 读取正文前仍等待遗留目录锁释放。超时返回 `FileBusyError`，不以空历史覆盖原文。

`SessionStore` 只在执行持有者激活会话时[按需转换 V1 正文](session_transcript_v2.md#存量会话按需升级)，保留 `sessions/` 原件。新建、Fork 及升级成功的会话读写 `sessions-v2/`，未转换的旧记录仍在列表中。预览、导出及 CLI 读取不触发转换。搜索、全局消息用量统计和自动记忆扫描只处理 V2。

产品历史与 Runtime 原生存储各司其职：前者服务 UI 展示、搜索、列表与跨 Runtime 产品恢复，后者服务 SDK/CLI 续接、上下文连续性与分支能力，两者通过显式身份与回退边界对齐，互不替代。

### 6.2 恢复布局与打开分支

桌面恢复布局时按原顺序把候选 Chat 的会话 ID 与主目录交给 `cmd_can_restore_sessions`。Rust 一次读取索引，按会话和规范化路径逐项匹配。同一 ID 的不同目录须分别判断。读取失败与确认不存在分开处理。这个结果只供本次恢复筛选，实际绑定仍由 `SidecarManager` 决定。

从 Chat 创建分支前先查当前 Tab 容量。异步创建完成后还要复查，若此时名额被占用，保留已发布的分支并提示从历史打开。不要为清理 Tab 回滚已保存的 Session。

<a id="63-rest-snapshot-与-sse"></a>
### 6.3 REST 快照与 SSE

Rust 按 `(sidecar key, generation)` 代理控制请求与 SSE；每次进程替换生成新代次，旧代次的响应、终态、活跃状态与通知资格一律丢弃。

历史 Tab 通过分页 REST 读取历史与状态，再按 revision 接收 SSE 增量：SSE 建连只返回状态、实时行与 `snapshotRevision`，不重放冷历史；版本一致的重连无需重读，存在缺口时（即便后端空闲）走 REST 恢复，详见 [`session_transcript_v2.md`](session_transcript_v2.md)。SSE 断线不等于用户取消，轮次继续执行并落盘。

修改快照、队列或交互卡片的事件必须携带 `sessionId` 并经 `sessionScopedEventGuards.ts` 校验：`pending → real` 可沿用连接，普通 `real → real` 导航必须切换到目标 Tab。桌面换新时旧新 SSE 各自独立订阅，待目标 `chat:init` 或同代快照就绪后再释放旧订阅与旧 Tab owner。

前端活跃态仅由 REST 快照与 `chat:status` 驱动：`chat:message-complete / stopped / error` 只结束单轮展示，不直接置空整个 Session 状态（`builtin` 有排队或强制发送交接时保持 running），后端 `idle / error` 或切换 Session 才清空活跃态。滚动与首帧呈现问题见 [`chat_scroll_presentation_lifecycle.md`](chat_scroll_presentation_lifecycle.md)。

### 6.4 完成通知

用户关闭对话标签页时，先提交文件编辑，再由 Rust 检查实际活动并按需接管。检查或接管失败时保留标签页、SSE 和 Tab owner，提示用户稍后重试。只有接管成功且原标签页确实关闭，才提示 AI 会在后台继续。空闲会话直接关闭，清理时仅释放该标签页的持有权。

普通 Session 系统通知由 Rust `notification.rs` 统一管理：Tab SSE 代理与无 Tab 的 `BackgroundCompletion` 仅向当前进程代次申请一次性资格，再由通知模块综合来源、窗口焦点、偏好、角标与跳转链接决定是否发出（无持久重放队列）。Task、Goal、IM、Memory 与 Heartbeat 使用各自领域通知；主对话 Heartbeat 的静默终态持久化在历史中，但对话气泡、搜索、预览与未读统一跳过它。

### 6.5 主窗口 WebContent 替换

原生主窗口通过 `MainRendererState` 识别进程内新 Renderer 实例，主入口在挂载前完成 attach：

- 冷启动先打开 Launcher，存在可恢复布局时在标题栏提供「恢复上次标签页」（正常退出、异常退出与更新重启逻辑一致）；进程内 WebContent 替换自动执行 Tab 恢复与 Sidecar 对账，保留原 Tab 与 Session ID。
- `myagents.openTabs.v1` 区分当前活跃布局 `live Tabs` 与待恢复候选 `pendingRestore`（不占活跃槽位，超容量或恢复失败的剩余项并入候选；启动判定完成前禁止初始 Launcher 覆盖快照）。
- WebContent 替换会停止主窗口旧 SSE、按精确代次关闭旧 BrowserPanel 子窗口（不动 Companion 与其他持有者），待未接回的旧 Tab token 按 `BackgroundCompletion → stop SSE → release Tab` 交接完成后再公布候选。主窗口含子 WebView 时，窗口操作使用 `get_window("main")` 并校验调用方 Webview 归属，防止子预览误调主窗口恢复接口。

<a id="后台-chat-tab-休眠"></a>
### 6.6 后台 Chat Tab 休眠

已发布的 Chat Tab 在后台连续空闲满 30 分钟后可释放 Session Sidecar，前端保留挂载的聊天视图、草稿与滚动位置，每次切回前台递增焦点版本。空闲起点由 SDK 后台活动清零、外部子 Agent 终态、Antigravity 终态或 DSH root Job 原生结束时间共同确认（仍在运行且无完成时间时从最近忙碌观测重新计时）。

休眠预留流程：Rust 在 Session 生命周期锁内核验进程代次、焦点版本与独占 Tab owner，并按 `DispatchGate` 在途请求决定暂停新请求；Node 占用既有 mutation lease 确认无活跃工作、待处理交互、watch 与未决回执并等待历史写盘完成后返回绑定代次与 `reservationId` 的预留；Rust 复核预留与前台序号后回收进程树、SSE 与浏览器资源（结果不明且 Node 未明确确认仍可用时同样走回收流程）。

确认休眠后暂停传输并在唤醒后的 `live-recovery` 对账完成前锁住写入门禁（不拉起全屏 `ChatBootOverlay`）；唤醒失败在 Tab 顶部提供重试入口，非休眠恢复失败展示非阻塞提示。

## 7. 配置写入方向

<a id="71-sidecarconfigdisposition"></a>
### 7.1 `sidecarConfigDisposition`

Chat 挂载时必须明确配置同步方向，唯一依据是 Rust 锁内 `ensureSessionSidecar().isNew`（严禁以端口探测、前端缓存或事前 `hasSidecar` 替代）：

| 状态 | 语义 |
| --- | --- |
| `push` | 本次新建 Sidecar，Tab 将本地 Session 配置推入 |
| `adopt` | Sidecar 已由 IM / Task / Goal / 后台使用，Tab 采纳现有配置 |
| `pending` | ensure 尚未完成，既不 push 也不 adopt（用户主动修改先落盘，延后推送） |

托管 Provider 启动消息以 `providerExecutionIdentity` 决定首发参数与输入框初值；adopt 与元数据水合共用 `sessionSnapshotProviderProjection`（托管 Codex 按原生权限值读写，仅读取历史时转换旧值；adopt 期间保留用户已改动的模型/权限/推理强度，不因对象重建丢弃整次 adopt）。Sidecar 已就绪但外部/DSH 尚未绑定工作区时，Agent/MCP setter 返回 `pending_next_start / awaiting_product_session_owner`，待正式创建时从磁盘配置编译。

### 7.2 配置写入来源校验

`sidecarConfigDisposition` 约束桌面写入方，`session-core/runtime-config-policy.ts` 则约束 IM 等全部写入方：已有 `configSnapshotAt` 的 Session 保持独立配置快照（桌面主动修改先写快照再应用；普通 IM 唤醒沿用快照，显式「全部同步」经 `SessionStore` 提交后再应用；外部 Runtime 先做来源过滤再入队；Task 配置仅初始化新会话）。新增配置写入入口必须显式标注来源，并在修改状态前完成过滤。

## 8. 关键实现

| 路径 | 职责 |
| --- | --- |
| `src/server/types/session.ts` | Session 元数据与消息类型定义 |
| `src/shared/sessionPermissionCeiling.ts` | `SessionBirthOverrides` 与 4-tier 跨 Runtime 权限天花板 |
| `src/server/SessionStore.ts` | 元数据、按需升级、V1 / V2 历史与事务性变更 |
| `src/server/session-engine/` | Product 绑定、Runtime 选择与统一 adapter 接口 |
| `src/server/agent-session.ts` | `builtin` 公共外观层 |
| `src/server/builtin-session/` | `builtin` 生命周期、队列、轮次、配置、历史、中断、能力与消息编解码 |
| `src/server/integrated-runtimes/dsh/` | DSH 进程、生成协议、原生历史与反向端口 |
| `src/server/runtimes/external-session.ts` | 外部与集成 Runtime 公共外观层 |
| `src/server/runtimes/external-session/` | 外部进程、队列、配置、历史、诊断与交互模块 |
| `src-tauri/src/sidecar/` | Session Sidecar 生命周期、代次、owner 管理与恢复 |
| `src-tauri/src/session_goal/` | Goal 持久化与调度管理 |
| `src/renderer/types/tab.ts` | `sidecarConfigDisposition` 定义 |
| `src/renderer/App.tsx` | Tab 创建、打开、唤醒与 owner 对账 |
| `src/renderer/context/TabProvider.tsx` | 当前 Tab 的历史、SSE 与活跃状态管理 |

相关文档：

- Runtime 接入：[`multi_agent_runtime.md`](multi_agent_runtime.md)、[`myagents_dsh_integrated_runtime.md`](myagents_dsh_integrated_runtime.md)
- 产品历史 V2 与冷启动：[`session_transcript_v2.md`](session_transcript_v2.md)、[`sidecar_cold_start.md`](sidecar_cold_start.md)
- Task 与 Goal：[`task_center.md`](task_center.md)、[`task_provider_routing.md`](task_provider_routing.md)
- 隐藏提醒协议与可执行检查：[`system_reminder_protocol.md`](system_reminder_protocol.md)、[`pit_of_success.md`](pit_of_success.md)
