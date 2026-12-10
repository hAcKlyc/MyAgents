# 录音与本地语音识别

本文记录 Record 录音与本地离线语音识别（转写、说话人区分）的模块职责、资源生命周期、声学处理约定与排障方法。产品交互、页面布局、播放、转写展示、现场笔记与 AI 讨论规范以 [`../design/records_and_recording.md`](../design/records_and_recording.md) 为准，本文不重复产品界面规格。

## 职责分工与进程边界

- **`RecordStore`**：`~/.myagents/records/` 目录下文字/音频 Record、媒体产物、时间线、转写修订、说话人结果、人工覆写与导出源数据的唯一持久化管理方（旧 `thoughts/` 仅作为幂等迁移输入，迁移后不再双写）。
- **`RecordingManager`**：持有全应用唯一录音采集槽、设备流、Ogg Opus 归档、暂停/停止/恢复与防休眠唤醒锁；前端与托盘仅消费其状态快照。录音控制命令的版本检查以 Manager 最近一次控制变更为下界、`RecordStore` 当前持久化版本为上界，确保录音期间写笔记或打 Mark 推进全局版本时不会令同一录音实例的暂停/停止命令失效。
- **`SpeechRecognitionManager`**：管理持久化语音任务、优先级队列、Worker 进程代次、重试/取消/退出清理，以及向 `RecordStore` 写入转写与说话人结果的权限。
- **`SpeechModelPackManager`**：`SpeechRecognitionManager` 下的模型权重子模块，负责用户模型包的首次显式安装、已安装资源的自动维护、校验、活跃版本切换与卸载，不持有任务终态或 Record 内容。
- **共享原生推理底座**：`LocalInferenceRuntimeRegistry` 负责校验随包共享的 CPU-only ONNX Runtime（ORT），`LocalComputeCoordinator` 统一调度 OCR 与语音的本地算力名额。顶层构建入口（`scripts/prepare-native-inference.mjs` 仓库级锁与不可变共享 ORT descriptor）、算力优先级与抢占规则、以及启动后 10 秒安静窗口后台校验，均归口在 [本地文档转换与端侧 OCR 架构](./document_processing.md#随包原生推理底座与构建) 说明。
- **`myagents-media-worker`**：单任务、单进程代次的受管子进程，不监听端口、不联网下载、不读配置文件，也不直接写 Record 或公开产物。

前端到 Tauri 的常规命令走控制面；Manager 与 Worker 之间使用私有 stdin / stdout 帧协议（实时 PCM 走有界二进制帧，控制与结果走有界 JSON 帧）。Worker 路径、模型路径与转写正文绝不进入统一日志。

### 随包原生资源校验

语音随包原生组件由 `scripts/prepare-native-inference.mjs` 复用文档侧产出的不可变 ORT descriptor 构建（不复制 ORT）。Sherpa 上游压缩包仅解压 CMake 构建所需的根文件、`cmake/` 与 `sherpa-onnx/`，避免 Windows 构建触发示例或移动端目录的符号链接问题。

构建缓存作为不可变产物，要求原生文件与许可证清单与 manifest 完全一致；而已安装客户端允许覆盖升级（例如 Windows 安装器可能残留旧版已移除依赖如 HDBSCAN / KDTREE 的许可证文件）。因此 Worker 运行时按当前 manifest 校验每个声明文件的路径、普通文件类型、大小、SHA-256 及必需许可证集合，忽略未被当前清单引用的旧许可证文件；对原生二进制、共享 ORT 身份、ABI、构建标识及 DLL 加载仍保持严格校验。

## 核心控制面与数据机制

以下仅记录影响一致性与并发安全的实现机制（UI 布局、入口与展示细节见 [`../design/records_and_recording.md`](../design/records_and_recording.md)）：

- **唯一采集槽与待提交笔记保护**：音频 Record 详情页为单实例顶部 Tab，不持有 Session / Sidecar，持久化 Tab 快照仅保存 `id / view / recordId / title`（恢复前先经 `RecordStore.get` 校验，不存在则退回列表）。关闭详情 Tab、退出应用或安装更新重启前必须先落盘待提交笔记，失败则阻止关闭，不将输入框状态视为持久化数据源。
- **设备异常中断与自动重连**：采集发生致命事件时，经 `RecordingManager` 同一操作互斥闸门先停止归档与实时分析接收、停止旧采集并冻结媒体时钟，再持久化提交 `DeviceGap`（提交失败则不重开设备）。随后按固定 5 次、间隔 500 ms 尝试以原始冻结的 `CapturePlan` 重开同一设备；若实时通道重建失败则仅关闭后续实时转写，保留 Ogg 归档并在停止后走完整回补（严禁跨缺口拼接 VAD 状态）。重连成功则沿同一 Record 与录音代次继续；重试耗尽则安全进入 `interrupted` 终态。恢复过程不重新探测默认设备、不热切换其他设备或采样格式。前端计时、笔记与 Mark 锚点一律消费 Manager 的 `mediaDurationMs`，不得用系统墙钟绕过暂停或中断冻结。极端收尾故障时必须释放该代次内存采集槽，保留磁盘 `stopping / finalizing` 供下次启动恢复。
- **防休眠锁**：录音启动后由 `RecordingManager` 独立持有系统 wake lock；获取失败不阻断录音，但状态保留 `RECORDING_WAKE_LOCK_UNAVAILABLE` 提示。该锁仅阻止空闲休眠，不保证合盖、手动睡眠或断电期间继续采集。
- **历史音频不自动扫描**：无转写文稿的历史音频仅在用户点击后调用 `cmd_speech_record_transcribe`；安装模型包、打开详情页或启动应用均不会自动扫描历史 Record。
- **正文与说话人成对读取**：`RecordStore::read_speech_projection` 在同一锁内读取转写与说话人结果，通过 `cmd_record_transcript` 返回成对的 `RecordSpeechProjection`。人工纠错仅支持说话人改名、合并与指定段落改派（不提供任意字词改写），原始转写修订保留，覆写记录单独持久化并在展示、导出、搜索与 `content.md` 中统一合成：人工改派优先；按合并后的稳定人物 ID 统计同源区间活动，≥ 2 名已知人物记为 `multiple`，不足两人且有实质未知活动记为 `unknown`，其余单一已知人物记为 `single`，保留原 ASR 段落与真实同时发言。
- **多轨身份与派生 `content.md`**：麦克风/系统音轨与人物身份相互独立（每轨可有多人，同一人可跨轨，麦克风不默认代表“我”），匿名 `Speaker A/B/C` 按首次有效活动顺序分配（旧 Schema 保留原字母），声纹向量仅在单次 Worker 进程代次内短暂驻留并主动清零，不落盘也不跨 Record 复用。录音保存后 `RecordStore` 在 Record 根目录原子生成可重建的派生文稿 `content.md`（包含元数据、说话人、转写、笔记与 Mark；录音中不生成，缺失或损坏时由 AI 讨论入口按当前版本重建）；AI 讨论以该文稿为主，同时提供经产物清单校验的原音轨绝对路径供按需核听。
- **托盘、搜索与埋点**：托盘仅消费 `RecordingManager` 状态；全文搜索由 `RecordStore` 变更广播驱动 Tantivy 索引并按 `record_id` 去重（详见 [全文搜索架构](./search_architecture.md)）；埋点仅通过既有 `track()` 上报结构化里程碑、时长分桶与不可逆哈希（详见 [埋点事件规范](./analytics_design.md)）。

## 第三方依赖复用边界

编解码与 DSP 算法优先复用成熟依赖（版本以 `Cargo.lock` 与原生 manifest 为准），业务代码只负责状态归属、权限、固定内部 profile 与安全上限：

- **重采样**：统一经 `rubato` 适配器完成 interleaved/planar 转换、尾部对齐与缓冲区硬上限，采集回调内不执行 DSP；
- **附件解码**：容器与编码探测统一使用 `symphonia` 产品白名单特性，不引入 FFmpeg 或第二套解码器；
- **Ogg Opus**：归档与内置 `libopus` 共用固定 profile；Worker 读取器保留分配前包大小上限、连续页序号与严格校验。Opus 浮点解码与附件 sinc 重采样输出边界将有限 PCM 限幅至 `[-1, 1]`，`NaN / Inf` 直接按解码错误处理；
- **VAD 与强制切段**：sherpa 的 `max_speech_duration` 仅为软提示，原生 VAD 适配器按模型窗口喂入并基于连续语音预算强制 flush（预留 onset lookback），静音、自然端点、暂停与重置均清零预算。针对锁定版 sherpa-onnx 在强制 `Flush` 排空 lookback 后短静音可能令 `end - start_` 为负并导致 `CircularBuffer::Get/Pop` 越界的缺陷，构建脚本对精确校验 SHA 后的上游源码打窄补丁，补丁不匹配则构建失败；
- **说话人区分与日志**：diarization 推理归属 sherpa-onnx，受控源码补丁仅暴露原始 chunk/slot 活动、独占干净语音与可选向量，局部与全局融合复用原生 complete-link，不引入 HDBSCAN 噪声吸附或固定人数假设；转写修订与录音生命周期共用 `DurableRecordJournal`（普通文件校验、序号/校验和、单行上限、持久化追加与尾部截断修复）。

## 持久化语音任务（Durable Speech Job）

任务元数据与私有工作目录位于：

```text
<app-data>/speech-recognition/jobs/<jobId>/job.json
<app-data>/speech-recognition/private/<jobId>/...
```

### 处理阶段、优先级与进程收尾

- **整次处理身份**：Record 的一次完整处理以发起 backfill 的任务 ID 作为 `processingId`，ASR 与 diarization 分别以独立任务与 Worker 代次执行（历史人工身份匹配在 diarization Worker 内完成）。入队时锁定原音频/时间映射、人工锚点、模型 manifest 哈希、共享 ORT 身份与算法 fingerprint。ASR 成功后仅写入私有候选，待说话人与身份证据完备后再由 `RecordStore` 原子发布；应用重启时保留 `processingId` / 任务 ID、清理旧进程代次并按持久化候选恢复阶段，而 Agent 附件任务在重启后直接终止为 `interrupted`。活跃模型包升级仅影响新入队任务。
- **算力优先级与抢占**：共享 `LocalComputeCoordinator` 的全局优先级与让出规则见 [文档转换：共享本地算力调度](./document_processing.md#队列worker-生命周期与本地算力调度)。Speech 内部持久队列在申请租约前也按相同优先级选取任务，避免后到的 backfill 被排队中的附件任务挡住。batch / live 收到 `RecordLive` 让出信号后立即向当前精确代次发送 `Yield`（15 秒优雅退出后强杀），保留原任务 ID 以新代次重排。
- **采集与实时收尾解耦**：已发出 finish 或 cancel 的旧录音注册不再占用下一段录音的采集槽（录制中或暂停中的注册仍互斥）；旧代次在收尾完成前继续持有原算力租约，后继实时任务经 coordinator 排队，避免并发加载两份实时模型。暂停 flush 的精确已确认边界记录在当次 `LiveControl` 中：若停止时边界已确认则直接结束日志，无需为此新建 Worker 代次（仅收到 PCM ACK 或回放检查点不算 flush 确认）。
- **有界进程清理与结果校验**：Worker 发出合法 `Completed / Failed` 后最多给 30 秒自然退出，`Yielded` / 本地取消给 15 秒，应用退出给 10 秒，进入强杀后最多再等 10 秒确认进程树退出；清理完成前不释放发布权限。仅当 `(jobId, generation)`、协议结构、数量/时间轴上限均匹配且当前代次仍持有发布权时，才允许提交结果。
- **原轨保留与原子替换**：仅历史遗留的单一 `mixed` 文件按单路混合源推理；双轨录音保留 `microphone / system` 独立来源，普通双声道附件不猜测物理来源。最终转写与说话人结果先以唯一 UUID 文件名落盘并 `fsync`，再由 `record.json` 原子切换引用，成功后才清理上一份产物（兼容读取旧 `transcript/snapshot.json` 与 `diarization/result.json`；半提交导致的不匹配引用降级为可重试的失败态并同步失效 `content.md`）。重跑期间旧终稿继续可读，失败或取消保留旧稿；仅当从未产出过终稿且 ASR 已成功时，说话人计算失败允许先发布 `unknown` 正文并保留真实错误。失败任务保留最后确认的处理阶段，不强行改为 `publishing`，详情页经 `cmd_record_get` 实时读取最新 backfill 失败原因。

### 稳定人物与人工锚点

人工姓名、合并/改派记录与原始音频区间由 `RecordStore` 持久化，模型标签与自动继承属于单次运行结果。合并操作保留各组成身份的 `identityScopes`，重跑时分别校验即可恢复人工关系；段落改派在身份对比前从双方屏蔽，再按原区间独立覆盖，覆盖掉的旧 scope 后续不得复活。

Worker 复用同一原生 diarizer 从原轨提取有界锚点，在内存中以瞬态向量结合双向时间覆盖、竞争者间距与独立干净区间验证身份（Worker 不接收真实姓名、不落盘声纹向量）；证据不足时保留旧标注但不强行套用到新稿。

### Agent 附件语音转写（`myagents speech`）

`myagents speech transcribe / status / wait / cancel / list` 是面向 Agent 的 Session 级工具面。CLI 不接受 `--session`、`--workspace` 或 Sidecar 作用域参数；Node 从当前 `SessionEngine` 获取 Sidecar 身份，Rust Management API 通过请求头中的进程代次反查活跃进程的 `product_session_id` 与 `workspace_path`，并在入队时锁定。

输入文件必须位于该工作区内且为已存在的普通文件，拒绝 URL、符号链接、路径逃逸及不支持的格式。默认输出根目录为 `<workspace>/myagents_files/speech-transcriptions`，沿用私有临时目录 + 认证标记 + 不覆盖原子重命名发布。`status / cancel / list` 严格按调用方 Session 隔离，跨 Session 查询返回 `SPEECH_JOB_NOT_FOUND`。任务历史保留 30 天，应用重启后非终态 Agent 任务统一标记为 `interrupted`。

## 录制中转写与停止收尾

### 实时采集与暂停机制

仅当录音入队时模型资源已就绪，才会启用实时转写；缺资源时仅做权威 Ogg Opus 归档。

- **扇出与无容器 Spool**：每条物理音轨回调经固定扇出先写归档环形缓冲，再写可选分析环形缓冲；共享流式 `rubato` 适配器跨读取保留未完整帧，仅在整流结束时拒绝真正残缺的帧。每路分析数据写入固定路径的 16 kHz（至多双声道）原始 PCM16 spool，`SpeechRecognitionManager` 仅读取已 `flush + sync_data` 的样本，以有界二进制帧发往 Worker（读取通道设 120 秒超时，超时仅重启实时 Worker，不影响 Ogg 归档）。
- **单路静音不破坏时间线**：录音中开关单路音轨不热换设备或 `CapturePlan`，而是让对应写入端在原回调时序中补写等长静音并将电平归零，保持双轨、转写与笔记的媒体时间线严格对齐。回放无持久化 `mixed` 文件的双轨录音时，前端直接同步播放两条 Range 流实现混听，不生成额外混音文件。
- **暂停与 10 分钟空闲卸载**：暂停时先关闭媒体 epoch、等待回调扇出与写入屏障完成，再暂停设备；恢复时按完整源帧裁剪旧采集时间，仅保留新 epoch 样本。analysis 排空并 `fsync` 后，Manager 按每轨精确样本边界发送 `Flush`，促使 Worker 强制切出稳定整句并重置 VAD（不写虚假静音、不将暂停墙钟计入媒体时长）。连续暂停不足 10 分钟保留实时 Worker 与租约；满 10 分钟后通过 `Yielded` 检查点卸载释放模型，恢复时从同一 spool 与转写日志的精确偏移无缝重建代次（不消耗崩溃重试预算）。
- **修订与时钟平滑**：实时修订写入 `transcript/revisions.jsonl`（复用 `DurableRecordJournal`），`RecordStore` 按 `track + start + end` 生成稳定段落 ID。Worker 崩溃重启时按安全推理前沿映射回原轨并回读有界 DSP 历史重建 AEC / VAD。当采集时间线随采样增长细化时钟斜率时，仅对尚未处理区间做平滑重采样校正并标为 `estimated`，不因斜率微调重置 VAD。

### 停止与自动回补流程

1. **停止与安全封尾**：先停止采集并落盘归档与分析流，再提交永久 Ogg 产物；封尾时编码足以覆盖源媒体与 Opus pre-skip 的最小尾包，异常恢复将最后检查点截断对齐至真实可解码 EOS granule，不把未排空的 lookahead 计入时长。
2. **自动回补条件**：仅当本次录音启动时已启用实时转写，停止后才会以最终分析边界结束实时 Worker，并自动对永久 Ogg 发起 `recording-final` 回补；分析失败不判坏可用音频。
3. **统一后处理管线**：最终回补与实时转写共用来源、时间线与 AEC 预处理；各原轨独立创建含 Silero 模型的有状态 VAD 实例并共享同一份 ASR 模型，按媒体时间汇集原段落，保留短应答、真实重叠与重复发言，不按文本相似去重。
4. **状态交接与异常恢复**：`stop` 返回的终态快照只是操作回执，不再持有采集槽；前端收到后释放本地占位，等待 `RecordStore` 的 `upsert` 替换实时视图。异常退出重启仅清理两个固定 spool 文件，且仅对 manifest 标明曾启用实时转写的 `interrupted` Record 触发恢复回补，普通历史录音仍需手动触发转写。

## 原轨时间线与声学处理

- **时钟校准**：CPAL 时钟按设备流校准一次，后续沿用该流的 capture timestamp 差值推进（回调到达时间仅用于首次对齐，避免调度抖动伪造时钟缺口）。原始 Ogg 是回放与重算唯一数据源，`RecordingManager` 将 CPAL / SCK 时间戳映射至单调媒体时钟并持久化有界 spans（区分 `clock`、`estimated`、`gap`、`discontinuity`）。`record_timeline` 为坐标规范，前端 `recordPlayback` 使用同份 parity fixture 对齐合听与 seek。
- **回声消除（Sonora AEC3）**：仅对麦克风轨执行 AEC，系统音轨作为参考并保留（参考缺失或时钟不可靠时保守旁路）。内部以 `FrameBlocker / BlockFramer` 将 10 ms 帧切为 64 sample 块送入 `BlockProcessor`，保留 HPF、不开启 AGC / NS；未收敛线性回声路径前默认路径增益为 0（避免压低耳机近端语音），128 sample 帧延迟由上层补偿，不偏移本地语音时间。仅当原始麦克风、参考与清理后波形/时间证据充分时才标为 `echo-only`（ASR 跳过前先重置 VAD，diarization 提取声纹前排除），短近端、双讲与不确定区间一律保留。
- **说话人聚类约束**：原始活动、身份建模与弱证据归属严格分离——当前需至少 2 秒模型预测独占语音才进入局部 complete-link 建模与中心/witness（较短有效向量仅尝试归属已有建模组：全部成员距离低于阈值、距最近竞争者 ≥ 0.10 且无活动冲突，不更新中心也不串联弱观察，并发弱槽位竞争同一身份则均留 `unknown`）。可靠同源重叠与跨源独占活动建立不可合并约束（complete-link 不可经第三人物绕过）；并发 `unknown` 不按 `(source, None)` 合并。局部融合窗口 300 秒、相邻重叠 11 秒（底层 10 秒 chunk 推理），单窗上限 192 raw observations / 32 local prototypes，全局上限 2,048 prototypes，超限时报错并保留旧结果。

## 用户模型包与安装生命周期

### 跨平台模型包与第一方签名

模型权重不按操作系统或 CPU 架构拆分：全部五个构建目标共用同一份编译期锁 `src-tauri/media-worker/model-pack-source-lock.json`、第一方签名清单与 ONNX 权重（当前目标为 `local-standard-speech / local-standard-speech-v3`，含 FP32 版 pyannote segmentation 3.0，总下载硬上限 300 MiB）。平台差异完全由随包原生底座吸收。

远端固定发布路径（复用应用更新器 Minisign 信任根）：

```text
https://download.myagents.io/models/speech/sets/<pack-revision>/manifest.json
https://download.myagents.io/models/speech/sets/<pack-revision>/manifest.json.sig
https://download.myagents.io/models/speech/assets/sha256/<sha256>/<filename>
```

下载到的 manifest 原始字节须先过 detached Minisign 验签，再与编译锁做完整类型化比对；执行兼容性由 App 与 Worker 共享的 `model_pack_source.rs` 决定（当前允许 `v3` 与保留的已发布 `v2` 完整锁，不因远端有合法签名就放行任意清单）。发布入口为根目录 `publish_speech_model_set.sh`（经 `scripts/prepare-speech-model-mirror.mjs` 结合 release-only `model-pack-mirror-origin-lock.json` 校验上游并回读验证，再由 `scripts/package-speech-model-set.mjs` 签名发布），任何内容漂移或签名不匹配均拒绝发布。

本地存储结构（不使用符号链接）：

```text
<app-data>/speech-recognition/models/
  active.json                  # 原子指针：schema、revision、目录名、manifest 哈希、原始签名与激活时间
  packs/pack-<32位UUID>/
    manifest.json
    activation.json            # 不可变签名激活凭据，供旧任务按冻结 revision 解析
    models/...
    legal/...
  private/.download-<uuid>/
  private/.staging-<uuid>/
```

### 安装、自动维护与卸载

1. **显式首次安装与启动自动更新**：首次由用户手动触发安装；已存在经认证的 `active.json` 时，每次启动在延迟校验后自动尝试一次向当前随包目标版本更新（失败下次启动再试，无远端 latest 通道），卸载后不再自动下载。手动安装、卸载与自动维护在同一操作锁内串行。
2. **安全下载与纯 Rust 解包**：先核对随包 Worker、原生 manifest 与共享 ORT；再仅允许从 `https://download.myagents.io` 顺序下载至 `0700` 私有目录内的 `0600 create_new` 文件，逐块核对大小、SHA-256 与总上限；由纯 Rust bzip2 + tar 解包器按白名单提取，拒绝路径穿越、重名、符号链接或特殊条目，不调用系统 tar / Python。
3. **完整性校验与真实最小加载**：安装边界重开所有模型与法律文件校验普通文件、无执行位、大小与 SHA-256，随后申请 `SpeechModelValidation` lease 驱动真实 Worker 依次加载并释放 ASR、VAD 与 diarizer（遇实时录音可优雅让出后重试）。后续启动同步仅校验指针与文件元数据，在 10 秒安静窗口后以 `BackgroundResourceValidation` 分块全量校验（详见 [文档转换：启动校验与 10 秒安静窗口](./document_processing.md#启动校验与-10-秒安静窗口)）；每次任务执行时 Worker 仍独立重验全部文件。
4. **原子激活与版本隔离**：临时目录以不覆盖重命名发布到 `pack-<uuid>`，先为新旧包写入 `activation.json`，再原子替换 `active.json`（若重命名已可见但父目录 `fsync` 失败，保留新激活状态并报 `SPEECH_RESOURCE_ACTIVATION_DURABILITY_UNCONFIRMED`，绝不删新包）。目标版本与可用版本解耦：更新失败不破坏健康的兼容旧版；旧任务继续按冻结 `SpeechPipelineSnapshot` 解析已保留的旧包目录。
5. **安全卸载与清理**：存在任意非终态语音任务或活跃 Worker 时，卸载返回 `SPEECH_RESOURCE_BUSY`。卸载先移除 `active.json`，再只删除严格匹配 `pack-<uuid>` 的目录；启动清理仅删除 `models/private/` 下直系 `.download-` / `.staging-` 目录。任何校验失败均拒绝执行，不回退系统模型、在线 ASR 或其他 ORT。应用退出时先终止资源操作与探针进程树，再回收任务发布权与业务 Worker。

状态与错误由 `cmd_speech_model_pack_status / install / remove` 暴露（状态集：`not_installed | checking | downloading | verifying | installing | removing | ready | update_available | error`，另含 `usable`、版本、字节数与 `lastErrorCode`）；`status` 只读本地不联网，可用旧版在后台更新期间不弹窗打扰用户。

## Record CLI 读取与删除

`myagents record get <id>` 与 `myagents record delete <id>` 经 Management API 共用 `RecordStore`，CLI 不直接读写 Record 目录。删除前先取消关联语音任务并等待收尾，再由 `RecordStore` 删除并广播变更事件、上报 `CliAgent` 埋点。任务取消仅更新音频 Record 的转写/说话人状态，不修改文字 Record。

## 质量基准验证

模型质量发布测试池以 `scripts/speech-quality-corpus-source-lock.json` 为语料锁定清单（覆盖 AISHELL-1、AISHELL-4、ASCEND、AMI 的版本、校验和、许可与选样窗口），物理路径拒绝落入仓库内或逃逸符号链接，原始语料与含正文的清单绝不进入安装包、Git、日志或遥测。

- 语料准备：`scripts/prepare-speech-quality-corpus.mjs` 复用原生内容寻址下载缓存，Python 工具链以 PEP 723 + uv 锁定，FFmpeg 仅用于生成确定性测试输入。
- 基准执行：`scripts/speech-quality-benchmark.mjs` 直接复用生产 batch/live 客户端、Worker、原生 manifest、共享 ORT 与模型 manifest，测量 Worker 就绪、VAD 确认、稳定成句延迟、CER / WER / DER 与资源占用，报告仅保留统计指标与哈希而不存正文。

## 排障顺序与错误码

通用日志路径、机器/时间窗口核对及搜索方法见 [统一日志：故障排查](./unified_logging.md#故障排查)。语音与录音事件前缀为 `[record]`、`[recording]`、`[speech]`，仅含 ID、代次、阶段、样本/结果计数、耗时与稳定错误码（不含音频、转写正文、姓名或路径）；排查耗时应结合 `live finish / queued / started / worker-ready / stage-change / worker-completed / terminal` 区分排队、实时追赶、全文回补、说话人区分与发布阶段。

- **无法开始录音**：区分 `RECORDING_MICROPHONE_PERMISSION_REQUIRED`、`RECORDING_MICROPHONE_UNAVAILABLE`、`RECORDING_SCREEN_PERMISSION_REQUIRED`、`RECORDING_SYSTEM_AUDIO_UNAVAILABLE`、`RECORDING_PIPEWIRE_UNAVAILABLE` 与 `RECORDING_DEVICE_CHANGED`。macOS 麦克风权限同时依赖 `Info.plist` 用途说明与签名产物中的 `com.apple.security.device.audio-input` entitlement，变更后必须重新打包并重启 `.app`。采集与权限问题无法通过重装语音模型修复。
- **模型安装或加载失败**：依次核对以下错误族：
  - `SPEECH_NATIVE_RUNTIME_UNAVAILABLE`：随包 Worker、原生 manifest 或共享 ORT 不完整；
  - `SPEECH_RESOURCE_NETWORK`：第一方下载路径不可达或重定向域名非法；
  - `SPEECH_RESOURCE_MANIFEST_INVALID` / `SPEECH_RESOURCE_SIGNATURE_INVALID`：远端清单或 Minisign 签名未通过；
  - `SPEECH_RESOURCE_DOWNLOAD_INVALID` / `SPEECH_RESOURCE_ARCHIVE_INVALID` / `SPEECH_RESOURCE_PACK_INVALID`：下载、解包或文件清单校验不匹配；
  - `SPEECH_MODEL_LOAD_FAILED` / `SPEECH_MODEL_LOAD_TIMEOUT`：真实最小模型加载失败或超时；
  - `SPEECH_RESOURCE_BUSY` / `SPEECH_RESOURCE_CORRUPT`：存在并发操作/在途任务，或本地指针/模型包校验损坏。
- **有音频无转写**：核对 Record 转写状态与模型包状态；历史无转写录音不会自动触发，需用户手动点击转写。
- **Agent 看不到任务**：在原发起 Session 执行 `myagents speech list`，勿绕过 Session 隔离。
