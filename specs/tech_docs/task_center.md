# 任务中心架构

> Task 是所有定时自动化与任务中心执行的唯一持久化实体。Cron 仅保留兼容命令名与旧数据只读迁移，不再作为 Task 的并行副本。

## 桌面列表的职责

- `features/task-center/tabModule.tsx` 注册两个单实例列表 `records` 与 `taskcenter`。旧任务中心恢复为任务列表。音频详情仍为按 recordId 去重的 `record`。定位意图按代次消费，不持久化临时输入或来源会话。
- `TaskListPanel` 在全局和 Agent 设置复用。设置传入工作区身份，跨页跳转由页面层组合。两处共用 `taskProjection.ts` 与居中详情面板。侧栏计数采用相同的待恢复判断，不读取页面筛选。软删除持久化成功后也发送 `task:status-changed`，各入口重新读取权威快照。
- 列表只读任务快照与调度投影，不逐行读取文档、执行统计或会话。历史结果取 lastExecution，下次时间取 nextExecutionAt。详情单独读取统计与会话元数据，禁止用会话数量推断执行次数。
- 已接纳轮次因中止或启动恢复而补结算时，`lastExecution.interrupted` 为 `true`，保留 `success: false` 兼容语义。列表和详情显示「已中断」，无有效耗时时不显示时长。缺少该字段的旧记录沿用原成功或失败结果，不能从任务当前状态推断历史轮次。
- 侧栏 `projectTaskAttention` 从任务列表排除已删除与系统托管任务。只有启用中的周期任务或具有 `dispatchAt` 的定时单次任务显示时钟。`single-session` 优先取预选 ID，旧记录回退到首个关联会话。`new-session` 取最近关联会话，缺失时回退到预选 ID。后者只是展示位置，下次仍新建会话。实时状态见[侧栏会话活动](session_architecture.md#侧栏会话活动)。

## 1. 数据归属

`~/.myagents/` 下有两个当前持久化 Store：

| Store | 存储路径 | 负责数据 |
| --- | --- | --- |
| `RecordStore` | `records/<YYYY-MM>/<id>/` | 文字/音频 Record、时间线/转写/说话人信息、媒体文件及 Task 关联 |
| `TaskStore` | `tasks.jsonl` + `tasks/<id>/task.md` + 可选 `comments.jsonl` | Task 身份、状态、调度、任务正文、本地评论、运行统计、通知投递与审计 |

- **Thought 兼容**：`thoughts/` 仅为升级输入，`RecordStore` 启动时幂等迁入文字 Record 并保留原 ID；`myagents thought` 为 `myagents record` 兼容别名。音频 Record 的录音、转写与说话人状态由录音/语音模块维护，不写入 Task 行。
- **单一任务文档**：新 Task 以完整 `task.md` 为唯一正文文档；读取/编辑/执行旧任务前，旧 `verify.md` 通过幂等迁移原样追加为 `# verify.md` 章节，不再维护四文档协议。
- **单一写入入口**：`TaskStore` 是 Task 的唯一数据源（不存在 `Task.cronTaskId`、关联 `CronTask` 副本或双写）。`TaskApplication` 负责创建/关联、状态流转、删除与运行编排，Management API、Tauri command、Cron 兼容入口与 Memory 维护任务均直接调用它。
- **桌面「创建并启动」**：经 `cmd_create_and_start_cron_task` → `TaskApplication::create_and_start_scheduled` 完成创建与启动；返回提交后的 Task 与可选启动错误，失败记录保留供重试，前端不得自动删除补偿。关闭 Tab 不影响已创建 Task。

Task 的核心数据范围：用户可见身份/文档/状态机与审计链；`once / scheduled / recurring` 调度配置；`new-session / single-session` 会话策略；新执行 Session 的初始配置与每轮权限策略；通知策略、关联 Session 与执行统计；至多一个时间 Activation Trigger（缺失/`always` 直接运行 AI，`command` 先由本地 Detector 判定）；可选的线性纯文本本地评论时间线（与 Task 调度状态正交）。`Loop` 已退出模型，新建拒绝，旧行启动时转 `Stopped`（不转 Goal）。

普通任务的 `automation` 元数据随 Task 原子持久化，包括创建键和请求摘要、首次目标时间、固定绑定和首轮策略、接纳记录、待结算决定及最近进度。旧行缺省沿用原会话与首轮规则。创建参数与重试语义见 [CLI 计划入口](cli_architecture.md#task-计划入口)。

## 2. 状态机与调度器

### 2.1 Task 状态机与内存执行态

```text
Todo -> Running -> Verifying -> Done
          |             |
          +-> Blocked / Stopped
Done -> Archived
any allowed state -> Deleted (产品级不可逆墓碑)
```

- `Archived` 可恢复；`Deleted` 不可逆地从普通列表移除，立即解除定时器、待处理触发事件与 Trigger 状态（保留行级墓碑用于审计和阻止旧 Cron 重迁移；不删除工作区 Detector 脚本及脚本自持数据）。普通 Task 删除后仍可通过 `TaskStore` 审计读取记录、评论与运行历史，拒绝新增评论。
- 对定时 Task，`Running` 表示调度已启用，不代表当前正在跑 AI 轮次。检查阶段没有 AI 接纳状态。派发后另区分排队（`queued`）、接纳未明（`unknown`）和已接纳（`admitted`）。具体轮次的瞬时状态（`checking | running | stopping | stop_failed`）仅存于 `TaskSchedulerController.executions` 内存表，列表/详情接口附加 `executionState / executionError` 但不落盘 `tasks.jsonl`；列表不读 `trigger-state.json`，避免单个损坏或超大状态文件影响整张列表。TaskStore 在启动恢复和触发状态写入后，仅在内存行保留退避时间或待投递事件的 ID、来源和检测时间。调度器据此计算 `nextExecutionAt` 和 `nextExecutionKind`。检测已命中且等待 AI 重试时，下一步是执行而非再次检测。

`TaskSchedulerController` 仅维护可重建的内存资源：

- `taskId -> timer JoinHandle` 定时器映射（启动时根据 `Running` Task 重建）；
- `taskId -> { queueId, canceled, sessionId, pendingSessionBirth?, state, error, admitted, usageAtAdmission? }` 瞬时执行映射：复用 `SessionEngine` 的 `queueId` 作为执行代次（禁止另建计数器），拒绝重叠执行、撤销未派发轮次，并在元数据尚未落盘前借 `pendingSessionBirth` 持有会话创建锁。

### 2.2 锁序、启停与后台维护

- **统一启动入口**：`TaskApplication::run*` 在 Task control 锁内校验状态与调度、提交 `Running` 并启动定时器（失败转 `Blocked`）。首次接受返回 `attemptOrdinal = executionCount + 1` 与 `changed=true`；并发重复 `run` 等锁后幂等返回 `changed=false`（不重启定时器、不上报重复埋点）。
- **启用和重派**。`enable_with_origin` 接受 `Todo / Stopped`，已启用时返回 `changed=false`。`rerun` 可重新派发符合条件的 `Blocked / Stopped / Done / Archived` 任务，保留累计消耗与未修改的限制，可在同一次操作中调整时间和预算。激活前校验到期时间和剩余额度。`stop --if-waiting` 在控制锁内只取消仍在等待或明确未接纳且可撤销的调度轮次，不能中断已接纳的工作。
- **桌面派发**。任务中心的立即执行和重新派发经 `cmd_task_run` 进入 `TaskApplication`，由宿主标记为 `user/ui`。Global Sidecar 没有发起会话，不能代替桌面用户走会话委派。CLI 的 `run` 和 `rerun` 保留原有的来源校验，经 Management API 进入同一任务层。单次触发 `run-now` 的语义见下节。
- **固定锁序**：同一 `taskId` 的运行、终态提交、定时器替换、删除、停止与副作用共用按 `taskId` 串行的控制锁，全链路遵守 `Task control → Session lifecycle → TaskStore` 锁序（已持锁路径走显式 `held-guard` 入口，防死锁），杜绝旧 stop 或迟到结果污染新一轮。
- **执行表锁**。会话预留时先取得 Session 生命周期锁，再写入执行表。终态提交在执行表锁内校验 `queueId`、读取接纳状态并取走回执，释放执行表锁后才等待 Session 生命周期锁。任务控制锁一直保留到结算和副作用完成。
- **重新派发**。在任务控制锁内确认没有活跃执行，并从其他状态切入 `Running` 后，先移除可能仍在等待旧轮次返回的定时器，再启动新定时器。重复启用已运行的计划沿用原定时器。
- **精确 Stop**：先撤销本次 `queueId` 权限，再带精确 `queueId` 请求 `SessionEngine` 停止；仅在收到业务确认后才清理执行记录并释放 `SidecarOwner::Task(taskId)`，否则保留 `stop_failed` 与 Session 保护（只允许重试 stop，禁止 rerun / edit / delete）。对 `blocked | stopped | done | archived` 发 stop 仅重试残余执行并保留原终态；worker 异常退出由 RAII guard 转为可见 `stop_failed`。
- **隐藏 Memory 自动维护批处理**：复用同一 `queueId` 与 `SidecarOwner::Task(taskId)` 机制，逐个将候选存量 Session 发布到瞬时执行表并向 `/api/memory/update` 传入 MyAgents Session ID（不混用外部 Runtime thread ID），收到精确等于 `MEMORY_UPDATE_OK` 且晚于本次 marker 的助手回复才算成功，冷却与重置则以已持久化的 `<MEMORY_UPDATE>` marker 为准。候选限定为最近 7 天有真人输入的会话，且在 Sidecar 接收与晋级两处复检 `SessionStore.lastActiveAt`，要求常规业务活动结束满 30 分钟（维护轮次自身不推进该时间；手动触发不受冷却限制）。

### 2.3 Scheduled tick 与 run-now

两者共用 `task_execution::execute_task()`，但生命周期不同：

- **跨休眠恢复**。定时派发收到 SessionEngine 的 `startupFailure` 时，只有本地启动期限超时、原进程已退出、明确未派发且宿主确认休眠跨过启动请求，才在原 `queueId` 和产品 Session 内恢复一次。宿主复用系统休眠与唤醒通知，macOS 还对比连续时间与系统清醒时间来识别 DarkWake。等待电源状态稳定时释放控制锁，恢复前重新检查任务、截止时间、额度与接纳状态。手动执行、已接纳、接纳不明、停止和旧回执均不触发恢复。两次尝试共用一次结算，运行记录的可选 `sleepRecovery` 保存首次超时信息，常规结果字段记录最终结果。
- **Scheduled tick** 推进一次性终态、连续失败计数与结束条件，更新 `lastScheduledAt`（recurring 下次触发锚点）与 `lastExecutedAt`。
- **`task run-now` / `cron run-now`** 对 `Running / Stopped` 跳过检测，手动触发一次 AI。它不启用计划或移动 `lastScheduledAt`，仍受执行预算约束。手动执行耗尽次数时，启用中的任务可结束，已停止的计划保持停止。
- **启动恢复**。尚无定时结算记录，或 `dispatchAt` 晚于上次定时结算时，单次定时任务保留原计划。调度器在重新派发前处理已接纳的中断轮次并核对剩余预算。保留空的 `lastScheduledAt` 可让间隔计划按原定 `startAt` 首次触发。仅对缺少执行摘要的旧版系统记忆任务从最近执行时间恢复调度时间。旧 Cron 记录由迁移入口导入，重复导入相同进度不恢复切换计划后主动清空的定时点。
- 普通 Task 单轮不设固定墙钟超时（依赖 Runtime 无响应检测、用户 Stop 与队列取消）；隐藏维护任务与 Goal 保留各自预算。
- 每次执行前重读 `task.md`，不按 `dispatchOrigin` 分流不同执行器。终态返回后，先在 `TaskStore` 单次原子写提交 `executionCount`、执行时间、`lastExecution`、失败计数、终态与合并通知意图，再执行桌面通知、IM 投递、`cron_runs/<taskId>.jsonl` 审计日志写入与 owner 释放——后续副作用失败不得回改已提交的 Task 结果。

**执行预算**。定时单次与周期任务可同时限制累计 AI 次数和截止时间，先到的限制生效。`--max-executions` 设置总上限，`--remaining N` 将总上限设为已用次数加 N。即时单次 `--now` 不支持定时预算。检查、静默、排队和明确拒收不计次。接纳未明时预留额度，已接纳的轮次即使失败或被停止也只计一次。不要用运行日志条数代替已用次数。

**本轮决定**。只有按计划触发、直接执行 AI 的定时单次任务可申请 `reschedule`，需有次数或时间限制，且本轮结算后仍容得下新目标。`exit` 需显式开启 `aiCanExit`，新建普通任务默认关闭。使用本轮提醒中的 `--turn`，宿主核对 Sidecar 代次、会话、任务、`queueId` 和调度来源。每轮只接受一个决定，相同请求可重放。`pending_settlement` 仅表示申请已记录。成功结算时一并提交决定、进度和消耗，改约复用原任务和正文。失败、停止或未结算的中断不会据旧申请续跑。

### 2.4 Activation Trigger 与 Detector

每个 Task 至多一个 Trigger，复用已有时间调度（缺省按 `time + always` 解释）。`command` 配置为结构化 `executable + args + cwd + timeoutMs`（不拼 shell 字符串，裸 `node` 固定解析为内置 Node.js v24）。默认 `cwd` 跟随本次执行主目录，`TaskStore` 记录 checkpoint 对应目录，目录变更时重置 checkpoint（先完成已入队事件的收尾），pending 激活快照保留原目录；显式脚本 `cwd` 以脚本配置为准。

```text
timer / check-now -> Detector -> quiet: 仅更新 checkpoint / health
                              -> failure: 保留 checkpoint，记录错误与退避
                              -> activate: 原子写 checkpoint + pending event
                                           -> 常规执行认领 -> SessionEngine 队列 -> Runtime
```

- **协议边界**：Detector v1 仅允许 `quiet | activate`；非零退出、超时、输出超限、非 UTF-8、schema 非法或写盘失败均属框架错误，不交 AI 判断。`test` 真实运行脚本但不提交平台状态、不唤起 AI（不回滚脚本自身副作用）；`check-now` 真实提交状态，命中时先原子落盘 pending 并绑定 `queueId`、在后台触发投递后即返回（存在未完成 pending 时拒绝新的 `check-now` 与 `run-now`）。
- **状态持久与崩溃恢复**：`trigger-state.json` 由 `TaskStore` 独占，记录有界 checkpoint、健康统计、最近 128 个已完成 event ID 与单个 pending event（含触发来源）。`activate` 先将 checkpoint 与 pending 同一次原子落盘再绑定 `queueId`；AI 终态先在 Task 行原子写入 `executionCount`、终态与 `lastActivationEventId` 回执再清 outbox，防止崩溃重复唤醒。`Running` Task 按原来源恢复 pending，`Stopped / Blocked` 仅恢复 `check-now` 产生的单次人工触发且不启用定时器。
- **失败退避与切换**：`checkCount` 计真实检查次数，`executionCount` 仅计已接收并结束的 AI 轮次。recurring 的可重试失败按有界退避，连续第 1–4 次保持 `Running`，第 5 次转 `Blocked`，任一 scheduled 成功清零；once/scheduled 失败、终止不明或结构化永久配置错误立即转 `Blocked`。Stop 保留 checkpoint 并取消未投递 pending；reset 仅清平台 checkpoint；`command ↔ always` 切换须保证旧 `trigger-state.json` 幂等清理，防止旧状态复活。
- **待投递事件**。运行中的计划遇到接纳前可重试失败时，调度器保留事件、`queueId` 和触发来源，距最近一次失败满 5 分钟再试。唤醒和重启沿用剩余等待时间，截止时间和停止优先。重试不重新检测。手动检查产生的失败不推进定时锚点，也不累计定时失败次数。

## 3. Session、配置与本地评论

Task 执行统一经 `task_execution.rs` → Rust Sidecar 桥接 → Node `SessionEngine` 分发。Provider、Runtime、MCP 三态与新 Session 初始化的完整校验与解析规则见 [`task_provider_routing.md`](task_provider_routing.md)。这里聚焦 Session 生命周期与评论边界：

- **已有 vs 新建 Session**：投递到已有 Session 时全部沿用该 Session 的 Runtime、Provider、模型与 MCP（不做单轮覆盖）；Task 配置仅用于新建执行 Session 或首次转为正式会话的 `single-session`。每轮单独校验权限，固定绑定另受来源和目标的权限上限约束。
- **创建前校验与重绑**：从当前 Chat 创建 `single-session` Task 前，前端先将当前 Tab 转为正式会话，再在 Session 生命周期锁内拒绝空值、`pending-*` 与不存在的元数据。`task wake` 和 `task create --session current|ID` 设置 `fixedSession`，目标失效时阻止派发，不自动换会话。允许重绑的 `single-session` 若原目标既无活跃持有者又无元数据，原子更换新 UUID 重绑并发出 `task:session-rebound`，绝不复活已删 ID。`AttachedSession` 终态不可通用 rerun。
- **身份与通知隔离**：Task 执行持 `SidecarOwner::Task(taskId)`，其完成描述符带 `{ kind: 'task', id: taskId }` 以抑制通用完成弹窗。每次 ensure 只解析一次 `RuntimeIdentity(runtime + runtimeSource)`；DSH Task 规范身份固定为 `runtime='dsh' + runtimeSource='integrated'`。Task ↔ Session 关联仅在 Runtime 实际接纳首轮后由 `onDispatched(queueId, sessionId)` 经 `/api/task/turn/admitted` 幂等落盘，待投递评论随后按序入队。

- **浏览器为可选能力**。创建或修改 Task 的显式工具列表时，不能新增 Playwright 与托管浏览器双选。已有双选可以保留并修改无关项，实际执行排除两者。关闭全局开关、安装资源缺失、当前 Runtime 不支持或暂时无可用槽位时，保留原选择，继续向模型投递其余能力。不得把未执行的网页步骤报告为已完成。自动重试沿用原运行的执行归属，详见[浏览器生命周期](managed_browser.md)。

### 本地评论与全局通知

- `comments.jsonl` 记录评论作者、时间、可选回复目标、冻结的 `conversationSessionId` 与接收回执。用户评论先落盘再路由：直接评论发往最近已接收 Session，回复某条历史评论则固定发回原 Session；尚无 Session 时保持 `pending_session`。投递前在 Session 生命周期锁内复核目标存活，已删除目标标记失败，绝不复活原 ID。
- Agent 仅通过已绑定 Session 显式运行 `myagents task comment` 写回评论（普通回复不自动转评论）。`TASK_COMMENT` 与云端 `myagents-space-issue` 保持独立通道，不自动镜像或双写。
- `TaskStore` 维护可重建的最多 5,000 条 Agent 评论定位/摘录索引，全局通知模块直接读取该索引并与云端通知合并排序（不复制正文），点击经 `task.comment` 路由打开详情 Drawer 并仅在正文/评论容器内滚定位（使用 `preventScroll`，禁止穿透祖先的 `scrollIntoView`）。
- 带有受支持 `managedKind` 的隐藏维护 Task 排除在本地评论功能之外（磁盘上若已有旧文件仅保留不展示、不投递）。

<a id="4-managed-task"></a>
## 4. Managed Task（系统记忆维护）

Team AI 的候选会话限于当前团队主对话与能核实归属的群聊、私聊。按 Project、Agent、主对话指针或聊天绑定核对，切换模式后不回扫旧个人主对话。宿主在投递时核实维护任务、队列及目标 Session。维护轮次不能另查其他聊天历史，原会话的历史归属保持不变。已有混合来源的聊天仍须核对当前绑定，维护后继续保留 `deny`。

Memory 自动更新与 Memory Gardener / Molt 作为带 `managedKind` 的隐藏 Task 由同一调度器运行（默认从普通任务列表隐藏，保留历史与审计）：

- **自动更新扫描**读取已激活的 [SQLite 会话元数据](session_architecture.md#session-index)。扫描和派发只选已登记 V2 的会话，跳过单条元数据解码失败的记录。空库表示没有候选。整库读取失败、派发前复核时整份索引消失，均使批次失败，摘要的 `scanError` 只记录脱敏原因。单会话失败计数保持独立。复核发现单条会话已删除时跳过该条。
- **默认记忆规则检测**。团队工作区沿用已有目录与规则，缺少记忆规则时也不补个人画像。其他工作区的 `workspace_files::memory_rules` 仅检查工作区 `.claude/rules/` 直接子文件中是否存在文件名含 `memory` 的普通 `.md` 文件（忽略大小写，不读正文、不递归、不跟随符号链接）；存在即整组跳过 `02-SOUL.md`、`03-USER.md`、`04-MEMORY.md` 的默认补齐（不影响 `UPDATE_MEMORY.md`）。三个记忆 Skill 以工作区现有约定为准，按忽略大小写的文件名线索盘点各层。
- **任务正文同步与调度形态**：Gardener / Molt 的 `task.md` 由 `memory_evolution` 在启动定时器前于控制锁内同步收敛（仅更新正文，不改 Task 行与历史；系统 Skill 通过 `SYSTEM_SKILLS_VERSION` 先行同步）。`memory_auto_update_batch` 绕过 `SessionEngine` 新建流程，执行时逐个绑定存量 Session；Gardener / Molt 则独立创建隐藏执行 Session，不发桌面弹窗与跳转链接，Agent 设置的 Evo 面板直接展示两者的 `lastExecution` 摘要。
- **调度更新**。三种任务共用 `TaskStore::reconcile_managed_task`。在 Task 控制锁内重读任务，按差异生成补丁，复用原地编辑的校验、落盘与定时器唤醒逻辑。首轮前仅在窗口变化或首次时间缺失、无效时设置 `startAt`。间隔任务已有 `lastScheduledAt` 后沿用该时间计算下轮，仍可更新补跑窗口。执行未结算或保存失败时保留原计划，关闭功能和移除 Agent 仍显式停用。
- **配置与权限隔离**。会话更新只在当前 Session 内提炼业务记忆。Gardener 和 Molt 在各自的隐藏会话中按需读取 `UPDATE_MEMORY.md`，基于工作区文件维护长期认知，保留来源、适用范围和披露边界。Evo 每次按完整目标替换 `runtime / runtimeConfig`，避免切回内置引擎残留不兼容配置。`memory_auto_update` 按精确 Agent ID 串行读盘，Agent 助理需要同时打开个人模式和相应子开关。Team AI 的会话更新与长期进化独立生效，缺少配置时默认开启，显式关闭优先。工作区归档时停止维护。Agent Heartbeat 不属于 Managed Task，仍由 IM 生命周期独立调度，详见 [`im_integration_architecture.md`](im_integration_architecture.md)。

## 5. Legacy Cron 迁移

`cron_tasks.json` 为只读兼容输入。应用启动顺序：`校验旧库 → migrate_legacy_crons_on_startup() → TaskSchedulerController.initialize() → Session Goal recovery`。

| 旧记录类型 | 迁移处理 |
| --- | --- |
| 普通 At / Every / Cron | 同 ID 迁为 Task，保留调度、状态、统计、会话策略与通知 |
| 旧 Task 关联副本 | 以已有 Task 为准，仅补充不倒退的执行与会话记录 |
| 托管维护行 | 迁移或关联为隐藏 Managed Task |
| Loop / 开发期 Goal | 不迁移、不恢复 |
| 凭据或工作区无法安全恢复 | 生成可诊断的 `Blocked` Task，不猜测路由 |
| 旧文件损坏 | 整库只读，禁止以空或残缺数据覆盖原文件 |

迁移依赖原 ID 与来源标记实现幂等；所有 `cron` 兼容写入口均直写 `TaskStore`，不再写回旧文件。未迁移旧行仅通过只读命令 `cmd_get_unmigrated_legacy_cron_tasks` 进入兼容面板；详情统一使用 `myagents task get <taskId>`。

<a id="6-数据完整性"></a>
## 6. 数据完整性与生命周期保护

桌面定时任务提交图片时，启动页和聊天输入框传入附件引用。粘贴的图片先经现有二进制文件接口暂存，创建请求结束后回收临时文件。Rust 分配 Task ID 后，按执行工作区核对目标并在获取任务表写锁前排他写入 `myagents_files/tasks/<taskId>/inputs/01.png` 等文件，按顺序将相对路径和看图指令附在 `task.md`。只转存本次图片，已有文件引用保持原样。图片读取能力由执行环境决定。图片创建请求沿用 TaskStore 的创建标识。回执异常时，桌面按本次请求标识核实任务，不能确认时提示先到任务中心检查。

导入或发布失败只回收这次新写入的副本。任务已保存但启动失败时保留副本和任务身份，重试启动沿用原目录。改名、重复执行、暂停、归档和删除均不自动清理副本，其他任务可能仍在引用这些文件。

- **前端与 CLI 删除确认**：界面所有删除入口先弹出应用内 `ConfirmDialog`，确认后调用 `taskDelete`；AI CLI 删除前须在对话中取得用户授权。
- **原子事务边界**：`TaskStore` 写操作统一按 `获取写锁 → 克隆当前 map → 修改并校验 → 原子落盘（tmp + sync_all + rename + 父目录 fsync）→ 替换内存 map → 解锁 → 发出事件/通知/调度副作用` 执行。`tasks.jsonl` 启动解析全量校验，任一损坏或重复行均使 Store 保持只读；ID 与路径经 `validate_safe_id` 与 `task_docs_dir()` 边界校验。`trigger-state.json` 同理原子替换，禁止绕过 `TaskStore` 直接读写。
- **通知局部更新**：字段缺失表示不变，`false` 为显式关闭，`null` 清除可选字段（desktop 恢复默认 `true`）；CLI 仅传实际指定 patch，禁止先 GET 再全量覆盖。
- **Session 生命周期保护**：受保护范围包括 `Running` 状态的 direct single-session Task、`Todo / Running / Verifying / Blocked / Stopped` 状态的 `AttachedSession` Task，以及调度器 `executions` 中尚未附着 Sidecar owner 的活跃执行。所有将 Task 写入或变更受保护绑定的操作（含启动迁移与 `create_attached`）均按 `Session lifecycle → TaskStore` 锁序加锁。
- 预选和附属会话需要明确的发布证据。未发布的会话由原创建方持有。索引暂不可读时保留原绑定和待确认状态，只有查明旧记录缺失才可按任务规则换用新会话。任务评论选择目标时遇到存储错误应停止，不跳到其他历史。
- **首次创建共享租约（shared lease）**：首次创建的 Task Session 持生命周期锁直至精确 Runtime 接纳确认内存会话已建或元数据已发布（创建方与 Sidecar ensure 共享同一租约，避免同键二次加锁；`confirm_turn_admitted` 先释放出生租约再提交关联与投递评论）。仅当确认失败发生在内存建立前才立即释放；若 POST 可能已达 Node 但响应丢失，租约保留在精确执行项内，直到 `/task/stop` 返回明确的已取消或结束证据后才释放。

<a id="task-通知策略与投递记录"></a>
## 7. Task 通知策略与投递记录

Rust `task::notification` 统一管理通知策略与持久化投递记录：

- **主对话回报范围**。Agent 助理默认开启。Team AI 仅从当前团队主对话直接指令或心跳创建时默认开启，成员聊天默认回原聊天。配置与派发快照通过 `primaryTeamAgentId` 记录团队收件人，缺失表示原个人角色。模式切换关闭失效开关并终结未接纳旧通知，结算、重新派发和接纳时核对所属角色。换新只更新同角色的未接纳投递目标。旧团队轮次在切回个人模式后创建任务时不继承个人默认开关。编辑时迁移工作区不转移旧授权，宿主会核验整表提交的收件人与当前角色。
- **目标与主对话开关继承**：创建 Task 时 IM 目标优先级为「显式参数 → 当前执行父 Task 策略（含关闭）→ 宿主验证的发起聊天 → 关闭」（GUI 与无宿主上下文 CLI 不猜测来源）；桌面开关与订阅事件分别继承。「投送到主对话」为独立开关（显式值优先，其次继承同工作区且角色匹配的父策略，旧任务缺省关闭）。Node 仅从内部 `SessionEngine` 快照生成来源上下文并丢弃调用方自报的 `notificationContext`，Management API 复验 Sidecar 代次、父 Task 与队列项；CLI 接入见 [`cli_architecture.md#task-通知`](cli_architecture.md#task-通知)。
- **事件订阅与合并**：普通任务默认订阅 `notification::DEFAULT_EVENTS`（`execution, done, blocked, endCondition`），有父任务时继承其订阅。`task wake` 未指定事件时再与 `done, blocked, endCondition` 取交集。显式列表替换默认值，空数组关闭全部事件。事件选择与投递目标独立。单次收尾命中的多个事件（如自然结束同时命中 `execution, done, endCondition`）合并为一条通知；`lastExecution.notification` 在同一收尾事务内写入本次决策原因（`not-subscribed / disabled / internal-task / desktop-only / delivery-recorded`）与可选 `deliveryId`，后续策略修改不改写历史快照。
- **IM 互斥目标（v1）**：`current` 为输入简写，落盘前须解析为以下四类之一（旧 `botChannelId` 按唯一归属兼容，未知版本使 Store 只读）：

| 目标类型 | 含义 |
| --- | --- |
| `off` | 关闭 IM 通知 |
| `conversation(channelId, sessionKey)` | 指定连接内的群聊或私聊，投递时按其当前绑定 Session 路由 |
| `recent-private(scope=channel)` | 仅在指定 Channel 内选取最近私聊 |
| `recent-private(scope=agent)` | 在指定 Agent 的多个 Channel 中选取最近私聊 |

- **投递持久化与状态机**：命中订阅的 IM / 主对话 / 策略错误意图在同一 `TaskStore` 事务写入 `notificationDeliveries`（受条目数与体积上限约束），由后台 `notification_worker` 独立恢复，不影响 Task 执行重试；桌面通知即时发出不持久重放。主对话与 IM 共用同一事件并分别记录反馈（同一目标 Session 共用一次接纳；投往其他 Session 的仅主对话通知关闭该轮 IM 镜像）。
- **同会话 IM 回报**。当任务在通知目标会话中执行时，由渠道直接发送已结算的执行结果，无需额外模型轮次。仅投固定的聊天地址。显式指定的通知（含 `current`）在 `tool_only` 下有效，隐式默认值、继承和无来源的旧配置不能绕过限制。相同执行、目标和正文已有显式发送回执时复用回执，进度消息不抵消最终结果。发送前先持久化 `sending`，按平台回执记录状态和消息 ID。结果不明或部分送达不自动重发。
- **尝试、回执与恢复**：每条投递有稳定 `deliveryId`，每次尝试有独立 `attemptId`（同时作为 `queueId`）。`admitTaskNotification` 经 Inbox 与 `SessionEngine` 接纳，收到精确 `dispatchAcceptance` 后记录 `handed-off`（仅表示目标 Session 已接收，外发方式由目标本轮 `auto / tool_only` 决定；同会话的纯状态仅补历史）。排队后若渠道换绑则重解析既定目标；重启后状态不明的旧准备/发送转为 `unknown`，`unknown / partial` 均不自动重试，仅用户显式 `resend` 才重发；删除 Task 同事务取消未交接记录，停止/重跑/归档不取消已交接通知。

## 8. Goal 边界

Goal 是 Session 级状态而非 Task 执行模式：

- 不创建 Task，不占用 Task 状态与调度字段；Task 与 Goal 可在同一 Session 共存且互不持有引用；
- Goal 轮次完成描述符带 `{ kind: 'goal', id: goalId }`，抑制通用弹窗并由 Goal 生命周期独立处理；
- 在用户明确要求下，Task 中的 AI 可调用 `myagents goal create`，但不意味 Task 等待 Goal 完成或停止 Task 会取消 Goal；
- 默认提示词仅在桌面与私聊场景注入 Goal 引导，不等于 API 硬禁用。详规见 [`session_architecture.md`](session_architecture.md) §5.1。

## 9. 主要入口与前端边界

### 核心文件

- Rust 业务与调度：`src-tauri/src/task.rs`、`task_application.rs`、`task_scheduler.rs`、`task_execution.rs`、`task/notification.rs`
- Legacy 兼容：`src-tauri/src/cron_task/`、`legacy_upgrade.rs`
- Management API 使用 `/api/task/*`（含评论、Trigger、run-now、runs、turn admitted）。`enable` 和 `run` 通过 `/api/task/run` 区分操作。`start`、`stop` 仍使用 `/api/cron/run`、`/api/cron/stop` 兼容路由。
- CLI：`myagents task ...`（标准入口）、`myagents record ...`（`thought` 为兼容别名）、`myagents cron ...`（仅应用内兼容）
- Renderer：`src/renderer/components/task-center/`、`useCronTask`（兼容展示 hook）

### 前端状态订阅与视图边界

交互视觉规范见 [`../design/task_center.md`](../design/task_center.md) 与 [`../design/records_and_recording.md`](../design/records_and_recording.md)。前端状态约定如下：

- **Agent 状态订阅**：`cmd_all_agents_status` 实时数据归 Rust。前端统一复用 `taskCenterStore` 的 `agentStatuses` 切片，`useAgentStatuses` 仅作窄订阅（多个 Chat 共享单次 5 秒轮询与状态变更事件监听，TaskCenter 复用该入口不重复发周期请求）；以递增序号防止慢响应覆盖新状态，最后一个订阅退出时释放监听与定时器。
- **智能创建与讨论持久化**：App Shell 仅挂载单个 `DispatchTaskDialog`，确认前不写 Task。讨论原始输入由 Rust 写入 `task-discussions/<discussionId>/input.json`（含正文、typed `TASK_DISCUSSION` 范围、必需 Skill 契约与 `clientRequestId`），Tab 仅存 locator 且不从磁盘自动重发；HTTP 回执不代表已落盘，真实用户历史到达后接管恢复，原始文件保留至显式清理。文字 Record 直接携带全文，音频 Record 引用源目录刷新的唯一 `content.md`。
- **交互式编辑**：`cmd_task_update` 经 `TaskApplication::update_from_editor` 在任务控制锁内提交差量。已启用任务允许改配置，变更调度参数时先校验，落盘后唤醒调度器。调度器在下次执行与截止时间中取较早者唤醒，派发前在锁内复核计划和结束条件。已持久化的待投递事件优先恢复。
- **命令行编辑**。应用内非 Task 轮次的会话可通过 `task update` 修改已启用且空闲的计划，仅限时间和预算。Node 核实来源后设置 `allowWaiting`，Rust 再检查补丁范围和占用。外部 `task update` 不能修改已启用的任务。应用内兼容 `cron update` 在控制锁内校验合并结果，可更新空闲的已启用计划，无需停用再重启。
- **执行中的保存**：编辑器只保留本地草稿，用户明确保存后才等待执行占用释放，事件触发更新并定时补查。撤回等待不改变任务。未确认终止或命令事件尚未投递时，后端拒绝写入，前端保留草稿。没有持久化的待保存队列。
- **列表与详情边界**：修改正文时提交完整 `task.md` 和打开时读取的 `expectedPrompt`。锁内校验原文，冲突时保留草稿，任务索引写入失败时尝试恢复原文。`workspaceId + workspacePath` 同锁成对更新，周期字段不得渗入一次性 Task。记录页监听 `record:changed` 刷新内容和转写检索结果，并监听 `task:status-changed` 更新派生任务关联；Task 分桶为只读状态映射；详情路由使用递增代次，确保页面已激活时仍响应新的 Task / Comment 跳转。
