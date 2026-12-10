# Ubuntu 24.04 x64 构建与验收

本文档说明 Ubuntu 24.04 x64（`amd64` / `x86_64-unknown-linux-gnu`）的依赖安装、开发构建、`.deb` 打包、CI 冒烟与真机桌面验收流程。通用资源缓存与 DSH 准备规范见 [构建脚本与资源准备规范](../tech_docs/build_resource_preparation.md)。

> **支持范围**：当前仅覆盖 **Ubuntu 24.04 x64**（Ubuntu 主机、虚拟机或 GitHub Actions `ubuntu-24.04` runner），必须通过真实桌面启动与录音验收才可发布。Ubuntu 22.04、arm64、其他发行版与 AppImage 不在当前交付范围内。

---

## 构建入口一览

| 入口 | 职责 | 产出 |
| --- | --- | --- |
| `./setup.sh` | 安装系统依赖、项目依赖、固定 Rust 工具链与开发资源 | 可直接执行开发或正式构建 |
| `./build_dev_linux.sh` | 准备资源并构建 Debug 应用（有桌面会话时自动启动） | checkout 内开发可执行文件 |
| `./build_dev_linux.sh --build-only` | 仅构建 Debug 应用，不启动 | 供 CI 或无桌面环境使用 |
| `./build_linux.sh` | 准备资源并构建 Release `.deb` | Ubuntu 安装包 |
| `npm run tauri:dev` | setup 完成后的 Tauri / Vite 热更新开发 | 交互式开发会话 |

`build_linux.sh` 是 Linux 资源准备的统一入口（`--prepare` 仅准备资源，`--install-deps` 安装系统依赖，`--check-system-deps` 仅检查依赖）；`build_dev_linux.sh` 复用同一准备流程，不另写打包逻辑。

---

## 首次环境准备

先安装 **Node.js 24**（含 npm）与 **rustup**（Rust 版本及 `rustfmt` / `clippy` 由根目录 `rust-toolchain.toml` 与 `ensure_rust_toolchain.sh` 管理），然后执行：

```bash
./setup.sh
```

- 通过 `apt` 安装系统依赖（需 `sudo` 权限），包清单统一维护在 `build_linux.sh` 的 `SYSTEM_PACKAGES`（含 GTK / WebKitGTK、托盘、OpenSSL、PipeWire、ALSA、xdo、CMake 3.28+、Clang / libclang 等）。
- 脚本在下载大资源与 `npm install` 前先检查原生编译工具，完成后准备好内置 Node/npm、Claude Agent SDK 原生二进制、sharp、tsx、Node 业务 bundles、Document / Media Worker、OCR / ORT / PDFium 与语音原生 adapter。

---

## 开发构建

```bash
./build_dev_linux.sh
# 仅构建不启动
./build_dev_linux.sh --build-only
```

- 产物路径：`src-tauri/target/x86_64-unknown-linux-gnu/debug/myagents`（依赖当前 checkout 资源，不可单独分发）。
- DSH 默认使用 `dsh-release.json` 绑定的 Release；调试本地 DSH 改动时显式传入 `--dsh-source local --dsh-handoff /absolute/path`（详见 [Integrated DSH 构建来源](../tech_docs/build_resource_preparation.md#integrated-dsh-构建来源)）。
- 有 `DISPLAY` / `WAYLAND_DISPLAY` 时自动启动，无桌面会话时仅打印路径；不会主动强杀已运行的安装版或其他开发实例（由应用单实例机制处理，调试前建议先正常退出已运行实例并备份数据）。

---

## `.deb` 正式打包与安装

```bash
./build_linux.sh
# 或显式指定目标（传入其他目标会在写入资源前失败）
./build_linux.sh x86_64-unknown-linux-gnu
```

产物位于 `src-tauri/target/x86_64-unknown-linux-gnu/release/bundle/deb/*_<version>_amd64.deb`。Linux 平台配置仅生成 `.deb` 且关闭 updater artifacts，无需生产更新签名私钥；原生资源的 manifest 与模型在 staging 阶段确保普通用户可读（原生缓存仍保持私有权限）。

**安装、升级与卸载：**

```bash
sudo apt install ./MyAgents_<version>_amd64.deb
sudo apt remove myagents   # 卸载保留 ~/.myagents 用户数据与工作区
```

- 通过桌面菜单或 `/usr/bin/myagents` 启动，无需系统 Node。若已生成 `~/.myagents/bin/myagents` 启动器，裸 `myagents` 可能指向 CLI，注意与桌面可执行文件区分。
- 当前无 Linux 自动更新清单或 APT 源，应用内更新检查与下载在 Rust 与 Renderer 两端均已禁用，升级统一采用 `apt install ./新版.deb` 覆盖安装。

---

## CI 自动冒烟

`.github/workflows/linux-package.yml` 在标准 `ubuntu-24.04` runner 上验证同一套本地入口：执行 `setup.sh` → 跑构建脚本测试与 `build_dev_linux.sh --build-only` → 在临时数据目录与 D-Bus / Xvfb 中验证开发版与 Sidecar 就绪 → 运行 `build_linux.sh` 产出 `.deb` → 在独立 `ubuntu:24.04` 容器中以非 root 用户安装并运行 `scripts/linux-package-smoke.py`（检查 manifest/哈希、x64 ELF、动态库依赖、内置 Node/npm/SDK、JS bundles、sharp/tsx/浏览器控制包、ORT/PDFium/语音共享库、真实 Document Worker CSV 离线样本与 Sidecar 就绪）→ 卸载验证。

---

## 发布前真实桌面验收（必做）

以下项目无法由 Xvfb 或单库加载替代：

- 干净 Ubuntu 24.04 x64 桌面上完成 `setup → dev build → 启动`，确认中文输入、窗口交互、文件选择与附件预览正常；
- 在无系统 Node 的桌面安装 `.deb`，验证 Agent 对话、工具调用、退出与恢复；
- 验证 PDF / OCR 离线转换、语音模型下载与转写（确认原生 Worker 从安装目录加载）；
- 验证 PipeWire 麦克风录音与回放；系统声音仅在存在可用 default sink monitor 时启用，无 monitor 时应明确提示并降级为仅麦克风录音；
- 在实际 Wayland / X11 桌面核对快捷键、托盘、协议链接与媒体播放；
- 验证 `.deb` 覆盖升级后配置、会话与工作区完整保留，卸载后无残留进程。

---

## 当前功能边界

- **暂未支持**：托管 Codex 安装、CLIProxy / Antigravity 组件、悬浮球/桌宠与 Cuse 桌面控制（Cuse 在 Linux staging 中主动省略）。
- **UI 与配置保护**：Linux 过滤上述内置 Provider 并隐藏桌宠入口（旧桌宠路由跳转至关于页），但不修改或删除用户配置文件中既有条目；保存代理范围或排序时，在配置锁内从磁盘最新状态保留隐藏项。普通 API Provider 与用户自装 CLI Runtime 行为不变。
- **托管浏览器**：安装包仅含控制代码，由 Rust 按需下载官方有头 Chromium 包。
