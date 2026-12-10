# Multi-Agent Runtime 架构

> 本文定义 builtin、DSH、Claude Code、Codex 与 Antigravity 如何接入同一 Product Session。Runtime 的安装版本、完整 RPC schema 和字段枚举以锁文件、生成类型与实现为准，不在本文维护副本。

## 1. 总体边界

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

`SessionEngine` 是 route 面向当前 Session Runtime 的唯一 facade。Route 只做请求校验和响应映射，不自行判断 builtin/integrated/external，也不直接 import Runtime owner。

Runtime 抽象统一的是产品行为，不是 mutable state：

- Product Session identity、metadata 与 transcript 仍由 Session 层拥有；
- builtin 独立拥有 SDK Query 状态；Integrated DSH 与 external Runtime 复用 external-session 的 queue/config/transcript owners，各 adapter 拥有自己的原生执行状态；
- `src/server/session-core/` 只共享无副作用 policy；
- 不为某个 Runtime 不支持的能力建立伪对称 stub；adapter 返回明确 capability/unsupported 结果。

Session identity、恢复与配置 snapshot 见 [`session_architecture.md`](session_architecture.md)。

## 2. SessionEngine 契约

`src/server/session-engine/` 统一承担以下产品语义：

- desktop、IM、Inbox 与 scheduled turn 的 admission；
- stop by exact domain owner and queue id；
- live state、stream replay、latest result、completion terminal 与 config snapshot 读取；
- Rewind、Fork、Retry 与 Runtime 侧的 Product Session binding；
- model、permission、reasoning、MCP、Agent、Plugin 与 interaction scenario 配置入口；
- 按 adapter 能力提供 pre-warm、diagnostics 与 native compact。

`product-session-binding.ts` 是 Product Session prepare/commit/rollback 的事务入口。adapter 完成自己的 Runtime 准备后才能提交 Product binding，原生 Session/thread ID 保持独立。桌面「新对话」由 App 和 Rust 发布新 Session 并交接原 Tab，见 [Session 操作与换新](session_architecture.md#44-rewindforkretry-与-reload-anchor)。

`runInjectedTurn()` 等同步入口必须等待真实 terminal settlement，并使用 adapter 的成功分类。`isBusy() === false` 或进程退出都不等于 turn 成功。

所有跨 Runtime read API 返回 immutable snapshot。REST restore、BackgroundCompletion、通知与 Task/Goal 不再猜 Runtime 类型，也不读取 owner internal。

## 3. 中性合同

### 3.1 `AgentRuntime`

外部 Runtime 实现 `src/server/runtimes/types.ts` 中的 `AgentRuntime`：检测与模型发现、启动/恢复、发送、权限响应、停止，以及可选的 steer/config/native operation。接口只描述 transport 能力，Session lifecycle 由 external-session owner 编排。

### 3.2 `UnifiedEvent`

各协议先归一化为 `UnifiedEvent`，再由 external session 转为产品事件和 transcript：

| 类别 | 产品语义 |
|---|---|
| text / thinking | 流式内容块 |
| tool use / result | 工具生命周期与附件 |
| permission / question | 结构化交互请求 |
| session / turn terminal | 进程、turn 与成功状态 |
| usage | turn token 与 context snapshot |
| runtime tool catalog | 当前 generation 实际加载的工具目录 |
| diagnostics | auth、env、MCP、extension 等运行状态 |
| agent plan | Runtime 原生计划的 transient UI 投影 |

协议 delta 不写原始正文日志；成功 terminal 后只输出有界、脱敏的 assistant summary。新增 Runtime 事件应先进入这个中性合同，不在 Renderer 建协议专属分支。

### 3.3 类型归属

跨 Runtime 或跨进程的类型放在最窄的中性模块：

- `src/shared/types/runtime.ts`：`RuntimeType` 与共享展示类型；
- `src/server/provider-types.ts`：Server provider identity/env 类型；
- `src/shared/types/tool-input.ts`：Renderer/Sidecar 共用的工具输入；
- `src/server/session-core/`：queue、terminal、activity、MCP 与 config pure policy。

中性类型不拥有进程、SessionStore、SSE 或文件系统副作用。

## 4. Runtime identity 与来源

外部 Runtime 除 `RuntimeType` 外还带 `runtimeSource`：

| Source | Authority |
|---|---|
| `system-cli` | 用户安装、登录并配置的本机 CLI |
| `managed-provider` | MyAgents 管理二进制、安装、登录与可投影扩展 |

同为 Codex，两个 source 也不能复用进程或混用配置。Rust 在一次 Sidecar ensure attempt 开始时解析完整 `RuntimeIdentity(runtime + source)`；复用校验与 spawn 使用同一快照，不能在中间重新读取 Agent 配置。

显式 system CLI 选择优先于 provider compatibility projection。Managed provider 的 readiness 由自己的 provider gate、安装清单与认证状态裁决，独立于 system CLI 的检测和安装。

MyAgents (Codex) 的 Agent 偏好是 `{ family: 'managed-provider', id: 'managed-codex' }`，兼容字段为 `runtime: 'codex'` 和 `runtimeConfig.source: 'managed-provider'`。模型、权限和推理强度属于 runtimeConfig。切换运行环境保留普通 Provider 偏好，SDK 和 DSH 的模型列表仅提供各自可用的普通 Provider。CLI 的 `--providerId codex-sub` 继续作为托管来源的别名，`--runtime codex` 选择系统 CLI。

启动时 v2 迁移在配置锁内按有效旧身份转换 Agent，保留只读的历史渠道设置，清理全局 codex-sub 默认值，再在 Project 锁内清除唯一归属于托管 Agent 的旧 codex-sub 模型组合。两个步骤成功后标记版本，重试从已经转换的配置继续。TS 与 Rust 在迁移前使用相同的旧身份规则。

桌面全局型号目录使用 Rust 当前探测出的系统 CLI 路径和匹配的 PATH，型号缓存随该启动目标的版本变化。已有会话的目录继续由会话运行时提供。

owned desktop/Task/IM Session 持久化完整执行 identity 与配置 snapshot；Agent Channel 的 model/provider/permission/MCP 选择同样服从 Session。默认 reload 不改旧会话，也不触发 drift rotation；显式模型选择经 SessionEngine operation 应用，忙时下一轮生效。Analytics 和真实执行身份检查须携带完整 source，不能把 managed 与 system usage 合并。

Claude SDK 与 DSH 的权限展示名称可以相同，传参词汇仍各自独立。Agent 配置 writer 切换内置运行环境时，在同一次原子写入中清理 `runtimeConfig` 和不属于目标运行环境的顶层 `permissionMode`；未显式选择目标权限时使用目标默认值。已有旧配置由 Renderer 与服务端按当前运行环境读取，跳过外来权限值；菜单显示与发送使用同一个解析结果，不按文案转换 key。

Managed Runtime 的目标下载版本以 `src/shared/managed-codex-runtime.json` 为唯一锁定源；当前进程使用安装器已经原子发布并校验的 installed identity。更新下载期间不得因为目标锁变化而阻断现有健康版本或已有 Session。

### Launcher 系统 CLI 更新

Launcher 先用 `cmd_detect_runtimes` 发现安装，运行环境菜单打开后再用 `cmd_system_cli_versions` 异步读取外部 CLI 版本。版本读取失败不改变安装状态。Rust 的 `system_cli_update` 持有用户主动触发的原生更新进程，使用与发现一致的绝对入口和 PATH。更新请求校验实际安装身份，原生 Claude 验证入口经过安装器管理的启动器，npm Codex 验证 shim 与 `npm root -g` 属于同一安装，原生 Antigravity 由其 updater 替换实际入口。其他无法定位写入目标的安装由对应 CLI 的终端入口管理。

结果以更新后的同一启动入口为准。Claude Code 和 Antigravity 明确返回已最新且版本一致时可显示该状态。Codex 更新的成功退出可能包含同版本的 npm 安装，使用版本对比判断结果。菜单关闭不取消更新。App 退出通过已有进程准入与终止流程处理，不改动既有聊天的 Runtime binding。

### Integrated DSH identity

打包时的 DSH 来源由 [构建资源准备](build_resource_preparation.md#integrated-dsh-构建来源) 选定。Release lock 是正式包的 authority；显式本地 Dev 构建从已验证 handoff 派生一次性 effective lock。两种来源都在打包前冻结相同的 TypeScript/Rust 运行身份，不进入 Agent 设置或 Session 可变配置。

DSH 是受控分发的 Integrated Runtime。`shared/integrated-runtimes/resolver.ts` 结合 distribution policy、Agent `runtimePreference`、Provider constraint 与 readiness，解析 `EffectiveRuntimeBinding`。产品发行版始终开放 Runtime 选择；Agent 未明确选择时，新 ordinary-provider Session 使用 allowlisted `config.defaultIntegratedRuntime` 或构建默认，明确选择则优先。通用设置中的“Agent 功能设置”配置此默认值，仅影响新 Session，不将显示的默认值自动写回 Agent。 Rust 按工作区的 `Project.agentId` 解析新 Session 身份时也必须保留明确的 builtin 结果；`None` 只表示无法确定 Agent 身份，不能用来表示 SDK，否则调用方会再次套用全局默认。已有 Session 优先读取 frozen `runtimeBinding`，未知组合只允许历史读取，不能静默回退 builtin。

`SessionEngine` selector 将 DSH 交给 integrated adapter，其实现复用 external-session 的队列、交互、transcript 和配置 owner；调用方判断 SDK 专属路径时使用 `engine.kind === 'builtin'`，不能把所有非 external engine 当作 SDK。

## 5. 各 Runtime 协议

### 5.1 builtin Claude Agent SDK

builtin 直接调用 SDK，并通过常驻 `messageGenerator()` 复用一个 Query。`agent-session.ts` 是 public facade；真实 lifecycle、queue、turn、config 与 transcript owners 位于 `src/server/builtin-session/`。

SDK `system_init`、terminal、MCP status 与 background task 都必须绑定 exact Query authority。旧 Query 或旧 generation 的迟到事件不能更新当前 Session。MCP startup observation 是 soft gate；MCP map mutation/replacement 是 turn-boundary correctness fence。详细规则见 [`session_architecture.md`](session_architecture.md)。

### 5.2 Claude Code

Claude Code 使用 `-p` 模式与 NDJSON stdio。每个 turn 启动一个进程，后续 turn 通过 native session id resume：

```text
stdin user message
-> stream_event / control_request / system
-> result
-> process exit
```

每个 `claude -p` 子进程独立解析 NDJSON，包括并行标题生成。只有当前主进程能提交 Session 的续接 ID。`result.is_error` 为真时按失败结算，即使 subtype 为 success。权限模式使用 CLI 当前支持的 native vocabulary；产品权限只在 Runtime boundary 做可证明的映射。

系统 Claude Code CLI 的权限菜单与快捷键轮换只提供 Accept Edits、Bypass Permissions、Don't Ask。Manual、Auto、Plan 仍属于支持的运行参数，已有会话保留原权限并显示实际模式；隐藏菜单项不修改持久化权限。

每次启动主进程时，通过 `--settings` 将 Session 当前可用的关联目录写入原生 `permissions.additionalDirectories` 和 `permissions.workingDirectoriesAsGiven`。有 SessionStart hook 时复用其设置文件，否则以内联设置传入。主目录继续作为进程 cwd。

真实 Claude Code 2.1.310 在 init 前中止时没有 stdout Session ID。在未登录环境中，新建与并行标题进程可输出各自的 init，恢复和压缩请求可能直接返回执行错误，工具审批未能进入。故保留 SessionStart hook。每次主进程启动生成独立设置文件，Sidecar 按启动标识校验回调，退出或启动失败时注销并清理文件。共享的只读 forwarder 通过 Sidecar `process.execPath` 启动，不从外部 CLI 的 PATH 寻找 Node。生成的 command 使用 Bash 安全参数引用并声明 `shell: bash`（Windows 使用产品已有 Git Bash）；保留 2.1.119/2.1.138 的旧 command-hook 支持，不依赖 2.1.139 新增的 `args`。外部 Runtime 与 AI Shell 的环境策略保持独立。

IM/Agent Channel 通过 `native-card` 或 `text` 承接同步 `AskUserQuestion` 时，启动策略必须保留 stdio permission channel。full-agency 对普通工具可以 fast-path，但不能用 bypass mode 吞掉结构化提问。

### 5.3 Codex

Codex 使用 JSON-RPC 2.0 app-server。同一活跃进程跨轮复用，进程释放后用原生 thread ID 恢复，详见 [后台 Chat Tab 休眠](./session_architecture.md#后台-chat-tab-休眠)。adapter 拥有 initialize、thread start/resume/read/fork、turn start/steer/interrupt、权限请求与订阅关联。

原生 `webSearch.results`（standalone 搜索的 opaque JSON）必须保留在既有 `WebSearch` tool-result 的 `{results, answer}` 中；`answer` 保留 query/action 摘要，不能用查询顺序或 `openPage.url` 猜测 `ref_id` 的来源。无 results 的 hosted/旧协议保留原摘要。assistant 的 delta / nativeText 与产品 transcript 保留原文；引用的可读投影属于展示层，不改写 native history 或流式 offset。

完成 initialize 后，模型目录、Skills 配置与扫描、原生 config/read 并行；Skills 扫描仍等待根目录配置完成，原生配置读取失败仍阻止 Session 启动。Managed Codex 的推理档位以实际 app-server `model/list` 返回的 `supportedReasoningEfforts` / `defaultReasoningEffort` 为权威，完整读取分页并透传到 RuntimeModelInfo 与 Provider 模型目录。聊天使用 Tab API 读取本 Session 已有进程的能力，不能借用 Global Sidecar 对新安装版本的目录。启动器与 Agent 配置使用安装版本的目录；刷新失败不改写用户选择。

Managed Provider 的可执行前提是启用、安装可用与鉴权有效，不包括模型目录非空。目录属于 ConfigProvider 的临时发现状态：同一安装 / 账号刷新失败保留已发现模型，身份变化丢弃旧目录，输入框模型菜单展示加载 / 错误并提供显式刷新。保存的 Agent、Workspace、Provider 默认模型与 Session 执行模型不因目录失败而清空或替换；未选具体模型时仍可出生，Session 冻结 managed binding、来源和 codex-sub，由 app-server 使用原生默认模型。仅用户选择具体模型时，Session 才保存模型及对应的 providerExecutionIdentity。

Agent 设置将托管 Codex 的具体模型、权限和推理强度写入该 Agent 的 `runtimeConfig`，工具选择沿用 Agent 的 MCP 配置，新桌面会话在出生时采纳这套设置。「默认模型」会清除具体模型选择，原生目录标记默认项时显示其名称。桌面出生请求省略 `model` 时继承 Agent，传 `null` 时由 CLI 选默认模型，传具体 ID 时冻结该模型及对应的执行身份。换模型时保留仍受支持的推理档位，目录缺失时保留现有选择。

推理强度存储保留原始字符串及 `default` sentinel，Codex transport 不使用固定枚举过滤未来档位。Managed Codex 在当前进程内解析每轮有效 effort，显式支持值原样传递，默认或已知不支持值使用模型默认。系统 Codex 同样使用原生模型目录，用户的显式档位通过 `turn/start` 应用。清除已下发的覆盖时，系统 CLI 优先采用原生配置为当前模型提供的可用默认档位，否则采用模型目录的默认值。尚未覆盖的原生默认值可以省略。清除覆盖时必须显式发送默认档位，因为省略字段会保留旧值。无法获知确切默认值时返回可操作的错误。用户主动切换模型时，UI 一并保存兼容档位或恢复默认。能力加载本身不写回 Agent/Session。

系统 Codex 使用同一可执行文件、工作目录和环境运行 `codex mcp list --json` 裁决原生有效服务名。追加项在独立 app-server 启动参数中投影，原生名称冲突或目录无法确认时，当前代次在对应工具行发布跳过原因。

内置 MyAgents (Codex) 与系统 Codex CLI 共用相同的权限预设。下表按 app-server 收到的原生参数列出。

| 两种来源的菜单 | 持久化模式 | approvalPolicy | sandbox | approvalsReviewer |
|---|---|---|---|---|
| 请求批准 | auto-edit | on-request | workspace-write | user |
| 帮我批准 | full-auto | on-request | workspace-write | auto_review |
| 完全访问权限 | no-restrictions | never | danger-full-access | user（无原生审批请求） |
| 历史只读会话 | suggest | untrusted | read-only | user |

新交互会话没有指定权限时使用 full-auto。历史 suggest 或旧产品 plan 继续以只读模式恢复，三个可选项均不会在打开菜单时改写历史值。升级前托管来源显式保存的 auto-edit 会切换为人工审核，用户可选择「帮我批准」使用原生自动审核。thread/start、thread/resume 与每轮 turn/start 显式传 reviewer；thread/start 和 thread/resume 的原生配置回报用于确认有效值。原生响应未启用请求的 auto_review 时会报告不支持。turn/start ACK 仅确认 turn 接纳。

现有 Process 保存该 generation 的 workspace sandbox：从原生 config/read 读取 network/额外 writable roots/tmp exclusions，再以 thread/start/resume 返回的 workspaceWrite 有效策略校准；从 Full Access 切回时仍使用该配置。只读规划保持旧网络限制。不得用 thread/resume 配置尚无 rollout 的预热 thread，也不得逐轮硬编码 networkAccess=false 覆盖原生配置。未获批 command/exec 代理探针受网络限制只表示需要审批，不能据此显示整个 Codex 不可用。MyAgents Host Tool 自有审批仍属于客户端 dispatcher，不因原生 auto_review 绕过。

会话存在可用的关联目录时，托管和系统 Codex 都在连接初始化时声明 `experimentalApi`，以便 `thread/start`、`thread/resume` 和 `turn/start` 使用 `runtimeWorkspaceRoots`。目录范围仍以当前会话的快照和原生回执为准。`experimentalRawEvents` 独立控制，仅用于托管 Codex 的新线程。

一个 Session Sidecar 最终只绑定一个 root thread。RPC response 和 notification 可乱序到达，turn owner 必须按 thread、turn 与 caller message identity 关联，不能仅凭“收到 completed”提交错误 turn。

`agentMessage.phase` 的 `commentary`、`partial_answer` 和 `final_answer` 只描述文本阶段；即使完成一段回答，后面仍可能有工具或其它文本。文本块在 `item/completed` 关闭，主轮次只由对应 `turn/completed` 与既有子 Agent 结算 gate 结束。原始 `additional_tools` item 是工具目录，不是工具调用，不进入产品工具 trace 或改变子 Agent 关联。

Codex Rewind/Fork/Retry 由 external owner 在 mutation lease 内编排，依赖现有 native binding 与 Runtime branching 能力：

- root `turn/start` 关联 Product user message id；成功 terminal 后持久化 native turn anchor；
- Rewind 有目标 turn anchor 时请求 `before-turn`，保留紧邻目标的原生终态轮次（completed、interrupted 或 failed），包括其中已有的文本和工具记录；目标失败而没有 anchor 时，空保留前缀使用 fresh thread，非空前缀必须以紧邻目标的 assistant anchor 请求 `through-turn`。没有精确边界就返回失败，不能因 turn 失败而假设它没有 native 输出或工具副作用；
- Rewind 保留 Product Session id，提交产品截断和 replacement native binding；Fork 用 `through-turn` 建立新 Product Session；
- 创建非空 native branch 后，Runtime adapter 必须确认 source app-server 退出才交出 replacement identity；`thread/unsubscribe` 只解除订阅，不能证明 native writer 已释放。Fork 的源 Session 保留原 native identity，下一轮仍可 resume；
- fresh-thread 不需要先创建空 native 分支。若产品 Rewind 已提交，随后 source 停止或 Runtime restore 失败，返回已提交并需恢复的结果，不能伪报未执行；source 停止无法确认时由现有 Sidecar restart 路径接管。

Retry 在同一 lease 内完成上述回溯与普通 desktop admission，不再只截断产品记录。停止 source 时保留期间新入队的请求；自身 replay 通过现有队列排序进入队首后才释放 lease。公共操作与响应契约见 [Session §4.4](session_architecture.md#44-rewindforkretry-与-reload-anchor)。

不得用 experimental rollback、Renderer mirror 或猜测的 previous-turn id 替代 native history。产品 transcript 仍由 SessionStore 拥有，不从 Codex rollout 反向重建。

Codex Server → Client request 使用显式 allowlist。升级 app-server 时以当前 binary 生成的 schema 核对请求和 notification；未知 request fail closed。approval 与 structured question 可并发，后端按 request id 持有多个 pending，Renderer 以 FIFO queue 投影，不能使用单槽位覆盖。

`requiredHumanApproval` 是独立的实验能力，不能因为 raw events 启用了 `experimentalApi` 就一起声明。当前 Host 未接入 `humanCommand` 的强制真人、单次决策交互，因此不声明此能力；原生 `prompt-user` 规则在没有支持该能力的连接时拒绝执行，不降级为自动或会话级批准。升级时同步更新从实际 binary schema 提取的 `managed-codex-protocol.json` 测试快照；原生文件清单以实际 npm 平台包为准，不能从上游其他发行包的更新说明推断。

非阻塞问题来自 root `agentMessage` 的 `delivery: "async"` / `questions`，不是 permission RPC。Adapter 在 item 完成时校验结构，使用 thread/item identity，随 `text_stop` 写入既有 text block 的 `asyncQuestions`；文字仍用于纯文本消费者，旧历史不按 Markdown 猜测结构。已关闭文本块不能继续接后续 delta，聊天与 Companion 共用该边界。

回答走普通 `sendDesktopMessage`，仅附加 `asyncQuestionReply` 关联。定义属于 Session transcript，待发状态属于现有 operation queue，已回答以真正受理的 user message 为准；HTTP queued 或 Codex steer RPC ack 都不代表已回答。普通 turn/start 回答在原生 send 成功后才进入 transcript，提前到达的 terminal 复用每个消息操作（直接发送及排队共有）的 dispatchAcceptance 保持 user → assistant 写入顺序；realtime 回答必须收到 native user echo，回合结束时只有 RPC ack 的回答释放为可重试。取消恢复输入同时恢复问题关联。Ingress 和排队后的 dispatch gate 校验同一 Session 的来源与重复回答；取消/失败释放队列项，历史与 reconnect snapshot 保留定义、关联和队列投影。子 Agent 事件保持嵌套 trace，不升级为主会话问题卡片。

工具与子 Agent item 在 adapter 内映射为标准 tool/content blocks：command、file change、MCP、dynamic tool、web search、image view/generation 与 collab-agent 都走同一 transcript/attachment pipeline。raw protocol payload 不越过 adapter，也不写日志。

### 5.4 Integrated DSH

`integrated-runtimes/dsh/runtime.ts` 通过 `RuntimeProcessHost` 和生成 client 连接一个 DSH generation。 DSH transport/process failure 必须发送 `session_complete` 给共享 lifecycle owner，释放该 generation 的 running/process 状态；只发送 error status 会阻止下一条 query 的原生恢复。Runtime 独占原生 Session/Turn、DSH 工具流水线、permission revision 与子 Agent 生命周期；Host 的 `SessionStore` 独占 Product transcript、冻结 identity 和 mutation/input journal。原生 receipt 决定输入是否被消费；legacy Session 仍等待 Product durable commit，V2 则更新 canonical projection 并保留执行恢复 journal，正文由后台 writer 提交。RPC 成功本身不能推断 DSH 输入已进入对话。

结构化 `systemContext` 分别传入 global/root contributions，主项目指令由 Runtime 的 DSH 指令插件加载。Skills/MCP 等扩展由同一次 Product capability inventory 编译为声明式快照；子 Agent 由 DSH 原生工具创建。runtime-neutral `product-extensions` dispatcher 供 DSH reverse ports 与 Managed Codex 共用。DSH extension replacement 在原生事务边界更新，当前状态通过既有 SSE 和组件诊断投影。

Fork/rewind/delete/retry/compact 走 SessionEngine 的 adapter operation；丢失回包由既有 Product journal 与原生 receipts 对账。Root/child 权限与 AskUser 复用产品交互。Agent 树来自 DSH 原生目录，个人任务按 Agent Session 读取，共享任务单独读取；客户端的中断按钮只中断当前轮次，给可延续子 Agent 发消息即可再次工作。官方 Shell/Jobs 组件拥有平台命令执行，Host 仅声明执行环境和处理权限。

DSH 权限选择先存为 Session 的期望模式；当前 turn 使用 admission 时冻结的模式，不因设置变化中断。下一条 query 启动前，adapter 在原生 `config/apply` 边界同时落实 Product 权限、DSH sandbox 与 approval policy，确认有效后才发送 `turn/start`；应用失败则阻止这条 query，不能沿用旧权限执行。

详细协议、制品边界与恢复规则见 [DSH 集成指南](./myagents_dsh_integrated_runtime.md)。

### 5.5 Antigravity CLI

新建与恢复会话共用同一份目录快照。仅当 ACP 初始化声明 `sessionCapabilities.additionalDirectories` 时，adapter 才向 `session/new` 和 `session/resume` 传入可用的关联目录。旧 CLI 继续使用主目录作为原生 cwd，由场景提示词提供已配置目录的信息。

选择器中的 Antigravity CLI 使用 `system-cli`。用户在终端安装、运行 `agy` 并登录一次。桌面发现仅解析系统 CLI 路径，允许启动页立即展示已安装的外部 Runtime。CLI 版本是可选元数据，超时只省略版本，真实会话启动通过 `agy acp --process-per-session` 和 `initialize` 验证 worker 与 ACP 版本。Global Sidecar 的 Antigravity 模型发现合并并发请求，并缓存非空目录 60 秒。无活跃 ACP 进程时（起始页与尚未唤醒的对话页），模型菜单读取 `agy models` 并按与 ACP 一致的规则将多档推理强度变体折叠为「模型家族 + `supportedReasoningEfforts`」（单变体与非强度后缀条目保持原样）；已完成 initialize 的未绑定进程仍使用按目标 Session、代次隔离的临时目录。会话绑定后以本 Session worker 回报的 `configOptions`（`model` 与 `thought_level`）为运行期权威，推理档位只展示当前模型的已确认选项，同时兼容历史保存的扁平模型 ID（如 `gemini-4-neon-high`）的展示高亮与配置下发。返回临时查询结果前再次检查 Session 和 ACP 代次，若首轮已完成绑定，使用 ACP 目录（含空目录）。仅提供扁平 ID 的旧 worker 继续接收原生 ID，用户选择的模型家族与档位由 adapter 映射到原生变体。目录未报告默认模型时，先通过显式选模确定可用档位。macOS Dev 已验证 Antigravity CLI 1.5.14。

每个使用中的 Session 由 adapter 启动一个 `agy acp --process-per-session`，通过 ACP stdio 直接通信。权限、原生工具执行和登录归 CLI 所有。Sidecar 通过 `session/new` 或 `session/resume` 传入 cwd、当前 MCP 和追加的场景指令，分别保留产品 ID 和原生 ID。原生会话可能先于产品首条消息建立，首次接纳必须把该 ID 和产品会话一并落盘。恢复失败保留原绑定和产品历史；已有历史但缺失绑定时仍可阅读，继续发送会收到明确错误。启动与恢复均重新下发显式模型、推理强度和权限模式。

Antigravity 的工具选择随新会话建立并固化到 Session 快照，聊天菜单只读。CLI 1.5.18 恢复后的首轮可能尚未提供工作区原生 MCP，ACP 缺少首轮前的原生目录就绪确认，聊天中暂缓工具切换。追加工具前，用 CLI 的全局 MCP 和已启用插件清单，再沿 Skills 共用的工作区发现范围读取项目 MCP。空插件清单和不带 MCP 的本地插件可继续追加。遇到无法识别的插件发现来源时，跳过追加并沿用原生工具。

桌面权限菜单提供「请求批准」(`accept-edits`)、「帮我批准」(`auto`) 和「完全访问权限」(`--dangerously-skip-permissions`)。前两项通过 ACP 的 `mode` 更新。完全访问权限属于 CLI 启动参数，进入或退出时由 Session 在轮次边界替换进程，用同一个原生 Session ID 恢复。新交互会话默认请求批准，历史 `default` / `plan` 仍按保存值执行。新 IM 会话和未显式指定权限的后台任务 / Goal 与其它 Runtime 一致，解析为最高无人值守权限 `dangerously-skip-permissions`，且不回改已有持久 Session 快照。

启动 `agy acp` 前先按用户 Shell PATH 解析 `agy` 可执行文件，随后向子进程注入当前 Session 的内部 CLI 环境（`~/.myagents/bin` 优先于 `PATH`、`PWD`、`MYAGENTS_PORT`、`MYAGENTS_SESSION_ID`、`MYAGENTS_INTERNAL_CLI_TOKEN`），确保桌面、IM 与后台任务轮次均可稳定调用 `myagents` CLI。

| 产品交互 | Antigravity 行为 |
|---|---|
| 发送、停止、立即发送 | prompt 写入后确认派发，普通桌面排队消息也在此时进入聊天与历史。运行中遵循 `chatQueueResponseMode`：`realtime` 模式（及 Inbox 实时投递）通过同会话并发 `session/prompt` 实时插入当前轮，旧 prompt 让出所有权并累计其 delta 用量，新 prompt 在观察到后续原生进展、被更晚 steer 接替或正常终结时才确认消费（已看到前一 prompt 正常让出时，原生因等待审批或问答明确拒绝尚未确认消费的桌面输入时，原队列条目降级至下一轮。未消费即停止的输入发出 `user_message_cancelled`）；若当前正在等待审批或问答、或存在未结算子 Agent 后台工作，明确返回不可 steer 并按原顺序降级至 turn-boundary 队列。`turn` 模式直接进入现有队列。停止由原生 cancel 结束当前轮；普通停止和指定排队项优先发送分别复用现有队列语义。若当前 prompt 以原生格式临时鉴权警告和 `end_turn` 结束且没有接手的后继 prompt，adapter 在同一原生会话按有界退避续跑；整个产品轮次合计用量。 |
| 审批与问答 | 保留 CLI 提供的选项 ID、类型和文案。共享审批卡投影操作、目录及可用的文件 diff。支持可无损往返的标量表单。后台无交互入口时结束请求。 |
| 工具与附件 | 用原生工具语义在既有 Shell、Read/Edit、搜索、子 Agent 与通用卡展示。ACP 活动输出是替换快照，按原调用更新内容和状态。1.5.14 Read 的正文按当前 native conversation 与原工具调用 ID，从 CLI 持久化的实际结果投影。 |
| 子 Agent | 按当前 worker 已观察的 invoke_subagent 调用 ID，把原生子会话、内部工具与回复、报告、终态对齐到委派卡。父 prompt 返回后仍处理同一 ACP Session 的新内容，使用既有外部 Session 协作接纳与 V2 投影。收到 usage_update 后结算该次父续答，按已完成父回复的原生步骤顺序确认该轮消费了哪些报告。全部子任务结算及报告得到确认后发射 `background_work_settled` 并释放后台工作。IM 与 Task / Goal 轮次若在中间 `end_turn` 仍有未结算子 Agent，保持 `ReplySlot` 与 `runInjectedTurn` 绑定打开，直到全部子 Agent 结算与最终父续答完成再统一收口；显式停止、watchdog 超时或进程异常退出时立即清理并终止，不悬空。 |
| 会话级 MCP | 综合原生全局清单、工作区 MCP 文件及启用插件的命名空间检查冲突，再通过 ACP 追加 stdio 和协商支持的远程传输。选择或凭据变化在空闲边界替换进程并恢复同一原生会话。无选中 MCP 时 `dispatch` 结算为 `settled/ready`。ACP 接受配置但未回报工具目录时保留 `state: "unreported"`。全部本地投影失败时标记 `terminal_status`。 |
| Skills 投影 | `agy 1.5.14` 仅原生发现工作区内 `.agents/skills`（及 `.agent/`、`_agents/`、`_agent/`）并跳过指向工作区外的符号链接。Host 不污染用户仓库或全局 `~/.gemini`，在启动/恢复会话时通过 `_meta.antigravity.systemPrompt.append` 注入精简 `<myagents-skills>` 渐进披露索引（名称、摘要与规范 `SKILL.md` 绝对路径），并严格按规范路径与名称排除 `agy` 已原生加载的目录，同时遵循 `project-capabilities.ts` 的启用/禁用选择与必需系统 Skill 策略。 |
| 历史与命令 | 产品拥有 transcript，CLI 拥有执行上下文。原生命令、标题和计划投影至现有界面。精确 Fork、Rewind、历史 Retry 和手动压缩依照能力门控。 |

watchdog 由外部 Session owner 统一结算。Antigravity adapter 报告当前工具与子 Agent 的活动，以及可观察的原生后台任务进度。工作活跃时允许最长 60 分钟无进展。后台任务记录不可用时，已知任务 ID 本身不延长 watchdog，独立的工具和子 Agent 活动仍有效。桌面会话与新 Inbox 会话必须应用显式档位后才接纳执行。其他入口仍可按历史兼容处理已不可用的持久档位。

后台父回复直接作为助手段持久化。子状态、读取结果和步骤来自 CLI 拥有的原生记录，父回复内容继续来自同一 ACP 连接。PromptResponse 的 Antigravity 1.5.14 用量是本轮增量，usage_update 是上下文占用。普通测试使用替代 ACP 子进程和临时工作区。带账号验证用 `MYAGENTS_TEST_AGY=1 npm run test:credentialed -- src/server/runtimes/antigravity.credentialed.test.ts`，覆盖真实写入审批、取消后磁盘无副作用、换进程恢复和会话级 MCP 撤销。

## 6. External Session owner

`src/server/runtimes/external-session.ts` 是 public facade。状态按职责拆入同名目录：

| Owner | 职责 |
|---|---|
| `lifecycle.ts` | process/start/pre-warm/stop 与 generation |
| `operation-queue.ts` | message 与 config operation 的 FIFO、steer fallback |
| `turn-lifecycle.ts` | promotion、running、terminal 与 finalization gate |
| `runtime-config.ts` | desired/effective config 与 source filtering |
| `transcript-persistence.ts` | user append、assistant commit、cursor 与产品内容投影；联合历史 mutation 由 facade 调用 SessionStore |
| `content-blocks.ts` | V1 内容块与共用展示 policy；V2 内容由 SessionStore projection 持有 |
| `interactive.ts` | permissions、questions、IM/Inbox/watch association；按 requestId 读取渠道入站事实与发布本轮发送策略 |
| `extensions.ts` | Managed Codex extension projection |

facade 负责组装 owner，不重新保存同一份 mutable state。Route 和 SessionEngine adapter 不直接 import这些内部模块。

### 6.1 admission 与序列化

每个 ingress 先创建包含 Product user message、config snapshot、queue id 与 caller metadata 的 operation。所有路径共享同一 admission order：

1. 等待正在进行的 start/pre-warm；
2. 在持久进程中序列化 active turn；
3. 等待上一 turn 的真实执行结算；V1 仍保留原 transcript finalization 等待，V2 不等待产品 IO；
4. 对 Task/Goal 等执行 exact domain dispatch claim；
5. 在 transport 前再次验证 process generation 与 cancellation token。

guard accepted 之前不展示伪 user bubble、不写 transcript、不启动 watchdog。transport write 开始后的 error 只表示 acknowledgement 不确定；必须尝试 exact stop，未确认终止时保留 process、queue binding 和 domain owner，不能自动重放。

Codex 产品输入的 `turn/start` 和 `turn/steer` 等待 matching response，由现有 Session watchdog、Stop 和进程退出结束等待，不使用独立的 15 秒 RPC 期限。初始化、控制和查询 RPC 仍有各自的有限等待；真实 stdin 写入失败直接结束对应请求。原生接收准备可以超过 15 秒，宿主没有收到响应不等于输入未被接收。

watchdog 监控已开始的 turn 以及尚未结束的发送 dispatch。消费事件、turn terminal 和 RPC response 可以乱序：主轮已完成但发送仍占用 `operation-queue` 的 `externalSendTail` 时，继续既有监控；dispatch 结束后收束。Session owner 复用自己的发送状态，不读取 adapter 的 RPC pending 表。清理完成后残留的 dispatch/进程不能再次结算已终结的 turn，也不能生成第二次完成/停止通知。普通排队和 idle/prewarm 不因此取得 watchdog。

Codex 自动标题先取得进程句柄，再调用 `sendMessage`，由标题自身的 30 秒业务期限与 `stopSession` 清理。迟到的启动只释放进程，不补发标题输入。共享 `initialTurn` 合同及 Codex 该兼容入口的有限等待保留；普通产品输入和标题不使用该入口。

V1 保留 user append、成功 terminal/附件/finalization gate 内提交 assistant 的原行为。V2 在接纳和 native 内容事件中更新 canonical projection，后台持续保存；下一 turn 和同步 caller 只依赖执行结算，最新结果读 live projection。完整帧、retraction 和 Codex nativeText 按原产品目标确认；细节见 [`session_transcript_v2.md`](session_transcript_v2.md)。

### 6.2 realtime 与 turn-boundary queue

Desktop 与 IM 手动输入共用 AppConfig 的 `chatQueueResponseMode`，决定 busy 时尝试 same-turn steer 还是排到 turn boundary。是否可 steer 由 `AgentRuntime` 静态能力与当前 process generation 的动态 target共同决定，不硬编码 Runtime 名称。

native steer 明确返回“未接收”时，同一个 operation 可以按原 admission order降级到 turn-boundary queue；timeout、process exit 等不确定错误不能自动重放。same-turn steer 不应用新的 model/permission/reasoning snapshot。

SessionEngine 的可信 Inbox ingress 固定 realtime，不读取手动 query 设置，也不根据正文的 `system-reminder` 标签判断来源。原 operation queue 在 running 时选择可实时消费的输入，可越过等待下一轮的手动消息与配置 operation；配置仍只在 boundary 生效。同消费时机的输入保持接纳顺序。builtin 使用 SDK async queue，DSH 使用 `turn/followUp`，Codex 使用 `turn/steer`，Antigravity 使用同会话并发 `session/prompt`；native 消费回执才上屏并关联到实际轮次，RPC ack 不能代替消费确认。多个同轮已消费的请求各自保留 Inbox 回复关联，共享 terminal 结果；reply/watch notification 不注册自动回复。

Task 的直接执行、scheduled turn 以及 Goal 等显式 `turnBoundaryOnly` 工作保持 turn-level admission；`runInjectedTurn` 固定取得自己轮次的 terminal。External adapter 通过 `enqueueExternalIndependentTurn` 接纳，独立时机与人工输入的设置解析分开，再复用同一完整 admission 流程。不能替换成无条件入队：idle/error 下仍须保留直接启动和恢复路径。Task 结果交接走普通 Inbox 接纳路径，以准确 dispatch acceptance 结算；见 [Session 的 Task 结果事件](session_architecture.md#task-结果事件)。

Desktop/IM 的 `ManualTurnContract` 在编译期要求独立 `turnOwner` / `onTerminal` 搭配 `turnBoundaryOnly: true`；普通 IM request 的结束回执不属于此独立轮次契约。Builtin/External 使用同一人工偏好解析，IM 不因渠道来源而强制等待下一轮。Task Comment 等通过 Inbox 投递的事件遵循 Inbox 策略。用户显式 force-start、取消与 Stop 都由 operation queue 按 exact queue id重排或结算，不能清除无关后续项。IM 的同轮请求归属与结束通知见 [IM 入站与执行边界](im_integration_architecture.md#41-并发与-backpressure)。

### 6.3 配置变更

model、permission、reasoning 与 capability changes 都先进入 source-aware config policy，再成为 operation：

- active turn 保持其 admission snapshot；
- config operation 在下一个 turn boundary 先于后续 message 应用；
- IM sync 不覆盖 owned Session snapshot；
- 需要 replacement 的变化只在 idle boundary 换代，当前 turn 不受影响；
- native config RPC 失败时阻止使用旧配置启动已排队消息。

重复 hydration 或相同 effective config 必须 no-op。不能把“收到一次 POST”当配置真的变化，否则 adopt 已预热 Session 会被无意义重启。

### 6.4 pre-warm

Session lifecycle owner 串行预热与真实发送，持有当前目标的进程和握手 promise。首轮凭最新的 Product Session 配置接管同一进程；目标、进程级权限或环境变化时退休旧进程。配置更新、关闭 Tab 和恢复另一 Session 均通过这个 owner。各 Runtime 的预热终点如下。

| Runtime | 预热终点 | 首轮或恢复 |
|---|---|---|
| Codex | app-server 与 thread 已建立 | 首个真实 turn 提交 Product metadata 和输入 |
| Antigravity | 新建目标停在 ACP initialize | 首轮以当前模型、权限和 MCP 调用 session/new；已有原生 ID 的历史会话继续走 resume |
| Integrated DSH | 已有规范 UUID 的空闲目标可停在 `runtime/status`，包括恢复与显式预建 | 首轮编译 Provider/Profile、配置扩展并 create/resume。已有待对账的原生操作由原恢复入口接管。普通 pending-* 目标在首轮启动 |
| Claude Code | 每轮新建进程 | 启动当前主进程的 CLI 与 hook |

未绑定的预热进程不产生原生历史、Product 消息、running 状态或 per-turn watchdog。`isBusy()` 只表达 turn activity。预热失败后真实发送可再次启动。

## 7. Managed Codex 扩展

Managed Codex 由 MyAgents 拥有 app-server launch config，所以可以把 Product capability 投影进去；system-cli Codex 继续由用户配置拥有，不接管。

Rust 安装器在 `~/.myagents/runtimes/codex/` 发布通过验证的版本，并以 `installed.json` 决定后续启动使用的包。新包发布成功后和应用启动时，安装器在同一个安装锁下回收历史版本，保留当前版本和语义版本号最高的两个历史包。仍被进程引用的版本会延后回收，切换前的版本也会保留到下一轮清理，以容纳已解析路径但尚未启动的进程。登录与会话数据位于独立的 `CODEX_HOME`。

`external-session/extensions.ts` 从当前权威配置编译 immutable snapshot，并用 desired/effective revision 管理 process generation：无进程等待下次启动，active turn 延后到 idle，idle 时安全 replacement。旧 generation 的结果不能回写新 revision。

| Product capability | 投影 |
|---|---|
| Skills | enabled winner 的临时精确目录、extra roots 与 native read-back |
| Commands | admission 时展开为 Runtime prompt；transcript 保留用户原始命令 |
| Agents | native agent config，只映射能忠实表达的字段 |
| external MCP | 从服务端 definition 编译 launch config |
| in-process MCP / IM bridge | generation-bound dynamic tool dispatcher |
| Plugins | 只编译 manifest 声明且当前 Runtime 可表达的组件 |

Renderer 对 MCP 只提交 ID intent；Sidecar 必须重新读取 command/env/url definition。secret 只进入进程环境或 apply fingerprint，不进入 argv、revision、diagnostics 或日志。

单个 Skill/MCP/Agent/Plugin 无法解析或不受支持时，只排除该组件并产生结构化诊断；基础 Runtime generation 仍可用。只有顶层 Runtime 无法启动/应用时才阻断 Chat。依赖 `ProductSystemSkillRequirement` 的 turn 是明确例外：它必须核对 exact app-owned candidate、内容 digest、inventory revision 与 native read-back，已知不可用时拒绝该依赖 turn，但不使普通会话失效。

动态工具目录绑定 native thread birth 和 process generation。未知、已删除、参数无效、重复或 stale tool call 只失败该调用；不得因 catalog 漂移清空 transcript、制造空 thread 或建立第二套 Agent loop。

Managed Codex 的 Host 调用与审批也受原生 `dynamicToolCall` item terminal 约束。Codex 0.163 可取消单个 Code Mode cell 而保留 root turn；adapter 必须按当前 process 内的 `threadId + turnId + callId` 精确匹配，复用 `abortPendingHostCall` 取消 signal、释放审批并丢弃迟到结果。子线程、旧 turn 或其他 item 的完成不能释放当前调用；已经正常响应的调用不重复结算。原生 item wire 的失败结果以 `status` / `success` / `contentItems` 表达，不从底层 event 猜测额外字段。

Project Skill resolver 默认依次合并 `.claude/skills` 与 `.agents/skills`；相同有效 folder 由前者获胜，invalid candidate 不遮蔽后根。Managed Codex 按 exact native path 禁用未进入 effective inventory 的 `.agents/skills` 候选，选中项仍由原生 parser 读取。全局兼容投影继续只维护 `.claude/skills`，不建立第二套用户级目录。

## 8. Skill、Command 与工具能力

`AgentConfig.capabilitySelection` 是项目选择的持久化 authority。`project-capabilities.ts` 扫描 Project 与用户候选，按 canonical name 选择 project > global winner，再应用 disabled intent。局部候选损坏只淘汰该候选，不阻断 workspace。

Command 的 selection identity、展示名与 invocation name 是三种不同事实。invocation name 由 source-relative path稳定派生；修改 frontmatter/H1 不得改变调用协议。设置、Sidebar、slash menu 与 Managed Codex compiler消费同一个 capability snapshot。

`.claude` symlink 是 system CLI 的兼容投影，不是选择 authority。外部 process记录启动时采用的 capability revision；下一次 admission 发现 revision 改变时在 idle boundary replacement，不依赖本 Sidecar 是否刚好执行了文件写入。

slash menu 按真实 Runtime capability投影：

- `/goal` 是 Runtime-neutral 产品动作；
- Claude SDK native commands 只在 builtin 显示；
- Managed Codex只显示已经适配的 native command；
- unsupported command 隐藏，而不是发送一段模拟 prompt；
- `runtime_tool_catalog` 只描述当前 generation 实际加载的工具，不反向成为 workspace 配置 authority。

## 9. 诊断与环境

外部 Runtime 的实际环境可能与用户交互式终端不同。所有启动与 CLI diagnose共用 `resolveAgentEnvPolicy(workspacePath)`：

| proxy policy | 语义 |
|---|---|
| `myagents` | 按 MyAgents 网络代理范围中该系统 CLI 的选择构建 proxy 环境 |
| `terminal` | 使用 shell warmup 捕获的交互式终端 proxy 变量 |

未知或旧字面量回落到安全默认，不能通过类型断言绕过 resolver。诊断 snapshot 只暴露有效 proxy presence、PATH 前缀、cwd、shell 和结构化 RPC 状态，不记录 secret 或完整环境。

Codex 在 Session 启动后异步收集 auth、feature、MCP 与 app 状态，并通过 `runtime_diagnostics` 投影。单个诊断 RPC 失败不阻断首轮；只有 producer 明确标记的顶层阻断状态显示 Chat banner。Renderer 不按失败数量或组件状态自行提升 severity。

Runtime tool catalog 是独立的可变 capability snapshot；只包含当前 native Runtime 已确认可用的工具。查询暂时失败保留仍健康的上一 snapshot，明确 failed/cancelled 才撤回对应 server。广播前必须校验 process generation，避免退出进程的迟到诊断污染新 Session。

Codex process 退出必须清空当前可调用目录，但不改 Session 的 desired MCP 选择。主动 stop/recycle 在 exact process teardown 前记录 intent，effective MCP 投影为 `stopped`；非预期退出及协议故障清理仍为 `failed / MCP_RUNTIME_EXITED`，不能仅凭 exit code 0 判断正常。`stopped` 环境可随下一条消息启动，也可显式启动；`failed` 可显式重试，两者共用 SessionEngine 的 MCP retry、既有 mutation lease 与 idle prewarm，不重发已取消消息。`POST /api/mcp/retry` 属于 Session role，Global role 不接纳。Renderer 等待真实 owner snapshot，不把请求接受视为工具 ready；重连失败在当前工具行显示有界原因。

外层 Session 的 watchdog、启动后 send 失败也必须把 failure teardown intent 传给 adapter，不能让调用 `stopSession` 本身成为“用户停止”的证据。显式 MCP retry 在 invalidation 后、首份 native snapshot 前启动失败时，由持有 mutation lease 的 Session owner 发布当前 desired 集合的无工具 failed snapshot；不恢复旧 ready 目录，也不覆盖已有 native 失败/授权诊断。

CLI 诊断命令与真实 Session 启动使用同一个 env resolver 和 adapter probe。命令入口见 [`cli_architecture.md`](cli_architecture.md)。

外部 CLI 选择遵循用户 Shell 的 PATH 顺序；检测、查询与启动等待同一次异步环境发现，并以子进程实际 env 解析绝对路径。平台目录只用于兜底，不抢占用户版本管理器。顺序、超时和平台边界见 [Bundled Node 的 Runtime locator 与 PATH](bundled_node.md#runtime-locator-与-path)。

Codex 模型和推理强度来自原生 `model/list`（含分页），不维护静态模型白名单。已有 Codex Session 查询自己的活跃 app-server，包含 `system-cli` 和 `managed-provider`；没有活跃对应 Session 时才临时启动已安装 CLI 查询。临时查询的五分钟缓存按 Runtime source、解析后 executable/文件 revision、原生 home 与 PATH 区分，安装来源变化不会沿用另一份 CLI 的目录。

Launcher 打开模型菜单时查询目录。Rust 的安装探测以规范可执行文件路径、修改时间和大小生成不透明 revision；系统 Codex 还纳入其原生 home 中 `auth.json` 的文件元数据。revision 改变时界面立即清除旧目录，同一安装查询失败时继续显示上一次成功结果。托管 Codex 的账号与安装状态由 ConfigProvider 观测。

DSH、Codex 与 Antigravity 共用 `runtimeSupportsPrewarm()`，先建立 Product Session/config owner 再预热。DSH compact 使用 `session/compact`；reasoning delta 若无独立 block lifecycle，由 Host 补齐 start/stop 后投影，保持与 text/tool 的顺序。

## 10. Context 用量

Context 指示器展示最近一次主模型 API 调用的 input-side 占用，不是整个 turn 的累计 token。否则工具循环会重复计算上下文并严重高估。

| 系列 | 归一化 |
|---|---|
| Anthropic（builtin / Claude Code） | ordinary input + cache read + cache creation |
| OpenAI（Codex） | Runtime 已包含 cached 的 input total，不再重复相加 |

分母优先使用 Runtime 报告的窗口，其次模型注册表，最后产品默认值。OpenAI Bridge 必须先把 total input 拆成与 Anthropic 互斥的 ordinary/read/create 分区，防止下游重复计算 cache。

external adapter 只在 UnifiedEvent 显式给出 `contextOccupiedTokens` 时广播 context usage；缺失时宁可不显示，也不拿 running total/turn total 猜测。turn settlement 的同一 snapshot同时写入 Session metadata供重开恢复，并校验 source 与 Session Runtime 一致。

native compact 是 capability，不是所有 Runtime 的共同功能。builtin 走 SDK command；Managed Codex 走 SessionEngine native compact operation并隔离 control turn事件；DSH 走 `session/compact`；没有等价语义的 Runtime 不展示入口。

## 11. 安全与日志

- Runtime binary、RPC schema 与 CLI flags 必须从当前安装版本的类型/生成物核对，不凭记忆维护。
- prompt、tool delta、raw NDJSON/JSON-RPC、provider error body 与 secret 不进入常规日志；只记录长度、hash、枚举与不可逆摘要。
- External watchdog 监控活跃 turn 与未结算的发送 dispatch，合法的空闲或预热进程不参与。
- path、attachment、MCP template 与 subprocess env 使用共享安全 helper，不在 adapter 复制一套校验。
- Runtime mismatch 在 restore/pre-warm/send 三个入口都要检查，防止 native history 串入另一 Runtime。
- external terminal 只以 adapter 的真实 success result为成功；stale assistant text 不能被 Task/Goal/Heartbeat 复用。

## 12. 关键实现

| 路径 | 职责 |
|---|---|
| `src/server/session-engine/` | Runtime selector、adapters 与产品级 facade |
| `src/server/session-core/` | 跨 Runtime pure policy |
| `src/server/runtimes/types.ts` | `AgentRuntime`、`UnifiedEvent` 与中性 capability |
| `src/server/runtimes/factory.ts` | Runtime detection 与工厂 |
| `src/server/runtimes/claude-code.ts` | Claude Code NDJSON adapter |
| `src/server/runtimes/codex.ts` | Codex app-server adapter |
| `src/server/runtimes/external-session.ts` | external public facade |
| `src/server/runtimes/external-session/` | external lifecycle、queue、turn、config、content、interactive 与 extension owners |
| `src/server/project-capabilities.ts` | Project/global Skill 与 Command winner snapshot |
| `src/shared/managed-codex-runtime.json` | Managed Codex target version lock |
| `src/shared/contextUsage.ts` | Context usage归一化 pure policy |
| `src/renderer/components/RuntimeDiagnosticsBanner.tsx` | Runtime 诊断投影 |

工具附件的 current wire、落盘与展示规则见 [`tool_attachment_pipeline.md`](tool_attachment_pipeline.md)。

## Channel execution contract

Runtime selector/SessionEngine 路由不变；Builtin queue item 和 External lifecycle 是本轮渠道配置快照 owner。固定 system 能力与逐输入 CHANNEL_CONTEXT 共用 shared 模板，实时输入复用该轮 mode，排队/拒绝 steer 后的下一轮重新捕获。成功 terminal 携带 frozen mode 给 Heartbeat/Goal owner；普通镜像使用同一策略，不读最新 Channel 配置覆盖旧结果。

统一发送通过现有 MyAgents CLI，handler 与上下文规则见 [自定义工具指南](sdk_custom_tools_guide.md#统一渠道消息工具)。Builtin、Managed Codex 新旧 thread、DSH、Claude Code 和系统 Codex 均运行 `myagents im send-message`；不额外注册 MCP/host tool，不修改 Session runtime/MCP authority，也不要求 /new。
