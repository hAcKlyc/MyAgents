# 本地文档转换与端侧 OCR 架构

本文是 `myagents anydoc` 当前实现的模块规范，定义职责分工、状态机、私有协议、共享原生推理底座、资源限制、安全不变量与排查方法。如具体数值或字段与代码不一致，以 `src-tauri/src/document_processing.rs`、`src-tauri/document-worker/`、CLI 帮助输出及测试为准，并同步更新本文。

## 定位与边界

AnyDoc 提供统一的“本地文件转 Markdown”能力，OCR 仅作为扫描 PDF 与图片的回退路径。支持 Office / OpenDocument / RTF / EPUB / CSV、PDF 及 PNG / JPEG / WebP；不支持 URL、stdin、目录、多文件批量、云端 OCR / VLM、知识库索引、GUI 或 PDF Viewer 文本层。

公开 CLI 入口：

```text
myagents anydoc convert --file <input> [--output <directory>] [--password <password>] [--wait] [--json]
myagents anydoc status <job-id> [--json]
myagents anydoc wait <job-id> [--json]
myagents anydoc cancel <job-id> [--json]
myagents anydoc list [--limit <1..100>] [--json]
```

不提供 `inspect`、`readme`、同步转换接口、结果内联返回或分页协议。后端转换均为异步任务，`wait` 仅在 CLI 进程内短间隔轮询 `status`。

## 职责分工与调用链

```text
myagents CLI bundle
  -> 当前 Sidecar /api/admin/anydoc/*
  -> Rust loopback Management API /api/document/*
  -> 应用级 DocumentProcessingManager
  -> 单任务隔离进程 myagents-document-worker (ChildTree)
  -> AnyDoc / pdf-inspector / PDFium / PP-OCRv6 Small
```

- **CLI**：负责参数解析、词法绝对路径规范化、人类/JSON 输出、`wait` 轮询与退出码，不持有工作区或任务状态。
- **Sidecar Admin API**：仅在需要默认输出目录时注入当前 Sidecar 对应的工作区路径，薄转发请求并保留结构化错误，不解析文档。
- **`DocumentProcessingManager`**：全局唯一管理方，负责队列、任务元数据存储、活跃 Worker 进程代次、资源校验、源文件句柄、取消/超时、应用退出清理与原子发布。
- **Worker**：只管理当前任务的解析/OCR 运行态与临时目录写入，不监听端口、不持久化、不重试、不联网。
- **系统 Skill `myagents-anydoc`**：提供使用时机与工作流指引，不执行转换或保存状态；`myagents-cli` 仅保留简要索引。

AnyDoc 任务不绑定特定 Session，因此关闭 Tab、切换 Runtime 或退出 CLI 均不会取消任务；应用退出时统一终止全部排队及运行中任务。

## 任务标识、状态与持久化

任务 ID 格式为本地日期加 12 位小写十六进制随机串：

```text
YYYYMMDD_<12 lowercase hex>
```

公开输出目录结构固定为：

```text
<output-root>/<job-id>/
  document.md
  assets/               # 仅当 Markdown 实际引用媒体资产时创建
```

Manager 在输出根目录创建 `.myagents-anydoc-<job-id>.staging`，并由其完成校验与原子发布。失败、取消或超时的任务不发布任何部分结果；转换元数据、源文件副本、解密内容、页面渲染图和 OCR 切片均留在内部目录（详见[路径与产物安全](#路径与-artifact-安全)）。

状态机：

```text
queued -> running -> succeeded | succeeded_with_warnings | failed
   |          |
   |          -> cancelling -> cancelled
   -> cancelled

queued/running/cancelling --应用重启/退出--> interrupted
```

- `succeeded_with_warnings` 属于携带可用产物的成功状态。
- `status` / `list` 查询成功时退出码为 `0`（即使所查任务已失败）；`wait` 遇到 `failed` / `cancelled` / `interrupted` 退出 `1`；按 Ctrl-C 中断 `wait` 退出 `130`，后台任务继续运行。

任务持久化元数据位于 `<app-data>/document-processing/jobs/<job-id>/job.json`，记录源/输出路径、格式、大小与哈希、时间戳、告警/错误、指标及管线来源，绝不写入密码、正文、资产、解密数据或 OCR 切片。同目录 `publish-intent.json` 保存用于崩溃恢复的发布意图。应用启动时将未进入终态的任务标记为 `interrupted`，需用户显式重新提交。过期清理仅删除内部元数据，保留用户输出目录中的已发布产物；产物后续被用户移动或删除仅影响查询时的 `artifactAvailable`。

## 队列、Worker 生命周期与本地算力调度

### 队列与执行纪律

- **容量与并发**：全应用 FIFO 队列上限 16（含正在运行），当前固定单并发。
- **入队句柄与防篡改**：入队时即打开源文件的 no-follow 普通文件句柄，防止后续路径被替换。任务进入 `running` 后，先将句柄分块复制到私有 `input/source.bin` 并计算 SHA-256；每块检查取消与超时，复制前后的文件大小及 `mtime / ctime`（Windows 为 `last-write time`）必须与入队时一致，即使同 inode 被等长改写也校验失败即拒绝，返回 `DOCUMENT_SOURCE_CHANGED`。
- **子进程隔离**：Worker 通过 `process_cmd::new()` + `spawn_tree()` 启动，清空环境变量，stdin / stdout 仅用于私有帧协议，stderr 不进入用户错误信息。
- **超时、取消与退出收尾**：
  - 任务总时限从入队复制阶段起算 30 分钟。
  - 取消操作先持久化 `cancelling`，再向精确 `(jobId, generation)` 发送取消帧，给予 15 秒优雅退出窗口，超时后强制结束整个进程树并最多再等 10 秒确认退出。取消、超时与成功发布在同一把 Manager 锁内互斥处理；发布 IO 完成、写入成功终态前再次核对单调时钟时限，防止超时任务因 watchdog 等锁而误判成功。
  - 应用退出时先停止接收新任务，将全部非终态任务持久化为 `interrupted` 并释放排队句柄，再向活跃 Worker 发送取消并给 10 秒优雅退出窗口（强杀后最多再等 10 秒）。Worker 发出合法终态帧后允许最多 30 秒自然退出，超时同样由 `ChildTree` 强杀。
  - Worker 崩溃不自动重试，任务标记为 `DOCUMENT_WORKER_CRASHED`，由用户显式重试创建新任务 ID。

### 共享本地算力调度（`LocalComputeCoordinator`）

文档 OCR 与语音识别共用应用级 `LocalComputeCoordinator` 管理重型本地推理名额（固定优先级：`RecordLive > RecordBackfill > RecordDiarization > AgentAttachment / DocumentOcr / SpeechModelValidation > BackgroundResourceValidation`，同优先级 FIFO）：

- 结构化文档解析、原生 PDF 文本提取与页面渲染不占用推理名额。Worker 仅在确认图片或具体 PDF 页需要 PP-OCR 时，才向 Manager 发送当前代次的 `ocr_lease_requested`；Manager 取得 `DocumentOcr` lease 后回复 `grant_ocr_lease`，此前 Worker 禁止加载 OCR 会话或执行推理。
- 仅实时录音转写（`RecordLive`）到达时会向已运行任务发出只读让出信号（yield）；其他优先级仅影响下次排队的先后顺序，不抢占正在运行的任务。
- OCR 收到让出信号后，Manager 立即取消当前精确代次的 OCR Worker（15 秒优雅退出后强杀，最多再等 10 秒确认）。该文档任务保留原 Job ID，清空临时目录中的未发布内容，重新准备私有输入后退回 FIFO 排队，不写失败终态也不发布残缺产物。若用户取消或应用退出与让出信号并发发生，仍由 Manager 当前状态决定，用户取消优先。

## 私有帧协议

Manager 与 Worker 之间使用“4 字节大端长度前缀 + UTF-8 JSON”帧协议，单帧上限 1 MiB：

- 第一帧必须为 Manager 发出的 `start`；后续 Manager 仅可发送精确代次的 `cancel`，或在收到唯一一次 `ocr_lease_requested` 后回复 `grant_ocr_lease`。
- Worker 必须依次发送 1 帧 `ready`、0 至多帧 `progress`、按需最多 1 帧 `ocr_lease_requested`，以及恰好 1 帧 `completed` 或 `failed`，随后干净关闭流（clean EOF，要求未读到任何半截长度前缀字节）。`pagesOcr > 0` 必须与租约请求严格对应，无 OCR 路径禁止申请租约。
- 每帧均带 `protocolVersion`，所有响应均带 `jobId` 与 `workerGeneration`。Manager 仅接收精确匹配且阶段合法的帧；`current / total / unit` 必须同时提供有效真实单位或同时省略，禁止传伪造百分比。
- 任何旧代次帧、非法 JSON、空帧/超限帧、截断帧、未 `ready` 先发 `progress`、重复 `ready` / 终态、终态后追加消息或字段结构错误均返回 `DOCUMENT_WORKER_PROTOCOL_ERROR`；未发出合法终态即退出返回 `DOCUMENT_WORKER_CRASHED`。

**密码安全**：密码不进入 Worker 命令行参数、环境变量、任务存储、日志或恢复命令，仅存在于 CLI 参数（用户已知晓 shell 历史风险）、Sidecar / Rust 请求内存及 `start` 帧中。Rust 秘密封装在 `Drop` 时清零，帧收发缓冲区读写完毕立即清零；Manager 仅在当前活跃任务的 `PendingJob` 内存中保留一份密码至终态（供 OCR 被实时语音抢占重启时免重复询问），任务结束、取消或失败时立即清零。恢复命令只输出 `<password>` 占位符。

## 转换管线

### 结构化文档快速路径

AnyDoc 采用资源锁固定的 vendored 上游源码，MyAgents 窄补丁仅增加带类型的可恢复诊断与可选资产序列化。解析生成 `Document` 后，由调用方为安全资产分配相对路径，渲染器再写出 `![alt](assets/...)`。Worker 通过 MIME 与魔数嗅探校验，仅发布 PNG / JPEG / WebP 静态位图；SVG、HTML、OLE、可执行文件、外部载荷与未引用资产均不写出并生成告警，原文位置插入 `**[Embedded asset omitted]**` 并在文首汇总。

可恢复分支直接生成结构化 `{ code, message, location }` 诊断（日志仅供排查，不作为产品告警来源），可定位项同时在原位置插入占位告警（如不可读 PPTX 幻灯片）。CSV 等纯结构化格式不加载 OCR 原生运行时。

加密 OOXML / 旧版 Office 由资源锁固定的 `office-crypto` 在 Worker 内存中解密；窄补丁仅将旧版 DOC 密码校验失败提升为独立的 `InvalidPassword`，其余结构损坏仍映射为 `DOCUMENT_MALFORMED`。缺密码、错密码与不支持加密方案分别返回稳定错误码，损坏文件不得误报为密码错误。

### PDF 逐页路由

- 始终先由 `pdf-inspector` 区分文件损坏与加密，传入密码不会将损坏 PDF 误判为密码错误。
- 未加密 PDF 由 `pdf-inspector` 输出逐页原生 Markdown 与 `needs_ocr` 标记（即使多传了密码也走原生逐页路由），按 0-based 源页码校验覆盖完整性，仅将需要 OCR 的页交由 PDFium 渲染并识别，最终按原页顺序保留 `## Page N` 边界。
- 确认加密的 PDF 使用临时密码由 PDFium 打开，当前对全部页面执行渲染 + OCR。PDFium 仅从 manifest 指定的绝对路径加载，禁止回退到系统库或 `PATH`。

### 图片与端侧 OCR

图片按内容魔数解码 PNG / JPEG / WebP（扩展名不符记告警），OCR 前按 JPEG EXIF 方向归一化，超过像素上限即拒绝。OCR 使用资源锁固定的 PP-OCRv6 Small 检测/识别模型与字典，经随 App 发布的 CPU-only ONNX Runtime 推理。任何模型张量形状或类别不匹配均校验失败即拒绝；质量验收需以同版本官方 PaddleOCR 管线作为基准运行 golden corpus。

## 固定资源限制

| 边界 | 当前上限 |
|------|---------:|
| 队列容量（含运行中） | 16 个任务 |
| 源文件大小 | 512 MiB |
| PDF 页数 | 500 页 |
| 解码图片像素数 | 100,000,000 |
| 输出 Markdown 大小 | 128 MiB |
| 输出 Markdown 字符数 | 5,000,000 |
| 协议单帧大小 | 1 MiB |
| 任务总超时 | 30 分钟 |
| 历史保留 / 列表查询 | 30 天 / 单次 1..100 |
| 检测模型缩放 | 短边目标 736 px，长边上限 4000 px，32 对齐 |
| 识别模型输入 | 高 48 px，归一化宽填充至 320–3200 px |
| OCR 文本框数量 | 3,000 |
| 输出卷磁盘预检 | 128 MiB + 256 MiB 预留 |
| 私有卷磁盘预检 | 源文件大小 + 256 MiB 预留 |

AnyDoc 自身的压缩包条目数、展开体积与资产硬上限同时生效。以上限值均不开放为设置项或环境变量；调整需附压力/性能证据并同步更新代码、帮助文档、测试与本文。

两项磁盘空间预检均经 Rust OS 边界 `filesystem_capacity::available_space(existing_path)` 直接查询目标所在文件系统，不枚举挂载点，不受其他未就绪卷影响；业务错误码映射（`DOCUMENT_INSUFFICIENT_DISK_SPACE` / `DOCUMENT_DISK_SPACE_UNAVAILABLE`）由 Manager 负责。

## 路径与 artifact 安全

- **路径校验归属**：CLI 仅做基于当前工作目录的词法绝对路径拼接；普通文件类型、符号链接、大小、权限与持久化唯一以 Rust 校验为准。
- **拒绝非直达路径**：源路径与输出路径必须是绝对直达路径，拒绝 `.`、`..`、符号链接及 Windows reparse point 祖先；源文件全程使用 no-follow 句柄。
- **输出目录约束**：`--output` 必须是目录；若末尾带有已知文档扩展名（如 `report.md`），直接返回 `DOCUMENT_OUTPUT_NOT_DIRECTORY` 并提示工具会自动创建 `<job-id>/document.md`。输出根目录创建后再次执行完整链接/reparse 校验并规范化，任务保存目录身份并在发布前复核以防目录掉包。
- **原子发布与崩溃恢复**：
  - 临时目录同时持有目录句柄、公开标记文件与 App 私有令牌。发布时使用不覆盖目标的原子重命名——Linux 用 `renameat2(RENAME_NOREPLACE)`、macOS 用 `renamex_np(RENAME_EXCL)`、Windows 用不带替换标志的 `MoveFileExW`——竞争者先创建的空目录、非空目录或文件均不会被覆盖。
  - 重命名后必须重新打开目标路径并与保留句柄核对身份；严格遵循持久化顺序：输出根目录 `fsync` → 终态 `job.json` 文件与父目录 `fsync` → 删除标记文件并 `fsync` 目标目录 → 最后持久化删除 `publish-intent.json`。任一步骤发现目标被替换即移出公开路径并报错。
  - 清理临时目录时先原子移入随机隐藏隔离目录，再次核对 inode / 令牌后才递归删除，杜绝“校验—删除”窗口的路径替换竞态。
  - 若终态落盘结果未知或在发布后触及超时，优先回滚公开重命名但保留 `publish-intent.json`；进程在提交窗口崩溃时，下次启动若确认终态已落盘则补完收尾，否则清理未提交的已认证公开目录并将任务记为 `interrupted`（已持久化成功的任务不会因产物后续被删而回退）。启动时同时重试终态残留私有目录的清理。
- **临时文件与资产引用**：临时文件一律 `create_new` 创建；Markdown 中仅接受 `assets/<normal-component>` 相对引用，目标必须存在且为普通非链接文件，且 `assets/` 不允许存在未引用文件。Worker 仅可见私有输入与当前临时目录，无任何网络或 URL 能力。

## 随包原生推理底座与构建

MyAgents 的文档 OCR 与本地语音识别共用同一套原生推理构建与运行时校验底座：

### 唯一构建入口与三层缓存

权威供应链锁为 `src-tauri/document-worker/resource-lock.json`，所有原生推理资源的唯一顶层准备脚本为 `scripts/prepare-native-inference.mjs`。`setup.sh`、`setup_windows.ps1`、开发/正式构建脚本与 `npm run tauri:dev` 均只能调用该入口，不得各自实现下载、解压、Worker 编译或签名逻辑。

顶层入口在同一把仓库级跨进程锁内只解析一次目标平台，并依次驱动内部子构建器 `prepare-document-processing.mjs` 与 `prepare-speech-inference.mjs`（共用 `document-processing-resource-cache.mjs`）：

1. **原始下载缓存（`src-tauri/resources/document-processing-cache/downloads/`）**：按锁定摘要内容寻址，每次命中仍校验普通文件、大小与 SHA-256（旧版 `src-tauri/target/document-processing-cache` 仅作一次性迁移源）。
2. **已验证构建缓存（`.../prepared/<target>/<build-fingerprint>/` 与 `.../prepared-speech/<target>/<build-fingerprint>/`）**：fingerprint 覆盖应用版本、目标平台、资源锁、准备脚本、对应 Worker/适配器源码与 Cargo lock、固定 Rust 工具链及签名身份。仅所有输入完全一致时复用缓存，支持 `--offline` 离线校验与 `--force` 强制重建。Worker 统一经 `cargo build --locked --release --target ...` 编译；macOS 有签名身份时先执行 `codesign`，Windows 提供 `WINDOWS_SIGNTOOL_PATH` 与 `WINDOWS_CERTIFICATE_SHA1` 时先完成 Authenticode 签名与验证，最后按签名后实际字节生成 manifest。
3. **Tauri 打包目录（`src-tauri/resources/document-processing/v1` 与 `src-tauri/resources/speech-inference/v1`）**：仅为当前构建的打包副本，不作为缓存依据。顶层锁内先由文档构建器产出精确目标的不可变共享 ONNX Runtime（ORT）descriptor，再直接交给语音构建器复用（语音不读文档打包副本、不复制 ORT，且其 Worker / sherpa / 法律声明相对增量硬上限为 80 MiB）。各自校验完整后原子切换打包目录；语音构建失败会中止顶层命令，但保留已验证的文档缓存。

持久缓存不纳入 Git，也不被 `npm run clean` 或 Cargo 清理，且不随安装包分发。

### 正式目标平台与前置检查

正式支持五个目标：`aarch64-apple-darwin`、`x86_64-apple-darwin`、`x86_64-pc-windows-msvc`、`x86_64-unknown-linux-gnu`、`aarch64-unknown-linux-gnu`。两个 macOS 目标按资源锁源码与 recipe 编译兼容 macOS 13 的 ONNX Runtime，其余目标使用锁定官方二进制，PDFium 使用各目标锁定归档，并随包附带许可证及 `THIRD_PARTY_NOTICES.md` 清单。

- **前置检查**：setup 与构建脚本在耗时操作前统一调用 `--check-prerequisites`，分别核对文档与语音的目标平台及 prepared fingerprint。macOS 文档缺少有效缓存时检查 Git、Python 3.10+、CMake 3.28+ 与 Apple Clang；语音缺少有效缓存时独立检查 CMake 与目标平台编译器（即使已有 ORT 缓存）。语音侧原生校验细则见 [录音与语音识别](recording_and_speech_recognition.md#随包原生资源校验)。
- **macOS ORT 源码缓存自愈**：仅存在 `.git` 不代表源码可用；准备脚本会校准 `origin`，将缺失/错误的 `HEAD` 视为缓存未命中并重新拉取锁定提交（仅限此派生源码缓存，不推广至用户仓库）。

### 启动校验与 10 秒安静窗口

应用启动同步阶段仅解析 manifest，核对目标平台、管线版本、路径、普通文件类型、大小与 Worker 可执行位，不读取 ORT、PDFium、OCR 模型或字典正文。应用就绪后先等待 **10 秒安静窗口**，再申请最低优先级的 `BackgroundResourceValidation` lease 分块校验完整哈希：

- 共享 ORT 仅由 `LocalInferenceRuntimeRegistry` 校验一次；
- `DocumentProcessingManager` 校验 Worker、PDFium、OCR 模型与字典；
- 语音用户模型包由 `SpeechModelPackManager` 沿同一安静窗口与可让出 lease 校验（见 [`recording_and_speech_recognition.md`](./recording_and_speech_recognition.md)）。

实时录音到达时后台校验按分块让出，稍后重新等待安静窗口再试。后台校验失败仅阻止后续对应任务入队，不阻断 UI 启动；Worker 启动后仍会再次完整校验实际加载的五个资源，校验失败即拒绝。运行时禁止联网下载、访问 Hugging Face 或读取用户级模型缓存。

## Skill 与 Help 防漂移

- `myagents-anydoc` 必须同时登记在 TypeScript 必需集合、Rust 系统内置包与工作区必需镜像中，并随 `SYSTEM_SKILLS_VERSION` 同步安装。
- frontmatter `description` 负责触发意图发现，正文描述异步工作流、安全约束与能力边界。
- `myagents-cli` 的 frontmatter `description` 不得提及 AnyDoc，正文仅保留能力名、`myagents anydoc --help` 与 `/myagents-anydoc` 三项索引。
- `system-prompt-cli-tools.ts` 不新增 AnyDoc 段落或提示；CLI 精确帮助输出是参数、退出码与恢复命令的唯一说明，不设 `readme` 子命令。

## 验证与排查

### 验证要点

- **本地确定性测试**：覆盖 CLI / Admin / help / Skill 一致性、Manager 路径/协议/状态、Worker 帧协议/manifest/AnyDoc 资产处理、OCR 前后处理、资源锁与构建暂存、Rust `fmt / clippy / test`、TypeScript `typecheck / lint` 及 CLI / Tauri 构建。
- **安装包验收**：覆盖全部目标平台的 manifest/哈希/许可证、断网启动、无系统库回退、PDFium 加载/密码/渲染、ONNX Runtime + PP-OCRv6 最小推理、混合 PDF 逐页路由、真实进程树取消、资源体积增量与冷/热启动性能及内存。OCR golden corpus 需覆盖中英混排、表格/小字、旋转/透视、低清扫描、长图、EXIF 方向、空白页与对抗样本。

### 日志排查与常见错误码

通用日志路径与定位顺序见 [统一日志](./unified_logging.md#故障排查)。检索 `~/.myagents/logs/unified-<本地日期>.log` 中的 `[document]` 生命周期事件（`accepted / started / stage_changed / cancel_requested / terminal / recovered_terminal`），记录仅含任务 ID、状态、阶段、格式、产物可用性、告警/页/OCR/资产计数、耗时与稳定错误码，不含路径、文件名、正文或密码：

| 错误码 | 含义与处理方式 |
|--------|----------------|
| `DOCUMENT_OUTPUT_NOT_DIRECTORY` | `--output` 指向文件路径，改传父目录 |
| `DOCUMENT_PASSWORD_REQUIRED` / `INVALID` | 需重新提交新任务，恢复命令仅显示 `<password>` 占位符 |
| `DOCUMENT_RESOURCE_*` | 随包资源缺失、损坏或目标不符，重装当前版本 |
| `DOCUMENT_OCR_RUNTIME_UNAVAILABLE` / `DOCUMENT_PDFIUM_LOAD_FAILED` | 内置原生运行时加载失败，重装并核对平台安装包 |
| `DOCUMENT_OUTPUT_COLLISION` | 发布前目标路径被占用，未覆盖原目标，重提获取新 ID |
| `DOCUMENT_WORKER_CRASHED` | 隔离 Worker 异常退出，未发布部分产物，显式重试生成新 ID |
| `DOCUMENT_INTERRUPTED` | 应用退出或重启中断任务，旧任务不恢复，需重新提交 |
| `DOCUMENT_INSUFFICIENT_DISK_SPACE` | 清理私有卷或输出卷空间，或更换输出目录 |

面向用户的诊断仅允许输出稳定错误码、阶段、计数、耗时与恢复指引，严禁暴露堆栈、内部临时路径、模型缓存路径、正文或密码。
