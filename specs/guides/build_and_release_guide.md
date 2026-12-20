# MyAgents 构建与发布指南

本文档说明 macOS（ARM64 / x86_64）版本的构建、R2 发布、附属资源发布与完整发版流程。通用资源缓存、DSH / 原生推理 / Cuse 准备机制见 [构建脚本与资源准备规范](../tech_docs/build_resource_preparation.md)，一次性 Apple 证书与公证配置见 [macOS 分发指南](./macos_distribution_guide.md)。

---

## 概览

| 平台 | 架构 | 构建脚本 | 发布脚本 | 平台指南 |
| --- | --- | --- | --- | --- |
| macOS | ARM64 (Apple Silicon)、x86_64 (Intel) | `build_macos.sh` | `publish_release.sh` | 本文档 |
| Windows | x86_64 | `build_windows.ps1` | `publish_windows.ps1` | [Windows 构建与测试指南](./windows_build_guide.md) |
| Ubuntu 24.04 | x86_64 | `build_linux.sh` | 暂无自动发布，手动分发 `.deb` | [Ubuntu 24.04 x64 构建与验收](./linux_build_guide.md) |

### 分发渠道与 R2 布局

所有桌面发布文件托管于 **Cloudflare R2**，经 `download.myagents.io` 对外提供：

| 渠道 | 用途 | 产物 | 清单文件 |
| --- | --- | --- | --- |
| **官网下载** | 手动下载安装 | `.dmg` | `latest.json` |
| **自动更新** | Tauri Updater 应用内更新 | `.app.tar.gz` + `.sig` | `darwin-aarch64.json` / `darwin-x86_64.json` |

```text
myagents-releases/
├── update/
│   ├── darwin-aarch64.json         # ARM 自动更新清单
│   ├── darwin-x86_64.json          # Intel 自动更新清单
│   └── latest.json                 # 官网下载 API
└── releases/
    └── v{VERSION}/
        ├── MyAgents_{VERSION}_aarch64.dmg     # ARM DMG
        ├── MyAgents_{VERSION}_x64.dmg         # Intel DMG
        ├── MyAgents_aarch64.app.tar.gz        # ARM 更新包（不含版本号）
        ├── MyAgents_aarch64.app.tar.gz.sig    # ARM 签名
        ├── MyAgents_x86_64.app.tar.gz         # Intel 更新包（不含版本号）
        └── MyAgents_x86_64.app.tar.gz.sig     # Intel 签名
```

> 本地 Tauri 产物名为 `MyAgents.app.tar.gz(.sig)`，`publish_release.sh` 上传至 R2 时自动追加架构后缀为 `MyAgents_aarch64.app.tar.gz(.sig)` 与 `MyAgents_x86_64.app.tar.gz(.sig)`，避免 ARM 与 Intel 互相覆盖。

---

## 构建脚本

### `build_macos.sh`

构建带 Apple 签名与公证的 macOS Release 应用，交互选择 `1) ARM`、`2) Intel` 或 `3) Both`：

```bash
./build_macos.sh
```

**构建流程：**

1. **加载 `.env`** 中的 Apple 签名/公证与 Tauri 更新签名密钥。正式构建必需配置 `TAURI_SIGNING_PRIVATE_KEY`。
2. **依赖与工具链检查**：核对 Rust（经 `rustup` 读取 `rust-toolchain.toml`）与 `codesign`，从主机缓存准备仓库锁定的 Node/npm。若任一目标未命中原生推理缓存，额外检查 Git、Python ≥ 3.10、CMake ≥ 3.28 与 Apple Clang（原因与缓存规则见 [构建资源准备](../tech_docs/build_resource_preparation.md#当前入口职责)）。
3. **安装依赖与预检**：用 `npm ci` 从锁文件安装依赖，依次校验 Claude Agent SDK JS wrapper、TypeScript 和所选目标的 SDK 原生包。预检通过后才停止残留进程并清理旧产物。
4. **按目标循环构建**：
   - 准备当次目标的 Node、DSH（从 `src/shared/integrated-runtimes/dsh-release.json` 绑定的 GitHub Release 下载校验；本地 Dev 测试改动可用 `./build_dev.sh --dsh-source local --dsh-handoff /absolute/path`）、Cuse Skill+CLI（`prepare-cuse-bundle.mjs`）与文档/语音原生推理（`prepare-native-inference.mjs`）；
   - 执行 `npm run build:assets` 生成绑定该目标 DSH 身份的业务 bundle，并在 Tauri 构建时关闭重复钩子；
   - 对目标原生资源签名，执行 Tauri Release 打包、签名、公证与 `codesign` / `stapler` / `spctl` 复验。
5. **恢复主机 staging**：构建结束后恢复主机架构的 Node、DSH 与业务 bundle。

> Speech adapter 在本机冷构建时启用 `BUILD_TESTING=ON` 并运行 CTest；Apple Silicon 交叉构建 Intel 时设 `BUILD_TESTING=OFF`（标记 `NOT RUN`，不依赖 Rosetta），Intel 运行验收须在 Intel 真机完成。

**必需环境变量：**

| 变量 | 用途 | 必需 |
| --- | --- | --- |
| `APPLE_SIGNING_IDENTITY` | Apple Developer ID Application 证书名 | ✅ |
| `APPLE_TEAM_ID` | Apple 开发者团队 ID | ✅ |
| `APPLE_API_ISSUER` / `APPLE_API_KEY` / `APPLE_API_KEY_PATH` | App Store Connect 公证 API 凭据 | ✅ |
| `TAURI_SIGNING_PRIVATE_KEY` | Tauri 自动更新签名私钥 | ✅ |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Tauri 更新签名私钥密码 | 私钥设有密码时填写 |

---

## 发布脚本

### 桌面产物发布（`publish_release.sh`）

将已构建的 macOS 产物上传至 R2、生成并上传 `latest.json` / `darwin-*.json` 清单，随后自动做 HTTP 可达性校验，并调用 `upload_github_release_mac.sh` 将 DMG 附加到对应的 GitHub Release：

```bash
./publish_release.sh
```

**7 步流程：** 加载 R2 配置（`R2_ACCESS_KEY_ID`、`R2_SECRET_ACCESS_KEY`、`R2_ACCOUNT_ID`）→ 检查 `rclone` → 物料完整性分级检查（无任何 DMG 直接退出；缺单架构或签名须手动输入 `yes`）→ 生成更新清单 → 上传前终审确认 → 上传 DMG 与带架构后缀的 `.app.tar.gz(.sig)` → 上传清单并验证 HTTP 可访问性。

> 若 R2 上传成功但 GitHub Release 附件上传失败，可单独重跑 `upload_github_release_mac.sh`。

### 独立资产发布（按需，非每次发版必跑）

以下三类运行期资源拥有各自的版本锁，**仅在升级对应锁时独立发布**，不绑定每次桌面 App 构建：

1. **托管 Codex Runtime（`publish_managed_codex_runtime.sh`）**
   - 唯一版本锁：`src/shared/managed-codex-runtime.json::version`（固定派生 `runtimeSet = codex-<version>`）。
   - macOS 主机运行 `./publish_managed_codex_runtime.sh -y` 上传 `darwin-arm64` / `darwin-x64` 分片；Windows 主机运行 `.\publish_managed_codex_runtime.ps1 -Yes` 上传 `win32-x64` 分片。默认拒绝覆盖已存在的同平台 manifest（重发须显式传 `--force-republish` / `-ForceRepublish`）。
   - 升级时须同步核对 `scripts/package-managed-codex-policy.js` 与原生文件清单 fixture，保留上游 OpenAI / Microsoft 签名校验（仅固定路径的未签名 helper 才用 `APPLE_SIGNING_IDENTITY` 补签）；本地开发包使用 `npm run package:managed-codex`，禁止上传正式路径。版本目录切换与运行期机制见 [多 Agent Runtime](../tech_docs/multi_agent_runtime.md)。

2. **离线语音模型包（`publish_speech_model_set.sh`）**
   - 锁变化或启用新 `packRevision`（当前 `local-standard-speech-v3`）时，在安装有 `minisign` CLI 的发布机执行：
     ```bash
     npm run publish:speech-model-set -- -y
     ```
   - 脚本复用 Tauri Updater Minisign 私钥与 R2 配置，按内容寻址上传缺失资源并逐一回读比对后再上传签名清单（不得覆盖已发布旧 revision；本地校验用 `npm run package:speech-model-set -- --allow-unsigned`）。架构细节见 [录音与语音识别](../tech_docs/recording_and_speech_recognition.md)。

3. **托管浏览器（`myagents-browser`）**
   - 桌面安装包只携带 Playwright 控制代码，不捆绑也不镜像 Chromium。升级 Playwright 时维护者按 `src/shared/managed-browser-runtime.json` 核对五平台官方有头 Chromium URL、大小与 SHA-256 并提交版本锁，发版前在对应真机验证首次安装与更新。详见 [托管浏览器工具](../tech_docs/managed_browser.md)。

---

## 完整发布流程

### 1. 更新版本号

`package.json` 是桌面 App 版本的唯一数据源。依次更新根包、同步 Tauri / Worker 版本并刷新两份 Cargo lockfile：

```bash
npm version x.y.z --no-git-tag-version --ignore-scripts
node scripts/sync-version.js
cargo tree --manifest-path src-tauri/Cargo.toml --depth 0
cargo tree --manifest-path src-tauri/document-worker/Cargo.toml --depth 0
```

检查 `package.json`、`package-lock.json`、Tauri 版本与两份 Cargo manifest / lockfile 一致后，分别追加 `--locked` 复核上述 `cargo tree` 命令。

### 2. 构建并验证本地产物

```bash
./build_macos.sh   # 选择 3) Both
```

确认两套目标目录均产出 `.dmg`、`.app.tar.gz` 与 `.app.tar.gz.sig`：
- `src-tauri/target/aarch64-apple-darwin/release/bundle/{dmg,macos}/`
- `src-tauri/target/x86_64-apple-darwin/release/bundle/{dmg,macos}/`

### 3. 合并、打标签与创建 GitHub Release

1. 在特性分支显式暂存并提交版本变更与发布说明（禁止使用宽泛暂存），待该分支 HEAD 通过 `.github/workflows/test.yml` 后，以 `--no-ff` 合并到 `main`。
2. 待 `main` 最新 SHA 再次通过 CI 后，按下方协议生成更新记录，创建对应版本标签与 GitHub Release（仓库 `Release (Disabled)` workflow 当前停用，需先建好 GitHub Release 供本地脚本附加安装包）。

#### 更新记录协议

只维护根目录 [CHANGELOG.md](../../CHANGELOG.md)。正式版本按版本号降序，二级标题为 `## [x.y.z] - YYYY-MM-DD`，版本号不带 v，日期用实际发布日期。草稿放在最上方的 `## [Unreleased]`。用 `### Added`、`### Changed`、`### Fixed` 等三级标题分组，每组紧接非空列表。长条目用 `- **一句话结论。** 入口与影响。`，短修复可以直接用普通列表。省略空分组。只写可公开的用户变化，避免 HTML、远程图片和内部链接。

先把本次正式条目与应用版本号同步，再构建安装包。Vite 通过同一个生成器把全量正式历史打入应用，离线可从「设置 → 关于 → 更新记录」抽查本次内容和过往版本。构建不访问线上历史。

准备版本时运行 `node scripts/release-changelog.mjs --version "$VERSION"` 预检。锁定通过 CI 的完整提交号 `RELEASE_SHA` 后，在仓库根目录生成两份临时文件。任何一步失败都先修正输入，禁止手改产物或提交生成的 JSON。

```bash
RELEASE_DIR="$(mktemp -d)" &&
node scripts/release-changelog.mjs --sha "$RELEASE_SHA" --version "$VERSION" --out-dir "$RELEASE_DIR"
```

- `notes.md` 供 GitHub Release 的 `--notes-file` 使用，含本次版本标题及正文。
- `changelog.json` 的结构为 `{ "schemaVersion": 1, "releases": [{ "version": "0.6.2", "date": "2026-12-13", "bodyMarkdown": "…" }] }`。按版本号从新到旧收录全部正式记录，首项匹配该提交的应用版本。正文保留分组、引用和嵌套列表，去掉版本行和末尾分隔线。兼容新增字段和未知分组。记录只用于阅读，客户端可下载的版本、URL 与签名仍取自本平台更新清单。

公开 Release 后，仅在授权包含 R2 更新记录发布时，由发布负责人一次性同步到 `update/changelog.json`。各平台脚本不写这一共享文件。先核实公开标签、最新版本和发布范围，避免并行覆盖同一对象。在已加载桌面发布 R2 环境变量且装有 `rclone`、`curl` 的环境中运行以下命令。

```bash
bash scripts/publish-changelog.sh "$RELEASE_SHA" "$VERSION"
```

脚本从同一 SHA 重新生成文件，核对本地标签，只允许在历史开头添加正式版本，拒绝删除、重排或改写任何已发布版本的日期与正文，并回读 R2 与公网地址比对。回读失败时区分上传与 CDN 刷新结果，排查后单独补做，不能宣称已同步或重新创建 Release。清理本次临时文件。只做合并、GitHub 发布或安装包回滚时不改线上历史。

### 4. 发布桌面产物与验收

若本次版本升级了托管 Codex、语音模型包或托管浏览器版本锁，先确认对应资源已发布/可达并完成真机烟雾测试，再执行桌面上传：

```bash
./publish_release.sh
```

验证公网清单与 GitHub Release 附件：

```bash
curl -s https://download.myagents.io/update/latest.json | jq .
curl -s https://download.myagents.io/update/darwin-aarch64.json | jq .
curl -s https://download.myagents.io/update/darwin-x86_64.json | jq .
```

---

## 环境配置参考

### `.env` 模板

```bash
# === Apple 签名与公证 ===
APPLE_SIGNING_IDENTITY="Developer ID Application: Your Name (TEAM_ID)"
APPLE_TEAM_ID="TEAM_ID"
APPLE_API_ISSUER="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
APPLE_API_KEY="XXXXXXXXXX"
APPLE_API_KEY_PATH="/path/to/AuthKey_XXXXXXXXXX.p8"

# === Tauri 更新签名（私钥须为单行，换行符转义为 \n：cat key.pem | tr '\n' '\\n'）===
TAURI_SIGNING_PRIVATE_KEY="xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
TAURI_SIGNING_PRIVATE_KEY_PASSWORD="your-password"

# === Cloudflare R2 ===
R2_ACCESS_KEY_ID="xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
R2_SECRET_ACCESS_KEY="xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
R2_ACCOUNT_ID="xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
```

> 确保 `.env` 位于 `.gitignore` 中，且文件权限设为 `chmod 600 .env`。

### 生成 Tauri 更新签名密钥

```bash
npx tauri signer generate -w ~/.tauri/myagents.key
```

将私钥写入 `.env` 的 `TAURI_SIGNING_PRIVATE_KEY`，将公钥写入 `src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`。

---

## 故障排查

| 问题 | 排查与处理 |
| --- | --- |
| 未生成 `.sig` 签名文件 | 检查 `.env` 是否正确配置 `TAURI_SIGNING_PRIVATE_KEY` |
| Apple 公证超时或失败 | 核对 Apple API 凭据与网络连通性；详细排障见 [macOS 分发指南](./macos_distribution_guide.md#常见问题) |
| 物料检查报错 | 按提示核对缺失架构产物并重跑 `./build_macos.sh` |
| 上传后 HTTP 验证失败 | 等待 CDN 缓存刷新或核对 R2 公开访问配置 |
| 应用内更新检查失败 | 检查 `src-tauri/tauri.conf.json` 的 `plugins.updater.endpoints`、应用与系统代理配置及网络连通性，并查看 Rust `[Updater]` 日志 |
| 更新签名校验失败 | 确认 `tauri.conf.json` 中的 `pubkey` 与构建私钥匹配，且对应 `.sig` 已完整上传 |

更多构建期排障见 [构建问题排查指南](./build_troubleshooting.md)。

---

## 相关文档

- [构建脚本与资源准备规范](../tech_docs/build_resource_preparation.md)
- [macOS 分发指南](./macos_distribution_guide.md)
- [Windows 构建与测试指南](./windows_build_guide.md)
- [Ubuntu 24.04 x64 构建与验收](./linux_build_guide.md)
- [自动更新架构](../tech_docs/auto_update.md)
- [Bundled Node.js 运行时架构](../tech_docs/bundled_node.md)
- [Cuse bundle](../tech_docs/cuse_bundle.md)
