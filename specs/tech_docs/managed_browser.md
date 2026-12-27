# 托管浏览器工具

`myagents-browser` 是工具页提供的应用自有 Playwright MCP；普通 `playwright` preset 与 Tauri `BrowserPanel` 页面预览分别维护独立的配置与生命周期。

## 职责分工与生命周期

1. 全局可以同时启用两个工具。具体会话、Agent 默认或任务只选择一个。对历史双选先暂停两项，再与全局可用范围相交，保留存量选择供修正。任务缺省跟随、显式空集合和显式列表分别处理。
2. Rust `browser_resource.rs` 按 `managed-browser-runtime.json` 管理官方 Chromium。用户从工具卡主动安装，完成后手动开启。检查浏览器是独立操作，托管自检经 Rust 创建无登录的临时分配，标准自检使用独立临时环境。自检通过需读回本地页内容并关闭。持久配置或外部浏览器仅检查配置。读取状态或申请新分配时，以同一份安装记录复核授权、版本和可执行文件，缺件后提供修复入口。读取不会启动下载，迟到的检查不能覆盖安装进度。文件的轻量检查无法代替真正启动浏览器。
3. Runtime 将 `myagents-browser` 的产品标记 `__browser_host__` 换成本 Session 既有端口上的 `/mcp/playwright`。凭据只用于该代 Runtime 的本地发现和调用。入口核验 Host、Origin、Bearer 与 MCP ID。列目录、GET 和初始化不分配浏览器。Global 不运行 MCP 执行入口。
4. `session-engine/browser-execution.ts` 根据当前轮次、产品会话和配置核对授权。`browser-host/session-browser.ts` 管理同一会话的操作顺序、截止时间、人工接管与最后业务连接断开后的 15 秒宽限。首次真正用页由 Rust 验证实际 Sidecar 出生代次、owner、产品会话及工作区，返回精确的分配 ID 和访问凭据。控制操作由 Tab API 经 Rust 转发，绑定产品会话和本次页面实例。接管时保留页面，交回前重新识别标签。
5. Rust `browser_runtime_authority.rs` 按资源版本和有头模式管理 Worker，启动时预留槽位。每组一个 Node 进程，一套 Chromium，最多五个会话。十路同模式从空池启动，在预算允许时使用两组。每份分配按需创建一条 Node 执行线程，在单独的 Playwright 连接中持有一个 Context。同步脚本阻塞限于所在执行线程。浏览器主进程或 Worker 退出会使同组旧页面失效。
6. `worker.ts` 只接受本机内层调用。`worker-allocation.ts` 监督线程和重操作并发，`worker-execution.ts` 对接真实 MCP，核对目录、页面引用、弹窗与保存结果。Rust 独立监督 Worker 及其子进程、冷却、容量和空组回收。恢复由新需求触发，保留本次窗口模式，旧句柄和提交不能重放。无头首开失败后，快照等操作不会启动可见窗口。下一次导航省略模式时仍使用无头，首次分配成功前允许显式更改，关闭后重新取默认值。Rust 在来源结束时收回分配，关闭前端 Tab 不等于结束所有 owner。

## Runtime 接入与侧栏边界

### 各 Runtime 接入

- 内置 Claude SDK 按 Query 生成发现凭据。托管 Codex 和系统 Codex 按独立来源接入，优先使用原生线程和服务名定向观察。旧系统 Codex 会话保留原选择版本规则。Antigravity 依赖原生 ACP 能力与可确认的清单。系统 Claude Code CLI 不自动注入这两个产品工具。
- Integrated DSH 通过 `projectDshManagedBrowser` 在启动、恢复和扩展替换时核准 Product Session。凭据只存于当代反向绑定，不能写入公开快照或启动参数。参见 [DSH 集成指南](./myagents_dsh_integrated_runtime.md#6-prompt-与扩展)。本地开发的上游改动只有经过正式依赖交接后才进入发行产物。
- 标准 `playwright` 经 `utils/mcp-command.ts` 启动随包 CLI。仅缺省参数添加 `--isolated`，显式空列表保留持久语义。浏览器二进制按 CLI 参数解析，缺失时不切换到托管。持久目录由原生浏览器加锁，应用不清锁。
- 同一会话开文件和标准浏览器时，Claude SDK、Codex 和 ACP 分别申请普通工具和浏览器的启动名额。文件就绪不能代替浏览器就绪。没有逐服务报告的 ACP 按连接释放或原租约到期结算。原生同名服务沿用原生身份。
- 内置 Claude 已预热并注册的标准 Playwright 可在首轮使用。冷启动时 SDK 的 `setMcpServers` 与工具权限 Hook 共用控制流，握手挂起会拖住文件工具。等前台轮次、后台工作和待派发输入均结束后再接入。冷启动的单轮任务因此可能用不到标准工具。下次有新输入而握手未完成时，只在交给 SDK 前短暂等待，超时则换掉空闲实例，保留尚未交付的输入。
- Codex 调用出现原生传输故障后，定向查询可能返回旧工具清单。旧计数不能恢复就绪。普通网页操作失败和传输故障分别处理。
- 两种预设的连接状态以原生观察为准。未报告、故障、停用中与实际打开页面分开呈现。对话仍可继续使用其他已就绪工具。

### 侧栏 `BrowserPanel` 边界

侧栏 `Chat` 仅发出显式导航请求（即使重复打开同一地址也会生成新请求），当前 URL 以 `BrowserPanel` / 原生 WebView 为准。窗口显隐、分屏/全屏切换与语言变化不得重放已消费的请求；WebView 创建期间保留最新请求，待原生实例就绪后再导航。

地址栏仅接受网址或本地路径，不提供搜索引擎跳转：`localhost` / IP 缺省 HTTP，普通域名缺省 HTTPS；本地文件访问仍由 Rust 路径安全模块校验。停止加载走独立的 `cmd_browser_stop`（`window.stop()`），刷新、后退、前进与导航错误反馈受同一生命周期令牌约束。完整网页崩溃状态机与弹窗/下载不在本控制面保证范围内。

## MCP 取消与请求收尾

- 以连接及带类型的 JSON-RPC ID 匹配取消。支持旧协议批消息时逐条登记，新版不支持的批次整批拒绝。DELETE 先停接新请求、取消相关等待、限时排空 POST，再关闭 transport。发现连接断开不释放其他业务连接。SDK 的 JSON 响应回收补丁由 `scripts/patch-mcp-json.mjs` 核对 ESM 和 CJS 原文件摘要。
- 请求入队时记录轮次、执行根和当前文档代次。脚本、链接、后退或切换标签使目标变化时，旧引用和排队的按键都须重新确认目标。首次脚本取得页面前排队的变更也不能跨页执行。
- 脚本触发弹窗时，模型会收到处理提示。弹窗响应须来自同一连接和执行轮次。按提示传 `modalRef`，同类首个同步弹窗兼容省略，之后须精确匹配。两次调用之间自行弹出的对话框，在下一次工具操作时提供当前引用，拦下的原操作不自动执行。只有匹配的弹窗响应或停止才能越过普通操作，必须等真实回调结束才放行。
- 交回时按实际页面对象重新定位，保存和快照返回后都复核目标。关页导致相邻标签补位时继续保持人工控制。周期任务终态收回本轮新开的无人使用页，已接管的页面和原本打开的桌面页面保留。Goal 正常延续可继续用页，未决步骤退场不清除原有记录。
- 旧进程无法确认关闭时，在原有关闭期限内等待 Rust 监督器证明该分配已退场。等待期间不重复派发业务操作。无法确认仍计入容量，异常退场计入冷却。
- 接管等待超时只暂停新操作，用户可再接管或明确关闭页面。只有已确认人工持有能跨越 15 秒断连宽限。交回确认包丢失时向同一分配核对实际页面。执行超时或取消时退回分配并核对 Context 退出。释放应答丢失保留原标识，确认退场前不得重开。无法证实释放时由 Rust 隔离所在组。
- `SessionStore.updateBrowserExecutionMarker` 在首次可能改变外部状态前，向当前会话写入原执行归属的摘要。遇到中断保留未决事实，同一执行不得自行重做。正常清除需要可信的原生工具结果与完成终态。未决事实不携带网页内容、参数、账号或凭据。此保护覆盖产品可识别的托管操作，无法保证任意脚本或外部网站恰好执行一次。

- Worker 报脚本异常不能证明网页未提交。网页结果未知时禁止同一执行再次变更，仍可核查存活页。若产品已有正常结果，但交付失败、断开时仍无原生收件或收到错误回执，标记为交付未确认。HTTP 写完本身不足以清除持久标记。独立新请求不继承旧执行的提示。取消时立即切断旧页面的分配，后续导航在确认退出后执行。旧 HTTP 回包断开仅影响原执行的等待者。
- 托管点击、按键、输入、填表、选择、拖动、上传、处理弹窗和脚本求值都可能触发提交。Worker 若因回包上限裁掉这类操作的正文，会保留可交付的前缀并提示交付未确认，即便截断的只是自动附带的页面快照。这可能保守地暂停同一执行后续网页变更。可以用 `browser_snapshot` 核对原页，其他工具可继续。导航、主动快照与省略截图预览沿用各自的限量策略。配套 DSH 对托管正文另验 128 KiB UTF-8 总预算，不能把超出的部分静默当作已收件。

## 长页面与历史

随包控制代码按原文件摘要验证后再构建，升级时重审 `scripts/playwright-control-patches.mjs`。单页的网络、控制台各保留最多 500 行、2 MiB 的可显示数据。超限时提示省略数量。托管和随包标准 stdio 对控制台的非元素参数单独计数，沿用 Playwright 的普通回收上限（每连接约一万个），淘汰时一并释放 Chromium 远端对象。长期保留 `consoleMessage.args()` 的脚本应尽快读取值，最旧的参数可能已被回收。普通脚本句柄和元素句柄仍使用锁版原规则。自定义 MCP 使用自己的依赖。

## 登录状态保存与兼容

- **隔离与共享边界**：Context 按 Product Session 隔离，但持久登录态由当前系统用户共用的 Rust `browser_identity_store.rs`（`~/.myagents/browser-identity-store.json`）保存，不按 Session 或工作区拆分。新建 Context 从共享快照加载 Cookie，同一 Context 在重连窗口内复用内存态；不能把 Context 隔离误解为多账号数据隔离。
- **仅保存 Cookie 与防抖提交**：为避免全量 `storageState()` 创建历史 origin 临时页引发界面闪烁，登录态有意仅保存 Cookie。Rust CAS 存储是唯一持久化数据源，Context 同时记录已确认基线与实际观测基线，避免反复提交被其他会话否决的旧版本。750 ms 防抖 checkpoint 提交期间若产生新变更，会记录一次待采样状态并合并为后续快照；关闭流程同样等待这次新快照完成，且循环结束与在途标记释放在同一 continuation 内完成，避免微任务间隙漏掉新触发。保存失败按既有单次重试与诊断策略关闭 Context，不承诺跨进程崩溃无损。
- **分区 Cookie 与 Schema 升级**：Cookie 实体键包含 `name / domain / path`；分区 Cookie 额外包含 `partitionKey` 与 Chromium 的 `_crHasCrossSiteAncestor`（缺省 `true`，与安装版适配器一致），不同分区的更新、删除与 CAS 彼此独立。身份存储 Schema 2 自动读取并升级 Schema 1，保留状态、修订号与非 Cookie 元数据；因旧三元键无法还原分区（尤其是删除记录），迁移时在 `keyRevisions` 中转为不可再推进的 `cookie-legacy:` 族级围栏，保护旧快照同时让后续分区操作推进各自精确键。已被旧代码覆盖的 Cookie 无法还原，且不支持降级回旧版本读取器。

## 工具能力与验证

首次导航可选 `headless`，默认有头。显式关闭后才重新选模式。无头可读快照和截图，人工操作需先说明关页风险。默认工作区产物放在 `.myagents/browser-artifacts/<产品会话>/`。托管保留 `browser_run_code`，现有权限和信任边界仍然适用。执行线程负责调度与故障隔离，不能作为任意脚本的安全沙箱。

- `node scripts/build-browser-worker.mjs` 生成开发和发行 Worker。目录基线由 `node scripts/browser-catalog.mjs` 核对。控制包补丁随锁版维护，变更时复测标准 CLI、托管线程、弹窗、引用和进程树。
- `src/server/browser-host/` 单测覆盖连接、取消、权限、存储及生命周期。设定 `MYAGENTS_BROWSER_SMOKE_EXECUTABLE` 指向隔离测试可执行文件后，在回环环境运行 `gateway.integration.test.ts` 与 `scripts/browser-worker.test.mjs`。Rust 进程测试单独验证故障监督。
- `MYAGENTS_BROWSER_STRESS=1 node --expose-gc --test scripts/browser-json-transport.test.mjs` 核对保留连接时的 JSON 响应映射。版本交付还需要在各目标系统上复核桌面接入、资源、完整进程树和长时间运行。
