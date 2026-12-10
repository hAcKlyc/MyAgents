# Tool Attachment 管道

## 文档职责

本文描述各 Runtime 的工具产物进入 MyAgents 消息、持久化存储与 WebView 数据面的当前接口与数据流规范。

`ToolAttachment` 传输结构与前端渲染层均与具体 Runtime 解耦：Claude Agent SDK（`builtin`）、托管 Codex（`Managed Codex`）、Integrated DSH 与 Antigravity 适配器通过各自产物映射接入共享保存流程。

Integrated DSH 的工具事件仅携带 Runtime 注册表签发的 `image_ref` 与元数据。适配器按精确的进程代次、Session 与摘要获取只读 lease，校验路径后调用共享 `saveToolAttachment({ externalPath })`，并在成功或失败后释放 lease；单个附件失败仅降级该附件。图片字节与任意绝对路径不会进入普通 Runtime JSON 事件。

Host 侧 `DshAttachmentRegistry` 在发布时将对象设为只读，并在签发 lease 前校验字节摘要（兼容旧版仍可写的对象）；`readOnlyPath` 必须与磁盘权限一致，否则 Runtime 会拒绝模型侧读取图片。工具发布附件与模型后续读取附件分别使用各自有效的请求作用域，不能沿用已结束的工具作用域。

## 职责分工与数据流

```text
Runtime tool result
  → Runtime adapter 提取附件来源
  → Session Sidecar 保存或登记产物
  → 生成 ToolAttachment refPath
  → 归一化 tool_result / attachment update 事件
  → Session transcript 持久化引用
  → Renderer ToolAttachmentGallery 渲染
  → 应用自有资源协议
  → Rust 转发到当前 Session Sidecar 附件端点
```

| 事实 | 负责模块 |
|------|----------|
| 解析 Runtime 原始工具结果 | 对应 Runtime adapter |
| 附件来源校验、落盘与外部路径注册表 | `src/server/runtimes/tool-attachments.ts` |
| `builtin` 媒体提取与双写归档 | `builtin-media-attachments.ts` + `agent-session.ts` |
| 外部 Runtime 流式内容与嵌套子 Agent 附件 | `external-session/content-blocks.ts` |
| Product Session 持久化引用 | `SessionStore` transcript |
| WebView 资源 URL 映射 | `myagentsProtocol.ts` + Rust `attachment_protocol.rs` |
| 界面展示 | `ToolAttachmentGallery` 及各类型专用组件 |

每个 Sidecar 只持有所属 Session 的附件注册表，跨 Session 或跨 Sidecar 的读取请求一律拒绝；Renderer 不得凭 `savedPath` 直接读取本地文件。

## 支持的附件来源

`saveToolAttachment()` 接收三类来源：

- `base64`：解码后写入受信任存储根目录；
- `externalPath`：经路径策略校验后登记原文件，不复制字节；
- `url`：经受控 HTTPS 下载写入受信任存储根目录。

### 各 Runtime 映射要点

- **Claude Agent SDK（`builtin`）**：从结构化 image block、data URL、file ref 及受支持的工具结果文本中提取媒体。可交付原件写入工作区 `myagents_files/<tool>/`，同时在受信任根目录保留副本以保障稳定渲染与 Sidecar 重启后恢复；无工作区时写入应用自有生成目录。
- **双表示去敏与特殊回执**：`builtin` SDK 同时返回模型侧 `tool_result.content` 与辅助 `tool_use_result`。`extractSdkToolResultRenderParts()` 在分发到主 Agent 或子 Agent 前统一处理两者：保留结构化结果、剥离明确媒体字段的内联字节并维持 `_meta` 展示隔离；普通 Read / Bash / search 文本不套用未知块的 base64 猜测规则，避免误删 `data:` 开头的 YAML 或长字符串。SDK 0.3.243+ 的 PDF 分页图片从 `tool_result.content` 提取，完整 PDF 块只保留脱敏文本。大体积 MCP 成功转存通知在 `PostToolUse` 归一为成功语义并保留文件路径与读取指引。`tool_use_result` 中的 `structuredContentOmitted` 保留正文、附件与省略说明；`detachedToolCall: true` 表示转入后台等待后续结果，SDK 入口直接跳过该回执，不触发完成事件、不结束 loading 也不扣减在途工具计数。
- **Codex 与 Antigravity**：Codex 适配器从原生 item 提取附件；Antigravity 适配器将 ACP 工具的图片、音频与含 blob 的资源块归档为附件。

## 传输结构与持久化

传输类型与大小上限以 [`ToolAttachment`](../../src/shared/types/tool-attachment.ts) 为准，跨层消费者遵循以下约定：

- `refPath` 为 `/api/attachment/tool/<sessionId>/<turnId>/<filename>` 形式的相对引用，Session 数据不持久化端口或绝对资源 URL；
- `savedPath` 仅用于 Sidecar 注册表恢复与受控 Rust 导出，不赋予 Renderer 直接读盘权限；
- `sourcePath` 标识用户可见的原始产物路径，定位或打开动作仍须经过工作区与文件安全校验；
- `pendingId` 标识一次异步保存，完成后以真实 `refPath` 替换占位项；
- `presentation` 缺省等价于 `artifact`；`process` 表示截图等过程产物，不改变持久化或安全策略；
- 单附件大小上限为 25 MiB。`caption` 当前按 JavaScript `String.length` / `slice` 截断至 4096 个 UTF-16 代码单元（常量名中的 `BYTES` 并非 UTF-8 字节数）。

Session transcript 仅保存附件元数据与路径引用，不写入图片或音频字节。结构化结果中的大载荷必须在进入 SSE / JSONL 前提取或省略，模型自带的原生 transcript 不受此产品规则改写。

## 异步保存与 Turn 边界

Codex 与 Antigravity 的大载荷保存与原始 Runtime 通知解耦：

1. 适配器生成携带 `pendingId` 的占位附件并登记在途保存；
2. `tool_result` 先行进入流式内容与前端界面；
3. 保存完成后发出附件更新事件，按 `pendingId` 精确替换占位项；
4. 顶层或嵌套子 Agent 内容状态管理方同步更新自身附件列表；
5. V1 保留回合持久化前的 `awaitInFlightSaves()`；V2 不阻塞归档或写盘，可先持久化 pending 引用，归档完成后按原 writer 与工具目标回填。

顶层更新事件为 `chat:tool-attachment-update`，嵌套子 Agent 更新事件为 `chat:subagent-tool-attachment-update`，两者均须登记在 SSE JSON 白名单中并按当前 Session 作用域处理。

`builtin` V1 保留同步归档边界；V2 将归档移出 SDK 消费循环，完成回调按捕获的 writer 与工具目标更新，不阻塞当前或下一轮。Fork V2 独立复制源附件，必要附件缺失或未完成时明确失败且不删除源资源。

`mergeAttachmentsByPendingId()` 在重复的 `tool_result` 与附件更新之间保持单调：已解析的条目不会被迟到的占位项覆盖。

## Sidecar 重启与历史恢复

Session Sidecar 启动或恢复历史时，`rebuildAttachmentRegistryFromBlocks()` 从已持久化的内容块重建外部路径注册表。仅接收属于当前 Session 且仍通过当前路径策略的合法条目；失效、被拒或仅含 `error://` 占位符的旧条目保持不可用，不绕过安全检查。

附件端点先解析并校验 Session / Turn / filename 再查注册表；未命中时仅允许读取受信任根目录文件，响应附带受控 MIME、CORS 与不可变缓存头。

## WebView 资源协议

Renderer 经 `resolveTauriToolAttachmentUrl()` 将相对 `refPath` 转为：

- macOS / Linux：`myagents-resource://tool-attachment/<session>/<turn>/<file>`
- Windows / WebView2：`http://myagents-resource.localhost/tool-attachment/<session>/<turn>/<file>`
- 浏览器开发模式：保留 `/api/attachment/tool/...`，由开发代理转发

`myagents://attachment` 与 `myagents://tool-attachment` 仅在历史内容归一化边界兼容，新内容不得生成旧 scheme。资源 URL 解析与 AppRoute 解析相互独立，不共用入口。

## 展示规范

`ToolAttachmentGallery` 是附件的统一渲染入口：

- `artifact` 附件展示在对应消息内容块分组之后；
- `process` 附件展示在 `ProcessRow` 展开区，折叠仅影响可见性；
- 嵌套子 Agent 附件保留在 `subagentCalls[]` 中，由 `TaskTool` 对应条目展示，不提升到父级以避免重复；
- 占位项显示加载态，`error://<code>` 只展示固定错误类别，不暴露底层错误原文。

特殊工具组件可展示文字元数据，但不得重复渲染同一媒体，也不得用正则从结果文本重新抽取附件。

### 音频播放资源生命周期

- **附件音频播放**：由 Renderer 单例 `audioPlayer.ts` 统一管理，消息行仅订阅状态，确保虚拟列表回收行时不会中断正在播放的音频。暂停时保留媒体元素、blob URL 与播放位置；播放结束、出错、首次 `play()` 被拒或显式停止均走 `stopAudio()`：先摘除监听器，再执行 pause、移除 `src`、调用 `load()` 释放底层媒体资源，最后撤销 blob URL 并清空状态。恢复暂停播放时若 `play()` 被拒，保留现有资源等待媒体事件同步。仅清空界面路径或撤销 blob URL 不会释放已加载的媒体元素。
- **设置页 TTS 试听**：由设置弹窗独立持有，局部生命周期实现在 `src/renderer/pages/settings/hooks/useTtsPreview.ts`，不复用附件单例。单次试听的合成请求、blob URL、媒体元素与 `play()` Promise 归属同一次 operation：弹窗关闭、组件卸载或试听配置变更时立即使该 operation 失效并释放媒体，过期回调不得再创建播放器、改写新状态或弹出错误。因现有 `apiPostJson` 不支持取消请求，故在异步返回边界校验播放资格，不把后端合成成功等同于允许播放。

回归测试见 `audioPlayer.test.tsx` 与 `useTtsPreview.test.tsx`，覆盖终态资源释放、暂停/恢复保位、关闭期间异步返回、重开后的旧回调隔离及 `StrictMode` 挂载清理。

## Channel 交接的输入附件

通过 CLI 发送的附件属于输入文件，不属于工具生成的 `ToolAttachment`。跨会话入口先完整读取并校验整批文件，再由 Rust 工作区 IO 导入目标工作区的 `myagents_files/channel-handoff/<eventId>/`。Inbox 仅传递宿主生成的路径、文件名、MIME、图片标记与 caption；投递被拒时由工作区 IO 清理，ACK 不明确时保留，投递成功后按普通工作区文件生命周期留存。

目标端校验引用严格位于本事件目录内：图片通过 `SessionEngine` 既有的 `ImagePayload` 输入，各 Runtime 沿用自身每 Session 附件持久化；普通文件以 `@工作区` 引用进入消息与会话记录，供模型读取或再次发送。删除源临时文件不影响目标副本，不产生跨 Session `ToolAttachment` 引用，也不在提示词中内联 base64。

## 安全不变量

### 本地路径

- 先经 Node 路径安全黑名单，再规范化符号链接并拒绝符号链接末段；
- `externalPath` 必须落在允许的用户产物根目录内，仅通过黑名单不足以放行；
- `base64` / `url` 仅写入已验证的受信任根目录，并对 filename 与 Session / Turn 路径段执行清洗；
- 每次读取、导出、定位和打开都在动作边界重新校验，不信任历史元数据。

### 外部 URL

- 仅允许 HTTPS；
- DNS 解析返回的全部地址均须拒绝 loopback、私网、link-local 以及 IPv6 ULA / link-local；
- 通过单请求 undici dispatcher 将连接固定到已验证 IP 并禁止重定向，防止 DNS rebinding；
- 响应正文流式累计字节数，无论有无 `Content-Length` 均执行相同上限；
- `downloadAndSaveUrl()` 使用 `withAbortSignal` 组合取消与超时，禁止替换为不支持单请求 dispatcher 的通用 fetch 封装，否则会失去 DNS pinning。

### 错误脱敏

保存失败仅映射为固定错误码（如 `too_large`、`rejected_path`、`not_found`、`fetch_failed`、`unsupported_url`、`decode_failed`）；底层异常、绝对路径、凭据路径与响应正文仅留在受控的有界服务端日志中。

## 关键文件

| 文件 | 职责 |
|------|------|
| `src/shared/types/tool-attachment.ts` | 附件传输类型与大小上限 |
| `src/server/runtimes/tool-attachments.ts` | 附件保存、SSRF 防护、注册表与在途跟踪 |
| `src/server/runtimes/builtin-media-attachments.ts` | `builtin` 工具结果媒体提取与归档 |
| `src/server/utils/tool-result-attachments.ts` | `builtin` 结构化工具结果归一化 |
| `src/server/runtimes/codex.ts` | Codex 原生 item 附件映射 |
| `src/server/runtimes/antigravity.ts` | Antigravity ACP 工具媒体块映射 |
| `src/server/runtimes/external-session/content-blocks.ts` | 顶层与嵌套子 Agent 流式内容管理 |
| `src/server/index.ts` | Session Sidecar 附件服务端点 |
| `src-tauri/src/attachment_protocol.rs` | 应用自有资源协议与当前 Sidecar 路由 |
| `src-tauri/src/workspace_files/attachment_export.rs` | 受控附件读取与导出 |
| `src/renderer/utils/toolAttachment.ts` | `refPath` 校验与 WebView 资源 URL 映射 |
| `src/renderer/utils/myagentsProtocol.ts` | 当前与历史资源 scheme 规范化 |
| `src/renderer/components/tools/ToolAttachmentGallery.tsx` | 附件统一展示组件 |
| `src/renderer/context/TabProvider.tsx` | 顶层 SSE 附件更新合并 |
| `src/renderer/components/tools/TaskTool.tsx` | 嵌套子 Agent 附件展示 |
| `src/renderer/utils/audioPlayer.ts` | 附件音频播放单例与资源释放 |
| `src/renderer/pages/settings/hooks/useTtsPreview.ts` | 设置页 TTS 试听局部生命周期 |
