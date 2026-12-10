# 托管浏览器工具

`myagents-browser` 是工具页提供的应用自有 Playwright MCP；普通 `playwright` preset 与 Tauri `BrowserPanel` 页面预览分别维护独立的配置与生命周期。

## 职责分工与生命周期

- **Chromium 资源管理**：Rust `browser_resource.rs` 按随 App 发布的 `managed-browser-runtime.json`（每平台锁定一份官方有头 Chromium 归档）负责安装、校验与发布可执行路径。首次安装由用户在工具卡触发，已有可信安装记录时可随 App 要求更新；Global Sidecar 直接消费 Rust 发布的路径。托管工具目录移除上游 `browser_install`，直接调用时返回产品安装入口；普通 Playwright preset 沿用自身资源规则。
- **能力校验与会话绑定**：Rust `BrowserRuntimeAuthority` 按 Product Session、workspace 与调用来源/宿主进程代次校验能力凭证。Host 的懒加载 Context 获取器与工具后处理均读取当前连接绑定；临时会话转为正式会话时同步迁移已排队的 checkpoint 定时器。正在创建/关闭的 Context 或归属冲突均保留 rekey 互斥围栏，禁止猜测合并。
- **共享浏览器与重连窗口**：Global Sidecar `BrowserContextRegistry` 持有共享 Chromium 实例及按 Product Session 隔离的 Context，每个 MCP backend 仅借用 Context。传输断开后保留 15 秒重连窗口，真正关闭由 Registry 统一负责。关闭 Playwright 自带的 SIGINT / SIGTERM 处理器，进程信号退出前先完成产品侧排空与状态保存。
- **借用代理资源清理**：借用代理追踪事件监听器与路由，清理单个 backend 不得关闭底层 Context。Page 关闭时释放该页监听记录，`once` 触发后立即移除追踪记录；选择/排序引用由真实 Context 的 Page-close 观察器清理，跨越 backend 断开后的重连窗口。

## Runtime 接入与侧栏边界

### 各 Runtime 接入

Claude Agent SDK（`builtin`）、托管 Codex（`Managed Codex`）、Integrated DSH 与 Antigravity CLI 在各自适配器中，将 `myagents-browser` 的 `__browser_host__` 产品标记解析为 Rust 签发的 HTTP 能力凭证（Antigravity 在建立或恢复会话时经 CLI 的 ACP HTTP MCP 能力接入）。

Integrated DSH 在首次启动、恢复与运行时扩展替换中共用 `projectDshManagedBrowser`：先以标准 Product Session ID 完成会话归属确认，再申请凭证，禁止使用 DSH 内部原生 Session ID；已有会话的 MCP 选择无需迁移。在下一轮 Root turn 开始前，扩展管理模块沿串行替换边界刷新浏览器组件与请求级凭据，不重新扫描磁盘 Skill、也不重复触发全量能力发现；真实 `Authorization` 仅存于当次进程代次的反向凭据绑定中，不写入公开快照、命令行参数或配置文件，获取失败仅降级为单组件诊断（扩展平面细节见 [DSH 集成指南](./myagents_dsh_integrated_runtime.md#6-prompt-与扩展)）。

普通 Playwright preset 沿用自身启动参数与环境，托管浏览器不读取侧栏 WebView 的 Cookie。

### 侧栏 `BrowserPanel` 边界

侧栏 `Chat` 仅发出显式导航请求（即使重复打开同一地址也会生成新请求），当前 URL 以 `BrowserPanel` / 原生 WebView 为准。窗口显隐、分屏/全屏切换与语言变化不得重放已消费的请求；WebView 创建期间保留最新请求，待原生实例就绪后再导航。

地址栏仅接受网址或本地路径，不提供搜索引擎跳转：`localhost` / IP 缺省 HTTP，普通域名缺省 HTTPS；本地文件访问仍由 Rust 路径安全模块校验。停止加载走独立的 `cmd_browser_stop`（`window.stop()`），刷新、后退、前进与导航错误反馈受同一生命周期令牌约束。完整网页崩溃状态机与弹窗/下载不在本控制面保证范围内。

## MCP 取消与请求收尾

当前安装版 Playwright MCP 不会将协议层的取消信号透传给底层工具。若直接转发 `notifications/cancelled`，协议层会抑制最终响应，导致 JSON HTTP 请求在工具结束后仍永不返回。

为此，Host 在公开 transport 的收发边界记录未完成的 request ID 及其 acquisition signal：

- 合法取消仅匹配同一连接上的对应 `tools/call`（即使取消通知与调用同批且早于懒加载工厂到达也会保留取消标记）；已开始执行的工具继续自然完成并返回正常终态，协议层不再因取消通知静默吞掉回复，请求计数在 HTTP 等待结束后释放。
- 扩展替换、能力回收、`DELETE` 与应用关闭走同一停用入口：先取消连接的 acquisition signal，再等待在途操作排空（即便工具已入队而懒加载工厂尚未挂载等待器，后续获取也能读到取消状态）。批量消息遵循同一传输策略。
- 取消请求不等于强杀正在执行的 Playwright 操作；Host 不会提前伪造完成，也不会在仍有在途操作时销毁对应 Context。

## 登录状态保存与兼容

- **隔离与共享边界**：Context 按 Product Session 隔离，但持久登录态由当前系统用户共用的 Rust `browser_identity_store.rs`（`~/.myagents/browser-identity-store.json`）保存，不按 Session 或工作区拆分。新建 Context 从共享快照加载 Cookie，同一 Context 在重连窗口内复用内存态；不能把 Context 隔离误解为多账号数据隔离。
- **仅保存 Cookie 与防抖提交**：为避免全量 `storageState()` 创建历史 origin 临时页引发界面闪烁，登录态有意仅保存 Cookie。Rust CAS 存储是唯一持久化数据源，Context 同时记录已确认基线与实际观测基线，避免反复提交被其他会话否决的旧版本。750 ms 防抖 checkpoint 提交期间若产生新变更，会记录一次待采样状态并合并为后续快照；关闭流程同样等待这次新快照完成，且循环结束与在途标记释放在同一 continuation 内完成，避免微任务间隙漏掉新触发。保存失败按既有单次重试与诊断策略关闭 Context，不承诺跨进程崩溃无损。
- **分区 Cookie 与 Schema 升级**：Cookie 实体键包含 `name / domain / path`；分区 Cookie 额外包含 `partitionKey` 与 Chromium 的 `_crHasCrossSiteAncestor`（缺省 `true`，与安装版适配器一致），不同分区的更新、删除与 CAS 彼此独立。身份存储 Schema 2 自动读取并升级 Schema 1，保留状态、修订号与非 Cookie 元数据；因旧三元键无法还原分区（尤其是删除记录），迁移时在 `keyRevisions` 中转为不可再推进的 `cookie-legacy:` 族级围栏，保护旧快照同时让后续分区操作推进各自精确键。已被旧代码覆盖的 Cookie 无法还原，且不支持降级回旧版本读取器。

## 工具能力与验证

托管工具保留 `browser_run_code` 与既有文件工具，沿用现有文件访问与 roots 行为。借用 Page 代理用于生命周期管理，不构成针对任意 Playwright 脚本的对象访问隔离承诺。

- `browser-host.lifecycle.unit.test.ts`：结合真实安装版 MCP、生产 Host / Registry 及合成 Context / 资源服务，验证取消、重试、会话归属切换、目录与直接调用。
- Registry 单测覆盖快照交错与页面释放；Rust 单测覆盖分区 Cookie 实体与 Schema 迁移。
- 打包与 API 检查锁定上游版本及资源图；正式发布验收仍需在各目标平台使用锁定 Chromium 产物实机运行。
