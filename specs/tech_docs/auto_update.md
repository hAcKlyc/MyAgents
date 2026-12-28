# 自动更新架构

本文档描述桌面应用自动更新的模块归属、平台差异、持久化状态机与安全约束。构建、签名与上传步骤见 [构建与发布指南](../guides/build_and_release_guide.md) 及各平台指南。

## 产品语义

更新检查与下载默认后台静默执行，仅在新版本已完整落盘可安装时向用户呈现「重启更新」入口：

```text
应用启动
  -> 延迟 60 秒首次检查；Renderer 后续每 30 分钟触发一次检查
  -> 发现新版本时发出 updater:download-started
  -> 后台下载并写入平台待安装状态
  -> 成功发出 updater:ready-to-restart；失败发出 updater:download-failed
  -> 用户主动点击后执行安装并重启
```

- **职责边界**：Rust `src-tauri/src/updater.rs` 负责检查、下载、待安装持久化、安装与重启；Renderer `src/renderer/hooks/useUpdater.ts` 仅同步事件状态、控制按钮互斥并触发安装命令，不持有更新包。
- **Debug 保护**：Debug 构建禁止真实下载与安装，防止线上版本覆盖开发包。

## 平台路径

| 平台 | 下载阶段 | 用户点击后的安装阶段 |
| --- | --- | --- |
| macOS | 临时文件原子替换更新包，随后写入版本元数据 | 从磁盘待安装字节执行安装，成功后立即受管重启 |
| Windows | 同序持久化待安装 NSIS 包与元数据 | 获取独占退出锁、清空进程树与文件锁校验通过后启动安装器 |
| Linux（Ubuntu deb） | 运行期禁用自动检查与下载 | 引导至发布页手动下载 `.deb` 覆盖安装 |

macOS 与 Windows 的待安装包跨重启持久化，下次启动仍可检测并提示安装。Linux 当前仅分发 `.deb`，无法原地替换：Rust 在网络请求与安装入口直接拦截 Linux，Renderer 不订阅更新事件也不启定时器，设置页保留发布页链接与手动升级说明（`createUpdaterArtifacts: false` 仅控制构建产物，不可替代运行期禁用）。

## 待安装包与内存状态

macOS 与 Windows 维护以下状态：

- `pending_update.bin`：已校验的更新包字节；
- `pending_update.json`：对应版本元数据；
- `STATUS.ready`：内存中与磁盘已提交版本对应的镜像；
- `LATEST_UPDATE`：安装 API 所需的 `Update` 对象缓存。

核心一致性规则：

1. 新下载路径仅在 `save_pending_update_to_disk()` 成功后写入 `LATEST_UPDATE`（命中已下载或同版本磁盘包时直接对齐；安装期缓存未命中时经网络补取并回填）。
2. 先暂存包和元数据，再撤掉旧元数据、替换包，最后提交新元数据。两步都成功才发出 `updater:ready-to-restart`。失败时只恢复可重新核实的旧包，禁止把旧元数据与新字节配对。
3. 清理待安装状态时必须同时清空 `STATUS.ready` 与 `LATEST_UPDATE`。
4. 启动期 `check_pending_update()` 按当前版本淘汰过时元数据；安装期在同一写锁内校验 `expectedVersion == pending_version` 和 `Update.version == pending_version`，不匹配时校验失败即拒绝并清理待安装状态。
5. 新版本替换旧待安装包时，`download-started` 到 `ready-to-restart` / `download-failed` 成对结束；`download-failed` 仅表示本次准备结束，不保证旧包仍完整可装。

Renderer 的 `updateReady`、`preparing` 与启动提示框均来自上述状态；`preparing === true` 期间必须隐藏全部安装入口，防止在替换临界区触发安装。

## macOS 运行中应用包约束

运行中的 macOS `.app` 不能在后台直接替换：Tauri 安装会移动当前 `.app`，继续运行的旧进程会丢失有效 bundle 路径，导致 macOS TCC 无法正确归因麦克风、屏幕录制等系统权限。因此 macOS 仅后台下载，用户点击安装且成功后立即调用 `request_restart`，不退回普通交互态。

## Windows installer handoff

Windows 启动安装器前必须证实安装目录不再被任何 MyAgents 进程或文件句柄占用：

1. 获取 `update-quiesce` 独占许可（Sidecar、Plugin Bridge、IM 渠道、终端、Browser 等创建入口持有共享许可），拿到独占许可后不再产生新进程；
2. 按所属模块依次停止 IM、Agent/Sidecar、终端（kill 后有界等待）与 Browser；
3. 调用 `process_cleanup` 仅针对当前安装目录与资源根目录枚举并清理残留进程（正常退出不使用此类扫描）；
4. 再次扫描残留后代，并对关键可执行文件与 bundle 文件执行 Windows 独占打开探测；
5. 进程与文件锁检查全部通过后才调用 `Update::install(bytes)`。

任一步骤失败（进程未退出、路径解析失败或文件仍被占用）均在应用内拒绝安装并保留待安装包供用户重试，绝不将用户送入 NSIS 的 Abort / Retry / Ignore 弹窗。

**NSIS 资源目录清理（自动更新与手动覆盖共用）：** 自动更新跳过旧版卸载，但 NSIS `PREINSTALL` 在进程清理后、复制新文件前完整删除安装目录下的 `nodejs/`（`PREUNINSTALL` 同步清理），删除失败立即中止，不安排重启后延迟删除，彻底避免旧 npm 嵌套依赖残留遮蔽新版（#636）。手动覆盖安装与同版本重装共用同一入口，用户 `%USERPROFILE%\.myagents` 数据目录不受影响。

**临时目录清理：** 上游安装器可能在 `%TEMP%` 留下 `MyAgents-<version>-updater-*` 目录；启动 GC 仅清理名称精确匹配、类型为普通目录且超过保留期的条目，不触碰应用数据目录中的待安装包。

## 事件与 UI 约束

`check_pending_update` 及 `check_and_download_update` 与以下四种事件共用 `{ revision, ready, transfer }` 快照。`ready` 是已提交的版本，`transfer` 是带版本的 `downloading`、`preparing` 或 `failed`，无任务时为空。App 先订阅再读取初始快照，忽略较旧的回复。只读查询可以并发，写包与安装共享 `UPDATE_IN_PROGRESS`。下载前在锁内核对 revision 和磁盘版本，不能因并发检查覆盖更新的包。

| 事件 | 含义 | Renderer 行为 |
| --- | --- | --- |
| `updater:download-started` | 新版本正在下载或写入 | 置 `preparing = true`，隐藏安装入口 |
| `updater:download-failed` | 本次准备失败 | 清除 `preparing`；不假定旧包仍完整 |
| `updater:ready-to-restart` | 新版本已就绪可安装 | 置 `updateReady = true` 并展示版本号 |
| `updater:download-progress` | 有总量才显示百分比，传输结束后转入校验和写盘 | 面板和关于页独立订阅 `useUpdateProgress`，100% 仍不能安装 |

`CustomTitleBar`、Settings、`ReleaseNotesPanel` 与启动提示框统一消费 `useUpdater` 状态，禁止各自独立推导更新状态。

面板打开时独立请求两项信息。固定地址的 `fetch_release_history` 只读公开说明，经通用代理限时 15 秒、最多 4 MiB，不跟随重定向。Vite 构建从 CHANGELOG 生成随包历史，面板先展示本进程最近一次校验通过的完整记录或随包历史，拒绝删版、倒退或错误响应。Linux 可读说明，继续手动升级。

`available_update_version` 只查询平台清单，不下载或写缓存。关于页「检查更新」和面板「下载更新」复用原有检查并下载命令。运行版本、阅读版本、公开最新版和安装目标相互独立。安装前经 App 原有退出确认和持久化，向 `install_pending_update` 传入点击时的 `expectedVersion`。目标改变需重新点击。

## 网络与发布契约

公共记录协议和回读流程见[发布指南](../guides/build_and_release_guide.md#更新记录协议)。JSON 不决定安装资格、签名或下载地址。

- 更新端点、公钥与权限以 `src-tauri/tauri.conf.json` 及 capability 配置为准。
- 更新下载属于通用网络请求，走 `proxy_config` 通用代理策略，不走 loopback。
- macOS 与 Windows 由本地发布脚本校验产物与签名后上传清单；仓库 `Release (Disabled)` workflow 当前停用。
- 应用拒绝降级，服务端或 CDN 返回的旧版本不得覆盖更高的当前版本或待安装版本。

## 验证清单

确定性测试覆盖：待安装包的替换与两步落盘失败处理、清理与缓存一致、降级与版本不匹配拒绝、并发下载终态、Windows quiesce 与文件锁校验、临时目录 GC 边界及多入口 UI 状态一致。

发布前须在各平台已签名安装包上完成真机验收：后台下载、重启恢复待安装状态、点击安装、旧进程树完全退出、应用重启并升级至新版本。

<a id="session-upgrade"></a>
## 升级后会话历史打不开

- 旧版仍在退出时先等后台会话结束。若出现重试提示，正常退出残留宿主后再试。不要强杀仍在保存的进程。
- 检查数据卷空间、账户权限和本地文件锁支持。未发布前保留 `sessions.json` 与所有临时文件。同一会话若同时有两种正文，应用优先使用身份已确认的 V2，原样保留 V1。仅有 V1 的会话在首次实际打开或执行时升级，升级前可从历史列表找到，搜索暂不收录。无需手动移走旧正文。勿按大小或修改时间选择或移除任一份。发现损坏、重复 ID、异常正文或索引缺失时先在隔离副本上核对，包括可能存在的 [独立恢复副本](session_transcript_v2.md#生命周期与显式操作)。不要把截断部分静默丢弃。
- 生效目录存在后以 [SQLite 库](session_architecture.md#session-index)为准。关闭宿主、后台任务及 Sidecar，备份整个数据目录，保留 `index.db-wal` 及相关文件。在副本上运行 `PRAGMA integrity_check` 并比对 `identity`、`catalog.store_id`、会话 ID、正文、附件和恢复意图。确认同步时点后整套恢复，重启并复核最后新增、改名、删除和未决任务。损坏范围未知时停止恢复，保留所有原件。
- 自动更新仍拒绝降级。确需手动退回 0.6.3 时，先正常退出并备份整个数据目录，旧版读取 `sessions.json`，异常退出可能只看到上次成功更新的列表。两版共用正文和附件，删除会影响两边。切回新版时，已有元数据以 SQLite 为准，旧版新增会话通过校验后补入。保留有冲突的原件，勿将 `sessions.json.pre-sqlite` 当作最新备份。详见[会话兼容范围](session_architecture.md#session-index)。
