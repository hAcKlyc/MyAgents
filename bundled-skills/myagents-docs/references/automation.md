# Record、Task、定时自动化与 Goal Mode

## 四种承载方式

| 概念 | 最适合的工作 | 是否有独立持久状态 | 是否自动继续/触发 |
|---|---|---|---|
| Record | 保存文字想法、笔记或会议录音 | 是 | 否 |
| Task | 已明确、需要追踪、执行和验收的工作 | 是 | 可手动或按 schedule 触发 |
| Cron | 用户熟悉的定时任务管理名称；底层仍是 Task | 复用 Task | 按 At/Every/Cron schedule |
| Goal Mode | 当前 Session 围绕一个目标连续多轮推进 | Session Goal 状态 | 每轮完成后自动继续，直到暂停或终态 |

## Record

从启动页切换到「记录」，或默认从侧栏「更多 → 记录」打开独立列表。文字记录可以派发任务，提交记录本身不会执行。Record 适合低成本保存灵感、待办、问题和会议录音，不要求立刻定义完整验收标准。用户可以给它加标签、搜索，之后再进入 AI 对齐流程，把成熟内容物化为 Task。

Record 不是会自动执行的 Task。仅仅保存 Record 不会启动 Agent 回合；音频 Record 的录制、转写和说话人处理属于记录能力，也不会因此自动创建 Task。

### 音频 Record

可选择麦克风、系统声音或双轨录制，暂停/继续；采集需要系统权限，实时转写还需录音开始时离线语音模型已就绪。缺少模型时仍可保存录音，安装后从详情点击「开始转写」，不会自动扫描历史录音。正常结束后按资源与任务状态进行本地会后整理；逐字稿、说话人处理与播放就绪是不同状态，原始音频保存不等于所有处理完成。

详情页支持音轨播放、逐字稿定位、人物重命名/合并/逐条归属调整、笔记、标记与导出；完成的录音可重新转写，处理期间保留旧稿，成功后更新。人物不等于麦克风/系统音轨，证据不足保留「未确定」，不建立跨 Record 的人物身份承诺。已安装模型可后台维护，失败不应删除当前兼容可用资源。

Agent 的单个工作区音视频附件转写使用 `/myagents-speech-recognition`，不操作 Record 录制或说话人编辑。CLI 的 `record` 主要管理已有记录与创建文字 Record，录音采集仍从桌面入口开始。

## Task Center

Task 是任务身份、状态、调度和执行审计的统一权威。一个 Task 可以包含：

- 名称、目标文档和工作区
- 当前状态与状态历史
- Runtime/Model/Permission/MCP 的可选任务级覆盖
- 一次性、At、Every 或 Cron schedule
- 可选的触发前检测：始终执行，或先运行本地命令、命中后才唤醒 AI
- 运行次数、Session 关联、含验收要求的任务正文
- 通知与结果投递

常见流程：

```text
Record → 与 AI 对齐 → 创建 Task → todo
      → run 启用 → running（等待触发或正在执行）→ verifying → done → archived
                                      ↘ blocked / stopped
可重新派发的终态 → rerun → 重置并重新启用
```

Task 的具体状态转换由产品约束；不要用直接改文件跳过状态机。任务的运行环境、供应商、模型和 MCP 覆盖只用于初始化新的执行会话。绑定到已有会话时使用其快照。任务权限单独按轮应用，无人值守任务未指定时默认使用所选运行环境的最大权限。创建前核对范围和工具副作用，按需显式收窄权限。

### 在哪里查看和编辑

从「自动化任务」查看全局列表，按工作区筛选。Agent 设置里的「自动化任务」只列出该工作区。默认排序下「需要处理」集中显示受阻和停止失败的任务。上次运行失败、主动停止或通知失败要分别查看。

从详情「更多 → 编辑」可改普通任务。已启用、等待调度的任务不必先停。若正在执行或检查，保存会等待本轮结束，保持面板打开，可撤回待保存操作。冲突时保留草稿并核对最新状态。CLI 的 `task update` 有独立状态限制，不能用它模拟面板的等待保存。

### 从私聊创建后会发生什么

Task 默认属于当前工作区，不会因为由私聊发起就自动固定到该私聊 Session。桌面手动创建的单次执行新开会话，周期触发可选会话策略。用应用内 CLI 需要延续当前上下文时，Agent 显式选择 `single-session` 并绑定当前 Session；选择 `new-session` 或省略 runMode 时，每次 AI 执行使用新 Session。固定 Session 绑定的是具体 Session ID，私聊 `/new` 不会自动迁移该 Task。

执行结果保存在绑定 Session 或各次执行 Session/Task 运行历史中，不会自动复制到 Task 评论。

### 结果通知

通知目标与执行 Session 分开配置。桌面、IM 和「投送到主对话」可分别控制。投送到主对话只适用于 Agent 助理工作区。新建普通任务默认开启，同工作区父任务可传递此设置，旧任务缺少该设置时按关闭处理。只投主对话不会因此自动镜像给绑定私聊。IM 和主对话指向同一会话时可合并交接。已交接表示目标会话收到结果，不能证明平台已经送达。

IM 目标按以下规则选择。

- 从 Channel 聊天创建时，普通 Agent 和 Team AI 都默认通知原 Channel + sessionKey。结果交给该聊天当前绑定的 Session 转述；换绑不会停止原任务，也不要求保留创建任务时的 Session。
- 当前 Task 执行中创建后续 Task，默认继承本次执行的通知策略，包括关闭通知。
- GUI 和没有来源上下文的 CLI 默认关闭 IM 通知。桌面通知单独控制，普通 Task 默认开启，实际显示受系统权限影响。
- 显式参数优先于上述默认值。可关闭 IM、指定群聊或私聊、固定 Channel 的最近私聊，或选择 Agent 跨 Channel 的最近私聊。固定 Channel 不会改投其他平台；一条通知确定收件聊天后，离线时等待，不换人发送。

任务详情显示通知策略和可展开的投递记录。等待或失败时可重试；结果未知或部分发送时，重新发送前会提示可能重复。取消只能阻止尚未发送的内容，无法收回平台已接受的消息。这些操作不重新执行任务，进入队列也不代表平台已经收到。Task 结果通知不经过 Heartbeat 巡检。

### 智能创建、评论与通知

从侧栏或任务中心创建默认选「智能」。文字记录派发或在 Agent 设置内新建默认选「手动」，会分别预填原文或当前工作区。智能创建先与 AI 讨论目标、触发和结果获取，在确认前形成完整 `task.md` 与参数；讨论不自动等于创建 Task。任务详情展示正文、属性、执行 Session 与线性评论，直接评论优先交给最近仍有效的执行会话，其次是仍可用的预选会话。回复旧评论沿用其关联会话，没有可用目标时等待，Agent 可用 Task 评论命令回写。

评论写入、送入 Session 与执行完成是不同事实。Agent 回复可进入统一通知中心，点击精确打开对应 Task/评论；Space Issue 评论通知属于另一条云端责任链，不应改成普通本地评论来规避身份要求。

## 定时任务与 Cron

在「自动化任务」中设置执行计划。应用内 `myagents cron ...` 兼容命令操作的是这些定时 Task 和执行历史。外部脚本使用公开的 `myagents task` 子命令。

支持的时间形态包括：

- 指定时间执行一次（At）
- 每隔固定时间（Every）
- 标准 Cron 表达式

关键行为：

- Running 表示 scheduler 已启用，不等于此刻正在执行。
- `run-now` 可以执行停止状态的 Task，但不会启用其 schedule，也不会移动下一次周期触发时间。
- Stop 应停止未来调度，并在有活跃执行时精确停止当前回合。
- 执行历史属于 Task/Cron 投影，可用于查看上次是否成功。
- 旧 At/Every/Cron 会在升级时迁移；旧 Loop 不自动转 Goal。

### 条件激活：命中后才唤醒 AI

当任务需要频繁检查、但绝大多数时候没有变化时，可以在同一个 Task 上选择“本地命令检测”。到点后 MyAgents 先用当前桌面用户权限运行结构化本地命令；命令只回答 `quiet`（不唤醒）或 `activate`（携带事件证据唤醒）。进程、超时或协议错误是可见的 Detector 故障，不会再叫醒 AI 做二次判断。

适合：等待构建结束、轮询本地/远端 API 状态、监测一个可由代码稳定判断的条件。不适合：条件本身必须靠模型理解，或需要退出 App 后仍常驻运行。条件激活仍属于同一个时间型 Task，只在 MyAgents App 在线时检查；最小化/后台驻留不影响，完全退出或系统休眠期间不执行，也不会注册系统 daemon。

Task Center 可以创建、编辑和查看同一个条件激活 Task：

- Test Detector：真实运行脚本，但不提交平台 checkpoint/健康/事件，也不唤醒 AI；脚本自己的外部副作用不会回滚。
- Check now：立即做一次真实判断，提交 checkpoint，命中时唤醒 AI；即使 Task 当前 Stopped/Blocked，这次一次性投送也能在 App 重启后恢复，但不会顺带启用定时器或改变暂停状态。
- Run now：绕过 Detector，直接强制执行一次 AI；已有待投送 Activation Event 时不可抢占，需等待结算或先停止 Task。
- Reset checkpoint：只清 MyAgents 托管的少量检测进度，不删除脚本自己的文件或数据库。
- Pause/Stop/Delete：停止后续检查；删除 Task 不删除它引用的用户脚本。

每个 Task 只有一个时间 Source 和一个 Detector；复杂条件应在一个 command Detector 内组合。连续对话可以绑定当前或任意已有 Session；Session 正忙时事件进入原有队列，不打断当前回合。检查次数与 AI 执行次数分开显示，所以大量 quiet 检查不会虚增模型执行统计。

持续、开放式、多轮推进不应创建 Loop Cron；使用 Goal Mode。

## Goal Mode

Goal 是当前 Session 的长程工作状态。用户在 Chat/Launcher 使用 `/goal` 或明确要求 Agent 创建 Goal 后，同一 Session 会围绕 objective 连续执行：一轮结束后宿主安排下一轮，直到完成、阻塞、用户暂停/取消，或系统终止。

它的关键特征：

- 复用当前 Session 的历史、Workspace、Runtime、Provider、Model、MCP 和输出路由。
- 不创建 Task，也不创建 Cron。
- 用户可以暂停、恢复和取消；模型只能在证据充分时提交 complete，或在同一 blocker 连续多轮无法推进后提交 blocked。
- Goal 运行中用户仍可发送消息，这些消息会进入同一 Session 的执行队列。
- 同一 Session 从桌面、私聊 IM 或 Agent Channel 打开时看到的是同一个 Goal 状态。
- 可设置截止时间和最大执行次数。达到结束条件会停止续跑。状态栏汇总的执行耗时与 Token 用于结果回顾，不是预算限制。

适合：需要 Agent 持续研究、实现、验证、迭代，且过程中可以自行推进的明确目标。

不适合：只需到某个时间提醒一次、缺少关键产品决策、或需要在多个独立 Task 之间编排责任的场景。

## Task 与 Goal 怎样组合

两者独立但可使用同一 Session：

- Task 负责“什么时候触发一次工作、状态怎样追踪”。
- Goal 负责“当前 Session 是否要持续多轮推进一个 objective”。
- 一个 Task prompt 可以明确让 Agent 在目标 Session 创建 Goal，但当前没有自动的 Task→Goal 编排对象。
- 同一 Session 同时收到用户消息、Task 回合和 Goal 续跑时，产品会在同一执行队列中依次处理。

不要为了“定时触发一次 Goal”而假设产品会自动把二者绑定；需要时应明确设计触发和会话归属。

## Session Goal 与 Space Goal

- Session Goal：本地执行模式，有 active/paused/complete/blocked/canceled 等状态。
- Space Goal：团队空间里的层级分类，用来组织 Issue，可以归档；不驱动本地 Session 自动续跑。

命令和 ID 也不同：`myagents goal` 与 `myagents space goal` 不能混用。

## 正确预期与常见误解

- “Cron list 空就是系统没有任务”：列表通常有 Workspace scope，应确认作用域。
- “Stopped Task 不能 run-now”：可以手动执行，但 schedule 仍保持停止。
- “Test Detector 完全无副作用”：只是不提交 MyAgents 状态；脚本自己的文件、网络和数据库副作用仍会发生。
- “退出 App 后条件检测仍会运行”：不会；它属于 App 内 Task harness，不是系统服务。
- “Goal complete 等于用户取消”：不是。模型完成、模型阻塞、用户取消是不同终态。
- “关闭 Goal 所在 Tab 就一定停止 Goal”：Goal 属于 Session；如果 Goal 仍在运行，或后台 Task/Channel 仍使用该 Session，它不一定随 Tab 一起停止。
- “Task done 后可以随便 rerun”：普通 Task可按状态机 rerun；已关联 Space Issue 的 Task 还受云端 claim/reopen 流程约束。

## 什么时候应转入 support

- 到点未触发、重复触发或执行时间漂移
- Stop 后旧执行结果覆盖了新一轮状态
- Task 状态与实际执行明显不一致
- Goal 暂停后仍持续续跑、取消后复活、结果投错 Session/Channel
- 同一 Goal 在不同入口显示冲突
- 旧任务迁移后丢失或 Loop 被错误自动转换
