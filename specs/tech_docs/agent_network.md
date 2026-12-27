# AgentNet（跨设备 Agent 网络）

客户端实现位于 `src-tauri/src/agent_network/`、`src/server/agent-network/` 和 `src/renderer/features/agent-network/`。通用云端核心、协议源码及自部署归属 `hAcKlyc/MyAgents-Agenthub`（Apache-2.0）；官方部署由私有 `hAcKlyc/MyAgents_AgentNet` 基于固定产物组合，官方账号扩展仍归属 `MyAgents_space`。本文档说明当前客户端代码边界，不代表云端部署状态或跨设备验收结论。

## 状态归属与核心边界

| 事实 | 唯一数据源 / 负责模块 |
| --- | --- |
| 官方登录与 `sessionBindingId`；自部署账号范围 | 官方沿用 Rust Space connector 与 Space 账号服务；自部署由固定的 descriptor 与 Rust 连接生命周期管理 |
| 设备身份代次 | 当前网络的身份签发方；Rust 按连接校验并在内存中维护当前视图 |
| 稳定设备 ID、系统与默认主机名 | 本地 `device_identity` 模块 |
| 用户设置的网络设备显示名 | 网络侧 SQLite Durable Object 的设备记录；Rust 当前连接只读同步 |
| 本地工作区与 Agent 身份、路径、生命周期 | `resolvePersistedAgentWorkspaceRegistry`；不得借网络设置反向创建工作区 |
| 设备私钥、WSS 连接、内层 TLS、连接代次、传输内存配额 | Rust App `NetworkRegistry` 及各连接的 `AgentNetwork`，不归属 Tab 或 Session |
| 网络成员关系、Agent 启用与描述、CAS revision | 对应网络的 SQLite Durable Object |
| Session 创建、入队校验、排队、历史与终态 | 本地 Inbox、`SessionStore`、`SidecarManager` 与 `SessionEngine` |
| 页面展示与 `@` 输入草稿 | Renderer 只读视图；不持有云凭据、私钥或执行权限 |

### 入网、在线与设备名称

- **入网与在线分离**：设备是否入网、设备当前是否在线是两项独立事实。设备入网后默认关闭全部本地 Agent 暴露；退出网络会清空启用设置，重新入网后仍默认全关。离线设备仍可管理设置，但可调用目录仅展示当前可调用对象。未入网的来源设备也可以主动调用已开放的目标，并在当前连接内接收关联回程结果。
- **在线状态与暴露版本**：设备详情中的 `lastNetworkSeenAt` 取自网络 DO 的 ready、连接关闭及 Hibernation 自动响应事实，不得用账号名册的 `lastAccountSeenAt` 替代。Project 的 `agentNetworkExposureRevision` 由既有的归档配置入口持久化（UI 与 CLI 共用 `nextAgentNetworkExposureRevision`），取消归档时保留该代次；当目录中的 `exposureRevision` 大于旧代次时，DO 事务会关闭对应 mount，防止离线「归档 → 取消归档」被最终快照合并后意外重新暴露。工作区重命名不递增该代次，网络简介继续由网络设置保留。
- **设备页展示**：设备页默认折叠远端离线记录，本机与已连接设备始终展示；展开后可管理离线设备。设备名册以设备 ID 为主键，分组展示仅依赖当前连接状态。
- **设备重命名**：设备卡片与详情菜单共用「设备重命名」。同账号任意设备均可修改在线、离线或未入网设备的网络昵称；未设置时沿用账号名册的系统主机名，自定义昵称保存在设备记录的 `customName` 中，不被名册刷新覆盖。列表、可调用目录与 resolve 共用同一显示名，且昵称不影响设备/Agent/Session selector、成员/启用版本或既有路由权限。名称经首尾空白裁剪后须为单行文本，最长 160 个 UTF-16 单元（TS Schema、Rust 校验与共享 fixture 保持一致）。
- **重命名并发控制**：重命名沿既有的元数据请求、Rust 代理与 DO mutation receipt 事务提交，以用户看到的 `expectedName` 做并发比对；发生冲突时保留用户输入，待查看最新名称后由用户显式重试。写入结果不确定时只查询原 receipt，绝不自动重放。保存后通过 `settings` 失效事件唤醒连接端重读；本机 `policy::hydrate` 从设备列表提取名称填入当前连接快照供快速本地发现，不新增本地持久化或轮询。登出、断线或电源切换时清除内存名称，下次重连重新拉取。历史消息与已存引用快照不做回写。

## 多网络连接与自部署身份

### 实验开关与连接注册

设置 → 开发者模式中的「AgentNet 多网络（实验性）」由 `config.json` 的 `agentNetworkSelfhostDevGate` 控制（缺省或非 `true` 均视为关闭）。`NetworkRegistry` 在既有修改锁内读取最新磁盘配置决定有效连接，并向界面透传本地 `selfhostEnabled` 标志（非网络协议字段）：

- **关闭时**：仅保留官方连接与官方界面，停止所有自部署连接，阻止自部署的加入、选择、移除与直接调用；但保留已加入的配置、上次查看选择与系统凭据，不执行远端撤销。
- **重新开启时**：重建所有非 `removing` 状态的自部署连接并恢复上次选择；重建的连接代次必须严格高于停用前的实例（跨越电源事件同样如此），使迟到的旧交接自动失效。官方登录、连接与管理始终不受影响。

`registry.rs` 是 App 级连接管理方：官方入口恒定存在，自部署连接配置与当前查看选择写入 `config.json` 的 `agentNetworkConnections` / `agentNetworkSelectedConnection`（锁内重读磁盘后合并）。所有已加入的网络同时保持连接，标题下拉框仅切换查看视图。`account.rs` 分流官方登录适配器与自部署固定的 descriptor，不干扰 Space 登录和成员关系。每个自部署实例构成独立的共享信任域；同一本地 Agent、Session 与历史在跨网络间保持同一实体，仅逐网络单独配置开放开关。

Registry 递增的 revision 用于隔离迟到的拓扑与选择更新；单连接快照的 `authGeneration` 与 revision 用于隔离页面设置、目录读取和草稿。替换同一连接实例时从更高代次起步，防止旧保护逻辑误伤新连接。所有连接共享全局 `MemoryBudget` 与同一个 App 电源监听器：官方登出仅中断官方连接，系统睡眠/唤醒通知所有连接。

### 自部署加入与移除恢复

- **加入校验**：加入自部署网络时读取 HTTPS origin 的 descriptor，校验并固定 `service`、`environment`、`principal`、`network`、`root` 与 JWKS；后续身份兑换与 bootstrap 均须严格匹配该固定信任集。HTTP 重定向不携带密钥，实例或信任变化一律拒绝。设备登记密钥仅用于首次登记，不写入配置、不进入 Node 或 Renderer；私钥按系统凭据作用域持久化。已有活跃身份不可凭新密钥覆盖；被管理员撤销后可使用新密钥递增设备代次重新加入，丢失私钥须先撤销。
- **移除与断点恢复**：移除操作先持久化 `removing` 状态并停止该连接，再凭原私钥证明向远端发起撤销或受限结果查询。结果未知时保留人工重试入口，且应用重启后不再自动连接。确认远端撤销后，先将非敏感的 `revokedScope`（记录已确认撤销的代次）写入同一连接状态，再删除系统凭据与连接配置；本地清理失败可离线重试，删除凭据后不再依赖远端证明，不维护后台撤销队列。
- **重新登记边界**：重新登记前先持久化 `reenrolling` 阶段。若新代次已在远端提交但 ACK 或本地配置落盘失败，重试加入只能凭新代次私钥证明恢复；若此时改为重试移除，必须重新核实并撤销当前新代次，不能把旧代次的 `revokedScope` 当作整体已撤销。已接收的本地 Session 执行与其他网络状态相互独立。

### 跨网络发现与路由

`@` 提及与 `agent list` 并行查询所有活跃网络，返回各网络的 `networks[]` 上下文与完整性状态，以及携带 `connectionId` 和 `networkName` 的候选项：

- 健康网络的查询结果保留展示；本地条目仅按真实本机设备与 `localAgentId` 折叠去重，不同远端网络的 selector 绝不合并。
- 查询快照按其所属网络校验，不跟随当前页面下拉选择。
- CLI 支持 `agent list --network NAME_OR_CONNECTION_ID` 按网络筛选；`agent network-diagnose` 逐网络输出状态；分页 `cursor` 必须同时指定 `--network`。
- 完整 selector 决定来源路由，目标失败不做跨网络回退。
- 本地返回引用在原 `opId` / `returnRouteId` 上附加可选 `connectionId`（旧数据缺省仅指官方网络，自部署网络必须显式携带）。Node 的 watch 注册表比对包含该字段，确保 Rust 回程精准路由到对应连接；取消 watch 时附带读取时的连接代次，防止迟到取消误删新权限下的观察。

## 调用与回程

### 寻址、入站与权限

CLI 沿用统一的 `agent list/show` 与 `session list/search/get/state/start/send/watch` 命令。`src/shared/agentNetworkRouting.ts` 只负责区分本地 ID 与完整跨设备引用（`ma-agent:1:service:network:mount` / `ma-session:1:service:network:mount:localSession`）：本地调用走原本地链路，远端调用经「来源 Node → Rust Management API → App 连接器 → 中继 → 目标本地链路」。传输层严格禁止发送任意 Admin 路径、配置覆盖或远端文件路径。

Rust 来源入口通过协议层的 `SourceRequest::reference()` 按操作类型解析完整引用，再提取 Agent scope 交给连接注册表。`get/state/send/watch` 的 Session 引用不得直接交由 `AgentReference::parse` 解析，必须保留精确的 Session ID，待目标 mount 解析后再通过 `bind()` 组装最终业务请求。连接选择只消费 `service/network` 范围，不重新定义引用类型。

目标端执行入站调用的流程：

1. 由目标本地负责模块完成冷准备，在等待网络期间释放 Session 生命周期锁；
2. 获取当前授权 permit 后，在本机复核账号、连接、身份代次与有效期；
3. 校验通过后交给本地 Inbox 执行。

完成最后一步交接后请求进入在途状态，无法提供 Rust 与 Node 跨进程的原子撤销。`start` / `send` 返回真实的入队结果而非等待模型完成，明确区分「明确失败」「已接收」与 `unconfirmed`，且绝不自动重发。

### 跨设备 `session get`、状态与展示标签

- **`session get` 协议协商**：协议 1.4.0 的内层 TLS 按顺序协商 `myagents-agent/1+session-search`、`myagents-agent/1+session-get-blocks` 与 `myagents-agent/1`。首种支持 `session.search` 与 `get` 的 after、around、offset。新操作不能降级，缺少能力时返回 `NETWORK_UPGRADE_REQUIRED`。来源宿主仅将个人或受限权限类别传给对端，回传所需的完整范围留在本机 ReturnIntent。受限请求不能跨设备读取或向旧端委派。新目标拒绝无法核实的旧端内部读取。目标端在开放范围内检索并保留快照，来源端只包装目标句柄、恢复完整引用。目标端在数据提取和分页前锁定所选格式：新格式下设备间仅传输有序文本与顶层工具名，由来源端还原公开 JSON 的 `content`；允许兼容读取且未协商有序块时仅传输正文。中继控制消息、TLS 分帧与内存预算沿用现有协议。
- **`session state` 只读查询**：按需返回 `idle`、`running` 或 `waiting_user_action`。`SessionEngine` 根据真实执行状态及阻塞主 Agent 的工具/计划审批、必答提问计算状态；非阻塞异步问题、普通文本问句以及子 Agent 单独交互不构成整个 Session 的等待状态。Rust 无活跃 Sidecar 且持久化历史可见时返回 `idle`，尚未就绪或不可观测时返回查询错误，绝不为此启动 Sidecar 或模型。不支持远端审批、配置修改、中间状态推送或轮询；`idle` 也不等同于任务成功。
- **空闲 `watch` 回读**：目标已空闲时优先返回内存中的最新结果，缺失时回读目标 `SessionStore` 中最近一条助手回复。回执标明 `latest-session-result` 范围及来源（`live` / `history` / `none` / `unavailable`），历史记录保留自身时间戳与已知 `terminalStatus` / `turnId`，不借用其他轮次的终态，也不冒充某次请求的专属回答，且完整保留 `partial` / `stopped` / `error` 文本。V2 历史终态取自 `transcriptTurns` 对应 turn 的 `status`；消息封口不代表执行成功，`transcriptRecovery=unavailable` 不能误判为无回答。
- **跨设备来源标签与诊断**：跨设备内部 Agent 的初始请求通过 `VerifiedCaller.label` 携带 `Agent名称@来源设备名称`；Rust 来源入口按当前账号/网络/设备范围经元数据控制面读取网络显示名（含用户昵称），计入本次调用的 deadline 与代次。目标端 `start` / `send` 的 Inbox 与请求气泡直接使用该展示标签。CLI 参数与传输层始终使用完整稳定 selector，名称仅作展示；本地跨会话标签格式不变，历史数据不改写。`agent network-diagnose --json` 按需报告协议能力、设备 `appVersion` 与目录连接状态（`isLocal` 通过设备 ID 比较得出，读不到本机 ID 时为 `null`）；Schema 校验失败日志只记录字段路径。

### 断线恢复与回程去重

来源与目标的 return registry 由 Rust App 的连接实例持有，作用域为当前身份代次，不随单次 WebSocket 重连销毁：

- **15 分钟断线保留**：通过 `/v1/me/network` 能力与双方 `Hello` 协商 `return-resume-v1` 后，临时断线会保留原回程关联最多 15 分钟（重复重连不延长该中断窗口；正常在线的长耗时任务不计时）。未协商该能力的旧版本保持断线即关闭行为，但新客户端会明确报告回程失效。
- **目标端离线暂存与 30 分钟关闭意图**：目标端终态回调来自实际执行该轮次的 Session Sidecar 实例。Rust App 在既有字节预算内接收一次结果并最多保留 15 分钟，Sidecar 无需等待网络重连。若结果在离线期间过期，立即释放正文内存，仅在原回传槽位预算内保留最多 30 分钟的关闭控制意图，待重连后通知服务端关闭原关联，避免来源端空等。
- **重连校验与幂等收尾**：中继仅在 `relay_control` 中保存有界的身份、关联与期限元数据；`route.resume` 会重新核验双方当前授权、principal、设备、密钥、指纹与登录会话并递增 socket epoch。目标端须收到授权后的 route rebind ACK 才能发送加密业务事件。来源端验证完整 peer、epoch、Session、消息与 watch 后投递本地 Inbox，先落盘记录处理状态再回复 ACK；同一 `eventId + digest` 在重连后直接复用既有结论（含 `unconfirmed`），绝不重复注入，紧凑 receipt 保留 30 分钟。
- **独立生命周期与失效通知**：既有 Inbox 入队与 watch 注册在本地完成，不被底层 socket future 取消。过期或永久失效时向来源端发送本地 `network.return_unavailable` 事件，表明「自动回传不可用」而非「远端任务失败」。登出或身份变更会清理关联与暂存结果；App 退出或重启不保证恢复，不落盘 outbox，也不自动重放原 `start` / `send`。
- **同轮自动回传与 `watch` 合并**：本地 turn 完成入口会先协调自动回传与同一调用方/目标/轮次的 watch，共享一次本地 Inbox 投递 promise，失败不重复发第二条通知。网络侧同一实际轮次的自动回传与观察在来源端 `SourceReturns` 中按「已验证稳定 peer 身份 + 双方 Session + `turnId` + 原 Inbox `requestEventId`」共享一次 Inbox 入队处理（不按正文文本去重，各操作保留各自 event digest、receipt 与 ACK，且可跨同身份的临时重连保持）。不同请求、轮次或调用方相互独立；目标端多个观察回传并行处理，单项超时不阻塞其他项。外部 Runtime 与 DSH 的 Inbox 复用既有 operation queue，入队即算接收，原生分发的独立 promise 在不可逆接收时完成。
- **`watch` 绑定与精确取消**：`watch` 绑定目标适配器的真实执行 queue ID（Task / Goal 归属可为空），同一调用方/设备范围、目标和实际轮次合并为唯一 `watchId`，当前轮次结束仅完成该轮观察，后续排队请求不会冒充其结果。`session watches` 列出当前调用方的所有活跃本地/网络观察；`session unwatch <watchId>`（或显式 `--all`）只取消观察，不停止执行、不取消默认自动回传、不撤回已入队消息。网络观察由 App 身份作用域内的 `SourceReturns` 管理，关闭原 route 触发目标端精确清理；本地观察仍保留在目标端注册表，由 Rust 实时查询，不另建来源端副本。注册回执在途时也允许取消已有 route，来源端在 receipt TTL 内保留取消上下文以丢弃在途事件；目标端释放 route 上下文时同步失效注册任务的交接守卫。目标端管理入口 `/api/session-watch/manage` 与 `/api/session-watch/network-remove` 仅在 Session Sidecar 组合中注册并校验内部凭据（Global Sidecar 不持有 watch 注册表）。精确清理完成后同轮可重新建立观察，但取消回执不承诺跨进程目标清理已原子结束。
- **日志边界**：回程日志仅记录 `op` / `route` / `event` / `request` / `watch` / `turn` 关联 ID、阶段与规范化原因，绝不记录正文、名称或凭据。Node 侧的 `unconfirmed` 仅代表当前调用未确认最终送达，Rust 可能仍在恢复窗口内持有结果，最终 ACK 或过期以 App 日志为准。

## 身份、加密与资源

### 设备身份与凭据

Rust App 在本机生成 P-256 身份密钥，通过 ECDSA / SHA-256 签名证明私钥持有权。私钥仅存于操作系统凭据库（macOS Keychain、Windows Credential Manager、Linux Secret Service），运行时加载进 Rust 进程内存，绝不上传云端或传给 Renderer / Node，且不提供明文或文件降级。当前网络的身份签发方（官方 Space 或自部署实例）验证带公钥与签名的 CSR，签发设备 leaf 证书与 signed binding，将账号、设备与密钥代次绑定到证书指纹、SAN 及有效期。

外层为设备到云端的 HTTPS / WSS 连接，使用与设备公钥绑定的 DPoP 证明凭据归属：

- 官方接入凭据有效期不超过 Space 登录剩余有效期与 30 天上限；自部署凭据由固定实例签发，客户端按协议最大有效期校验，不依赖 Space 登录。
- 设备 leaf 证书有效 7 天，到期前 48 小时窗口按需续签。存在活跃回程时每约 6 小时（带随机抖动）执行一次检查，空闲时不轮询凭据或证书。
- 签发服务暂时不可用且现有 leaf 仍有效时保留当前连接；真实的撤销与过期绝不忽略。

### 端到端通道与消息路径

端到端加密（E2EE）的两个端点均为各自设备的 Rust App。内层基于 `rustls`（`ring` provider）实现标准 TLS 1.3 双向证书认证，校验完整证书链、有效期及双方当前网络签发的 signed binding、SAN 与指纹，禁用 0-RTT 与会话恢复。

长期身份私钥仅用于身份签名；每条内层连接通过临时 ECDHE 协商会话密钥，经 HKDF（SHA-256 / SHA-384）派生双向通信密钥（默认优先 X25519，同时支持 P-256 / P-384），密文采用 AES-256-GCM、AES-128-GCM 或 ChaCha20-Poly1305 加密并校验完整性。临时密钥销毁后具备前向保密性。

消息流转三阶段：

1. **握手建链**：来源端查询目标目录后由云端撮合设备间通道；双方通过中继完成内层 TLS 握手，并在加密通道内交换 `ChannelHello`，校验双方设备范围、channel ID 与连接代次；业务帧还要求递增序号，全部通过后才接收业务消息。
2. **密文封装**：来源 Node 将调用交给本机 Rust；Rust 编码完整 invocation 并经内层 TLS 加密，为密文分片附加 channel ID 后封装为外层 WSS 二进制帧。云端终止外层 WSS 后仅按通道与流控预算转发内层密文，不终止内层 TLS，也无通信密钥。
3. **解密与授权检查**：目标 Rust 校验并解密业务对象，按前文流程复核 permit 与本机权限后交给本地执行或读取入口。**解密成功不代表获得执行许可**。响应、事件与历史沿同一链路反向加密回传，仅两端本机交接处处理明文。

设备目录、设置和有界路由元数据不进入 E2EE，云端可见设备/通道关系、流量大小与时间戳；完整 invocation、response、event 与 history 属于内层加密保护范围，中继 Worker 不组装或保存业务正文、密文或离线消息。该保护仅覆盖设备间传输，不替代端点本地存储或调用模型 Provider 时的安全边界。官方身份信任 Space，自部署身份信任加入时固定的实例证书体系；签发密钥无法解密既有通信，但若签发体系沦陷可能伪造后续设备身份（当前未提供带外人工指纹核对）。关键实现见 [identity.rs](../../src-tauri/src/agent_network/identity.rs)、[crypto.rs](../../src-tauri/src/agent_network/crypto.rs)、[channel.rs](../../src-tauri/src/agent_network/channel.rs)。

### 协议校验、公钥缓存与资源预算

- **双层严格校验**：Resolve 响应先通过固定协议包的 `metadata-callableAgent` Schema 校验，再由 Rust `CallableAgent` 严格反序列化；两层均接受可选、可空的图标名（缺省兼容旧响应），图标不参与身份或授权判断。测试需使用真实 JSON 依次经过这两层再进入 `Calls::resolved`，确保协议字段与 Rust 类型不漂移；未知字段和非法图标类型/长度一律拒绝。
- **公钥缓存与并发合并**：`AccountVerifier` 克隆实例共享当前身份生命周期内的公钥与刷新时间；同一轮成功刷新合并并发等待，失败或取消不覆盖旧公钥。不同环境与账号实例不跨作用域复用；校验等待前后均复核 account binding，缓存不替代实时账号状态。
- **非阻塞内存预算与通道错误隔离**：`memory.rs::MemoryBudget` 是 App 级非阻塞字节配额，覆盖待发/排队请求与回调、并行读取、未消费执行结果以及 TLS 编解码组装。配额随实际字节动态增长，经 RAII 在取消、失败或交接时自动释放，不为小读取预占最大历史页。流控 credit 与业务接收相互独立；紧凑去重不持有正文；超限拒绝只作用于当前请求，不断开其他 Agent 的正常连接。同 pair 上的连续完整对象在 `rustls` writer 中有序发送，受 `receiveBytes` 与 `MemoryBudget` 约束（信用窗口仅限流 TLS 帧发送，不得把正常的第二个对象误判为故障）。终止性的 pair 写入/加密错误仅关闭该 pair 并清理其挂起调用，保留其他 pair 与有效回程，绝不重放原业务请求；已协商的终态结果按上述有界恢复规则补投。
- **连接退避、元数据写入结果与诊断日志**：
  - 中继可能向刚连接的设备广播变化。首轮 `hello.result` 前收到的 `change.available` 只做连接范围核对，初始目录与策略仍由握手后的全量同步获取。`ready.result` 确认目录序号，若此时策略已失效，须等当前策略读取成功才发布就绪。
  - 退避日志、连接页与 `myagents agent network-diagnose --json` 显示上次失败的阶段和错误码。断线时诊断读取当前连接快照，不要求目录已就绪。只保留当前账号的失败信息，不写入设备凭据或服务端错误正文。就绪后清除失败信息。
  - Rust 连接器维护连续连接失败退避，在连接就绪或遇到账号、电源边界时重置；429 / 503 的有效 `Retry-After` 仅作为后台重连等待下限，账号与电源变化可立即打断等待。业务读写各自独立处理失败，不因重连自动重放。
  - 元数据读取和连接快照本身不代表用户的保存操作已成功。元数据变更请求进入发送队列后，若发生超时或底层连接 future 中断，仅元数据写操作产生「结果不确定（uncertain）」状态；receipt 查询严格保持只读，绝不自动重放写请求。只有真实的 `authGeneration` 变化才会隔离旧账号作用域，单纯的传输层断线或电源切换不代表账号变更。连接恢复由现有连接 actor 的重连循环负责，Renderer 只展示对应状态，并将读重试与写 receipt 恢复分开处理。
  - Rust 外部 HTTP 请求统一通过 `network_diagnostics::RequestDiagnostic` 记录脱敏路由、阶段、错误分类、HTTP 状态码、耗时与安全 `requestId`；AgentNet 连接器在退避逻辑内汇总连续失败、等待与恢复摘要。空白或非 JSON 的 429 / 5xx 保留原始 HTTP 状态，成功响应的格式或 Schema 错误单独归类。

## 目录、`@` 与查询生命周期

### 持久目录同步与失效通知

本地工作区目录的唯一数据源是 `projects.json` 与 `config.json` 的身份注册表，Renderer 内存快照绝不直接作为上传来源：

- Renderer 的 `notifyConfigChanged` 除发送无载荷 DOM 事件外，同时向原生 `app:config-changed` 广播；Sidecar 的 `broadcastAppConfigChanged` 同步推送 SSE 并调用 Management API；SSE bridge 只刷新窗口，不反向重复发原生事件。网络 actor 监听既有 `Notify` 信号后重读磁盘注册表，离线时待下次重连重建目录，不新增轮询。
- Project 保存仅在目录相关字段（身份、名称、图标、路径、可见性、归档状态、`exposureRevision`）发生变更时触发通知；打开工作区、调整排序或修改模型偏好不会触发目录上传。Agent / Project 复合写入使用 `notification: 'deferred'`，待两份文件全部落盘后再统一发布。已落盘的写入不能因通知失败而回报为回滚，通知错误写入日志，后续重连自动从磁盘对齐。

### 目录发现与 `@` 面板行为

- **请求合并与隔离**：Renderer 只合并同一账号与连接快照 revision 下完全相同的在途目录读请求，完成或失败立即释放，不做长期缓存。新的 snapshot revision、账号代次、连接状态或写操作都会使旧请求失效，各调用方保持独立数据视图。
- **本地折叠与权限边界**：`discoverAgents` / `getAgentDiscovery` 复用本地身份注册表并合并 Rust 当前网络目录（CLI 保留完整本地注册表，紧凑 `@` 视图带明确预算和完整性标记）。只有同设备且同 `localAgentId` 的网络条目才能与本地条目折叠。目录条目与引用仅用于展示，不授予执行权限；远端目录仅传 Project 图标 ID，由 `WorkspaceIcon` 渲染。
- **`@` 首屏加载策略**：空关键词时并行查询 Agent 与 Record 想法，输入关键词后再纳入工作区文件（复用 `WorkspaceFileService` 与 Rust 遍历）。首屏并行请求共用一个 loading 状态，全部完成后一次呈现，最多等待 2 秒（非空搜索另带 150ms 防抖）。Agent 组先读取带当前账号上下文的本地结果再查云端，确保云端较慢时本地项仍可展示。超时后保留已获取的数据，未完成来源标为不完整/失败并支持手动重试；迟到的首屏响应直接丢弃。网络在线状态或目录更新不自动刷新已打开的面板，账号、工作区或关键词变更则会作废旧请求。分页游标绑定 scope、query 与 snapshot，明确区分分页、扫描截断、超预算与目录不可用。
- **提交校验与 `desktopQuery` 持久化**：消息正文保留完整 `@Agent-id:selector`，草稿快照仅存发现数据与账号代次，真正提交时由 `SessionEngine` 入口按同一业务目录重新校验（未知或旧账号引用降级为普通正文并提示重选，绝不按名称猜对象）。`composeQueryReminder` 将 Agent 信息与固定指引封装进单一前导 envelope，保留 Goal / 任务讨论 / 悬浮球主上下文，名称与简介一律作为已转义的非信任数据插入。`SessionMessage.desktopQuery` 保存可见正文与结构化上下文，供 builtin / 外部 Runtime 编解码、队列与重试共用（重试时重查目录，不从用户 XML 反向解析可信上下文）。启动页、失败恢复、取消排队和跨 Runtime fork 均复用同一快照，发送等待期间新起草的内容不被清空。

## 公共协议与仓库分发

协议包 `@myagents/agent-network-protocol` 统一定义 TypeScript 类型、引用编码、传输封装和资源预算，并生成 JSON Schema 与测试 fixtures 供 Rust 校验。协议版本独立于客户端与服务端产品版本，不包含 Cloudflare Worker、账号签发或 Agent 执行代码。

### 源码与消费入口

- **单一源码源头**：唯一可编辑源码位于 `MyAgents-Agenthub/packages/agent-network-protocol/`。客户端仓库不存放协议源码，所有协议变更必须先在 Agenthub 完成并重新打包，禁止手工修改包内 Schema。
- **客户端固定产物**：客户端提交 `vendor/agent-network-protocol/manifest.json` 及带摘要前缀的 `.tgz`，根 `package.json` 与锁文件固定引用该文件。清单记录包版本、SHA-256、源码归属、许可与来源 commit。
- **自动化校验**：`scripts/verify-agent-network-protocol.mjs` 在安装后、类型检查及 Web / Node bundle 构建前校验摘要与依赖指向；损坏或不匹配直接中止失败，绝不联网拉取服务端源码回退。
- **Rust 独立适配**：`src-tauri/agent-network-protocol/` 为本机类型与编解码适配层，其 `build.rs` 独立校验同一 `.tgz` 并将平面 JSON Schema 与 fixtures 展开到 Cargo `OUT_DIR`，构建不依赖 Node、私有仓库权限或已安装的 npm 包。产物更新时 Cargo 自动重建并清理旧展开文件，避免已移除的 Schema 借旧缓存蒙混过关。Rust 类型与 TS 契约通过包内 fixtures 对齐，不另写第二份 JSON Schema。
- **源仓库一致性**：Agenthub 在 `protocol:source` 检查中通过临时 `npm pack` 验证源码与已提交产物字节完全一致。

### 更新流程

1. 在 Agenthub 修改协议源码，重新生成 Schema 并通过类型与 fixture 检查，打包更新产物、清单、依赖与锁文件后提交。
2. 将已提交的 Agenthub 产物导入客户端 `vendor/agent-network-protocol/`，登记来源 commit 并更新根依赖与锁文件（不得修改包内定义或提交构建展开目录）。
3. 运行客户端产物校验、TS / Rust 一致性测试、受影响业务测试与构建，以及服务端源/产物校验。依据真实协议兼容性安排前后端部署顺序，不随客户端版本号机械升级，也不自动重放不确定调用。

打包、打标发布与显式导入命令以 Agenthub 的 `specs/RELEASE.md` 为准。常规客户端构建只消费仓库内已提交的协议包，完全独立于服务端源码和私有 AgentNet 仓库。

## Dev 环境

客户端可通过开发者设置选择构建时已烘焙的 Space dev 环境；`build.rs` 会注入对应的公开 AgentNet service ID，正式 release 构建仅携带生产配置。跨仓库部署与验证顺序见 [构建资源规范](build_resource_preparation.md#agentnet-部署身份) 和服务端发布指南。
