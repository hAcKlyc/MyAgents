# Cuse 内置 Skill 与 CLI

Cuse 独立仓库负责桌面操作能力、CLI、帮助文档、Skill 内容及版本发布；MyAgents 消费完整的 Skill 包。它在产品中属于全局**可关闭的系统内置 Skill**：首次默认启用，内容随客户端更新覆盖，用户的关闭状态由 `skills-config.json.disabled` 保留。它不在 `REQUIRED_SYSTEM_SKILLS` 清单中，也不注册内置 MCP。

## 构建归属与交付结构

macOS 和 Windows 的正式与开发构建脚本调用 `scripts/prepare-cuse-bundle.mjs RUST_TARGET_TRIPLE`，严格按构建目标选择平台包，不得按宿主机系统猜测：

| 构建目标 | Cuse 包 |
| --- | --- |
| `aarch64-apple-darwin` / `x86_64-apple-darwin` / `universal-apple-darwin` | `macos-universal` Skill ZIP |
| `x86_64-pc-windows-msvc` | `windows-x64` Skill ZIP |
| Linux | 不携带 Cuse；清理该构建树中残留的其他平台 Cuse staging 目录 |

每次准备都会读取 `https://download.myagents.io/cuse/bundles/latest.json`，校验其指向版本 manifest 的 SHA-256 与长度，并选取 `packages.skill`。本地已有的 staging 目录必须同时满足 metadata 中的版本、source commit、平台、入口、完整文件清单、逐文件哈希以及 macOS 可执行权限要求；任意一项缺失或不匹配时：

1. 优先复用 `src-tauri/resources/cuse-cache/downloads/` 中按 SHA-256 寻址的原始 ZIP；
2. 仅当缓存不存在或校验失败时才重新下载；
3. 待 ZIP 校验通过、所有压缩成员均为安全普通文件且解包完整性校验通过后，再原子替换 `bundled-skills/cuse/`。

网络异常或校验失败时直接终止构建，保留本地旧包，绝不拿旧包冒充最新版本。

`bundled-skills/cuse/` 是被 Git 忽略的构建产物目录，通过既有的 Tauri `bundled-skills` resources 映射打包进应用。不要手工提交二进制、从 MCP 包拼装 Skill，或本地修改上游 `SKILL.md`。目录内包含 `SKILL.md`、`package.json`、`LICENSE`、`references/`、`scripts/cuse[.exe]` 以及可选的 Python 辅助脚本（Python 仅用于可选编排，CLI 本身不依赖 Python 或 Node）。

直接调用底层 `tauri build/dev` 时，需先执行 `npm run prepare:cuse -- <target>`（各平台构建脚本已自动包含该步骤）。该机制不包含版本 pin、独立锁文件、运行时下载器或客户端后台自更新任务。每次准备都会输出实际版本、平台和 ZIP SHA-256，便于追溯构建输入。

## macOS 签名与启动同步

Cuse 上游发布包采用 ad-hoc 签名。MyAgents 的 macOS 发布构建在下载校验完成后，使用 `APPLE_SIGNING_IDENTITY` 对资源目录中的 Cuse CLI 执行 Developer ID、hardened runtime 与 timestamp 签名，再由 Tauri 封装应用（开发构建若配置了同一签名身份也会执行签名）。Tauri 不会自动签 `Resources` 下的任意可执行文件，此显式步骤与内置 Node、Claude 二进制的签名流程一致。

`package.json` 保留上游交付的 metadata。由于签名会改写 CLI 二进制字节，上游哈希仅用于**签名前的下载校验**：

- 下次构建检测到已签名的 staging 哈希变化时，会从已验证的原始 ZIP 缓存重新解包；双架构共用同一份 universal ZIP，签名不会污染原始缓存（历史 checkout 首次补齐缓存需下载一次）。
- 客户端启动同步时以**当前 App bundle 内的实际文件**为准进行比较和复制，不能用上游哈希拒绝已完成正式签名的应用。

Rust 的 `cmd_sync_system_skills` 在既有同步锁内负责安装与更新 `~/.myagents/skills/cuse/`。除系统 Skill 版本戳外，同步还会逐项核对 App 源文件与已安装目录的 metadata、文件字节、必需文件、普通路径及 macOS 可执行位。因此即便只更新了 Cuse 版本而未递增系统 Skill 版本号，也能自动同步；文件缺失、内容损坏或执行位丢失都会触发修复。源文件不完整时保留旧副本，不先删后拷。Linux 平台跳过 Cuse 同步，不阻断其他系统 Skill。

同步只写入 Skill 目录，不修改 `skills-config.json`。用户在「全局 Skills」中关闭 Cuse 后，应用更新仍会刷新内容，但不会重新启用。界面复用 `systemOwned: true, required: false` 语义（内容只读、允许启停）；项目自行维护的同名 Skill 仍遵守项目优先规则。

## Runtime 使用与平台体验

所有 Runtime 均沿用现有的全局 Skill 清单与能力筛选链路。内置 Claude Agent SDK（`builtin`）和 Claude Code 的工作区链接，以及 Codex 的临时 Skill 根目录都会链接整个 `cuse/` 目录，保留相对路径下的 `scripts/` 与 `references/`。Agent 从实际加载的 Skill 根目录读取 `package.json.entrypoint` 并解析为绝对路径，按需通过 `--help` 与 `readme` 了解用法，不依赖系统 `PATH`。更新在下次启动同步后，随既有的 Runtime 加载与空闲重建生效。

- **macOS**：支持 Cuse 的后台窗口定向输入；前台输入仍共享用户鼠标与焦点。
- **Windows**：支持前台操作，后台方案返回不支持。
- **Linux**：不提供该 Skill。

权限说明与操作规范由随包 Skill 及 CLI 的 `--help` / `readme` 渐进披露，MyAgents 不在全局系统提示词中重复维护这些细节。首次实际操作时仍可能需要系统辅助功能或屏幕录制权限。

关闭该 Skill 仅影响能力发现与后续对话加载，不构成撤销操作系统权限、拦截已知绝对路径执行或中止当前 Agent 操作的安全开关。

## 验证与故障定位

- `node --test scripts/prepare-cuse-bundle.test.mjs scripts/build-resource-staging.test.mjs`：验证构建目标、完整性、补全、故障保留与脚本接线。
- Rust `cuse_skill::tests` / `system_skills_tests`：验证完整目录内容、签名后实际字节比对、同步、缺文件/权限修复及关闭状态保留。
- `project-user-config-sync.unit.test.ts` 与 `codex-app-server-protocol.unit.test.ts`：验证全局开关切换与相对资源挂载。
- 对真实 staging CLI 执行 `--version`、`--help`、`readme`（Windows ZIP 可在 macOS 上做包完整性校验，原生执行需在 Windows 环境验证）。

下载时限、重试和诊断沿用 [构建资源下载策略](build_resource_preparation.md#下载时限重试与原始缓存)。每次准备均联网核对发布元数据，ZIP 命中本地缓存时跳过下载；失败时保留旧 staging，网络恢复后重跑原平台构建脚本即可。用户端文件损坏会在下次启动时由 App bundle 自动修复；若 App 自身缺包，则需修复客户端构建产物。

可选原生验收：准备并签名 Cuse 后，将 `MYAGENTS_CUSE_SMOKE_SOURCE` 指向完整的 `cuse/` 目录，显式运行 ignored 的 Rust 测试 `cuse_prepared_bundle_native_smoke`。该测试通过真实的系统 Skill 同步辅助函数安装到临时目录，再调用同包 CLI 的 `version` / `help` / `readme`，不触碰用户 Skill 目录或桌面输入。
