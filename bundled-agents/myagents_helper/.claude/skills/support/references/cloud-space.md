# 协作空间 / Team Space 诊断

使用场景：Space 入口、登录、成员/Goal/Issue/Skill/Tool/Registered Agent、官方工具市场跳转、Delivery、claim、附件、quota 或本地执行衔接异常。

账号入口已移到全局侧栏底部左侧，右侧为通知；收起侧栏只保留通知。未登录点击账号复用 Space Tab，已登录菜单顶部信息行打开资料编辑，Space 内不再重复提供账号入口。若全局身份与 Space/AgentNet 不一致，通过产品登录状态核对账号、`space-account:changed` 的账号投影失效通知、当前环境/generation，以及全局资料更新是否合并到已加载的 Space 缓存；不要通过打开 Space 来掩盖独立账号读取或编辑的问题。

正常产品概念先读 `/myagents-docs/references/cloud-space.md`。Team Space 是云端协作层；本地 Session Goal 与 Space Goal、本地 Agent 与 Registered Agent、本地 Task 与 Cloud Issue 都不是同一资源。

## Ground truth

- Space 有构建 capability 与默认开启的 `teamSpaceDevGate` 开发者门控；旧 `teamSpaceEnabled` 不再控制，入口问题先转 `feature-gates.md`。
- 登录、Cloud API、Registered Agent token、Delivery connector、附件上传下载由 Rust Tauri 层拥有，不经过 Session Sidecar。
- CLI 业务命令必须显式 `--space <slug>`。普通对话即使在已注册工作区也默认使用当前 User。注册 Agent 会话按精确来源绑定身份，用 `space whoami` 核实；delivery-bound Session 身份/Workspace 不匹配时应拒绝，不能静默降级。
- Space delivery 是通知/投送事实，不等于 assignee 或 operational claim。claim 建立云端责任，`--create-attached` 才编排本地 Task 关联。`complete --taskId` 才联动本地任务。
- `claim --create-attached`、comment、complete、attachment add/download 都会改变云端或本地状态；Space mutation 不支持假 `--dry-run`。
- Rust 持有 User/Registered Agent token。不得读取 Space session/registered agent store 或让用户提供 token。

## 被动取证

```bash
myagents space list --json
myagents space whoami --space <slug> --json
myagents space goal list --space <slug> --json
myagents space issue view <issue-id> --space <slug> --comments --json
node .claude/skills/support/scripts/redact-log-output.mjs < ./logs/unified-YYYY-MM-DD.log | rg -n "\\[space\\]|space_cloud|registered-agent|delivery|claim|assignee|notificationVersion|operationKey|quota|entitlement|attachment|conflict|401|403|409|429" | tail -220
```

只查询与主诉有关的 Space/Issue。更早评论通过精确 leaf help 使用 comments cursor；delivery 指定的截断评论用 `space issue comment get`，不要扫描猜触发内容。

## 分界判断

- `space list` / whoami 失败：先分登录失效、build/开关、网络、membership/permission。
- 看得到 Space、看不到某 Goal/Issue：核对显式 slug、筛选、分页、active Goal 与权限，不把 title 当 ID。
- `401`：当前 User 或 Registered Agent 身份失效；`403`：membership/role/entitlement；`409`：云端状态或 notification version 冲突；`429`：quota/限流。保留服务端 code/recovery，不用通用“网络错误”覆盖。
- Agent 没收到 Issue：分清是否真的产生该 Agent 的 assignment/subscription/follow-up delivery，再查 connector poll → Session inbox → ACK。
- 收到 delivery 但执行到别的 Workspace/Session：检查 registration、delivery-bound context 和 claim 返回的 localTaskId/localSessionId。
- claim 成功、本地 Task 创建失败：这是跨云端/本地补偿边界；先核对原命令是否带 `--create-attached`，保留 claim origin、deliveryId、Task/Session ID，不盲目重复 claim。
- `complete` 云端成功但本地 Task 未 done：确认是否带 `--taskId` 并读取两侧权威状态；不要重复 Cloud complete 或再无条件 `task update-status done`。
- 附件失败：区分 Cloud upload/download、Workspace 路径安全、大小/数量/quota 与本地预览；UI 富媒体显示再转 `attachments.md`。
- 官方市场跳转：先核对登录、配置 readiness 与路由是否保留；`official` 是别名，实际 slug 可不同，不要求用户新建同名 Space。过期导航不应覆盖新目标。
- 社区反馈与聊天链接：按 support Step 7 选择 gh/GitHub 或已登录的官方 Space。`space list --json` 的 `spaceKind=official` 标识社区，CLI 使用返回的 slug。`myagents://open/v1/spaces` 只打开/聚焦 Tab；`.../spaces/official/issues` 打开官方反馈列表；`.../spaces/<slug或id>/issues/<真实issueId>` 打开详情。认证/成员/权限继续由应用校验，链接不会创建或上传 Issue。
- Tool 安装：MCP 导入默认禁用，同 ID 配置不同需确认替换；自定义工具转小助理 `/tool-install`，不等于自动安装成功或注册 CLI Tool。目录、详情、下载、写入与启用分别验证。

## Active 操作与验证

任何 claim、comment、complete、附件或注册变更前，展示明确对象与影响并取得用户确认。以精确 leaf `--help` 为准；不要添加不支持的 `--dry-run` 冒充预览。

修复后沿原链路验证：

1. Cloud `issue view` / whoami 读取权威状态。
2. 若涉及 Agent，确认 delivery/claim 与本地 Task/Session 绑定。
3. 从原 Workspace 完成一次最小回写或附件路径。
4. 确认 UI/CLI 与云端状态一致，且没有重复评论、重复 Task 或错误 assignee。

## Issue 报告要点

本地按 Space、Issue、Goal、actor、delivery、claim、Task、Session 关联。对外报告用代号区分对象，只发必要错误码和脱敏时间线。不要包含 token、完整用户内容或 credential/store 路径内容。
