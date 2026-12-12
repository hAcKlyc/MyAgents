# MyAgents Windows 构建与测试指南

本文档说明 Windows（x86_64）版本的环境初始化、开发/正式构建、R2 发布与真机安装验收步骤。通用资源缓存、DSH / 原生推理 / Cuse 准备策略见 [构建脚本与资源准备规范](../tech_docs/build_resource_preparation.md)，Windows 系统架构边界见 [Windows 平台架构](../tech_docs/windows_platform.md)。

---

## 概览

MyAgents Windows 仅交付 **x86_64（64 位）**，提供两种格式：

| 格式 | 文件名 | 用途 |
| --- | --- | --- |
| **NSIS 安装包** | `MyAgents_{VERSION}_x64-setup.exe` | 标准安装向导 |
| **便携版** | `MyAgents_{VERSION}_x86_64-portable.zip` | 解压即用，无需安装 |

### R2 存储布局

与 macOS 共用 Cloudflare R2 存储桶：

```text
myagents-releases/
├── update/
│   ├── darwin-aarch64.json     # macOS ARM (Tauri Updater)
│   ├── darwin-x86_64.json      # macOS Intel (Tauri Updater)
│   ├── windows-x86_64.json     # Windows x64 (Tauri Updater)
│   ├── latest.json             # macOS 官网下载 API
│   └── latest_win.json         # Windows 官网下载 API
└── releases/
    └── v{VERSION}/
        ├── MyAgents_{VERSION}_x64-setup.exe        # NSIS 安装包
        ├── MyAgents_{VERSION}_x86_64-portable.zip  # 便携版
        ├── MyAgents_{VERSION}_x86_64.nsis.zip      # 自动更新包（上传时由 publish_windows.ps1 重命名）
        └── MyAgents_{VERSION}_x86_64.nsis.zip.sig  # 更新签名（上传时由 publish_windows.ps1 重命名）
```

> 本地构建产物中的自动更新包文件名为 `MyAgents_{VERSION}_x64-setup.nsis.zip(.sig)`，`publish_windows.ps1` 上传至 R2 时自动重命名为 `MyAgents_{VERSION}_x86_64.nsis.zip(.sig)`。

---

## 环境准备

### 系统与软件要求

- Windows 10 / 11（x64），PowerShell 5.1+（推荐 PowerShell 7）

| 软件 | 用途 | 获取方式 |
| --- | --- | --- |
| **Rust（rustup）** | 编译 Tauri 后端（由根目录 `rust-toolchain.toml` 锁定版本） | https://rustup.rs |
| **Node.js / npm** | 前端构建、Node bundle 打包与依赖安装 | https://nodejs.org |
| **CMake 3.28+** | 构建离线语音原生依赖 | https://cmake.org/download/ |
| **Visual Studio Build Tools** | MSVC 编译器（勾选「Desktop development with C++」：MSVC v143 + Windows 10/11 SDK） | https://visualstudio.microsoft.com/visual-cpp-build-tools/ |
| **rclone** | 上传发布产物到 R2（仅发布需要） | https://rclone.org |

### 初始化环境

首次克隆仓库后执行：

```powershell
.\setup_windows.ps1
```

脚本按顺序完成：

1. 校验基础工具，按 `rust-toolchain.toml` 准备 Rust 工具链、`rustfmt` / `clippy` 与 `x86_64-pc-windows-msvc` target；
2. 加载已安装的 MSVC x64 编译环境，按缓存预检 CMake 3.28+ 与 MSVC（缺失时提前给出修复提示，不自动安装系统编译工具）；
3. 下载内置 Node.js v24 和 Git for Windows 安装包（经 Authenticode 校验后落地至 `src-tauri/nsis/Git-Installer.exe`），从 System32 补齐 VC++ Runtime DLL；
4. 使用已验证的内置 Node / npm 执行 `npm install` 与 `cargo fetch`；
5. 准备 x64 离线文档 Worker、OCR、ONNX Runtime 与 PDFium（缓存位于 `src-tauri/resources/`，跨 `npm run clean` 复用）。

---

## 构建流程

### 开发构建（`build_dev_win.ps1`）

快速生成带 DevTools（`VITE_DEBUG_MODE=true`）的 Windows Debug 可执行文件，默认不打安装包：

```powershell
.\build_dev_win.ps1
# 产物：src-tauri/target/x86_64-pc-windows-msvc/debug/myagents.exe
```

需要验证 NSIS 安装器钩子、VC++ Runtime 应用内分发或安装后启动行为时，加 `-BundleNsis`：

```powershell
.\build_dev_win.ps1 -BundleNsis
```

测试本地 DSH 改动时，显式传入官方本地 handoff 路径（默认拉取 `dsh-release.json` 绑定的 Release）：

```powershell
.\build_dev_win.ps1 -DshSource local -DshHandoff C:\absolute\path\to\handoff
```

### 正式构建（`build_windows.ps1`）

```powershell
.\build_windows.ps1
```

常用参数：`-SkipTypeCheck`（跳过 TypeScript 类型检查）、`-SkipPortable`（跳过便携版 ZIP）。

**7 步流程：**

1. **加载环境配置**：读取 `.env` 中的签名密钥。正式构建必需配置 `TAURI_SIGNING_PRIVATE_KEY`，有密码时同时配置 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。
2. **检查依赖与原生推理预检**：校验 Rust 工具链，初始化 MSVC，准备仓库锁定的 Node/npm 并执行 CMake 3.28+ / MSVC 等原生预检。
3. **校验 CSP 与安装器资源**：检查 `src-tauri/tauri.conf.json` 中的 Windows IPC 等规则，准备已验签的 Git 安装器与两份 VC++ Runtime DLL。
4. **安装依赖与预检**：执行 `npm ci`，校验 Claude Agent SDK JS wrapper 并运行 TypeScript 类型检查（`-SkipTypeCheck` 只跳过类型检查）。
5. **准备并构建业务产物**：准备 DSH Release 资产后停止残留进程并清理旧产物。执行 `npm run build:assets` 构建前端与 Node bundles，准备 Claude Agent SDK 原生包（`ensure_claude_sdk_package.ps1 -Stage`）及 tsx / sharp 资源。
6. **准备原生资源并构建 Tauri 应用（Release）**：调用 `prepare-cuse-bundle.mjs x86_64-pc-windows-msvc`（拉取并校验最新 Cuse Skill+CLI 至 `bundled-skills/cuse/`）与 `prepare-native-inference.mjs x86_64-pc-windows-msvc`（准备文档与语音推理资源；Sherpa 源码仅展开必要子目录，不依赖 Windows Developer Mode 或长路径开关），生成 NSIS 安装包与更新包，并在 `[6.5/7]` 阶段打包便携版 ZIP（除非传入 `-SkipPortable`）。
7. **输出产物摘要**：构建钩子的覆盖只对当次 Tauri 调用生效。

> 原生推理构建细节（Sherpa `CMAKE_CXX_FLAGS_INIT`、hclust MSVC pragma 保护等）详见 [构建脚本与资源准备规范](../tech_docs/build_resource_preparation.md)；Cuse 打包契约见 [Cuse bundle](../tech_docs/cuse_bundle.md)。

**本地构建产物目录**（`src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/`）：

```text
├── MyAgents_{VERSION}_x64-setup.exe
├── MyAgents_{VERSION}_x86_64-portable.zip
├── MyAgents_{VERSION}_x64-setup.nsis.zip
└── MyAgents_{VERSION}_x64-setup.nsis.zip.sig
```

---

## 发布流程

### 桌面端发布（`publish_windows.ps1`）

**前置条件：** 已完成 `build_windows.ps1`；`.env` 已配置 R2 凭证；已安装 `rclone`；已在 GitHub 创建同版本 Release（供附加 NSIS 安装包）。

```powershell
.\publish_windows.ps1
```

**7 步流程：** 加载配置 → 检查 rclone → 物料完整性检查 → 生成 `windows-x86_64.json` 与 `latest_win.json` → 上传前确认 → 上传安装包/便携版/重命名后的 `.nsis.zip(.sig)` 到 R2 → 上传更新清单，最后调用 `upload_github_release_win.ps1` 附加 NSIS 安装包（若仅 GitHub 上传失败，可单独重跑该脚本）。

**`.env` 所需变量：** `R2_ACCESS_KEY_ID`、`R2_SECRET_ACCESS_KEY`、`R2_ACCOUNT_ID`；可选 `CF_ZONE_ID`、`CF_API_TOKEN`（刷新 CDN 缓存）及 `MANAGED_CODEX_WINDOWS_PUBLISHER`（默认 `OpenAI OpCo, LLC`）。

### 托管 Codex Runtime（`publish_managed_codex_runtime.ps1`）

单独向 R2 上传 `win32-x64` 平台分片，与 macOS 的 `publish_managed_codex_runtime.sh` 共同补齐同一 `runtimeSet`（派生自唯一版本锁 `src\shared\managed-codex-runtime.json::version`）：

```powershell
.\publish_managed_codex_runtime.ps1 -Yes
```

脚本默认拒绝覆盖已存在的同平台 manifest（重发须显式传 `-ForceRepublish`）。升级版本时须同步核对 `scripts/package-managed-codex-policy.js` 与 `src/server/__tests__/fixtures/managed-codex-native-files.json`；Windows 真机发布必须校验 OpenAI 原生文件及语音 host / DLL 的 Authenticode 签名（`vcruntime140.dll` 校验 Microsoft Corporation 签名，`rg.exe` 为唯一允许的未签名辅助工具）。

### 托管浏览器（`win32-x64`）

Windows 不运行浏览器打包脚本，也不向 R2 上传 Chromium。客户端按 `src\shared\managed-browser-runtime.json` 锁定的官方 Chrome for Testing 产物按需下载；升级该版本锁后须在 Windows Release 形态安装包上完成首次安装、更新与有头窗口验收。详见 [托管浏览器工具](../tech_docs/managed_browser.md)。

---

## 安装与功能验收清单

### 安装与运行

- [ ] **NSIS 安装包**：中英文安装向导正常、支持自定义路径（含中文/空格路径）、创建桌面与开始菜单快捷方式、系统“添加或删除程序”可正常卸载。
- [ ] **便携版 ZIP**：解压后可直接运行 `myagents.exe`（Cargo 包名小写，主二进制即 `myagents.exe`）。
- [ ] **启动与标题栏**：窗口无系统边框且自定义标题栏按钮正常；Sidecar 进程就绪（`Get-Process -Name node` 可见）。
- [ ] **核心功能**：新建/切换 Tab、AI 对话、Provider/Model 配置、MCP 安装与调用、离线文档/OCR 与语音转写（无系统 ORT / ffmpeg / Python）。
- [ ] **数据目录**：应用数据落在 `%USERPROFILE%\.myagents\`（`ls $env:USERPROFILE\.myagents` 可见），WebView2 数据目录独立存放。
- [ ] **进程清理**：关闭单个 Tab 仅停止对应 Sidecar；彻底退出应用后 `Get-Process -Name node` 无 MyAgents 残留进程。

### 覆盖安装与自动更新

- [ ] **覆盖与重装**：保留用户数据时覆盖安装或同版本重装，验证 NSIS 先清理旧 `nodejs/` 再写入新版资源，新版 Node / npm / npx 可正常运行且工作区/配置/会话完整保留。
- [ ] **应用内自动更新**：验证 `https://download.myagents.io/update/windows-x86_64.json` 与 `latest_win.json` 可访问，签名包后台下载、重启后保留待安装状态、点击安装后旧进程树清理并成功升级（完整机制见 [自动更新架构](../tech_docs/auto_update.md#windows-installer-handoff)）。

---

## 平台注意事项

- **自定义标题栏**：`src-tauri/tauri.conf.json` 中 `"windows": []`，Windows 主窗口由 `src-tauri/src/lib.rs` 在启动时调用 `window.set_decorations(false)` 关闭系统标题栏，最小化/关闭等权限配置于 `src-tauri/capabilities/default.json`。
- **WebView2**：Windows 10（20H2+）与 Windows 11 已预装；NSIS 安装器在缺失时通过引导程序自动补装，便携版依赖系统已有 WebView2。
- **代码签名**：当前 Tauri 配置的 Windows Authenticode 证书指纹为空（可能触发 SmartScreen 提示）；Tauri Updater 的 `.sig` 为独立的 Minisign 签名，验收时分别核对。

---

## 常见故障排查

| 症状 | 原因与处理 |
| --- | --- |
| `error: linker 'link.exe' not found` | 安装 Visual Studio Build Tools 并勾选「Desktop development with C++」 |
| `npm` 找不到或识别失败 | 确认已安装 Node.js 并重新打开 PowerShell 刷新 PATH |
| `can't find crate for core` / `rustfmt` 缺失 | 执行 `.\scripts\ensure_rust_toolchain.ps1 -Targets x86_64-pc-windows-msvc` |
| 前端构建 OOM | `build_windows.ps1` 默认设 `NODE_OPTIONS=--max-old-space-size=4096`，按需调高 |
| PowerShell 脚本中文乱码 | 仓库 `.ps1` 文件统一使用带 UTF-8 BOM 编码保存 |
| 安装后启动立即退出 | 检查是否缺少 WebView2 Runtime 或安装目录 `resources\nodejs\node.exe` |
| Sidecar 启动失败 | 查看日志，或执行 `Get-Process -Name node` 与 `netstat -ano \| findstr "31415"` 排查端口占用 |
| `rclone` 上传报 `AccessDenied` | 核对 `.env` 中的 R2 凭证与存储桶权限 |

更多构建期排障见 [构建问题排查指南](./build_troubleshooting.md)。

---

## 相关文档

- [构建脚本与资源准备规范](../tech_docs/build_resource_preparation.md)
- [macOS 构建与发布指南](./build_and_release_guide.md)
- [Windows 平台架构](../tech_docs/windows_platform.md)
- [Windows WebView2 跨端验证契约](../tech_docs/windows_cross_platform_review.md)
- [自动更新架构](../tech_docs/auto_update.md)
- [Bundled Node.js 运行时架构](../tech_docs/bundled_node.md)
