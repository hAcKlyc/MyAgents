# LLM Provider 架构

MyAgents 将“用户选择的 Provider / 模型”与“执行时如何获取凭据及构造网络传输”分离。具体 Provider 清单、模型表与默认 endpoint 以 `src/shared/config-types.ts` 及配置解析器为准，本文不复制易变的预设列表。

## 核心表示模型

### `ProviderRoute`

`ProviderRoute` 是可持久化的路由选择标识，记录 Provider ID、模型及订阅/供应商类型。Product Session 的元数据与配置快照只保存路由，不写入可执行密钥。

### `ProviderEnv`

`src/server/provider-types.ts::ProviderEnv` 是进程内为执行期生成的配置对象，包含：

- `providerId` / `providerName`；
- `baseUrl`、`apiKey`、`authType`；
- `apiProtocol`、OpenAI 上游接口格式与 token 上限；
- 模型别名；
- 托管凭据或代理管理端点的非敏感引用。

它仅供 Sidecar 当前执行、连通性探针、标题/视觉单次请求或 OpenAI Bridge 使用。新 Session 严禁将真实 API Key 写回会话元数据；旧字段 `providerEnvJson` 仅在兼容读取时处理并在对外摘要中脱敏移除。Agent / IM Channel 配置中的兼容副本不构成可编辑数据源，凭据始终以 `config.json` 为准。

逐模型 `conversationUpdates` 随 `ModelEntity` 持久化以声明传输能力：自动发现仅补齐预设缺失项，不覆盖已维护值；手工声明可覆盖，空对象表示显式关闭。各 Runtime 仅在自身 profile 编译入口消费支持的协议，不按供应商名称隐式开启。

### 运行时托管型 Provider（Runtime-backed）

`codex-sub` 在产品界面上表现为 Provider 选项，但底层执行实际由托管 Codex（`Managed Codex`）Runtime 承担，不能转为 `builtin` 的 `ProviderEnv`：

```text
Provider 选择: codex-sub
  -> ProviderExecutionIntent(runtime-backed)
  -> runtime=codex, source=managed-provider
  -> Session 创建时锁定执行身份
```

Agent / Channel 默认配置保留 Provider 选择，不将其与用户自装的 Codex CLI 配置混用；具体 Session 快照才携带完整的 `runtime / source / model`。

## 认证归属

| Provider 类型 | 凭据管理方 | 执行期解析方式 |
|---------------|------------|----------------|
| `anthropic-sub` | Claude Code 原生凭据存储 | 不设置第三方 base URL / Key，不设置宿主托管标记 |
| 普通 API Provider | `config.json` / Provider Key 存储 | 按 Provider 定义生成 `ProviderEnv` |
| `xai-sub` | Rust `GrokAuthManager` | `ProviderEnv` 仅带托管凭据引用；SDK Bridge 或 DSH Host 凭据端口按请求获取 bearer |
| `codex-sub` | 托管 Codex Runtime | 不进入 `builtin` `ProviderEnv` |

Subscription 仅表示产品计费模式，执行 Runtime 与凭据归属由 Provider 规范独立决定：官方 `anthropic-sub` 与 `anthropic-api` 仅走 Claude Agent SDK（`builtin`），`codex-sub` 走托管 Codex，符合兼容策略的通用 API Provider 可由 Claude Agent SDK 或 Integrated DSH 执行。新增订阅须明确归属 `sdk-native`、`host-managed-oauth` 或 `runtime-managed` 之一。

模型管理面板允许直接编辑内置预设模型：首次编辑仅将修改过的显示名、上下文窗口或输入模态保存到该供应商 `presetCustomModels` 对应条目的 `presetSettings` 中，未改字段继续继承预设与目录合并值，清空上下文覆盖即恢复继承。

## API Provider 路由与环境

### Token Dance 模型协议与账户接入

`tokendance` 属于普通 API Provider：

- **能力发现与逐模型路由**：公开目录的 `supported_protocols` 映射为 `ModelEntity.supportedProtocols` 并随 `presetCustomModels` 保存（不认识的协议保持空集合，不拿 Provider 默认值冒充兼容；自动刷新只补能力，不覆盖用户显示名、启用列表或首选）。`src/shared/provider-model-routing.ts::resolveProviderForModel` 是唯一逐模型路由函数，TokenDance 按 `Anthropic Messages → OpenAI Responses → OpenAI Chat Completions` 优先级生成不可变执行配置；Session、Task、IM、视觉、探针与前端推理选项共用同一纯函数。
- **PKCE 登录**：`src-tauri/src/tokendance.rs` 在应用内持有一次性随机 `127.0.0.1` 回调的 PKCE 授权。Key 经 `with_config_lock` 写入 `config.json` 并校验授权开始时的凭据版本，防止旧授权覆盖新账户；写盘失败可重试，版本冲突则作废并引导重新授权。最后一个设置面板关闭后保留等待 15 分钟，不跨重启恢复；原生事件不携带 Key。
- **归因头与余额/充值**：OAuth `app_url` 与请求头 `X-App-URL` 固定为 `https://myagents.io`（无尾斜杠），在 SDK child（`ANTHROPIC_CUSTOM_HEADERS`）、`provider-probe.ts`、OpenAI Bridge 与 Rust 账户/充值/目录请求中分别注入，不被旧大小写头覆盖也不污染其他 Provider。余额按账户原始微元返回（UI 保留两位小数展示），仅依据供应商返回的 `TokenDance-Recovery-Action` 引导重新授权、充值或管理额度。充值仅在当前面板生命周期内轮询，关闭即停止本地轮询（不代表远端订单已取消）。

### OpenCode Go 逐模型路由

`opencode-go` 的官网模型与唯一协议预设在 `src/shared/opencode-go.ts`；公开 `/zen/go/v1/models` 目录仅返回模型 ID，预设外模型须在 `ModelSettingsEditor` 手选 `executionProtocol` 后保存（手选值与目录 `supportedProtocols` 分离，优先于后续新增官方映射，冲突时在编辑器提示）。

执行仍走现有 SDK Anthropic 直连或 OpenAI Bridge 转换。SDK child 通过 `ANTHROPIC_CUSTOM_HEADERS` 与 `CLAUDE_AGENT_SDK_CLIENT_APP` 上报客户端身份；`x-opencode-session` 为 Product Session ID 的不透明稳定摘要（关联标题/视觉复用，探针用临时值，不写入元数据、日志或埋点）。三种协议互不试错，同一 SDK Query 内暂不支持显式跨协议子 Agent。

### SDK 子进程环境

`buildClaudeSessionEnv()` 每次基于干净基线构造子进程环境，切换 Provider 时显式设置或清空 `ANTHROPIC_BASE_URL`、`ANTHROPIC_API_KEY`、`ANTHROPIC_AUTH_TOKEN` 及模型别名，防止上一 Provider 变量泄漏。认证头严格由 Provider 的 `authType` 决定：

| `authType` | 环境变量语义 |
|------------|--------------|
| `api_key` | 仅设置 API Key |
| `auth_token` | 设置 bearer token，并阻止 SDK 回退读取旧 Key |
| `auth_token_clear_api_key` | 设置 bearer token 并显式清空 API Key |
| `both` | 同时设置两个变量（仅用于明确要求或兼容默认） |

模型别名同时作用于主 Query 与 SDK 子 Agent；上下文窗口、输出 token 参数、输入模态与显示名均从 Provider 注册表及发现目录动态解析。

## 订阅型 Provider 机制

### Anthropic 订阅（`anthropic-sub`）

复用 Claude Code 原生 OAuth 与系统钥匙串：不经 MyAgents `getOAuthToken` 注入、不重定向 `CLAUDE_CONFIG_DIR`、清空继承的第三方路由与认证变量，并跳过 `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST` 标记。MyAgents 仍管理 Session、权限、代理范围与工具面，但不接管 OAuth 刷新。

「退出」须明确提示会同步退出共用登录的本机 Claude Code CLI，并可能清除 Claude Code 保存的 MCP 登录与插件密钥。用户确认后，Global Sidecar 通过内置 Claude Code 执行 `auth logout`，与登录共用可执行文件和订阅环境。命令成功后在配置锁内清除 `anthropic-sub` 的验证记录、重算可用供应商并通知应用刷新。登录状态仍由 Claude Code 管理，应用或 CLI 重新登录后均可再次检测。

### Grok 订阅（`xai-sub`）

`src-tauri/src/grok_auth/` 的单例 `GrokAuthManager` 管理设备登录、原子凭据存储、刷新闸门、凭据版本与隔离（quarantine）：

- **Claude Agent SDK 路径**：`ProviderEnv` 仅带 `credentialSource`，OpenAI Bridge 每次向上游请求前向 Rust Management API 获取 bearer 与不透明凭据版本；首次 401 仅允许针对被拒版本强制刷新一次并以字节等价请求重试，重试仍 401 才隔离该版本；403（权限/区域/模型）与 429（限流/额度）不触发刷新；结束上报仅含状态与版本，不记录 bearer。
- **Integrated DSH 路径**：走 OpenAI Responses profile，每次经 Host 凭据端口向同一 Rust 管理方获取 bearer，不写入 profile、配置或环境变量。由于 DSH 通用 pi-ai 适配器无 Bridge 的 401 同轮回调，首次 401 直接按真实失败结束，不声称两条路径具备相同的同轮自动恢复能力。
- **验证提交**：单次连通性验证必须在完整 SDK / 转换器终态成功后才提交已验证状态，收到 2xx 响应头不等于成功，旧代次迟到失败不得污染新登录。

### 已下线的 Antigravity 订阅

保留 `antigravity-sub` 供旧配置和会话路由识别。该 ID 不再列入供应商目录，也不能注册为自定义供应商。旧账号文件、模型偏好和会话记录原样保留。旧订阅路由和带 `endpointSource` 的执行快照不可用于请求，避免误用本机 Claude 登录。历史仍归入第三方兼容族。用户可显式改选供应商，独立的 Antigravity CLI 继续由本机 CLI 管理登录和执行。

## OpenAI Bridge

OpenAI 协议 Provider 仍让 Claude Agent SDK 向 Sidecar 回环地址发送 Anthropic 格式请求：

```text
SDK 子进程
  -> /bridge/<opaque-token>/v1/messages
  -> Bridge 注册表按 token 定位该子进程的实时上游配置
  -> 转换为 Chat Completions 或 Responses 请求
  -> 按 Provider 代理策略与认证发起上游请求
  -> 将流式/结果转换回 Anthropic 协议返回给 SDK
```

每个 SDK 子进程分配独立 bridge token（活跃对话、探针、标题、视觉与子 Agent 互不共享全局“当前上游”），由创建者在 `finally` 注销，缺 token 一律拒绝。SDK 子进程到回环地址的代理剥离及 Bridge 出站代理选择（`getProxyForProviderUrl(providerId, url)`）遵循统一代理策略，详见 [代理配置架构](./proxy_config.md)。

### 缓存亲和性（Cache Affinity）

会话亲和性仅提供对话标识，不代表上游支持缓存扩展。`src/shared/provider-prompt-cache.ts` 按实际 endpoint 与归一化后的模型名独立判定 key 与显式断点能力（当前仅信任官方 OpenAI `/v1`，断点仅用于已核实模型族；第三方/代理/未知 endpoint 保持基础请求形状，不转译 Anthropic TTL）。单次探针、标题与视觉不启用会话亲和性。

若上游 400 / 422 明确归因于缓存字段或新增的 role/content 形状，分别允许一次 key 或断点降级并重译；兼容性观测按当次 bridge 实例及 `(Provider, endpoint, model, protocol)` 隔离，不建立全局永久黑名单。

### 超时、终态与 Responses 转换约定

- **超时与重试**：Bridge 对等待响应头设有限超时，进入流式正文后交由 SDK 回合、`AbortSignal` 与流协议控制，不设固定短总时长截断长回复。常规 401 / 403 / 429 / 5xx 不做通用重试（仅上述托管认证 401 恢复与缓存降级各有一次重试）。
- **Responses 终态一致性**：流式与非流式共用终态策略——仅 `completed` 允许映射为 `end_turn` / `tool_use`；无工具调用的 `incomplete(max_output_tokens)` 映射为 `max_tokens` 并保留终态 usage；`content_filter`、未知 incomplete 原因、截断的工具调用、`response.failed / error` 及无真实终态的 EOF（含空流）均按错误处理。收到真实终态后立即结束下游并释放上游连接。
- **Responses 请求形状**：SDK `disable_parallel_tool_use` 映射为 `parallel_tool_calls: false`；工具 schema 原样透传并显式设 `strict: false`；显式设 `store: false`（不使用 `previous_response_id` / `conversation`，不回放原生 reasoning item 或加密推理块）；工具返回图片作为 `function_call_output.output` 内容项发送（纯文本保持字符串，纯文本模型与 Chat Completions 沿用本地路径提示）。

## Session 切换与 history boundary

Provider 与模型属于 Session 配置。在已有 Session 中切换时：

1. 经 `SessionEngine` / `builtin` 配置入口校验并保存；
2. 若进程级环境变量或 Bridge 身份发生变化，重建当前 Query（不对旧子进程热改环境变量）；
3. 保持 Product Session ID 不变；
4. 是否复用原 SDK transcript 由 `src/shared/providerHistory.ts` 决定。

历史兼容族（history family）分为：Anthropic 直连、可移植第三方（Anthropic 协议与 OpenAI Bridge 均维持 Anthropic 形态 transcript）、运行时托管 `codex-sub`，以及确有隔离依据的特定 Provider / model / endpoint。前端通过 `src/renderer/utils/optionResolve.ts::toProviderHistoryEnv` 转为非敏感历史身份后再比较，转换时必须保留 `subscriptionAuth`（如 Grok 的声明 endpoint），避免误归入 Anthropic 直连；本地代理端口与凭据不参与比较。跨族切换必须在同一 Product Session 下开启新的执行谱系，禁止跨族直接 resume 旧原生历史。

## 兼容服务端工具（`server_tool_use`）

部分兼容 API 在流中返回 `server_tool_use`（可能将 `input` 编码为 JSON 字符串或附带装饰性文本）。`agent-session.ts` 负责将其与客户端 `tool_use` 分离建模，在完整输入到达时解析已知 JSON 字符串、仅按精确多标记过滤已知装饰包装（无法安全识别时保留原文），并维持正确的流索引、计数与界面展示，不将此类协议兼容逻辑散落到 UI 组件中。

## 自定义 Provider 与模型目录发现

- **创建草稿**：新建自定义 Provider 时，连接参数、可选 API Key、`ModelEntity[]` 与首选模型均暂存在设置表单草稿中；`CustomProviderDialog` 复用 `ModelManagementPanel` 的发现/手填/参数能力但不直接写盘，确认添加时经 `buildCustomProvider` 先保存 Key 再写入 Provider，保留完整能力元数据。
- **目录发现生命周期**：`useProviderModelDiscovery` 归属当前面板，仅在打开、连接身份（Provider ID、Base URL、`modelListUrl`、有效凭据/托管模式）或发现资格变化时触发，显式刷新由按钮发起；模型显示名、启用列表、首选或日志驱动的设置页重渲染不得触发重复请求（避免日志反过来形成请求循环）。普通面板与 Token Dance（公开目录不依赖 Key）共用该逻辑，仅复用当前组件在途请求而不做全局缓存；已提交的 Rust 单次 HTTP 由现有 15 秒超时结束。上游错误、未知结构或无有效模型 ID 的非空响应进入可重试错误态，不伪装为空列表。能力补全在 `ConfigProvider` 的配置锁内重读磁盘后执行，磁盘连接已变更时丢弃旧补全。
- **新增接入步骤**：在 Provider 注册表声明协议、认证类型、端点与模型能力 → 凭据留存配置存储不写 Session → OpenAI 协议走单子进程 Bridge → 缺别名由统一 resolver 按主模型补齐 → 探针复用同一认证、代理、超时与协议转换 → 埋点使用 Provider ID / 模型标识，日志绝不输出 Key 或 bearer。

## 验证清单

测试至少覆盖：

- `ProviderRoute` 与 `ProviderEnv` 转换，以及拒绝运行时托管 Provider 进入 `builtin` 路径；
- 四种 `authType` 的环境变量设置/清理及订阅模式旧变量清空；
- Anthropic 原生凭据归属与 Grok 托管 OAuth 凭据版本；
- OpenAI Bridge token 隔离、协议转换、响应头超时与终态语义；
- 401 单次刷新/隔离，以及 403 / 429 不触发刷新；
- 历史兼容族判定与 Query 重建、旧会话 `providerEnv` 脱敏、`server_tool_use` 精确兼容。
