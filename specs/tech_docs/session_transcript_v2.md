# Product Session 历史 V2

`SessionStore` 负责产品历史的格式定义、实时内存视图、后台磁盘提交与元数据维护；底层 Runtime 的原生 session / thread 仅负责执行上下文。后台写盘状态不参与普通 AI 入队校验、工具消费或轮次成功判定。

## 格式与创建

[SQLite 元数据](session_architecture.md#session-index)中的 `transcriptFormat: 2` 指向 `sessions-v2/<id>.jsonl`。新建和 Fork 目标直接采用 V2。旧会话不含该字段，原件位于 `sessions/<id>.jsonl` 或 `.json`。两份正文并存时以已确认的 V2 为准，V1 即使更新也不参与合并。V2 损坏时沿用自身恢复规则。

### 存量会话按需升级

- **升级入口**。只有执行持有者在 `activateSessionTranscript` 内调用[转换器](../../src/server/session-transcript/legacy-upgrade.ts)。桌面打开会话、IM、Task 等先等绑定完成，再取得正文写入游标。仅有元数据的旧会话在首次激活时建立空 V2。列表、预览、导出、单条统计、CLI 读取与冷 Fork 都不改变来源格式，避免让正在用 V1 兜底的会话失去写入权。搜索、全局消息用量统计与自动记忆扫描只处理 V2。
- **提交次序**。在已有单会话正文锁内复查元数据，读取一份完整 V1，保留消息顺序、已有 ID、时间、终态、工具内容和附件引用。JSON 快照若有明确的会话或工作区归属冲突，仅隔离该条。双方都有项目 ID 时以 ID 为准，否则核对已有的工作区路径。复用 V2 baseline 的临时文件、回读校验和原子发布，最后在短事务内重读最新行并只设置 `transcriptFormat`。SQLite 提交完成才可启动 V2 写入者。不改变产品 ID、原生续接身份或工作区归属。
- **中断与降级**。已有有效 V2 时只补索引，包含上次文件已发布但 SQLite 尚未提交的情况。目标发布前转换失败且来源可安全使用时，本次绑定沿用 V1，下次激活重试。旧 JSON 若需改用 V1 JSONL 追加，原件在同目录保留为 `<id>.json.<uuid>.bak`。歧义来源、未完成的编辑意图及无法确认身份的 V2 不得覆盖。升级成功后不再双写。旧索引回退兼容范围见[会话架构](session_architecture.md#session-index)。

- **创建与绑定**：`createSessionMetadata` 与绑定模块的 `prepare / commit` 锁定会话身份。新会话先建立内存活跃视图，文件与元数据由后台异步落盘，磁盘写故障不撤销已接收的 AI 请求。`updateSessionMetadataForBinding` 以当前执行绑定做 CAS 校验；产品编辑 `updateSessionMetadata` 仍在锁内重读磁盘；Global Sidecar 创建未打开会话时经 `publishSessionForHandoff` 发布并释放 writer。
- **跨进程一致性**：元数据尚未落盘的窗口期内，Rust 沿活跃或恢复中的 Session Sidecar 保留既定 Runtime 与来源，不回落到 Agent 默认值。跨进程续聊优先看 `SidecarManager` 的逻辑持有者，无持有者时才以磁盘索引判断失效；IM / Heartbeat、Task single-session、Inbox / watch 与评论均遵循同一生命周期门禁。冷读元数据或空历史不创建目录。

## 内容模型与读取

`src/shared/sessionTranscript.ts` 是唯一的内容状态与操作定义；`src/server/session-transcript/` 是 `SessionStore` 内部实现，并非独立数据源。

- **稳定 ID 与插话分段**：Message / Block / Tool 的产品 ID 保持稳定。用户插话结束当前助手展示段，后续正文进入新段；晚到的工具更新、附件与完整帧仍更新原目标。同一原生文本块跨插话时记录片段边界，仅末段可绑定该原生投递的末端锚点，中间段禁止 Fork / Rewind。Codex 的 `nativeText` 保留缩短、更正或空串，原生 item ID 不冒充 SDK UUID。
- **单发布器约束**：Product 绑定共享 Session ID，但不共享 Runtime 展示发布权限。`builtin` 历史绑定仅在 `builtin` Runtime 激活，DSH / 外部 Sidecar 中休眠的 SDK facade 严禁订阅 writer，否则同一正文会产生双份 SSE revision 导致逐增量重复。
- **产品诊断与完成时间**：`builtin` 产品错误经 `ProductTranscriptContent.appendDiagnostic` 写入独立 assistant 记录（`messageKind: 'diagnostic'`，无原生 UUID/锚点，不改变当前助手块与用量，不作为原生 Fork 点）。成功终态的最后助手段可由终态模块写入一次 `completedAt`（停止与失败不标完成；DSH 冷恢复可用持久化 `terminalAt` 补齐缺失项；不用创建时间反推）。
- **工具输入与统计**：工具 JSON 输入以 `inputJson` + `inputComplete` 表达（旧 `input` 字段在读取时派生），大字符串分块入日志，媒体字节走附件管道。列表统计从规范消息的角色与标量用量派生，同一轮多个展示段不重复计费；`lastTurnPreview` 与 `recentUserQueries` 语义见 [`session_architecture.md#32-活跃时间置顶与-tag`](session_architecture.md#32-活跃时间置顶与-tag)。
- **批次校验与读取优化**：每行 batch 包含连续 revision、唯一 batch ID、操作列表及原始 JSON 字节的 SHA-256；替换文件带 header generation 与完整 baseline 结束标记。Node 与 Rust 共享 `src/shared/fixtures/session-transcript-v2.json` 以及字段白名单 `src/shared/session-transcript-message-details.json`（`message-update.details` 必须覆盖全部非身份字段，涵盖 `completionState`、`terminalStatus`、`runtimeOperationAnchor` 等）。冷读只折叠有效连续前缀，绝不跳过损坏行或采用未完成 baseline；Node 冷读校验后仅在内存副本内合并同目标、offset 连续的相邻 `text-append`（上限 32 Ki UTF-16 码元），不改写磁盘旧文件。

<a id="后台保存"></a>
## 后台写入与故障恢复

- **固定批处理**：`TranscriptWriter` 自首个待写操作起约 100 ms 启动固定批次（不做滑动 debounce，入队与终态边界可提前提交），目标批大小约 256 KiB、单行上限 8 MiB，大字符串按 32 Ki 字符拆分。`observe` 先更新实时视图并发出展示操作，再在未提交队尾合并相邻连续小段 `text-append`（不合并边界操作、元数据屏障或已出队批次）；待写队列不设硬上限，不丢弃操作也不反压 Runtime。
- **空来源一次性修复**：活跃 writer 记录完整时，遇到 `invalid-history` 可触发一次 `recoverEmptySource`：在原文件锁内确认磁盘文件为空字节或仅有无已提交 batch 的干净 header 后，以完整实时视图发布新基线（有已提交内容或损坏尾部时保持阻断，实时视图仍可供读取与导出）。
- **单写者与退避**：每个 Session 同时只有一个在途物理 IO；约 10 秒未完成标记异常（超时仅结束等待，不抢占在途写），失败后按 0.5 / 1.5 / 5 / 15 / 30 秒退避重试。append 在锁内校验游标、generation、文件身份与不确定批次并做短写循环与 `sync`；替换先写临时候选文件、`sync` 并以生产 reader 全量校验，再锁内原子 rename、同步父目录并发布元数据。该设计保障进程崩溃后保留有效前缀（不承诺整机掉电零丢失）。

<a id="生命周期与显式操作"></a>
## 生命周期与显式操作

Sidecar 退出时，`drainSessionTranscripts` 在同一截止时间内等待所有活跃 writer，包括等待期间新增的正文和仅有元数据的提交。全部追平后才一起撤销。已损坏但只读的冷历史没有新增保存义务，中断状态仅用于展示。受阻 writer 若收到新消息，在排空失败或切换绑定前用同一基线写入和回读校验逻辑保留独立副本 `sessions-v2/.<id>.<generation>.recovery`，不覆盖正文、不推进原保存游标、不自动合并。副本失败时不能主动退役并丢弃该 writer。失败保留 writer 并向调用方报错。此保证限于进程内，不能据此推断宿主退出、自动更新或系统终止都可取消。

被动读取 V1 历史不触发迁移。缺失或异常消息数组不作为空历史删除。格式核对先于回退绑定、追加、删除和原生清理。清理 V2 会话时保留同 ID 的旧正文，V2 文件缺失时不接管已有的 V1 正文。读取异常按单条返回 `transcriptRecovery`，仅在对应对话内标注。对话菜单通过当前 Tab 读取实时内容，历史列表通过 Global 读取已保存内容。导出仅包含可读部分时在 Markdown 标明，完全不可读时不生成空文件。

排查积压时一起看 `pendingRevisions`、`oldestMs`、`writingThrough` 和 `unconfirmedBytes`。队列清空时可能仍有在途写入，元数据提交可以是零字节，重写基线时未知大小记作 `null`。

冷恢复始终在文件锁下等待真实读盘结果，不用超时捏造空基线；临时 IO 错误保留错误并允许后续重试，仅已验证格式错误才标为不完整来源。显式截断由 writer 在替换视图的同一 revision 发出 `messages-remove`，同步清理内部身份引用。冷恢复仅在旧执行持有者已失效后派生 `interrupted` 状态（未结束工具保留已观察输出并停掉 loading，不关掉仍活跃的后台子任务）。

进程内切换真实绑定前，`setCurrentProductSessionId` 调用 `releaseSessionTranscriptForBinding` 在截止时间内刷盘并停用旧 writer（物理 IO 未结束无法安全停用时保留原 writer 与旧绑定）。

Fork / Rewind / Retry 的跨 Runtime 通用语义与原生边界见 [`session_architecture.md#44-rewindforkretry-与-reload-anchor`](session_architecture.md#44-rewindforkretry-与-reload-anchor)。V2 存储层的关键规则如下：

- **Rewind**：先检查来源并通过 `flushForMutation` 等待在途未落盘变更，再执行原生与文件操作；本次提交同样等待真实 IO 并核对游标与绑定（无业务超时截断）。目标实时/原生绑定确定后，普通对话继续使用目标，磁盘发布由后台补齐。
- **Fork**：经 `publishForkSession` 创建隐藏的 `prepared` 目标、复制用户与工具附件、生成校验完整 V2 baseline，最后解除 `prepared`；来源不完整或附件缺失直接报错；失败仅清理未发布资源，元数据发布后不删目标。
- **Retry**：复用 Rewind 的截断提交与普通消息写入；V2 writer 在截断时发出删除操作，V1 发布 `chat:messages-retracted`，均先删旧消息再接收重放。
- **Delete 与进程退出**：Delete 必须先完成持有者/空闲检查并确认原 Node 进程退出后才由 Global Sidecar 提交[删除与清理记录](session_architecture.md#session-index)，随后清理文件。等待完整删除结果，不提前返回超时并留下仍可能删除数据的后台操作。`SIGINT / SIGTERM` 执行有截止时间的 `drainSessionTranscripts`，强杀恢复已提交前缀。

## DSH 原生执行与 V2 对账

DSH 同样使用 V2 实时视图与后台 writer（含 `origin: 'collaboration'` 协作轮次，无伪造用户消息），但执行事务以 `SessionStore` 的恢复日志为准，不把 V2 写盘状态当成原生成功证明：

- `pendingDshRootOperation` 记录当前 root 接收态，`pendingDshRootInputs` 保留尚未确认落盘的用户输入；后续轮次直接操作内存视图，不等待后台写盘或抢占物理文件锁。
- writer 的元数据回调仅在本次提交覆盖当前 live revision 时才清理上述日志，避免旧异步快照覆盖新执行态。
- 冷恢复先补齐日志中缺失的 root 输入，再按原生 receipt 恢复输出；仅当日志持有明确的「未发布创建标记」时才允许重建尚未出现的 V2 文件，已发布却丢失或损坏的历史禁止覆盖。
- 显式 DSH Fork / Rewind 先确认完整来源，Rewind 在替换前写入源/目标代次与 revision 证据以便冷恢复识别；原生 Delete 完成 purge 后先停用活跃 writer 再删 V2 文件，防止后台保存复活已删会话。

## SSE 回放、分页与展示同步

### 大载荷溢出与 SSE 建连恢复

内置和外部 Runtime 的普通流式正文，只有在本次 `TranscriptPresentation.record` 同步完整发布 V2 文本追加后，才省略对应的旧 `chat:message-chunk`。V1、未确认发布和非流式路径保留原发送行为。相同文本可以连续出现，不按字串去重。连接顺序与上限见[大载荷处理](pit_of_success.md#maybespill)。

- **内容裁剪与溢出引用**：历史 REST、重放与实时快照共用 256 KiB 预算，仅裁剪工具与思考预览，不裁剪用户或助手正文。单条 `chat:init` / `chat:message-replay` / `chat:transcript-operation` JSON 超过 256 KiB 时，由 SSE 队列串行写入 `/refs/:id`（1 小时 TTL，非持久历史）并发送 `sse-payload-ref` 包装事件，仅允许队首异步写入以保 revision 顺序；失败或队列超限直接断连重试，绝不跳过正文继续发增量。终态通知事件不走该包装，由 Rust 直接读取。
- **客户端解析与建连基线**：`SseConnection` 在业务分发前自动拉取 ref 全文并阻塞同连接后续事件；断连或换代即取消旧拉取，异常按有上限退避持续重试（仅 surface 主动断开才停止）。SSE 建连以 `getStreamReplaySnapshot({ includeHistory: false })` 发送状态、实时行与 `snapshotRevision`：与前端基线一致则直接接增量，存在缺口（即使后端已空闲）则经 REST 分页恢复（`pending → real` 重连需在 App 接受新身份后触发恢复）。
- **实时订阅与首条消息**：Runtime 获取 writer 时即订阅规范操作，保证冷会话首条输出有序入流；V2 用户正文以 `message-create` 为准，`live-user-echo` 仅同步受理状态并保留本地附件预览。Chat Tab 与桌宠共用 `transcriptDisplay`、`transcriptToolDisplay`、`liveRevisionFence` 与保存状态 toast（旧历史异常、短暂重试均静默。仅状态为 degraded 且有未保存的新版本时警告 5 秒，真实落盘且缺口消除后提示恢复 3 秒，按 Session/incident 去重）。

### 桌面乐观发送与草稿交接

- 本地发送通过前端校验后，`TabProvider` 立即展示临时用户气泡/排队条与 loading，并在同一次 React 提交中同步调用 `onSubmitted` 清空 Composer 草稿及异步问题回复目标（`useAsyncQuestionComposerDraft`）；`sendMessage` Promise 仅表达后台接收结果，迟到回执不得清理新草稿。
- 请求携带 `clientRequestId` 透传到服务端用户消息元数据，前端据此将临时气泡切换为规范消息（不按正文或附件名猜测），临时正文不写入 canonical 历史引用。
- 发送失败保留带失败标记的临时气泡与完整重试上下文（不提供 native rewind，问题已回答状态仅从规范用户行派生）；点击重发走普通发送并替换该临时气泡，正式消息才走 `SessionEngine` retry。该临时状态绑定当前 Tab，切换会话清除、`pending → real` 保留。

### 桌面历史分页与搜索索引

`session-read` 仅从有效正数 `limit` 的 V2 分页响应中移除全量 `transcriptTurns`。原始数据、完整读取、仅指定 `from` 的请求和 V1 均保留原行为。统计和逐轮详情走各自的完整读取入口，不能从当前可见的若干行推断总量。

文件读端按 UTF-8 流分块扫描换行并累计未完记录字节数后交解码器校验；V2 分页接口先按范围筛选消息 ID 再转换载荷，并在同一同步边界读取 writer 元数据与行数据。排查桌面冷打开首屏延迟时，可关联同一 Tab 的 `history_page_requested` → Rust HTTP 转发 → `history_page_encoded` → `history_response_decoded` → `history_rows_visible` 日志。

Rust Search watcher 只跟踪已发布的 V2 正文与 SQLite 变更。V2 按 Session/message ID 增量更新，派生游标缓存（上限 4 会话、128 MiB）须先校验完整已索引前缀，覆盖 generation 与有效末批边界。启动先监听，再以随 Tantivy 文档一并提交的内容摘要核对离线与初扫期间的变更，详见[搜索索引对账](./search_architecture.md#启动与增量对账)。搜索只重建自身索引，不改写历史。自动记忆分析也只选择 V2 会话。

## 验证与基准入口

单元测试与集成测试位于 `src/server/session-transcript/*.unit.test.ts` 与 `*.integration.test.ts`，覆盖编解码、writer、原始文件、绑定、Fork、fake SDK 与进程强杀。

性能基准命令（基于临时合成目录，不读取真实用户历史，用后清理）：

```bash
# Node 10/100 MiB 冷读、四会话写入与 8 MiB 工具结果
node --import tsx/esm scripts/benchmark-session-transcript.mjs --keep-fixtures
# Rust 冷折叠对比（传入上一步输出的 root）
MYAGENTS_TRANSCRIPT_BENCH_DIR=<root> cargo test benchmark_cold_fold -- --ignored --nocapture
# 流式队列与内存观测
node --expose-gc --import tsx/esm scripts/benchmark-session-transcript.mjs --live-only
# V1 过滤与 V2 索引基准
node --import tsx/esm scripts/benchmark-session-transcript.mjs --index-fixtures
MYAGENTS_TRANSCRIPT_INDEX_BENCH_DIR=<root> cargo test benchmark_v1_v2_indexing -- --ignored --nocapture
```
