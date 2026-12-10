# Windows 平台架构

本文档记录 Windows 特有的路径、编码、进程、图标、WebView2、文件 IO 与内置工具边界。构建、打包与发布步骤见 [`../guides/windows_build_guide.md`](../guides/windows_build_guide.md)，WebView2 跨端 UI 实测契约见 [`windows_cross_platform_review.md`](windows_cross_platform_review.md)，跨平台通用 helper 详见 [`pit_of_success.md`](pit_of_success.md)。

## 路径与标识

### 工作区路径

跨配置、Task、Session、Agent 或 UI store 比较工作区路径时，统一使用 `src/shared/workspacePath.ts` 的 `normalizeWorkspacePathIdentity()` 与 `workspacePathsEqual()`（详见 [`pit_of_success.md#workspace-path-identity`](pit_of_success.md#workspace-path-identity)）。桌面新建普通工作区时，若文件夹选择返回 junction 路径，登记阶段以 Rust 校验后的实际目录保存并去重；历史记录沿用原保存路径。

### 文件系统、URL 与归档

- Node 路径与 `file://` 互转统一使用 `pathToFileURL` / `fileURLToPath`；应用内附件走 `myagents-resource` 协议。
- ZIP、manifest 与安装元数据中的相对路径统一使用 `/`，不直接序列化 OS 分隔符。
- Rust `PathBuf` 离开 Rust 传给 Node、npm、URL 或子进程前，必须调用 `crate::sidecar::normalize_external_path` 剥离 `\\?\` 前缀（详见 [`pit_of_success.md#normalize_external_path`](pit_of_success.md#normalize_external_path)）。
- 写侧尚不存在的目标走词法解析，读侧已存在路径走真实路径解析，重解析点（reparse point）与受管全局 Skill junction（`<workspace>/.claude/skills/<name>` → `~/.myagents/skills/<name>`）的写入拦截统一由 `workspace_files/path_safety.rs` 与 `src/server/global-skill-inventory.ts` 负责（详见 [`pit_of_success.md#workspace-files`](pit_of_success.md#workspace-files) 与 [`pit_of_success.md#system-skill-sync`](pit_of_success.md#system-skill-sync)）。

## UTF-8 边界与凭据 DACL

### 凭据 DACL 加固

托管 Codex（`Managed Codex`）与 Grok 凭据文件通过 `credential_permissions::harden_windows_acl` 维护访问控制：关闭权限继承并移除继承 ACE，为当前用户授予 FullControl，保留其他显式 ACE。共享逻辑只加载并写入 `Access` 段，不修改 owner、group 或 SACL，避免 `Set-Acl` 复制完整描述符而触发 `SeSecurityPrivilege` 审计写入失败。

- Windows PowerShell 使用 .NET Framework `File.SetAccessControl`；PowerShell Core 使用 `FileSystemAclExtensions.SetAccessControl`。
- 失败时脚本只输出单行 ASCII 异常类型与 HRESULT，Rust 不记录原始 CLIXML、路径或凭据内容。
- CLIProxy 私有目录使用原生 `SetFileSecurityW` 的 DACL 封装，其继承规则不同，与上述凭据文件分开维护。

### 进程编码与 BOM

Claude Agent SDK（`builtin`）的 Bash 输出最终以 UTF-8 进入 JSONL 与 SSE，但 Windows 子进程默认可能输出 ANSI/OEM 编码。`buildClaudeSessionEnv()` 为其注入：

- `LANG=C.UTF-8` / `LC_ALL=C.UTF-8`
- `PYTHONUTF8=1` / `PYTHONIOENCODING=utf-8`
- `LESSCHARSET=utf-8`
- 受管 `BASH_ENV` 启动脚本，在 Git Bash 启动时切换至 UTF-8 代码页

PowerShell 不读取 `BASH_ENV`；机器可读的 PowerShell 输出须在生成侧转为 `base64(UTF-8(JSON))` 等 ASCII 安全封装，禁止在 Renderer 事后修补乱码。用户可编辑的 JSON 在读取边界剥离 UTF-8 BOM；严格协议遇非法 UTF-8 应报错，`from_utf8_lossy` 仅用于面向人工阅读的 stderr 日志。

## 进程管理

### 正常运行周期

App 管理的后台 Rust 子进程默认走 `crate::process_cmd`（详见 [`pit_of_success.md#process_cmd`](pit_of_success.md#process_cmd)）：

- 短生命周期子进程使用 `process_cmd::new()`，自动附带 `CREATE_NO_WINDOW`。
- 会派生后代的长生命周期进程（Sidecar、Plugin Bridge、Document/Media Worker、Task command Detector）使用 `spawn_tree()`：先挂起创建，绑定 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` Job Object 后恢复线程，确保停止或 `Drop` 终止整棵进程树。`CREATE_NO_WINDOW` 子进程无可靠控制台信号，不附加无效优雅等待。
- 应用进入退出流程后禁止新进程创建，并等待已登记子进程结束。

**两类明确例外：**
- **CLI 模式**：`cli.rs` 通过 Windows `CreateProcessW` 启动内置 Node，继承标准流与用户控制台，仅在无可继承控制台时用 `STARTF_USESHOWWINDOW + SW_HIDE` 隐藏新建窗口；禁用 `CREATE_NO_WINDOW`（DSH 受限令牌下可能导致子进程初始化失败）。
- **应用内终端**：由 `portable-pty` / ConPTY 管理。

### Recovery

- `builtin` SDK 进程通用退出码 1 只表示异常退出，stderr 末尾可能是较早的警告。`sdk-subprocess-diagnostics` 保留原始摘要，仅在明确命中 Git Bash 缺失、启动被拒或原生崩溃证据时归类，不把通用退出臆断为缺 Git、杀毒软件拦截或模型不支持。
- `process_cleanup::kill_stale_processes()` 仅用于前一实例退出后的启动恢复与更新器安装前残留检查，正常退出禁止扫描全机进程或按 `node.exe` / `chrome.exe` 名称强杀。
- Task command Detector 同样绑定 Job Object，通过结构化可执行文件、参数与 `cwd` 启动，不经 `cmd /c`。

### 可执行文件查找

`crate::system_binary::find()` 补充 GUI 应用缺少的常见路径；具体运行时的内置与系统查找优先级以 [`bundled_node.md`](bundled_node.md) 和 [`multi_agent_runtime.md`](multi_agent_runtime.md) 为准。

## CLI 启动器

`%USERPROFILE%\.myagents\bin\myagents.cmd` 与无扩展名 `myagents` 由 Rust 原子生成（不跟随符号链接），只负责转发参数给当前安装目录的 `MyAgents.exe` 私有 CLI 入口；业务脚本位于安装目录 `resources/cli/myagents.cjs`。路径引用必须覆盖空格、Unicode 与 `%`。CLI 模式挂载父控制台，资源缺失时校验失败即拒绝，不回退用户目录旧脚本或系统 Node。

## Windows 应用图标

`src-tauri/src/lib.rs::app_context()` 在创建窗口与托盘前，将 Windows 的 `default_window_icon` 显式设为 `icons/128x128@2x.png`（256×256），运行时窗口、托盘及录音提示点均由此派生。

原因：当前 `tauri-codegen` 的 ICO 解码只读取首帧 `entries()[0]`，而仓库 `icon.ico` 首帧为 16×16，直接使用会在任务栏和高 DPI 下模糊失真（见 [Tauri #14596](https://github.com/tauri-apps/tauri/issues/14596)）。EXE、快捷方式与 NSIS 安装器仍继续使用多尺寸 `icon.ico`，不要重排或删减 ICO 帧，也不要把 macOS 托盘 template 用作 Windows 应用图标。真机验收应检查 100% / 150% / 200% 缩放下的任务栏、Alt+Tab、标题栏与托盘（注意区分运行时窗口图标与系统快捷方式缓存）。

## WebView2 与 CSP

- **窗口聚焦恢复**：主窗口的原生激活与 DOM 焦点相互独立，`useTrayEvents` 在窗口重新聚焦时恢复切出前的控件与选区（不依赖 Chat Tab `isActive` 变化，不触发滚动，且弹层或新点击会取消恢复）。
- **CSP 边界**（以 `src-tauri/tauri.conf.json` 为准）：Windows Tauri IPC 通过 `http://ipc.localhost` 发起 Fetch，必须在 `default-src` / `connect-src` 中放行（非标准 `fetch-src` 无效）；loopback `connect-src` 仅服务已登记的大载荷端点 `/refs/:id` 与 `/api/attachment/tool/*`，附件子资源走 `myagents-resource` 协议；`srcdoc` widget 继承顶层 CSP，已登记外部库改为内联本地源码；所有共享数据目录的 WebView 经 `webview_policy.rs` 统一采用 Fluent Overlay 滚动条。详见 [`windows_cross_platform_review.md`](windows_cross_platform_review.md)。
- **Browser 预览与托管浏览器**：右侧 `BrowserPanel` 是绑定 Chat Tab 的原生子 WebView，几何同步细则见 [`windows_cross_platform_review.md`](windows_cross_platform_review.md)；工具页 `myagents-browser` 由 Global Sidecar 托管官方有头 Chromium（纳入同一进程树，不捆绑进安装包，不回退系统 Chrome），详见 [`managed_browser.md`](managed_browser.md)。

### 空闲 CPU / GPU / I/O 排查要点

持续负载必须追查仍在工作的生产者（JS timer / rAF、CSS 动画、媒体播放、内嵌浏览器或真实业务事件），不可仅凭历史消息量归因：

- 按精确进程树采样，结合 `--type` 区分 browser、renderer、GPU 与 utility 进程，不要把全机 `msedgewebview2.exe` 混为一谈。
- `Win32_Perf*Data_PerfProc_Process` 的 I/O 字节数含文件、网络与设备 I/O，不能直接折算为 SSD 写入量；核实磁盘写入须用 ProcMon 或 ETW 查看具体路径与字节数（见 [Microsoft 计数器文档](https://learn.microsoft.com/en-us/previous-versions/aa394323(v=vs.85))）。
- GPU 重启必须有进程退出/启动或失败事件，不能凭存在 `ShaderCache` / `GPUCache` 推定；优先使用 DevTools Performance 与 WebView2 ETW trace（见 [Microsoft WebView2 性能指南](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/performance)）。
- 采样须对照前台会话、非会话 Tab、最小化/隐藏与彻底退出状态，并记录桌宠、内嵌浏览器与音频状态；媒体资源生命周期见 [`tool_attachment_pipeline.md#音频播放资源生命周期`](tool_attachment_pipeline.md#音频播放资源生命周期)。

## Windows 文件 IO

配置与工作区写入沿用加锁、重读合并、写临时文件、刷盘与原子重命名流程。`src-tauri/src/config_io.rs::cmd_fsync_path` 的 Windows 差异：

- `FlushFileBuffers` 需要写权限，文件刷盘通过 `opts_for_fsync()` 以可写句柄打开。
- Defender、索引器或同步工具可能短暂返回 `ERROR_SHARING_VIOLATION` / `ERROR_ACCESS_DENIED`，仅对该窗口做有限次退避重试，不得吞掉持续权限错误或在失败后刷新 UI 为成功。
- **`cmd_fsync_path` 跳过目录 fsync 仅是当前配置 IO 的兼容行为**；需要真正目录元数据刷盘的持久化存储必须使用 [`crate::durable_fs::sync_directory`](pit_of_success.md#durable-fs)（以 `FILE_FLAG_BACKUP_SEMANTICS + GENERIC_WRITE` 打开目录后执行 `FlushFileBuffers`）。

## 录音、文档与音频推理 Worker

- 麦克风与系统音频采集使用 `cpal` WASAPI（系统音频取默认输出设备的 loopback），不依赖 ffmpeg、PowerShell 或虚拟声卡；录音启动锁定精确设备 ID，设备变更返回 `RECORDING_DEVICE_CHANGED`，不静默切换。
- Document / Media Worker 通过 `spawn_tree()` 纳入 Job Object，DLL 与模型只从 manifest 指定的绝对路径加载，不搜索 PATH 或用户缓存，且拒绝重解析点逃逸。详见 [`document_processing.md`](document_processing.md) 与 [`recording_and_speech_recognition.md`](recording_and_speech_recognition.md)。

## 代理与内置 Shell 工具

- **代理**：localhost 统一走 `crate::local_http`；外部请求与子进程按通用或 Provider 归属走 `proxy_config`（详见 [`proxy_config.md`](proxy_config.md)）。
- **内置 Shell 工具**：`buildClaudeSessionEnv()` 在 Windows 显式设置 `CLAUDE_CODE_USE_POWERSHELL_TOOL=1`（macOS / Linux 不设），工具目录同时提供 Bash（依赖 Git Bash，支持 `CLAUDE_CODE_GIT_BASH_PATH`）与 PowerShell（SDK 直接调用），权限仍统一走策略校验。禁止用 `cmd.exe` 模拟 Git Bash 或将 Bash 缺失归因于 Node。

## 验证清单

除针对路径、URL、重解析点、参数转义、进程树、CSP、UTF-8/BOM 与 fsync 重试的单元测试外，Windows 发布前真机烟雾测试应在**无系统 Node / 原生 DLL、从 Explorer 启动、含空格/Unicode 路径与代理组合**下覆盖：

- `builtin` / 外部 Runtime 与 Git Bash / PowerShell；
- Sidecar、Plugin Bridge、Task Detector 的进程树退出清理；
- 附件、Widget 与 `BrowserPanel` 子 WebView；
- WASAPI 麦克风/系统音频与 Document / Media Worker；
- NSIS 覆盖安装、自动更新 handoff 与杀毒软件文件锁场景。
