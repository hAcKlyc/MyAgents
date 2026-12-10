# Integrated DSH 接入架构

> 本文描述当前客户端如何接入 MyAgents-dsh：进程与数据 owner、协议准入、配置、交互、历史恢复和联合 mutation。安装版本、方法、字段及能力以 Release 选择、effective lock、生成契约和实现为准；发布记录与验收流水账不属于本文。

## 1. 职责与进程

```text
Renderer / IM / Task / Goal / Inbox
  → SessionEngine selector
  → integrated adapter
  → external-session queue / config / transcript / interaction owners
  → DSH RuntimeProcessHost + generated client
  → Session-owned DSH process
  → native Session / AgentLoop / tools / children / jobs
```

| 事实 | Owner |
|---|---|
| Product Session、冻结 runtimeBinding、配置快照、UI transcript 与目录 | Host SessionStore |
| Tab、Sidecar generation、进程保活与删除 lifecycle fence | Rust SidecarManager 与领域 owner |
| 产品消息准入、队列、交互和结果投影 | SessionEngine 与 external-session owners |
| DSH 子进程、stdio 请求与 reverse ports | RuntimeProcessHost |
| 原生 Session/Turn、模型上下文、工具、子 Agent、Shell Jobs | DSH Runtime |
| 原生 JSONL、locator、checkpoint 和 mutation receipt | DSH 原生 persistence 与 Product 协调 owner |
| Provider、凭据、代理选择、产品扩展与附件交付 | Host 的既有 owner，通过声明与 reverse ports 提供 |

一个活跃 Product Session 最多有一个 Session Sidecar；该 Sidecar 的 DSH adapter 连接一个 Runtime generation。DSH 不是全局 daemon，不增加 TCP listener。Renderer 不直接消费 DSH wire，Rust 不解析 Runtime frames。集成复用既有队列、Store、SSE、附件和领域 owner。

## 2. Runtime 选择与冻结身份

产品发行版始终开放 Agent Runtime 选择。普通 API Provider 上，Agent 的明确 `runtimePreference` 优先；未选择时采用通用设置的 `defaultIntegratedRuntime`，缺失或不在发行 allowlist 时采用构建默认。该默认只有 Claude Agent SDK 与 DSH 两项，不自动写回 Agent。

Provider constraint 优先于通用默认：官方 Anthropic subscription/API 使用 Claude Agent SDK，`codex-sub` 使用 Managed Codex；其他 Provider 按声明的 API family 与模型能力解析。不能为了选择 DSH 把固定 Provider 伪装为普通 API。

启动页和工作区设置的 Runtime 选择器展示 Agent 偏好。选用 Codex 订阅时，模型和执行权限由托管 Codex 管理；调整内置 Runtime 仅改变基础偏好，换回普通 API 模型后按该偏好执行。这两步的先后顺序不影响结果。

出生时将 effective identity 固化为 Session `runtimeBinding`。已有 Session 使用自己的 binding 与配置快照；默认值或 Agent 设置变化不替换它。未知 binding 保留历史读取，不能静默改成 SDK。DSH 的 integrated engine kind 也不能进入 SDK 专属配置或 enqueue 分支。

桌面首轮的具体 `providerRoute` 经 SessionEngine 保留在原 message operation 的配置快照，并在原生启动时交给 DSH；此时 Product metadata 尚未准入，不能重新从 Agent 模板猜测已选 Provider。原生准入后的 Product 出生使用同一 operation 快照固化 Provider/model/权限/推理配置。已有 Session 的 Provider 读取与配置 adopt 复用 `resolveWorkspaceConfig` 的 owned snapshot / legacy 解析，缺失或无法唯一解析时明确失败，不借用 Agent 最新默认。外部 CLI Runtime 仍管理自己的 Provider，不消费这项 DSH 配置。

## 3. 构建与协议准入

`src/shared/integrated-runtimes/dsh-release.json` 是正式 Runtime 的版本选择。构建准备读取该 Release 的四平台资产清单，校验归档、handoff、Runtime 与契约身份，再派生本次 effective lock。已提交的 `dsh-lock.json` 和静态生成契约是未准备 source-mode 的编译快照；不能拿其中旧摘要拒绝本次已验证选择。

打包 Dev 默认也使用 Release；显式 `local` 才从绝对 handoff 路径构建。Vite、Sidecar esbuild 和 Rust build.rs 必须消费同一次选择，不能混入另一 target 或 generation 的身份。Release 准入按整包 SHA-256 与少量身份清单验证，不重扫暂存后的全部文件；显式本地 handoff 仍用公共 verifier 全量校验。运行时只核对受信资源路径、必要文件和实际协议握手，不重新扫描整个交付清单。安装诊断单独读取现有 handoff/Runtime 身份清单，报告实际版本、源码提交与清单摘要；清单不可读时返回 `dsh_identity_unavailable`，不改变资源可用性或执行准入。诊断摘要不是全量产物校验。

DSH 使用应用内置的单一 Node，不回退系统 Node。Node/npm 组合由 `scripts/node-runtime.json` 决定，handoff 声明其所需 Node；构建入口只核对版本要求，结构校验使用构建机 Node，不执行目标 Node 或 Runtime self-check。源码 setup、本地 handoff 和平台构建入口见 [构建资源准备](build_resource_preparation.md#integrated-dsh-构建来源) 与 [内置 Node](bundled_node.md#integrated-dsh)。

`contracts/myagents-dsh/public-contract.generated.ts` 与构建派生契约提供 wire 类型、validator、方法 inventory 和协议版本。Host 不手写另一份协议 schema，也不把“方法存在”当成能力已接纳。

进程启动依次完成：

1. 解析受信安装目录、canonical workspace 与 Session-owned roots；
2. 冻结 executionEnvironment、进程环境和 generation identity；
3. 完成 `initialize` 的精确版本、格式、profile 与 capability 检查，发送 `initialized` 并读取 `runtime/status`。
4. 规范 UUID 的空闲目标可停在此处，包含有历史的 Session。普通 `pending-*` 在首次用户输入接纳时进入上述流程。此时还没有绑定凭据、扩展或原生 Session。
5. 首轮准入时读取最新 Provider 选择、编译配置、注册当前 generation 的 reverse handlers，安装 Session 扩展并 create/resume。已有待对账 operation、input 或 mutation 的恢复按原 journal 主动 resume。

进程状态与 turn activity 分开。pre-warm 可建立真实 idle Runtime，但不能制造 running turn。transport/process failure 必须通过 `session_complete` 交给共享 lifecycle owner 释放该 generation；仅发 error status 会留下无法恢复的 running/process 状态。

原生 RPC 的结构化 `session_recovery_required` 表示当前 generation 已被持久化 owner 隔离，不能作为普通单次请求失败继续复用。ProcessHost 与 transport failure 一样退休该 generation，并通过既有 `session_complete` 交回共享 lifecycle；原请求保留失败，不在 Host 重试。后续输入仍恢复同一个 native Session，经现有 mutation / turn receipts 对账准入，不自动换绑或清空历史。普通 RPC 校验错误不退休进程；错误文本不能代替结构化 code。

进程诊断不受 Product history/reconciliation 准入控制。DSH adapter 使用捕获的 Product Session 日志 scope，将脱敏 stderr、transport failure 和每次子进程退出事实直接交给现有 UnifiedLogger；旧 generation 的业务接收器退休后，仍可记录其尾部诊断。stderr 在流结束/关闭时排出无换行尾段；单行超过 16,384 字符时只记录省略提示，避免截断凭据表示后脱敏失效。退出记录分别保留原始 code/signal 与 Host 最近尝试的终止 signal/reason；优雅 shutdown 的 signal 为 null，Host 终止尝试不是原生自退出原因的证明，EOF 也不能证明原生恢复已损坏。业务事件仍必须等待原生绑定与历史对账成功。

## 4. 数据与持久化

`dshSessionOwnedPaths()` 用 canonical Product Session id 的稳定摘要派生：

```text
<app-data>/dsh-runtime/<session-identity-hash>/
  sessions/<generation-id>/.../*.jsonl.zstd
  persistence/coordination.sqlite
<app-data>/dsh-attachments/<session-identity-hash>/
```

原生对话事件由官方 DSH JSONL persistence 管理，采用官方 V4 编码与项目/Session 目录布局。`coordination.sqlite` 每个 Runtime home 一份，只保存 locator、mutation journal、checkpoint 与文件 preimage，不保存原生会话事件。原生查询还可使用可丢弃的进程内 SQLite 派生索引；它不是第二份会话 authority。

Host 的 `sessions.json` 与 Product transcript 属于另一层：它们服务列表、UI、搜索和产品恢复。两份历史通过明确 identity 与 receipt 对齐，不能把产品气泡当作原生执行证明，也不能用原生日志替换产品历史。

Host 只接入匹配当前生成契约的 DSH 进程；原生格式解析由官方 JSONL codec 拥有。旧开发数据在写入进程停止后手动清理；应用中没有自建旧 DSH schema 迁移、开发数据自动重置或自动删除入口。其他 Runtime 仍在执行的兼容行为独立维护。

V2 产品记录先更新 canonical live projection，再由 TranscriptWriter 后台保存。正文 IO 失败或悬挂不阻止后续 AI turn；执行 journal 保留尚未落盘的准确输入与 generation。Fork、Rewind、Retry 和 Delete 的物理写入与发布规则见 [Product transcript V2](session_transcript_v2.md)。

## 5. 模型、凭据与网络

`profile-compiler.ts` 将 Host Provider/model 能力编译为声明式 model profile。通用接口按 Anthropic Messages、OpenAI Responses、Chat Completions 分流；DeepSeek 官方路径使用原生 adapter。模型能力、reasoning 选项与子 Agent 可选集合来自当前 Provider inventory，不另建静态白名单。不可表达的可选参数采用该模型的合法默认，不使基础模型失效。

`ModelEntity.conversationUpdates` 是逐模型、逐传输的显式动态能力声明。compiler 只把本次已解析协议的能力送入 profile；品牌、相邻模型或另一个协议的声明不会补缺。system prompt 允许历史内更新时，Anthropic 可声明工具增删、Chat Completions 可声明只增工具；Responses 明确区分 additional-tools 与 tool-search，不能用泛化的“支持增工具”猜测具体机制。声明缺失保留原行为，非法组合在模型准入失败；变化参与 profile revision。当前目录未提供这些字段时不会推断，官方 DeepSeek flash 仍走既有原生精确能力路径。

Provider credential 由 Host 的既有配置或认证 owner 管理，每个模型请求通过 `host/credential/resolve` 获取有效凭据和有界 `providerNetwork`。secret 不进入 profile、Session、argv 或常规日志；退休 generation 的 credential plane 只服务原请求，直到对应进程关闭后释放。

代理有两个 scope：模型请求采用 Provider policy；普通网络与 Shell 使用 Host 创建进程时冻结的 general snapshot。并发模型请求各自拥有连接池，不能切换进程全局 dispatcher。general 配置变化沿共享 config lifecycle 在 idle 边界换代，当前 turn 不被中断。

原生 `web_fetch` 由 Runtime 的安全 HTTP 与内容转换链执行，包含 PDF 转换；`web_search` 消费准入的 Host 搜索 backend。Host canonical Web 工具仍有自己的 dispatcher。直连使用 OS resolver 并校验/pin 有效 DNS answer；显式代理负责域名解析。两边的 Web 请求均不再按 hostname、目标端口或地址类别限制 localhost、内网和 Fake-IP，所有权限模式一致；HTTP(S) URL、TLS、工具审批和资源限制各归原 owner。不能把代理路径描述为本地 DNS pinning，详见 [代理配置](proxy_config.md)。

子进程环境采用 allowlist。PATH 使用应用工具入口和已发现的用户执行环境；只准入 OS、用户目录、locale、临时目录和标准 proxy 等必要变量；bundled Node 目录排在 PATH 首位。内部 CLI capability 通过专用 token 注入，Provider/MCP secret 不因继承整个 `process.env` 泄漏给 Shell。

官方 DeepSeek WebSearch 经既有 canonical Host capability 调用独立 `POST https://api.deepseek.com/v1/tools/search`，不再启动辅助 Messages 模型轮次或使用 `max_uses`。每次请求携带 query、count=8、need_content=false；域约束转为搜索语法并再次过滤返回 URL，包含域约束的 query 超过官方 128 Unicode 字符上限时明确要求缩短，不静默截断。结果优先采用面向模型的 summary，引用只来自真实结构化结果；该 API 按请求计费，不产生辅助模型 token usage。凭据与 Provider 代理策略仍由当前 operation 的 profile owner 提供，失败不切换后端或绕过代理。Runtime 独立运行的 direct backend遵循相同协议；其它 Provider 的兼容服务器搜索保持各自协议。

兼容搜索响应可以同时包含成功结果与失败块。Host 分别收集两者，保留真实来源及引用，在既有 `answer` 中说明部分失败；只有没有完成的搜索时才整体失败，完成但零命中仍是有效结果。智谱的已识别业务错误码（包括被 `invalid_tool_input` 包装的 1301）投影为明确原因并进入诊断；未知四位业务码保留码值，不直接回显任意服务端错误正文。Runtime 将验证过的解释和验证范围提示交给原生 `content`，由原生搜索卡片和历史回放共同展示。多查询聚合等待各查询结束，保留完成项并列出失败项；全部失败仍报错，取消或超时排空在途工作后终止，不发布迟到的部分成功。该行为需要包含原生聚合修复的 DSH handoff，单独更新 Host 不能改变旧 Runtime 的整批失败规则。

已完成的搜索也不会因后续 `pause_turn` 续页的普通服务/连接失败或续页次数上限而丢失；这些情况保留已完成结果并明确标记未完成，失败请求缺少可信计量时省略总 usage。权限、资源限制及取消仍优先。解析节点、深度、字节或片段达到上限时只写固定的省略说明，未理解的结构化容器不会整包序列化进结果，避免夹带服务端错误正文。

## 6. Prompt 与扩展

扩展完整快照经既有 `DshAttachmentRegistry` 发布为不可变 JSON；`extension/replace` 只传摘要引用。Runtime 在进入原有组件事务前通过 generation-scoped lease 校验大小、字节 SHA-256 与 canonical snapshot digest，并释放 lease。启动和 live replacement 共用这条路径，不能把全部技能正文重新塞进有界协议帧。协议精确版本仍由所选 handoff 决定；新的资源表示需要匹配的 Runtime。stdio 与带凭据的 remote MCP 使用 native credential owner 接受的环境变量名格式引用；启动环境与 secret 仍留在 Host reverse plane。

产品托管浏览器在 adapter 编译前通过 Rust capability authority 投影为认证 HTTP MCP。首次启动、恢复、live replacement 与下一 Root turn 使用同一 extension owner；临时 endpoint/token 不写回产品配置，凭据轮换通过既有 generation/credential plane 生效。获取失败降级为该 MCP 的诊断，下一边界重新投影。详见 [托管浏览器的 Runtime 接入](managed_browser.md#runtime-接入与侧栏边界)。

托管浏览器要求所选 DSH 产物支持 Host 声明的本地 HTTP MCP（localhost、IPv4/IPv6、内网地址与自定义端口）。旧产物的公网准入限制会返回组件失败，客户端投影不能绕过；开发集成使用已验证的本地 handoff，正式构建须选择包含上游修复的 Release，流程见 [构建资源准备](build_resource_preparation.md)。MCP 的同 origin 凭据、禁止重定向与资源释放约束仍保留；WebFetch/WebSearch 使用同样允许本机网络目标的 HTTP 传输，各自的工具审批与请求 owner 保持独立。

Host 以结构化 `systemContext` 提供 global/root contributions；DSH 的 literal-context seam 保留文本语义，不将产品提示词改写成组件摘要。主项目指令由 DSH 原生 instruction plugin 加载，每层目录按 `CLAUDE.md`、`AGENTS.override.md`、`AGENTS.md` 的优先级选择。Host 只补充其拥有的 companion/rules 内容，不重复读取原生主指令。

Skills、Commands、MCP 与 Host tools 等组件由同一次 Product capability inventory 编译。DSH 与 Managed Codex 共用 runtime-neutral `product-extensions` discovery/dispatcher；执行仍属于各自 Runtime。Host 也会生成 Agent descriptor，但当前 DSH 没有对应的角色编译器，这类组件返回 `unsupported/implementation_batch_pending`，不会据此创建子 Agent。子 Agent 由 DSH 原生工具创建并管理，Host 不运行第二套 Agent loop。

DSH wire revision 在最终编译边界根据实际声明内容（含 Host tool 清单、资源、Skill roots、MCP launch profiles）计算；前置 Product discovery revision 不能独立标识后续发现的工具或凭据投影。完整编译和浏览器局部刷新复用同一计算入口。缓存的 in-process MCP server 只有一条 transport，新旧扩展 dispatcher 在 replacement 期间共同持有连接，最后一个 owner 释放时才关闭；失败候选不关闭未取得的旧 transport。

组件身份以 `(kind, id)` 为作用域；不同类型同名合法，Skill 引用只在 Skill 类型内解析。组件损坏或不支持时，只淘汰该组件并产生结构化诊断；基础 Runtime 仍可用。缺省命令描述由 DSH 注册适配处补为命令名，公开名称与模板正文不变。MCP prepare 失败通过现有 Runtime stderr 记录组件和失败阶段，不记录原始远端错误文本、凭据或子进程输出。明确依赖 required system Skill 的 turn 才必须核对该 exact capability。扩展 replacement 在原生事务边界执行，并由 catalog/read-back 确认实际结果；SSE 仅投影状态，不成为配置 authority。

## 7. 权限、计划与问答

DSH 使用 `approval-required`、`workspace-autonomous`、`full-autonomous` 三种产品模式，不复用 Claude SDK 的传参字面量。前两项采用原生 workspace-write sandbox，最后一项为 danger-full-access；受限 Shell 无可用 sandbox 时拒绝执行。权限模式先成为 Session desired state，当前 turn 使用 admission snapshot，下一条 query 前由 `config/apply` 确认 approval/sandbox 的 effective state，失败则不发送该 query。

支持协议 6.3 的 DSH Runtime 在 `initialize.executionEnvironment.workspace.additionalRoots` 中接收当前 Session 已验证的关联目录。原生 Runtime 按 Session 注册写根，恢复和 fork 用原快照。Windows 路径使用该 Session 的受限进程能力验证写入和隔离。

冷恢复沿用 DSH 原生权限与持久化机制。历史操作均已结束且原生 Inbox 没有待处理输入时，原生 Runtime 可以接纳下一轮的新权限配置，但不能改写历史 operation 的执行身份；策略未变化时保留已有授权。存在未完成操作或原生 Inbox 待处理输入时，必须继续使用其持久化权限配置，不能借恢复过程替换。Host 负责提供 Session 的目标配置和处理结构化失败，不增加另一份权限状态或直接修改原生历史。

Root/child 共享 Session-tree 的精确 grant 与产品交互，但每次调用必须绑定原 generation、operation、Agent 和 tool call。approval 不自动覆盖其他工具或未来无关调用。用户等待不套普通执行 timeout；执行 deadline 从审批完成后开始计算。

AskUser 与权限卡片通过真实 response receipt 结算。选项与自定义文字都保留；无效回答、传输失败或未确认 ACK 不清卡片，也不伪报已回答。迟到回执不能关闭新 request。

Plan 是独立状态，不等同于 permission mode。Host 显式退出与 Agent 请求审阅分别按原生 Plan owner 的契约处理；审阅消费实际 plan 文件内容。UI 不用虚构工具成功替代原生状态。

原生 sandbox 约束支持该边界的工具，不代表整个 Runtime、MCP、Host reverse tools 或内部 CLI 都被同一个 OS sandbox 覆盖。协议固定 security literal 也不是每 Session 的 sandbox 状态报告；安全能力以 composition、有效策略与工具路径判断。

## 8. Turn、队列与输出

DSH 的 SessionEngine 与运行时身份均使用 `integrated`。Task 准入和原生启动共用 Session 的具体路由与本地凭据校验。无效模型、已禁用供应商、缺失 API key 或已失效的订阅返回 `configuration_failed`。代理连接与 OAuth 刷新由首次实际运行处理。

所有 desktop、IM、Inbox、Task、Goal 和后台 turn 都经过 SessionEngine。Root admission 在 `turn/start` 前保存准确 Product input 与 operation identity；原生 receipt 才证明输入消费。RPC 返回、HTTP queued、进程 idle 都不能代替真实 terminal。

普通消息由共享 operation queue 排序。Desktop 与 IM 手动输入使用同一响应偏好与实际 steer 能力；实时 IM 的请求结算由既有 interactive/ReplyRouter owner 在原生消费确认后关联。realtime 只有在当前 generation 有明确 steer target 且原生确认输入接纳后成立；明确未接收可降级为 turn-boundary，transport uncertainty 不自动重发。冷恢复取得的 operation 不具备 same-turn steer 资格。force-start 先停止并结算旧 turn 的 partial output，再提升目标项，不能丢弃无关排队消息。

Live event inbox 按 generation、sequence 与 identity 串行处理。精确重复可幂等消费；gap、冲突或 replacement 触发既有恢复。空 delta 仍推进协议位置但不制造产品正文。工具输入中的非 object JSON 只包装展示，不改原生执行参数。

DSH 原生 Agent 目录投影到产品 Agent 树；个人任务按 Agent Session 读取，共享任务单独读取。中断只停止当前轮次，可延续子 Agent 可继续收消息。Shell Jobs 的创建、状态和停止归官方 Jobs/Shell 组件，不由 Host 重建调度器。

后台 Tab 休眠时，DSH adapter 检查当前 Runtime 的 activity、原生子 Agent 与 root Session 中尚未结算的 Jobs。job/registered 和 job/settled 是 Jobs owner 记录的事实，检查从本次绑定的 durable head 开始，避免此前进程的历史 Job 阻塞当前代次。读取异常时保留进程。

图片输出通过 Runtime image registry 与 generation-bound lease 进入共享 Tool Attachment 管道；图片字节不放入普通 event JSON。工具发布和模型随后读图各自取得有效 request scope。输入与 native history 的 image content reference 保留，由当前模型请求按能力消费，不通过永久改写历史移除图片。

Host 只有在附件校验通过、请求仍有效并提交后才登记读取 lease。支持图片卸载的 Runtime 遇到模型图片预算上限时，可为较旧图片记录 `image/offload` 并在模型请求中使用占位文字。历史仍保留原图片引用。

Provider `server_tool_use` 是独立、有界的内容投影，不进入 canonical Host permission，也不作为 root loading 状态。usage/latency 等可选统计缺失时省略，不填假零；统计异常不阻断有效正文或 terminal。工具执行成功与输出发布失败分开报告，不能因附件不可用把已经完成的副作用改写为未执行。

## 9. 冷恢复与 native history

手动上下文压缩在同一 Session mutation lease 下使用 Fork、Rewind 的原生会话恢复入口。冷启动或只有 transport 预热时，先绑定当前产品会话对应的原生会话。绑定可能恢复未结算的原生轮次，Host 因此在发送 `session/compact` 前重新确认空闲。

`session/read` 的分页 assembler 校验 exact Session/generation、head、hash、连续 cursor 和 `inheritedEventCount`。`cursor_stale` / `session_read_unstable` 时丢弃整轮部分结果，从第一页重读，最多三轮、每轮 1,024 页；其他协议、identity 或 hash 错误不套用通用重试。

继承前缀只提供模型/UI 上下文，不拥有目标 Session 的执行状态。startup 只查询并恢复 target-owned operations；源 settled root 保持源 identity。嵌套 fork 与 inherited-prefix rewind 使用官方 inherited scope 和 seed constructor，不能只拼接看似 hash 正确的 JSONL。

`pendingDshRootOperation` 与 `pendingDshRootInputs` 属于 Host 执行恢复 journal：

- 原生未接纳且产品正文也未出现的输入，可撤销未发布 admission；
- 产品已保存、原生明确未接纳时，只能按准确输入 identity 重试；
- 原生活跃 operation 由一个恢复 owner 接管；队列派发与 force-start 先等待该恢复完成，不能把进程已存在视为恢复已完成；
- 已 terminal 的 receipt 对账输出与真实结果，再退休 journal、推进队列。

失败/停止仍保留已产生的 partial assistant，结果保持真实失败/停止。不能因有文字推断成功，也不能在 acknowledgement 不确定时自动发送第二次 prompt。

## 10. Fork、Rewind、Retry 与 Delete

这些操作统一进入 SessionEngine adapter，由 Host journal 与 DSH native mutation receipts 协调；不在 Renderer 拆成多个请求，也不只修改 UI transcript。`pendingDshMutation` 保存 intent、token、fingerprint 与预期 postconditions，恢复先核对原生结果。

| 操作 | 提交顺序与结果 |
|---|---|
| Fork | 保存 intent → native prepare → 保存 token → 隐藏 Product target/附件 → native commit → 发布 Product target |
| Rewind | native commit 发布新 generation 与受治理文件恢复 → Product history 对齐同一 cut |
| Retry | 同一 mutation scope 完成精确 rewind，再走普通 desktop admission 重发原输入 |
| Delete | Rust lifecycle fence → native tombstone → Product 隐藏 → native purge → Product 删除 |

Delete 使用协议 6.2 的存储管理入口：在未绑定的原生进程中，用显式 runtimeSessionId 重放 delete prepare，保留原 token，不启动 Agent、Provider 或扩展，不读取 Product／native transcript。Rust 先退休执行 owner；待处理 operation/input 保留到原生清理成功后随 Product 删除。即使 receipt 已为 purged，Host 仍重试 purge，确保原生物理回收完成。未结算 fork/rewind 事务必须先由原 owner 结算，不能借删除丢弃工作区回退计划或另一个 Session 的发布状态；协调数据库损坏也不属于此入口的修复范围。

启动日志记录 handshake、extensions、native-create/resume/rebind、mutation-reconciliation、turn-reconciliation、configuration、ready 阶段；阶段名称只说明失败所在步骤，EOF 不作为根因判断。私聊 IM 的 DSH 恢复失败在返回错误／producer finalPayloads 中提供 `/new` 提示，沿用已有的显式 peer 换绑事务，不自动换绑、不删除旧历史。

root 文件恢复只覆盖 checkpoint 所治理的原生 Write/Edit，不回滚任意 Shell 或子 Agent 文件副作用。连续 rewind 复用不可变 checkpoint 与已提交 retained cuts，不复制第二份恢复记录。Fork 不继承源 Goal、置顶、Tag 或 registered-Agent origin。

Retry 使用原生 operation anchor 区分未接纳与已接纳：前者只移除产品未执行尾部；后者必须建立精确 native rewind（包含 genesis 边界），再截断产品历史。失败响应区分会话是否已提交、文件是否已恢复与重发是否已接纳。丢响应后读取权威 receipt，不用旧前端快照覆盖，不自动重复 mutation。

DSH recovery admission 当前按未结算 mutation 的种类限制 prepare；具体 journal 的幂等由 mutation ID 与 fingerprint 决定。不能声称 Runtime 已在入口保证“只有完全相同的请求才能再次 prepare”。Host 应继续恢复自己的稳定 intent。

## 11. 维护与验证入口

| 路径 | 职责 |
|---|---|
| `src/shared/integrated-runtimes/` | distribution、resolver、Release 选择与 effective identity |
| `contracts/myagents-dsh/` | 公共生成契约快照 |
| `scripts/integrated-runtimes/` | handoff 准备、校验与构建选择 |
| `src/server/integrated-runtimes/dsh/process-host.ts` | process/transport、握手与 reverse request |
| `src/server/integrated-runtimes/dsh/runtime.ts` | AgentRuntime、native history、事件与操作 |
| `src/server/integrated-runtimes/dsh/profile-compiler.ts` | Provider/model profile |
| `src/server/integrated-runtimes/dsh/extension-compiler.ts` | Product capability 编译 |
| `src/server/integrated-runtimes/dsh/host-ports.ts` | Host reverse port dispatcher |
| `src/server/integrated-runtimes/dsh/attachments.ts` | 输入/输出引用与 lease |
| `src/server/session-engine/` | adapter、root recovery、mutation 与产品 projection |
| `src/server/runtimes/external-session/` | 共享 queue/config/interaction/transcript owners |

默认 unit/integration 使用 fake model、隔离目录和 loopback fixture；覆盖握手与失配、generation retirement、admission uncertainty、恢复、权限、steer、附件与联合 mutation。真实 Provider/native smoke 必须显式执行，结果只证明对应 artifact、平台与模型。构建验证不代替真实桌面交互验收，也不在状态文档固化某次测试数量、源码 hash 或机器记录。

准备好本机 artifact 后，设置 `MYAGENTS_DSH_NATIVE_SMOKE=1`，可选 `MYAGENTS_DSH_NATIVE_SMOKE_RESOURCE_ROOT` 指向含 build selection 的 resources 根，再用内置 Node 运行 `node_modules/vitest/vitest.mjs run --config vitest.dsh-native.config.ts -t "history after"`。该定向 smoke 使用 loopback fake Provider，验证已有流式历史分别经正常 Stop／强制终止、进程重启、原生恢复与 prewarm 后仍能进入下一次模型输入，并验证损坏 native history 后的存储删除；不读取用户会话或真实 Provider 凭据，也不能证明未提供的故障状态已被修复。DeepSeek 保留正式端点与原生 adapter，通过仅转发到 loopback 的测试代理接入 fake Provider；测试机需提供支持 `req -addext` 的 `openssl`，临时证书仅由该测试子进程信任。专用配置同时加载该 artifact 的 effective lock 与 public contract，避免把源码快照与准备好的二进制混用。
