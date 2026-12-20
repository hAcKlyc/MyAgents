# Agent 网络与 Session 协作诊断

使用场景：官方或自部署网络中的设备/Agent 不可见，跨设备调用、会话读取、结果回传或观察管理失败，`@` Agent 不完整或来源错误。

先读 `/myagents-docs/references/agent-network.md`。Space Issue/Delivery 异常转 `cloud-space.md`；本机 Runtime 执行异常转 `runtime.md` / `session-sidecar.md`。

## 被动取证

按实际版本的精确 help 选择只读命令：

```bash
myagents version
myagents agent network-diagnose --json
# 仅该网络有下一页时，用同一条目的连接 ID 和设备游标
myagents agent network-diagnose --network <connectionId> --cursor <nextCursor> --json
myagents agent list --json
myagents session state <完整Session-selector> --json
myagents session search "<关键词>" --agent <完整Agent-selector> --json
myagents session get <完整Session-selector> --around <messageId> --json
myagents session watches --json
node .claude/skills/support/scripts/redact-log-output.mjs < ./logs/unified-YYYY-MM-DD.log | rg -n 'agent-network|NETWORK_|WATCH_OWNER|admission_unconfirmed|requestId|watchId|targetSession' | tail -180
```

`watches` 查询小助理当前调用方，不能替代用户另一个 Session 的观察列表。网络诊断需要双方版本、deviceId、协议能力与真实 connectionState。检查 `data.networks[]` 内每项的 `data.complete` 和错误。用同一项的 `connectionId` 和 `data.nextCursor` 取下一页。旧版不接受参数时回到 AgentNet 页面逐网络检查。只收集相关目标，不读取凭据/私钥，也不把业务正文贴进报告。

## 分界判断

- 先按连接、网络和设备区分同名目标，核对完整引用。多网络下页面当前选择只影响查看。自部署连接检查开关、登记状态与撤销结果，官方网络检查同账号。
- 已加入但不可调用时检查目标在线与目录同步、当前网络是否开放 Agent、是否归档；入网与 Agent enabled 不等于开放。
- `@` 超时/不完整：两秒首屏上界、未完成来源提示与主动重试是正常行为。空搜索不列文件；打开面板期间目录变化不自动插入。稳定缺失本机项才沿本地 identity/Workspace 查。
- `NETWORK_METADATA_INVALID` / 协议校验失败：核对双方客户端和协议，尤其是旧端不能识别的字段；不通过编辑包或 store 绕过校验。
- start/send 接纳未知：可能已执行，保留 requestId/messageId/Session selector，先读历史和 activity，不自动重发。
- 已接纳但未完成：查实际消费/turn/terminal，不能凭 CLI exit 0、HTTP 2xx 或 idle 判成功。手动 turn 队列不应阻塞可实时消费的 Inbox。
- `waiting_user_action`：目标的用户需审批、确认或回答；不远程代批，不改权限来绕过。
- 回传缺失：区分目标未消费、执行未结束、原连接已失去关联、回传已进入来源 Inbox。协商 `return-resume-v1` 后临时断线最多保留回传关联 15 分钟，未协商、超期或身份改变会失效。应用重启不保证恢复。`network.return_unavailable` 表示自动回传不可用，目标工作仍可能继续。
- 历史检索或定向回读出现 `NETWORK_UPGRADE_REQUIRED` 时核对两台设备版本，不把旧端不支持、覆盖不全或身份限制当作无匹配。用 `session-sidecar.md` 的原查询和锚点复查，不靠发送消息验证。
- watch 返回最近历史：按 live/history/none/unavailable 和原 terminalStatus 判断；不是对特定请求的完成证明。
- 取消观察后仍见结果：unwatch 不取消 start/send 自动回传，也不撤回已进入 Inbox 的消息；观察清理与对方进程不是跨进程原子事务。
- `WATCH_OWNER_UNAVAILABLE` / 活跃会话读取失败：确认目标 Session owner 路由与双方版本，不用调用方或 Global 状态替代目标。

## 恢复与报告

只读查询可按错误提示重试；发送工作、加入/退出、开放设置与停止执行需有明确目标和用户授权。不要用发送第二份 prompt 当读链路 probe，也不要让用户删历史、网络关联或私钥。

恢复后从原来源、原目标与原命令核对发现 → 接纳 → 消费 → terminal → 回传；仅网络显示 online 不够。本地按完整引用和 ID 对账。对外报告仅保留版本、系统、区分两端的代号、错误阶段和脱敏时间线。开发协议或云服务部署状态不明时明确记录，不承诺旧设备兼容。
