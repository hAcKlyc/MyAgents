# 构建脚本与资源准备规范

## 定位与适用范围

本文是 setup、开发构建、正式构建及其资源准备 helper 的设计与维护规范。新增或修改这些脚本时必须遵循下述原则，并维护对应验证；后续章节说明当前实现如何落实这些原则。发布上传、自动更新和 App 运行时下载各自遵循所属模块的协议，不能直接套用构建下载策略。

当前命令、默认参数、版本和可执行行为以代码、配置与测试为准；本文负责解释职责边界、不变量和设计取舍。发现实现与规范不一致时，先核实代码与历史，再修复实现或更新已变更的设计，不能把旧实现偶然如此当成新脚本的范例。

- 操作步骤与平台依赖：[macOS 构建与发布](../guides/build_and_release_guide.md)、[Windows 构建](../guides/windows_build_guide.md)、[Linux 构建](../guides/linux_build_guide.md)。
- 资源专属约束：[内置 Node](bundled_node.md)、[Cuse](cuse_bundle.md)、[CLIProxy](managed_cliproxy.md)、[文档处理](document_processing.md)、[录音与语音](recording_and_speech_recognition.md)。

## 新增与修改脚本必须遵循的原则

1. **入口负责组织流程，资源 helper 负责资源是否可用。** setup 与 build 必须复用同一资源准备入口；平台脚本不得另写版本、缓存命中或补下载逻辑。平台入口须能补齐其声明负责的资源，不能依赖过去运行过另一个入口；直接调用底层工具的前置条件须在指南中明确。
2. **每项事实只有明确的权威来源。** 资源版本、目标架构、摘要与发布策略来自既有 lock、manifest 或配置。锁定版本与跟随 latest 是两种明确策略，不能因缓存或网络失败偷偷切换；新增资源必须先说明采用哪一种。
3. **按本次构建目标准备，区分 host 与 target。** 主机能力用于判断能否运行构建工具，目标参数用于选择交付资源。双架构和交叉构建不得沿用上次 staging 的架构；架构无关的业务产物在一次构建中只生成一次。
4. **校验后复用，让重复执行自然收敛。** 文件存在不等于就绪；必须按资源契约验证版本、平台、完整性、权限及必要的可执行能力。已有锁定摘要时必须核对摘要。命中缓存不能绕过验证，修复缺失或损坏资源不应要求清空所有缓存。
5. **原始缓存与可变打包副本分开。** 缓存保存可复用的已验证输入或准备结果，解包、签名及平台修饰落在独立 staging。不得因共享 inode 或原地改写污染缓存，也不能拿签名后的字节冒充上游原始 artifact。
6. **失败有边界，重跑有路径。** 直接资源下载使用已有公共下载策略，为请求及响应体设置时限，有限重试临时故障，并执行资源契约规定的大小与摘要校验；完整性或永久错误直接失败。下载半包不得成为正式资源，先在临时路径完成验证再交付。修改替换流程时必须说明失败后旧资源是否保留、如何恢复，不能把局部替换描述成整个构建的事务保证。
7. **副作用归属清楚。** prepare 不兼任发布上传、修改应用版本或安装系统依赖；系统环境安装由明确的 setup/install-deps 路径承担。资源锁只保护其声明的范围，不能据此假设同一个 checkout 可并行签名或打包。
8. **日志与验证服务于实际使用。** 日志说明检查、命中、缺失原因、下载尝试和失败阶段，不能把准备开始写成成功。新增故障路径用隔离测试固定，特别覆盖重复执行、缓存损坏、下载中断、目标切换和失败后的已有资源；真实网络与平台验收单独执行并注明限制。

应优先扩展下文的现有 helper。确需新 helper 时，说明现有实现为何不能承担该职责；不为单个资源重新建立一套下载、缓存或重试框架。可确定性检查的约束应落入测试或静态检查，文档保留其原因与使用入口。

## 当前入口职责

### Integrated DSH 构建来源

`scripts/integrated-runtimes/prepare-dsh-runtime.mjs` 在打包前选择 DSH handoff。唯一的发行选择是 `src/shared/integrated-runtimes/dsh-release.json` 中的 `version`；正式入口和直接 `npm run tauri:build` 从该版本的 GitHub Release `manifest.json` 选择目标资产。packaged Dev 入口也默认使用该版本，只有显式传入 `local` 和绝对 handoff 路径才改用本地资源。Release 构建按清单校验整个 `.tar.gz` 的大小与 SHA-256，再读取必要的身份清单、复制到临时 staging 并原子暂存；不再逐文件扫描暂存副本。本地 handoff 没有归档摘要，暂存副本使用构建机 Node 调用官方 handoff 结构 verifier；不执行目标 Node/npm 或 Runtime self-check。`tauri:build:prepared` 消费已暂存的 Runtime，不重复遍历交付清单。macOS 正式构建在每个目标的准备完成后，为 DSH staging 内所有 Mach-O 文件附加 Developer ID、secure timestamp 与 hardened runtime 签名，再交给 Tauri 打包和公证；签名不修改 Release 归档、缓存或上游清单。

本地 Dev 的 effective lock 和 compatibility 由 handoff 派生，写入 ignored 的 `dsh-build-selection-v1.json`；Vite、Sidecar esbuild 与 Rust build.rs 在同一次构建读取该身份。打包 Dev App 与正式 App 都运行这个 Sidecar bundle，只有 `tauri dev` 运行源码。它不改动已提交的版本选择。每个目标有自己的原生 DSH 资产，因此 macOS 双目标构建在目标循环中分别准备 DSH 并重建业务 bundle。`npm run tauri:build:prepared` 只供已调用 prepare 的平台脚本使用；通用直接入口负责自己准备。若绑定版本的 GitHub Release 尚不可用，默认构建会在请求清单时失败；需打 Dev 包时可显式使用 `--dsh-source local --dsh-handoff /absolute/path`（Windows 为 `-DshSource local -DshHandoff`）。本地 handoff 由 MyAgents-dsh 的 `scripts/build-local-handoff.mjs` 生成，先在其仓库完成 setup 并提交源代码即可；本地 Dev 不要求模型密钥或原生模型验收，handoff 标记为待原生验证。该仓库的 `specs/tech_docs/assurance/development-and-local-integration.md` 维护完整入口。

升级正式绑定的 DSH 版本时只编辑 `dsh-release.json` 的版本号。MyAgents 通过 `https://github.com/hAcKlyc/MyAgents-dsh/releases/download/v<version>/manifest.json` 读取发布方维护的四平台清单，按目标核对包大小、archive/handoff/Runtime/compatibility 摘要、共同源码提交、原生模块和 Host 契约，再派生本次 effective lock。Release 的完整字节校验以归档摘要为界，暂存复制失败会回滚旧目录，但不对复制后的每个文件重新计算摘要；本地 handoff 仍逐文件验证。客户端静态生成文件保留为未准备的 source-mode 编译快照，不用旧版本中嵌入的版本号和摘要阻止选定的新 Runtime。运行时检查必要文件和路径，并在进程握手中核对协议身份与 Host 方法表面，不重新遍历交付清单。`dsh-lock.json` 保留未准备的 source-mode 开发身份快照；显式本地 Dev 构建以 handoff 派生的 effective lock 为准。未打包的 `tauri:dev` 沿用 staged Runtime 与 source-mode 路径；`local` 覆盖范围是 `build_dev*` 的打包构建。

`setup.sh` / `setup_windows.ps1` 准备开发依赖与 host 资源；平台 build 脚本检查本次目标并准备安装包。不能把“以前运行过 setup”作为资源就绪依据。两类入口复用资源 helper，由 helper 校验版本、目标、完整性后决定复用或补齐。

Windows Dev 与 Release 都通过 `ensure_claude_sdk_package.ps1 -Stage` 校验当前锁定的 SDK native 包，并把通过校验的 `claude.exe` 暂存到 Tauri 资源目录。暂存先复制、核对 SHA-256 与 PE 签名，再替换旧文件；不能让 Dev 入口沿用上一次构建留下的二进制。应用内置 SDK 包版本与用户 PATH 上独立安装的 `claude` CLI 版本应分别诊断。

Linux 的 `--prepare`、Debug 和 Release 入口共用 `build_linux.sh`，由 `stage-claude-sdk-linux.mjs` 对照根 manifest、lock、已安装的 JS wrapper/native 包版本与 x64 ELF 身份后暂存。已安装包版本不符时立即失败并提示重新安装依赖，不把旧 `node_modules` 视为绑定版本。

macOS Dev / Release 在构建业务 bundle 前检查已安装的 SDK JS wrapper；此检查同时核对根 manifest 和 lock 中的八个平台原生包版本。macOS setup、Dev 与 Release 统一调用 `scripts/ensure_claude_sdk_package.sh` 校验和补齐原生包：setup/Dev 默认主机架构，Release 显式传入所选目标架构。共享脚本负责源包版本、Mach-O 完整性和原始签名校验，补装时说明目标/版本并显示 npm HTTP 日志；网络与缓存仍由 npm 管理。正式构建随后按目标复制 `claude`、校验 staging 并签名打包副本，不签名 node_modules 中的源包，也不再扫描旧 SDK 的 vendor 目录。

Linux 的 setup 通过 `build_linux.sh --install-deps` 和 `--prepare` 复用资源路径，debug/release 也走该脚本。macOS/Windows 的开发版仍可使用项目 node_modules 提供 sharp/tsx；正式包必须携带自包含资源。

macOS 正式构建完成各目标打包后，收尾步骤使用同一准备入口恢复主机架构的 Node、DSH 和 CLIProxy，并在恢复 DSH 选择后重建业务 bundle。Node 与 DSH 的原生依赖必须属于同一目标，业务 bundle 也必须绑定恢复后的 DSH 身份；只恢复 Node 会让本地启动加载另一架构的 Runtime。此步骤只更新 checkout 的 staging，不修改已经打包的 App；任一准备或业务构建失败都会使脚本失败，重跑准备入口可恢复，不提供跨资源事务回滚。

## macOS 公证上传

`build_macos.sh` 在每个目标的 Tauri 调用中临时将 `scripts/macos-notary-tools` 放到 PATH 前端。该目录的 `xcrun` 适配仅为 `notarytool submit` 选择上传参数，再 `exec /usr/bin/xcrun`。默认传 `--no-s3-acceleration`，设置 `APPLE_NOTARY_S3_ACCELERATION=1` 时传 `--s3-acceleration`。可在本地 `.env` 中设置，构建日志会显示使用的模式。查询、公证票据附加、编译工具查找及其参数、输出、退出码均原样传递。当前 Tauri 2.11.4 没有此上传选项，适配范围限定为正式构建子进程，不修改系统工具、代理、全局 PATH 或凭据，也不接管 Tauri 的 ZIP 签名、公证等待、DMG 和 updater 打包顺序。

正式构建默认绕过 S3 加速上传入口；这不保证所有网络故障都能消失，失败仍由原工具返回。Tauri 2.11.4 未检查 stapler 的退出码，因此每个目标返回后必须通过 `codesign --verify --deep --strict`、`stapler validate` 和 `spctl --assess` 才报告完成。升级 Tauri 时核对其 `xcrun notarytool submit` 调用形态；若上游提供正式选项，应使用该选项移除适配。`macos-notarization.test.mjs` 覆盖参数与退出码保真、两架构接线、PATH 隔离和未验证产物的失败短路。

## Tauri 事件依赖补丁

Tauri JS event API 与 Rust 生成的注册/清理脚本是成对的依赖契约。当前精确版本、原始/修复字节由 `scripts/patches/tauri-events.json` 与 Cargo manifest/lock 固定；`postinstall` 应用 ESM/CJS 补丁，web dev/build/typecheck 检查补丁存在。Rust 经 `[patch.crates-io]` 使用 `vendor/tauri`，原始 crate 清单、唯一源码差异与移除条件见该目录 `MYAGENTS_PATCH.md`。构建不改写共享 Cargo 缓存，也不在业务组件注入事件补救逻辑。

`vendor/tauri/**` 在 `.gitattributes` 中禁止文本转换，保留上游归档与补丁的精确字节；不能通过归一化校验输入绕过 provenance 检查。旧 Windows checkout 若已被 `core.autocrlf` 转成 CRLF，`postinstall` 仅在逐文件确认恢复 LF 后的 SHA-256 与上游清单或成对补丁完全一致时写回准确字节；存在其他修改则在写入前失败。检查模式只验证文件，不修复；回归测试覆盖旧 checkout 的换行漂移、异常字节及 `core.autocrlf=true` 的新检出。

这份补丁修复 callback 释放依赖延迟 descriptor 的竞态，以及 descriptor / 空 event table 未释放；必须随同一次 native + web 构建交付，不能仅热更新 JS 后假定旧 native 也已修复。升级时同时复核 `scripts/tauri-event-lifecycle.test.mjs` 与 `npm run test:native:tauri-events`；已完成取消不应留下回调或元数据，延迟注册不得复活取消对象。该生命周期修复不等于确认 #667 OOM 原因。

## 业务 bundle 与本次 Runtime 选择一致

`npm run build:assets` 是前端、Sidecar、Bridge、CLI 的组合入口。构建派生的 DSH 契约和身份进入业务 bundle，因此必须在选定本次 target 的 handoff 后执行，不能跨 target 复用上一份 bundle。各产物细节仍属于既有 Vite / esbuild driver。

- 直接 `npm run tauri:build`：主配置的 `beforeBuildCommand` 调用 `build:assets`。
- macOS/Windows build：先成功运行 `build:assets`，再用**本次命令的配置覆盖**关闭钩子；不修改持久 Tauri 配置。macOS release 在每个 target loop 中先 prepare DSH 再构建业务 bundle；单目标 Dev/Windows 构建只执行一次。
- Linux build：沿用 Tauri 默认钩子，只执行一次。Linux `--prepare` 仅准备开发资源及 Node 业务 bundle，不生成前端发行包或 Rust 应用。

遗漏显式业务构建后关闭钩子会打包旧产物。`scripts/build-assets.test.mjs` 检查组合入口、失败短路、各平台调用次序以及默认钩子，`scripts/linux-package.test.mjs` 执行隔离的 Linux 入口流程。

## tsx / sharp 的缓存与打包副本

`setup-tsx-runtime.mjs` 与 `prepare-sharp-runtime.mjs` 使用 `npm-runtime-cache.mjs`。平台脚本不判断 cache、不维护另一份 sharp 版本表，也不自行安装 native 变体。

- 依赖 authority：根 `package.json` 的精确版本和 `package-lock.json` 中对应运行时的依赖闭包。保留 npm 的嵌套包布局，剥离仅用于项目开发分类的 dev 标记，使用隔离 lock 执行 `npm ci --ignore-scripts`。跨目标 optional dependencies 按 os/cpu/libc 选择，避免运行目标架构的 postinstall。
- 指纹：目标 os/cpu、上述 lock 内容及准备/验证实现。应用版本和无关依赖不参与 tsx/sharp 指纹；文档/语音原生资源指纹规则不变。
- 缓存：`src-tauri/resources/npm-runtime-cache/<name>/<os>-<cpu>/<fingerprint>/`。完整文件清单检查哈希、大小、可执行权限、相对符号链接及额外文件；校验 native 文件的目标架构。host target 另实际执行 tsx JSON loader、esbuild 和 sharp 图像转换。
- 发布：验证通过后将 cache payload **复制**到 `tsx-runtime` / `sharp-runtime`，不使用 hardlink。macOS 继续对打包副本做完整 Mach-O 验证和签名，不能修改 cache。
- 并发：复用 `withResourcePrepareLock` 串行化这两个资源的准备/投影。它不承诺整个 checkout 的并行构建安全；Tauri snapshot / 平台签名期间仍不能由另一次 build 改写同一 staging。
- 失败：先在临时目录安装和验证；失败不覆盖已发布资源。正常投影替换失败时回退原目录。进程强杀不是跨目录事务保证；再次执行准备入口从已验证缓存重新投影即可。

保留 tsx 的 exact pin 和 JSON require 回归检查；移除 watch-only 的 fsevents，拒绝意外原生库。sharp 的 native 包版本来自锁定的依赖关系，所有 release 平台均走同一准备入口，平台签名仍由平台脚本负责。

## 日志与成本

准备日志使用 `HIT`（校验后复用）、`MISS`（指纹变化/缺失/损坏，需要准备）、`STAGED`（复制到本次打包目录）与 `WAIT`（等待资源锁）。已有 Node 下载器保留带版本/架构原因的 `[nodejs]` 日志；文档、语音与 CLIProxy 同样标记缓存结果。Cuse 在判断本地资源前仍会联网检查当前发布清单，`CHECK` 不等于下载完整资源。

热缓存仍要读文件校验并复制，不能承诺零 IO 或整个 build 离线。前端与 Node 业务产物按本次 target 的 Runtime 选择构建，不在 Tauri 钩子重复执行；Rust 保留自身增量编译机制。完整安装包、签名及真实 OS 运行仍按对应平台发布指南验收。

## Rust 编译缓存与磁盘维护

主应用的 `src-tauri/Cargo.toml` 统一设置 dev profile：保留增量编译，调试信息使用 `line-tables-only`，保留 backtrace 的文件名与行号；test 继承 dev。macOS、Windows、Linux 和直接 Cargo 构建共用此配置，release 与独立 Worker 的 profile 不变。需要变量/类型级调试时临时设置 `CARGO_PROFILE_DEV_DEBUG=2`（测试使用 `CARGO_PROFILE_TEST_DEBUG=2`）；切换 profile 配置本身会生成另一组缓存。

Rust 源码变化由 Cargo dep-info 跟踪，资源/config 由现有 build.rs 与 tauri-build 的 `rerun-if-changed` 跟踪。开发入口不得通过 touch 源文件、修改 LastWriteTime 或删除可执行文件强制重编译；若发现漏跟踪，应修正对应输入声明。打包前清理 bundle/staging 的职责保持独立。

构建脚本读取 checkout 内的输入时，使用执行期 `std::env::var_os("CARGO_MANIFEST_DIR")`；禁止用 `env!` / `option_env!` 将编译脚本时的目录固化进可执行文件。缓存脚本可能来自已删除或仍存在的旧 checkout，后者会静默混用 package、组件 source pin 和 DSH selection。`build-resource-staging.test.mjs` 对主构建脚本及 CLIProxy 校验模块约束这一边界。临时工作树的验证使用独立 Cargo target，不复用主工作区 target；应用和依赖的其它编译期路径也属于各自 checkout，不能据此承诺整个缓存可跨 checkout 共享。

平台入口在执行依赖检查、`npm install` / `npm rebuild` 等依赖操作前，必须先以脚本所在目录确定项目并切换 cwd；不能等到 TypeScript 或 Tauri 构建阶段才切换。用绝对路径从另一目录调用开发脚本，也应只检查和更新该脚本所属 checkout 的依赖。上述测试同时覆盖 macOS 开发入口的跨目录初始化和 Windows 开发入口的安装顺序。

缓存不等于下载资源：`target/debug/{deps,incremental}` 保存编译对象，`resources/*-cache` 保存可复用构建输入。前者包含不同依赖、feature、编译参数与历史构建的产物；保留增量编译并不提供磁盘硬上限，也不意味着每次构建完整追加一份。

仓库根目录提供三个显式命令（均不在 build 中自动执行）：

| 命令 | 用途 |
|------|------|
| `npm run cache:rust` | 只读统计本仓库 target，显示文件总大小及 hardlink 去重大小；不跟随 symlink。并发变化下为近似快照，不代表 APFS 实际可回收空间。 |
| `npm run clean:rust:app -- --dry-run` | 预览 Cargo 按包清理主应用开发产物；保留三方依赖与打包 bundle。移除 `--dry-run` 执行。指定 target 的开发产物可追加 `--target <triple>`。 |
| `npm run clean:rust -- --dry-run` | 预览清理整个本仓库 target，包含各架构、release 和应用包。移除 `--dry-run` 执行前先退出从 target 启动的 App。 |

清理由 Cargo 持有构建目录锁并选择产物，不维护另一套按文件年龄删除/自动淘汰算法。两个清理入口显式固定仓库 target，避免继承 `CARGO_TARGET_DIR` 后误清其它项目。源码、用户数据和 `resources` 下的下载缓存不在清理范围。清理后下次编译较慢；修改 profile 不会自动删除旧缓存，历史大目录可先执行主应用清理，再按需做全量清理。`npm run clean` 还会删除 node_modules 等，不应用于日常 Rust 缓存维护。

## 下载时限、重试与原始缓存

构建资源的 HTTP 字节获取共用 `build-resource-download.mjs`，版本选择、SHA/签名校验、缓存提交仍由原资源 owner 负责。DSH、Cuse、CLIProxy 默认每次请求（含响应体）30 分钟，最多 5 次尝试（首次请求加 4 次重试），仅临时网络故障和 408/429/500/502/503/504 退避重试。下载时按请求覆盖 Undici 的响应头与正文计时，避免其默认五分钟先于总期限中断；每次资源下载拥有独立的 `EnvHttpProxyAgent`，与 curl/npm 一样读取标准 HTTP_PROXY、HTTPS_PROXY、NO_PROXY 环境配置，完成或失败后关闭连接池，不依赖 Node 与 npm Undici 的全局 dispatcher 兼容性。实际下载需先安装项目 npm 依赖，前置检查与缓存命中不加载 transport 依赖；独立 Rust CI 也先安装锁定依赖再准备资源。永久 HTTP、超限或校验失败不以重复请求掩盖。错误包括请求 URL、已尝试次数与单次时限。

文档/语音锁定大资源默认每次 30 分钟，显式更长时限仍保留；先尝试一次 Node transport，临时网络失败后沿原有 curl 代理兼容回退再尝试最多四次，总计不超过五次。curl 每次传输沿用该资源的时限，父进程预算覆盖剩余传输与重试间隔。完整性失败不触发 curl 回退，只有校验成功的文件能进入内容寻址缓存。原有离线命中、旧 cache 迁移与 fingerprint 规则继续有效。

Cuse 的原始 ZIP 使用同一 `acquireLockedResource` helper，缓存到 `resources/cuse-cache`；解包到 `bundled-skills/cuse` 后的平台签名只改变构建副本。当前 release metadata 仍每次检查，不把旧缓存当成最新发布。CLIProxy 继续按仓库签名快照选择版本，其已有 ZIP 缓存不变。Node、tsx、sharp 已有的 target/version cache 和复制流程不另建一套。

尚无 Node 的引导阶段使用平台自带下载器：Unix Node curl 为 30 分钟/次、最多 5 次尝试；Windows Node/rustup/Git 共用 PowerShell 5.1 兼容的 `download-build-file.ps1`，30 分钟/次、最多 5 次尝试，仅重试临时故障，私有 partial 下载完成后才替换目标，失败清理 partial。Windows Git installer 不再仅判断文件存在，历史半包和新下载均须通过 Authenticode 完整性校验。npm 资源下载由项目 `.npmrc` 统一为 30 分钟、四次重试；在临时目录安装 SDK、tsx/sharp 的 helper 显式传入相同参数，避免丢失项目配置。Managed Codex 的 npm 打包下载先试一次镜像，回退官方源最多四次；直接使用官方源时最多五次。Cargo 使用项目 `.cargo/config.toml` 的原生 HTTP timeout 和 retry 配置（1800 秒、四次重试）；这些参数遵循包管理器自身的请求语义，不是整条编译命令的时限。Git 源码拉取、rustup 和系统包管理器仍由工具自身管理，不能把整项编译或工具安装当成单个文件下载。发布上传与 App 运行时下载不属于此策略。

## Eigen 源码归档

语音原生构建的 Eigen 归档由 `src-tauri/document-worker/resource-lock.json` 固定，所有目标共用同一下载入口。下载地址使用 [CP2K 官方依赖镜像](https://www.cp2k.org/static/downloads/eigen-5.0.1.tar.gz)；上游来源仍是 [Eigen 5.0.1 GitLab 归档](https://gitlab.com/libeigen/eigen/-/archive/5.0.1/eigen-5.0.1.tar.gz)。切换前已下载两份归档并确认逐字节一致，锁定的大小、SHA-256、版本和文件名均不变，也满足固定 Sherpa 源码内 `cmake/eigen.cmake` 的摘要要求。更换 URL 不改变内容寻址下载缓存身份；完整 lock 参与的 prepared fingerprint 会变化，现有入口按新指纹重建。

v0.5.12 Ubuntu setup 曾收到原地址的 HTTP 406；本机后续请求能成功，尚无证据确定 GitLab 当时拒绝请求的具体策略。此修复只更换经过校验的资源位置，不将 406 归入临时故障、不扩展 curl 回退条件，也不接受重新打包后摘要不同的同版本归档。镜像可用性仍需真实网络与对应平台构建验证；默认测试保持离线。

## 修改时的验证与文档维护

- **先确定影响面**：列出资源 owner、版本来源、host/target、缓存与 staging，以及调用该 helper 的 setup/dev/release 入口；修改公共 helper 时检查所有调用方。
- **选择对应验证**：`package.json` 的 `test:build-scripts` 是脚本测试入口；按影响面选择其中的下载、缓存、资源准备和构建接线用例。Linux 入口另有 `test:linux-package`。不能只验证一个入口而遗漏同一 helper 的其他平台。
- **验证真实边界**：涉及签名改变字节、跨目标原生产物或平台文件替换时，补最小相关真实验证；测试替身通过不等于 Windows/macOS/Linux 真机通过。无法执行的检查明确报告，不能记为 PASS。
- **保持规范与实现一起变化**：通用原则与 helper 分工在本文维护，资源专属契约在所属技术文档维护，操作步骤在平台指南维护。改变默认参数时核对本文的现状描述；不把同一规则复制到多个文档或核心指令中。

### AgentNet 部署身份

`src-tauri/build.rs` 的 Space 构建配置同时读取公开的 `MYAGENTS_AGENT_NETWORK_SERVICE_ID` / `MYAGENTS_AGENT_NETWORK_DEV_SERVICE_ID`。官方值内置，开发者无需新增密钥。Dev service ID 与 Space dev origin 只在 debug 构建生效；release 清空 dev 配置。开发构建需设置 `MYAGENTS_SPACE_DEV_BASE_URL=https://space-dev.myagents.io`，客户端原开发者功能切换 Space 环境时，网络连接沿同一账号 owner 重建。CA / JWS 私钥仅配置在 Space Worker，禁止放进客户端构建环境。

### AgentNet 固定协议产物

协议源码归 MyAgents-Agenthub；客户端 `vendor/agent-network-protocol/manifest.json` 与固定 `.tgz` 是构建输入。npm 依赖/锁文件和 Rust build.rs 均校验此输入；安装后、typecheck、Web 和 Node bundle 构建复用 `verify-agent-network-protocol.mjs`，Rust 构建独立校验并只展开包内 Schema/fixtures 到 OUT_DIR。没有联网下载、sibling checkout、可编辑 Schema 副本或额外持久缓存。产物升级沿 [Agent 网络](agent_network.md#公共协议与仓库分发) 的单一源码更新流程，损坏则修复产物/引用；只删除自身旧 OUT_DIR 投影，避免已移除的 Schema 靠上一次构建继续通过。

## macOS 构建提示

目标 Node 的版本显示来自已经通过缓存准入和 staging 校验的 metadata，不能通过在 host 上运行跨架构二进制判断版本。`codesign: replacing existing signature` 表示构建副本正在重新签名，不是构建失败。

Tauri CLI 会提示 `com.myagents.app` 以 `.app` 结尾。该值是已发布应用的安装身份，并参与数据路径、通知与系统权限识别；保留该提示，不为消除提示改动 identifier 或过滤构建日志。原生依赖的 macOS API 维护记录见 `vendor/tao/MYAGENTS_PATCH.md` 和 `vendor/tauri-runtime-wry/MYAGENTS_PATCH.md`。
