# 托管 CLIProxy 组件

当前构建通过 `src/shared/managed-cliproxy-available.json` 暂停 `antigravity-sub` 订阅供应商（设置页、模型目录与执行校验共用该构建开关）。暂停期间 Rust 跳过 CLIProxy 初始化与预热，仅在组件安装与运行目录范围内清理历史残留进程，保留已有账号与会话。下文说明该供应商启用时的完整机制；独立的 Antigravity CLI Runtime 使用自身的登录与执行入口。

`antigravity-sub` 基于 Rust 托管的原版 CLIProxy Anthropic 接口，可由 Claude Agent SDK（`builtin`）或 Integrated DSH 直接调用，不经过 OpenAI Bridge。随包基线锁定在 `src/shared/managed-cliproxy-source.json`，线上更新按最低客户端版本匹配，独立于客户端发版；组件完整性、版本策略与模型目录彼此独立，MyAgents 不维护模型白名单，也不以模型对话请求验证登录。

## 职责分工与数据流

```text
Renderer 设置操作 → Tauri 命令 → Rust CliProxyManager
                                  ├─ active / candidate CLIProxy 进程树
                                  ├─ account-state / component-state
                                  └─ 临时 localhost OAuth 回调中继

Session / Task / Goal / Channel 的 SDK Query 或 DSH 模型请求；SDK 标题/视觉单次调用
  → prepareProviderBinding(non-secret endpointSource)
  → Rust Management API（校验精确 Sidecar 进程代次）
  → 仅限本次执行的临时绑定 + 原生模型元数据
  → Claude Agent SDK / DSH → CLIProxy /v1/messages → Antigravity
```

- **Rust `CliProxyManager`**：负责账号目录登记、正式/候选指针、组件版本选择、子进程树与执行租约（lease）。原版 CLIProxy 独占 OAuth state、token 文件与刷新逻辑；MyAgents 不读取完整 token 文件、不强制刷新、不自行交换 Google 授权码，仅校验并转交浏览器回调。
- **配置与执行隔离**：`config.json` 仅保存用户模型首选、启用列表、别名与 Rust 同步的账号可用状态。Session 快照锁定 Provider 路由；端口、模型 Key、进程实例代次与原生模型元数据仅驻留执行进程内存，不写入 Renderer、Session、Task 或日志（管理 Key 不离开 Rust / CLIProxy 边界）。`providerHistory` 使用稳定的托管 Provider 标识，临时端口变动不视为切换 Provider。
- **目录与别名**：模型目录刷新时仅追加新模型，尊重用户删除与自定义显示名，并按原生元数据更新能力字段（缺元数据不隐藏或阻止调用）。未配置别名时默认解析到主模型，保留用户为子 Agent 指定的模型与别名。SDK 请求经 `cliproxySdkSystemPrompt` 统一使用 `claude_code` preset 与非空任务 append，不改写 HTTP 层载荷。
- **代理与热替换**：Provider 代理变更经 `cmd_propagate_proxy` 通知 Rust；执行前校验运行实例环境与磁盘策略是否一致，不一致则通过组件排空与实例替换生效。账号断开优先停止消费者再获取实例锁，避免被长任务更新阻塞；应用安装更新复用可释放的 update gate，仅真正退出应用时才设置永久停机信号。

## 账号与进程生命周期

### 授权与切换

单账号同时持有至多一个 `active` 与一个隔离的 `candidate` 目录（先登记目录再启进程，未确认停止前不得丢弃句柄并复用同一 `auth-dir`）。登录流程依次为：

1. 抢占绑定 `localhost:51121` 回调端口 → 向原版请求授权 URL → 拉起系统浏览器授权；
2. 转发单次回调 → 按精确 `state` 轮询授权结果 → 读取原版账号摘要确认已落盘且未禁用 → 写入 `authorizedAt` 并原子将 `candidate` 切换为 `active`（同步 `providerVerifyStatus.valid`），无需发起模型测试请求；
3. 拉取模型目录（目录拉取失败保留已登录态）。

- 取消候选仅清理候选目录，断开连接覆盖全部已登记目录；两者均先持久化删除意图，再停进程并删目录（写意图失败不返回成功，`retry_cleanup` 仅重试已有删除目标，不误杀外部 CLIProxy 进程）。
- 同一供应商内切换模型直接复用当前 `active` 进程与账号目录，仅重建 SDK Query / 租约；仅在组件升级、代理变更、账号替换或故障恢复时更换应用级进程。
- 组件版本、检查更新与更新失败均不暴露 UI 入口，仅记录脱敏日志；关闭登录弹窗不取消后台授权，显式点击取消才清理候选。

### 绑定获取、预热与停用

- **异步解耦**：绑定获取由 Rust Manager 独立异步任务执行，HTTP 请求仅等待结果。客户端因切模型或超时取消 HTTP 时，不中断组件启动的健康检查、失败清理与指针提交；无人认领的新租约由 Manager 立即回收。启动失败同样走完进程清理，不残留孤儿进程。
- **启动预热**：后台初始化完成后仅为已登录账号预热 CLIProxy；业务请求、连接账号与显式刷新先等待初始化完成（已就绪时不阻塞在账号锁上）。其他 Provider 不经过该分支也不受其故障影响。会话预热连续失败达上限后，队列恢复不重置失败预算，待用户重新发送或显式修改配置才开启新上下文。
- **状态存储错误区分**：状态 JSON 解码失败返回 `state_format`（区别于文件 IO 的 `storage`），日志仅记文件名、解码类别与行列号，禁止以空状态静默覆盖损坏或验签失败的存储。
- **消费者排空**：正常升级或替换账号时，Rust 向持有租约的精确 Sidecar 进程代次调用 `/api/cliproxy/control`（Global 与 Session 均开放）：进行中的回合结束后释放租约，空闲 Query 保存 resume 后退出；断开停用经 `SessionEngine` 停掉持久 Query 并取消辅助请求的 `AbortController`。Sidecar 进程退出时立即回收其全部租约。

## 原版接口约束

所有管理接口仅在 `src-tauri/src/cliproxy/client.rs` 封装，禁止透传任意管理 API：

| 用途 | 原版接口 |
|------|----------|
| 本地健康检查 | `GET /healthz` |
| 创建授权链接 | `GET /v0/management/antigravity-auth-url`（省略 `is_webui`） |
| 提交回调 | `POST /v0/management/oauth-callback` |
| 查询 / 取消授权 | `GET /v0/management/get-auth-status?state=...`、`DELETE /v0/management/oauth-session?state=...` |
| 账号摘要 | `GET /v0/management/auth-files` |
| 模型目录与元数据 | `GET /v0/management/auth-files/models?name=...`、`/v1/models`、`/v0/management/model-definitions/antigravity` |

上游 V8 保留上述旧接口与配置格式；当前继续沿用该最小集合，组件升版仍须实测实际二进制。

- **密钥与回调幂等**：原版管理 Key 经 bcrypt 哈希（输入不得超过 72 字节），当前生成 64 字节 base64url（366 bit 随机强度），模型 Key 独立生成。授权 URL 响应丢失不得重试创建；回调响应丢失、解析失败、5xx 或 409 冲突不得直接销毁候选或重放 code，应按已知 `state` 轮询确认（仅对瞬态网络错误、408 / 429 / 5xx 继续轮询，鉴权/协议/终态失败立即返回，总超时与取消覆盖全链路）。
- **错误脱敏与日志**：`get-auth-status.error` 按锁定版本映射固定错误码与中文提示，未知文本统一返回通用失败，不透传原版 `error` / `message`。统一日志以非敏感 attempt ID 关联 `starting`、`auth_url`、`browser_callback`、`callback_submit`、`auth_status`、`authorization`、`account_summary`、`account_commit`，绝不记录邮箱、OAuth state、授权码、token、URL 或原版响应正文。
- **目录与缓存**：不传 `-local-model`，保留原版在线 `models.json` 定时刷新。目录探测不带 Anthropic 特定头，合并去重账号注册与路由模型（两目录均失败则保留上次列表并标过期，不阻塞执行）。原版在 `auth-dir` 中可能生成的 `kv.db`（bbolt 缓存）随目录统一清理，不得作为已登录依据，也不得在仍有写入进程时单独删除。

## 资源版本策略与线上分发

### 最低客户端版本门槛

远端清单格式为 `schemaVersion: 1`、`controls`、`releases[]`（无精确 App/SDK 白名单）。每条 release 包含 `version / tag / commit / artifacts` 及 `compatibility`：

```json
{
  "minAppVersion": "<x.y.z>",
  "revision": 1,
  "credentialCompatibleVersions": []
}
```

- **`minAppVersion`**：开放的最低客户端版本门槛，选取所有 `<= 当前 App 版本` 条目中门槛最高的一条（与数组顺序和 CLIProxy 版本号大小无关，同一门槛唯一）。无匹配条目时保留本机可用组件。
- **`revision`**：同门槛记录修订号；同一组件版本仅可复用原不可变字节，调整兼容记录时递增。
- **`credentialCompatibleVersions`**：经实测可双向共用账号文件的旧组件版本列表，仅在发布新 CLIProxy 时维护，用于独立在线升级与安全回退（随 App 升级随包组件直接沿用原目录）。版本号均按纯数值 `x.y.z` 比较，不接受预发布后缀。

Rust 构建/运行时的 `src-tauri/src/cliproxy_policy.rs` 与 Node 脚本 `scripts/cliproxy-release-policy.mjs` 共享同一选择规则，边界测试须保持同步。

### 随包、已安装与线上资源关系

| 来源 | 说明 |
|------|------|
| 随包基线 | `src/shared/managed-cliproxy-source.json` 锁定版本、commit 与三平台摘要；客户端构建从 `.github/cliproxy/` 签名快照中匹配该基线，不跟随线上最新 |
| 线上目标 | 固定 `https://download.myagents.io/runtimes/cliproxy/manifest-v1.json` 及 `.sig`；按当前 App 命中最高适用门槛，不受随包基线限制 |
| 已安装记录 | `Installed` 保存签名原文、来源与选中的 `minAppVersion`；读取 `current / previous / pending` 时按原保存门槛还原条目 |
| 全局 `controls` | 签名的 `providerMode`、吊销列表与单调 `policyRevision`，优先级独立于是否存在适用 release |

运行目录位于 `<data>/runtimes/cliproxy/<version>/<platform>/<artifact-digest>/`，配置与密钥位于 `<data>/providers/cliproxy/antigravity-sub/run/<instance-generation>/`，凭据位于独立 `accounts/<opaque-id>/auth`。

启动时优先采用更新的随包组件，随后发起在线检查并每 15 分钟轮询（仅升级更高组件版本或同产物更高 `revision`，不因安装包自带旧版而降级；复用 `resource_signature_core.rs` 与更新器公钥验签）。更新先下载校验，待消费者排空后启动新进程并在健康检查通过后切换 `current`；失败时仅可回退至凭据兼容且未吊销的旧组件。GC 保留 `current / previous / pending` 引用的目录。

### 普通客户端发版规则

普通 MyAgents 发版**不修改 `minAppVersion`、不重签 CLIProxy 清单、不重打 ZIP，也不修改 `managed-cliproxy-source.json`**。

所有 setup、开发/正式构建与 CI 统一调用 `scripts/prepare-cliproxy.mjs [platform]`：默认读取 `.github/cliproxy/` 签名快照，下载不可变 ZIP 校验后缓存至 `src-tauri/resources/cliproxy-cache/artifacts/<digest>.zip` 并复制到 `resources/cliproxy`（Linux 无 CLIProxy 产物，自动跳过）。仅在显式设置 `MYAGENTS_CLIPROXY_DISTRIBUTION_DIR` 时使用本地签名发布目录用于离线或发布前验收；缺失或损坏直接失败，不自动回落联网。

## CLIProxy 更新操作手册

> 由 `scripts/package-cliproxy-component.mjs` 与 `scripts/publish-cliproxy-component.mjs` 引用。更新或发布 CLIProxy 组件前必须遵循本节流程，禁止手工覆盖线上 ZIP。

### 1. 确定门槛并获取当前线上清单

默认沿用线上清单中已核验的最低 `minAppVersion`；只有当新组件确实依赖新版 MyAgents 才具备的必要客户端支持时，才新增更高的 `minAppVersion`（同时保留所有旧门槛记录，不得通过删除旧记录或降低版本实现隐式降级；紧急停用一律走 `controls`）。

先将当前线上清单与签名下载至独立目录 `previous`（勿与输出目录混放）：

```sh
mkdir -p /tmp/cliproxy-update/previous
curl --fail --output /tmp/cliproxy-update/previous/manifest-v1.json https://download.myagents.io/runtimes/cliproxy/manifest-v1.json
curl --fail --output /tmp/cliproxy-update/previous/manifest-v1.json.sig https://download.myagents.io/runtimes/cliproxy/manifest-v1.json.sig
```

### 2. 锁定上游产物并构建三平台归档

整理上游新版本的 version、tag、commit 及三平台原始压缩包 URL/大小/SHA-256，写成与 `src/shared/managed-cliproxy-source.json` 结构一致的 source lock（仅线上更新用临时 `/tmp/cliproxy-update/source.json`；需同步更新未来安装包随包基线时再改仓库内文件）。实测原版启动、管理接口、SDK 消息与旧账号兼容；macOS 生产产物需 `APPLE_SIGNING_IDENTITY` Developer ID 签名（禁止携带 `--development` ad-hoc 产物），Windows 核对 PE x64。

```sh
node scripts/package-cliproxy-component.mjs artifact --source-lock /tmp/cliproxy-update/source.json --platform darwin-arm64 --source /path/to/darwin-arm64.tar.gz --out /tmp/cliproxy-update/records
node scripts/package-cliproxy-component.mjs artifact --source-lock /tmp/cliproxy-update/source.json --platform darwin-x64 --source /path/to/darwin-x64.tar.gz --out /tmp/cliproxy-update/records
node scripts/package-cliproxy-component.mjs artifact --source-lock /tmp/cliproxy-update/source.json --platform win32-x64 --source /path/to/windows-x64.zip --out /tmp/cliproxy-update/records
```

### 3. 生成签名清单并演练发布计划

准备 `/tmp/cliproxy-update/approval.json`（保留当前 `controls`，仅策略变化时递增 `policyRevision`；填写目标 `minAppVersion`、`revision` 与已验证的 `credentialCompatibleVersions`），在具备 `TAURI_SIGNING_PRIVATE_KEY` 与 `minisign` 的环境中生成签名清单并执行 dry-run 核验：

```sh
node scripts/package-cliproxy-component.mjs manifest --source-lock /tmp/cliproxy-update/source.json --approval /tmp/cliproxy-update/approval.json --records /tmp/cliproxy-update/records --base /tmp/cliproxy-update/previous --out /tmp/cliproxy-update/distribution
node scripts/publish-cliproxy-component.mjs /tmp/cliproxy-update/distribution
```

脚本按门槛 upsert 并校验其余历史门槛的线上 ZIP 依然可读且摘要匹配，无需重新下载或重打旧 ZIP。

### 4. 执行发布与可选随包基线更新

获得发布授权后，配置 `R2_ACCESS_KEY_ID`、`R2_SECRET_ACCESS_KEY`、`R2_ACCOUNT_ID`（及可选 `CF_ZONE_ID`、`CF_API_TOKEN` 清 CDN 缓存）并执行发布：

```sh
node scripts/publish-cliproxy-component.mjs /tmp/cliproxy-update/distribution --publish
```

发布完成后确认公网清单、签名与预期一致；失败时保留目录定位阶段，禁止重打同版本 ZIP。若需更新客户端随包基线，须等线上不可变 ZIP 发布完毕后再更新 `src/shared/managed-cliproxy-source.json` 并将签名清单与 `.sig` 复制到 `.github/cliproxy/`；发布前本地验收可通过 `MYAGENTS_CLIPROXY_DISTRIBUTION_DIR=/path/to/distribution ./build_dev.sh --build-only` 验证。

## 验证与维护

开发版与正式版共用 `~/.myagents`。组件状态只认当前签名资源规范，存储损坏不自动清空，也不允许通过删除账号凭据来修复组件状态。

- `node --test scripts/package-cliproxy-component.test.mjs scripts/prepare-cliproxy.test.mjs`：门槛选择、同门槛替换、历史门槛保留、未来升级复用与 CI 下载校验。
- Rust `cliproxy::oauth_tests`：离线本地 HTTP 覆盖失败分类、回调丢失恢复、单次 code 提交、轮询与敏感信息脱敏。
- Rust `cliproxy::` 单测：验签原文、已安装条目还原、账号与进程生命周期（无公网/真实账号依赖）。
- `scripts/verify-cliproxy-contract.mjs`（`npm run verify:cliproxy-contract -- <verified-native-executable>`）与 Rust ignored 测试 `native_process_management_contract`：使用已核验原版二进制验证真实进程与管理接口（不登录账号）。
- `npm run verify:cliproxy:sdk-local`：真实已安装 SDK + 本地模拟服务验证 loopback 与子 Agent 模型选择。
- Rust ignored 测试 `native_account_sdk_tool_and_history_contract`：显式浏览器授权与真实 SDK 工具/历史验收（按需手动运行，不进默认 CI）。
