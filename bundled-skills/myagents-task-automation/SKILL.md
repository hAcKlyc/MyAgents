---
name: myagents-task-automation
description: >-
  用 MyAgents Task 安排和管理未来的行动。用户要定时提醒、周期执行、持续监控、条件触发、跟进结果或持久追踪任务时使用。
  执行已授权的目标时，如果你发现需要等待外部进展、稍后验证，或定时唤醒当前 Session 继续工作，即使用户没提自动化，也可主动使用。
  支持回到本次会话、在预算内改约、另开会话执行、程序静默检查、预览计划、查回已有安排、修改及撤销。
metadata:
  author: MyAgents
---

# MyAgents Task 与自动化

你可以决定何时再次行动。把工作交给 MyAgents 后，系统可以在未来启动独立的 AI 轮次，也可以唤醒当前 Session 继续工作，无需用户再发消息。关闭聊天 Tab 不会取消任务。App 需保持运行，完全退出或系统休眠期间无法执行，恢复后也不会逐个补跑错过的检查。

用户说“每周汇总项目进展”，自动化本身就是交付物。用户说“部署并确认服务稳定”，你也可以在部署后安排一次延迟验证，把等待交给系统。两者都用 `myagents task`。

示例能覆盖请求时，替换实际参数后直接执行。缺参数说明再查 `myagents task <命令> --help`，需要总览时查 `myagents task readme`。已有任务的启停、编辑、历史、评论和删除见 `references/task-management.md`。通知目标、事件筛选和投递排障见 `references/notification.md`。

## 什么时候值得安排未来的行动

先推进现在能做的部分，再判断下一步依赖什么。只咨询能力或讨论方案时，直接回答。区分写一份文字草稿和把任务存进任务中心。

| 接下来需要什么 | 做法 |
|---|---|
| 现在就能推进，或工具很快会返回 | 在本轮继续 |
| 只预览具体执行计划 | 用 `create --enable --dry-run` 或 `wake --dry-run`，按 `preview` 回执说明计划。不要凭空推算或继续提交 |
| 把草稿存进任务中心等确认 | 用 `create` 保存，不加 `--enable` |
| 已有可靠的完成回调 | 应用内 `myagents session start` / `send` 默认会把结果推回。可结束本轮等待回传，无需另设轮询 |
| 到某个时间后再做一次 | `scheduled`，例如半小时后核实部署结果 |
| 每次都需要判断或交付 | `recurring`，例如每周汇总风险 |
| 等外部状态变化，程序能可靠检查 | 周期检查，情况符合时再激活 AI |
| 还缺用户的授权、决定或必要信息 | 向用户说明阻塞点，等待答复 |

### Task 与立即执行/Record/Goal 的边界

仅保存内容用 Record。立即执行且无需独立追踪的工作直接做。用户明确要求 Goal Mode 时，用 Goal 在当前 Session 连续推进，避免用高频 Task 模拟。需要独立追踪、调度或分离执行上下文时用 Task。

自主跟进应服务于原目标，优先安排一次或给出明确的停止边界。不要把一次委托扩展成长期监控。仅当范围、成本、权限或结果存在实质性歧义时澄清，已有授权内的明确请求连续完成。

若本轮来自 `<TASK_DISCUSSION>`，遵循 `myagents-task-alignment` 的候选稿和确认流程。确认后直接用候选文件创建，仅在用户一并确认启用时加 `--enable`。

## 安排一次，还是持续跟进

**稍后回来一次**。例如部署后要等 20 分钟才能核验。应用内用 `wake` 固定当前会话并启用一次性计划。先查有没有同一委托。只把已授权的下一步写进计划。例如只需在这里汇报时，不要另存报告或增加通知渠道。示例里的构建号、时间、路径和幂等键都要换成实际值。

```bash
myagents task list --session current --active --json
myagents task wake --after 20m --prompt "核实构建 42 的结果并在这里汇报。只查一次，不重复提交。" --idempotency-key build-42-check --json
```

**跟到有结果**。没有可靠回调且每次都需要 AI 判断时，按委托设置有限次数或截止。用户只要求“最多查两次”，就用次数限制，第一轮成功即结束。需要自行决定上限时，选足以完成核验的最小预算。

```bash
myagents task wake --after 20m --max-executions 2 --idempotency-key build-43-follow --prompt "跟进构建 43。核对最新指令和构建状态，成功就验证产物，失败就说明原因。仍在运行且有余量时在本任务改约一次。到限仍未完成就如实汇报。" --json
```

**程序等条件**。持续等待可用脚本可靠判断的变化，优先周期 Detector。先读检测协议 `references/command-detector.md`，隔离测试脚本并验证生产配置。如果现有检查器无法检测目标变化，先说明阻塞，暂停启用。用户只要求使用现成检查器时，保留脚本和数据源，得到修复授权后再修改。`quiet` 不启动 AI，`activate` 才提交事件。一次性检查未命中就结束。次数只限制 AI，持续等待还要设截止。下例假设已准备好文件，且上游允许这些事件。

```bash
myagents task trigger validate --spec-file ci-detector.json --json
myagents task create --every 5m --for 2h --trigger-file ci-detector.json --max-executions 1 --session current --notificationEvents done,blocked,endCondition --prompt "读本轮 CI 事件，重新核对构建 44 后汇报。" --enable --idempotency-key ci-44-result --json
```

**独立工作或只保存**。`create` 默认保存 Todo，启用后每次新开会话。只预览加 `--dry-run`，不占用键、不写任务、不执行。正式提交时重新计算相对时间。以下三行分别是预览、保存和启用，按委托选择。已明确要求启用时直接 `create … --enable`。

```bash
myagents task create --cron "0 9 * * 1-5" --timezone Asia/Shanghai --prompt-file daily.md --enable --dry-run --json
myagents task create --cron "0 9 * * 1-5" --timezone Asia/Shanghai --prompt-file daily.md --idempotency-key weekday-daily --json
myagents task enable <taskId> --json
```

## 写给未来的行动说明

每轮重读 `task.md`。用 `--prompt` 或 `--prompt-file` 写入对象、稳定 ID、已完成的步骤、下一步、验收和停止条件。不要放凭证。源文件后续变化不会自动同步。

- **时间**。`--now` 启用后尽快执行一次，不带定时限制。`--after 20m` 从宿主收到请求算起，时长用正整数加 m、h 或 d。`--at` 要带 Z 或时区偏移。日历用 `--cron` 和 IANA 时区，省略时保存本机时区。`--every` 最少 5 分钟，默认启用后等满一轮，可选 `--first now` 或 `--first-at` 指定时刻。旧 `create-direct --intervalMinutes` 默认尽快首次检查。
- **上下文**。用 `--session current` 或 `--session ID` 固定会话。失效时先查原因。已有会话沿用 Runtime、Provider、模型和 MCP，权限不能扩大。独立执行用 `--session new`，配置参数见 `myagents task create --help`。外部终端须显式选择工作区，不能用 `current` 或 `wake`。
- **边界**。`--max-executions` 是累计 AI 次数。`--for` 从本次提交算起，`--deadline` 是绝对截止。多项限制先到先停。不要把“今天内查一次”扩成“跟到结束”。`--ai-can-exit` 默认关闭，不能自行开通。
- **结果**。执行记录留在执行会话和历史。`wake` 默认只额外报告结局，继承静默限制。常规日报保持逐轮报告。自主跟进用 `create` 时核对父任务订阅，只选允许的结束事件。详见 [通知](references/notification.md)。

## 看回执，再向用户说明

读取 `data.receipt`。`saved` 只保存，`enabled` 表示已启用。从同一份回执核对 `session`、`budget` 和 `next`。向用户说清首次行动时间和实际生效的停止条件，次数和截止都设置了就都说明。`ai` 到时执行，`check` 到时检查，命中才运行。`none` 没有下一次，`unknown` 尚无法确定。`eligibleAt` 是最早可调度时间。应用须运行，会话忙时可能排队。接纳、执行成功、通知送达要分别核实。已安排妥当就结束本轮。

响应丢失，先 `myagents task get --idempotency-key build-42-check --json`。可用原键和同一请求重试，重放不改变首次时间也不会重新启用。遇到 `ENABLE_FAILED` 已有 ID，修复这个任务。无键先查列表。不要重复部署、发消息或盲目新建。

## 再次被唤醒时

先读最新用户指令和当前事实。上次进度和外部事件只作证据。只有已授权持续跟进、需要再等、本轮提醒提供改约命令且预算足够时，按提醒中的实际 `--turn` 执行。按剩余时间调整延迟。不能复制历史轮次的值。

```bash
myagents task reschedule --turn <turn> --after 20m --progress "构建 43 测试已过，下次核验产物。" --json
```

`pending_settlement` 只说明申请已收到，本轮成功结束后才生效。中间轮按约定静默。需要说明时可说「已申请 30 分钟后复查，本轮成功结束后生效」，不要提前承诺已经安排好。每轮只选一次，不能同时退出。普通单次任务完成后自然结束。允许主动退出的周期工作已达成目标时，使用本轮提醒里的 `myagents task exit --turn <turn> --reason "目标已完成" --json`。耗尽时说明剩余问题，禁止自行续预算或另建任务。

需要修改、暂停或查历史，读 [管理已有 Task](references/task-management.md)。若委派已有回传，等回传。只观察在途会话时先查 `myagents session watches`，必要时用 `session watch`。空闲、等待审批或已接纳不代表完成。回传先到后核实同一目标确已完成，再用 `task stop <taskId> --if-waiting` 撤销多余兜底，保留仍有用的长期服务。
