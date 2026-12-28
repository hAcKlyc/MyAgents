# 全文搜索架构

## 概述

Rust `SearchEngine` 基于 Tantivy 与 jieba 分词管理三类派生索引：

1. **Session 搜索**：跨全部工作区检索会话标题与可见消息内容；
2. **Record 搜索**：检索文字/音频 Record 的标题、标签、正文、转写与说话人视图；
3. **工作区文件搜索**：检索单个工作区内的目录名、文件名与文件内容。

任务中心的 Task 搜索与旧版 Thought 搜索同样由 Rust 提供，但采用直接扫描 `TaskStore` / `RecordStore` 的方式，不建 Tantivy 索引。所有搜索均经 `cmd_search_*` Tauri IPC 调用，浏览器开发模式不提供同等能力。`SearchEngine` 与 `SidecarManager`、`TaskStore` 同级，作为 Tauri managed state 注入。

## 架构总览

```text
┌─────────────────────────────────────────────────────────────────┐
│                     React Frontend                              │
│  ┌────────────────────────┐   ┌──────────────────────────────┐  │
│  │ HistorySearchOverlay   │   │ DirectoryPanel               │  │
│  │  (Session / Record)    │   │  (工作区文件搜索)            │  │
│  └──────────┬─────────────┘   └────────────┬─────────────────┘  │
│             │                              │                    │
│             ▼                              ▼                    │
│        searchClient.ts (Tauri invoke wrapper)                   │
└─────────────┬───────────────────────────────────────────────────┘
              │ invoke('cmd_search_*')
              ▼
┌─────────────────────────────────────────────────────────────────┐
│                      Rust SearchEngine                          │
│                                                                 │
│   ┌──────────────────┐       ┌──────────────────────────────┐   │
│   │ SessionIndex     │       │ RecordIndex / FileIndexManager│  │
│   │  (全局单例)       │       │ 全局 Record + workspace slots │  │
│   │  Arc, 无外锁      │       │ 懒加载 + 磁盘 manifest        │  │
│   │  StdMutex<Writer>│       │                              │   │
│   └────────┬─────────┘       └──────────────┬───────────────┘   │
│            │                                │                   │
│            ▼                                ▼                   │
│   ┌──────────────────┐       ┌──────────────────────────────┐   │
│   │ session_indexer  │       │ file_indexer                 │   │
│   │ + watcher        │       │ (SWR + mtime/size diff)      │   │
│   └────────┬─────────┘       └──────────────┬───────────────┘   │
│            │                                │                   │
│            └─────────────┬──────────────────┘                   │
│                          ▼                                      │
│            schema / tokenizer(jieba) / util                     │
└─────────────┬───────────────────────────────────────────────────┘
              ▼
    ~/.myagents/search_index/
        ├── sessions/        (单一全局索引)
        ├── records/         (单一全局派生索引)
        └── workspaces/
            ├── <fnv-hash-1>/     (.schema_version + .file_index_manifest.json)
            └── <fnv-hash-2>/
```

## 模块布局（`src-tauri/src/search/`）

| 文件 | 职责 |
|------|------|
| `mod.rs` | `SearchEngine` 单例、Tauri IPC 门面与后台索引启动 |
| `schema.rs` | Tantivy Schema 定义与各索引版本号 |
| `session_matches.rs` | 桌面词项、短语、同轮覆盖、代表命中及排序 |
| `session_query.rs` | Session 分组、排序快照、取消与分页（`SessionIndex` 子模块） |
| `tokenizer.rs` | 中英混合分词器：`JiebaTokenizer → RemoveLongFilter(40) → LowerCaser` |
| `session_indexer.rs` | Session 索引对账、批量提交与损坏恢复 |
| `session_source.rs` | 校验来源摘要，判定复用、增量或重建 |
| `record_indexer.rs` | Record 全量基线重建、增量更新/删除、按 `record_id` 去重查询 |
| `file_indexer.rs` | 工作区文件索引：懒加载、磁盘 manifest 与增量刷新 |
| `watcher.rs` | `notify-debouncer-full` 文件系统监听（5 秒滑动去抖） |
| `searcher.rs` | Session / Record / File 搜索的序列化返回类型 |
| `util.rs` | UTF-8 ↔ UTF-16 偏移转换与字符边界安全夹紧 |

## Tauri IPC 命令（`src-tauri/src/lib.rs`）

| 命令 | 返回类型 | 说明 |
|------|----------|------|
| `cmd_search_sessions(request)` | `SessionSearchResult` | 启动分页查询（`consumerId`、`generation`、`query`、`tag`、`workspaces`），返回首批 20 个会话 |
| `cmd_search_session_page(request)` | `SessionSearchResult` | 凭 `consumerId`、`generation`、`queryId`、`cursor` 读取下一页（同一 cursor 可安全重试） |
| `cmd_close_session_search(consumerId, generation)` | `()` | 取消对应窗口/消费者的当前及更旧版本查询，释放 reader |
| `cmd_search_records(query, limit?)` | `RecordSearchResult` | 全局 Record 搜索，每个 Record 至多返回 1 条命中 |
| `cmd_search_workspace_files(query, workspace, limit?, maxMatchesPerFile?)` | `FileSearchResult` | 工作区目录与文件搜索 |
| `cmd_search_index_status()` | `IndexStatus` | 索引文档数与存储路径（调试用） |
| `cmd_invalidate_workspace_index(workspace)` | `()` | 硬失效指定工作区索引（下次从零重建） |
| `cmd_refresh_workspace_index(workspace)` | `(total, changed)` | 增量刷新工作区索引 |
| `cmd_search_thoughts(query, limit?)` | `ThoughtSearchResult` | 任务中心旧 Thought 搜索（直接扫描 `RecordStore`，非 Tantivy 索引） |
| `cmd_search_tasks(query, workspaceId?, limit?)` | `TaskSearchResult` | 任务中心 Task 搜索，支持可选工作区过滤（直接扫描 `TaskStore`，非 Tantivy 索引） |

索引类搜索由 `src/renderer/api/searchClient.ts` 封装；任务中心 Store 扫描类命令由 `src/renderer/api/taskCenter.ts` 封装。

## Schema 与中文分词

### Session Schema（`schema::session_schema`）

元数据字段包括 `session_id`、`message_id`、`agent_dir`、`role`、`timestamp`、`last_active_at`、`source` 与 `message_count`；`title` 与 `content` 同时存储并通过 `chinese` 分词器索引。

- `content` 仅索引可见正文：Rust 剥离产品系统提醒头部并保留用户字面输入，跳过纯隐藏提醒、工具块、思考块及 `silentHeartbeat` 确认。V2 按固定格式读取连续有效操作，按 Session 与消息 ID 增量更新并校验代次与末批边界；重启补扫覆盖离线变更（详见 [Session Transcript V2](./session_transcript_v2.md)）。
- `session_id` 为 `STRING | STORED | FAST`。第 6 版增加 `turn_key` 和 `position` 快速字段，用产品轮次键和记录顺序关联消息。旧记录只在可验证的用户发言边界内合并。升级仅重建 Session 派生索引。标题从当前元数据独立匹配，正文文档上的历史标题不作证据。
- 用户 Session Tag 不写入 Tantivy schema，也不参与分词或高亮。每次查询与翻页在 blocking worker 上实时读取 [SQLite 会话元数据](session_architecture.md#session-index)，按工作区、收藏、Tag 与可见性构建合格会话集合，聚合时以会话 ID 查表，翻页前重新核验；metadata 读取/解析失败显式报错，不伪装为零结果。

### CLI 历史检索

Session schema 7 沿用 `history` 公开正文与 `evidence` 轮次、顺序、来源及状态。首次升级会重建会话搜索索引，更新缺少轮次 ID 的问答分组。文件与 Record 索引版本不变。命令读取走原有 Admin、Rust Management API 和 `SearchEngine`，桌面由 `session_query.rs` 独立排序。`session_history.rs` 将获准的 Session ID 与关键词集合用 Tantivy 的 Must 条件组合。只在同轮内合并完整关键词，默认优先覆盖更多关键词和单条完整命中，再比较分词相关性和匹配时间。`recent` 优先匹配时间。标题单独匹配并排在正文之后。

工作区按会话翻页，单会话按轮次翻页。CLI 快照由 Session 索引持有，保留 10 分钟空闲时间，最多 16 个。每次返回前检查范围、可见性和本页来源摘要。V2 追加可能修改既有消息，需要复核涉及的旧消息。当前轮以产品 transcript 正在执行的根消息为界，仅匹配已证明早于根消息的 ID，边界不明时跳过自身并警告，单查则失败。已知投影损坏或索引未覆盖返回 partial。桌面与 CLI 的搜索范围只包含已登记 V2 的会话，旧索引残留结果也会在查询时过滤。V1 仍可从会话列表打开，执行持有者激活会话并完成[按需转换](session_transcript_v2.md#存量会话按需升级)后再由监听器收录。旧消息缺少轮次 ID 时仅在搜索层按相邻提问和回复分组，不改写原生轮次。索引写入有去抖延迟，不能把未命中当成不存在。

### File Schema（`schema::file_schema`）

存储字段：`path`、`ext`；索引字段：`name`、`content`。

### Record Schema（`schema::record_schema`）

共 6 个字段：`record_id`（`STRING | STORED`）、`kind`（`STRING | STORED`）、`title`（`chinese`）、`tags`（`chinese`）、`content`（`chinese`）与 `media_ms`（`u64 | STORED`，音频片段毫秒偏移）。`RecordStore::all_search_documents / search_documents` 将文字正文或音频转写/说话人结果展平为派生文档；同一 Record 的多段转写可对应多条 Tantivy 文档，查询必须先按 `record_id` 去重再应用 `limit`，避免单条长转写占满结果页。

### Schema 版本门控与中文分词器

Session、File 与 Record 各自维护版本号，通过索引目录下的 `.schema_version` 判断是否触发重建；任何字段、分词器、索引选项或正文提取语义变更都必须递增受影响索引的版本号。

中文分词器名称为 `tokenizer::TOKENIZER_NAME = "chinese"`，处理链固定为：`JiebaTokenizer → RemoveLongFilter(40) → LowerCaser`。所有全文字段须经 `chinese_text_options()` 引用该分词器，且 `index.tokenizers().register(...)` **必须**在创建 `IndexWriter` 之前调用（Tantivy 在创建 writer 时快照 tokenizer manager）。

## Session 索引与分页策略

### 启动与增量对账

`SearchEngine::start_background_indexing` 启动已有的 `search-session-watcher` 常驻线程。该线程按以下顺序处理 Session 索引，文件 IO 和 Tantivy 提交都在主线程之外执行。

1. 先订阅 `sessions.sqlite/` 和 `sessions-v2/`，保留同一接收端直至进入日常监听。
2. `SessionIndex::reconcile(None)` 读取一次 [SQLite 会话元数据](session_architecture.md#session-index)，按可见性、格式、标题等元数据与文件内容逐会话核对已提交的索引。失去来源或可见性的文档在该批次删除。
3. 初扫结束后再做一次全量内容校验，覆盖初扫期间已写入、仍处于 OS 通知或去抖窗口的变化。完成前查询返回 `[search-indexing]`。元数据解析失败会阻止就绪，恢复后重新对账。
4. 开放查询并继续消费排队和后续事件。对账期间再次写入的变化仍由同一监听器处理。重复通知只复核当前来源，已生效的变更无需再提交。

每个有变化的批次只做一次 Tantivy commit 和 reader reload。提交的 payload 保存每个会话的元数据摘要、字节数和 SHA-256，摘要由索引读取的同一份字节流生成。缺少摘要的旧索引或校验失败的 payload 会触发一次派生索引重建。V1 的旧 `.offset` 文件不再作为游标依据。标题、格式或已索引前缀发生变化时整会话重建，V2 追加仅在完整前缀校验通过且内存投影仍在时按消息 ID 更新。V2 解码仍受连续批次和完整 baseline 约束，损坏尾部参与摘要，修复后重新校验。

单条 V2 正文不可读时移除该会话的旧命中，尾部损坏时保留可读前缀。批次成功后照常推进 SQLite 增量进度，等该会话的文件、元数据变化或下次全量对账时再检查。空闲轮询不重扫坏记录。批次写入失败仍回滚并重新对账。

桌面搜索在当前范围有 V2 且整个索引的提交摘要缺失或损坏时才提示索引不完整。尚无文档和提交摘要的新索引视为空索引。空库、仅有 V1、单条异常和正常去抖延迟均静默处理。CLI 仍逐条检查授权范围内的证据覆盖情况。

无变化重启仍需读取历史字节，耗时受总数据量和磁盘影响。使用 `cargo test --manifest-path src-tauri/Cargo.toml --locked --lib -- benchmark_session_startup --ignored --nocapture` 在临时目录测量 350 个合成会话的首次建库、无变化重启、三处离线修改及独立进程首次查询。

### 读写并发、锁文件与损坏自愈

`SessionIndex` 以 `Arc<SessionIndex>` 持有（非 `Arc<Mutex<...>>`）：常规读写共享内部 `RwLock` 读锁，写入由 `StdMutex<IndexWriter>` 串行，确保后台更新不阻塞前台查询。仅当确认 Tantivy 派生文件损坏（如缺失 segment）时才获取写锁、二次确认故障，清空 `search_index/sessions` 并从权威 [SQLite 会话元数据](session_architecture.md#session-index) + JSONL 重建并重试。`.tantivy-writer.lock` 文件存在不代表锁被占用（Tantivy 依赖 OS 文件锁），writer 创建失败时禁止擅自删除锁文件。

### 会话查询与分页生命周期

1. `Plan` 为每个不同的字面词或短语建立独立的 Tantivy 查询。短语只在单条消息或标题内成立。空格默认 AND，显式 OR 分组。发言人筛选先限定消息角色并排除标题。仅当整组词由同一轮的可见正文覆盖时才合并，不跨轮或用标题补词。
2. 按工作区稳定 ID、收藏与标签限制候选。只有缺失 ID 的旧会话才按唯一目录回退。先聚合完整会话集合，默认按最后活跃倒序、同时间按 ID 正序，无时间置尾。最相关模式按单条完整、同轮组合、仅标题依次排列，同档考虑标题命中、相关性与最近活跃。默认查询跳过 BM25。限定会话与发言人的过滤项不贡献相关性。
3. `SessionIndexState` 冻结 Searcher、查询计划、条件与排序后的会话和代表文档地址。每次按游标取至多 20 个有效会话，仅回取当前页正文。选择后以同一 `queryId`、`sessionId` 与轮次游标解析具体命中、数量与证据。按产品消息 ID 和可见正文 SHA-256 核实原文，失效时要求刷新。
4. 翻页时若候选会话已删除或失去权限/Tag/可见性，将其剔除并补满当页，同时通过 `removedSessionIds` 同步前端；剔除在当前快照内单向生效，页内 `hit.lastActiveAt` 保持排序快照值。
5. 按窗口 label + overlay `consumerId` 隔离查询，单一信号量控制重计算并发；新版本查询或关闭立即取消旧令牌（collector 每 1,024 篇命中检查取消），防旧清理误取消新查询或已关闭请求复活。
6. 关闭面板、销毁窗口、切换查询或损坏恢复均释放 reader；watcher 每分钟清扫空闲超 10 分钟的快照。过期分页返回 `[search-expired]`，初始索引未完成返回 `[search-indexing]`（UI 每 500 ms 重试）。

### 原文窗口与引用

`HistoryPreview` 按选择向 Global Sidecar 的 `/api/session/history-window` 读取正文。Rust 复用 `/api/session/text-page` 分发，活动来源交给当前持有者，校验进程代次。无持有者时按 `SessionStore` 的只读路径读取。预览不启动目标，也不会切换正在使用的正文格式。`history-window.ts` 以产品消息 ID 和 UTF-16 偏移分页，每次至多 32 段和 128 KiB 可见正文。来源进程最多临时保留一份文本投影，相邻页检查文件版本，活跃来源另核对会话身份和实时版本。切换、主动释放或空闲 30 秒后失效。持有者尚未就绪或正在恢复时阻止从磁盘读取。发送引用的校验始终读取新数据。窗口限制约束传输量，首次回放成本仍与来源大小有关。

默认从最后一轮提问开始。正文命中按锚点读取前后各至多两轮。界面保留至多 96 段，前插和淘汰时按可见节点校正位置。打开后由 [Chat 导航](chat_scroll_presentation_lifecycle.md#61-阅读意图与导航取消) 接管，引用遵循 [QUOTE_SESSION 协议](system_reminder_protocol.md#历史对话引用)。

## Record 索引策略

Tauri 启动获取全局 `RecordStore` 后，`SearchEngine` 先订阅其进程内变更广播，再调用 `all_search_documents()` 全量建基线（先订阅可关闭建库期间的变更漏窗）；基线就绪后发送 `record-search-index-ready`，后续变更按 Record ID 增量更新/删除。索引完全派生，写入失败不回写 Record 也不阻塞录音或转写，不另建文件监听或轮询器。

## 文件系统监听（`watcher.rs`）

Node `SessionStore` 与 Rust 共享元数据提交序号，Rust `watcher.rs` 以 `notify-debouncer-full`（5 秒滑动去抖）维护派生搜索索引：

- 非递归监听 `sessions_v2_dir` 与 `sessions.sqlite/`；
- 按路径结构分类（`.../sessions-v2/<id>.jsonl`、`.../sessions.sqlite/index.db`、`.../sessions.sqlite/index.db-wal`），避免 macOS APFS firmlink 路径导致绝对路径等值判断失效；
- 侧栏和搜索共用事件筛选。忽略库与 WAL 的访问事件，包括 Linux 上读取后产生的写句柄关闭事件。正文只过滤打开、读取和只读关闭。保留实际修改、创建、移除和重扫通知。
- 每批合并正文涉及的会话 ID 和上次成功版本后变更的行。有删除时取 ID 差集。基线失效或版本回退时全量重建观察基线。等待超时每 5 秒核对提交序号。改名、删除与替换按磁盘最终状态对账，事件顺序不决定结果。
- OS 要求重扫或事件报错时核对全部文件。订阅失败或断开时由同一线程重新注册，成功后补扫中断窗口。

**与侧栏导航 watcher 的边界**：`src-tauri/src/session_metadata.rs` 另持有 300 ms 去抖的应用级 watcher，负责向 `GlobalSidebar` 广播 `session:metadata-changed { agentDirs }`。两者仅共用权威输入文件、不合并生命周期：搜索索引允许较长去抖且依赖 Tantivy 初始化，而导航刷新需低延迟且在搜索索引损坏时仍须正常工作。

## 工作区文件索引策略

### 懒加载、持久 Manifest 与冷路径回退

每个工作区的磁盘索引位于 `~/.myagents/search_index/workspaces/<fnv-hash>/`（`file_indexer.rs::simple_hash` 对路径计算稳定 64-bit FNV-1a 并格式化为 16 位小写十六进制；禁用无跨版本稳定性保证的 `DefaultHasher`），并配套保存 `.file_index_manifest.json`（含独立 `manifestVersion`、`schemaVersion`、`workspace`、可搜索目录列表及 `rel_path → (mtimeMs, size)` 文件快照）。

- **前台不阻塞冷建**：`FileIndexManager::search` 优先打开磁盘已有索引；若索引/manifest 缺失、版本不匹配、损坏或工作区 slot 正在被后台刷新占用（`try_lock` 未拿到锁），前台立即走有界直接扫描回退（受 `DIRECT_SCAN_MAX_FILES` 与 `DIRECT_SCAN_MAX_ENTRIES` 限制），绝不让搜索界面卡在“搜索中”。
- **目录与文件统一排序**：目录名不入 Tantivy 正文文档，冷/热路径共用 `search_folder_paths`（普通词匹配 basename，含 `/` 或 `\` 匹配规范化相对路径；按精确/前缀/包含/路径包含与深度排序，目录上限固定 50，与文件 `limit` 互不抢占）。
- **SWR 刷新路径**：前端对非空查询先立即调 `searchWorkspaceFiles`，再后台调 `refreshWorkspaceFileIndex`（热路径仅比对 `mtime / size` 增量更新变更文件并更新目录列表；冷路径全量建库放入 `spawn_blocking`），若查询仍有效则无条件重搜一次（覆盖新增/删除空目录场景）并用单次 `{ folderHits, hits }` 原子替换结果。不在 Tab 挂载或空查询时预热索引。

### 扫描过滤与失效

- **跳过目录与隐藏项**：跳过 `node_modules`、`.git`、`__pycache__`、`.next`、`dist`、`build`、`.turbo`、`target`、`.cache`、`.venv`、`venv`、`.myagents`、`.claude`，**以及所有 `.` 开头的隐藏目录与文件**；
- **跳过二进制与超大文件**：按二进制扩展名表跳过图片/音视频/压缩包/字体/可执行/Office 文档等，单文件上限 1 MB；
- **不跟随符号链接**：扫描与读前均以 `symlink_metadata` 校验 `(mtimeMs, size)`，Unix/macOS 使用 no-follow 打开并做有界读取。
- **硬失效出口**：`cmd_invalidate_workspace_index` 删除内存与磁盘目录，用于 schema 迁移或损坏硬重置。

## 高亮渲染与安全

- **UTF-8 → UTF-16 转换**：所有跨 Rust → JS 边界的高亮偏移必须经 `util::byte_to_utf16` 转换，前端 `SearchHighlight.tsx` 直接以 `String.prototype.slice()` 消费 `[start, end]`；
- **字符边界夹紧**：摘要切片前必须用 `util::floor_char_boundary` / `ceil_char_boundary` 防止落在多字节 UTF-8 字符中间引发 panic；
- **零 HTML 注入**：高亮以偏移数组传输并由 React children 拼接 `<mark>`（合并重叠区间），不使用 `dangerouslySetInnerHTML`。

## 前端集成与导航协议

### 前端入口

| 入口 | 文件 | 说明 |
|------|------|------|
| **Session 搜索弹层** | `components/global-sidebar/GlobalSidebar.tsx` + `components/HistorySearchOverlayContent.tsx`（懒加载） | App Shell 持有外框、遮罩、`useCloseLayer` 与入场动画，fallback 与真实内容共享同一面板节点防闪烁；空查询展示 Virtuoso 虚拟化浏览列表，非空查询由 `useHistorySearch`（200 ms 去抖 + IME 隔离 + 距底 8 行预取）分页查询 |
| **工作区文件搜索** | `components/DirectoryPanel.tsx` → `components/directory-panel/DirectoryPanel.tsx` + `components/directory-panel/hooks/useDirectorySearch.ts` | 目录结果置于文件上方，执行 SWR 流程并原子提交 `{ folderHits, hits }` |
| **结果项与高亮** | `HistorySearchOverlayContent.tsx`、`search/HistoryPreview.tsx`、`search/FileSearchResults.tsx`、`search/SearchHighlight.tsx` | 消费 UTF-16 偏移渲染高亮；每个文件默认展示 2 条命中（每条最多 2 行），可展开至最多 10 条（`matchCount = 0` 的纯文件名命中不显示 badge 与展开控件） |
| **跳转定位行** | `FilePreviewModal.tsx` + `markdown-editor/focusTarget.ts` / `MonacoEditor.tsx` | 通过 `FilePreviewFocusTarget` 驱动已挂载编辑器重新定位（Markdown 保持 Live Preview 并显露命中语法，详见 [工作区 Markdown 编辑器](./workspace_markdown_editor.md)） |
| **目录树定位** | `workspace-tree/WorkspaceTreeViewport.tsx` | 逐层展开祖先目录并经 Virtuoso 滚入视口后消费 `revealRequest` |

### 文件搜索导航不变量

- **路径归一化**：`useDirectorySearch` 入 state 前经 `normalizeFolderSearchHits` / `normalizeFileSearchHits` 统一把 Windows `\` 转为 `/`。
- **右键菜单与定位**：搜索结果右键菜单固定为「预览」「在文件目录中展示」「打开所在文件夹」，不依赖目录树已加载节点也不暴露删除/重命名。定位请求在目标行真实落入视口后才触发 `onRevealHandled(id)`；新请求覆盖旧请求时静默取消，不误弹“文件不存在”。
- **展开状态保留**：后台刷新使用 `mergeExpandedFilesAfterRefresh` 仅保留仍存在文件的手动展开态；切换查询或退出搜索时清空。

## 已知陷阱速查

| 场景 | 根因 | 解决 |
|------|------|------|
| 修改 schema 后启动 panic | 磁盘索引与新 schema 不匹配 | 递增对应索引的 schema 版本触发重建 |
| 中文搜索零命中 | 未用 `"chinese"` 分词器或注册晚于 writer | 使用 `chinese_text_options()` 且先 register 再建 writer |
| 初扫期间的写入未命中 | 扫描后才注册监听，或另取一份未提交的元数据基线 | 先订阅，按已提交摘要对账，就绪前复核 |
| macOS watcher 收不到事件 | APFS firmlink 路径不等于监听路径 | `classify_path` 按路径结构匹配 |
| 摘要切片崩溃 | 字节偏移落在中文/emoji 字符中间 | 使用 `floor/ceil_char_boundary` |
| 升级后工作区索引全部丢失 | 更换了不稳定哈希算法 | 固定使用 64-bit FNV-1a |
| `tantivy-writer.lock` 打开失败 | 存在其他活跃 OS 文件锁 | 返回真实错误，禁止盲目删除锁文件 |
| 反复报 `FileDoesNotExist(.del)` | Tantivy 派生索引损坏 | `SessionIndex` 写锁内清空派生目录并从源文件重建 |
| 首次文件搜索长时间卡住 | 前台搜索等待或执行了冷建 | 前台仅用已有索引或直接扫描回退，冷建交由后台刷新 |
| 跨出工作区的符号链接泄露内容 | 扫描或读取阶段跟随符号链接 | 全程使用 `symlink_metadata` + no-follow + 二次校验 |
| 同文件重复点击命中行不跳转 | 仅依赖一次性 `initialLineNumber` | 传递新 `FilePreviewFocusTarget` 事件对象 |
| 新增空目录后搜索结果未更新 | 仅在 `changedFiles > 0` 时重搜 | 刷新完成后只要查询仍有效即无条件重搜 |

## 相关代码索引

- 后端入口：`src-tauri/src/search/mod.rs`
- Tauri 注册：`src-tauri/src/lib.rs`
- 前端 API：`src/renderer/api/searchClient.ts`、`src/renderer/api/taskCenter.ts`
- 前端组件：`src/renderer/components/search/`、`src/renderer/components/directory-panel/hooks/useDirectorySearch.ts`
- 导航工具：`src/renderer/utils/workspaceSearchNavigation.ts`
- 文件预览跳转：`src/renderer/components/FilePreviewModal.tsx`、`src/renderer/components/markdown-editor/focusTarget.ts`、`src/renderer/components/MonacoEditor.tsx`
