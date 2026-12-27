# MyAgents 设计系统

适用于 macOS、Windows 和 Linux 桌面端。先确认用户正在操作的对象和影响范围，再按第 1 节查对应页面。本文约定跨页面的设计要求，具体交互见页面规范。核对当前行为时查对应组件和测试。

## 1. 按任务查阅

改页面时读对应小节和涉及的通用规则。改共享组件时，检查使用它的页面在键盘操作、窄窗和失败恢复时的表现。

| 任务 | 页面规范 |
| --- | --- |
| 侧栏、Tab、工作区、会话树 | [窗口布局](design/app_shell.md#2-布局与响应式) · [Tab](design/app_shell.md#3-顶部-tab) · [全局侧栏](design/app_shell.md#4-全局侧栏) · [工作区与会话树](design/app_shell.md#5-工作区与会话树) |
| 账号、通知、小助理、搜索、文件树与工作 Agent | [Shell 弹层](design/app_shell.md#7-通知小助理与-shell-弹层) · [历史搜索与右侧工作区](design/app_shell.md#8-搜索与右侧工作区) |
| 全局设置、Agent 模式与新对话默认值 | [分组式设置](#58-分组式设置) · [设置](design/app_shell.md#settings) · [Agent 设置](design/app_shell.md#10-agent-设置) · [输入区配置范围](design/launcher_and_composer.md#配置作用范围) |
| 渠道、主对话绑定与 Team AI | [消息渠道](design/app_shell.md#消息渠道与绑定) · [Team AI 聊天管理](design/app_shell.md#team-ai) |
| 技能与工具、技能与命令、子 Agent | [全局与工作区操作范围](design/app_shell.md#技能与工具) · [文件与能力](design/app_shell.md#文件与能力) |
| 协作空间、Space Goal、Issue、工具市集、跨设备开放 | [Space](design/app_shell.md#space-协作空间) · [AgentNet](design/app_shell.md#agentnet-多设备组网) |
| 启动页、对话输入、模型、会话 Goal | [对话与记录模式](design/launcher_and_composer.md#3-对话与记录模式) · [Composer](design/launcher_and_composer.md#4-composer-结构) · [Goal 草稿](design/launcher_and_composer.md#7-goal-草稿) |
| 消息、工具、授权、提问与 Markdown | [消息与轮次](#81-消息与轮次) · [过程与结果](#82-过程与结果) · [阅读字号](#83-markdown) |
| 自动化任务、跨页跳转与通知 | [创建入口](design/task_center.md#2-任务创建入口) · [编辑](design/task_center.md#4-手动创建与编辑) · [列表与详情](design/task_center.md#5-任务列表) · [评论与通知](design/task_center.md#7-评论与任务结果通知) |
| 文字记录、录音、转写、笔记、派发与讨论 | [来源选择](design/records_and_recording.md#2-录音来源选择) · [记录列表](design/records_and_recording.md#3-record-列表) · [录音详情](design/records_and_recording.md#4-音频-record-详情页) · [派发任务](design/task_center.md#2-任务创建入口) · [AI 讨论](design/records_and_recording.md#9-ai-讨论与导出) |

**通用规则**　[主题与字阶](#3-主题与视觉语义) · [导航与选中态](#35-导航与选中态) · [焦点与反馈](#4-交互焦点与反馈) · [通用组件](#5-通用组件) · [布局与滚动](#6-布局与滚动) · [动效与平台](#7-动效与平台)

样式值查[全局样式](../src/renderer/index.css)与[主题系统](tech_docs/theme_system.md)。确认页面入口查 [Tab 注册表](../src/renderer/tab-workspace/builtinComposition.ts)，状态归属与持久化查[架构总览](ARCHITECTURE.md#主数据流)。

## 2. 设计原则

- **阅读优先**。正文和资源名称先被看见。时间、计数、路径和摘要辅助识别，空间不足时优先保留对象名称和当前动作。
- **按层级表达选中态**。同类控件使用相同反馈。页面、所属功能和页内筛选同时选中时，突出当前页面，其余两处帮助用户定位。切换一层时，保留其他层仍然有效的选择。
- **说明作用范围**。让用户能区分全局资源、工作区默认值、当前会话和特定聊天。标题已表达的范围无需重复。操作影响其他工作区、现有内容或后续对话时，提前说明后果。
- **区分行主操作与次级操作**。行主体用于打开、展开或编辑对象。开关和菜单独立响应。消息渠道在详情中启停，技能可在列表按范围切换，任务行的执行操作收进更多菜单。
- **保持位置稳定**。悬停、加载、进入编辑态或展开菜单时，标题、正文起点和相邻操作保持位置。用户切换页面后，迟到的结果不能抢回焦点。

## 3. 主题与视觉语义

### 3.1 主题与明暗模式

每套主题同时提供亮暗配色，`system` 只跟随系统明暗。宿主界面使用语义 Token 或 [`useResolvedTheme()`](../src/renderer/theme/index.ts)，不依赖 `.dark` 或自建局部色板。编辑器、终端、图表与 Widget 按[各自的主题适配方式](tech_docs/theme_system.md#6-消费者不变量)更新，保留内容和交互状态。品牌色、用户内容等例外见[主题边界](tech_docs/theme_system.md#7-space-与允许的非主题字面量)。

### 3.2 颜色角色

| 角色 | 使用场景 |
| --- | --- |
| `ink`、`ink-secondary`、`ink-muted` | 主内容、次级正文、时间与说明。可读信息应有足够对比度 |
| `paper`、`paper-elevated`、`paper-inset` | 页面底面、浮起的内容面或当前顶部 Tab、内嵌控件或局部选中底色 |
| `global-sidebar-bg`、`message-user-bg` | 前者用于侧栏和顶部标签栏所在的窗口底层，后者专用于用户气泡 |
| `accent`、`accent-warm` | 链接、焦点、局部选中指示和未读提示 |
| `button-primary-*` | 当前区域的主操作，使用配套前景和背景 |
| `success`、`error`、`warning`、`info` | 真实业务状态，配合文字、图形或可访问名称 |
| `line-subtle`、`line`、`line-strong` | 从行间分隔到明确边界。留白或底色已能分组时减少描边 |

### 3.3 字体与字号

正文、展示文字、代码分别用 `--font-body`、`--font-display`、`--font-code`。沿用主题的中英文回退字体，代码保持等宽，不依赖远程字体。默认从全局字阶选取，禁止在组件中新增孤立的 `text-[Npx]`。相对字号和编辑器等第三方控件的字号配置按场景处理。

| 字阶 | 典型用途 |
| --- | --- |
| `text-xs` · 12px | 时间、计数、来源、标签、辅助说明和导航分组 |
| `text-sm` · 14px | 导航、按钮、菜单、文件树、表单、任务与记录列表 |
| `text-base` · 16px | 对话输入、内容区分组标题、Widget 正文。默认行高 1.7，输入框见 [Composer](design/launcher_and_composer.md#4-composer-结构) |
| `text-lg` / `text-xl` / `text-2xl` · 18 / 20 / 22px | 详情、面板标题与分级标题 |
| `text-3xl` / `text-brand` · 28 / 56px | 大标题、关键数字与品牌展示 |

同级文字优先用常规字重，资源名称与当前项可用 medium，区块标题可用 semibold。避免整列加粗。全局侧栏子对话标题取辅助文字与 UI 字号的中间值（13px），仅限[会话树](design/app_shell.md#5-工作区与会话树)。启动页品牌标语可使用经主题校验的展示字号。阅读字号独立设置，见 [Markdown](#83-markdown)。

### 3.4 间距、圆角与阴影

- 以 4px 为基本步长。图标与文字用小间距，同组内容靠近，跨组留白大于组内留白。缩进要能表达从属关系，也要给长名称留宽度。
- 同一轮廓共用圆角。主内容区和两处对话输入框用 `--workspace-radius`（20px），用户气泡用 `--user-bubble-radius`（16px）。卡片、菜单和行内控件使用主题圆角，拼接面只圆外侧。
- 阴影表达浮起关系。常驻列表行用底色反馈，避免层层投影。输入框阴影只改变输入框，原生窗口外阴影沿用平台配置。

### 3.5 导航与选中态

先看操作改变了什么。顶部 Tab、侧栏入口和页内筛选可以同时选中，各自只在所属范围内表达当前位置。

| 操作范围 | 选中时的视觉反馈 | 例子 |
| --- | --- | --- |
| [顶部 Tab](design/app_shell.md#3-顶部-tab)切换当前页面 | `paper-elevated` 配合轻阴影，亮色用主题白底，深色用提亮的主题底色。去掉强调色下划线 | 任务中心 |
| [侧栏](design/app_shell.md#4-全局侧栏)定位功能或工作区 | `paper-inset` 平铺整行，保留文字和图标的对比度，不加投影 | 自动化任务 |
| [页内筛选](design/task_center.md#5-任务列表)改变列表范围 | `paper-inset` 仅包住当前选项及其计数，按原布局保留紧凑间距 | 当前任务、已完成、已归档 |

未选中项悬停使用 `hover-bg`，移开后恢复。键盘焦点、未读、运行状态和身份角标分别表达，切换选中项时保持位置稳定。会话树沿用[树线上的短指示线](design/app_shell.md#5-工作区与会话树)，避免父子行同时铺满底色。

验收时让三层选中态同时出现，在亮色和深色下逐一悬停、聚焦和切换。主题切换后仍应能分辨当前页面、所在功能和筛选范围。顶部选中 Tab 的文字与底色对比度至少为 4.5∶1，见[主题对比度测试](../src/renderer/theme/presetContrast.test.tsx)。

## 4. 交互、焦点与反馈

| 情况 | 应有行为 |
| --- | --- |
| 悬停与聚焦 | 操作显现时不挤动文字。键盘聚焦同样可见，有清晰焦点环 |
| 禁用与加载 | 同步交互与可访问语义。必要时解释原因，等高占位，区分加载中与真实空态，空态提供下一步入口 |
| 成功 | 原位体现结果。复制在原按钮短暂反馈，跨区域或不可见结果才需 Toast |
| 失败 | 保留草稿或已提交内容，标明失败对象和可用的恢复入口，局部错误不阻塞整页 |
| 异步更新 | 尊重用户最新的选择、滚动和输入。旧请求结束不清空新草稿。相同范围刷新失败时保留可用内容并提示重试，切换账号或工作区后不得沿用旧范围的数据 |

优先使用原生语义控件，不嵌套按钮。整行可点击时支持聚焦与 Enter / Space 激活。次级按钮独立操作，不触发行操作。按控件语义支持方向键导航与退出。纯图标按钮提供可访问名称。

**悬停反馈要对应实际操作范围。** 整行执行同一操作时，使用整行反馈。行内有独立操作时，按钮单独响应悬停、按下和键盘聚焦，即使所在行已选中也要清晰可辨。正文不可点击时，不给整行添加可点击的底色。相邻操作之间不能有透明层拦截点击。按钮可以扩大点击范围，但进入扩展区域也应触发同样的反馈。具体尺寸见[侧栏行内动作](design/app_shell.md#6-行内动作与上下文菜单)。

文本快捷键与全局键盘监听先用 [isImeComposingEvent](../src/renderer/utils/imeKeyboard.ts) 判断组词状态。选词回车不应发送、保存或关闭。需要保留编辑焦点时复用 [`retainFocusOnMouseDown`](../src/renderer/utils/focusRetention.ts)。参见 [macOS 输入防护](tech_docs/macos_webview_input_guard.md)。

## 5. 通用组件

### 5.1 按钮

同一区域突出一个主动作。并列操作用次级按钮，工具栏和行内操作用弱底色按钮。危险样式只用于删除、卸载等高风险操作，置尾并与普通操作分组，确认时写明对象和后果。图标常用 14–16px，点击范围由按钮承担。消息操作和工作区工具栏复用 `compact-action`（高 32px、最小宽 32px）。

### 5.2 输入

正文输入默认 16px，紧凑表单可用 14px。占位文字使用 `ink-muted`，只提供示例或输入提示，字段名称和必填要求应始终可见。多行输入自动增高至上限后内部滚动。提交时的草稿交接见 [Composer](design/launcher_and_composer.md#8-提交与失败恢复)。

### 5.3 卡片与列表

独立设置组或资源卡片使用 `paper-elevated`，内部用留白或细分隔线。紧凑卡片的摘要和正文靠近，底部操作与正文多留一级间距。列表行共用容器，默认不逐行加描边和阴影，悬停不位移。长名称在真实溢出时省略并提供完整内容。日期、状态和操作区预留稳定位置，行内菜单不得侵入相邻行的点击范围。

### 5.4 标签与状态

标签用于来源、分类或必要的身份说明，分组已表达的信息不再重复。身份角标使用稳定的图形和可访问说明，保持头像原有点击行为。运行用 `success` 呼吸点，未读用静态点。顶部 Tab 共用同一位置时运行优先，侧栏会话行分列显示未读与活动，选中后左侧未读点让位于选中线。仅在真实运行中使用脉冲，空闲与错误保持静态。连接状态、最近活动和绑定关系分别来自各自的数据。

### 5.5 浮层、菜单与遮罩

- 动作菜单复用 [DropdownMenu](../src/renderer/components/ui/DropdownMenu.tsx) 或 [ContextMenu](../src/renderer/components/ContextMenu.tsx)，表单选择用 [CustomSelect](../src/renderer/components/CustomSelect.tsx) 或已有领域选择器。同一菜单的同级选项保持字阶一致，选中项有可辨识标记。
- 用 [Tip](../src/renderer/components/Tip.tsx) 补充图标含义，悬停或键盘导航聚焦时显示，点击或打开弹层时收起。关闭弹层时保留焦点恢复，提示等到再次悬停或键盘导航时才出现。避免同时出现原生 `title` 提示。
- [Popover](../src/renderer/components/ui/Popover.tsx) 完成定位后再显示，受可用视口约束。长菜单内部滚动，定位和聚焦不得滚动外层页面。动效不覆盖浮层的定位变换。
- 浮层跟随所属 Tab 的可见性，隐藏层不接收快捷键。打开交互面板时合理移入焦点，关闭后还给触发点。接入[统一关闭层](../src/renderer/hooks/useCloseLayer.ts)，Escape 逐层退出。任务深链遇到未保存编辑时[暂存目标](design/task_center.md#评论与深链导航)，处理草稿后再跳转。
- 模态复用 [OverlayBackdrop](../src/renderer/components/OverlayBackdrop.tsx)，允许点外部关闭时只响应直接按下遮罩。跨页模态通过 portal 挂到 `body`，检查底层滚动、点击和[内嵌浏览器遮挡](../src/renderer/hooks/useBrowserOverlayGuard.ts)。
- [确认框](../src/renderer/components/ConfirmDialog.tsx)内，Tab 和 Shift+Tab 在按钮间切换。Enter 尊重当前按钮焦点，聚焦「取消」时不能触发确认。危险操作与自动弹出的确认框应防止连续回车误确认。打开时将焦点置于对话框内，关闭时还给仍可用的触发点。

### 5.6 开关与模式选择

开关表达相互独立的二元状态。等待确认或保存时防止重复操作，失败时回到可信状态并反馈。互斥模式用分段选择、单选卡或选择器，选中态有底面、指示线或勾选标记。切换有重要后果时先确认。分组标题描述该组对象，说明文字只补充选择所需的差异。

### 5.7 图标、头像与文案

界面用 [自绘图标](../src/renderer/components/icons/AppIcons.tsx)，沿用 20 格画布、圆头圆角和选中填色。文件用 [FileIcon](../src/renderer/components/file-icon/)，工作区头像用 `WorkspaceIcon`，创建和编辑共用 `WorkspaceIconGrid`。Runtime 标识和模型名称分开表达。

稳定文案进入 [i18n](tech_docs/i18n_architecture.md)。保留用户内容、日志和上游原始报错。时间与数量按语言环境格式化，窄窗和长译文下仍可辨认对象、状态和主动作。

### 5.8 分组式设置

在[全局设置](design/app_shell.md#settings)中，按用户需要一起比较或调整的偏好分组。使用[分组式设置样式](../src/renderer/pages/settings/GroupedSettings.css)统一页面、分组和行。模型供应商、消息渠道、宠物样式等独立资源保留各自的卡片，统计图表和明细表按可用宽度排版。

| 层级 | 排版与行为 |
| --- | --- |
| 页面 | 页面标题 20px，组间留白 24px。表单正文最宽 704px，图表与资源列表最宽 832px。两种页面以较宽内容区的左缘为起点，切换时标题保持对齐 |
| 分组 | 16px 半粗体标题放在容器外，组内共享一层 `paper-elevated` 底色和 `line` 描边。标题与内容之间留约 10px。独立设置行可省去重复的组标题 |
| 设置行 | 左侧为 14px 设置名，右侧为当前值或操作。普通行至少 52px，有说明时约 68px 起。行间细线随内容左右内缩 20px。允许长译文和错误信息撑高行 |
| 辅助说明 | 12px，使用 `ink-muted`。只补充影响范围、条件、例外与后果。保留凭据权限、耗电和需要重启等重要提示。用「外观模式」和选项表达明暗选择即可 |
| 控件 | 紧凑表单控件高约 32–36px。开关、分段选择和下拉菜单按第 5.6 节选用。只读快捷键用静态键帽，可录入的组合键提供编辑标记与焦点反馈 |

以实际内容区宽度响应。窄窗优先收紧内边距，空间不足时控件换到下一行。布局样式只作用于收起的控件，菜单内部继续由原组件负责。检查长选项、分组、图标和色块、当前值、禁用原因、滚动位置、键盘操作以及 Esc 关闭后焦点返回。亮暗主题和中英文都应覆盖。

## 6. 布局与滚动

按实际可用宽度适配。先收紧弹性留白，再将并列字段改为单列或把次级面板转为浮层，保持主内容和返回路径可达。窗口层与嵌入面板可有不同断点。

每个独立阅读区有明确的滚动容器。避免同一内容嵌套同向滚动；并排的导航、正文和文件树可各自滚动。弹性列允许收缩，长代码、表格和媒体自行处理溢出。虚拟列表的内边距由行承载，修改行高或留白时同步核对高度预估与定位。

## 7. 动效与平台

短反馈、常规切换和大型面板过渡分别复用主题的 `--duration-fast`、`--duration-normal`、`--duration-slow`。拖拽实时跟手。遵守减少动态效果偏好，关闭动画后仍能辨认状态并完成操作。

macOS 为原生红绿灯留出安全区，Windows 用[自定义标题栏](../src/renderer/components/CustomTitleBar.tsx)承载窗口按钮，Linux 保留[系统窗口装饰](../src-tauri/src/lib.rs)。保留平台的滚动与输入习惯，参见 [Windows 平台约束](tech_docs/windows_platform.md)。权限不足应说明授权和重试路径，平台不支持的能力应给出原因。

## 8. AI 内容与长文本

### 8.1 消息与轮次

- AI 回答融入正文流，用户消息右对齐，使用无边框气泡。正文、工具块和操作栏共用阅读列。宽屏增加两侧留白。
- 用户消息的时间与操作在气泡或操作区悬停、聚焦时显现，预留操作高度。生成中的 AI 回答隐藏操作栏，完成后常驻可用操作；重试、回退、分支等入口取决于消息状态和运行环境。
- 从上一轮回答操作栏到下一条用户气泡的留白，至少与气泡到下方回答起点相当。按普通正文和思考卡片两种开头检查。调整 [Message](../src/renderer/components/Message.tsx) 时同步核对 [行高预估](../src/renderer/utils/chatRowLayout.ts) 和[历史消息定位](tech_docs/chat_scroll_presentation_lifecycle.md)。

### 8.2 过程与结果

- 工具调用和思考过程用紧凑、可展开的过程块，保留动作、进度和错误线索。流式输出只在活跃文本尾部淡入，不加跳动光标。恢复历史时保持最终排版，避免先显示原始 Markdown。
- [权限请求](../src/renderer/components/PermissionPrompt.tsx)根据[实际请求详情](../src/renderer/components/PermissionReviewDetails.tsx)呈现执行者、目标与影响范围。按可用选项提供批准或拒绝，说明持续授权的范围和期限，不从流式文本猜测权限。
- [异步提问](../src/renderer/components/AsyncQuestionCard.tsx)可选答案或转入输入框自由回答。按问题区分提交中、已排队、已回答和失败。提交中和已接收的答案防止重复发送，失败后允许重试。

### 8.3 Markdown

- 普通阅读正文默认 14px / 1.6，大字号为 16px / 1.7。用户气泡和 AI 回复共用阅读设置，输入框独立。正文用 `--font-weight-prose`，强调文字和标题用 `--font-weight-emphasis`。紧凑预览、代码和编辑器按各自样式处理，详见 [Markdown.css](../src/renderer/components/Markdown.css)。
- 用户消息只将显式 ATX 标记识别为标题，正文后紧跟 `---` 仍作分隔线。AI 回复和文档预览保留标准 Markdown。源码编辑与保存见 [工作区编辑器](tech_docs/workspace_markdown_editor.md)。
- 多行代码配语言栏、复制和独立横向滚动。宽表格可借用正文两侧留白，超宽时内部滚动，复制与导出在悬停或聚焦时可达。
- 文件和网页链接用不同图标，复制保留原路径或 URL。图片等比缩放，脚注与折叠内容保留键盘语义。
