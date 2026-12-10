# 构建问题排查指南

## Claude Agent SDK 原生包损坏或架构不匹配

macOS 的 `main executable failed strict validation` 或 `spawn Unknown system error -88` 可能来自中断安装留下的截断 Mach-O。`file` 和 `lipo` 仍可能报告匹配的架构，应结合目标包的 `package.json`、`otool -l` 是否报告 `past end of file`，以及 `codesign --verify --strict` 的结果判断。

macOS setup、Dev 和 Release 调用同一脚本。无参数检查主机架构，正式构建按所选目标检查：

```bash
./scripts/ensure_claude_sdk_package.sh
./scripts/ensure_claude_sdk_package.sh arm64 x64
```

Windows 构建入口校验 PE、Authenticode 和包版本，并验证暂存给 Tauri 的副本。Windows 的运行期 spawn 诊断见 [Windows 进程恢复](../tech_docs/windows_platform.md#recovery)。

```powershell
.\scripts\ensure_claude_sdk_package.ps1 -Arch x64 -Stage
```

缺失或损坏的包由 helper 在独立临时目录补齐。跨架构补装保留根 `node_modules` 中构建机使用的 esbuild 等原生依赖。SDK JS wrapper 也必须与根 manifest 和 lock 一致。详见[构建资源准备](../tech_docs/build_resource_preparation.md#当前入口职责)。

## macOS esbuild native binary 架构不匹配

遇到 `You installed esbuild for another platform than the one you're currently using` 时，先核对实际构建机 Node 的 `process.arch` 和根 `node_modules` 中对应的 esbuild 包。即使目标为 Intel，业务 bundle 也由主机 Node 运行 esbuild。正式构建入口按主机 Node 架构校验和补齐 esbuild。修复项目依赖时，使用当前主机的 Node 在仓库根目录执行 `npm ci`，再重跑构建。

## Windows CSP 或 IPC 失败

在 WebView2 DevTools 确认错误阻止了哪个 origin、哪条 CSP 指令。Windows 的 Tauri IPC 通过 `http://ipc.localhost` 发出 Fetch，`connect-src` 是对应的指令。发布构建的 `build_windows.ps1` 校验仓库中的 `src-tauri/tauri.conf.json`。以该文件和 [Windows CSP 契约](../tech_docs/windows_platform.md#webview2-与-csp) 对照实际包的配置，按原入口重建后在新产物上复核。应用的控制面与大载荷数据面分别走各自登记的入口。

## Rust toolchain / rustfmt 漂移

**症状**：
- 未改 Rust 逻辑，却出现几十个 `src-tauri/src/**/*.rs` 文件的 diff
- diff 主要是 import 排序、宏参数换行、`let Some(...) else` 展开、trailing comma 等格式变化

**根本原因**：

Rust 格式化结果由 `rustfmt` 版本决定。仓库根目录的 `rust-toolchain.toml` 固定实际开发/CI toolchain；如果本机没有通过 rustup 进入仓库、或 IDE 使用了系统 Rust，就可能跑出不同格式。

`setup.sh` / `setup_windows.ps1` 和各平台 build 脚本都会调用 `scripts/ensure_rust_toolchain.*`：
- 从 `rust-toolchain.toml` 读取 channel 和 components（含 `rustfmt` / `clippy`）
- 显式安装对应 component
- 平台 build 额外安装目标 target（Windows 为 `x86_64-pc-windows-msvc`）
- Windows setup 会刷新当前 PowerShell 的 PATH；如果 winget 只报告 Rustup 包已安装但 `rustup.exe` 仍不可用，会兜底下载官方 `rustup-init.exe`，验证/补齐 `~/.cargo/bin/rustup.exe`

如果 Windows 上 setup 后 build 仍报 `can't find crate for core`、`target may not be installed`、`component 'rustfmt' is unavailable/not installed` 等 Rust 缺失类错误，先手动运行：

```powershell
.\scripts\ensure_rust_toolchain.ps1 -Targets x86_64-pc-windows-msvc
```

macOS / Linux：

```bash
./scripts/ensure_rust_toolchain.sh
```

**验证方法**：

```bash
rustup show active-toolchain
rustfmt --version
cargo fmt --manifest-path src-tauri/Cargo.toml -- --check
```

`rustup show active-toolchain` 应显示被仓库 `rust-toolchain.toml` override。升级 Rust 时更新仓库固定的工具链，并核对 CI 使用同一来源。

---

## Resources 缓存问题

### 问题：macOS 构建提示缺少 ONNX Runtime 源码构建工具

ONNX Runtime 1.28 的官方 macOS arm64 archive 最低要求 macOS 14，且没有 macOS x64 binary；为了维持 App 的 macOS 13 deployment target，`aarch64-apple-darwin` 与 `x86_64-apple-darwin` 冷构建都需要 Git、Python 3.10+、CMake 3.28+ 与 Apple Clang。锁定 ORT recipe 的 Python driver 和 CMake 配置都要求 3.10，不能使用 macOS 自带的 Python 3.9。setup、dev build 和 release build 都会在下载依赖、清理产物或开始 App 构建前执行同一 cache-aware 检查。固定 Rust toolchain 仍会先由现有 owner 准备，因为它既是 App 构建依赖，也是 prepared fingerprint 的输入。

常见修复：

```bash
xcode-select --install
brew install cmake python
cmake --version
python3 --version
command -v python3
```

构建脚本不会自动安装系统包。已经完整验证的 prepared cache 可以继续离线复用，不要求本机保留源码构建工具；失败前已经下载的 source cache 也会保留，安装缺失工具后直接重跑即可。

Windows 与 Linux 的 speech native 冷构建同样需要 CMake 3.28+、Cargo 和平台 C/C++ 工具链。Windows 应从已安装 “Desktop development with C++” 的 Developer PowerShell 运行，Linux 应安装满足版本要求的 `cmake` 与 `build-essential`；入口脚本会在耗时下载或构建前提示缺项。

### 问题：每次构建都重新下载或签名本地推理资源

文档 Worker、media Worker、OCR/speech native 依赖、共享 ONNX Runtime 与 PDFium 由统一入口准备：

```bash
npm run prepare:native-inference
```

原始下载和完整 prepared bundle 会持久缓存在 `src-tauri/resources/document-processing-cache/`，不受 `npm run clean` 删除 `src-tauri/target` 的影响。只要 App 版本、target、锁文件、相关 document/media Worker 与 Rust 源码/toolchain、签名配置都没有变化，重复 setup/dev/release build 应直接报告 `already ready`，不会再次下载、展开、编译或签名。提升 App 版本会产生新的 prepared fingerprint，但仍会复用已校验的内容寻址下载；首次升级还会自动迁移旧的 `src-tauri/target/document-processing-cache` 中校验有效的原始文件。

验证机器是否具备完整离线缓存：

```bash
npm run prepare:native-inference -- --offline
```

离线模式出现 document 或 speech prepared cache miss，说明当前 target/fingerprint 的对应整包从未成功准备；联网重新运行一次即可。缓存文件损坏时不会被静默复用；联网模式会重新准备，离线模式会明确失败。不要手动把 cache 目录复制进 `document-processing/v1` 或 `speech-inference/v1`，两者只是 prepare owner 原子发布给 Tauri 的当前投影；speech 还必须引用同 target 的 document ONNX Runtime identity。

### 配置更新后构建仍像旧包

先确认启动的是本次构建产物及预期 profile。Windows 发布构建会清理相应的资源投影。Debug NSIS 与快速 Debug exe 的入口和产物不同，使用 [Windows 构建指南](windows_build_guide.md#构建流程) 中对应的命令重新验证。Cargo 对源码和声明的配置输入维护增量编译，资源准备按 target 与 fingerprint 复用。仅在有证据指出具体 staging 或缓存损坏时清理对应目录，详见 [Rust 编译缓存与磁盘维护](../tech_docs/build_resource_preparation.md#rust-编译缓存与磁盘维护)。

## 代理下无法连接 Sidecar

遇到 loopback 请求失败时，先核对 Rust 是否通过 `crate::local_http` 创建客户端，以及进程和端口是否就绪。这个 helper 统一绕过系统代理。外部流量继续沿 [代理配置架构](../tech_docs/proxy_config.md) 的通用、模型供应商或 CLI 路径处理。

## 相关文档

- [Windows 构建指南](../guides/windows_build_guide.md)
- [代理配置](../tech_docs/proxy_config.md)
- [Windows 平台架构](../tech_docs/windows_platform.md)
