# Multi-Agent Runtime 架构

> 本文说明内置 Claude Agent SDK（`builtin`）、Integrated DSH、Claude Code、Codex 与 Antigravity CLI 如何接入统一的 Product Session。各 Runtime 的安装版本、完整 RPC schema 与字段枚举以锁文件、生成类型和源码为准，本文不另抄副本。

## 1. 总体边界

浏览器 MCP 的[接入与资源边界](./managed_browser.md)按产品 Session 生效。当前 Runtime 负责选择与原生工具观察，不能把 Worker 端口当作 MCP 入口。原生工具返回与轮次结算分别为未决操作提供收件和终态证据。工具关闭或浏览器故障不构成重放用户输入的理由。

```text
routes
  -> session-engine/selector.ts
      -> builtin-adapter.ts  -> agent-session.ts -> Claude Agent SDK
      -> external-adapter.ts -> external-session.ts -> AgentRuntime
                                                      |- Integrated DSH (RuntimeProcessHost)
                                                      |- Claude Code CLI
                                                      |- Codex app-server
                                                      `- Antigravity CLI (ACP)
```

`SessionEngine` 是路由层访问当前 Session Runtime 的唯一入口。Route handler 只负责请求校验与响应映射，不得自行分支判断 builtin / integrated / external，也不得直接引入具体 Runtime 模块。

Runtime 抽象统一的是产品行为，而不是共享可变状态：

- Product Session 身份、元数据与产品历史由 Session 层管理；
- `builtin` 独立维护 SDK Query 状态；Integrated DSH 与外部 Runtime 复用 `external-session` 的队列、配置与历史模块，各 adapter 各自管理底层原生执行状态；
- `src/server/session-core/` 只放无副作用的纯策略逻辑；
- 某 Runtime 不支持的能力应通过 capability 或明确错误表达，不做伪对称的空实现。

Product Session 身份、恢复、配置快照及 Fork / Rewind / Retry 通用产品规则见 [`session_architecture.md`](session_architecture.md)。

## 2. SessionEngine 接口规范

`src/server/session-engine/` 统一承载以下产品操作：

- 桌面、IM、Inbox 与定时任务轮次的入队与接收；
- 按精确业务持有者（domain owner）和 `queueId` 执行停止；
- 实时状态、流式重放、最新结果、终态摘要与配置快照读取；
- Rewind、Fork、Retry 与 Runtime 侧的 Product Session 绑定；
- 模型、权限、推理强度、MCP、Agent、Plugin 与交互场景配置；
- 按 adapter 能力提供 pre-warm、运行期诊断与原生上下文压缩（compact）。

`product-session-binding.ts` 是 Product Session `prepare / commit / rollback` 的事务入口。adapter 必须先完成底层 Runtime 准备再提交产品绑定，原生 Session / thread ID 始终与 Product Session ID 分离。桌面「新对话」由 App 与 Rust 发布新 Session 并交接原 Tab，见 [Session §4.4](session_architecture.md#44-rewindforkretry-与-reload-anchor)。

`runInjectedTurn()` 等同步入口必须等待真实的终态结果，并读取 adapter 的成功分类：`isBusy() === false` 或进程退出均不代表 turn 成功。跨 Runtime 的读取接口一律返回不可变快照，REST 恢复、后台完成态、通知及 Task / Goal 不得猜测 Runtime 类型或读取内部状态。

## 3. 统一接口与事件规范

### 3.1 `AgentRuntime`

外部与集成 Runtime 实现 `src/server/runtimes/types.ts` 中的 `AgentRuntime`：安装检测与模型发现、启动/恢复、消息发送、权限响应、停止，以及可选的同轮插入（steer）、配置应用与原生操作。该接口只封装传输与协议能力，Session 生命周期由 `external-session` 编排。

### 3.2 `UnifiedEvent`

各底层协议先归一化为 `UnifiedEvent`，再由 `external-session` 转为产品事件与历史记录：

| 事件类别 | 产品语义 |
| --- | --- |
| text / thinking | 流式正文与思考块 |
| tool use / result | 工具调用生命周期与附件 |
| permission / question | 审批与结构化提问请求 |
| session / turn terminal | 进程、轮次与最终成功状态 |
| usage | 轮次 token 用量与上下文占用快照 |
| runtime tool catalog | 当前进程实例实际加载的工具目录 |
| diagnostics | 鉴权、环境、MCP、扩展等运行状态 |
| agent plan | Runtime 原生计划的临时 UI 视图 |

协议增量内容不写入原始正文日志；成功结束后只输出有界、脱敏的摘要。新增 Runtime 事件应先纳入 `UnifiedEvent`，不在前端为单个协议新增专属分支。

### 3.3 中性类型归属

跨 Runtime 或跨进程共享的类型放在最窄的无副作用模块中：

- `src/shared/types/runtime.ts`：`RuntimeType` 与共享展示类型；
- `src/server/provider-types.ts`：服务端 Provider 身份与环境类型；
- `src/shared/types/tool-input.ts`：前后端共用的工具输入结构；
- `src/server/session-core/`：队列、终态、活跃度、MCP 与配置纯策略。

## 4. Runtime 身份与来源

外部 Runtime 除 `RuntimeType` 外还携带 `runtimeSource`：

| 来源 | 管理方 |
| --- | --- |
| `system-cli` | 用户自行安装、登录和配置的本机 CLI |
| `managed-provider` | MyAgents 管理的二进制、安装清单、登录态与受管扩展 |

同为 Codex，两种来源也不能共用进程或混用配置。Rust 在每次 Sidecar ensure 开始时解析一次完整 `RuntimeIdentity(runtime + source)`，复用校验与进程启动使用同一份快照，中途不重新读取 Agent 配置。

显式选择系统 CLI 优先于 Provider 兼容映射。托管 Provider 的就绪状态由自身开关、安装清单与认证态决定，独立于系统 CLI 检测。

托管 Codex（Managed Codex，界面名 `MyAgents (Codex)`）的 Agent 偏好为 `{ family: 'managed-provider', id: 'managed-codex' }`，兼容字段为 `runtime: 'codex'` 与 `runtimeConfig.source: 'managed-provider'`；模型、权限与推理强度保存在 `runtimeConfig`。切换运行环境保留普通 Provider 偏好，SDK 与 DSH 的模型列表仅展示各自支持的普通 Provider。CLI 中 `--providerId codex-sub` 继续作为托管来源别名，`--runtime codex` 选择系统 CLI。

启动期 v2 配置迁移在配置锁内按有效旧身份转换 Agent，保留只读历史渠道设置并清理全局 `codex-sub` 默认值，随后在 Project 锁内清除唯一归属托管 Agent 的旧 `codex-sub` 模型组合；两步均成功后才能完成后续迁移，重试从已转换状态继续。TS 与 Rust 在迁移前共用相同的旧身份识别规则。

启动期 v3 迁移在旧版托管 Codex 转换与 Project 清理完成后执行。持有配置锁重读旧 `defaultIntegratedRuntime`，将其写入未指定运行环境的 Agent（包括归档、未关联记录），不按当前供应商改写基础偏好。已有偏好、历史运行身份、渠道覆盖和会话绑定均保留。补齐 Agent、删除旧字段、初始化开发者选项 `newAgentIntegratedRuntime` 为 Claude Agent SDK 和写入版本号在同一次原子替换中完成。旧字段只在迁移前用于兼容读取。

全局模型目录使用 Rust 当前探测的系统 CLI 路径与匹配 PATH，缓存随启动目标版本失效；已有会话继续读取自身运行时目录。拥有配置快照的桌面 / Task / IM Session 持久化完整执行身份与配置，Agent Channel 的模型、Provider、权限与 MCP 同样服从该 Session；默认重载不改写旧会话，显式切模经 `SessionEngine` 在空闲或下一轮生效。埋点与执行身份校验必须携带完整 `source`，避免混淆托管与系统用量。

Claude SDK 与 DSH 的权限菜单文案可以相似，底层参数键各自独立。Agent 配置写入器在切换内置运行环境时，于同一次原子写中清理 `runtimeConfig` 与外来 `permissionMode`（未显式指定时回落到目标默认值）；读取旧配置时跳过外来权限值，菜单展示与请求发送使用同一解析结果。

托管 Codex 的目标下载版本以 `src/shared/managed-codex-runtime.json` 为唯一锁定源，运行期以安装器原子发布并校验后的 `installed.json` 为准；下载更新期间不阻断现有健康版本或运行中会话。

### Launcher 系统 CLI 更新

Launcher 先通过 `cmd_detect_runtimes` 探测安装路径，打开运行环境菜单后再经 `cmd_system_cli_versions` 异步读取版本号（读取失败不改变安装状态）。用户触发更新时，Rust `system_cli_update` 使用与探测一致的绝对入口和 PATH 启动原生更新进程，并按安装类型校验写入目标：原生 Claude 验证安装器启动器，npm Codex 验证 shim 与 `npm root -g` 归属同一安装，原生 Antigravity 由自身 updater 替换入口；其余无法定位写入目标的安装交由终端自行更新。

更新结果以同一启动入口的更新后版本为准：Claude Code 与 Antigravity 返回已最新且版本一致时显示最新；Codex 退出码为 0 时可能重装了同版本，需以版本对比判定结果。关闭菜单不取消更新，应用退出走既有进程终止流程，不改动现有会话的 Runtime 绑定。

### Integrated DSH 身份

打包时的 DSH 来源按 [构建资源准备](build_resource_preparation.md#integrated-dsh-构建来源) 确定：正式包以 Release 锁为准，显式本地 Dev 构建由已验证 handoff 派生一次性 effective lock；两种来源在打包前统一冻结 TypeScript 与 Rust 运行身份。

`src/shared/integrated-runtimes/resolver.ts` 结合发行策略、Agent `runtimePreference`、Provider 约束与就绪状态解析 `EffectiveRuntimeBinding`。正式发行版始终开放工作区 Runtime 选择。新建工作区时，桌面和 CLI 将 `newAgentIntegratedRuntime`（缺省 Claude Agent SDK）写为 Agent 的 `runtimePreference` 和兼容字段 `runtime`，显式创建参数优先。开发者模式只控制入口可见性。新会话、任务和渠道不读取这个创建选项。Rust 按 `Project.agentId` 解析新 Session 身份时必须保留显式 `builtin` 结果，`None` 仅表示无法确定 Agent 身份，不可误用为 SDK 标记。已有 Session 优先读取冻结的 `runtimeBinding`，未知组合仅允许读取历史，不得静默回退到 SDK。

`SessionEngine` selector 将 DSH 交给 `integrated` adapter（内部复用 `external-session` 基础设施）。调用方识别 SDK 专属路径时必须判断 `engine.kind === 'builtin'`，不可将所有非 `external` 引擎都当成 SDK。

## 5. 各 Runtime 协议

### 5.1 Builtin Claude Agent SDK

`builtin` 直接调用 Claude Agent SDK，通过常驻 `messageGenerator()` 复用单个 Query。`src/server/agent-session.ts` 作为公共入口，状态按职责拆分到 `src/server/builtin-session/`。

SDK 的 `system_init`、终态、MCP 状态与后台任务均绑定到精确的 Query 实例，旧 Query 或旧进程实例的迟到事件一律丢弃。MCP 启动观察为软门禁，MCP 变更与重建为轮次边界的正确性栅栏。详规见 [`session_architecture.md`](session_architecture.md)。

### 5.2 Claude Code

Claude Code 采用 `-p` 模式与 NDJSON stdio，每轮启动独立进程，后续轮次以原生 session ID resume：

```text
stdin user message
-> stream_event / control_request / system
-> result
-> process exit
```

每个 `claude -p` 子进程（含并行标题生成）独立解析 NDJSON，仅主进程可提交续接 ID。`result.is_error` 为真时一律按失败处理，即便 `subtype` 为 `success`。权限模式使用 CLI 原生参数，并在 Runtime 边界与产品权限做显式映射。

系统 Claude Code CLI 的权限菜单与快捷键轮换提供 Accept Edits、Bypass Permissions、Don't Ask；Manual、Auto、Plan 仍作为合法运行参数保留，已有会话继续按原权限执行并如实展示，菜单隐藏项不改写已持久化权限。

每次主进程启动通过 `--settings` 将当前 Session 可用的关联目录写入原生 `permissions.additionalDirectories` 与 `permissions.workingDirectoriesAsGiven`（存在 SessionStart hook 时复用该设置文件，否则内联传入），主目录仍作为进程 `cwd`。

由于部分 CLI 版本在 `init` 前中止时不会向 stdout 输出 Session ID，MyAgents 保留 SessionStart hook：每次主进程启动生成独立设置文件，Sidecar 按启动标识校验回调并在退出或失败时清理。只读 forwarder 固定由 Sidecar 的 `process.execPath` 启动，不从外部 PATH 查找 Node；hook 命令使用安全的 Bash 引号与 `shell: bash`（Windows 走内置 Git Bash），兼容旧 command-hook 形态而不依赖新版本专属 `args` 字段。外部 Runtime 与 AI Shell 的环境策略保持独立。

当 IM / Agent Channel 经 `native-card` 或 `text` 承接同步 `AskUserQuestion` 时，必须保留 stdio 权限通道；高权限模式可对普通工具快速放行，但不可用 bypass 吞掉结构化提问。

<a id="53-codex"></a>
### 5.3 Codex

Codex 使用 JSON-RPC 2.0 `app-server`，同一活跃进程跨轮复用，进程释放后以原生 thread ID 恢复（详见 [后台 Chat Tab 休眠](./session_architecture.md#后台-chat-tab-休眠)）。adapter 负责 `initialize`、`thread/start|resume|read|fork`、`turn/start|steer|interrupt`、权限请求与订阅关联。

#### 模型目录、推理强度与配置

- `initialize` 完成后并行拉取模型目录、Skills 配置/扫描与原生 `config/read`（Skills 扫描等待根目录配置，原生配置读取失败阻断启动）。
- 托管 Codex 的推理档位以当前 `app-server` 的分页 `model/list` 返回的 `supportedReasoningEfforts` / `defaultReasoningEffort` 为准；聊天窗通过 Tab API 读取本 Session 活跃进程目录，不借用 Global Sidecar 目录；启动器与 Agent 设置使用已安装版本目录，刷新失败不改写用户选择。
- 托管 Provider 的可执行前提为「已启用、安装可用、鉴权有效」，不要求模型目录非空。目录属于 ConfigProvider 临时发现状态：同安装/账号刷新失败保留上次结果，身份变化清空旧目录；未选具体模型时仍可创建新会话（冻结托管绑定、`runtimeSource` 与 `codex-sub`，由 `app-server` 采用原生默认模型），仅选中具体模型时冻结模型与 `providerExecutionIdentity`。
- Agent 设置将托管 Codex 的具体模型、权限与推理强度写入 `runtimeConfig`，工具选择沿用 Agent MCP 配置。新建桌面会话省略 `model` 时继承 Agent，传 `null` 时由 CLI 选默认模型，传具体 ID 时冻结模型；切换模型保留仍受支持的推理档位（目录缺失时保留现值）。
- 推理强度存储保留原始字符串及 `default` 哨兵，不对未来档位做固定枚举过滤。系统 Codex 清除已下发覆盖时必须显式下发默认档位（优先原生配置，其次模型目录；省略字段会保留旧值；无法确定默认值时返回可操作错误）。
- 托管与系统 Codex 的速度独立于推理强度。`initialize` 握手确认进程版本支持逐轮覆盖（目前以已核验的 0.171 为保守下限）后，从当前模型的 `serviceTiers` 读取加速档位。忽略旧版 `additionalSpeedTiers`，不把原生 `defaultServiceTier` 当作产品默认值。没有可信版本时隐藏加速选项，标准保持旧协议，无法覆盖旧 CLI 的线程默认值。
- 默认模型的能力以原生配置为准。临时目录进程在缓存未命中且支持逐轮速度时并行读取 `config/read` 与 `model/list`。活动进程复用启动配置，跟随系统 CLI 的会话优先采用线程实际模型。原生默认模型不在目录中或配置读取失败时，不借用其他模型的加速能力。
- 桌面消息在入队时固定速度，首轮和后续 `turn/start` 均通过 `serviceTierForTurn` 显式传 `default` 或本进程模型支持的 ID，例如 `priority`。已选加速但无法确认支持时阻止该次请求，提示切回标准或刷新目录。`turn/steer` 不变。速度不改原生配置、不更新线程默认值、不重启进程。
- 系统 Codex 使用同一可执行文件、工作目录和环境运行 `codex mcp list --json` 判定原生有效服务名；追加项经独立启动参数传入，遇名称冲突或目录不可确认时在对应工具行发布跳过原因。

#### 权限、沙箱与关联目录

托管 Codex 与系统 Codex 共用相同的权限预设与原生参数映射：

| 菜单文案 | 持久化模式 | `approvalPolicy` | `sandbox` | `approvalsReviewer` |
| --- | --- | --- | --- | --- |
| 请求批准 | `auto-edit` | `on-request` | `workspace-write` | `user` |
| 帮我批准 | `full-auto` | `on-request` | `workspace-write` | `auto_review` |
| 完全访问权限 | `no-restrictions` | `never` | `danger-full-access` | `user`（无原生审批请求） |
| 历史只读会话 | `suggest` | `untrusted` | `read-only` | `user` |

新交互会话未指定权限时默认 `full-auto`。历史 `suggest` 与旧产品 `plan` 继续以只读恢复，打开菜单不改写历史值；升级前托管来源显式保存的 `auto-edit` 转为人工审核，用户可改选「帮我批准」。`thread/start`、`thread/resume` 与每轮 `turn/start` 均显式传入 `approvalsReviewer`，并由 `thread/start|resume` 的回执确认生效值（未启用请求的 `auto_review` 时报不支持）。

进程内保存当前实例的工作区沙箱基线：从 `config/read` 读取网络、额外可写根和临时目录排除规则，并以 `thread/start|resume` 返回的有效 `workspaceWrite` 策略校准，从完全访问切回时仍沿用该基线。不得用 `thread/resume` 配置尚无 rollout 的预热 thread，也不得逐轮硬编码 `networkAccess=false`。未获批 `command/exec` 代理探针受网络限制只表示需要审批，不能据此判整个 Codex 不可用。MyAgents Host Tool 的审批仍归客户端 dispatcher，不受原生 `auto_review` 绕过。

存在可用关联目录时，托管与系统 Codex 均在初始化时声明 `experimentalApi`，以便在 `thread/start|resume` 与 `turn/start` 传入 `runtimeWorkspaceRoots`；`experimentalRawEvents` 独立控制，仅用于托管 Codex 新线程。`requiredHumanApproval` 为独立实验能力，当前未接入强制真人单次交互前不声明此能力，避免原生 `prompt-user` 降级放行。

#### 轮次、交互、搜索与工具

- 一个 Session Sidecar 最终只绑定一个 root thread；RPC 响应与通知可能乱序，必须按 `threadId`、`turnId` 与消息 ID 关联。
- `agentMessage.phase`（`commentary` / `partial_answer` / `final_answer`）仅描述文本阶段；文本块在 `item/completed` 关闭，主轮次以 `turn/completed` 与子 Agent 终态门禁共同结束。原始 `additional_tools` item 是工具目录而非工具调用。
- 原生 `webSearch.results`（standalone 搜索的不透明 JSON）保留在 `WebSearch` tool-result 的 `{ results, answer }` 中，`answer` 保留查询摘要，不用顺序或 `openPage.url` 猜测引用来源；assistant 原文与产品历史保持不改写，引用可读转换仅发生在展示层。
- Server → Client 请求采用显式白名单，未知请求校验失败即拒绝；升级二进制时从实际 schema 重新生成 `managed-codex-protocol.json` 快照，原生文件清单以实际 npm 平台包为准。审批与结构化提问可并发，后端按 `requestId` 保存多项，前端按 FIFO 队列展示。
- 非阻塞问题来自 root `agentMessage` 的 `delivery: "async"` / `questions`，在 item 完成时校验并随 `text_stop` 写入该 text block 的 `asyncQuestions`（不从 Markdown 猜测）。回答经普通 `sendDesktopMessage` 附带 `asyncQuestionReply` 提交，只有被真正接收的用户消息才算已回答（HTTP queued 或 steer RPC ack 均不算）；`turn/start` 回答在原生发送成功后写入历史并复用 `dispatchAcceptance` 保证 user → assistant 顺序，实时回答须收到原生 user echo，取消或失败释放队列项并恢复问题关联。子 Agent 事件保持嵌套 trace，不升级为主对话问题卡片。
- 工具与子 Agent item（命令、文件修改、MCP、动态工具、搜索、读图/生图与 collab-agent）统一映射为标准内容块与附件管道，原始载荷不越过 adapter，也不写入日志。

#### Codex 原生分支（Rewind / Fork / Retry）

通用产品契约见 [Session §4.4](session_architecture.md#44-rewindforkretry-与-reload-anchor)。Codex adapter 在 mutation lease 内处理原生历史边界：

- root `turn/start` 关联产品用户消息 ID，成功终态后持久化原生 turn anchor；
- **Rewind**：目标有 anchor 时请求 `before-turn`（保留紧邻目标的原生终态轮次，含 `completed` / `interrupted` / `failed`）；目标失败无 anchor 时，空前缀改用新 thread，非空前缀以紧邻的 assistant anchor 请求 `through-turn`，缺少精确边界则直接报错；
- **Fork**：以 `through-turn` 创建新 Product Session，源 Session 保留原原生身份；
- 创建非空原生分支后，adapter 必须确认源 `app-server` 进程完全退出再交出新身份（`thread/unsubscribe` 不能证明写入者已释放）；空前缀新建 thread 无需先建空分支。若产品层已提交但后续停源或恢复失败，必须如实返回「已提交需恢复」，不能伪报未执行；
- **Retry**：在同一 lease 内完成 Rewind 与普通入队，保留期间新入队消息并将重放排至队首后释放 lease。不得用实验性 rollback 或猜测前序 turn ID 替代原生历史。

### 5.4 Integrated DSH

Integrated DSH 通过 `src/server/integrated-runtimes/dsh/runtime.ts` 与 `RuntimeProcessHost` 连接单个 Session 专属的 DSH 进程实例：

- **职责边界**：DSH Runtime 独占原生 Session / Turn、DSH 工具管线、权限版本链、子 Agent 与 Shell Jobs；Host 的 `SessionStore` 与 `external-session` 负责产品历史、冻结绑定、队列编排与恢复日志。
- **扩展与上下文**：结构化 `DshSystemContextSnapshot` 按 global / root 分段投送，扩展由共享 `product-extensions` 编译并经 `DshAttachmentRegistry` 引用下发，与托管 Codex 共享宿主工具分发器。
- **进程与恢复**：传输或进程异常必须向共享生命周期模块发送 `session_complete` 以释放运行状态；权限变更先存期望值，在下一轮 `config/apply` 确认生效后才发送 `turn/start`；Fork / Rewind / Retry / Delete 走原生事务与 receipt 对账。

完整协议、持久化、网络凭据、扩展与联合变更规范见 [`myagents_dsh_integrated_runtime.md`](./myagents_dsh_integrated_runtime.md)。

### 5.5 Antigravity CLI

Antigravity CLI 作为 `system-cli` 接入，用户在终端安装 `agy` 并完成登录。桌面探测仅解析可执行路径以便启动页即时展示，版本号为可选元数据；实际会话通过 `agy acp --process-per-session` 与 ACP `initialize` 校验。

- **目录与环境**：新建与恢复共用目录快照；仅当 ACP `initialize` 声明 `sessionCapabilities.additionalDirectories` 时才向 `session/new` / `session/resume` 传入关联目录，否则以主目录为 `cwd` 并在系统提示词说明配置目录。启动前按用户 Shell PATH 解析 `agy`，并向子进程注入内部 CLI 环境（`~/.myagents/bin` 置顶、`PWD`、`MYAGENTS_PORT`、`MYAGENTS_SESSION_ID`、`MYAGENTS_INTERNAL_CLI_TOKEN`）。
- **模型与推理档位**：未绑定会话时，通过 `agy models` 发现模型。Global Sidecar 合并并发查询并缓存实时非空目录 60 秒，显式重试传 `refresh=1` 绕过内存缓存。已绑定会话以当前 ACP worker 的 `configOptions` 为准，目录为空亦有效。未绑定查询返回前复检 Session 与进程代次，若首轮已绑定则以 ACP 目录为准。继续兼容旧版扁平模型 ID。
- **模型列表回退**：只有显式传 `fallback=1` 的桌面选择器能在非鉴权错误后使用匹配的快照，响应附带 `degraded` 和 `warningCode`。CLI、任务校验和 IM 保持实时查询。Antigravity adapter 从成功 CLI 查询和已绑定 ACP 会话写入快照，现代 ACP 只记录它明确报告的模型档位，会话选中值不作为默认值。快照（7 天有效）与鉴权失效记录共用 `~/.myagents/cache/antigravity-acp-models.json`，通过 `withFileLock` 比对观察次序并原子写入。指纹在子进程启动前采集，旧观察不能覆盖更新的结果。降级结果每次从共享文件读取。鉴权失败直接返回结构化错误，日志只记录错误码、退出码和摘要。
- **会话与权限**：每会话独立启动一个 ACP 进程。原生会话可能先于首条产品消息建立，首次接收时将原生 ID 与产品会话一并落盘；恢复失败保留原绑定与历史，历史缺失绑定时只读并明确报错。桌面权限菜单提供「请求批准」（`accept-edits`）、「帮我批准」（`auto`）与「完全访问权限」（`--dangerously-skip-permissions`）：前两项通过 ACP `mode` 切换，完全访问为启动参数，进出时在轮次边界重启进程并以同一原生 Session ID 恢复。新交互会话默认「请求批准」，历史 `default` / `plan` 按原值恢复；新 IM 与未显式指定权限的后台任务 / Goal 默认解析为 `dangerously-skip-permissions`。启动与恢复均重新下发显式模型、推理档位与权限（桌面与新 Inbox 会话必须应用显式档位后才放行执行）。
- **工具、Skills 与 MCP**：工具选择在新建会话时写入快照，聊天菜单保持只读（因恢复首轮可能尚未就绪工作区原生 MCP 且 ACP 缺少就绪确认）。追加 MCP 前综合 CLI 全局清单、已启用插件与工作区 MCP 文件做冲突检查，遇无法识别插件来源时跳过追加；选配或凭据变更在空闲边界换进程恢复。ACP 未回报工具目录时保留 `state: "unreported"`，全部本地转换失败记为 `terminal_status`。Skills 方面，Host 不修改工作区或 `~/.gemini`，而是在启动/恢复时经 `_meta.antigravity.systemPrompt.append` 注入精简 `<myagents-skills>` 索引，并按规范路径与名称去重 CLI 已原生加载的目录。
- **轮次、交互与子 Agent**：
  - `realtime` 模式与 Inbox 实时投递在同一 ACP 会话并发发送 `session/prompt`，旧 prompt 让出并累加增量用量，新 prompt 观察到进展、被后续 steer 接替或正常结束时确认消费；若处于等待审批/问答或存在未结束子 Agent 后台工作，则返回不可 steer 并降级到 turn-boundary 队列（未消费即停止发出 `user_message_cancelled`）。遇原生临时鉴权警告并以 `end_turn` 结束且无后继时，按有界退避在同一会话续跑并合并用量。
  - 审批与问答保留 CLI 选项 ID 与文案，支持可无损往返的标量表单；无交互入口时结束请求。工具以原生语义展示，ACP 活动输出按替换快照更新，原生 Read 正文按当前原生会话与调用 ID 从 CLI 持久化记录读取。
  - 子 Agent 按 `invoke_subagent` 调用 ID 对齐原生子会话与报告；父 prompt 返回后继续消费同一连接上的后续内容，收到 `usage_update` 且按完成步骤确认报告后发 `background_work_settled`。IM / Task / Goal 轮次若中间 `end_turn` 仍有未完成子 Agent，保持 `ReplySlot` 与 `runInjectedTurn` 打开直至全部收尾；显式停止、超时或进程退出时立即清理。
  - watchdog 由外部 Session 统一管理：工具、子 Agent 活动与可观察的原生后台任务进度可延长活跃窗口（最长 60 分钟无进展）；仅凭无法核实的任务 ID 不延长超时。
  - 历史与精确 Fork / Rewind / Retry / Compact 均受能力声明门控。账号级验证命令：`MYAGENTS_TEST_AGY=1 npm run test:credentialed -- src/server/runtimes/antigravity.credentialed.test.ts`。

## 6. External Session 编排层

`src/server/runtimes/external-session.ts` 是公共入口，内部状态按职责拆分到 `src/server/runtimes/external-session/`：

| 模块 | 职责 |
| --- | --- |
| `lifecycle.ts` | 进程启动、pre-warm、停止与进程代次管理 |
| `operation-queue.ts` | 消息与配置操作的 FIFO 队列及 steer 降级 |
| `turn-lifecycle.ts` | 轮次晋级、运行中状态、终态与收尾门禁 |
| `runtime-config.ts` | 期望配置、生效配置与来源过滤策略 |
| `transcript-persistence.ts` | 用户写入、助手提交、游标与内容转换；联合历史变更经 facade 调 SessionStore |
| `content-blocks.ts` | V1 内容块与共享展示规则（V2 由 SessionStore 实时视图持有） |
| `interactive.ts` | 审批、问答、IM / Inbox / watch 关联，以及按 `requestId` 读取渠道事实与发布本轮发送策略 |
| `extensions.ts` | 托管 Codex 扩展编译与版本管理 |
| `runtime-diagnostics.ts` | 运行期与扩展组件诊断聚合、去重日志与状态快照 |

Route 与 `SessionEngine` adapter 只调用 `external-session.ts` 公共入口，不直接引用上述内部文件。

### 6.1 入队校验与序列化

所有入口均先构造含产品用户消息、配置快照、`queueId` 与调用方元数据的 operation，并遵循统一顺序：

1. 等待进行中的启动或 pre-warm；
2. 在常驻进程内串行化活跃 turn；
3. 等待上一 turn 的执行终态（V1 仍等待产品落盘收尾，V2 不等待后台磁盘 IO）；
4. 对 Task / Goal 等执行精确业务派发认领；
5. 写入传输层前再次校验进程代次与取消令牌。

通过前置门禁之前，不得提前显示伪用户气泡、写入历史或启动 watchdog。传输写入开始后的异常仅代表回执不明：必须尝试精确停止，未确认终止前保留进程、队列绑定与业务持有权，严禁自动重放。

Codex 正常输入的 `turn/start` 与 `turn/steer` 等待匹配响应，由 Session watchdog、Stop 或进程退出终止等待，不设独立的 15 秒 RPC 超时（初始化、控制与查询 RPC 仍保留有限超时；stdin 写入失败立即报错）。watchdog 同时监控运行中 turn 与尚未结束的发送派发（含占用 `externalSendTail` 的尾部发送），忽略普通排队与空闲/预热进程，并防止清理后的残留回调二次触发终态或通知。Codex 自动标题独立获取进程句柄，受自身 30 秒业务时限与 `stopSession` 约束。

V1 与 V2 历史写入边界详见 [`session_transcript_v2.md`](session_transcript_v2.md)。

<a id="62-realtime-与-turn-boundary-queue"></a>
### 6.2 实时插入与轮次边界队列

桌面与 IM 手动输入共享 `AppConfig.chatQueueResponseMode`，决定运行中是尝试同轮插入（`realtime`）还是排队到轮次边界（`turn`）。能否插入由 `AgentRuntime` 静态能力与当前进程实例的动态目标共同判定，不硬编码 Runtime 名称。原生 steer 明确返回「未接收」时按原顺序降级到 turn-boundary 队列；超时或进程退出等不确定错误禁止自动重放。同轮插入不切换模型、权限或推理配置。

可信 Inbox 输入固定走 `realtime`（不读取手动偏好，也不按文本标签猜测来源），运行中可越过等待下一轮的手动消息与配置项，同消费时机的输入保持 FIFO：

- `builtin` 走 SDK 异步队列；DSH 走 `turn/followUp`；Codex 走 `turn/steer`；Antigravity 走同会话并发 `session/prompt`；
- 均以原生消费回执作为上屏和轮次归属依据，RPC ack 不能代替消费确认；同轮多个已消费请求各自保留 Inbox 回复关联并共享终态结果，reply / watch 通知不触发自动回复。

Task 直接执行、定时轮次与 Goal 等显式 `turnBoundaryOnly` 工作固定走轮次边界：`runInjectedTurn` 只领取自身轮次的终态，External adapter 通过 `enqueueExternalIndependentTurn` 接入，同时在空闲或出错状态下保留直接启动与恢复路径。`ManualTurnContract` 在编译期要求独立 `turnOwner` / `onTerminal` 必须搭配 `turnBoundaryOnly: true`。强制发送、取消与 Stop 均按精确 `queueId` 操作，不影响无关后续排队项。Task 结果事件的 Inbox 接入见 [Session Task 结果事件](session_architecture.md#task-结果事件)，IM 并发边界见 [IM 集成 §4.1](im_integration_architecture.md#41-并发与-backpressure)。

<a id="channel-execution-contract"></a>
### 6.3 配置变更与 Channel 执行规范

模型、权限、推理强度与能力变更先经来源感知配置策略过滤，再封装为配置 operation：活跃轮次保持初始快照，配置 operation 在下一轮边界先于后续消息生效；IM 同步不覆盖已有会话快照；需要换代的配置仅在空闲边界替换进程；原生配置 RPC 失败则阻止用旧配置启动排队消息；重复或等价配置直接跳过，避免无意义重启预热进程。

**渠道执行与消息发送**：`builtin` 队列项与 `external-session` 生命周期分别持有本轮冻结的渠道配置快照。固定渠道提示与逐轮 `CHANNEL_CONTEXT` 共用共享模板：同轮实时输入复用当前模式，排队或 steer 降级后的下一轮重新捕获；成功终态携带冻结模式供 Heartbeat / Goal 与普通镜像使用，不回读最新渠道配置覆盖旧结果。全部内置与外部 Runtime（`builtin`、Integrated DSH、托管 Codex、系统 Codex、Claude Code 与 Antigravity CLI）均通过 `myagents im send-message` 发送渠道文本与媒体，不注册独立 MCP / Host 工具，不改动会话 Runtime 或 MCP 配置，也不要求 `/new`。统一处理与上下文规则见 [`cli_architecture.md`](cli_architecture.md) 与 [`im_integration_architecture.md`](im_integration_architecture.md)。

<a id="64-pre-warm"></a>
### 6.4 pre-warm

Session 生命周期模块串行化预热与真实发送，持有当前目标的进程与握手 Promise。首轮凭最新 Product Session 配置直接接管同一进程；若目标、进程级权限或环境发生变化，则回收旧进程。各 Runtime 预热终点如下：

| Runtime | 预热终点 | 首轮或恢复 |
| --- | --- | --- |
| Codex | `app-server` 与 thread 已就绪 | 首个真实轮次提交产品元数据与输入 |
| Antigravity | 新建目标停在 ACP `initialize` | 首轮按当前模型、权限与 MCP 调 `session/new`；已有原生 ID 走 `session/resume` |
| Integrated DSH | 已有规范 UUID 的空闲目标可停在 `runtime/status`（含恢复与预建） | 首轮编译 Provider / Profile、下发扩展并 `create` / `resume`；存在未对账操作由恢复入口接管；`pending-*` 在首轮启动 |
| Claude Code | 每轮独立进程 | 启动当轮 CLI 与 hook |

未绑定预热进程不产生原生历史、产品消息、running 状态或 per-turn watchdog；`isBusy()` 仅反映轮次活跃度。预热失败后真实发送仍可正常启动。

## 7. 托管 Codex 扩展与工作区能力

### 7.1 托管 Codex 扩展安装与下发

托管 Codex 由 MyAgents 控制 `app-server` 启动配置，因此可将产品能力编译注入；系统 Codex 维持用户自有配置。Rust 安装器在 `~/.myagents/runtimes/codex/` 发布通过校验的版本，以 `installed.json` 指向当前生效包，并在发布成功与启动时于同一安装锁下清理旧版本（保留当前版本、版本号最高的两个历史包、进程仍引用的包以及切换前版本，避免竞态）；登录与会话数据存于独立 `CODEX_HOME`。

`external-session/extensions.ts` 从当前配置编译不可变快照，以期望/生效版本号管理进程换代（无进程等待下次启动，活跃中延后至空闲，空闲时安全重建），旧实例结果不可回写新版本：

| 产品能力 | 注入方式 |
| --- | --- |
| Skills | 已启用胜出者的精确临时目录、extra roots 与原生回读校验 |
| Commands | 接收时展开为 Runtime prompt，历史保留用户原始命令 |
| Agents | 原生 agent 配置（仅映射可忠实表达的字段） |
| 外部 MCP | 从服务端配置编译启动参数 |
| 进程内 MCP / IM 桥接 | 绑定进程实例的动态工具分发器 |
| Plugins | 仅编译 manifest 声明且当前 Runtime 可表达的组件 |

前端对 MCP 仅提交 ID 意图，Sidecar 重新读取实际定义；密钥只进入进程环境或应用指纹，不写入 `argv`、版本号、诊断或日志。单个组件损坏或不受支持仅排除该组件并上报结构化诊断，不影响基础 Runtime；但携带 `ProductSystemSkillRequirement` 的轮次会严格核对应用内置候选、内容摘要、清单版本与原生回读，不满足时拒绝该轮次。

动态工具目录绑定原生 thread 与进程代次：无效、重复或过期调用仅失败该调用。托管 Codex 的宿主工具调用与审批同样受原生 `dynamicToolCall` item terminal 约束：当原生协议支持取消单个 cell 而保留主轮次时，adapter 按当前进程内的 `threadId + turnId + callId` 精确匹配，调用 `abortPendingHostCall` 取消信号、释放审批并丢弃迟到结果；子线程、旧轮次或其他 item 不可误释放，原生失败结果以 `status` / `success` / `contentItems` 表达。

工作区 Skill 解析默认依次合并 `.claude/skills` 与 `.agents/skills`（同名有效目录以前者优先，无效项不遮蔽后项）。托管 Codex 按精确路径禁用未入围的 `.agents/skills` 候选，选中项交由原生解析器加载；全局兼容同步继续只维护 `.claude/skills`。

### 7.2 通用 Skill、Command 与斜杠菜单

`AgentConfig.capabilitySelection` 是项目级能力选择的唯一持久化配置。`project-capabilities.ts` 扫描项目与用户候选，按规范名取「项目优先于全局」的胜出者并应用禁用规则，单项损坏不影响整个工作区。

Command 的选择 ID、展示名与调用名彼此独立：调用名由相对路径稳定派生，修改 frontmatter 或标题不改变调用方式。`.claude` 符号链接仅作系统 CLI 兼容目录，不是配置数据源；外部进程记录启动时的能力版本，后续接收发现版本变更时在空闲边界重建。

斜杠菜单严格按当前 Runtime 真实能力展示：`/goal` 为通用产品动作；Claude SDK 原生命令仅在 `builtin` 展示；托管 Codex 仅展示已适配的原生命令；不支持的命令直接隐藏，不伪造提示词。`runtime_tool_catalog` 仅反映当前进程实际加载的工具，不反写工作区配置。

## 8. 诊断、环境与模型发现

外部 Runtime 的进程环境可能与用户终端不同，启动与 CLI 诊断共用 `resolveAgentEnvPolicy(workspacePath)`：

| `proxyPolicy` | 语义 |
| --- | --- |
| `myagents` | 按 MyAgents 网络代理中为该系统 CLI 配置的规则生成代理变量 |
| `terminal` | 使用 Shell warmup 捕获的终端代理变量 |

未知或旧值回落到安全默认；诊断快照只暴露代理是否存在、PATH 前缀、cwd、shell 与结构化 RPC 状态，绝不输出密钥或完整环境。外部 CLI 查找遵循用户 Shell PATH 顺序，详见 [Bundled Node 的 Runtime locator 与 PATH](bundled_node.md#runtime-locator-与-path)。

Codex 在会话启动后异步采集认证、特性、MCP 与应用状态并通过 `runtime_diagnostics` 发布；单项 RPC 失败不阻断首轮，仅生产者标记的顶层阻断项显示聊天横幅。工具目录暂时查询失败时保留上一份健康快照，明确失败或取消才撤回对应服务，广播前均校验进程代次。

Codex 进程退出必须清空当前可调用工具目录，但不改写会话期望的 MCP 列表：主动停止/回收在退出前记录意图并展示为 `stopped`，非预期退出或协议故障标记为 `failed / MCP_RUNTIME_EXITED`（不以退出码 0 判正常；外层 watchdog 与发送失败也必须传递故障意图）。`stopped` 可随下轮自动启动或显式启动，`failed` 可经 `POST /api/mcp/retry`（仅 Session 角色开放）复用 mutation lease 与空闲 pre-warm 重试，且不重发已取消消息；启动失败时发布当前期望集合的无工具 failed 快照，不回退旧 ready 目录。

Codex 模型与推理档位均来自原生分页 `model/list`：已有会话查询自身活跃 `app-server`，无活跃会话时才临时启动已安装 CLI 查询并按「来源 + 可执行文件修订 + 原生 home + PATH」缓存 5 分钟。Rust 安装探测以规范路径、mtime 与大小生成不透明 revision（系统 Codex 额外纳入原生 `auth.json` 元数据），revision 变化即清缓存，同安装刷新失败保留上次结果。

当 Codex 查询期间同一会话有新进程接管，Sidecar 等待启动完成，丢弃旧目录并返回 HTTP 409 和 `catalog_invalidated`。Chat 仅在原请求仍有效时重查一次。切换会话、Runtime 或来源导致的 `session_changed` 不触发重查。模型列表按会话、Runtime、来源和安装修订隔离。

DSH、Codex 与 Antigravity 共用 `runtimeSupportsPrewarm()`。DSH 压缩走 `session/compact`；无独立块生命周期的 reasoning 增量由 Host 补齐起止边界，保持与正文/工具的正确顺序。

## 9. Context 用量

Context 指示器展示最近一次主模型 API 调用的输入侧占用，而非整轮累计 token（避免工具循环重复累加导致严重高估）：

| Runtime / 协议系列 | 占用 token 归一化方式 |
| --- | --- |
| Anthropic（`builtin` / Claude Code） | `ordinary input + cache read + cache creation` |
| OpenAI（Codex） | Runtime 已包含 cached 的 input 总量，不再重复相加 |
| Integrated DSH | 原生 `usage` / `context` / terminal summary 直接给出归一化后的 `contextOccupiedTokens` 与 `runtimeContextWindow` |
| Antigravity CLI | ACP `usage_update` 上报的 `used`（占用）与 `size`（窗口） |

上下文窗口分母优先级：Runtime 自报窗口 → 模型注册表 → 产品默认值（`200,000`）。OpenAI Bridge 须先将总 input 拆分为互斥的普通/缓存读/缓存写字段，防止下游重复计算。

外部 adapter 仅在 `UnifiedEvent` 显式携带 `contextOccupiedTokens` 时才广播上下文用量，缺失时宁可不展示，不拿累计值猜测。轮次结束时的快照同步写入 Session 元数据供重开恢复，并校验来源与当前 Runtime 一致。

原生压缩（compact）按能力开放：`builtin` 走 SDK 命令，托管 Codex 走 `SessionEngine` 原生 compact 操作并隔离控制轮事件，DSH 走 `session/compact`，不支持的 Runtime 隐藏入口。Antigravity 的手输 `/compact` 经普通 ACP `session/prompt` 交给 CLI 解析，遵循[原生命令输入规则](system_reminder_protocol.md#捕获时机与原生命令)，不声明独立压缩 API 能力。

Antigravity 单独执行 `/compact` 时，适配器在 ACP 写入后报告压缩中。用户仍可停止，后续输入等待轮次边界，鉴权失败时不发送普通对话续跑指令。agy 1.6.1 完成压缩时可只返回用量与 `end_turn`。适配器按原生会话和发送前的步骤序号，只读核对本轮新增的 `USER_INPUT` 与已完成的 `CHECKPOINT`，允许恢复时夹入 `SYSTEM_MESSAGE`。检查点可确认时显示压缩成功，记录缺失或归属不明时提示无法确认。取消或失败沿用原轮次终态。带后续指令的 `/compact <message>` 仍按对话轮次处理。

## 10. 安全与日志边界

- 二进制、RPC schema 与 CLI 参数必须以当前安装版本的类型或生成物为准，不凭记忆维护；
- prompt、工具增量、原始 NDJSON / JSON-RPC、Provider 错误正文与密钥禁止写入常规日志，仅记录长度、哈希、枚举与不可逆摘要；
- 外部 watchdog 只监控活跃轮次与未完成发送。普通静默预算为 10 分钟，存在可验证的异步工作时延长至 60 分钟，工作结束后恢复默认值。超时清理进程时，宿主保留 `watchdog_timeout` 原因，确认退出后仅将尚未完成的轮次结算为失败，保留部分输出。进程清理产生的取消或退出事件不得将其改记为用户停止。诊断记录最后活动类型、有效静默时长、超时预算和异步工作状态。
- 路径、附件、MCP 模板与子进程环境统一使用共享安全 helper；
- restore、pre-warm、send 三个入口均校验 Runtime 一致性，防止跨 Runtime 混入原生历史；
- 外部终态只认 adapter 的真实成功结果，Task / Goal / Heartbeat 严禁复用旧助手文本。

## 11. 关键实现

| 路径 | 职责 |
| --- | --- |
| `src/server/session-engine/` | Runtime 选择器、adapters 与统一产品入口 |
| `src/server/session-core/` | 跨 Runtime 纯策略模块 |
| `src/server/runtimes/types.ts` | `AgentRuntime`、`UnifiedEvent` 与能力定义 |
| `src/server/runtimes/factory.ts` | Runtime 探测与实例工厂 |
| `src/server/runtimes/claude-code.ts` | Claude Code NDJSON adapter |
| `src/server/runtimes/codex.ts` | Codex `app-server` adapter |
| `src/server/runtimes/antigravity.ts` | Antigravity ACP adapter、模型折叠与子 Agent 对齐 |
| `src/server/integrated-runtimes/dsh/` | Integrated DSH 进程宿主、协议接入、扩展编译与原生历史 |
| `src/server/runtimes/external-session.ts` | 外部与集成 Runtime 公共外观层 |
| `src/server/runtimes/external-session/` | 生命周期、队列、轮次、配置、内容、交互、扩展与诊断模块 |
| `src/server/project-capabilities.ts` | 工作区 / 全局 Skill 与 Command 合并快照 |
| `src/shared/managed-codex-runtime.json` | 托管 Codex 目标版本锁 |
| `src/shared/contextUsage.ts` | Context 用量归一化纯函数 |
| `src/renderer/components/RuntimeDiagnosticsBanner.tsx` | Runtime 诊断横幅展示 |

工具附件传输、落盘与展示规范见 [`tool_attachment_pipeline.md`](tool_attachment_pipeline.md)。
