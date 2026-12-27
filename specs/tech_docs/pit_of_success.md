# Pit-of-Success 模块完整规范

> “正确路径默认化”——让常见陷阱通过共享封装和静态检查变得难以写错。本文档汇总跨模块 helper 与关键工程约束的 **问题 / 接口 / 不变量 / 禁止事项**。

本文档是 Pit-of-Success helper 的**唯一完整规范**。根目录 `CLAUDE.md` 只保留跨任务的核心约定和路由索引；可静态判定的规则由 ESLint、Clippy、Dependency Cruiser 和测试强制执行。

## 目录

**Rust 层**
- [`local_http`](#local_http) — 防止系统代理拦截 localhost
- [`process_cmd`](#process_cmd) — 隐藏 Windows 控制台窗口并管理完整进程树
- [`proxy_config`](#proxy_config) — 区分通用与 Provider 代理及 `NO_PROXY` 注入
- [`system_binary`](#system_binary) — 查找系统工具（解决 Finder 启动时 PATH 缺失）
- [`normalize_external_path`](#normalize_external_path) — 剥离 Windows `\\?\` 长路径前缀
- [`filesystem_capacity::available_space`](#filesystem_capacity) — 查询目标路径所属文件系统的可用容量
- [`durable_fs`](#durable-fs) — 跨平台目录刷盘与不覆盖原子重命名
- [`tauri::async_runtime::spawn`](#async_runtime) — 防止 macOS 启动阶段无 reactor 崩溃
- [Session watchers](#session-watcher) — 基于权威目录的文件系统监听与索引同步

**跨进程、持久化与渲染层**
- [`withConfigLock` / `with_config_lock`](#withconfiglock) — `config.json` 跨进程串行写入
- [`withFileLock` / `with_file_lock`](#withfilelock) — 单写者文件跨进程互斥
- [`DurableRecordJournal`](#durable-record-journal) — Record 追加日志的持久化与恢复
- [`listenWithCleanup`](#tauri-listen) — Tauri 事件监听卸载竞态防护
- [`copyPlainText`](#renderer-clipboard) — WebView 文本与富文本复制回退及真实结果反馈
- [`ConfirmDialog`](#renderer-dialogs) — 应用内危险操作确认，禁用 Tauri 浏览器原生弹窗
- [`killWithEscalation`](#killwithescalation) — 子进程 SIGTERM → SIGKILL 升级停止链
- [`withAbortSignal` / `cancellableFetch`](#cancellation) — 统一取消与超时协议
- [`maybeSpill` + `/refs/:id` + SSE 优先级](#maybespill) — 大载荷分流与慢客户端背压
- [Tauri SSE 订阅管理](#tauri-sse-subscription) — Rust 侧连接生命周期、重试与状态语义
- [`withLogContext` + ALS 日志管道](#withlogcontext) — 自动注入日志关联上下文
- [`DeferredInitState` + 就绪探针](#deferredinitstate) — 区分存活、就绪与功能健康探针

**Node.js 辅助层**
- [DSH 构建校验的 Node 策略](#dsh-build-node) — 仅核对内置 Node 版本锁定，结构校验使用构建机 Node
- [`fs-utils`](#fs-utils) — 跨平台目录判定与断链符号链接探针
- [`subprocess`](#subprocess) — Node 子进程流形态统一封装
- [`file-response`](#file-response) — 流式 HTTP 文件响应与直连端点 CORS/CSP
- [Context-window 后缀封装](#context-window-suffix) — 超过 200K 上下文窗口解锁与原始模型 ID 保护

**结构性规范**
- [Session Runtime 配置入口](#session-runtime-config) — 统一经 SessionEngine 路由配置重载
- [Builtin MCP 懒加载](#builtin-mcp) — META / INSTANCE 两层按需初始化
- [Session 配置快照封装](#snapshot-helpers) — 按会话归属拆分独立快照构造入口
- [旧版 Cron 启动迁移](#legacy-cron-migration) — 后端启动期幂等迁移至 `TaskStore`
- [`workspace_files` 路径安全双轨](#workspace-files) — 写侧词法解析 / 读侧真实路径解析
- [`workspacePath` 工作区路径相等判定](#workspace-path-identity) — 跨存储路径归一化比较
- [Project 与 Agent 工作区唯一数据源](#project-agent-workspace-authority) — 按 ID 定位配置、按 Project 定位目录
- [Client-action 斜杠命令](#client-action-slash) — 渲染层 UI 动作命令隔离与命名保留
- [Theme 包与 Tailwind utility 桥接](#theme-tailwind-bridge) — 运行时变量与编译期映射分离
- [System-skill 同步完整性门控](#system-skill-sync) — 先验源完整再替换，全落地才写版本戳
- [同步 Tauri 命令与主线程冻结](#sync-tauri-command) — 阻塞命令改为 `async` + `spawn_blocking`
- [测试分层与无外网约束](#test-classification-no-egress) — Server 测试显式分层，非凭证测试禁止出站

---

<a id="dsh-build-node"></a>
## DSH 构建校验的 Node 策略

**问题。** DSH 交付物在打包阶段可能面向跨平台/跨架构目标（例如在 Apple Silicon 上打包 Intel），不能在构建机上执行目标架构的 Node 或 DSH 原生自检。若将目标 Node 与构建机 `process.execPath` 混为一谈，会导致交叉构建失败或误依赖 Rosetta。

**接口。** `scripts/integrated-runtimes/dsh-handoff-policy.mjs` 提供两个核心入口，供构建准备与 handoff 校验共用：
- `assertBundledNodeRequirement(repoRoot, lock)`：读取 `scripts/node-runtime.json`，仅校验产品锁定的内置 Node 版本与 `lock.runtime.requiredNodeVersion` 严格一致，不执行目标 Node 二进制。
- `runPublicVerifier(root, expectedManifestSha256)`：使用构建机当前的 `process.execPath`，调用交付物内的官方结构校验 API `verifyBatch3IntegrationHandoffReport(root, expectedManifestSha256)`，核对清单、文件完整性与契约，不执行目标二进制或原生 Runtime 自检。

**不变量。**
- 目标架构的 Node 下载、版本与完整性校验完全由 Node 下载器负责，DSH 准备脚本不重复探测目标 Node/npm。
- Release 打包以 GitHub Release 归档的整包大小与 SHA-256 为界；本地 handoff 与显式资源校验使用 `runPublicVerifier` 做结构校验。
- 目标平台的原生运行自检由 MyAgents-dsh 自身的平台验证流程负责。

**禁止事项。** 不要在交叉打包流程中调用包含原生自检的 `verify.mjs` CLI，不要用修改不可变 handoff 版本字段或跳过版本锁定校验来掩盖 Node 版本不一致。行为回归见 `scripts/integrated-runtimes/dsh-handoff-policy.test.mjs`，内置 Node 准备见 [Bundled Node](./bundled_node.md)。

---

<a id="test-classification-no-egress"></a>
## 测试分层与无外网约束

**问题。** 本地确定性集成测试与依赖真实 Provider、SDK 或上游网络的烟雾测试运行条件不同。混在同一测试池会让 CI 依赖密钥，或漏掉应当常跑的集成覆盖。

**接口。**
- `vitest.config.ts` 四池：`unit` / `dom` / `integration` / `credentialed`
- `scripts/check-test-classification.mjs`：`npm run test:classification`
- `src/test/setup-no-egress.ts`：`unit` / `integration` 测试池的无外网拦截

**不变量。**
- Server 测试文件名必须为 `*.unit.test.ts`、`*.integration.test.ts` 或 `*.credentialed.test.ts`；裸 `src/server/**/*.test.ts` 直接失败。
- `test:classification` 从 Vitest 读取实际文件清单，核对 `src` 下每个 TS/TSX 测试的归属。集成套件串行运行，`npm run test:integration` 在文件之间释放进程。
- 使用真实 SessionStore 的隔离用例可复用 [openTestSessionStore](../../src/server/__tests__/fixtures/session-store.ts)。在临时 HOME 仍生效时停止新工作、等待正文写入、关闭同一实例的索引，最后恢复环境和删除目录。故障注入须先解除阻塞，禁止吞掉排空失败。
- `unit` 与 `integration` 禁止访问非 loopback 网络；`fetch`、undici、`http(s)`、`net`、`tls`、`dns` 出口均由 no-egress 拦截。
- 非 `credentialed` 测试禁止直接导入 `child_process`；确需跨进程验证时必须在 `scripts/check-test-classification.mjs` 中登记窄白名单并注明理由。
- 真实 Provider / SDK / 上游烟雾测试只进入 `credentialed`，不被 `npm test` 或公开 CI 执行。

**禁止事项。** 不要为了测试在生产 `RuntimeType`、配置、UI 或路由中增加 `mock` 分支；fake runtime 应在测试层 mock `runtimes/factory.ts`。不要用 `skip` 或弱断言掩盖失败测试；先确认是产品缺陷、契约变化，还是应迁入 `credentialed`。

---

<a id="local_http"></a>
## `local_http` (`src-tauri/src/local_http.rs`)

**问题。** 系统代理（Clash / V2Ray 等）配置不完善时会拦截 `127.0.0.1`，导致应用内 Sidecar、admin-api、bridge-tools 等本地通信返回 502 或连接被拒。逐个调用点手写 `.no_proxy()` 极易遗漏。

**接口。**
- `crate::local_http::builder()` — 预置 `.no_proxy()` 的异步 `reqwest::ClientBuilder`
- `blocking_builder()` — 同步版本
- `json_client()` — 预置 JSON 请求头
- `sse_client()` — 无超时且带 `Accept: text/event-stream` 的 SSE 客户端

**不变量。** 所有访问 localhost 的 `reqwest` 客户端统一经此模块创建，不读取系统代理环境变量。

**禁止事项。** 禁止直接使用 `reqwest::Client::builder()` 或 `reqwest::Client::new()` 连接 `127.0.0.1`（Clippy `disallowed-methods` 强制拦截）。

---

<a id="tauri-sse-subscription"></a>
## Tauri SSE 订阅管理

**问题。** 如果 Renderer 自行拼接 Sidecar URL 启动一次性 Rust 流，再依赖一次性错误事件和有限的 JS 定时器重连，就会缓存旧端口、误把命令返回当成已连接，并在 EOF 或错误事件丢失时永久假在线。

**接口。** `src-tauri/src/sse_proxy.rs` 的长期 supervisor、`SidecarManager::resolve_session_sidecar_url_for_frontend_owner()`、Rust `{ transportGeneration, data }` 包装格式，以及 Renderer `SseConnection.isActive()`。

**不变量。**
- Tauri 传输层的连接、EOF、错误、读超时与重试全部由 Rust 负责；每次重试都通过 `sessionIdHint + SidecarOwner` 向 `SidecarManager` 查询最新端口。
- 命令返回只表示订阅已挂载，收到新连接版本（`transportGeneration`）的首条事件才表示前端真正接入物理流。
- 订阅代次与传输代次（`transportGeneration`）严格分离；旧代次在清理与事件发送两处校验失败即丢弃，停止或替换返回后旧任务不得再向复用事件通道发消息。
- 浏览器开发模式下的 `EventSource` 重试是独立路径。

**禁止事项。** 不要向 `start_sse_proxy` 传递 Renderer 构造的 URL；不要用 `sse:*:error`、Sidecar 重启事件、React watchdog 或有限 JS 重试充当传输层状态源；不要因 SSE 断开而中止 AI 回合；不要在外部另建一套 `owner → port` 端口表。

---

<a id="process_cmd"></a>
## `process_cmd` (`src-tauri/src/process_cmd.rs`)

**问题。** Windows 上 GUI 应用（Tauri）直接启动 `node.exe`、Plugin Bridge 或 npm 等子进程会弹出黑色控制台窗口。长生命周期 Node 进程还会派生 SDK / MCP 子进程；若只保存直接 `Child` 句柄，退出时按命令行猜测清理既会漏杀后代，也可能误杀同机外部进程。在 Windows 上先启动再 `taskkill /T` 还存在子进程提前脱离的竞态窗口。

**接口。**
- `crate::process_cmd::new(program)`：返回在 Windows 上预置 `CREATE_NO_WINDOW` 的 `Command`。
- `crate::process_cmd::spawn_tree(&mut command)`：为会派生后代的长生命周期进程返回 `ChildTree`。
- `ChildTree::kill_and_wait()`：强制终止精确进程树，最多等待 10 秒确认退出。
- `crate::process_cmd::settle_tree(child, natural_grace)`：先等待调用方指定的优雅退出宽限期，超时后统一执行有界强制终止。

**不变量。**
- `ChildTree` 在子进程执行业务代码前建立进程树边界：Unix 侧进入独立 process group；Windows 侧以挂起状态创建，绑定 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 的 Job Object 后再恢复运行。建树失败时立即终止子进程并返回错误，绝不降级为失管进程。
- 持有者必须保留 `ChildTree`，显式停止与 `Drop` 仅终止这棵精确进程树。
- 应用退出时先禁止新资源创建，等待已放行的创建流程完成登记或释放，再释放 Sidecar / Plugin Bridge 持有者；Unix 等待有上限的 SIGTERM → SIGKILL 清理结束；Windows GUI 子进程无可靠控制台信号，直接终止 Job Object。
- Task 的 command Detector 同样使用 `ChildTree`：超时、stdout 超限、停止、删除与退出均通过已保留的 `ChildTree` 清理，且先 join stdout/stderr 读取线程再判定最终状态。
- macOS 原生 Cmd+Q、菜单栏 Quit 和 Dock Quit 必须先转为可取消的 `RunEvent::ExitRequested`，复用应用的退出确认、录音落盘与精确资源清理（成对源码补丁见 [`vendor/tao/MYAGENTS_PATCH.md`](../../vendor/tao/MYAGENTS_PATCH.md)）。不可取消的 `applicationWillTerminate` / `RunEvent::Exit` 不能作为补救清理入口，也不得只替换 Quit 菜单（Dock 退出会绕过）。`npm run test:native:quit` 覆盖相关路径；强杀与系统强制终止不在保证范围内。
- `myagents-document-worker` 同样走 `process_cmd::new()` + `spawn_tree()`，作为一任务一进程的独立隔离边界：Manager 保留 `ChildTree`、stdin 与当前 `(jobId, generation)`；4 字节大端长度 + JSON 帧上限 1 MiB，正常 EOF 与截断帧分开处理，终态身份不匹配按协议失败处理；密码仅放在 start 帧中（写完即 zeroize），绝不进入 argv/env；取消宽限 15 秒，退出宽限 10 秒，超时后强杀并最多再等 10 秒。详见 [`document_processing.md`](./document_processing.md)。

**禁止事项。** 禁止直接调用 `std::process::Command::new()`（Clippy 强制拦截）；Sidecar / Plugin Bridge 禁止直接 `.spawn()`。正常退出禁止按进程名、安装路径或 argv 子串扫描全机。`process_cleanup::kill_stale_processes()` 仅限前实例已退出后的启动恢复与更新器残留检查，不是正常生命周期 API。

**例外（已内联处理或不适用）：**
- `#[cfg(windows)]` 下的系统维护命令（`taskkill` / `powershell`）
- `commands.rs` / `workspace_files/system_open.rs` 的系统打开器（`open` / `explorer` / `xdg-open`）
- `terminal.rs` 的 PTY 进程由 `portable-pty` 管理
- `cli.rs` 的 CLI 模式需要继承用户控制台输出

---

<a id="proxy_config"></a>
## `proxy_config` (`src-tauri/src/proxy_config.rs`)

**问题。** Node.js 全局 `fetch()` 不会可靠消费运行期变化的 `HTTP_PROXY`，而 SDK、子进程和其他 HTTP 库可能读取继承环境变量。若把应用代理覆盖、启动期继承基线与 Provider 级代理混成一份 `process.env`，会导致通用开关失效、Provider 串线或 localhost 被拦截。

**接口。**
- 通用请求：`crate::proxy_config::apply_to_subprocess(&mut cmd)`、`build_client_with_proxy()`、`read_proxy_settings_for_general_requests()`
- Provider 专用：`apply_to_subprocess_for_provider()`、`build_client_with_proxy_for_provider()`

**不变量。**
- 代理开启且对应归属方（通用或指定 Provider）启用时，注入 `HTTP_PROXY` + `NO_PROXY`（包含 localhost 保护列表）。
- 总开关关闭或未勾选时继承系统网络，但**始终**补齐 `NO_PROXY` 保护 localhost。
- Node 通用请求走 `fetchWithGeneralProxy()`，由 `proxy-state` 在应用覆盖与启动期不可变快照间选择固定 dispatcher，不依赖全局 `fetch` 隐式读环境变量。
- 与 `local_http` 构成纵深防御。

**禁止事项。** 禁止手动 `cmd.env("HTTP_PROXY", ...)` / `cmd.env_remove("HTTP_PROXY")`；禁止让 Provider 路径调用通用 helper；不要把 `read_proxy_settings()` 改成受通用开关过滤（否则通用开关关闭时已勾选的 Provider 会丢失代理）。详见 [`proxy_config.md`](./proxy_config.md)。

---

<a id="system_binary"></a>
## `system_binary` (`src-tauri/src/system_binary.rs`)

**问题。** macOS 从 Finder 启动 Tauri 应用时，PATH 缺少 `/opt/homebrew/bin`、`/usr/local/bin` 等用户路径，裸调用 `which::which("npm")` 或 `which::which("node")` 会失败。

**接口。** `crate::system_binary::find(name)` 在 macOS/Linux 上按「用户交互登录 Shell PATH → 继承 PATH → 常见备用目录」查找，在 Windows 上按「继承 PATH → 常见备用目录」查找；`augmented_path()` 提供一致的子进程 PATH。

**不变量。** Rust 与 Node 的 PATH 合并规则由共享用例 `src/shared/fixtures/runtime-search-path.json` 锁定一致。外部 CLI 子进程必须使用解析可执行文件时的同一份环境（确保 npm shim 的 `env node` 命中同一 Node）。Node 异步入口先等待 `ensureShellPath()` 完成，不提前锁定尚未发现完毕的回退结果。

**禁止事项。** 禁止裸调用 `which::which()` 查找系统工具（Clippy 强制拦截）。

---

<a id="normalize_external_path"></a>
## `normalize_external_path` (`src-tauri/src/sidecar/spawn.rs`，经 `crate::sidecar` 导出)

**问题。** Windows 上 Tauri `resource_dir()`、Rust `std::env::current_exe()` 与 `std::fs::canonicalize()` 返回的 `PathBuf` 带 `\\?\` 长路径前缀。Rust 标准库可直接处理，但一旦传出 Rust 边界就会出错：Node `fileURLToPath` 报 `ERR_INVALID_FILE_URL_PATH`、npm / 子进程的 `cwd` 或参数解析失败、日志与配置难读。例如 Plugin Bridge 的 `find_tsx_runtime_loader` 若不处理直接生成 `--import file:///...`，启动即崩溃。

**接口。** `crate::sidecar::normalize_external_path(path: PathBuf) -> PathBuf`——Windows 剥离 `\\?\` 前缀，其他平台原样返回。

**边界原则（路径“离开 Rust”时归一化）：**
- 纯 Rust 文件操作（`fs::copy`、`read_to_string` 等）不需要归一化。
- 传给 Node / npm / 子进程参数或 `cwd`，以及拼接 `file://` URL、日志、配置或 IPC 序列化前**必须**归一化。

**禁止事项。** 不要把 `resource_dir()` / `current_exe()` / `canonicalize()` 的结果直接传给外部进程或 URL 拼接；不要在各调用点重复手写 `strip_prefix("\\\\?\\")`，保持 `path_to_file_url` 等纯格式化函数职责单一。

---

<a id="filesystem_capacity"></a>
## `filesystem_capacity::available_space` (`src-tauri/src/filesystem_capacity.rs`)

**问题。** 枚举系统挂载点再用 `Path::starts_with()` 反推目标路径所在磁盘，在 Windows 上遇到 `\\?\C:\...` 与 `C:\` 形态不一致时会匹配失败，还会把无关的未就绪卷卷入判断。

**接口。** `crate::filesystem_capacity::available_space(path: &Path) -> io::Result<u64>` 直接向操作系统查询现存路径所属文件系统的可用空间；容量预算与业务错误处理仍归调用方。

**禁止事项。** 不要枚举卷、做路径字符串前缀匹配，或为容量查询自建挂载缓存、坏盘表和重试逻辑。`normalize_external_path` 只用于跨出 Rust 的边界，不用于修补 Rust 内部的文件系统查询。

---

<a id="durable-fs"></a>
## `durable_fs` (`src-tauri/src/durable_fs.rs`)

**问题。** 原子写与目录发布只有在「文件内容刷盘 → 重命名 → 父目录刷盘」全部成功后才可靠。Unix 可用只读目录句柄调用 `fsync`，而 Windows 的 `FlushFileBuffers` 要求句柄具备 `GENERIC_WRITE`。仅加 `FILE_FLAG_BACKUP_SEMANTICS` 以只读方式打开目录虽能打开，但调用 `File::sync_all()` 必然返回 `ERROR_ACCESS_DENIED`，导致 Record 迁移、文档发布与语音模型安装误报失败。

**接口。**
- `crate::durable_fs::sync_directory(path)`：同步已存在的普通目录元数据。
- `crate::durable_fs::rename_directory_noreplace(source, destination)`：不覆盖已有目标的原子目录发布。

**不变量。**
- Windows 目录句柄以 `FILE_FLAG_BACKUP_SEMANTICS + GENERIC_WRITE` 打开后执行 `FlushFileBuffers`；Unix 执行目录 `fsync`。
- 不覆盖目录发布在 Windows 使用 `MoveFileExW(MOVEFILE_WRITE_THROUGH)`，在 Linux/macOS 使用对应原子原语（`renameat2` / `renamex_np`）。
- 真实的刷盘失败必须原样返回给调用方，不得伪装为成功；调用顺序固定为「同步新文件 → 发布目录/指针 → 同步父目录」。

**禁止事项。** 不要在业务模块复制平台分支、把 Windows 目录刷盘改成空操作、吞掉 `AccessDenied`，或对只读 Windows 目录句柄调用 `sync_all()`。权限不足、空间不足与刷盘失败属于不同错误类型，由业务边界分别处理。

---

<a id="async_runtime"></a>
## `tauri::async_runtime::spawn` + Clippy 禁令

**问题。** Tauri 的 `.setup()` 回调运行在 macOS `did_finish_launching` 的 ObjC FFI 边界内，缺少 Tokio reactor。直接调用 `tokio::spawn` 引发的 panic 无法跨 FFI 展开，进程直接 `panic_cannot_unwind` 中止，且在日志系统启动前无任何 panic 消息，极难排查。

**接口。**
- `tauri::async_runtime::spawn(future)`：自带全局懒初始化 runtime 与 `enter()` 上下文，任意线程均可安全调用。
- `tauri::async_runtime::spawn_blocking(closure)`：无需 reactor，不在禁令内。

**不变量。** `src-tauri/clippy.toml` 通过 `disallowed-methods` 在编译期封禁 `tokio::spawn` 与 `tokio::task::spawn`。

**禁止事项。** 禁止裸调用 `tokio::spawn` 或 `tokio::task::spawn`。

---

<a id="session-watcher"></a>
## Session watchers (`src-tauri/src/search/watcher.rs` + `src-tauri/src/session_metadata.rs`)

**问题。** Session 搜索索引与侧边栏导航列表需要感知所有写入来源（Sidecar、IM、定时任务、CLI、数据迁移）的变更。如果依赖每个写入方手动发通知，新增写入路径一旦遗漏就会导致索引漂移或侧边栏长期停留在旧数据。

**接口。** 两个不同延迟与生命周期的 `notify-debouncer-full` 监听器分别观察 [SQLite 元数据目录](session_architecture.md#session-index)和所需正文目录。数据库主文件与 WAL 事件只触发核对。两个观察者独立维护上次成功版本，合并正文变化，发生删除再读取 ID 集合。等待超时每 5 秒核对版本。
- 搜索 watcher：5 秒滑动去抖更新 Tantivy 索引；
- 应用级 metadata watcher：300 毫秒去抖汇总历史元数据，发出携带受影响工作区的 `session:metadata-changed` 事件；独立于可选 `SearchEngine`，Renderer 仅定向刷新所需工作区切片。

**不变量。**
- 搜索和侧栏的持久历史通过监听权威数据目录刷新，不依赖写入入口、Runtime、渠道或当前 Tab。侧栏的实时活动另见[会话活动](session_architecture.md#侧栏会话活动)。
- Tauri 事件与 OS watcher 都不回放注册前的变更：Rust 在建立监听与基线后发出一次全量失效信号；若 OS 监听异常退出，由同一应用生命周期线程重建；Renderer 每次监听注册成功后须从磁盘权威数据对账一次，覆盖异步注册窗口与零订阅者间隔。
- 启动基线不可读时记为 unknown，首次恢复可读时即使为空也要发一次全量失效信号。

**禁止事项。** 不要在各写入路径硬编码“通知搜索索引 / 刷新侧边栏”，不要让 GlobalSidebar 依赖搜索面板或临时订阅者顺带刷新。完整搜索架构见 [`search_architecture.md`](./search_architecture.md)。

---

<a id="withconfiglock"></a>
## `withConfigLock` / `with_config_lock`

**问题。** `~/.myagents/config.json` 同时存在三方写者（Renderer plugin-fs、Node Admin API、Rust IM 命令）。若无协调地读-改-写并 rename，并发写入会后写覆盖前写，导致用户密钥或设置静默丢失。

**接口。**
- Node：`withConfigLock(fn)` / `atomicModifyConfig(fn)`（`src/server/utils/admin-config.ts`，异步）
- Rust：`with_config_lock(fn)`（`src-tauri/src/config_io.rs`，同步，内部调用 `with_file_lock_blocking`）
- Renderer：`withConfigLock(fn)`（`src/renderer/config/services/configStore.ts`，异步，经 `cmd_fsync_path` 调用 Rust 刷盘）

**不变量。**
- 三端共用 `config.json.lock` 目录锁（原子 `mkdir` 协议），统一按「加锁 → 重读磁盘 → 修改 → 写临时文件 → fsync → 原子 rename → 刷盘父目录 → 解锁」执行。
- 过时锁回收跨运行时协调：Renderer 无法探测进程存活，对自身锁采用 1× 过期阈值，对 Node/Rust 锁采用 4× 过期阈值。
- 锁持有者标识在 Node/Rust 为 `<runtime>:<pid>:<startMs>`，在 Renderer 为 `renderer:<createdMs>:<uuid>`；三端解锁前都必须逐字比对完整标识，避免进程卡顿超过阈值后误删后继写者的锁。
- Agent 单字段编辑传入 `AgentConfigMutation`：`runtimeConfigPatch` 仅描述变更字段，`resolveAgentConfigMutation` 在锁内基于最新磁盘配置合并；显式传入 `runtimeConfig` 才表示整体替换。Runtime/Provider 选择与权限/effort 编辑彼此独立；旧会话的执行上下文不得改写工作区默认模型；UI 导航失败不得回滚已提交的配置或删除已创建的会话。
- 持久化 `mcpEnabledServers` 在读写边界统一经 `src/shared/mcpSelection.ts`（Rust：`mcp_selection.rs`）规范化：合法字符串数组原样保留；JSON 字符串数组及历史 `[playwright,tavily-search]` 还原为 ID 数组；缺失或 `null` 保持未指定语义；其他标量或混合数组收窄为显式 `[]`，绝不放宽工具权限。已拆成单字符的损坏数组不猜测还原。`mcpServersJson` 仍为序列化 JSON 字符串。
- 配置与 Project 兼容读取不做异步回写，交由下次加锁修改时落盘（Rust Agent reader 沿用既有锁内修补）。历史会话快照若含旧字符串形态，由 `SessionStore` 独立还原；Rust 历史列表仅按同等语义读取展示，不改写会话或配置。不得用当前 Agent 配置覆盖已锁定的会话 MCP 选择；全局可用性开关继续独立生效。

**禁止事项。** 禁止对 `config.json` 绕过锁直接 `tmp + rename`；禁止 Renderer 直接 `writeFile(config.json, ...)`；Rust 所有写配置路径必须走 `with_config_lock`。

---

<a id="withfilelock"></a>
## `withFileLock` / `with_file_lock`

**问题。** 单写者文件（`tasks.jsonl`、`session_goals.json`、MCP OAuth 状态、Provider JSON 等）裸追加或读-改-写会在多模块并发时损坏；使用 `Atomics.wait` 同步忙等则会阻塞事件循环。

会话正文由 `SessionStore` 统一使用[按会话独立的文件锁](session_architecture.md#session-index)。进程退出自动释放，禁止为正文重新创建 PID 目录锁。旧版会话锁的专用启动恢复规则不适用于其他文件。

**接口。**
- Node：`withFileLock({ lockPath, timeoutMs?, staleMs?, pollMs? }, op)`（`src/server/utils/file-lock.ts`，异步，超时抛 `FileBusyError`；**注意首参为配置对象，与 Renderer 版本参数顺序不同**）
- Renderer：`withFileLock(filePath, fn)`（`src/renderer/config/services/configStore.ts`，异步，与 Node/Rust 共用 `${filePath}.lock` 协议；Provider JSON 写删必须经此入口）
- Rust：`with_file_lock(path, fn)`（`src-tauri/src/utils/file_lock.rs`，经 `spawn_blocking` 异步执行）与同步版本 `with_file_lock_blocking(path, fn)`

**不变量。**
- 基于原子 `mkdir` 的跨进程互斥协议，全异步等待，零同步忙等（ESLint 禁止 `Atomics.wait`）。
- Node/Rust 锁持有者格式 `<runtime>:<pid>:<startMs>`，仅接受严格 ASCII 十进制的 2 元组（旧）或 3 元组（新）；确认 PID 已退出时立即回收，存活或无法证伪存活时保守保留。`startMs` 仅用于兼容与解锁比对，时间差本身不能授权强拆活跃写者的锁。持有者缺失、格式异常或为 `renderer:*` 时按 `staleMs` 等待回收。
- 等待定时器 `delay()` 不调用 `.unref()`，防止进程在等锁期间提前退出。
- `ConfigProvider` 的 `config / projects / providers / apiKeys / verifyStatus` 属于同一份磁盘快照：所有刷新必须经由同一请求/提交版本号协调；本地写盘成功后同步推进版本号再更新 React state，禁止为单个 provider/key 添加无版本校验的异步 setter。

**禁止事项。** 禁止对单写者文件裸追加、使用 `Atomics.wait` / 忙循环等待，或手写自定义目录锁。

---

<a id="durable-record-journal"></a>
## `DurableRecordJournal` (`src-tauri/src/durable_journal.rs`)

**问题。** Record 生命周期与转写修订都是追加写事实日志。各自手写 JSONL 追加与恢复容易在残缺尾行、身份校验、序号连续性、校验和、行长度上限或刷盘时机上出现不一致；引入通用数据库或事件框架又会为局部日志带来多余进程和迁移负担。

**接口。**
- `DurableRecordJournal<Event>::open(path, record_id, schema_version, max_line_bytes)`：校验配置、修复合法前缀并获取下一序号
- `append(wall_time_ms, media_ms, event)`：写入强类型事件，flush + `sync_data` 后返回已提交记录
- `recover_and_read<Event>(...)`：只返回通过身份、schema、序号与校验和验证的持久化记录

**不变量。**
- 目标必须是普通文件或尚未存在，拒绝符号链接和特殊文件。
- 每行绑定 `recordId + schemaVersion + seq + eventId` 与 body 校验和，序号从 1 连续递增。
- 仅在尾部截断、畸形或超限行处回退到最后合法字节边界；`recordId` 或 `schemaVersion` 不匹配时立即拒绝，绝不把其他 Record 的日志截断复用。
- 调用方定义领域事件枚举与视图计算；本模块不接管录音或转写状态机，也不扩张为通用事件总线或跨进程队列。

**禁止事项。** Record 追加日志禁止再裸写 JSONL 或复制校验和/残行修复逻辑；普通原子替换快照、`TaskStore` 与语音任务元数据也不应为了“统一”迁入本模块。

---

<a id="tauri-listen"></a>
## `listenWithCleanup` (`src/renderer/utils/tauriListen.ts`)

**问题。** 在 React `useEffect` 中裸用 `await listen('event', handler)` 存在卸载竞态：若组件在 `await listen(...)` 完成前卸载，清理函数运行时 `unlisten` 仍为 `null`，随后 `listen` 完成注册却再无人反注册，导致 Tauri 侧监听器永久泄漏、回调持续触发并引发卸载后 `setState`。

**接口。** `listenWithCleanup<T>(event, handler, signal, options?)`（导入路径 `@/utils/tauriListen`），配合 `AbortController` 使用：
```ts
useEffect(() => {
  const ac = new AbortController();
  void listenWithCleanup<MyPayload>('event-name', (e) => { /* ... */ }, ac.signal);
  return () => ac.abort();
}, [deps]);
```

**不变量。**
- 内置四重防护：① `await` 前检查 `signal.aborted` 直接跳过注册；② 包装回调，在 abort 或手动 dispose 后丢弃残留排队事件；③ `await listen()` 返回后复查 abort 状态，若期间已取消则立即 `unlisten()`；④ 监听 `signal` 的 `abort` 事件自动注销，调用方只需在清理函数调用 `ac.abort()`。
- `eslint.config.js` 对 `src/renderer/**/*.{ts,tsx}` 强制拦截裸导入 `@tauri-apps/api/event` 的 `listen`（含静态导入与动态 `import()` 绕过；允许 `import type { UnlistenFn }`）。仅以下明确豁免文件允许使用裸 `listen`：`tauriListen.ts`、`tauriListen.test.ts`、`SseConnection.ts`、`TerminalPanel.tsx`。

**禁止事项。** 禁止在普通 React 组件或 hook 中直接调用 `@tauri-apps/api/event` 的 `listen`，也不要用手动 `let cancelled = false` 标志替代 `listenWithCleanup`（仅有标志而无 `await` 后立即 `unlisten()` 仍会泄漏 Tauri 监听器）。

---

<a id="renderer-clipboard"></a>
## `copyPlainText`（Renderer 剪贴板）

**问题。** WKWebView 与 WebView2 可能暴露 `navigator.clipboard.writeText`，却因焦点或权限状态拒绝调用；直接调用会让复制静默失效，同步切换 `copied` 状态还会误报成功。

**接口。**
- `copyPlainText(text)`（`src/renderer/utils/clipboard.ts`）：优先 Async Clipboard，被拒后回退隐藏 `textarea` + `document.execCommand('copy')`；仅在任一路径确认成功时 resolve，双路失败则 reject。
- `copyRichText(html, text)`（`src/renderer/utils/clipboard.ts`）：整表复制使用，同时写入 HTML 与 TSV；Async Clipboard 失败后回退临时 `copy` 事件双格式写入，不移动焦点或选区，不静默降级为纯文本；双路失败则 reject。
- 整篇 Markdown 富文本复制由 `src/renderer/utils/markdownClipboard.tsx` 负责，失败降级复用 `copyPlainText`；表格序列化与剪贴板传输解耦，普通组件无需引入 Markdown 依赖。

**禁止事项。** 生产渲染层禁止直接调用 `navigator.clipboard.writeText()`（ESLint 强制拦截）；按钮状态与 toast 只能在 helper resolve 后提示成功，reject 时保持未复制并提示失败。

---

<a id="renderer-dialogs"></a>
## `ConfirmDialog`（Renderer 操作确认）

**问题。** Tauri dialog 插件替换了浏览器原生 `window.confirm/alert/prompt` 并变为异步语义；按同步布尔值判断 Promise 恒为真，会直接跳过用户确认执行删除。

**接口。** 界面中的不可恢复删除统一复用 `src/renderer/components/ConfirmDialog.tsx`：先保存待确认对象，确认后执行操作；请求期间禁用重复确认，成功后关闭，失败保留弹窗与错误提示（Task 列表、卡片与详情保持一致）。普通提示走 toast。ESLint 禁止通过 `window` / `globalThis` 调用浏览器原生弹窗。

**CLI 边界。** AI 调用 `myagents task delete` 等不可恢复命令前，须先在对话中获得用户对明确对象的授权（已有明确指令无需重复询问），CLI 执行不依赖 UI 弹窗。

---

<a id="killwithescalation"></a>
## `killWithEscalation` (`src/server/runtimes/utils/kill-with-escalation.ts`)

**问题。** 外部 Runtime 曾各自手写 `SIGTERM` + 短等待 + 无界 `waitForExit()`。一旦子进程忽略 SIGTERM，Sidecar 会在停止、切模型、切权限或切 Runtime 时永久卡死。

**接口。** `killWithEscalation(proc, { gracefulMs, hardMs, label, gracefulSignal?, hardSignal? })` —— 返回 `Promise<KillResult>`。

**不变量。**
- 固定升级链：`SIGTERM` → 等 `gracefulMs` → `SIGKILL` → 等 `hardMs` → 记录孤儿进程日志。
- 最坏情况下在 `gracefulMs + hardMs` 内必定返回，绝不抛异常（失败路径降级为诊断日志）。
- 所有外部 Runtime 的停止路径及 `external-session.ts` 的异常清理回退全部统一经此入口。

**禁止事项。** 禁止手写 `setTimeout + child.kill('SIGTERM') + await waitForExit()` 或自建升级倒计时。

---

<a id="cancellation"></a>
## `withAbortSignal` / `cancellableFetch` / `withBoundedTimeout` / `anySignal`

**问题。** 工具与桥接层若直接裸调用 `fetch()` 而不带 `AbortSignal`，下游卡死会导致回合无限挂起；只覆盖响应头阶段的超时无法中断卡住的响应体；SSE 断开后若不取消，SDK 仍会持续消耗 token。

**接口。** `src/server/utils/cancellation.ts`：
- `CancelReason`：`'user' | 'timeout' | 'upstream' | 'shutdown' | 'error'`
- `withAbortSignal(op, { signal, timeoutMs, reason })`：合并外部信号与超时运行操作
- `anySignal(signals: (AbortSignal | undefined)[])`：合并信号数组，优先使用 `AbortSignal.any`，否则走内置 polyfill
- `cancellableDelay(ms, signal)`：可取消延时
- `withBoundedTimeout(p, ms)`：有界等待 Promise 且不 reject，并静默吞掉超时后迟到的 rejection
- `cancellableFetch(url, init, { timeoutMs, signal })`：默认 30 秒超时并透传父级取消信号的 `fetch` 封装

**不变量。** 工具与桥接层禁止裸用 `fetch` / `globalThis.fetch`（ESLint 强制拦截），必须使用 `cancellableFetch`；所有流、请求与子进程均有有界取消路径。

**禁止事项。** 禁止新增不带 `AbortSignal` 的请求或流式读取，不要重复手写 `AbortController + setTimeout` 样板。

---

<a id="maybespill"></a>
## `maybeSpill` + `/refs/:id` + SSE 优先级队列

**问题。** 大载荷（图片、长工具输出、巨型 HTTP 响应）直接塞进 SSE / IPC JSON 会造成 OOM、base64 阻塞 UI 线程，慢客户端也会拖垮 Sidecar。

**接口。**
- Node `maybeSpill(value, { mimetype, sessionId })`（`src/server/utils/large-value-store.ts`）：≤ 256 KiB 内联返回；超过阈值落盘至 `~/.myagents/refs/<id>`，返回 `LargeValueRef`（1 小时 TTL，8 KiB 头部预览），消费方用 `fetchRef(id)` / `getRefStreamPath(id)` 拉取。
- `/refs/:id` 路由：通过 `createReadStream` 流式返回并绕过 deferred-init 门控；新写入生成 32 位小写十六进制 ID，读取兼容 `^[a-f0-9]{8,32}$`。
- Node 与 Rust 共用不可覆盖提交协议：独占创建 `<id>.part` → 刷盘 → hard link 发布 body → 独占创建 `<id>.meta.json.part` → 刷盘 → hard link 发布 meta；读侧只消费完整的 body + meta 组合。
- Global 或开发合并进程独占周期 `startRefsGc`，以有限并发清理过期引用和超过宽限期的临时文件。读失败或短读保留到下一轮。重置会话不能证明最后一个消费者已释放，提前释放由具体交互的持有者按引用 ID 执行。
- Rust `src-tauri/src/proxy_spill.rs` 边读边判定：loopback 超过 1 MiB 落盘、单响应上限 512 MiB；外部源上限 8 MiB 且仅在内存返回，不创建本地 ref。`ProxySpillManager` 仅统计在途写入与删除失败残留（合计上限 1 GiB），按物理文件身份去重不重复计费；启动清点须等前实例退出后执行一次，若清点或恢复失败则本次运行拒绝新的 Rust spill，不运行长期后台配额任务，仅在后续请求到来且到重试时间时有上限重试。
- SSE 由 `src/server/sse.ts` 按连接排队。已编号事件、正文和工具增量保持原顺序，只有明确登记且未编号的调试日志可丢弃。已有文本时间窗合并发生在编号前。单连接超过 1,000 项时记录慢读，已有 10,000 项仍无法排出时终止该连接。字节和等待年龄是诊断指标，当前没有独立的字节硬上限。

**不变量。**
- 超过阈值的大载荷走 ref 数据面，不进 SSE / IPC base64；ref 写入不得覆盖已有文件，碰撞时换 128-bit ID 有界重试；`Content-Length` 仅作提前拒绝，实际流式字节仍强制执行上限；外部源绝不返回本地 `/refs/<id>`。
- 文件系统拖入或选择的图片不走 `/chat/send` 内联 base64：≤ 10 MB 经 `cmd_prepare_user_image_attachments` 暂存至 `~/.myagents/attachments/<session>/` 后传 `attachment_ref`；> 10 MB 经 `cmd_workspace_copy_paths` 复制到 `myagents_files/` 并插入 `@path`。无绝对路径的剪贴板或浏览器 `File` 超过 10 MB 直接拒绝并提示改用文件路径入口。
- OpenAI 桥接与 `/chat/stream` 使用拉取驱动的 `ReadableStream`，按消费者节奏拉取。

**禁止事项。** 禁止把超 256 KiB 的值直接序列化进 SSE/IPC、手写 base64 往返、绕过优先级门控直接 `controller.enqueue`，或为 proxy spill 另建持久化配额日志与后台清理器。新增 SSE 事件必须**同时**登记在前端 `src/renderer/api/SseConnection.ts::JSON_EVENTS`（否则前端静默丢弃）和服务端 `src/server/sse.ts::SSE_EVENT_PRIORITIES`（否则退化为 `critical` 且触发告警）。

---

<a id="withlogcontext"></a>
## `withLogContext` + AsyncLocalStorage 日志管道

**问题。** 日志缺乏 `sessionId / tabId / turnId / runtime` 关联，逐个修改历史 `console.*` 调用成本过高；且逐条同步写盘会阻塞事件循环。

**接口。**
- `withLogContext({ sessionId, tabId, turnId, runtime, requestId, ownerId }, fn)`（`src/server/logger-context.ts`）进入 ALS 上下文。
- HTTP 中间件从 `X-MyAgents-Tab-Id` / `x-myagents-log-session-id` 自动建立上下文；Renderer 通用请求只传日志关联头，不写 CLI 执行身份；CLI 日志沿用 `x-myagents-session-id` 回退并独立校验权限。
- SDK 回合因持久 `messageGenerator` 会跨出 ALS 帧，改用模块级 `Map<sessionId|ownerId, LogContext>`（非全局单例）；Runtime adapter 在事件外层包裹 `withLogContext({ runtime })`。
- `UnifiedLogger`（`src/server/UnifiedLogger.ts`）负责活跃写入路径：1000 条有界内存队列 + 100 ms 批量落盘 + 单文件 50 MB 轮转 + 丢弃计数 + 进程退出同步刷盘。统一日志与会话日志的目录字节配额和保留期清理集中由 `src/server/log-retention.ts` 管理。
- Rust `ulog_*!` 宏支持结构化 kv 参数，既有调用零迁移；底层经 Tokio 任务 + 有界 mpsc(1024) + 200 ms 定时批量刷盘。

**不变量。** 边界层已统一挂载上下文，所有 `console.*` 自动携带关联字段；`UnifiedLogger.ts` 中禁止逐条 `appendFileSync`。

**禁止事项。** 不要为关联追踪去批量改 `console.*` 前缀、不要引入第二套 `sendLog` 通道、不要用进程级单例存关联上下文。

**为何保留自研日志模块。** 不替换为 pino / tracing-appender 是为了保持零额外运行时依赖，并完全掌控 React / Node / Rust 三端统一格式、轮转配额及崩溃日志尾部环形缓冲，详见 [`unified_logging.md`](./unified_logging.md)。

---

<a id="deferredinitstate"></a>
## `DeferredInitState` + 就绪探针

**问题。** 单一 `healthy` 信号会让前端在 Sidecar 延迟初始化尚未完成时误判就绪，导致首条消息卡住或路由无限等待。

**接口。**
- `DeferredInitState`（`src/server/readiness-state.ts`）：`pending → phase(<name>) → ready` 或 `failed { phase, error, retryable }`；阶段包括 `cleanup / skill-seed / socks-bridge / sdk-init / external-runtime-restore`。
- `GET /health`（存活别名，兼容旧探针）、`GET /health/live`（存活）、`GET /health/ready`（仅 `ready` 返回 200，其余返回 503 及结构化阶段/错误）、`GET /health/functional`（Sidecar 等同 ready；Plugin Bridge 检查近 60 秒是否成功转发至 Rust）。
- 初始化失败不提供进程内重试路由，由 Sidecar 进程重启重建；普通路由未就绪时返回结构化 503 + `Retry-After: 1`。
- Rust `wait_for_readiness`（30 秒超时 / 250 ms 轮询）由 Session ensure 与 Global 启动共用；Global 在锁外等就绪后再对外发布健康状态。

**不变量。** 存活、就绪与功能健康三种语义严格分离；前端 loading 状态挂 `/health/ready` 而非 `/health`；watchdog 优先用 ready，遇到 404 时平滑回退 `/health`。

**禁止事项。** 不要混用 liveness 与 readiness，不要恢复已下线的 `await __myagentsDeferredInit`。

---

<a id="fs-utils"></a>
## `fs-utils` (`src/server/utils/fs-utils.ts`)

**问题。** Windows junction 与 POSIX 指向目录的符号链接上，`Dirent.isDirectory()` 会返回 `false`。同时 `existsSync` / `Path::exists()` 会跟随符号链接，导致**断链符号链接被误判为路径不存在**；紧接着 Node v24 的同步 `cpSync({ recursive: true })` 可能抛出 JS 无法捕获的 C++ 异常导致 Sidecar 崩溃重启（异步 `fs.cp` 行为不同，不能据此推断同步路径安全）。

**接口。** `ensureDirSync`、`ensureDir`、`isDirEntry`。

**断链符号链接探针规则。** 执行写入或替换（`cpSync`、`fs::create_dir_all`、`fs::remove_dir_all`）前必须用**不跟随符号链接**的接口探测：
- **Node**：`lstatSync` + `existsSync` 联合判定——`isSymbolicLink() && !existsSync(p)` 即断链，先 `unlinkSync` 再写（参考 `src/server/index.ts::seedBundledSkills`）。
- **Rust**：使用 `fs::symlink_metadata`（禁用 `fs::metadata()` / `Path::exists()`）；`is_symlink() || is_file()` 用 `remove_file`，目录用 `remove_dir_all`（参考 `src-tauri/src/commands.rs::cmd_sync_system_skills`）。

---

<a id="subprocess"></a>
## `subprocess` (`src/server/utils/subprocess.ts`)

**问题。** 直接使用 Node `child_process.spawn` 时，退出时机（`'close'` vs `'exit'`）、stdin 背压、spawn 错误保留和 Web Stream 转换容易在各处实现不一致。

**接口。** 统一 spawn 封装：`exited` Promise 绑定 `'close'` 事件确保 stdio 排空、stdin 写入基于回调处理背压、保留 spawn 错误、缓存 `Readable.toWeb` 流，并配套一次性启动器 `fireAndForget()`（供 `open` / `explorer` / `xdg-open` 使用）。

---

<a id="file-response"></a>
## `file-response` (`src/server/utils/file-response.ts`)

**问题。** 在 HTTP 路由中用 `fs.readFile()` 整份读入大文件会撑爆内存。

**接口。** `fileResponse(p, { contentType })` 使用 `createReadStream + Readable.toWeb` 流式返回，非普通文件或 `stat` 失败返回 `null`；配套 `sniffMime(path)` 做扩展名到 MIME 映射。

**CORS / CSP 约束。** 控制面 HTTP 统一走 Tauri invoke 代理；仅明确登记的大载荷数据面端点（`/refs/:id`、`/api/attachment/tool/*`）允许 Renderer 原生直连 `127.0.0.1:<port>`。这类端点必须返回 `Access-Control-Allow-Origin: '*'` 并在 CSP `connect-src` 中放行（非标准 `fetch-src` 无效）。

---

<a id="context-window-suffix"></a>
## Context-window 后缀封装 (`src/server/utils/model-capabilities.ts`)

**问题。** Claude Agent SDK 对未知模型 ID 按默认窗口大小回退；大于 200K 上下文的模型若未做 Provider 级能力查询，会错误显示占用、提前触发自动压缩并过早截断附件。`CLAUDE_CODE_AUTO_COMPACT_WINDOW` 只能下调阈值，无法抬高默认上限。

**接口与规则。** 上下文长度 **> 200K 即加 `[1m]` 后缀**，先将 SDK 窗口解锁至 1M，再由环境变量钳回真实值（`builtin` 自动压缩阈值统一为 `90% × min(1M, registry)`）。SDK `normalizeModelStringForAPI` 会在发往上游 API 前剥离 `[1m]`。已知显示差异：SDK 原生 `/context` 标题显示 1M，MyAgents 占用圆环显示真实值。
- `applyProviderContextWindowSuffix(model, providerId)`：已知当前 Provider 时的首选入口；先查该 Provider 自身模型行，无对应行时回退扁平注册表，已有行但能力字段缺失时保持 unknown，不跨 Provider 拼凑；显式传入的 `[1m]` 原样保留。
- `applyContextWindowSuffix(model)`：仅在确实未知 Provider 时使用的扁平回退。
- 创建持久 SDK Query 时，须先用 `snapshotProviderModelContextLengths` 冻结同一份能力视图，再由 `buildClaudeSessionEnv()` 与所有 `options.model` 通过 `applyContextWindowSuffixForContextLength` 消费；单模型一次性调用（标题/验证/视觉）先构建 env 再按其 `CLAUDE_CODE_AUTO_COMPACT_WINDOW` 生成模型名。两种路径均禁止在异步间隔后重读 Provider 文件导致配置错版。

**不变量。**
- 所有 SDK 入口（`query({ model })`、子 Agent `model`、`setModel()`、`ANTHROPIC_DEFAULT_*_MODEL`）必须加后缀；**反向红线**：桥接层 `modelOverride`、`*_MODEL_NAME`、持久化状态及所有用户可见展示必须使用**不含 `[1m]` 的原始模型 ID**。
- 注册表键始终存裸 ID（入库与查询两侧剥离 `[1m]` 与手填 ` 1m`），不完整能力条目通过 `mergeCapabilityInto` 逐字段合并。
- LiteLLM 的 `provider/model` 仅在无精确字面量匹配且候选字段完全一致时作为尾部回退，禁止按顺序或取最大值。
- 模态能力保留 `supported / unsupported / unknown` 三态，缺失字段不得转成 `false`；图片理解模型以 Provider 模型行定义为唯一依据，推断结果只能作正向提示而不能跨 Provider 否决。

**禁止事项。** 不要仅凭营销名称声明超长上下文窗口；需要 beta header 或付费开关的能力必须由实际 Provider 配置表达。

---

<a id="sync-tauri-command"></a>
## 同步 Tauri 命令与 WebView 主线程冻结

**问题。** 同步 `#[tauri::command] pub fn` 运行在主线程（macOS 上即 WKWebView UI 线程）。命令若阻塞在 Sidecar 冷启动或文件 IO 上，即使 React 已 commit DOM 也无法完成绘制，前端调度优化无法缓解。

**排查信号。** 点击后页面无变化但 React 已 commit：用 double-rAF `chat_painted` 测量真实绘制时间，若绘制时刻与某同步命令返回时刻重合，即可定位元凶（unified 日志只记 commit 不记 paint）。

**正确做法。** 改为 `pub async fn` 并将阻塞操作放入 `tauri::async_runtime::spawn_blocking`。先克隆 `State` 内的 `Arc`，**绝不跨 `.await` 持有锁**。Condvar 等待虽无 IO 同样属于阻塞操作，不得占用 async worker；等待单会话资源时不得持有跨会话共享锁。纯内存查表类轻量同步命令无需改动。

**禁止事项。** 禁止在同步命令中等待 Sidecar 就绪、轮询、发网络请求、批量拷贝文件或执行 `kill + wait`。

---

<a id="builtin-mcp"></a>
## Builtin MCP 懒加载架构

**问题。** 若在工具模块顶层静态导入 `@anthropic-ai/claude-agent-sdk`（约 900 KB）与 `zod/v4`（约 470 KB）并立即构建 schema，每次 Sidecar 冷启动都会白白支付约 500–1000 ms 开销。当前静态 META 注册表仅含用户可开关的 `gemini-image` 与 `edge-tts`（历史 `cron-tools` / `im-cron` / `im-media` 已迁至 `myagents` CLI，动态 `im-bridge-tools` 由独立上下文模块懒初始化）。

**两层架构：**
- **META 层**（`src/server/tools/builtin-mcp-meta.ts`）：仅登记 `{ id, load: async () => ... }` 工厂函数，加载模块时不执行任何工具代码。
- **INSTANCE 层**（`src/server/tools/builtin-mcp-registry.ts::getBuiltinMcpInstance(id)`）：按需触发工厂并缓存实例，首次调用约 100–400 ms，后续命中 0 ms；失败的 Promise 自动驱逐防缓存污染。
- **设置页列表**：读取 `src/shared/config-types.ts` 的静态 `PRESET_MCP_SERVERS`（`src/renderer/config/types.ts` 仅作兼容重导出），不触发 INSTANCE 层。

**新增 Builtin MCP 步骤：**
1. 新建 `src/server/tools/xxx-tool.ts`，导出 `async function createXxxServer()`；SDK 与 Zod 的值导入必须放在工厂函数内使用 `await import(...)`，顶层仅允许轻量依赖与 `import type`。
2. 在 `src/server/tools/builtin-mcp-meta.ts` 中调用 `registerBuiltinMcpMeta({ id, load })` 注册懒加载工厂。
3. 用户可开关的 MCP 另导出纯 JS 的 `configureXxx` 与 `validateXxx`，由 `load()` 一并返回。

**禁止事项。** ESLint 强制禁止在 `src/server/tools/*.ts` 顶层值导入 `@anthropic-ai/claude-agent-sdk` 或 `zod` / `zod/v4`。

---

<a id="snapshot-helpers"></a>
## Session 配置快照封装

**问题。** Desktop、Task 与 IM 会话均持有各自锁定的执行配置快照，只有云端 Registered Agent 保持动态跟随。若把 IM 创建期的权限策略误当作动态跟随，默认配置修改会意外覆盖旧会话。

**接口。** `src/server/utils/session-snapshot.ts` 按会话归属提供独立命名入口，底层复用同一套快照构造逻辑：
- `snapshotForOwnedSession(agent, options)`：从 Agent 模板锁定 `OwnedSessionSnapshot`。
- `snapshotForImSession(agent, options)`：复用完整快照，仅在创建时写入无人值守最高权限；从 Agent 模板创建时传入 `runtimePolicy` 复用桌面路由与 Provider 约束。
- `snapshotForRegisteredAgentSession(agent, options)`：仅锁定 Runtime 身份，保留云端 Registered Agent 的动态跟随语义。
- `snapshotForForkedSession(source, legacyFallback?)`：继承源会话完整快照；已有 `configSnapshotAt` 时不借当前 Agent 配置补缺项，仅旧版未锁定快照使用调用方提供的兼容回退；`builtin` 与外部 Runtime 的 fork 共用此入口。

**Runtime 身份规则。** 完整身份由 `runtime` + `runtimeSource` 共同确定（例如 `codex/system-cli` 与 `codex/managed-provider` 截然不同）。`runtimeOverride` / `runtimeSourceOverride` 仅用于会话创建时目标 Runtime 已确定但 `AgentConfig` 尚未落盘的场景，由 helper 内部构造目标视图并调用 `buildRuntimeChangePatch` 清理不可移植的 `runtimeConfig` 字段；禁止先按旧 Agent 生成快照再在路由层事后篡改 `snapshot.runtime`。

**不变量。** 新增快照字段时须同步维护上述入口并更新 `session-snapshot.unit.test.ts`。读取侧统一经 `src/server/utils/resolve-session-config.ts::resolveSessionConfig(sessionMeta, ownerKind)`：所有自有会话（含 IM）只读已锁定元数据，Agent 回退仅限创建期与旧数据兼容；无法证实旧 IM 会话执行配置时拒绝恢复并引导新建，不得伪造快照。完整写入方向见 [`session_architecture.md`](./session_architecture.md)。

**禁止事项。** 禁止用单个布尔参数混用两种快照语义，禁止调用方自行拼装快照字段。

---

<a id="legacy-cron-migration"></a>
## 旧版 Cron 启动迁移 (`src-tauri/src/legacy_upgrade.rs`)

**问题。** 历史 `cron_tasks.json` 混杂了裸定时任务、Task 派生项、托管任务与 Loop。当前仅保留 Task 调度器；若由 Renderer 或多个 Sidecar 各自迁移，会造成重复任务、启动竞态或双调度器。

**接口。** Rust 启动流程中的 `migrate_legacy_crons_on_startup()`，固定在唯一 `TaskStore` 初始化之后、`TaskSchedulerController.initialize()` 之前执行；旧管理器仅保留一次性只读快照，不改写旧文件。

**不变量。**
- **幂等**：沿用旧 ID；同 ID 且来源匹配时仅做不回退的状态合并。
- **单调度器**：迁移完成后才恢复运行中的 Task，旧 Cron 永不启动。
- **明确分类**：At / Every / Cron 迁移为 Task；Task 关联与托管记录归并至既有 Task；Loop 与开发期 Goal 记录跳过。
- **安全回退**：不复制凭据环境变量；无法安全恢复 Provider 或工作区时创建为 Blocked Task。
- **损坏保护**：旧文件或 `TaskStore` 任一校验失败时保持只读，禁止用不完整结果覆盖原文件。

**禁止事项。** 禁止在前端挂载、Sidecar 启动或 Cron 兼容接口中触发迁移，也不要写回 `cron.task_id` 反向指针或新增独立迁移账本。

---

<a id="workspace-files"></a>
## `workspace_files` 路径安全双轨 (`src-tauri/src/workspace_files/path_safety.rs`)

**问题。** 工作区文件操作（读写、CRUD、搜索、监听）涵盖全部工作区 Tauri commands，均需防止路径穿越、系统敏感目录访问与符号链接逃逸。若各命令手写 `Path::join + canonicalize` 或 `Path::exists`，会导致：
1. **写侧**：`Path::exists()` 跟随符号链接，把断链误判为空，导致写入失败或穿透目标。
2. **读侧**：`fs::read_to_string` 默认跟随符号链接，恶意仓库中的 `evil_link → /etc/passwd` 会造成内容外泄。

**接口。** 所有 `workspace_files` 子模块只能通过下表 helper 访问路径：

| Helper | 用途 | 适用范围 |
|--------|------|----------|
| `validate_workspace_root(path)` | 校验工作区根为存在的绝对路径且通过 `commands::validate_file_path` 黑名单 | 全部工作区命令入口 |
| `resolve_inside_workspace(root, rel)` | **写侧**纯词法解析 `..`/`.` 并校验落在根内，允许目标尚不存在 | `crud`、`gitignore`、`transfer`、`save_file` 等创建/重命名场景 |
| `resolve_existing_inside_workspace(root, rel)` | **读侧**先词法解析再对路径与根双侧 `canonicalize` 并校验归属；不存在返回 `File not found` | `read_preview`、`download`、`save_file`（要求存在）、`check_paths`、`claude_md` |
| `read_preview::resolve_local_preview_path(abs)` | 原生浏览器本地目标校验：验证存在、普通文件及可读性，不读正文、不套源码大小上限 | 本地浏览器路径解析、`browser::parse_url_or_path` |
| `reject_managed_global_skill_mutation(root, target)` | **仅写操作拦截**：逐级检查真实目标、junction/symlink 与最近存在祖先，拒绝改写 `.claude/skills/*` 中指向 `~/.myagents/skills` 的链接或后代（含未创建与断链） | `save_file`、`crud`、`delete`、`transfer` 目标、`files_b64` 目标 |
| `read_workspace_file_no_follow(root, rel, max)` | 工作区附件强不跟随有界读：Unix 用目录 fd + `openat(O_NOFOLLOW)`；Windows 用 `NtCreateFile(RootDirectory, FILE_OPEN_REPARSE_POINT)` 逐级相对打开 | Space CLI 工作区附件 |
| `open_regular_file_no_follow(path, label)` | 用户显式选择本地文件的统一叶子打开器，拒绝符号链接与 Windows 重解析点 | Space GUI 附件、头像、Skill 包 |
| `system_open::validate_external_open_path(abs, workspace)` | 用户主动预览/打开普通本地文件：支持任意卷与 `~/`，保留敏感目录排除，不授予工作区写权限 | 本地预览/下载/打开及外部符号链接跳转 |
| `validate_external_read_path(abs)` | 外部绝对路径读校验：先词法黑名单，存在时再 `canonicalize` 防中间符号链接逃逸，返回词法路径保留叶子拒绝语义 | `slash`、`transfer::copy_paths`、`files_b64::read_files_b64` |
| `validate_item_name(name)` | 文件名校验：禁止空名、路径分隔符、控制符与 Windows 保留名（含尾随点/空格） | `crud` 新建与重命名 |
| `sanitize_filename(name)` | 清洗上传文件名，将非法字符替换为 `_` | `files_b64::write_unique_file` |

**不变量。**
- **单一安全入口**：全部工作区 Tauri commands 统一经 `validate_workspace_root` 与对应 resolve helper 校验；新增禁止目录只改 `commands::validate_file_path` 即全局生效。
- **写侧占位用 `fs::symlink_metadata`**：`crud.rs::slot_occupied` 与 `transfer.rs::slot_occupied` 均使用 `fs::symlink_metadata(p).is_ok()`，确保断链符号链接被识别为已占用。
- **受管全局 Skill 仅限制写入**：读取、在文件管理器中定位和复制到工作区其他位置继续允许，不得并入通用读校验或增加绕过开关。
- **有界读取防 TOCTOU**：大文件读取统一用 `File::open + take(MAX + 1).read_to_end`（上限分别以 `MAX_PREVIEW_BYTES`、`MAX_DOWNLOAD_BYTES`、`MAX_IMAGE_SIZE_BYTES` 为准），绝不先查 `len()` 再全量读。
- **校验与打开一体化**：工作区附件必须由 `read_workspace_file_no_follow` 从已验证父句柄做相对打开（Windows 共享标志无法阻止 `FILE_WRITE_ATTRIBUTES` 原地替换 junction）；Windows 临时文件发布必须配套使用 `NtSetInformationFile(FileRenameInformation)` 与同父句柄及字节计长 UTF-16 文件名，不可混用会做 DOS 路径转换的 `SetFileInformationByHandle(FileRenameInfo)` 或改成绝对路径重命名。
- **应用内重命名/移动同步**：提交成功后由 Rust 在 `workspace:files-changed:<eventKey>` 上立即发送 `{ moves: [{ oldPath, newPath }] }`；`useWorkspaceChangeSignal` 先更新路径映射再重读，保持同文档编辑缓冲与基线。保存、重命名、移动通过 `acquire_edit_mutation` 共享按工作区真实路径索引的 `KeyedLifecycleRegistry`，避免保存重建旧路径（完整编辑生命周期见 [`workspace_markdown_editor.md`](./workspace_markdown_editor.md)）。
- **下线 Sidecar 工作区 HTTP 端点**：Renderer 唯一入口为 `useWorkspaceFileService(workspacePath)`，ESLint 封禁已删除端点字面量。

**禁止事项。** 禁止写侧用 `Path::exists()` 判空、读侧用词法版 `resolve_inside_workspace`、无上限 `fs::read_to_string`、在 Rust 命令内硬编码工作区路径、手写 `.claude/skills` 前缀判断，或用路径做 watcher 停止键（必须使用 `watch_start` 返回的不透明 token + 进程 nonce）。

---

<a id="workspace-path-identity"></a>
## `workspacePath` 工作区路径相等判定 (`src/shared/workspacePath.ts`)

**问题。** 同一工作区在不同存储中可能带有 Windows 反斜杠、正斜杠或盘符大小写差异。直接用 `===` 或局部替换斜杠会导致 Task、近期会话和工作区过滤静默不匹配。

**接口。**
- `workspacePathsEqual(a, b)`：用于 `.find` / `.some` 谓词比较（支持 nullish）。
- `normalizeWorkspacePathIdentity(p)`：用于 `Map` / `Set` 键（**建表与查询两侧都必须调用**）。

**不变量。** 与 Rust `normalize_path` 逐行对齐：Windows 统一分隔符、去尾斜杠（保留根）并小写盘符/UNC；POSIX 保留大小写且反斜杠按字面处理。渲染层与 Rust 的工作区归属判断在结构上保证一致。

**禁止事项。** 比较 `Project.path`、Task `workspacePath`、Session `agentDir` 或 `defaultWorkspacePath` 时禁止裸 `===` 或内联 `.replace(/\\/g, '/')`；写回配置文件时仍保留用户原始路径。同源树内 `node.path` 比较与 `React.memo` prop 对比不在限制范围内。

---

<a id="project-agent-workspace-authority"></a>
## Project 与 Agent 工作区唯一数据源 (`src/shared/agentWorkspaceIdentity.ts`)

**问题。** 历史 `Agent.workspacePath` 与 `Project.path` 可能因目录移动、旧版重复 Agent 或跨平台路径差异而分叉。若同时用路径定位配置与工作目录，严格校验会卡住老用户，宽松 `.find()` 又会静默选错 Agent。

**接口。** 关联 Project 的调用方先定位唯一 Project，再用 `Project.agentId` 精确查找 `AgentConfig`；实际工作目录始终以 `Project.path` 为准。Renderer 与 Node 的修复与历史多出/孤立条目识别统一走共享策略，Rust 做等价的只读视图。旧字段 `Agent.workspacePath` 仅允许 `src/shared/legacyAgentWorkspace.ts` 与 Rust `im/config_store.rs` 的兼容适配器读取。

**不变量。**
- 有效 ID 始终优先于旧路径；仅在 ID 缺失或失效时按规范化路径选取持久化顺序中的首个旧 Agent。
- 新建时在 `agent-config-intent.lock` 锁内先写 Project ID，再创建同 ID 且无路径字段的 Agent，重试复用原 ID；已有会话不参与运行期自动改写。
- 历史多出/孤立 Agent 保留精确 ID 寻址与 Rust 自动启动能力；仅靠旧路径关联的关系不具备修改 Project 生命周期的权限。

**禁止事项。** 禁止恢复 `getAgentByWorkspacePath` / `findAgentByWorkspacePath`，禁止在正常 `AgentConfig`、Tauri payload 或 UI props 中重新加入 workspace 路径字段，也不要把旧路径不一致当作权限拒绝条件。「移除 Agent 和工作区」属于明确的联合删除操作，仅允许唯一精确的 `Project.agentId` 解除关联，历史路径关联不得参与。源码测试 `agentWorkspaceAuthority.guard.unit.test.ts` 锁定此边界。

---

<a id="client-action-slash"></a>
## Client-action 斜杠命令 (`src/renderer/utils/slashActions.ts`)

**问题。** 诸如 `/goal`、`/loop` 等由前端直接执行的 UI 动作命令，若注册进通用文本插入清单，会在无处理器的入口留下无效项，也会被同名磁盘 Skill 遮蔽。`builtin` SDK 的 `/compact` 走原生命令，Integrated DSH 与托管 Codex（`Managed Codex`）的 `/compact` 则由 Chat 按 Runtime 能力动态注入并提交控制操作。

**接口。**
- `CLIENT_ACTION_SLASH_COMMANDS`：渲染层唯一定义源。
- `withClientActionCommands(commands, enabled, additionalCommands?)`：宿主接入 `onSlashAction` 后注入产品及当前 Runtime 支持的动作，并保留名称与别名。
- `isClientActionCommand(cmd)`：分发时区分执行动作与插入文本。

**不变量。** 命令与其前端处理器绑定：无处理器时不显示，有处理器时保留命令名不被同名 Skill 覆盖。

**禁止事项。** 禁止将 client-action 命令加入 Rust 或 `shared` 的文本插入内置清单。

---

<a id="theme-tailwind-bridge"></a>
## Theme 包与 Tailwind utility 桥接

**问题。** 主题样式表在运行时动态加载，不会再次经过 Tailwind 编译。把裸 `@theme` 写进主题包，或只在运行时 CSS 新增变量而不同步编译期映射，会让 `font-sans`、`shadow-sm`、`rounded-*` 等工具类退回框架默认值。

**接口。**
- 运行时变量定义：`src/renderer/theme/themes/*.css`
- 唯一编译期桥接：`src/renderer/index.css` 的无值 `@theme inline`
- 构建校验：`ThemeRegistry` 校验与 `npm run verify:theme-css`

**不变量。** 主题包只提供作用域完整的运行时 Token 与适配器，不声明 Tailwind 编译指令；`index.css` 只负责把工具类名映射到语义 Token，不持有具体视觉值。新增或重命名 utility Token 时必须同步桥接并通过 `verify:theme-css`。

**禁止事项。** 禁止在 `src/renderer/theme/themes/**` 中使用裸 `@theme`、`@property` 或 `@font-face`。完整主题规范见 [`theme_system.md`](./theme_system.md)。

---

<a id="system-skill-sync"></a>
## System-skill 同步完整性门控 (`cmd_sync_system_skills` + `seedBundledSkills`)

**问题。** 将内置系统技能同步到 `~/.myagents/skills/` 时，如果先清空目标再校验源目录，打包残缺的应用会把可用副本替换为空目录；若随后仍写入版本戳，损坏状态就会被永久锁定。

**不变量。**
- 完整源定义：普通技能必须含顶层 `SKILL.md`；Cuse 另须通过元数据、完整文件清单、执行权限校验，并在版本快速路径中校验签名后的实际字节（见 [`cuse_bundle.md`](./cuse_bundle.md)）。源不完整时**保留目标既有副本**并打告警，绝不清空。
- 版本戳仅在 `missing.is_empty() && incomplete.is_empty()` 时写入；任一缺失或不完整均不写戳以便下次启动重试（平台明确跳过的技能不算缺陷）。Rust `cmd_sync_system_skills` 负责系统技能的版本化同步。Node `seedBundledSkills` 跳过系统技能，按单项记录普通内置技能的初始化结果。两者均须检查源文件。
- `src/shared/systemSkills.ts::REQUIRED_SYSTEM_SKILLS` 是始终启用的必选技能子集（Rust 侧在 `src-tauri/src/workspace_files/skills_config.rs` 维护镜像，由跨语言测试锁定一致）。读写 `skills-config.json` 时自动清除必选技能的失效禁用项，列表固定返回 `required: true, enabled: true`，禁用接口校验失败即拒绝。
- 同步后的运行时加载检查不把“目录存在”当成可用：`src/server/global-skill-inventory.ts` 在每个业务边界完整扫描一次，仅放行可信物理目录、可读 `SKILL.md` 且无强冲突证据的技能。`SKILL(N).md` 同级文件与无其他证据的 `(N)` 目录仅告警；缺 `SKILL.md`、命名冲突、全局目录内符号链接/junction 及扫描竞态则阻断。[全局清单](../../src/server/global-skill-inventory.ts)记录受阻项，其他合法候选仍可用。工作区只清理受管链接，保留原始文件。依赖指定系统技能的轮次另查候选和实际加载结果，见 [SDK 校验](../../src/server/agent-session.ts)和[托管 Codex 回归测试](../../src/server/runtimes/external-session-mock.integration.test.ts)。
- `EffectiveProjectCapabilitySnapshot.revision` 仅代表生效的 Runtime 内容，`integrityRevision` 单独追踪诊断与期望链接集合；纯告警或无实际增删链接时不触发延迟重启，两者均不入磁盘缓存。Rust 启动器复用共享 JSON 用例实现同一分类器，并跳过指向全局根目录的工作区 junction。

**禁止事项。** 禁止未验源完整就 `remove_dir_all(dst)`，禁止对不完整结果写版本戳，禁止用 watcher、后台定时或自动重命名/删除可疑目录代替边界快照校验，禁止在第三处维护必选技能名单。

---

<a id="session-runtime-config"></a>
## Session Runtime 配置入口

**问题。** Admin 重载若直接调用 SDK 的 setter 或重启方法，再配合“非外部 CLI 即 `builtin`”的预热判断，会在 Integrated DSH 会话中误启动 Claude Agent SDK，并给同一个 transcript 写入器挂上第二个 SSE 发布器，导致界面消息逐段重复。

**接口。**
- Admin 与 session 路由统一调用 `getSessionEngine().updateMcpServers` / `updateAgents`，工作区上下文从同一 adapter 获取；显式 `forceReload` 由具体 adapter 决定是否重建（`builtin` 复用延迟重启，DSH 走原生扩展同步）。
- Renderer 的 Provider 历史上下文转换使用 `src/renderer/utils/optionResolve.ts::toProviderHistoryEnv`，保留宿主托管 OAuth 的 API endpoint后再交由共享历史策略判断（订阅计费方式不能替代执行身份，详见 [`third_party_providers.md#session-切换与-history-boundary`](./third_party_providers.md#session-切换与-history-boundary)）。

**不变量。** `eslint.config.js` 禁止非 adapter 入口从 `agent-session` 导入 `setMcpServers`、`setAgents`、`forceReloadActiveSession`、`schedulePluginDeferredRestart` 或通过动态导入绕过（由 `session-runtime-boundary.unit.test.ts` 验证）。SDK 预热与 transcript 绑定在入口严格校验 `runtime === 'builtin'`，集成测试确保 DSH / Claude Code / Codex 不启动 SDK 且不重复发布正文。

`session-core/` 只保留策略与数据契约。SDK 预检和 MCP 等待归 [内置会话](../../src/server/builtin-session/mcp-prewarm.ts)，跨 Runtime 的渠道上下文读取、端口状态和管理客户端归 `server/utils/`。dependency-cruiser 检查解析后的本地运行时依赖，ESLint 拦截直接使用 SDK、进程环境和 IO 等操作。会话元数据通过 SessionStore 读写，旧索引仅由 [Rust 迁移](session_architecture.md#session-index) 处理。

**禁止事项。** 禁止在路由中自行判断 builtin/external，禁止用“不是外部 CLI”推导 SDK 归属，禁止在前端按文本去重掩盖多发布器缺陷。正文生命周期见 [`session_transcript_v2.md`](./session_transcript_v2.md)。

---

## 与其他文档的分工

- **`CLAUDE.md`**：仅保留跨任务核心约定与按需文档路由，不重复罗列 helper 清单。
- **`specs/ARCHITECTURE.md`**：记录模块归属、进程边界与主数据流；仅在这些边界变化时更新。
- **本文档**：跨模块 helper 的完整规范、接口、不变量与踩坑根因。
- **代码、Lint 与测试**：当前接口与可执行规则的唯一权威；静态检查报错须同时说明故障原因与正确入口。
