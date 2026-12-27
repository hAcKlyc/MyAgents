# Sidecar 冷启动性能架构

> 本文说明 Sidecar 冷启动的执行顺序、就绪状态机与性能优化约束。具体耗时受机器性能、Runtime 与 MCP 配置影响，排查时以启动日志中的计时点为准。
> 核心策略：**尽快监听端口 → 延后非必要初始化 → 重型模块与 MCP 按需加载**。

## 总览

冷启动路径上的四项关键优化：

1. **Rust 侧分级健康探测** — 尽快确认 Sidecar 监听并就绪；
2. **Node `main()` 启动重排序** — 监听前仅做轻量初始化，重活推迟到监听后；
3. **Tab 快速路径** — Tab Session 跳过重复的 MCP 磁盘扫描；
4. **Tier 2 懒加载** — Admin、OpenAI bridge、ZIP 解析、Runtime 实现与内置 MCP 按需动态导入。

## Rust 侧启动时序（`src-tauri/src/sidecar/`）

`src-tauri/src/sidecar.rs` 为外观入口，冷启动核心逻辑分布在：

- `sidecar/session_lifecycle.rs`：Session Sidecar ensure 及启动后健康/就绪等待；
- `sidecar/instances.rs`：Global / Tab Sidecar 进程拉起与监控；
- `sidecar/health.rs`：`wait_for_health`、`wait_for_readiness`、`check_sidecar_http_health`；
- `sidecar/spawn.rs`：Node 与脚本定位、路径规范化及启动诊断。

关键约束：

- TCP 快速探测失败后按 `sidecar/health.rs` 的有界退避重试；TCP 连通后立即发起首次 HTTP readiness 探测，随后按 `20 / 40 / 80 / 150 / 250 ms` 轮询，单次 HTTP 与 sleep 共用同一截止时间。
- 进程存活检测使用非阻塞 `try_wait()`，不额外增加固定 sleep。
- 分配候选端口时仅尝试绑定 IPv4 回环地址，不监听、不启用地址复用。macOS 上允许地址复用时，已有通配监听可能与回环监听重叠，导致新进程启动前的健康探测命中其他服务。该检测不在进程启动期间持有端口。
- `/health/ready` 成功响应须包含 `state: ready`。单次 404 不能判定就绪。仅当 `/health` 成功返回 `status: ok` 且下一次 `/health/ready` 仍为 404 时，兼容仅支持 `/health` 的旧版。探测共用原超时预算。
- TCP 连通只表示进程存活。Global 初次启动与监控重建均在管理器锁外等待 `/health/ready`，通过后再校验进程代次与持有者并发布 `healthy` 与 CLI 端口；Session 同样在各自生命周期入口等待 readiness，避免把 TCP 连通当路由可用导致启动期一次性请求收到 503。

## Node Sidecar `main()` 重排序（`src/server/index.ts`）

**监听端口前仅执行轻量步骤：** `ensureAgentDir` → `initLogger` → `setSidecarPort` → `createBridgeHandler`，随后 `honoServe` 绑定 `127.0.0.1:port` 让 Rust 尽快通过探测。

**监听端口后按进程角色执行延迟初始化：**

- **Global**：应用级数据保留/迁移清理、OAuth 定时刷新调度器；
- **公共**：bundled skill 释放、插件目录初始化、SOCKS 桥接；
- **Session**：OAuth 版本观察器、`initializeAgent`、外部 Runtime 恢复、启动横幅。

这样 Global 不会为 Settings 或 Provider 一次性操作创建多余 Session 或常驻 Query，Session 进程也不会重复跑全局迁移与清理。bundled skill 释放保持幂等，确保更新后即使先启动 Session 进程也能立即看到必需系统 Skill。

`schedulePreWarm` 与 SDK 内容绑定仅面向 `builtin` Runtime，不得以「非外部 CLI」推断 SDK 归属——Integrated DSH 拥有独立原生进程，误绑定 SDK 会导致同一历史挂上双份 SSE 发布器。

`DeferredInitState` 是路由级就绪唯一状态机：`sidecar-composition.ts` 在解析请求体前先拦截未知路由和角色不匹配的请求；其余路由除 `/health/*`、`/refs/:id` 外统一经门禁检查，未就绪时返回结构化 503。`/health/live`、`/health/ready`、`/health/functional` 分别表达存活、就绪与功能健康（单进程开发模式需 `start_dev.sh --dev-union` 显式开启，生产仅存在 `global` 与 `session` 两种角色；详见 [`pit_of_success.md`](pit_of_success.md)）。

App 启动时 Rust 异步探测登录 Shell 的 PATH 与终端代理，新 Sidecar 直接复用已发布快照；首个 Sidecar 若早于探测启动，则通过 `warmupShellPath()` 共享同一次异步探测；已有 Sidecar 保留初始启动环境。

## Tab 快速路径

`initializeAgent` 为 Tab Session 传入 `resolveWorkspaceConfig(..., { includeMcp: false })`，跳过重复的 MCP 磁盘扫描并复用同一次元数据读取。新建 Tab Sidecar 通过 `/api/mcp/set` 接收配置，接入已有 Sidecar 则采纳其运行中配置，方向由 [`session_architecture.md#71-sidecarconfigdisposition`](session_architecture.md#71-sidecarconfigdisposition) 决定，避免重复扫描引起指纹漂移与 Query 重启。

## 外部与集成 Runtime pre-warm：进程就绪 ≠ MCP 就绪

Sidecar `/health/ready` 仅表示 Node HTTP 路由可用。Codex、DSH 与 Antigravity 各自的预热终点见 [`multi_agent_runtime.md#64-pre-warm`](multi_agent_runtime.md#64-pre-warm)。

托管 Codex（Managed Codex）还存在一层异步 MCP 启动边界：`initialize` 完成后 `app-server` 已存活，但注入的 MCP 仍在异步初始化。`CodexRuntime.startSession()` 在 `thread/start|resume` 边界消费自请求触发起算的 10 秒绝对宽限期（原生 `startup_timeout_sec=60` 是单次服务启动上限，不延长前者）。宽限期满即放行基础轮次，后台持续观察状态与工具目录并在就绪后更新当前 Session（若启动时尚未把本地 MCP 注入进程，则在空闲边界换代并自动预热）。该宽限期不覆盖用户原生目录配置；进程退出或 RPC 失败仍按启动失败处理。

MCP 定义在交给 Runtime 前保持可执行：`mcpServerArgs[id]` 仅作预设附加参数，不替换基础命令与包参数。标准 `playwright` 通过随包 Node 启动锁版 stdio CLI。保留 ID `myagents-browser` 转换为当前 Session 端口的 HTTP 入口，凭据绑定当前 Runtime 代次。两项都允许未就绪时放行基础轮次。发现不启动托管浏览器，首次真正用页才向 Rust 申请分配。参见[托管浏览器](./managed_browser.md)。

## Builtin 控制面、轮次元数据与 MCP 就绪

三项信号含义严格区分：

| 信号 | 实际含义 | 不能证明 |
| --- | --- | --- |
| `Query.initializationResult()` | SDK 子进程控制面就绪并返回初始化信息 | 所有 MCP 已连接 |
| 流式 `system_init` | 当前轮次的 model / tools / session 等元数据 | 子进程直到此时才启动完毕 |
| `Query.mcpServerStatus()` 与实时目录 | 当前 MCP 连接态与可用工具 | 整轮执行已完成 |

`builtin-session/lifecycle.ts` 维护 `sdkControlReady` 与精确 Query 实例身份：启动时异步观察 `initializationResult()`，仅在仍属当前 Query 时更新状态；入队与启动态依据 `systemInitInfo || sdkControlReady` 推进为 `running / starting`，避免预热后的慢首轮长时间卡在「AI 启动中」。进程中止、Query 重建或进程替换（注：旧桌面 `POST /chat/reset` 接口已退役，新对话统一由 Rust 生命周期入口新建并交接）均同步撤销旧 Query 身份并清空初始化状态，防止迟到事件污染新 Query。

每次 Query 启动捕获 Product Session ID 与预期 SDK ID：`system_init` 仅在身份有效、Product 绑定未变且原生 ID 精确匹配时更新元数据。

MCP 连接为非阻塞：每个 Query / MCP map 代次建立一次 10 秒绝对派发宽限期（桌面、IM 与注入队列共享剩余预算），期满至少观测一次真实状态即放行基础轮次，低频观察器持续同步晚就绪状态与目录并校验代次。`classifyMcpFailure()` 将底层故障映射为有限错误码，不向前端透传原始命令、路径或凭据。`/api/mcp/retry` 经 `SessionEngine` 处理当前选中且失败（托管 Codex 含已停止）的 MCP，回执仅代表重连已受理，不写配置或历史。pre-warm 创建的即为后续复用的真实 Query，不得假设首条消息必然经过冷启动分支。

## Tier 2 懒加载与 OAuth 维护

- **重型模块按需导入**：Admin、OpenAI bridge、ZIP 解析与具体 Runtime 实现均在首次调用时动态导入（标题生成复用同一入口）；DSH 的 `SessionEngine` 可同步选中，原生 Runtime 与存储管理按需加载。尽管生产产出单文件 bundle，按需导入仍避免启动期模块执行与 schema 构建开销，并由 `.dependency-cruiser.cjs` 拦截静态回流依赖。
- **Builtin MCP 两层注册**：可开关进程内 MCP 在 `src/server/tools/builtin-mcp-meta.ts` 仅注册轻量元数据，启用、校验或会话需要时再初始化 SDK / Zod 实例，详见 [`sdk_custom_tools_guide.md#两层-lazy-registry`](sdk_custom_tools_guide.md#两层-lazy-registry)。设置界面直接读取静态 `PRESET_MCP_SERVERS`（定义于 `src/shared/config-types.ts`），与运行期实例解耦。
- **Custom MCP OAuth 刷新**：凭据持久化由 `src/server/mcp-oauth/state-store.ts` 管理，Global Sidecar 为唯一的定时主动刷新调度方，Session Sidecar 启动时只建立版本基线并监听变化。每次授权、刷新或撤销在锁内递增单调 `tokenRevision`，刷新回包必须经 `setServerTokenIfRevision()` 做 CAS 写回（期间若发生撤销或新授权则丢弃旧回包），写盘失败直接向调用方报错。

## 冷启动退化排查清单

Tab 打开明显变慢时，按以下顺序排查：

1. **`src/server/tools/*.ts` 顶层是否误加了 SDK / Zod 值导入？**（ESLint 静态规则应会拦截）
2. **`src/server/index.ts` `main()` 在监听端口前是否加入了同步重操作？**
3. **新增路由是否绕过了 `DeferredInitState` 门禁？**（除 `/health/*` 与 `/refs/:id` 外均应过门禁）
4. **Tab Session 是否误开启了 MCP 磁盘自解析？**（检查 `initializeAgent` 的 `includeMcp` 参数）
5. **热路径是否存在未缓冲的高频日志输出？**
6. **首条用户消息是否全程卡在「AI 启动中」？** 核对日志 `[agent] SDK control plane ready in`，并检查所有进程替换与 SDK 内部 Query 重建点是否同时清理了 `systemInitInfo` 与 `sdkControlReady`。
7. **外部 Runtime 日志是否正确区分派发宽限与能力终态？** 检查托管 Codex 日志中的 `MCP dispatch outcome=ready|released` 与 `releaseReason`。
8. **同一 Codex 进程每轮首响是否固定慢约 30 秒？** 核对注入 MCP 启动配置中的 `startup_timeout_sec=60`，确认基础包参数未被 `mcpServerArgs` 覆盖。

## 相关文档

- 启动就绪状态机与 MCP 懒加载检查：[`pit_of_success.md`](pit_of_success.md)
- 内置 Node.js 路径与 PATH 注入：[`bundled_node.md`](bundled_node.md)
- Sidecar 拓扑与控制面/数据面：[`../ARCHITECTURE.md`](../ARCHITECTURE.md)
