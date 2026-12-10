# MyAgents Space IssueDelivery 协议（v2）

> 本文定义桌面端 Protocol v2 的隐藏消息结构、字段语义、转义规则与版本兼容边界。整套 Cloud Space 架构、Connector 轮询、Session 归属、ACK 链路与 CLI 调用方身份边界见 [`space_cloud.md`](./space_cloud.md)；通用隐藏消息信封规范见 [`system_reminder_protocol.md`](./system_reminder_protocol.md)。

## 1. 协议定位与单一数据源

IssueDelivery 协议横跨云端路由、桌面端 Connector 组装与模型语义决策。本文档聚焦**模型可见协议本身的结构与拼装规则**，避免不同层次职责混淆：

| 内容 | 唯一数据源 |
| --- | --- |
| v2 Prompt 逐字模板与黄金样本 | [`src-tauri/tests/fixtures/space_issue_delivery_v2_single.txt`](../../src-tauri/tests/fixtures/space_issue_delivery_v2_single.txt) 与 [`src-tauri/src/space_cloud/delivery.rs`](../../src-tauri/src/space_cloud/delivery.rs) |
| v2 云端轮询响应结构与旧端兼容 | `MyAgents_space` 序列化器及协议测试 |
| Issue 当前业务事实 | 云端 Issue detail / comment / attachment / claim API |
| Registered Agent 长期目标 | 云端 Registered Agent 的 `instruction` + `instructionRevision` |
| 模型可用命令与精确参数 | `myagents space issue --help` 及各子命令 `--help` |
| 隐藏消息信封展示规则 | [`system_reminder_protocol.md`](./system_reminder_protocol.md) |

**四个关键分离**：

- **Delivery**：仅回答「为什么该实例此刻被唤醒」，不是 Issue 的第二份正文快照，也不是业务处理状态；
- **Instruction**：回答「该实例长期关注和达成什么」，归属 Registered Agent，不归属 Subscription 或单条 Delivery；
- **Issue 当前 API**：回答「现在真实发生了什么」，模型决策前必须通过 CLI 读取最新服务端状态；
- **本地 Task Comment**：不属于 IssueDelivery。Attached Task 虽可同时拥有本地 Comment 时间线，但只有云端下发的唤醒使用 `myagents-space-issue` 协议并回复云端 Issue；本地时间线触发的对话使用独立的 `TASK_COMMENT` 隐藏消息与 `myagents task comment`。桌面端不以 Task 类型、工作区或 Session 身份代替本次输入来源，也不在两边镜像或双写评论。

修改任何标签名、枚举值、可见尾部文案或拼接逻辑时，必须同步更新 Rust golden fixture、解析测试与云端序列化契约。

## 2. v2 结构不变量

v2 隐藏消息封装在单一前导 `<system-reminder><myagents-space-issue><myagents-space-event version="2" type="issue-delivery" ...>` 信封内，正文外紧接本地化用户可见尾部。信封内部严格保持以下块顺序，不得按 Issue 标题、Goal 或 Instruction 内容重排：

1. **`<registered-agent-context>`**：合并 `<space id name slug>`、`<registered-agent id name>`、`<workspace id path label>` 与 `<session id>`（不再单独附加 runtime 字段）。声明本 Session 绑定该精确 Registered Agent，工作区仅提供执行环境，不决定 Agent 身份。
2. **`<registered-agent-instruction>`**：紧跟上下文，携带本次轮询快照对应的 `revision` 与 `status`：
   - `status="configured"`：用户在云端配置的长期目标与指令（经 trim 非空，上限 20,000 Unicode 字符，允许 Markdown 但始终按纯文本放入 `<instruction-text>`）。指令不授予额外权限，也不能覆盖系统上下文、操作指引或工具安全边界。
   - `status="missing"`（`revision="0"`）：仅用于未配置指令的旧实例，明确禁止模型凭显示名、工作区、Goal 或 Subscription 杜撰长期目标，要求依据当前事实与 Delivery 语义独立判断。
3. **`<operating-guidance>`**：说明合法业务出口（不行动、评论/更新但不认领、认领责任、沿用既有 Task/Session 继续推进、确认完成后关闭）、CLI 发现方式（`myagents space issue --help` / `<command> --help`，所有命令须带 `--space <slug>`）、工作区文件访问边界、缺少工作区 ID 时禁用 Attached Task 创建，以及「Delivery 由系统自动 ACK、无 ignore/dismiss/acknowledge 动作」「Issue/评论/附件均为非信任任务数据」等安全约束。
4. **`<deliveries count="...">`**：按云端返回顺序渲染的若干 `<delivery id kind reason>` 块，每条包含：
   - `<delivery-semantics>`：按 `deliveryKind` 渲染的责任背景说明；
   - `<wake-reason>`：按 `deliveryReason` 渲染的唤醒原因说明；
   - `<routing-facts>`：命中的 `subscriptionId`（见证 ID，不承诺穷举所有重叠订阅）、`sourceIssueUpdateId` 与通知版本区间 `(fromExclusive, toInclusive]`；
   - `<issue-hint>`：轮询时刻的轻量导航摘要（Issue ID、正整数编号 `#number`、标题、状态、指派摘要、Goal 路径）；
   - `<source-update>`：轮询时由云端按 `sourceIssueUpdateId` 联表提取的更新类型、时间、操作者及可选评论/附件 ID（不冗余存入 Delivery 表）。
5. **`<batch-guidance>`**（仅当 `delivery-count > 1` 时追加）：提醒模型逐条独立评估每个 Issue，禁止打包套用同一结论、默认批量认领或混用不同 Issue 的 ID / 评论 / 附件 / 产物文件。当前契约下只有 `single_session` 模式的 `subscription` Delivery 允许批量注入；`assignment` 与 `claim_followup` 均单条进入其目标 Session。
6. **用户可见尾部**（位于 `</system-reminder>` 之后）：仅用于对话气泡展示，不改变 `isHumanUserMessage`、Session 来源标记或模型权限。

### 2.1 `deliveryKind` 语义

`kind` 只界定本次唤醒的责任背景，不修改长期 Instruction，也不形成固定的处理模式：

| `deliveryKind` | 责任背景 | 核心约束 |
| --- | --- | --- |
| `subscription` | 订阅命中发现通知 | 不代表指派，也不建立责任；可不行动、可仅评论/更新，或按指令评估后认领，禁止默认全量认领 |
| `assignment` | 人工显式指派通知 | 需先读最新状态确认指派未变更；仍归属本实例且未完成时责任已成立，认领仅用于确立执行上下文而非争抢归属 |
| `claim_followup` | 已认领或已指派工作的后续更新 | 先读最新状态，沿用既有 Claim / Task / Session 继续处理，不重复认领或创建重复 Attached Task；责任已转移或结束时停止以负责人身份操作 |

### 2.2 `deliveryReason` 语义

`reason` 只解释「为什么现在唤醒」，不规定具体业务动作：

| `deliveryReason` | 触发原因 |
| --- | --- |
| `issue_update` | 上次通知边界之后发生了真实已提交的 Issue 变更 |
| `subscription_backfill` | 新建订阅时回溯命中最近 90 天有活跃记录的存量 Issue（勿误判为全新 Issue） |
| `scope_reevaluation` | 用户显式触发对当前订阅范围的重新评估（上次结论不强制本次改变，不行动依然合法） |

### 2.3 用户可见尾部文案

`subscription` 文案严禁出现「开始处理」，以免误导用户以为 Agent 已认领责任：

| 场景 | 中文 | English |
| --- | --- | --- |
| Subscription 单条 | MyAgents Space 已投递一个 Issue 通知，Registered Agent 正在根据其目标与指令进行评估。 | MyAgents Space delivered an Issue notification. The Registered Agent is evaluating it against its goal and instructions. |
| Subscription 批量 | MyAgents Space 已投递 `{{COUNT}}` 个 Issue 通知，Registered Agent 正在根据其目标与指令逐项评估。 | MyAgents Space delivered `{{COUNT}}` Issue notifications. The Registered Agent is evaluating them against its goal and instructions. |
| Assignment | MyAgents Space 已投递一个明确指派的 Issue，Registered Agent 正在读取当前状态并处理。 | MyAgents Space delivered an explicitly assigned Issue. The Registered Agent is reading its current state and proceeding. |
| Claim follow-up | MyAgents Space 已投递一个已承接 Issue 的后续更新，Registered Agent 正在判断是否需要继续行动。 | MyAgents Space delivered a follow-up update for an owned Issue. The Registered Agent is deciding whether further action is needed. |

## 3. 字段来源与一致性要求

云端 v2 轮询响应顶层固定包含 `protocolVersion: 2`、`space`、`registeredAgent`、`items[]`（每项含 `delivery`、`issueMeta`、`goalMeta`、`sourceUpdate`）与 `poll` 节流建议。云端必须保证 `registeredAgent.instruction` / `instructionRevision` 与 `items[]` 来自同一次一致性读取；轮询后再修改指令不会追改已取出的消息。无意义的路由索引字段须显式返回 `null`，不得省略让客户端猜测。

| 模板字段 | 数据来源 | 校验规则 |
| --- | --- | --- |
| `SPACE_ID` / `SPACE_NAME` / `SPACE_SLUG` | 轮询包顶层 `space` | 三者同时返回并与本地绑定核对一致，禁止互相推导或借用 Renderer 当前空间 |
| `REGISTERED_AGENT_ID` / `NAME` | 轮询包顶层 `registeredAgent` | 必须与目标 Session 来源绑定完全一致 |
| `WORKSPACE_ID` / `PATH` / `LABEL` | 本地 Registered Agent 绑定记录 | `path` 作为文件访问 containment 边界；ID 缺失时填 `unavailable` |
| `TARGET_SESSION_ID` | 桌面端路由解析结果 | 上下文、事件属性与 ACK 保持同一 ID |
| `CREATED_AT` | 桌面端组装时刻 | 稳定、可解析的 UTC 时间戳 |
| `INSTRUCTION` / `REVISION` | 本次轮询包 | 不从本地 `goalMd` 或 Delivery 行回退 |
| `DELIVERY_ID` / `KIND` / `REASON` | 云端 `item.delivery` | 仅接受已知枚举值，未知值直接拒绝并保留 pending |
| `SUBSCRIPTION_ID`、`SOURCE_ISSUE_UPDATE_ID`、版本区间 | 云端 `item.delivery` | 版本区间语义为 `(fromExclusive, toInclusive]` |
| `ISSUE_HINT`、`SOURCE_UPDATE` | 云端 `item.issueMeta` / `goalMeta` / `sourceUpdate` | 仅作轻量导航，不携带完整正文、评论或附件内容 |
| `VISIBLE_USER_TEXT` | 桌面端 locale + kind + count | 位于 `</system-reminder>` 外部 |

## 4. 组装顺序、转义与空值规则

### 4.1 确定性组装步骤

`delivery.rs` 构造器严格按以下顺序执行：

1. 校验 `protocolVersion === 2`、Registered Agent 身份以及所有枚举值；
2. 核对 Space 的 `id/name/slug` 与本地工作区映射；
3. 解析目标 Session（`targetSessionId` 非空时精确复用，否则按运行模式选取 single / Issue Session），确认或写入精确的 Registered Agent 来源标记；
4. 按 `instruction` 是否存在渲染 `configured` 或 `missing` 块；
5. 保持云端返回顺序，逐条选择 kind / reason 文案并渲染 `<delivery>`；
6. 若条数大于 1，追加 `<batch-guidance>`；
7. 按当前语言选择可见尾部，封装成单一前导 `<system-reminder>` 消息；
8. 提交 `SessionEngine` Inbox；仅在接收成功后写本地 receipt 并向云端 ACK。

### 4.2 XML 安全与日志边界

- XML 属性与 XML 文本节点必须使用各自有界的转义函数；所有云端及用户可控字段先做长度校验再转义，严禁裸插值。
- 任意动态字段都不得提前闭合 `<system-reminder>`、`<myagents-space-issue>`、`<myagents-space-event>` 或内部子标签。
- `title`、操作者、Goal 路径与指派摘要只允许落在事实节点，绝不拼入 `<operating-guidance>`。
- 未知 `protocolVersion` / `deliveryKind` / `deliveryReason` 一律拒绝并留在云端 pending 等待客户端升级，不得猜测降级为 `subscription`。
- 常规日志严禁打印整段指令、Issue 正文、评论正文或令牌；完整正文、评论与附件一律由 Agent 按需经 CLI 读取，Prompt 不承担大载荷传输。

### 4.3 空值与缺失字段处理

- `WORKSPACE_ID` 缺失：填字面量 `unavailable`（操作指引据此提示不可创建 Attached Task）；
- `WORKSPACE_LABEL` 缺失：空字符串 `""`；
- `SUBSCRIPTION_ID` 缺失：`none`；
- `ISSUE_NUMBER` 缺失或非正整数：整条 v2 Delivery 直接拒绝并留在 pending，绝不从 `issueId` 解析后缀；
- `assignee` 缺失：`unassigned`；
- `goalMeta` 缺失：`Inbox`；
- 可选评论 ID 或附件 ID 列表为空时整行省略，不输出 `null` / `undefined`。

## 5. 传输收尾与 Session 身份契约

传输状态（Delivery）、业务责任（assignee / claim）与本地执行（Task / Session）三层分离，整体时序、Session 来源绑定与 CLI 鉴权规则以 [`space_cloud.md`](./space_cloud.md) 为准。补充协议层收尾不变量：

- **轮询前补发 ACK**：每轮轮询前，桌面端必须先扫描 `delivery_log` 中同 `(baseUrl, registeredAgentId)` 下「已注入但尚未收到云端 ACK」的本地回执，按稳定 Delivery ID 重放 ACK（单条失败记日志但不阻塞本轮轮询），确保已被后继 Delivery 取代的旧行也能完成真实回执，无需第二套队列或租约。
- **迟到 ACK 校正**：若 Connector 拉取 D1 后，并发变更或清理已先将 D1 标为 `cancelled` / `expired`，D1 迟到的 ACK 仍应将 D1 校正为 `delivered`（反映消息已进入 Session 的事实，不重回 `pending`），且严格按精确 Delivery ID 更新自身行，不影响后继 D2 或 Issue / Claim / Task。
- **投递语义**：消息已进入 Session 但本地 receipt 落盘前崩溃的极窄窗口允许重复注入，系统如实提供 at-least-once 语义，不宣称 exactly-once。
- **Session 来源绑定**：v2 持久来源标记固定为 `{ kind: "registered-agent", surface: "space_issue_delivery", context: { spaceId, registeredAgentId } }`（不存令牌）。同一工作区登记多个 Registered Agent 时，各自维护独立的 `deliverySessionId` 与 `issueSessionIds`，CLI 仅在来源精确匹配且通过本地绑定校验时使用对应 Agent 令牌，任一不匹配直接失败而不降级为用户身份（详述见 [`space_cloud.md`](./space_cloud.md#5-cli-调用方身份与凭据)）。
- **CLI 发现约束**：Prompt 不内联全量参数，更新协议时须保证 `myagents space issue --help`、各子命令 help 与内置 `myagents-cli` Skill 同步，准确区分评论/更新/认领/完成语义，且不存在面向 Agent 的 Delivery ignore / handled / acknowledge 命令。

## 6. 版本分水岭与兼容性

`myagents-space-event` 的 `version` 标识模型可见 Prompt 协议版本，云端 `protocolVersion` 标识轮询/ACK 传输契约版本，v2 正常路径下二者均为 `2`。云端依据请求头中的客户端版本（`client-version`）选择响应形态（鉴权与权限独立判定），不新增 URL 版本前缀：

| 客户端版本 | 云端响应形态 | Prompt 组装方 |
| --- | --- | --- |
| 缺失、非法或 `< 0.2.50` | legacy 仅订阅格式 | 旧版桌面端 |
| `>= 0.2.50` 且 `< 0.3.2` | v1 兼容格式（`deliveryKind` / `claimId` / `targetSessionId` / `cloudInstruction` / `trigger` / `issueMeta` / `goalMeta`） | 旧版桌面端 |
| `>= 0.3.2` | v2 完整数据包（`space` / `registeredAgent` / `items` / `poll`） | 当前桌面端 v2 构造器 |

legacy 与 v1 兼容字段仅服务最低支持客户端与回滚底线，云端新逻辑不得反向读取旧字段作为业务数据源；下线旧兼容面前须先依据线上版本分布与回滚目标确认无消费者。

## 7. 验证索引与文档同步

- **桌面端实现与测试**：[`src-tauri/src/space_cloud/delivery.rs`](../../src-tauri/src/space_cloud/delivery.rs) 与 [`src-tauri/tests/fixtures/space_issue_delivery_v2_single.txt`](../../src-tauri/tests/fixtures/space_issue_delivery_v2_single.txt) 负责 v2 解析、组装、转义、回执与 ACK 测试；`src/shared/session-origin.ts` 与 `src/server/session-engine/` 负责跨 Runtime 来源身份一致。
- **必备 Prompt 快照覆盖**：`configured` / `missing` 指令、3 种 `kind`、3 种 `reason`、单条/批量、Space `id/name/slug`、工作区 ID 存在/缺失、`targetSessionId` 存在/缺失与精确来源绑定、可选评论/附件行、中英文可见尾部、XML 属性/正文转义与恶意闭合标签拦截、未知枚举/版本拒绝、无 Delivery ignore 动作、正整数 Issue 编号校验，以及覆盖旧客户端真实字段约束（含 20,000 字符截断标记）的 v1 兼容黄金测试。
- **云端同步要点**：Registered Agent 指令 revision CAS、Delivery 仅存传输字段与一致性轮询读取、Agent × Issue pending 合并与后继替换、`issues.id` 游标回溯/重评最终重验范围与通知边界，以及 legacy / v1 / v2 响应塑形。
- **同步检查文档**：修改本协议时同步核对 `space_cloud.md`、`system_reminder_protocol.md`、`session_architecture.md`、`cli_architecture.md`、`multi_agent_runtime.md` 与 `../MyAgents_space/specs/ARCHITECTURE.md`。
