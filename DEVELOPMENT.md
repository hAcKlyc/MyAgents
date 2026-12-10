# MyAgents 开发指引

[返回 README](README.md) · [English](#english) · [贡献指南](CONTRIBUTING.md)

MyAgents 使用 Tauri v2 + Rust、React 19 + TypeScript，以及 Node.js v24 Sidecar。支持的 Agent Runtime 包括 Claude Agent SDK、Integrated DeepSeek Harness（DSH），以及 Claude Code、Codex、Antigravity 外部适配。模块职责与进程边界以 [架构总览](specs/ARCHITECTURE.md) 为准。

## 环境准备

- Node.js `>=24.14.0`、npm `>=11.15.0`（版本约束见 [package.json](package.json)，推荐版本见 [.nvmrc](.nvmrc)）。
- 通过 rustup 安装 Rust，工具链版本由 [rust-toolchain.toml](rust-toolchain.toml) 锁定。
- 原生推理资源冷构建需要 CMake 3.28+ 和平台 C/C++ 工具链：macOS 另需 Git、Python 3.10+ 与 Apple Clang；Windows 需 MSVC 构建工具。
- 支持 macOS 13+（Apple Silicon / Intel）、Windows 10+ x64；Linux 当前构建目标为 Ubuntu 24.04 x64（限制与验收见 [Linux 构建指南](specs/guides/linux_build_guide.md)）。

开发机 Node 与应用内置 Node 相互独立。最终用户无需安装系统 Node，打包版本锁定在 [scripts/node-runtime.json](scripts/node-runtime.json)。

## 本地开发与构建

```bash
git clone https://github.com/hAcKlyc/MyAgents.git
cd MyAgents
```

按平台准备环境并启动开发构建：

- **macOS**：
  ```bash
  ./setup.sh
  ./start_dev.sh
  ```
- **Windows PowerShell**：
  ```powershell
  .\setup_windows.ps1
  .\build_dev_win.ps1
  ```
- **Ubuntu 24.04 x64**：
  ```bash
  ./setup.sh
  ./build_dev_linux.sh
  ```

`setup` 脚本会按目标平台检查原生构建工具，并准备内置 Node、依赖及文档/语音推理资源，重复运行会复用已校验缓存（Linux 依赖通过 `apt` 安装）。详情见 [构建资源准备与复用](specs/tech_docs/build_resource_preparation.md)。内置 Mino 工作区模板位于 `bundled-workspaces/mino/`，初始化无需外网模板下载或 GitHub SSH。

| 目标 | 入口与指南 |
| --- | --- |
| macOS 开发构建 | `./start_dev.sh`（热重载）或 `./build_dev.sh`（Debug `.app`） |
| macOS 正式构建 | `./build_macos.sh`，见 [构建与发布指南](specs/guides/build_and_release_guide.md) |
| Windows 开发构建 | `.\build_dev_win.ps1`（Debug `.exe`，支持 `-BundleNsis` / `-DshSource`） |
| Windows 正式构建 | `.\build_windows.ps1`（NSIS 安装包 + 便携版 ZIP），见 [Windows 构建指南](specs/guides/windows_build_guide.md) |
| Linux 开发构建 | `./build_dev_linux.sh`（无桌面环境可加 `--build-only`） |
| Linux 正式 `.deb` 构建 | `./build_linux.sh`，见 [Linux 构建指南](specs/guides/linux_build_guide.md) |
| 常见构建问题 | [构建排错指南](specs/guides/build_troubleshooting.md) |

> Linux 构建脚本不代表每个版本都已完成发布验收，可用安装包以 GitHub Releases 为准。

## 检查与测试

按改动范围选择检查（纯文档改动无需运行代码测试），精确脚本见 [package.json](package.json)：

```bash
npm run typecheck           # TypeScript 类型检查
npm run lint                # ESLint、依赖边界与文档链接检查
npm run test:classification # 测试命名与分层校验
npm run test:build-scripts  # 构建脚本测试
npm run test:unit           # 纯逻辑单元测试
npm run test:dom            # React / jsdom 测试
npm run test:integration    # 本地后端集成测试（不依赖真实密钥）
npm test                    # 运行上述五个测试池
npm run test:credentialed   # 真实 Provider / SDK 冒烟测试（仅本地显式运行）
```

## 目录与文档导航

```text
src/renderer/              React 前端
src/server/                Node.js Sidecar 与 SessionEngine
src/server/plugin-bridge/  OpenClaw Plugin Bridge
src/cli/                   myagents CLI
src/shared/                前后端共享类型与纯逻辑
src-tauri/                 Tauri Rust 壳、本地服务与独立 Worker
bundled-agents/            内置 Agent（小助理）
bundled-workspaces/        工作区模板（Mino）
bundled-skills/            内置 Skills 与产品用法文档
bundled-guides/            面向外部 CLI 的使用指南
vendor/                    锁定版本的协议包与三方补丁
specs/                     架构、设计规范、子系统技术文档与构建指南
```

改动 Session、Runtime、MCP、Task、网络或插件前，请先阅读对应文档：

- [架构总览](specs/ARCHITECTURE.md) · [Session 架构](specs/tech_docs/session_architecture.md) · [Sidecar 冷启动](specs/tech_docs/sidecar_cold_start.md)
- [多 Runtime 适配](specs/tech_docs/multi_agent_runtime.md) · [任务中心](specs/tech_docs/task_center.md) · [CLI 架构](specs/tech_docs/cli_architecture.md)
- [AgentNet](specs/tech_docs/agent_network.md) · [Cloud Space](specs/tech_docs/space_cloud.md) · [Plugin Bridge](specs/tech_docs/plugin_bridge_architecture.md)
- [架构护栏与通用 Helper](specs/tech_docs/pit_of_success.md) · [设计系统](specs/DESIGN.md) · [Cuse 集成与构建](specs/tech_docs/cuse_bundle.md)

提交规范与开源许可条款见 [CONTRIBUTING.md](CONTRIBUTING.md)。

---

<a id="english"></a>

## English

MyAgents is built with Tauri v2 + Rust, React 19 + TypeScript, and a bundled Node.js v24 Sidecar. Supported Agent Runtimes include Claude Agent SDK, Integrated DeepSeek Harness (DSH), and external adapters for Claude Code, Codex, and Antigravity. See the [architecture overview](specs/ARCHITECTURE.md) for module responsibilities and boundaries.

### Prerequisites

- Node.js `>=24.14.0` and npm `>=11.15.0` (see [package.json](package.json) and [.nvmrc](.nvmrc)).
- Rust via rustup using the toolchain pinned in [rust-toolchain.toml](rust-toolchain.toml).
- CMake 3.28+ and a platform C/C++ toolchain for cold native inference builds (macOS also needs Git, Python 3.10+, and Apple Clang; Windows needs MSVC build tools).
- Supported platforms: macOS 13+ (Apple Silicon / Intel), Windows 10+ x64, and Ubuntu 24.04 x64.

The bundled Node/npm runtime is pinned in [scripts/node-runtime.json](scripts/node-runtime.json) independently of your development Node; end users do not need system Node.

### Setup and builds

| Platform | Setup | Development | Release build |
| --- | --- | --- | --- |
| macOS | `./setup.sh` | `./start_dev.sh` or `./build_dev.sh` | `./build_macos.sh` |
| Windows PowerShell | `.\setup_windows.ps1` | `.\build_dev_win.ps1` | `.\build_windows.ps1` |
| Ubuntu 24.04 x64 | `./setup.sh` | `./build_dev_linux.sh` | `./build_linux.sh` (`.deb`) |

Detailed build and release guides (maintained in Chinese): [macOS and release](specs/guides/build_and_release_guide.md) · [Windows](specs/guides/windows_build_guide.md) · [Linux](specs/guides/linux_build_guide.md) · [Troubleshooting](specs/guides/build_troubleshooting.md) · [Resource preparation](specs/tech_docs/build_resource_preparation.md).

### Checks and architecture

Run `npm run typecheck`, `npm run lint`, and `npm test` (runs `test:classification`, `test:build-scripts`, `test:unit`, `test:dom`, and `test:integration`). Real-provider smoke tests use `npm run test:credentialed` and are run manually with local credentials. Documentation-only changes do not require code tests.

Key source directories: `src/renderer/` (UI), `src/server/` (Sidecar and `SessionEngine`), `src/cli/`, `src/shared/`, `src-tauri/` (desktop shell and Workers), `bundled-*` (bundled Agents, workspaces, Skills, guides), and `vendor/`. Read the [architecture overview](specs/ARCHITECTURE.md) and linked module docs before changing process, session, runtime, task, network, or plugin boundaries. See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution terms.
