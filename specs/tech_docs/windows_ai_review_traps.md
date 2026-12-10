# Windows 代码审查速查清单

从 macOS 开发或审查 Windows 相关改动时的快速排查清单。完整平台架构见 [`windows_platform.md`](windows_platform.md)，WebView2 跨端行为见 [`windows_cross_platform_review.md`](windows_cross_platform_review.md)，通用封装规范见 [`pit_of_success.md`](pit_of_success.md)。

## 审查信号 → 正确做法

| 审查信号（Smell） | 正确做法 | 权威章节 |
| --- | --- | --- |
| 对 PowerShell 输出直接 `JSON.parse(stdout)`、用 `from_utf8_lossy` 解析协议、或在 UI 修乱码 | 在生成侧输出 `base64(UTF-8(JSON))` 等 ASCII 封装；用户 JSON 读边界剥 UTF-8 BOM；`lossy` 仅用于人读日志 | [`windows_platform.md#utf-8-边界与凭据-dacl`](windows_platform.md#utf-8-边界与凭据-dacl) |
| 跨模块用 `===` 或 `.replace(/\\/g, '/')` 比较工作区路径；手拼 `file://`；把 `PathBuf` 原样写入 ZIP/manifest | 比较走 `workspacePathsEqual` / `normalizeWorkspacePathIdentity`；URL 走 `pathToFileURL` / `fileURLToPath`；归档键统一用 `/` | [`pit_of_success.md#workspace-path-identity`](pit_of_success.md#workspace-path-identity) |
| 把 `resource_dir()` / `canonicalize()` 直接传给 Node / npm / URL；枚举卷并用前缀匹配查磁盘空间 | 路径离开 Rust 时调 `normalize_external_path` 剥 `\\?\`；磁盘空间走 `filesystem_capacity::available_space` | [`pit_of_success.md#normalize_external_path`](pit_of_success.md#normalize_external_path)、[`#filesystem_capacity`](pit_of_success.md#filesystem_capacity) |
| 写侧用 `Path::exists()` 判空；在业务层手写 `.claude/skills` 字符串前缀过滤 | 写侧占位用 `fs::symlink_metadata`；受管 Skill 与重解析点校验统一走 `workspace_files/path_safety.rs` | [`pit_of_success.md#workspace-files`](pit_of_success.md#workspace-files) |
| 为兼容 Windows 加 `shell: true`、拼命令字符串传用户文本，或只提供 inline 参数无文件通道 | 结构化传递可执行文件与参数数组；长文本/JSON 走 `--prompt-file` / `--content-file`；npx 走 `resolveNpxMcpInvocation` | [`bundled_node.md#npm--npx-与-mcp`](bundled_node.md#npm--npx-与-mcp) |
| 后台进程裸用 `std::process::Command::new`、只杀根 PID、`taskkill /IM`、或退出时扫描全机进程 | 短后台进程用 `process_cmd::new`；会派生后代的长进程用 `spawn_tree` 并持有 `ChildTree`（CLI / PTY 为明确例外）；`process_cleanup` 仅限恢复与更新器 | [`pit_of_success.md#process_cmd`](pit_of_success.md#process_cmd)、[`windows_platform.md#recovery`](windows_platform.md#recovery) |
| 把 Sidecar loopback URL 放进 `img`/`media`；扩宽 CSP 放行任意 CDN；漏配滚动条策略；裸用 `navigator.clipboard.writeText` | 附件走 `myagents-resource`；Widget 库走本地内联白名单；WebView 共用 `webview_policy.rs`；剪贴板走 `copyPlainText` / `copyRichText` | [`windows_cross_platform_review.md`](windows_cross_platform_review.md)、[`pit_of_success.md#renderer-clipboard`](pit_of_success.md#renderer-clipboard) |
| 直接覆盖 `config.json`；把所有 `AccessDenied` 重试或吞掉；Windows 目录刷盘写空操作或只读句柄 `sync_all()` | 配置写入走 `withConfigLock`；仅对精确瞬态锁冲突有限退避；需要目录刷盘时调用 `durable_fs::sync_directory` | [`pit_of_success.md#withconfiglock`](pit_of_success.md#withconfiglock)、[`#durable-fs`](pit_of_success.md#durable-fs) |
| 只比较 `runtime === 'codex'` 忽略 `runtimeSource`；状态探测查系统 CLI 却启动托管二进制；在活跃子进程上原地改 env | 按 `runtime + runtimeSource` 区分身份；探测与启动共用同一 locator 与 env；配置变化通过重建生效 | [`pit_of_success.md#snapshot-helpers`](pit_of_success.md#snapshot-helpers)、[`bundled_node.md#runtime-locator-与-path`](bundled_node.md#runtime-locator-与-path) |
| 把 macOS 单测或编译通过当作 Windows 行为已证实 | 明确区分纯逻辑单测与 Windows 真机烟雾测试（NSIS、WebView2、Authenticode、Job Object、无系统 Node 环境） | [`windows_platform.md#验证清单`](windows_platform.md#验证清单) |

## Review 输出要求

提交 Windows 相关审查结论时，应简明列出：

1. 改动跨越了哪些 Windows 边界，及对应的现有封装；
2. 是否命中上述审查信号；
3. 确定性测试覆盖了什么，哪些结论仍需 Windows 真机验证（未验证项必须显式标注，不将静态推理写成已证实）。

仅在出现新的、跨任务高频复现的缺陷类型时扩充本表，不收录单次事故或版本历史。
