# Launcher 与 Composer 交互规范

> **状态**：现行有效  
> **适用范围**：Launcher、对话 / 记录模式、共享输入框与运行环境菜单

相关技术文档见 [Session 架构](../tech_docs/session_architecture.md)、[多 Runtime 适配](../tech_docs/multi_agent_runtime.md) 和 [主题系统](../tech_docs/theme_system.md)。

## 1. Launcher 职责

Launcher 专注于发起新工作：

- 品牌展示区（由当前主题提供）；
- 「对话 / 记录」模式切换；
- 工作区、Runtime、模型、权限模式和推理强度选择；
- 发送前附加文件、Skill、插件、工具和定时任务配置；
- 最近 Record 的快捷直达。

资源浏览、工作区管理、历史搜索与系统设置归属全局侧栏，不放在 Launcher。在 Launcher 切换工作区时，仅高亮侧栏中对应的工作区行，不自动展开会话树，也不提前创建 Session；真正提交后才启动新工作。

## 2. 品牌区域

产品名、slogan、字体、渐变和可选背景全部来自 `ResolvedTheme.hero`，不在组件中硬编码。窄窗口下自动缩小展示字号并收紧留白，保留品牌辨识度且不挤压输入区。

## 3. 「对话」与「记录」模式

- 两种模式共用同一输入区域、外框高度和切换位置，切换不产生高度跳动。
- **对话模式**：提交后创建或继续 AI Session。
- **记录模式**：输入文字提交创建文字 Record；点击「开始录音」创建音频 Record 并立即打开详情 Tab；下方提供最近内容快捷入口，完整筛选与管理在 Task Center。
- 模式切换不改变全局侧栏、顶部 Tab 和当前工作区选择。

## 4. Composer 结构

输入框从上到下依次为：

1. 可选上下文或草稿横条（如 Goal 草稿）；
2. 多行文本输入区（16px 字号、26px 行高，自增长至上限后内部滚动）；
3. 底部左侧添加与上下文按钮；
4. 底部右侧运行配置与主提交按钮。

Launcher 与 Chat 保持一致的初始输入几何；工具栏文字按钮与图标按钮共享同一基线与热区高度，新增按钮不得撑高外框。

- **新建与切换 Runtime**：Launcher 的工作区 / Runtime 行决定新对话的运行环境，Agent 设置维护后续新对话的默认 Runtime；Chat 顶部会话菜单只读展示当前 Session 的 Runtime。
- **Chat 顶栏「新对话」**：主按钮直接按 Agent 默认配置新建会话，右侧下拉菜单可直选 Runtime 创建。默认开启空白对话；对已发布会话提供一次性分段开关「接续当前会话」，选中后新会话会自动发送首条请求去读取前序会话上下文（该选项仅在本次打开菜单时有效，不跨次记忆）。

## 5. 添加菜单与模型选择器

- `+` 菜单收纳引用文件、Skill、上传文件和定时任务等低频动作；`@` 文件引用与 `/` Skill 菜单使用统一浮层层级与 `shadow-md`。
- 浮层采用 200ms 透明度 + 纵向位移入场，不覆写 Floating UI 的定位 `transform`。
- **模型选择器（`GroupedModelList`）**：
  - 每次打开自动展开当前模型所属供应商并将当前项滚入可视区（不触发外层页面滚动），点击其他供应商切换展开组，再次点击当前展开标题收起全部组且保持菜单打开。
  - 模型名右侧紧跟对号，模态或生效提示排在其后；折叠状态下的当前供应商在标题右侧显示「模型名 ✓」。用缩进表达层级，不显示模型计数与竖线；「跟随默认」单独呈现。
  - 聊天输入框的模型菜单常规高度约 332–448px，列表超出时内部滚动，窗口空间不足时优先自适应窗口高度。
  - 侧向子菜单（如推理强度）单独使用共享 `Popover` 管理层级与防溢出，左右空间均不足时通过 `fallbackAxisSideDirection` 自动转至上下方；悬停与点击均可展开，且点击不误关悬停刚展开的子菜单。
- **「管理自定义模型服务」**：仅在内置 Runtime（Claude Agent SDK、Integrated DSH）的模型菜单底部显示，外部 CLI Runtime 不显示；点击后关闭菜单并打开或聚焦 Settings 的「模型供应商」页。

## 6. Runtime 能力与权限模式

菜单严格按当前 Runtime 实际支持的能力展示：

- Claude Agent SDK（`builtin`）可展示其内置系统指令；
- Integrated DSH 与托管 Codex 在 Chat 中提供原生 `/compact`；
- 用户自管的外部 CLI（Claude Code / Codex / Antigravity）不展示未适配的 SDK 内部指令。

权限模式图标统一使用 `components/icons/` 自绘图标集：

- 只读规划（`plan`）：`EyeIcon`
- 逐项确认 / 请求批准（`default` / `manual` / `suggest` / `approval-required` / `acceptEdits` / `accept-edits`）：`ShieldQuestionIcon`
- 自动编辑（`auto-edit`）：`FileEditIcon`
- 受约束自主执行（`auto` / `full-auto` / `workspace-autonomous`）：`ShieldCheckIcon`
- 拒绝自动提权（`dontAsk`）：`BanIcon`
- 跳过审批（`bypassPermissions` / `fullAgency` / `full-autonomous` / `no-restrictions`）：`LockOpenIcon`
- 未知自定义模式保留 Runtime 自身声明的图标和文案。

`/compact` 与上下文卡片的「智能压缩」统一走当前 Runtime 的压缩入口（Claude Agent SDK 走原生指令，Integrated DSH 和托管 Codex 经 `SessionEngine` 提交控制操作），压缩不产生普通用户气泡。

## 7. Goal 草稿

在 Chat 中输入 `/goal` 后，输入框上方立即展开 Goal 草稿横条，目标正文仍在主输入框编写并随首次发送启动；横条仅保留设置和取消，结束条件、通知等低频项收进二级设置，不弹完整大表单打断输入。

## 8. 提交与失败恢复

- 空输入不提交；输入法组词期间按 Enter 不误触发发送。
- 连续录入场景提交成功后保持焦点；提交失败完整保留正文、附件、工作区和配置，在当前输入区域提示错误并提供重试。
- 发起新会话或 Record 后立即给出 Tab 或页面切换反馈，不在旧页面静默卡等后台完成；当前画面已直接呈现结果时不重复弹 Toast。
