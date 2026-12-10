# 代理配置架构

MyAgents 的代理并非进程级全局开关，而是按网络请求的业务归属分类生效。本文定义代理配置范围、三基线模型、各语言层辅助函数与热更新生命周期；Provider 的认证与模型路由详见 [`third_party_providers.md`](./third_party_providers.md)。

## 配置结构与范围归一化

`config.json.proxySettings` 的类型定义位于 `src/shared/config-types.ts`：

```json
{
  "enabled": true,
  "protocol": "http",
  "host": "127.0.0.1",
  "port": 7890,
  "scope": {
    "mode": "custom",
    "generalRequests": true,
    "providerIds": ["anthropic-sub"],
    "runtimeIds": ["codex"]
  }
}
```

- `protocol` 仅接受 `http`、`https`、`socks5`；
- `mode: "all"` 表示通用请求、全部 Provider 与全部系统 CLI Runtime 均使用应用代理；
- `mode: "custom"` 按 `generalRequests`、`providerIds` 与 `runtimeIds` 分别控制；
- 关闭代理或未被选中的类别沿用继承的系统/父进程网络基线（不等于强制直连，TUN / VPN 与系统代理仍正常生效）。

兼容性与持久化约束：

- **旧配置迁移**：读取旧版 `custom` 范围时，缺 `generalRequests` 默认视为 `true`；同时缺 `generalRequests` 与 `runtimeIds` 且 `providerIds` 为空时归一为 `all`；仅缺 `runtimeIds` 时，三个系统 CLI 沿用原有 `generalRequests` 选择（编辑范围后独立保存，空数组表示全不选）。
- **不裁剪隐藏项**：`providerIds` 是用户的持久化选择，不是当前界面可见列表的缓存。`normalizeProxyScope` 仅整理字段与去重，界面挂载、CLIProxy 轮询或平台功能隐藏均不得删减或自动写回 `scope`；仅在用户真正删除自定义 Provider 时移除对应 ID。
- **范围弹窗编辑**：弹窗打开时锁定本次可编辑目录；全选/取消全选仅作用于当前可见项，保存经 `patchProxySettings(partial, editableScopeProviderIds)` 在配置锁内保留不可编辑项的最新磁盘状态（包括从 `all` 切到 `custom` 时仍存在的隐藏内置 Provider）。自定义模式下即便勾满当前项仍保持 `custom`，仅显式选择“全部”时保存 `all`。

## 请求归属模型

```text
config.json proxySettings
       |
       +-- 通用请求 (general)
       |     应用更新、资源/运行时下载、模型元数据、通用 MyAgents HTTP、Plugin Bridge、DSH Shell / 原生 web_fetch
       |
       +-- 系统 CLI (runtimeId)
       |     Claude Code CLI、Codex CLI、Antigravity CLI 的发现与会话
       |
       +-- 模型供应商 (providerId)
             Claude Agent SDK、OpenAI Bridge 上游、连通性探针、托管/运行时绑定 Provider 进程
```

请求归类依据拥有该请求的产品状态与生命周期，而非目标主机名。不透明的 SDK / Runtime 子进程内部代发的远程 MCP 或工具流量无法按包拆分；当前不声称代理 WebView、系统浏览器或任意第三方子流量。

## Localhost 永远直连

Renderer 与 Sidecar 控制面、Rust 到 Sidecar、IPC 及所有内部回环 HTTP 必须绕过代理。Rust 调用统一使用 `crate::local_http`，禁止在调用点裸建普通 `reqwest::Client`。

`NO_PROXY` / `no_proxy` 至少合并 `localhost`、`127.0.0.1` 与 `::1`；IPv6 解析器须接受合法回环 URL / host 形态，不将带方括号的 URL 文本直接作为 host 存入匹配器。

## Rust 代理辅助函数

`src-tauri/src/proxy_config.rs` 统一管理 Rust 侧范围判定、HTTP 客户端与子进程注入：

| 场景 | 入口函数 |
|------|----------|
| 通用 reqwest 客户端 | `build_client_with_proxy` |
| Provider reqwest 客户端 | `build_client_with_proxy_for_provider`（及 blocking 版本） |
| 通用子进程 | `apply_to_subprocess` |
| Provider 子进程 | `apply_to_subprocess_for_provider` |
| 本地回环 | `crate::local_http` |

`read_proxy_settings()` 仅判断应用代理配置本身是否有效，不能替代按类别判定（例如 `generalRequests=false` 时某 Provider 仍可能选中代理）。向子进程注入应用代理时，同步保存覆盖前的继承代理快照并标记 `MYAGENTS_PROXY_INJECTED`；未启用应用代理时保留继承代理变量（含 `ALL_PROXY`）并仅追加 localhost 排除项。

## Node.js 三基线与各路径接入

`src/server/proxy-state.ts` 同时维护三份基线：

1. 不可变 `inheritedProxySnapshot`：进入 MyAgents 代理叠加前的原始代理环境；
2. 应用代理叠加层（app-proxy overlay）：当前应用代理 URL（SOCKS5 时指向本地 HTTP 桥接地址）；
3. `process.env`：当前通用请求的有效基线。

为 Provider 或系统 CLI 构造环境时，命中代理则取应用叠加层，未命中则取不可变 `inheritedProxySnapshot`，严禁从已被通用策略改写的 `process.env` 反推。

- **通用 HTTP**：Node 通用请求必须经 `fetchWithGeneralProxy()`（需取消或超时用 `cancellableFetch()`），由固定版本 dispatcher 承载并在基线变更后回收旧连接池；裸 `fetch` 不保证读取 `HTTP_PROXY`。
- **Provider 路径**：子进程统一调用 `applyProviderProxyPolicyToEnv(env, providerId)`，直接 HTTP 请求（Bridge 上游、探针等）统一调用 `getProxyForProviderUrl(providerId, url)`。`anthropic-sub` 的代理归属不改变其 Claude Code 原生 OAuth 归属。OpenAI 协议的 SDK 子进程仅连接 Sidecar 回环地址，因此 `buildClaudeSessionEnv()` 必须剥离该子进程的所有代理变量，再由 Bridge handler 按 bridge token 反查 `providerId` 并通过 Provider 代理策略访问真实上游。
- **CLIProxy 订阅供应商**：[托管 CLIProxy](./managed_cliproxy.md) 启用时，其 Google 上游由 Rust `apply_to_subprocess_for_provider(..., "antigravity-sub")` 选择 Provider 范围，组件资源下载走通用范围；Go 环境仅在缺少 HTTP/HTTPS 配置时透传继承的 `ALL_PROXY` 并保留 `NO_PROXY`，SDK 与 Rust 管理面均走回环直连。
- **Integrated DSH**：
  - **模型请求**：通过 `host/credential/resolve` 返回请求级 `providerNetwork`，由 `getProviderRequestProxyPolicy(providerId)` 生成（与 `applyProviderProxyPolicyToEnv` 共用不可变继承基线 / 应用叠加层决策，不从 `process.env` 反推）。代理认证 URL 仅存于当次请求生命周期，不写入 profile、Session 或日志；并发请求互不覆盖全局 dispatcher。构建交付与协议版本见 [Integrated DSH 构建来源](./build_resource_preparation.md#integrated-dsh-构建来源)。
  - **Shell 与 Web**：DSH Shell 归属通用请求，创建子进程时由 `getGeneralProxyEnvironment()` 传给 `buildDshChildEnvironment()`，仅注入标准大小写 `HTTP_PROXY / HTTPS_PROXY / ALL_PROXY / NO_PROXY` 并纳入受控环境（主 Agent 与子 Agent 共用，不使用模型 Provider 代理，也不受外部 CLI 的 `envPolicy` 影响）。Host 侧 `WebFetch` 走通用代理、Provider 工具/搜索走 Provider 代理，模型可见原生 `web_fetch` 由 Runtime 内 `ProductSafeHttpClient` 消费启动时冻结的通用代理快照；两条 Web 路径直连时走 OS DNS 解析并固定有效地址（显式代理时由代理解析 DNS），均允许 localhost、私网、Fake-IP 与自定义端口，保留 HTTP(S)/无 userinfo、TLS、重定向与资源上限。注意 OS DNS 查询不可中断，超时或取消后不再发 HTTP，但并发槽待查询结束后清理。
- **Plugin Bridge 例外**：因社区插件无法强制改用 helper，Bridge 在加载插件前将通用 dispatcher 安装为进程全局 fetch / dispatcher，并在渠道重启替换时重建。

## 本地 SOCKS5 桥接

多数 SDK 与子进程仅稳定支持 HTTP 代理。当配置为 `socks5` 时，Sidecar 在本地启动稳定的 HTTP-to-SOCKS5 桥接：

- 依据完整当前配置初始化，不从通用环境变量反推；
- 通用请求、Provider 与系统 CLI 各自独立决定是否指向该桥接（`generalRequests=false` 但有 Provider 或系统 CLI 选中时桥接仍保持运行，仅不写入通用环境）；
- 上游代理地址变更后，新连接切换至新目标，存量隧道自然排空；无任何消费者时停止接收新连接而不强断活跃隧道，并用代次围栏丢弃旧配置回调。

## 外部 CLI Runtime 的 `envPolicy`

Claude Code CLI、Codex CLI 与 Antigravity CLI 可在 Agent 配置中选择环境策略（由 `src/server/runtimes/env-utils.ts::resolveAgentEnvPolicy()` 校验，未知值安全回退至 `myagents` 并记告警）：

| 值 | 语义 |
|----|------|
| `myagents` | 按对应 CLI 在 `runtimeIds` 中的勾选决定使用应用代理或继承基线 |
| `terminal` | 清除 Sidecar 代理变量，恢复登录 Shell 探测到的代理环境（未探测到时无显式代理，仍可走 TUN/VPN） |

Rust 登录 Shell 探测仅采集 `PATH` 与大小写 `HTTP_PROXY / HTTPS_PROXY / ALL_PROXY / NO_PROXY`（以随机标识与 NUL 分隔区分空串、多行与未设置），Sidecar 启动读取后立即删除传输变量，代理值不入日志（Windows 直接沿用继承 `PATH` 并跳过登录 Shell 探测）。已打开的用户 Terminal PTY 保留启动时环境，新开 Terminal 采用新策略。

## 配置热更新生命周期

- 设置修改在 Rust 配置写锁内落盘 `config.json`；
- 活跃 Global 与 Session Sidecar 均经 `/api/proxy/set`（公共路由）接收热更新，后续通用请求与新启动的 Provider 子进程立即采用新策略；
- 系统 CLI 与 DSH Shell 代理快照绑定进程实例：策略变化后空闲时释放旧进程，进行中的回合结束后生效（回合内 `A → B → A` 自动撤销重启）；托管 Codex 始终按 `codex-sub` 的 Provider 范围执行；
- Plugin Bridge 与 IM Channel 在各自互斥锁保护的安全空闲边界重建，连续变更自动合并至最新磁盘状态；
- 代理变更不得打断已打开的 PTY，也不得篡改正在执行的回合环境。

## 安全例外与资源下载时限

### 安全例外

- **用户提供的 Raw ZIP URL**：公网地址校验后走 DNS-pinned 直连 dispatcher，既不用应用代理也不用继承代理，防止代理侧重解析引发 SSRF / DNS rebinding。
- **应用自有浏览器资源下载**：仅访问签名版本锁中的精确 HTTPS URL、禁止重定向并校验大小与 SHA-256；仅在传输层故障时允许对同一锁定 URL 做一次受限直连重试，确定性 HTTP 错误不伪装为代理故障。

### 资源下载时限

网络选路与下载时限解耦管理：

- **应用内组件与更新包**：托管 Codex、Chromium、CLIProxy、语音模型包与更新包的单次下载时限统一为 **30 分钟**（Rust 共用 `resource_download::RESOURCE_DOWNLOAD_TIMEOUT`，连接建立仍保留短超时；更新检查保持 15 秒并由返回的 `Update.timeout` 单独指定下载预算）。
- **Skill / Plugin ZIP**：GitHub / raw ZIP Skill、共用下载器的 Claude Plugin 以及 Space Skill ZIP 每个候选包（含重定向与正文）时限为 **10 分钟**。外层等待需覆盖顺序尝试（如 GitHub 默认分支 `main → master` 允许两份预算加 30 秒处理时间，CLI `skill add` 覆盖先探测后提交两次请求）。Node 下载、Admin 自调用与 CLI 同步放宽单次请求的 Undici 响应头/正文计时，避免默认 5 分钟提前中断，不修改共享连接池默认值。托管 Codex 的持久下载状态过期时间同样覆盖清单与归档各自的回退窗口。
- setup / build 的 30 分钟、最多 5 次重试属于构建期独立策略，见 [构建资源准备](./build_resource_preparation.md#下载时限重试与原始缓存)。

## 验证与排查

回归测试覆盖：`all / custom` 与旧范围归一化、通用与 Provider 叠加/继承组合、HTTP/HTTPS/ALL_PROXY 选择及 localhost/IPv6 直连、SOCKS5 桥接生命周期、OpenAI Bridge 回环剥离与上游策略、外部 `envPolicy` 校验、配置热传播与 PTY 不变性、Raw ZIP DNS-pinned 直连安全例外。

排查时检索统一日志中的 `owner=general` / `owner=provider` 以及 `path=myagents-proxy` / `path=inherited`，避免只检查单个进程环境变量。
