# 构建脚本与资源准备规范

## 定位与适用范围

本文档规定 setup、开发构建、正式构建及资源准备脚本的职责边界、缓存与锁约定、下载策略与设计取舍。具体命令、版本与默认参数以代码、配置和测试为准。发布上传、应用内自动更新与运行期资源下载由各自模块规范管理，不直接套用构建下载策略。

- 平台操作步骤：[macOS 构建与发布](../guides/build_and_release_guide.md)、[Windows 构建](../guides/windows_build_guide.md)、[Ubuntu 构建](../guides/linux_build_guide.md)
- 专属资源契约：[内置 Node](bundled_node.md)、[Cuse](cuse_bundle.md)、[文档处理](document_processing.md)、[录音与语音](recording_and_speech_recognition.md)

## 浏览器控制包与运行资源

`scripts/build-browser-worker.mjs` 通过 `scripts/prepare-playwright-control-runtime.mjs` 准备锁版控制包，构建独立的 `browser-worker.mjs`。托管与标准预设分别使用 Worker 和同版 stdio CLI。只在暂存副本应用经摘要校验的控制包改动，不修改用户项目和 npm 缓存。更新锁版时复核 `scripts/playwright-control-patches.mjs`、设备清单和 MCP 目录，并对照 `scripts/browser-runtime-packaging.test.mjs` 及 `scripts/browser-worker.test.mjs` 验证开发、离线和发行路径。

控制包随应用构建。托管 Chromium 的安装、更新和资源状态由 Rust 管理，与标准预设的浏览器通道、配置目录分开。详见[托管浏览器](managed_browser.md)。

## 核心设计原则

1. **入口编排流程，helper 负责资源就绪。** setup 与 build 复用同一资源准备入口；平台脚本不另写版本、缓存判定或补下载逻辑，也不依赖“此前跑过 setup”。
2. **每项事实有单一数据源。** 版本、目标架构、摘要与发布策略来自既有 lock / manifest / 配置；“锁定版本”与“跟随最新”是不同策略，不得因网络或缓存失败暗中切换。
3. **区分主机（host）与目标（target）。** 主机能力决定能否运行构建工具，目标参数决定交付资源。双架构或交叉构建不得复用上一目标残留的 staging；架构无关产物单次构建只生成一次。
4. **先校验再复用。** 文件存在不代表可用；必须校验版本、平台、架构、摘要、权限及必要可执行性。命中缓存不跳过校验，修复单个损坏资源不应要求清空全部缓存。
5. **原始缓存与可变打包副本分离。** 缓存保存已验证的只读输入，解包、签名与平台修饰只作用于独立 staging；不得靠 hardlink 或原地修改污染缓存，也不得以签名后字节冒充原始上游包。
6. **下载与替换有界可重跑。** 下载统一使用公共下载策略（含总时限、临时故障有限重试与摘要校验），先在临时路径验证再交付；半包不得进入正式目录。
7. **副作用边界清晰。** 资源准备不兼任发布上传、改版本号或安装系统包；资源锁只保护自身范围，不代表同一 checkout 可并行签名或打包。
8. **日志与测试服务于排查。** 日志明确区分命中、缺失、下载与失败阶段；新增故障路径须补隔离测试（覆盖重跑、缓存损坏、下载中断与目标切换），真实网络与真机签名单独验收。

---

## 当前入口职责

### Integrated DSH 构建来源

`scripts/integrated-runtimes/prepare-dsh-runtime.mjs` 负责打包前的 DSH 选择与暂存：

- **唯一发行版本锁**：`src/shared/integrated-runtimes/dsh-release.json` 中的 `version`。正式构建、直接 `npm run tauri:build` 与默认打包 Dev 均从该版本的 GitHub Release `manifest.json` 拉取对应平台资产；只有打包 Dev 显式传入 `--dsh-source local --dsh-handoff /absolute/path`（Windows：`-DshSource local -DshHandoff`）时才改用本地 handoff。
- **校验边界**：
  - Release 来源核对整包 `.tar.gz` 大小与 SHA-256、交付清单、共同源码提交、原生模块与 Host 契约，复制到临时 staging 并原子替换（失败回滚旧目录，不对复制副本逐文件重算哈希）。
  - 本地 handoff 无归档摘要，由构建机 Node 调用官方结构校验 `verifyBatch3IntegrationHandoffReport()`（不执行目标 Node 或 Runtime 自检，详见 [`pit_of_success.md#dsh-build-node`](pit_of_success.md#dsh-build-node)）。
- **身份派生与绑定**：构建时将当次选定的有效 lock 写入被 Git 忽略的 `dsh-build-selection-v1.json`，供 Vite、Sidecar esbuild 与 Rust `build.rs` 同一次构建读取；不改动已提交的 `dsh-release.json` 或源码模式快照 `dsh-lock.json`。升级正式 DSH 版本时只需更新 `dsh-release.json` 中的版本号。
- **macOS 签名与多目标**：每个目标有独立的原生 DSH 资产，macOS 双架构构建在目标循环中分别为各目标准备 DSH、对其内所有 Mach-O 施加 Developer ID + secure timestamp + hardened runtime 签名，再重建业务 bundle（签名不修改原始归档与缓存）。
- **本地 handoff 制作**：在 `MyAgents-dsh` 仓库完成 setup 并提交源码后运行 `scripts/build-local-handoff.mjs`（无需模型密钥，完整指引见该仓库 `specs/tech_docs/assurance/development-and-local-integration.md`）。

### 各平台 setup / SDK / 原生资源分工

- **Setup 与构建共用 helper**：`setup.sh` / `setup_windows.ps1` 准备开发依赖与主机资源；Linux 的 `--install-deps`、`--prepare`、Debug 与 Release 共用 `build_linux.sh`。平台脚本在安装或重建 npm 依赖前，必须先切换到脚本所在仓库根目录，防止跨目录调用误操作其他工作区。
- **macOS 与 Windows 正式构建**：以 `scripts/node-runtime.json` 的固定 Node/npm 执行一次根目录 `npm ci`，随后校验 SDK JS wrapper 与 TypeScript。Mac 从主机架构缓存运行构建工具，目标 staging 可在循环中切换。两边都在结束残留进程和清理旧产物前检查更新签名私钥、工具链及适用的本地依赖。
- **Windows 安装器资源**：setup 与正式构建共用 `windows-build-environment.ps1`。复用 Git 安装器前检查 Authenticode，失效时重新下载并验签。两份 VC++ Runtime DLL 都须就绪，缺失时从 System32 复制。
- **Claude Agent SDK 原生包**：
  - macOS：setup / Dev / Release 共用 `scripts/ensure_claude_sdk_package.sh`（同时核对根 manifest、lock 中八个平台原生包版本、Mach-O 完整性与原始签名）；正式构建按目标复制至 staging 并对打包副本签名，签名只作用于 staging。
  - Windows：Dev 与 Release 共用 `scripts/ensure_claude_sdk_package.ps1 -Stage`，先复制并核对 SHA-256 与 PE/Authenticode 签名，再替换 staging。
  - Linux：`build_linux.sh` 调用 `stage-claude-sdk-linux.mjs` 核对根 manifest、lock、已安装包版本与 x64 ELF 身份，版本不符立即报错。
- **离线文档与语音原生推理（`prepare-native-inference.mjs`）**：
  - 受支持目标锁定在 `src-tauri/document-worker/resource-lock.json::targets`（macOS arm64/x64、Windows x64、Linux x64/arm64）。原始下载与完整产物按目标和指纹持久缓存在 `src-tauri/resources/document-processing-cache/`（不受 `npm run clean` 影响）。
  - macOS 支持 macOS 13，而官方 ONNX Runtime 1.28 arm64 包要求 macOS 14 且无 x64 包，因此 macOS 两架构冷构建均从锁定源码按 `13.0` 编译共享 ORT（需 Git、Python ≥ 3.10、CMake ≥ 3.28、Apple Clang；命中完整缓存时不要求源码工具）。speech bundle 仅携带 Media Worker 与 sherpa 依赖，必须引用同目标的 document ORT，不复制第二份。
  - Windows 上 Sherpa 附加宏必须通过 `CMAKE_CXX_FLAGS_INIT` 传入（禁止覆盖 `CMAKE_CXX_FLAGS` 丢失 MSVC `/EHsc`），并在编译前为锁定 `hclust` 源码的 `STDC FENV_ACCESS` pragma 增加 MSVC 条件保护以消除 C4068；补丁逻辑计入构建指纹。Sherpa 源码仅展开必要子目录，不依赖 Windows Developer Mode 或长路径开关。
  - Speech adapter 本机冷构建启用 `BUILD_TESTING=ON` 并执行 CTest；跨架构构建设为 `OFF` 并标记 `NOT RUN`，不依赖 Rosetta 或模拟器。
- **Cuse**：Cuse 共用 `prepare-cuse-bundle.mjs` 每次联网核对发布清单，原始 ZIP 缓存至 `resources/cuse-cache`，解包至 `bundled-skills/cuse` 后由平台脚本签名（详见 [Cuse bundle](cuse_bundle.md)）。
- **macOS 正式构建收尾**：双架构打包完成后，用同一准备入口恢复主机架构的 Node 和 DSH 并重建业务 bundle，避免本地开发启动误加载另一架构的 Runtime（此步骤仅更新 checkout 的 staging，不修改已打包的 App）。

---

## macOS 公证上传

`build_macos.sh` 在每个目标的 Tauri 打包子进程中临时将 `scripts/macos-notary-tools` 置于 `PATH` 前端。其中的 `xcrun` 包装脚本只拦截 `notarytool submit` 并附加传输参数，其余子命令与退出码原样透传给 `/usr/bin/xcrun`：

- 默认附加 `--no-s3-acceleration`（绕过不稳定的 S3 加速入口）；
- 本地 `.env` 设置 `APPLE_NOTARY_S3_ACCELERATION=1` 时改传 `--s3-acceleration`。

由于当前 Tauri 2.11.4 不检查 `stapler` 退出码，每个目标打包返回后脚本必须显式通过 `codesign --verify --deep --strict`、`xcrun stapler validate` 与 `spctl --assess` 才判定成功（由 `macos-notarization.test.mjs` 锁定行为）。升级 Tauri 时若上游原生支持该选项，应移除此包装脚本。

---

## Tauri 事件依赖补丁

Tauri JS event API 与 Rust 注册/清理脚本构成成对补丁契约，由 `scripts/patches/tauri-events.json` 与 Cargo lock 锁定精确版本与字节：

- `postinstall` 补齐 ESM/CJS 补丁，web dev / build / typecheck 校验补丁生效；Rust 经 `[patch.crates-io]` 使用 `vendor/tauri`（原始清单与移除条件见 `vendor/tauri/MYAGENTS_PATCH.md`）。
- `.gitattributes` 禁止对 `vendor/tauri/**` 做换行转换；旧 Windows checkout 若被 `core.autocrlf` 改写为 CRLF，`postinstall` 仅在恢复 LF 后逐文件匹配上游/补丁 SHA-256 时才自动修复，存在其他修改直接报错。
- 补丁修复取消回调与延迟注册的竞态泄漏，必须随同一次 native + web 构建交付；升级时同步复核 `scripts/tauri-event-lifecycle.test.mjs` 与 `npm run test:native:tauri-events`。

---

## 业务 bundle 与本次 Runtime 选择一致

`npm run build:assets` 组合构建前端、Sidecar、Plugin Bridge 与 CLI。因构建派生的 DSH 身份会编入业务 bundle，必须在选定当次目标的 handoff 后执行，不得跨目标复用：

- 直接 `npm run tauri:build`：经 `beforeBuildCommand` 自动运行 `build:assets`。
- macOS / Windows 平台脚本：先显式运行 `build:assets`，再通过当次命令行 `--config` 覆盖关闭 Tauri 钩子（不改写仓库 `tauri.conf.json`）；macOS 双目标在每个目标循环中分别构建一次。
- Linux 脚本：沿用 Tauri 默认钩子执行一次；`build_linux.sh --prepare` 仅准备开发资源与 Node 业务 bundle。

相关顺序由 `scripts/build-assets.test.mjs` 与 `scripts/linux-package.test.mjs` 验证。

**Sidecar 的 PDF 资源**　`scripts/lazy-pdf-modules.mjs` 只将 DSH WebFetch 动态导入的 `pdf.mjs` 和 `pdf.worker.mjs` 放入 `server-dist.js` 同级的 `pdfjs/<摘要>/`。摘要按上述顺序对两文件原始字节连续计算 SHA-256，入口固定引用该目录。复制或打包入口时必须一起带上对应目录。旧进程在升级后首次解析时，若原目录已不可用，应暴露加载失败，不能借用另一版 worker。隔离测试见 `scripts/server-bundle-dsh-web.test.mjs`。

---

## tsx / sharp 的缓存与打包副本

`setup-tsx-runtime.mjs` 与 `prepare-sharp-runtime.mjs` 共用 `npm-runtime-cache.mjs`，平台脚本不维护独立版本表或缓存逻辑：

- **依赖与指纹**：以根 `package.json` 精确版本与 `package-lock.json` 依赖闭包生成隔离 lock，执行 `npm ci --ignore-scripts`（跨目标 optional dependencies 按 os / cpu / libc 选择）。指纹仅含目标 os/cpu、隔离 lock 与准备脚本，不受 App 版本与无关依赖影响。
- **缓存与发布**：缓存在 `src-tauri/resources/npm-runtime-cache/<name>/<os>-<cpu>/<fingerprint>/`，校验清单哈希、大小、权限、符号链接与原生文件目标架构（主机目标额外运行 tsx JSON loader、esbuild 与 sharp 转换冒烟）。验证通过后**复制**（非 hardlink）到 `tsx-runtime` / `sharp-runtime` 供平台签名。
- **并发与恢复**：通过 `withResourcePrepareLock` 串行化，先在临时目录安装校验再替换（失败回退原目录，不污染已发布副本）。保留 tsx 精确版本与 JSON require 回归测试，移除 watch-only 的 `fsevents`。

---

## 日志约定

资源准备日志统一标记：`HIT`（校验通过直接复用）、`MISS`（指纹变化/缺失/损坏，重新准备）、`STAGED`（已复制到本次打包目录）、`WAIT`（等待资源锁）。Node 下载器保留 `[nodejs]` 诊断日志；Cuse 的 `CHECK` 仅表示联网检查清单，不等于重新下载整包。

---

## Rust 编译缓存与磁盘维护

- **Dev profile**：主应用 `src-tauri/Cargo.toml` 为 dev（及继承的 test）配置增量编译与 `line-tables-only` 调试信息（保留文件名与行号），需要变量级调试时临时传 `CARGO_PROFILE_DEV_DEBUG=2` 或 `CARGO_PROFILE_TEST_DEBUG=2`；release 与独立 Worker 配置不变。
- **禁止破坏增量编译**：开发入口不得通过 touch 源码、改时间戳或删二进制强制重编。
- **构建期路径隔离**：`build.rs` 读取仓库文件一律用运行期 `std::env::var_os("CARGO_MANIFEST_DIR")`，禁止 `env!` / `option_env!` 将旧目录硬编码进可执行文件（由 `build-resource-staging.test.mjs` 检查）；临时 worktree 使用独立 Cargo target，不复用主工作区 target。
- **显式磁盘维护命令**（均不在 build 中自动执行，固定操作本仓库 target，不受 `CARGO_TARGET_DIR` 影响）：

| 命令 | 用途 |
| --- | --- |
| `npm run cache:rust` | 只读统计本仓库 `target` 大小（含 hardlink 去重估算） |
| `npm run clean:rust:app -- --dry-run` | 预览仅清理主应用开发产物（保留第三方依赖与 bundle）；去掉 `--dry-run` 执行，可加 `--target <triple>` |
| `npm run clean:rust -- --dry-run` | 预览清理整个本仓库 `target`（执行前先退出运行中的本地开发 App） |

> `npm run clean` 会同时删除 `node_modules`，不应用于日常 Rust 缓存清理。`resources/*-cache` 属于下载缓存，不受 Rust 清理影响。

---

## 下载时限、重试与原始缓存

- **Node 公共下载器（`build-resource-download.mjs`）**：DSH 和 Cuse 默认每次请求（含响应体）30 分钟，最多 5 次尝试（1 次首次 + 4 次退避重试），仅重试临时网络错误与 `408 / 429 / 500 / 502 / 503 / 504`。单次请求显式覆盖 Undici 默认 5 分钟头/体超时，并使用独立 `EnvHttpProxyAgent` 读取标准 `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`（完成后关闭连接池）。永久 HTTP 错误与摘要失败立即报错，日志附带 URL、尝试次数与单次时限。
- **文档/语音大资源**：默认 30 分钟/次（保留更长显式配置），先用 Node 尝试 1 次，临时网络失败后回退 `curl` 最多再试 4 次（总计 ≤ 5 次）；完整性失败不触发回退，校验通过后才入内容寻址缓存。
- **引导阶段与包管理器**：
  - 无 Node 引导期：Unix `curl` 与 Windows PowerShell 5.1 兼容的 `download-build-file.ps1` 同样采用 30 分钟/次、最多 5 次尝试，先写私有 `.part` 文件校验后再替换（Windows Git 安装包另需通过 Authenticode 校验）。
  - npm / Cargo：项目 `.npmrc` 与 `.cargo/config.toml` 统一配置 30 分钟超时与 4 次重试（临时目录安装 SDK / tsx / sharp 时显式传参保持一致）；Managed Codex 的 npm 下载先试 1 次镜像再回退官方源最多 4 次。
- **Eigen 源码归档**：锁定在 `src-tauri/document-worker/resource-lock.json`，使用逐字节一致的 [CP2K 官方镜像](https://www.cp2k.org/static/downloads/eigen-5.0.1.tar.gz)（上游为 Eigen 5.0.1 GitLab 归档），保留原大小与 SHA-256。

---

## AgentNet 构建输入

### AgentNet 部署身份

`src-tauri/build.rs` 读取公开的 `MYAGENTS_AGENT_NETWORK_SERVICE_ID` 与 `MYAGENTS_AGENT_NETWORK_DEV_SERVICE_ID`（官方值已内置，无需额外密钥）。Dev service ID 与 `MYAGENTS_SPACE_DEV_BASE_URL=https://space-dev.myagents.io` 仅在 debug 构建生效，release 自动清空。CA / JWS 私钥只配置在 Space Worker，严禁进入客户端构建环境。

### AgentNet 固定协议产物

协议源码由 `MyAgents-Agenthub` 维护；客户端仅消费 `vendor/agent-network-protocol/manifest.json` 与固定 `.tgz`。安装后、typecheck、Web/Node 构建经 `verify-agent-network-protocol.mjs` 校验，Rust `build.rs` 独立校验并只展开包内 Schema/fixtures 到 `OUT_DIR`（同步清理旧 `OUT_DIR` 产物）。升级流程见 [Agent 网络](agent_network.md#公共协议与仓库分发)。

---

## macOS 构建提示与修改验证

- **常见无害提示**：目标 Node 版本显示来自已校验 metadata，不要求在主机运行跨架构二进制；`codesign: replacing existing signature` 表示正常重签打包副本；Tauri CLI 提示 `com.myagents.app` 以 `.app` 结尾属于历史固定应用标识（影响数据目录与 TCC 权限），保持不变且不过滤日志。原生补丁说明见 `vendor/tao/MYAGENTS_PATCH.md` 与 `vendor/tauri-runtime-wry/MYAGENTS_PATCH.md`。
- **修改脚本后的验证**：按影响面运行 `npm run test:build-scripts`（Linux 另跑 `npm run test:linux-package`），确认覆盖同一 helper 的所有平台调用方；涉及签名、跨架构或平台文件替换时，须在对应真机补最小验收。
