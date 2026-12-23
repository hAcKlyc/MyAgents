# 埋点事件规范

> 本文是客户端埋点事件名与稳定维度的权威定义。单元测试 `src/renderer/analytics/eventRegistry.test.ts` 会自动校验代码中所有已上报的字面量事件均已登记于本文。`specs/prd/` 下的本地草稿不作为测试输入。

## 基本原则

- 事件描述明确的产品状态变化，而非原始 UI 点击。
- 优先复用公共维度（`source`、`surface`、`entry_intent`），不按每个入口拆分重复事件名。
- 会话相关事件应直接携带 `session_id`，或从当前活跃埋点上下文自动补全。
- 用户自定义的 Agent / 工作区名称仅使用本地加盐哈希分组，不上传原始名称。

## 公共维度

### 设备标识（`device_id`）

`device_id` 是持久化在 `~/.myagents/device_id` 的稳定桌面端标识，早于 Cloud Space 引入并在跨设备体系中保持不变。其实现归属共享设备身份层（`src-tauri/src/device_identity.rs` + `src/renderer/identity/deviceIdentity.ts`），埋点模块直接复用该层，不另行生成 ID。Cloud Space 登记 `user_devices(userId, deviceId)` 与 Registered Agent 时同样复用此值，它不是服务端新签发的替换 ID。

### 触发来源（`source`）

标识触发事件的进程或产品渠道：

- `desktop`
- `floating_ball`
- `cli`
- `cli_agent`
- `cron`
- `im`

### 产品表面（`surface`）

标识来源内部的具体界面或功能面：

- `launcher_input`、`global_sidebar`、`agent_card`、`history_click`、`new_chat_button`
- `task_center`、`record_detail`、`speech_tool_card`
- `bug_report`、`space_tools`、`agent_setup`、`cmd_k`、`external_link`
- `cron`、`im`、`floating_ball`、`unknown`

全局侧栏沿用既有事件名：打开新工作区上报 `workspace_open`（`surface='global_sidebar'`），打开历史会话上报 `history_open`（`entry_source='global_sidebar'`）。展开侧栏与收起浮层属于同一导航面的两种形态，共用 `global_sidebar`。

### 入口意图（`entry_intent`）

描述本次入口操作的目标意图：

- `send_message`、`open_workspace`、`open_history`、`thought_alignment`、`workspace_init`
- `support_diagnostics`、`tool_install`、`new_chat`、`fork`、`unknown`

### Runtime 身份（`runtime` / `runtime_source`）

描述会话或回合执行的事件均携带：

- `runtime`：来自 `src/shared/types/runtime.ts` 的 `RuntimeType`（前端回退路径可用 `unknown`）；
- `runtime_source`：Runtime 分发与认证归属。`builtin` / `unknown` 为 `null`；Integrated DSH 为 `integrated`；外部用户自装 CLI 为 `system-cli`；产品托管的运行时绑定 Provider（如 `codex-sub`）为 `managed-provider`。

`source` 与 `runtime_source` 含义正交：`source` 回答由哪个产品渠道发起（桌面、定时任务、IM 等），`runtime_source` 回答所选 Runtime 由谁分发与认证。

会话与回合事件（`session_new`、`history_open`、`message_send`、`message_complete`、`message_error`、`message_stop`、`ai_turn_complete`）、对话操作（`message_retry`、`session_rewind`、`session_fork`）以及工具、权限、Provider、模型与推理强度事件均携带 Runtime 维度。后台 Tab 与伴随窗口必须显式提供自身的 `session_id` 与 Runtime 维度，严禁误用主窗口活跃 Tab 上下文；缺失时保持未知。

## 事件清单

### 应用生命周期与会话管理

- 应用生命周期：`app_launch`
- 会话管理：`session_new`、`session_rewind`、`session_title_edit`、`session_fork`

### 核心对话、思考与工具权限

- 核心交互：`message_send`、`message_complete`、`message_stop`、`message_error`、`message_retry`、`message_copy`、`message_export`
- 思考导出与复制：`thinking_copy`、`thinking_export`
- 工具与权限：`tool_use`、`official_tool_vision_analyze`、`permission_grant`、`permission_deny`

说明：

- `tool_use.tool_origin` 区分 `runtime` 工具与 `provider` 服务端工具，`tool` 保留原生工具名；Antigravity 的工具与权限事件仅记录固定工具类别，不上传展示标题、命令参数或用户 MCP 名称。
- 权限事件在审批响应被接收后上报；伴随窗口事件固定使用 `source='floating_ball'`、`surface='floating_ball'` 并绑定自身冻结的 Session。

### 配置、Agent、渠道与技能

- 配置变更：`provider_switch`、`provider_verify_result`、`model_switch`、`reasoning_effort_switch`、`mcp_add`、`mcp_remove`
- Agent、渠道与技能：`agent_add`、`agent_remove`、`agent_channel_create`、`agent_channel_remove`、`agent_channel_toggle`、`skill_use`

说明：

- `provider_verify_result` 在设置页 Provider / 订阅凭据校验终态上报，仅含低基数 `provider_id`（预设 ID 或 `'custom'`）、`api_protocol`（`'anthropic' | 'openai' | 'oauth'`）、`ok`、服务端归一化 `error_category` 与 `trigger`，严禁上传 API Key、自定义名、URL 或原始报错文本。

#### 已废弃历史事件（Legacy）

- `im_bot_create`、`im_bot_toggle`、`im_bot_remove`

以上三个事件已由 `agent_channel_create` / `agent_channel_toggle` / `agent_channel_remove` 替代，现网代码不再调用，仅保留在 `EventName` 类型定义中以兼容历史数据仓库查询。

### 通用功能、更新与悬浮球

- 通用功能：`tab_new`、`tab_close`、`restore_last_session`、`settings_open`、`settings_section_view`、`workspace_open`、`workspace_create`、`history_open`、`history_search_action`、`runtime_context_handoff`、`agentnet_action`、`file_drop`、`tts_play`、`task_center_open`、`bug_report_submit`
- 系统更新：`update_check`、`update_install`
- 悬浮球：`floating_ball_toggle`、`floating_ball_summon`、`floating_ball_expand`、`floating_ball_pet_select`

说明：

- `settings_open` 默认落地分区为 `'providers'`；`settings_section_view` 记录同一次设置打开期间切换到的非首屏分区并按分区去重。
- `history_search_action` 记录历史搜索执行（防抖完成，含 `has_results` 与 `scope`）、带查询词的结果跳转与消息引用确认；严禁上传搜索词、会话标题或正文。
- `runtime_context_handoff` 记录通过新对话下拉切换 Runtime 或「接续当前会话」（`mode='continue_context' | 'new_session'`）的结果。
- `agentnet_action` 记录 AgentNet 页面打开、设备入网/退网（`device_join` / `device_leave`）、单 Agent 开放开关（`agent_publish_toggle`）以及服务端跨设备路由调用（`remote_call`）；严禁上传设备名、账号、网络名、Agent 名或 selector。
- `update_check` 携带 `outcome` 与 `trigger`（`'periodic' | 'manual'`）；周期检查按本机自然日 + 状态签名去重，避免每 30 分钟重复上报相同状态。

### 定时调度、任务中心与 Launcher

- 定时调度：`cron_enable`、`cron_stop`、`cron_recover`、`launcher_cron_stage`、`launcher_cron_create_standalone`
- 任务中心：`task_create`、`task_run`、`task_stop`、`task_delete`、`task_align_discuss`
- Launcher 模式：`launcher_mode_switch`

`task_create` 附带 `execution_mode`、`detector_type`（`'always' | 'command'`）与 `run_mode`，严禁上传任务标题、命令内容或路径。`task_run.run_count` 取自任务执行管理方接受运行/重跑后返回的 `attemptOrdinal`（从 1 起计），并附带 `execution_mode`、`detector_type` 与 `trigger_cause`（`'manual' | 'rerun'`），不按 `sessionIds` 长度推算；派发前失败不上报。桌面与 CLI 共享同一结果，保证复用会话与新建会话路径统计一致。

### MyAgents Space

- `space_open`、`space_auth_start`、`space_auth_complete`、`space_switch`
- `space_issue_mutation`、`space_goal_mutation`、`space_skill_mutation`、`space_tool_mutation`、`space_registered_agent_mutation`、`space_member_mutation`、`space_settings_mutation`

Space 维度实行严格白名单：

- `space_kind`：`official`、`team`、`personal`、`unknown`（`is_official` 由其派生）；
- `space_role`：`owner`、`admin`、`member`、`unknown`；
- `space_surface`：`home`、`issue_list`、`issue_detail`、`goals`、`skills`、`tools`、`agents`、`members`、`settings`、`unknown`；
- `operation`：归一化操作，如 `create`、`update`、`comment`、`state_change`、`install`、`list_load`、`register`、`revoke`；
- `ok`、`error_code`（仅归一化错误分类，不传原始报错文本）、`duration_ms`。

严禁上传用户自定义 Space 名称/slug、原始 Issue / Goal / Skill / Agent ID、标题/正文/评论、成员邮箱、Google 资料或本地路径。Space 业务事实归属 `MyAgents_space` 管理接口，客户端埋点仅反映桌面使用行为。

Space Tools 列表加载复用 `space_open`（固定 `space_surface=tools`、`operation=list_load`，仅记录成功态、数量与归一化错误）；通过自定义安装提示词唤起小助理时，会话创建携带 `surface=space_tools`、`entry_intent=tool_install`、`assistant_entry=space_tool_install`，不上传安装指令或 Space 名称。

### Record、录音与本地语音识别

- `record_create`、`recording_start_result`、`recording_finish`、`recording_recovery`
- `speech_processing_finish`、`record_use`、`speech_resource_mutation`、`speech_attachment_job`

上述事件固定 `event_schema_version=1`，由 `RecordStore`、`RecordingManager`、`SpeechRecognitionManager` 与语音资源管理模块在权威提交后生成结构化本地回执，经 App Shell 单一监听器按白名单送入既有 `track()` 队列（不新增网络端点、持久化 outbox、重试器或业务重放）：

- **隐私与脱敏**：本地桥接必须在调用 `track()` 前将随机 Record / 任务 ID 替换为本地加盐、域隔离的 `record_hash` / `job_hash`。严禁上传原始 ID、标题、标签、转写、笔记、说话人姓名、文件路径、音频字节或原始错误文本；`error_code` 仅接受归一化大写错误码。媒体时长、文件字节、数量、覆盖率与成句延迟使用固定分桶；模型包体积与纯技术操作耗时不含用户媒体信息，可保留精确值。
- **语义边界**：
  - `record_use` 仅上报已确认的操作（不记悬停或未提交点击）：前端仅负责 Tab 打开成功后的 `open` 与媒体元素进入新播放会话后的 `play`（暂停/恢复/拖动不重复上报）；导出、归档、删除与说话人纠错在 Rust 权威操作成功后上报，稳定字段为 `record_hash`、`record_kind`、`operation`、`source`、`surface`。
  - `recording_start_result` 仅记录新一次录音启动结果（不记已活跃采集槽的幂等重入或聚焦）；`recording_finish` 在归档与终态清单落盘后上报；`recording_recovery` 在进程内有界非持久缓存直至监听器注册，避免启动恢复事件丢失。
  - `speech_processing_finish` 覆盖 Record 回补与说话人区分终态；`speech_attachment_job` 覆盖 Session 级 Agent 附件任务的提交与终态；`speech_resource_mutation` 覆盖显式下载/更新/重试/卸载结果。绝不从 Worker stdout、UI 按钮点击或 CLI 格式化推断成功。

### 服务端 AI 回合（`ai_turn_complete` / `ai_turn_error`）

`ai_turn_complete` 是单个主对话回合成功完成的标准用量事件：Claude Agent SDK（`builtin`）在非中止成功结果后上报，共享 Runtime 会话管理方在成功终态与会话记录完成后上报；失败、手动停止与预热操作不上报，该事件也不统计失败请求或子模型调用。

`ai_turn_error` 是服务端对称的回合失败事件：在 Builtin 与外部/集成 Runtime（含 DSH）进入真实失败终态时按轮次幂等上报，严格排除用户主动停止、中断与预热退出；与 `ai_turn_complete` 共用同一套来源、Runtime 与脱敏后的 Provider 维度，并仅附带低基数归一化 `error_category`（优先消费结构化错误码与 HTTP 状态码）与 `duration_ms`，严禁上传原始报错文本或堆栈。

Sidecar 记录 `source`、来源字段、Product `session_id`、`runtime`、`runtime_source`、实际模型、token 计数、工具调用次数与耗时。Provider 归因取自本次回合实际生效的配置（在异步持久化会话前捕获，不受后续配置修改影响）：

- `provider_id` / `provider_name`：内置预设保留标准标识与预设显示名（`builtin` 订阅为 `anthropic-sub` / `Anthropic (订阅)`；DSH 取解析后的 Provider，不用 Runtime 显示名）；非内置预设的自定义 Provider 统一归一化为 `'custom'`，不上传用户自定义名称或随机 ID；
- `api_protocol` / `provider_api_protocol`：生效协议 `anthropic` 或 `openai`（两字段同值）；
- `provider_api_family`：生效请求族 `anthropic-messages`、`openai-responses` 或 `openai-completions`（DSH 读取编译后的 profile，涵盖逐模型路由、原生协议选择与 OAuth 租约）；
- `provider_base_url`：剔除 URL 凭据、query 与 fragment 后的公网 HTTP(S) 端点（`builtin` 订阅固定 `https://api.anthropic.com`）；回环地址归一化为 `'localhost'`，RFC1918 / CGNAT / ULA / `.local` / 内网单标签主机归一化为 `'private-endpoint'`，不保留端口与路径。

CLI 自管凭据不向宿主暴露端点：Claude Code 与 Codex 保留其 Runtime 显示名作为 `provider_name`，未知的 Provider 标识、协议族与端点填 `null`；缺少执行归因的 DSH 报告未知 Provider 而非 CLI 标签。

`message_complete` 是前端对终态事件的观测，不得与 `ai_turn_complete` 叠加统计用量。Chat Tab 与伴随窗口共用完成映射器：缺失或非法度量直接省略，显式上报的 0 保持为 0，绝不把缺失字段推断为 0。`message_error` 与 `message_stop` 仅记录前端观测到的失败与停止终态，不含原始报错文本，也不补报失败回合用量。

## 投递确认与失败诊断

Renderer 与各 Sidecar 分别维护内存队列：仅当 HTTP 成功且云端返回 `success: true` 且 `received` 等于整批数量时，才确认送达并移出该批（Cloud Analytics 在 D1 原子批量提交后返回此确认）。

- 网络异常、408、429、5xx 与无效响应保留队首批次，按指数退避重试（最长间隔 60 秒）；新事件或页面可见性变化不得绕过退避截止时间，每个队列同时最多在途发送 1 批。
- 其他 4xx 视为永久拒收，移出该批并记状态日志；失败日志仅含固定原因、状态码、数量与退避时长，不输出传输异常原文、密钥或事件参数。
- 队列总容量计入在途批次，满载时拒绝新事件且每次持续满载仅告警一次。此机制为进程内尽力投递：退出会丢弃内存队列，超时重试可能导致服务端重复记录，不提供持久化发送队列或恰好一次语义。
