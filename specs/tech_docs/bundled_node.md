# Bundled Node.js 运行时架构

MyAgents 随应用内置单一 Node.js v24，用于 Sidecar、Plugin Bridge、MCP Server 与 `myagents` CLI，用户无需安装系统 Node。内置 Node/npm 的精确组合以 `scripts/node-runtime.json` 为唯一数据源，供下载脚本与前端版本展示共同读取。

开发与构建工具链最低版本由 `package.json#engines` / `devEngines` 约定（Node `>=24.14.0`、npm `>=11.15.0`，`.nvmrc` 推荐与内置版本一致）。原生扩展须针对内置 Node 的 ABI 构建，不得用构建机版本替代运行时版本。

---

## 获取、缓存与打包

下载脚本从 nodejs.org 获取官方对应平台归档并维护两层目录：

- `src-tauri/resources/nodejs-cache/<platform>-<arch>-v<version>/`：按平台、架构与版本隔离的本地缓存；
- `src-tauri/resources/nodejs/`：当前构建目标的暂存副本（不作为跨目标缓存）。

核心规则：
- macOS / Linux 构建在每个目标前从对应缓存重建 staging 并核对版本、平台与架构（读取已校验 metadata，不要求主机运行目标二进制）。
- Windows 的 setup、开发与正式构建共用 `scripts/download_nodejs.ps1`，核验 staging 中的 Node 与 npm/npx 版本，不匹配时重新下载官方 ZIP 并用 `robocopy` 复制深层依赖。
- macOS 正式构建通过 `download_nodejs.sh --host-bin` 选择主机缓存中的 Node/npm；Windows 正式构建使用已验证的 x64 staging。两边以固定工具链执行根目录 `npm ci`。
- npm 随官方 Node 包整组获取，禁止通过 `npm/latest` 或独立升级覆盖；缓存复用与校验必须读取 npm 自身的 `package.json` 及 npm/npx 入口。
- Windows NSIS 在覆盖安装、自动更新与卸载时先完整清理旧 `nodejs/` 目录，避免旧 npm 残留依赖遮蔽新版（详见 [`auto_update.md#windows-installer-handoff`](auto_update.md#windows-installer-handoff)）。

打包后相对 Tauri `resource_dir()` 的位置：macOS / Linux 为 `nodejs/bin/node`，Windows 为 `nodejs/node.exe`。业务 bundle（`server-dist.js`、`plugin-bridge-dist.mjs`、`cli/myagents.cjs`）随安装目录交付，不复制到用户 HOME。

---

## Integrated DSH

Integrated DSH 与应用共用同一份内置 Node，不增加第二份 Node，也不回退系统 Node。`scripts/node-runtime.json` 锁定产品 Node/npm 组合，DSH handoff 清单声明所需 Node 版本（当前 `24.20.0`），两者必须一致；DSH 记录的 npm 仅用于构建溯源，运行期不执行 npm。

交付物暂存于 `src-tauri/resources/integrated-runtimes/dsh/`。DSH 的 Release/本地来源选择、结构校验（使用构建机 Node 调用无原生自检的 `verifyBatch3IntegrationHandoffReport`）及打包签名规范见 [`build_resource_preparation.md#integrated-dsh-构建来源`](build_resource_preparation.md#integrated-dsh-构建来源) 与 [`pit_of_success.md#dsh-build-node`](pit_of_success.md#dsh-build-node)。

---

## Claude Agent SDK 原生子进程

Claude Agent SDK（`builtin`）自带目标平台原生可执行文件，作为独立进程经 SDK transport 通信，不复用 MyAgents Node 的进程内状态。打包脚本从 `@anthropic-ai/claude-agent-sdk-<triple>` 复制对应二进制（macOS Release 另行签名）。

所有生产 `builtin` 的 `query()` 统一经过 `src/server/utils/sdk-child-launch-guard.ts::createGuardedSdkQuery()`：

- `EPERM`、`EACCES`、`ENOEXEC` 归类为可执行文件启动被拒，不得伪装成 Provider 或网络故障；
- Rust 按可执行文件身份维护跨 Sidecar 熔断器与有界半开探测，仅明确返回拒绝时拦截（管理通道不可用时放行）；
- 应用更新或重装改变可执行文件身份后，旧熔断状态自动失效；外部 Runtime 不进入此熔断器。

`builtin` 的 `anthropic-sub` OAuth 凭据仍由 Claude Code 原生凭据库管理，MyAgents 不通过 `CLAUDE_CONFIG_DIR` 重定向。

---

## Runtime locator 与 PATH

`src/server/utils/runtime.ts` 是 Node / npm / npx 查找入口。应用自有入口与用户交互 Shell 的 PATH 策略有意区分：

### 应用自有入口

- **Sidecar**：Rust 优先使用安装目录内置 Node（依次查 resource root、可执行文件相对路径），缺失时回退 `system_binary::find()`（注意该回退在发布构建中也存在，不可宣称绝不回退）。
- **Plugin Bridge**：安装、修复与启动统一经 `src-tauri/src/im/bridge.rs::find_bundled_node_npm()`，仅接受完整内置 Node/npm，缺失即报错；仅对该子进程将内置 Node 目录置于 PATH 最前。
- **`myagents` CLI**：`~/.myagents/bin/{myagents,myagents.cmd}` 为 Rust 原子生成的薄启动器，透传参数给当前应用的 `src-tauri/src/cli.rs`；后者从受信任资源根定位内置 Node 与 `myagents.cjs`，缺失或路径越界时校验失败即拒绝，不回退系统 Node 或用户目录旧脚本。

### 内置 SDK Shell

AI 的 Bash 工具需尊重用户本地开发环境，`buildClaudeSessionEnv()` 构造的 PATH 顺序为：

1. `~/.myagents/bin`（防止产品命令被覆盖）
2. 常见系统 Node 目录（`getSystemNodeDirs()`：Homebrew、`/usr/local/bin`、`/usr/bin`、Volta、nvm/current、fnm/current）
3. 内置 Node 目录
4. MyAgents 本地 npm 全局 bin
5. 继承 PATH

不设置会干扰 nvm 的全局 `npm_config_prefix`；系统 Node 失败时不自动切换内置 Node。

### 外部 Runtime、应用内终端与用户注册工具

- **外部 Runtime（Claude Code / Codex 等）**：环境经 `runtimes/env-utils.ts::getShellEnv()`。macOS / Linux 按「用户交互登录 Shell PATH → 继承 PATH → 常见备用目录」合并，Windows 按「继承 PATH → 备用目录」合并，保留用户目录顺序。检测、查询与启动前须先等待 `ensureShellPath()` 完成（异步 5 秒超时，不阻塞 Sidecar 启动），再用同一份 env 解析 CLI 绝对路径；Rust `system_binary` 遵循相同规则，并通过 `src/shared/fixtures/runtime-search-path.json` 锁定一致。已运行 Sidecar 保留启动时快照，点击「重新检测」可刷新供新 Sidecar 继承。
- **CC SessionStart forwarder**：使用当前 Sidecar 的 `process.execPath`（按 Bash 参数安全引用并显式声明 hook shell），兼容旧版 command-hook 协议，不改变外部 Runtime 的 AI Shell PATH。
- **应用内 PTY 终端**：由 `src-tauri/src/terminal.rs::inject_terminal_env()` 注入（`~/.myagents/bin` → 应用资源目录 → 内置 Node → 继承 PATH），随后终端 Shell 初始化脚本仍可重排。
- **用户工具（`myagents tool add`）**：POSIX 启动器使用 `#!/usr/bin/env node`；Windows shim 优先写入时的内置 Node 绝对路径，失效后回退 PATH。

### Task command Detector

定时任务的条件触发器不是交互 Shell：裸 `node` / `node.exe` 走 Sidecar Node locator（优先内置，缺失回退系统），其他可执行文件走 `system_binary::find()`；通过结构化可执行文件、参数与 `cwd` 启动，在 `env_clear()` 后仅注入 OS、证书、通用代理、PATH 与 UTF-8 基线，不继承 Provider 密钥或会话端口。

---

## npm / npx 与 MCP

`src/server/utils/mcp-command.ts::resolveNpxMcpInvocation()` 与 `buildMcpStdioLaunchConfig()` 统一负责 stdio MCP 的启动解析（`builtin`、托管 Codex 与 MCP 预热共用）：

- 优先常见目录中的系统 npx，其次内置 npx 与同目录回退；Windows 解析为同套发行的 `node.exe + npx-cli.js`，避免原生 spawn 直接执行 `.cmd` shim 失败；
- 预置 MCP 使用 `src/shared/mcpPackages.ts` 的精确包版本，用户附加参数只追加不覆盖；
- PATH 基于 `buildSessionExecutablePath()` 并将选中的 npx/Node 目录置顶，再合并单服务 env（Windows 统一输出大写 `PATH`，避免与 `Path` 并存）；托管 Codex 仅对各 MCP 写入独立 `env.PATH`，不污染 Codex 父进程与 AI Shell；
- 全局预热与 `myagents mcp test` 仅验证当前全局配置可初始化，会话实际可用状态以各 Runtime adapter 读回结果为准。

### OpenClaw 插件安装

`src-tauri/src/im/bridge.rs` 首次安装仅用内置 Node 执行 `npm-cli.js install <spec> --omit=peer`（保留生命周期脚本）；修复复用同一运行时执行 `--ignore-scripts --omit=peer`，SDK shim 始终最后写入。失败保留原始退出码，不切换系统 npm 重试，也不误报“未安装 Node”。`runtime.ts::getPackageManagerPath()` 无生产调用方。

> 标准 `playwright` preset 仍走上游 stdio MCP；应用自有「浏览器」工具由 Global Sidecar 与 Rust 资源模块管理官方 Chromium，不经过 npx 或内置 Node（详见 [`managed_browser.md`](managed_browser.md)）。

---

## 内置进程内 MCP

用户可开关的进程内 MCP 通过 `src/server/tools/builtin-mcp-meta.ts` 登记轻量元数据，由 `getBuiltinMcpInstance()` 按需加载模块并构建 schema（详见 [`pit_of_success.md#builtin-mcp`](pit_of_success.md#builtin-mcp) 与 [`sdk_custom_tools_guide.md`](sdk_custom_tools_guide.md)）。动态渠道工具由对应上下文模块注入；Task、Goal、IM 媒体等能力统一由 `myagents` CLI 提供。

---

## 打包不变量与 Windows Git Bash

- **打包不变量**：按当次目标准备 Node、SDK 原生子进程与业务 bundle；`cli/myagents.cjs` 以 CommonJS 发布；依赖包内相对路径的运行时包保持 external resource，不打进单文件 bundle；检查无跨架构残留；Rust 侧对资源路径执行不跟随符号链接与根越界校验。
- **Windows Git Bash**：`builtin` 的 Bash 工具依赖 Git Bash（由安装器提供或经 `CLAUDE_CODE_GIT_BASH_PATH` 指定），缺失时报错提示依赖缺失，禁止用 `cmd /c` 模拟或归因于 Node。
- **验证覆盖**：单元测试覆盖 dev/release 布局、Windows wrapper、CLI 特殊字符透传与 npx 解析；发布前在无系统 Node 环境验证 Sidecar、Plugin Bridge、CLI 与内置 MCP。
