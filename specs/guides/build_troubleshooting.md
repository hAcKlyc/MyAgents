# 构建问题排查指南

本文档汇总构建与资源准备阶段的常见故障症状与修复命令。底层资源缓存与下载设计见 [构建脚本与资源准备规范](../tech_docs/build_resource_preparation.md)。

---

## Claude Agent SDK 原生包损坏或架构不匹配

**症状：** macOS 报 `main executable failed strict validation` 或 `spawn Unknown system error -88`。

**排查：** 中断安装可能留下截断的 Mach-O（`file` / `lipo` 仍可能显示架构正确）。结合目标包 `package.json`、`otool -l`（检查是否报 `past end of file`）及 `codesign --verify --strict` 确认，再用共享脚本校验或补齐：

```bash
# macOS（无参检查主机架构；可显式指定多架构）
./scripts/ensure_claude_sdk_package.sh
./scripts/ensure_claude_sdk_package.sh arm64 x64
```

```powershell
# Windows（校验 PE、Authenticode 与包版本并暂存）
.\scripts\ensure_claude_sdk_package.ps1 -Arch x64 -Stage
```

缺失或损坏的包由脚本在独立临时目录补装，不覆盖根 `node_modules` 中的主机原生依赖。详见 [构建资源准备](../tech_docs/build_resource_preparation.md#当前入口职责)，Windows 运行期子进程诊断见 [Windows 进程恢复](../tech_docs/windows_platform.md#recovery)。

---

## macOS esbuild 原生二进制架构不匹配

**症状：** 报 `You installed esbuild for another platform than the one you're currently using`。

**处理：** 即使打包目标是 Intel，业务 bundle 仍由构建机 Node 运行 esbuild。核对当前 Node 的 `process.arch` 与根 `node_modules` 中的 esbuild 平台包，使用当前主机 Node 在仓库根目录执行 `npm ci` 后重跑构建。

---

## Windows CSP 或 IPC 失败

在 WebView2 DevTools 中确认被拦截的 origin 与 CSP 指令。Windows Tauri IPC 通过 `http://ipc.localhost` 发起 Fetch，对应 `connect-src` 指令。对照 `src-tauri/tauri.conf.json` 与 [Windows WebView2 与 CSP](../tech_docs/windows_platform.md#webview2-与-csp) 核实配置并重新构建。

---

## Rust toolchain / rustfmt 漂移

**症状：** 未改动 Rust 逻辑却产生大量格式 diff，或报 `can't find crate for core`、`target may not be installed`、`component 'rustfmt' is unavailable`。

**原因：** 根目录 `rust-toolchain.toml` 锁定了仓库使用的 Rust 版本与组件，若 IDE 或终端使用了系统浮动 Rust 会导致格式不一致或缺少组件。

**修复与验证：**

```bash
# macOS / Linux
./scripts/ensure_rust_toolchain.sh
```

```powershell
# Windows
.\scripts\ensure_rust_toolchain.ps1 -Targets x86_64-pc-windows-msvc
```

```bash
rustup show active-toolchain
rustfmt --version
cargo fmt --manifest-path src-tauri/Cargo.toml -- --check
```

确认 `rustup show active-toolchain` 命中根目录 `rust-toolchain.toml`。

---

## 原生推理资源与缓存问题

### 提示缺少 ONNX Runtime / Speech 源码构建工具

**症状：** 冷构建原生推理资源前报错提示缺少 Python 3.10+、CMake 3.28+、Git 或 C/C++ 工具链（macOS 13 源码编译 ORT 的原因见 [构建资源准备](../tech_docs/build_resource_preparation.md#当前入口职责)）。

**处理：**
- **macOS**（不能使用系统自带 Python 3.9）：
  ```bash
  xcode-select --install
  brew install cmake python
  cmake --version && python3 --version && command -v python3
  ```
- **Windows**：在已安装「Desktop development with C++」的 Developer PowerShell 中运行并确保 CMake 3.28+ 可用。
- **Linux**：安装 CMake 3.28+ 与 `build-essential`。

已下载的源码缓存会保留，补齐工具后重跑即可；命中完整预编译缓存时不依赖本机源码构建工具。

### 每次构建重复下载或签名本地推理资源

统一准备与离线验证入口：

```bash
npm run prepare:native-inference
npm run prepare:native-inference -- --offline
```

缓存位于 `src-tauri/resources/document-processing-cache/`（不受 `npm run clean` 影响）。只要 App 版本、目标、锁文件、Worker 源码、Rust 工具链与签名配置未变，重复构建应直接命中缓存。禁止手动复制缓存目录到 `document-processing/v1` 或 `speech-inference/v1`。

### 配置更新后构建产物表现像旧包

先核对启动的是本次构建输出与对应 profile（例如 Windows Debug NSIS 与快速 Debug exe 产物位置不同，见 [Windows 构建指南](windows_build_guide.md#构建流程)）。仅在确认具体 staging 或缓存损坏时再执行定向清理，详见 [Rust 编译缓存与磁盘维护](../tech_docs/build_resource_preparation.md#rust-编译缓存与磁盘维护)。

---

## 代理环境下无法连接 Sidecar

遇到 loopback 请求失败时，先确认 Rust 客户端经 `crate::local_http` 创建（显式绕过系统代理）以及 Sidecar 端口已就绪。外部网络代理规则见 [代理配置架构](../tech_docs/proxy_config.md)。

---

## 相关文档

- [构建脚本与资源准备规范](../tech_docs/build_resource_preparation.md)
- [macOS 构建与发布指南](./build_and_release_guide.md)
- [Windows 构建与测试指南](./windows_build_guide.md)
- [Windows 平台架构](../tech_docs/windows_platform.md)
- [代理配置架构](../tech_docs/proxy_config.md)
