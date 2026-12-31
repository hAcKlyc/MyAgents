# Integrated DSH 接入架构

> 本文说明 MyAgents 桌面客户端如何接入 MyAgents-dsh：进程与数据归属、构建与握手校验、配置、交互、历史恢复和联合变更。具体安装版本、RPC 方法签名与字段枚举以 Release 配置、effective lock、生成契约及源码为准。

## 1. 职责与进程边界

```text
Renderer / IM / Task / Goal / Inbox
  -> SessionEngine selector
  -> integrated adapter
  -> external-session 队列 / 配置 / 历史 / 交互模块
  -> DSH RuntimeProcessHost + generated client
  -> Session 专属 DSH 子进程
  -> 原生 Session / AgentLoop / 工具 / 子 Agent / Shell Jobs
```

| 关注点 | 负责模块 |
| --- | --- |
| Product Session、冻结 `runtimeBinding`、配置快照、UI 历史与列表 | Host `SessionStore` |
| Tab、Sidecar 进程代次、保活与删除互斥门禁 | Rust `SidecarManager` 及业务模块 |
| 产品消息接收、队列、交互卡片与展示同步 | `SessionEngine` 与 `external-session` |
| DSH 子进程生命周期、stdio 请求与反向端口（reverse ports） | `RuntimeProcessHost` |
| 原生 Session / Turn、模型上下文、工具、子 Agent、Shell Jobs | DSH Runtime |
| 原生 JSONL 持久化、locator、checkpoint 与变更回执 | DSH 原生持久化与 Product 协调模块 |
| Provider、凭据、代理、产品扩展与附件交付 | Host 既有模块（通过声明快照与反向端口提供） |

每个活跃 Product Session 最多对应一个 Session Sidecar，其 DSH adapter 连接单个 DSH 进程实例。DSH 不是全局常驻服务，不开启 TCP 监听；Renderer 不接触 DSH 原始协议帧，Rust 也不解析其内容。

## 2. Runtime 选择与冻结身份

正式发行版始终开放工作区 Runtime 选择。新工作区创建时写入 Agent 的 `runtimePreference`，默认 Claude Agent SDK，开发者可将后续工作区的初始值改为 DeepSeek Harness。历史工作区按[运行环境迁移规则](multi_agent_runtime.md#4-runtime-身份与来源)保留原有偏好。

Provider 约束优先于通用默认：官方 Anthropic 订阅/API 使用 Claude Agent SDK，`codex-sub` 使用托管 Codex（Managed Codex），其余 Provider 按声明的 API family 与模型能力解析，不得为选用 DSH 而将固定 Provider 伪装成普通 API。启动页与工作区设置展示 Agent 偏好；选用 Codex 订阅时由托管 Codex 管理模型与权限，调整内置 Runtime 仅更新基础偏好，切回普通 API 后按新偏好生效，操作顺序不影响最终结果。

Session 首次创建时将生效身份冻结到 `runtimeBinding`。已有 Session 始终沿用自身 binding 与配置快照，默认值或 Agent 设置改动不改写已有会话；未知 binding 仅支持只读历史，不得静默回退为 SDK。`integrated` 引擎类型不得落入 SDK 专属配置或入队分支。

桌面首轮的具体 `providerRoute` 由 `SessionEngine` 保存在消息 operation 配置快照中，并在原生启动时下发给 DSH（此时产品元数据尚未落盘，不能回查 Agent 模板猜测 Provider）；原生接收后的产品创建使用同一份快照写入 Provider、模型、权限与推理配置。已有 Session 的 Provider 读取与配置采纳复用 `resolveWorkspaceConfig`，缺失或无法唯一解析时明确报错，不借用 Agent 最新默认。外部 CLI Runtime 自行管理 Provider，不消费此路由配置。

## 3. 构建选择与协议握手

`src/shared/integrated-runtimes/dsh-release.json` 是正式包的版本选择来源。构建准备阶段读取四平台资产清单，校验归档、handoff、Runtime 与契约身份后派生本次 effective lock。仓库内提交的 `dsh-lock.json` 与静态生成契约仅作未准备状态下的编译快照，不能拿旧摘要拒绝本次已验证的选择。

打包 Dev 默认也走 Release；仅显式指定 `local` 时才消费本地绝对 handoff 路径。Vite、Sidecar esbuild 与 Rust `build.rs` 必须消费同一次构建选择。Release 校验覆盖整包 SHA-256 与关键身份清单，显式本地 handoff 使用公共 verifier 全量校验；运行时仅核对受信安装路径、必需文件与协议握手，不重复扫描整个清单。安装诊断单独读取身份清单上报版本、源码提交与摘要，不可读时返回 `dsh_identity_unavailable`（不影响运行校验）。

DSH 使用应用内置的单一 Node.js，不回退系统 Node。Node 版本由 `scripts/node-runtime.json` 管理，handoff 声明所需版本；构建脚本仅核对版本并用构建机 Node 做结构校验。详见 [构建资源准备](build_resource_preparation.md#integrated-dsh-构建来源) 与 [内置 Node](bundled_node.md#integrated-dsh)。

`contracts/myagents-dsh/public-contract.generated.ts` 及构建派生契约提供唯一的 wire 类型、校验器、方法清单与协议版本，Host 不手写第二份 schema，也不把「方法存在」当成能力已启用。

子进程启动顺序如下：

1. 解析受信安装目录、规范工作区路径与 Session 专属根目录；
2. 冻结 `executionEnvironment`、进程环境与进程代次标识；
3. 执行 `initialize` 校验协议版本、格式、profile 与能力集，发送 `initialized` 并读取 `runtime/status`；
4. 已有规范 UUID 的空闲目标（含历史会话）可停在此步完成 pre-warm，此时尚不绑定凭据、扩展或原生 Session；普通 `pending-*` 在首条用户输入接收时进入完整流程；
5. 首轮接收时读取最新 Provider 选择、编译配置、注册当前实例的反向端口处理器，安装扩展并执行原生 `create` / `resume`（存在未对账日志时主动走恢复流程）。

进程活跃与轮次活跃严格分离：pre-warm 建立的是空闲进程，不制造 running turn。传输或进程异常必须发送 `session_complete` 给共享生命周期模块以释放状态，不能只发 error 状态导致后续无法恢复。

原生 RPC 返回结构化 `session_recovery_required` 时，表明当前进程实例已被持久化层隔离，不能继续复用：ProcessHost 与传输故障一样回收该实例并经 `session_complete` 交回生命周期层，原请求按失败返回且不在 Host 自动重试；后续输入恢复同一原生 Session 并经既有 journal / receipt 对账，不自动换绑或清空历史。普通参数校验错误不回收进程，也不得通过解析错误文本替代结构化错误码。

进程诊断独立于业务历史对账：DSH adapter 绑定当前 Product Session 日志作用域，将脱敏后的 `stderr`、传输故障与每次子进程退出直接写入 `UnifiedLogger`（旧实例业务接收器停用后仍保留尾部日志）。`stderr` 在流关闭时刷出无换行尾段，单行超 16,384 字符仅输出省略提示以防截断凭据导致脱敏失效；退出日志分别记录原始 `code/signal` 与 Host 主动终止原因，Host 的终止尝试不等于原生自退出原因，EOF 也不代表原生历史已损坏。

<a id="4-数据与持久化"></a>
## 4. 数据与持久化

`dshSessionOwnedPaths()` 基于规范 Product Session ID 的稳定摘要派生独立目录：

```text
<app-data>/dsh-runtime/<session-identity-hash>/
  sessions/<generation-id>/.../*.jsonl.zstd
  persistence/coordination.sqlite
<app-data>/dsh-attachments/<session-identity-hash>/
```

- **协议格式与磁盘编码分层**：RPC 协议层（`initialize.sessionFormat` 与 `session/read.historyFormat`）声明的会话事件格式为 `dsh-session-events-v2`，用于前后端与 Runtime 之间的结构化事件交互和历史分页读取；底层磁盘持久化则由官方 DSH JSONL codec 负责，采用官方 V4 编码与 `*.jsonl.zstd` 目录布局。
- **`coordination.sqlite`**：每个 Runtime home 一份，只保存 locator、mutation journal、checkpoint 与文件修改前快照（preimage），不保存原生对话事件；进程内可选的派生查询索引可随时丢弃，不构成第二份历史数据源。
- **产品历史与原生历史分离**：Host 的 [SQLite 元数据](session_architecture.md#session-index)与正文用于列表、UI、搜索与产品恢复；两份历史通过明确身份与原生 receipt 对齐，不能互相替代。V2 后台落盘与恢复规则见 [`session_transcript_v2.md`](session_transcript_v2.md)。
- **版本边界**：Host 仅接入匹配当前生成契约的 DSH 进程；客户端不内置旧 DSH schema 迁移或自动清理开发数据的逻辑，旧开发数据在写入进程停止后手动清理。

## 5. 模型、凭据与网络

`profile-compiler.ts` 将 Host 的 Provider / 模型能力编译为声明式 model profile：通用接口按 Anthropic Messages、OpenAI Responses 与 Chat Completions 分流，官方 DeepSeek 走原生 adapter。模型能力、推理档位与子 Agent 可选集直接取自当前 Provider 目录，不另建静态白名单；不可表达的可选参数采用合法默认，不使基础模型失效。

自定义 OpenAI Chat Completions 服务可显式选择推理强度。已保存的模型目录声明 `supportedReasoningEfforts` 时，只提供 DSH 和模型共同支持的档位。未声明时可选 `low`、`medium`、`high`、`xhigh` 和 `max`，实际支持情况取决于上游。普通 `/models` 发现流程不会自动探测这些档位。选择「跟随服务商」后，下一轮省略 `reasoning_effort`。该能力不扩展到 Responses、Anthropic 或内置供应商。

DSH 按路由共享推理配置。切换档位只改变主模型的 profile revision，保留路由 ID 和 `system` 角色，以便在同一模型上回放历史推理内容。同模型子 Agent 复用主模型 profile，其他自定义 Chat Completions 子模型按网关使用独立的默认路由。

`ModelEntity.conversationUpdates` 是逐模型、逐传输协议的显式动态能力声明，compiler 仅透传本次已解析协议的声明（不跨品牌、相邻模型或协议补缺）。当允许历史内更新 system prompt 时，Anthropic 可声明工具增删、Chat Completions 仅可声明增工具、Responses 区分 `additional-tools` 与 `tool-search`；缺失保持原行为，非法组合在模型校验期拒绝，变更计入 profile revision。官方 DeepSeek flash 仍走既有原生精确路径。

Provider 凭据由 Host 既有配置或认证模块保管，每个模型请求通过 `host/credential/resolve` 动态获取当前凭据与有界 `providerNetwork`。密钥不进入 profile、Session、`argv` 或常规日志；已回收实例的凭据通道仅服务在途请求，待进程退出后释放。

代理分为两个作用域：模型请求遵循 Provider 代理策略，普通网络与 Shell 使用进程启动时冻结的通用代理快照。并发模型请求各自维护独立连接池，不修改全局 dispatcher；通用代理变更在空闲边界通过进程换代生效。

原生 `web_fetch` 走 Runtime 内置 HTTP 与内容转换链（含 PDF），`web_search` 消费已授权的 Host 搜索后端。直连使用系统 DNS 并校验固定解析结果，显式代理交由代理端解析；Web 请求在所有权限模式下均不按 hostname、端口或地址类别屏蔽 localhost、内网或 Fake-IP，HTTP(S) URL、TLS、审批与资源限制仍由各自模块把关，详见 [`proxy_config.md`](proxy_config.md)。

子进程环境变量采用白名单：PATH 以内置 Node 目录置顶并拼接应用工具目录与用户执行环境，仅透传必要的 OS、主目录、locale、临时目录与标准代理变量；内部 CLI 通过专用 token 注入，避免借 `process.env` 泄漏 Provider 或 MCP 密钥。

### WebSearch 约束

- **官方 DeepSeek WebSearch**：通过规范 Host 能力直接调用 `POST https://api.deepseek.com/v1/tools/search`（`count=8`、`need_content=false`），不再启动辅助模型轮次。域约束转为搜索语法并对返回 URL 二次过滤，含域约束的查询超过 128 Unicode 字符上限时明确要求缩短而非静默截断；按请求计费，不产生辅助 token 用量，失败不切换后端或绕过代理。
- **兼容搜索与部分失败处理**：兼容搜索响应及多查询聚合允许同时包含成功结果与失败项——Host 与 Runtime 保留已完成结果与真实引用并在 `answer` 中说明部分失败，仅当全部失败（或无任何完成项）时才整体报错，取消或超时排空在途请求后立即终止。已知上游业务错误码映射为清晰可读的诊断原因，未知业务码仅保留码值而不透传原始服务端错误正文；续页失败、超限或解析达到节点/深度/字节上限时保留已完成结果并写明省略提示，缺少可信计量时省略总 usage。

<a id="6-prompt-与扩展"></a>
## 6. Prompt 与扩展

完整扩展快照经 `DshAttachmentRegistry` 发布为不可变 JSON，`extension/replace` 仅传递摘要引用。Runtime 在进入扩展事务前通过绑定进程代次的 lease 校验大小、字节 SHA-256 与规范快照摘要并释放 lease，启动与热替换共用该路径，避免大体积技能正文塞入协议帧。stdio 与带凭据的远程 MCP 通过原生凭据环境变量名引用，真实密钥保留在 Host 反向端口侧。

托管浏览器在编译前由当前 Session Sidecar 转换为认证 HTTP MCP。启动、恢复和热替换沿用会话入口，按原生实例换代凭据，临时地址与 token 不写回产品配置。Rust 在实际操作时校验来源并分配 Worker。获取失败时仅报告该组件不可用。详见 [托管浏览器 Runtime 接入](managed_browser.md#runtime-接入与侧栏边界)。该能力要求 DSH 产物允许 Host 声明本地与内网 HTTP MCP，同时保留同 origin 凭据、禁止重定向与资源释放约束。

浏览器准备的恢复依赖配套 DSH 产物。两个产品预设各有 350 ms 的同步发现预算。慢连接在原生进程中继续准备，期间不发布浏览器工具。握手或目录失败后只释放对应候选。首个根轮次保留独立文件等工具，不等待第二次尝试。后续根轮次在已有扩展更新队列中复核当前代回执，对未修复的同一配置自动重新发现一次。准备成功仍需以新修订重新核验凭据、提交完整快照并回读目录。连续失败保留降级，配置变化后重新评估，避免每轮重建所有扩展。整个过程不重放已发出的工具或用户输入。

Host 以结构化 `DshSystemContextSnapshot` 投送 global / root 分段（具体 ID 与顺序见 [`system_prompt_architecture.md`](system_prompt_architecture.md)），字面保留 Markdown 正文；主项目指令由 DSH 原生插件按每层目录 `CLAUDE.md` → `AGENTS.override.md` → `AGENTS.md` 互斥加载，Host 只补充 `.claude/CLAUDE.md` 与 `.claude/rules/`。

Skills、Commands、MCP 与 Host tools 从同一次产品能力清单编译，与托管 Codex 共用 `product-extensions` 发现与分发器。当前 DSH 无 Agent 角色编译器，Agent descriptor 返回 `unsupported/implementation_batch_pending`，子 Agent 由 DSH 原生工具创建和管理。

DSH wire revision 在最终编译边界基于完整声明内容（含 Host tools、资源、Skill roots 与 MCP 启动配置）计算；缓存的进程内 MCP server 在热替换期间由新旧分发器共同持有单条 transport，待最后一方释放才关闭（失败候选不关闭旧连接）。组件身份以 `(kind, id)` 区分，单项损坏或不支持只排除该组件并上报诊断（缺省命令描述补为命令名，MCP 准备失败仅记录组件与阶段，不落盘敏感输出）；依赖 required system Skill 的轮次会严格校验精确能力。扩展变更在原生事务边界完成，以回读目录确认生效。

## 7. 权限、计划与问答

DSH 使用独立的三档产品权限模式：`approval-required`、`workspace-autonomous`、`full-autonomous`（前两项使用原生 `workspace-write` 沙箱，最后一项为 `danger-full-access`；受限 Shell 在无可用沙箱时拒绝执行）。权限变更先记为期望模式，当前运行中轮次保持初始快照，下一轮发送 `turn/start` 前经 `config/apply` 确认审批与沙箱策略生效，失败则阻止该轮次执行。

支持关联目录能力的 DSH Runtime 在 `initialize.executionEnvironment.workspace.additionalRoots` 接收已校验的关联目录并按 Session 注册写根（恢复与 Fork 沿用原快照，Windows 使用受限进程能力验证隔离）。

冷恢复严格区分是否存在未完成工作：当所有历史操作均已结束且原生 Inbox 无待处理输入时，允许在恢复后接纳新权限配置（不改写历史操作身份，策略不变则保留既有授权）；若仍有未完成操作或待处理输入，则必须沿用其持久化权限配置。

Root 与子 Agent 共享 Session 树内的精确授权与交互卡片，但每次调用绑定具体进程代次、operation、Agent 与 tool call，审批不泛化到其他工具或未来调用；等待用户响应不计入执行超时，执行截止时间从审批完成后起算。AskUser 与审批卡片均以真实响应回执完成确认：无效回答、传输失败或未收到确认时不清空卡片，迟到回执不关闭新请求。

Plan 为独立于权限模式的原生状态，由 Host 退出指令与 Agent 审阅请求按原生 Plan 协议交互，审阅直接读取实际 plan 文件，不伪造工具成功。需注意：原生沙箱仅覆盖支持该边界的本地工具，并不自动包裹整个 Runtime、外部 MCP、Host 反向工具或内部 CLI。

## 8. Turn、队列与输出

DSH 在 `SessionEngine` 与运行时身份上统一使用 `integrated`。Task 入队校验与原生启动共用已冻结的 Provider 路由与本地凭据校验：无效模型、禁用供应商、缺失 API key 或失效订阅返回 `configuration_failed`，代理与 OAuth 刷新在实际请求期处理。

所有入口的轮次均经 `SessionEngine`：在 `turn/start` 之前先保存产品输入与 operation 身份，以原生 receipt 确认输入消费，RPC 返回、HTTP queued 或进程 idle 均不代表终态。普通队列、同轮 `turn/followUp` 与 `force-start` 规则与外部 Runtime 一致（详见 [`multi_agent_runtime.md`](multi_agent_runtime.md) §6.2；冷恢复接管的 operation 不允许同轮 steer）。

实时事件按代次、序号与身份串行消费：精确重复幂等忽略，序号缺口、冲突或进程换代触发既有恢复；空 delta 推进位置但不生成正文；非 object 的工具入参仅在展示层包装，不修改原生参数。DSH 原生 Agent 目录同步至产品 Agent 树（个人任务按 Agent Session 读取，共享任务单独读取），中断只停止当前轮次，可延续子 Agent 收到新消息即可继续；Shell Jobs 归官方 Jobs / Shell 组件管理。后台 Tab 休眠时，adapter 从本次绑定的 durable head 起检查活跃轮次、子 Agent 与未结束 root Jobs（读取异常时保守保留进程）。

图片输出经 Runtime 图片注册表与绑定代次的 lease 进入共享 `ToolAttachment` 管道，不把字节塞入普通事件 JSON；Host 校验通过并提交后才登记读取 lease。历史保留原始图片引用，遇模型图片预算上限时可记录 `image/offload` 并在模型请求中使用占位文字，不永久改写历史。Provider 的 `server_tool_use` 独立有界展示，不走 Host 审批；可选 usage / latency 缺失时省略不填零；工具副作用成功与附件发布失败分开报告。

## 9. 冷恢复与原生历史

手动上下文压缩（`session/compact`）与 Fork / Rewind 共用 Session mutation lease 及原生会话恢复入口：冷启动或仅完成 transport 预热时先绑定原生会话，并在确认无恢复出的活跃轮次后才发送压缩请求。

`session/read` 分页读取器校验精确的 Session / 代次、head、hash、连续 cursor 与 `inheritedEventCount`；遇到 `cursor_stale` 或 `session_read_unstable` 时丢弃整轮结果从头重读（最多 3 轮、每轮上限 1,024 页），其余协议或哈希错误直接失败不重试。继承前缀只提供上下文而不拥有目标执行状态，启动仅恢复目标自有的 operation；嵌套 Fork 与跨继承前缀 Rewind 使用官方 inherited scope 构造器，不能仅靠拼接 JSONL 拼凑历史。

`pendingDshRootOperation` 与 `pendingDshRootInputs` 构成 Host 恢复日志：

- 原生未接收且产品正文未出现：撤销未发布的输入；
- 产品已保存、原生明确未接收：按精确输入身份重试；
- 原生活跃 operation：由单一恢复流程接管，后续派发与 `force-start` 须等待恢复完成；
- 已有终态 receipt：对账输出与真实结果，再清理恢复日志并推进队列。

失败或停止仍保留已生成的部分助手内容与真实失败/停止状态，绝不在回执不明时自动重发第二条 prompt。

## 10. Fork、Rewind、Retry 与 Delete

通用产品规则见 [Session §4.4](session_architecture.md#44-rewindforkretry-与-reload-anchor)。DSH 的联合变更由 `SessionEngine` adapter 结合 `pendingDshMutation`（记录意图、token、指纹与预期后置条件）与原生 receipt 协调：

| 操作 | DSH 原生与产品提交顺序 |
| --- | --- |
| Fork | 保存意图 → 原生 `prepare` → 保存 token → 隐藏产品目标与附件 → 原生 `commit` → 发布产品目标 |
| Rewind | 原生 `commit` 发布新代次与受治理文件恢复 → 产品历史对齐同一截断点 |
| Retry | 同一 mutation 作用域内先完成精确 Rewind，再按普通桌面输入重发 |
| Delete | Rust 生命周期门禁 → 原生 `tombstone` → 隐藏产品记录 → 原生 `purge` → 删除产品记录 |

如果原生 Rewind 在准备阶段发现文件已有其他改动并返回 `rolled_back`，只清除匹配该请求的产品意图，保留文件和对话，不提交截断或重发。冷启动对账完成后，复用原请求 ID 读取恢复好的绑定。即使首次绑定已就绪，也要以恢复后的历史长度为准，避免休眠判断漏掉新任务。未确认终态的传输错误仍保留意图。

关键差异与边界：

- **Delete 存储管理入口**：在未绑定原生进程中以显式 `runtimeSessionId` 重放 `delete prepare` 并复用原 token，不启动 Agent、Provider 或扩展，也不读取历史。Rust 先回收执行持有者，待原生清理成功后再随产品记录移除未落盘恢复日志；即使 receipt 已为 `purged` 仍重放 `purge` 以确保物理回收。存在未完成的 Fork / Rewind 事务时须先由原流程收尾，不能借删除丢弃回退状态；损坏的协调库不在该入口修复范围内。
- **文件恢复与继承边界**：文件回滚仅覆盖 checkpoint 治理的原生 `Write` / `Edit`，不回滚 Shell 或子 Agent 文件副作用；连续 Rewind 复用不可变 checkpoint。Fork 不继承源会话的 Goal、置顶、Tag 或 Registered Agent 来源。
- **Retry 边界**：新 root 输入的 operation 身份须先写入产品用户记录再落恢复日志；仅在同一原生 Session 精确查询确认未接收时直接截断产品记录，其余（含缺字段历史与继承前缀）统一走完整原生 Rewind 后重发。恢复期间按未完成 mutation 类型限制 `prepare`，具体幂等由 mutation ID 与指纹保障。
- **启动日志与私聊恢复提示**：启动日志分段记录 `handshake` / `extensions` / `native-create|resume|rebind` / `mutation-reconciliation` / `turn-reconciliation` / `configuration` / `ready`；私聊 IM 恢复失败时在错误反馈中提示用户使用 `/new` 显式换绑，不自动换绑或删历史。

## 11. 维护与验证入口

| 路径 | 职责 |
| --- | --- |
| `src/shared/integrated-runtimes/` | 发行策略、解析器、Release 选择与生效身份 |
| `contracts/myagents-dsh/` | 生成契约快照与 schema |
| `scripts/integrated-runtimes/` | handoff 准备、校验与构建选择脚本 |
| `src/server/integrated-runtimes/dsh/process-host.ts` | 子进程宿主、握手与反向请求 |
| `src/server/integrated-runtimes/dsh/runtime.ts` | `AgentRuntime` 实现、原生历史、事件与操作 |
| `src/server/integrated-runtimes/dsh/profile-compiler.ts` | Provider / 模型 profile 编译 |
| `src/server/integrated-runtimes/dsh/extension-compiler.ts` | 产品能力与扩展编译 |
| `src/server/integrated-runtimes/dsh/host-ports.ts` | Host 反向端口分发器 |
| `src/server/integrated-runtimes/dsh/attachments.ts` | 输入/输出引用与 lease 管理 |
| `src/server/session-engine/` | adapter、恢复对账、联合变更与产品同步 |
| `src/server/runtimes/external-session/` | 共享队列、配置、交互与历史模块 |

默认单元与集成测试使用 fake model、临时目录与本地 loopback 服务，覆盖握手校验、进程回收、回执不明、恢复、权限、steer、附件与联合变更。定向原生 smoke 测试可在准备好本机产物后执行：

```bash
MYAGENTS_DSH_NATIVE_SMOKE=1 \
  node_modules/vitest/vitest.mjs run --config vitest.dsh-native.config.ts -t "history after"
```

可通过 `MYAGENTS_DSH_NATIVE_SMOKE_RESOURCE_ROOT` 指定包含构建选择的 resources 根目录（测试使用 loopback fake Provider 与临时证书验证流式历史在 Stop、强杀、重启、恢复、pre-warm 后的连续性及损坏历史删除，不依赖真实用户数据或密钥；专用配置同步加载产物自身的 effective lock 与契约）。
