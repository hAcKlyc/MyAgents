# MyAgents 设计系统

> **状态**：现行有效  
> **适用范围**：macOS / Windows / Linux 桌面客户端  
> **最近核对日期**：2026-12-10

本文定义 MyAgents 的全局设计语言：视觉原则、色彩与字号角色、通用组件、跨页面交互、可访问性、布局及内容呈现。

精确 Token 值、主题列表和组件 API 以代码为准；具体产品页面的交互流程放在 [`specs/design/`](design/)；模块归属、状态机与防回归规范放在 [`specs/ARCHITECTURE.md`](ARCHITECTURE.md) 和 [`specs/tech_docs/`](tech_docs/)。

## 1. 文档分工

| 问题类型 | 查看位置 |
|----------|----------|
| 跨页面通用的视觉与交互原则 | 本文 |
| 某个核心产品面的具体操作流程与状态 | [`specs/design/`](design/) 下对应文档 |
| 模块归属、持久化、并发与恢复机制 | [`specs/ARCHITECTURE.md`](ARCHITECTURE.md) 与 [`specs/tech_docs/`](tech_docs/) |
| Token 数值、组件 Props 与精确样式 | `src/renderer/` 源码与测试 |
| 历史决策动机 | Git 历史、issue 或对应 PRD |

新增设计规则优先提炼可复用的通用原则；仅服务单一功能的交互细则直接写入 `specs/design/` 对应文档。

## 2. 设计原则

MyAgents 面向长时间阅读、持续协作与多任务切换。视觉整体温暖、克制、有纸张层次，但品牌感不绑定于单一浅色调。

- **阅读优先**：AI 回复通常较长，正文节奏、行宽和层级优先于装饰密度。
- **状态真实**：界面只呈现真实状态，运行中、失败、未读和选中互不混用。
- **几何稳定**：异步加载、悬停操作和模式切换不得造成主内容跳动或重排。
- **动作克制**：每个区域只突出一个主动作，低频与高风险操作收进次级菜单。
- **跨平台尊重原生**：产品语义统一，同时尊重各操作系统的窗口按钮、字体渲染、输入法与原生滚动行为。

## 3. 主题与视觉语义

### 3.1 Theme 与明暗模式

`Theme` 是一套完整的视觉语言，`system / light / dark` 是明暗偏好（`AppearanceMode`）。每套主题必须同时提供亮暗两套配色；`system` 仅跟随系统明暗，不产生第三套主题。主题注册清单见 `src/renderer/theme/registry.ts`，技术实现与校验规则见 [主题系统技术规范](tech_docs/theme_system.md)。

业务组件一律使用语义 Token 或 `useResolvedTheme()`，不得：

- 观察 `.dark` 类名自行拼色，或在组件内硬编码亮暗色值；
- 混用强调色（Accent）、主按钮色（Primary CTA）与业务状态色（success/error/warning/info）；
- 允许跨主题自由混搭颜色、字体和背景；
- 借主题覆盖布局结构、业务逻辑或用户原始内容。

### 3.2 颜色角色

具体色值由各主题 CSS 与 `registry-contract.ts` 定义，设计与评审按语义角色使用：

| 角色 | 用途 |
|------|------|
| Ink | `ink` 为主正文；`ink-secondary` 为次级正文；`ink-muted/subtle/faint` 逐级降低视觉权重 |
| Paper | `paper` 为页面底面；`paper-elevated` 为浮起面板；`paper-inset` 为内嵌控件面；`message-user-bg` 为用户消息气泡 |
| Shell | `global-sidebar-bg` 专用于 App Shell 侧栏，不替代普通 Paper 层级 |
| Accent | 链接、焦点态、关键选中、开关启用和进行中状态 |
| Primary | `button-primary-*` 专用于区域主操作按钮，不等同于 Accent |
| Semantic | `success / error / warning / info` 只表达真实业务状态，并配对使用对应前景色 |
| Line | `line / subtle / strong` 表达结构分隔；已用背景层级区分时不额外描边 |

颜色仅作辅助提示，重要状态须同时配合文字或图标；避免靠随意叠加透明度制造新灰阶。

### 3.3 字体与字号

字体角色由主题提供：正文 `--font-body`、展示标题 `--font-display`、代码与终端 `--font-code`，不在组件内手写平台字体栈。基础字阶定义在 `src/renderer/index.css` 的 `@theme`：

| 档位 | Utility | 大小 / 行高 | 主要用途 |
|------|---------|-------------|----------|
| meta | `text-xs` | 12px / 1.45 | 时间、标签、计数、辅助说明、分组标题 |
| ui | `text-sm` | 14px / 1.5 | 按钮、菜单、Tab、文件树、紧凑卡片、默认 Markdown 表格 |
| prose | `text-base` | 16px / 1.7 | 用户消息、聊天输入框、大字号 Markdown 正文、Widget 正文 |
| display | `text-lg/xl/2xl` | 18 / 20 / 22px | 弹窗标题与 Markdown H3 / H2 / H1 |
| stat | `text-3xl` | 28px / 1.2 | 数据指标与页面大标题 |
| brand | `text-brand` | 56px / 1.1 | Launcher 品牌展示 |

约束：

- 新场景归入既有字阶，不新增孤立的 `text-[Npx]`。
- AI 回复与工作区 Markdown 正文**默认使用标准字号 `14px / 1.6`**，用户可在设置切换为**大字号 `16px / 1.7`**（详见 `Markdown.css`）；聊天输入框固定 `16px` 字号与 `26px` 整数行高以稳定自适应测量。
- 紧凑型 Task / Record 流使用 `14px` 正文，但不降低 Launcher 和 Chat 的正文档位。
- Markdown 标准字号标题 H1/H2/H3 为 20/18/16px、H4–H6 为 14px；大字号依次为 22/20/18px、H4–H6 为 16px。
- 模型供应商卡片标题统一 `text-lg font-semibold`（18px / 27px、600），保持单行省略。
- 主题自定义的 Launcher Hero 允许使用经校验的展示字号；中英文混排依赖主题 CJK fallback，代码块不得落入系统宋体。

### 3.4 间距、圆角与阴影

布局基于 4px 网格，结构 Token 定义在 `src/renderer/index.css`：

| Token | 数值 | 常见用途 |
|-------|-----:|----------|
| `--space-0-5` / `--space-1` / `--space-1-5` | 2 / 4 / 6px | 微调、紧凑元素、图标与文字间距 |
| `--space-2` / `--space-3` / `--space-4` | 8 / 12 / 16px | 行距、控件与卡片内边距 |
| `--space-5` / `--space-6` | 20 / 24px | 区块内边距 |
| `--space-8` / `--space-10` / `--space-12` | 32 / 40 / 48px | 页面与大区块分隔 |

圆角与阴影按层级递增：`--radius-sm/md` 用于输入与菜单项，`--radius-lg/xl` 用于卡片和面板，`--radius-full` 用于胶囊标签与圆形按钮；`--shadow-xs/sm` 用于局部悬停，`--shadow-md/lg/xl` 用于菜单、浮层和模态面板。阴影只表达层级高度，不与多余描边或位移动画叠加。

## 4. 通用交互与可访问性

### 4.1 状态反馈

| 状态 | 约定 |
|------|------|
| Hover | 提示可点击，不改变布局宽度，不作为唯一信息入口 |
| Focus | 提供清晰焦点环或边框，键盘与鼠标操作等价 |
| Active / Selected | 仅表达当前选中或按下，不与运行中、未读混用 |
| Disabled | 同步禁用交互与语义，必要时通过相邻文字或 Tip 说明原因 |
| Loading | 保持容器尺寸稳定，可取消或重试时提供明确操作 |
| Success | 当前区域已直接反映结果时不再额外弹 Toast；复制动作优先在原按钮短暂显示“已复制” |
| Error | 保留用户输入与恢复入口，终态错误不被 loading 遮挡 |

Toast 仅用于跨区域或无法在当前画面直接确认的结果。

### 4.2 键盘、焦点与输入法

- 优先使用原生 `<button>`、`<a>`、表单控件，不在 `<button>` 内嵌套子按钮；可点击卡片支持聚焦与 Enter / Space，内部操作按钮阻止事件冒泡。
- 弹窗和浮层打开后焦点移至合理首个控件，按 Escape 关闭并还原焦点到触发按钮；Tab / Menu / Dialog / Tree 使用正确的 ARIA role 和方向键导航。
- 所有文本输入的快捷键及全局键盘监听必须先用 `isImeComposingEvent`（`src/renderer/utils/imeKeyboard.ts`）判断输入法组词状态，避免回车选词误触发发送、保存或关闭。
- Hover 才出现的操作在 `focus-within` 下同样可见；需要保焦点的鼠标按钮使用共享 `retainFocusOnMouseDown`。
- macOS 输入法方向键/功能键异常字符防护遵循 [macOS WebView 输入防护](tech_docs/macos_webview_input_guard.md)，不在单个输入框重复实现过滤。

### 4.3 减少动态效果与几何稳定

- 遵守 `prefers-reduced-motion`：取消非必要动画，功能与信息不依赖动画完成。
- 异步加载使用等高骨架屏或局部占位，避免闪烁跳动；hover/focus 操作层采用绝对定位 + 渐变遮罩，不抢占静态文本宽度。
- 面板收展尽量落在 paint / transform 层；用户主动拖拽侧栏宽度时按帧跟随、不叠缓动动画，松手后保存宽度。
- 用户主动切 Tab、滚动或导航优先于迟到的异步回调，旧请求不能覆盖新状态。

## 5. 通用组件

### 5.1 按钮

- 默认字号 `text-sm`、图标 14–16px；点击热区由按钮尺寸承担，不以小图标尺寸代替。
- 同一区域仅突出一个 Primary；Secondary 用于并列次要动作，Ghost 用于工具栏与行内操作，Danger 仅用于删除及不可逆高风险动作并置尾。
- 消息操作栏、右侧工作区和文件预览工具条共用 `compact-action`（高 32px、宽至少 32px）。
- 纯图标按钮须提供 `aria-label` 等可访问名称，即时提示使用共享 `Tip`，不同时加原生 `title`。

### 5.2 输入与 Composer

- 正文输入默认 16px，高密度设置表单与紧凑列表可用 14px；Placeholder 仅放示例，不替代字段标题与必填提示。
- 文本域自动增高须有上限，超出后内部滚动。
- Chat 发送消息时，气泡或排队条接管完整草稿后在同一次本地更新中清空输入框（正文、附件、上下文），不等待后台回执；若后续发送失败，由失败气泡保留内容供恢复或重试，不得清掉用户新写的内容。

### 5.3 卡片与列表行

设置区块与独立资源卡片使用 `paper-elevated` 与 `radius-lg`；紧凑列表项默认无描边无静态阴影，hover 仅轻提至 `shadow-sm` 且不位移。虚拟列表子项自行负责水平内边距，不在滚动根节点叠 padding 导致溢出。

### 5.4 标签与状态指示

Tag（12px）用于分类、来源或元信息；若列表分组已表达状态，行内不重复贴同义状态 Tag。

运行中、未读与选中分属三个独立维度：**运行中**用 `success` 呼吸点，**未读**用 `Accent` 静态点，**选中**用背景底色或指示线，不复用同一个圆点表示多种含义。

### 5.5 浮层、菜单与遮罩

优先复用以下共享组件：

| 场景 | 共享组件 |
|------|----------|
| 动作菜单 | `components/ui/DropdownMenu.tsx` |
| 表单下拉选择 | `components/CustomSelect.tsx` |
| 悬停提示 | `components/Tip.tsx` |
| 模态遮罩 | `components/OverlayBackdrop.tsx` |
| 界面图标 | `components/icons/`（`AppIcons.tsx`） |
| 文件类型图标 | `components/file-icon/` |

- 共享 `Popover` 首次定位完成前隐藏内容，定位 `transform` 归 Floating UI 独占，动效不覆写该属性；需要移入焦点时在 `onPositioned` 中使用 `preventScroll`。容器高度受 `maxHeight` 与可用视口共同约束，顶部栏预留用 `viewportPadding`。
- 共享 `ContextMenu` 通过 portal 挂载到 `body`（默认 `z-index: 320`），避免被侧栏或预览区裁切，遵循当前 Tab 可见性与统一 close-layer。
- 共享 `Tip` 在悬停或聚焦时展示，触发点击后在捕获阶段立即关闭并保留按钮焦点。
- 模态面板复用 `OverlayBackdrop`，嵌套弹层按 Escape 或点遮罩只关最顶层，隔离底层滚动与点击。

### 5.6 开关、分组标题与 Heartbeat

- Toggle 只用于立即生效的二元开关；需要二次确认或多状态时改用按钮或选择器。
- 分组标题使用 14px semibold；Tab 选中态不得只靠颜色区分。
- Heartbeat 指示器（8px 核心点 + 外圈脉冲）仅反映真实运行中的 AI 或后台任务，空闲与报错均用静态样式。

### 5.7 图标、头像与文案

- **界面图标**：统一使用 `components/icons/` 自绘图标集（ESLint 禁止引入 `lucide-react`）：20 网格、圆头圆角、默认线宽在 16px 下约 1.31px，选中态通过 `--app-icon-tint` 提供淡色填充。缺图标在 `AppIcons.tsx` 按同规格补画。
- **Agent 工作区头像**：统一用 `WorkspaceIcon` 渲染随应用打包的 62 张 128×128 透明 PNG（明暗主题共用，配置只存图标 ID，兼容旧 Phosphor ID 映射）。未设头像的项目工作区默认显示燕麦色文件夹 `project`，Mino 使用闪电图标；新建与设置共用 `WorkspaceIconGrid`。
- **文件图标**：统一使用 `components/file-icon/`，通过 `--file-icon-<tone>` 区分文件类型，不引入第三方品牌 Logo。
- **多语言文案**：界面稳定文案全部纳入 i18n 资源，用户内容、日志原文与上游原始报错不强行翻译；时间、数量和调度摘要使用 locale-aware 格式化，容器预留伸缩或截断空间。

## 6. 布局、滚动与响应式

`--breakpoint-mobile: 640px` 是共享窄窗断点。窗口变窄时按优先级退让：先压缩弹性留白，再将次级面板转为 Sheet / Overlay，最后隐藏次要说明，主内容与主操作始终可达。

App Shell 采用“全局侧栏 + 顶部 Tab”双层导航（详见 [`design/app_shell.md`](design/app_shell.md)）。页面布局遵循：

- 主内容区设置 `min-width: 0`，长标题单行省略，代码块、表格和媒体自行承担横向滚动；
- 单个页面只保留一个主滚动容器，避免嵌套同向滚动竞争；
- 普通 WebView 保持系统原生滚动条与 `scrollbar-gutter: stable`。

## 7. 动效

| Token | 时长 | 用途 |
|-------|-----:|------|
| `--duration-fast` | 150ms | Hover、色彩变化与轻反馈 |
| `--duration-normal` | 200ms | 菜单、浮层、展开与常规切换 |
| `--duration-slow` | 300ms | 大面板与页面级过渡（谨慎使用） |

默认缓动为 `ease-out`。菜单用透明度 + 小幅纵向位移入场，不用 `scale` 干扰 Floating UI 定位；列表不逐项 stagger，长任务以真实状态变化体现进度。

## 8. AI 内容与长文本

### 8.1 消息层级

- AI 回复直接融入阅读流，不套聊天气泡边框；用户消息使用无边框圆角气泡（`message-user-bg`）。
- 用户气泡仅识别显式 `# ` ATX 标题，正文紧跟 `---` 时渲染分割线而不提升为 Setext 标题；AI 回复与文档预览保留标准 Markdown 语法。
- 阅读正文默认 `14px / 1.6`（大字号 `16px / 1.7`），宽屏通过留白控制舒适行宽。
- Rewind / Fork 等消息级操作只在 hover / focus 显现，生成过程中隐藏。

### 8.2 工具调用、思考过程与权限确认

- 工具调用以紧凑状态行或可展开块展示名称、参数、输出与报错，终态错误提供重试或诊断入口。
- 思考过程（Thinking）默认折叠，显示摘要与耗时，视觉层级弱于最终回答。
- 权限确认块突出请求动作、影响范围与允许/拒绝按钮，与普通工具输出明显区分。

### 8.3 Markdown、代码与表格

工作区 Markdown 编辑器的源码同步、保存与实时预览机制见 [Markdown 编辑器技术文档](tech_docs/workspace_markdown_editor.md)，具体像素间距与字阶定义以 `src/renderer/components/Markdown.css` 为准。通用视觉规则如下：

- 正文、列表、引用和表格正文使用 `--font-weight-prose`（500），标题、加粗和表头使用 `--font-weight-emphasis`（700），仅作用于 Markdown 内容区；多行代码、公式和工具栏维持常规字重。
- 行内代码使用代码底色与 `--font-code`，多行代码块配语言标题栏、复制按钮与独立横向滚动。
- 表格按内容自适应列宽并对长单元格设可读上限，超宽时容器内横向滚动；顶层宽表格在宽面板下可借用左右留白而不撑宽正文；悬停或聚焦显示复制（HTML + TSV）与导出 XLSX 按钮，复制成功后在原按钮短暂显示“已复制表格”。
- Markdown 链接使用 Accent 色且无常驻下划线，文件链接附 `FileIcon`，网页链接附链接图标；悬停与右键复制保留原始路径或 URL，点击时再解析打开。
- `mark`、`kbd`、`details/summary` 和脚注沿用语义 Token 并保留原生键盘语义；图片等比缩放且不超出容器宽度。

### 8.4 流式输出、恢复与空态

- 流式输出采用平稳尾部淡化，不加跳动光标；已有 Session 恢复期间保持最终排版结构，不先闪现原始 Markdown。
- 空态给出明确下一步提示，不把“加载中”误显示为“无内容”；局部失败留在对应区域重试，不拖垮整个窗口。

## 9. 跨平台原则

- macOS 使用原生红绿灯，Windows 使用原生窗口按钮，布局为各自安全区留白。
- 依赖系统字体与主题 fallback，不强制下载远程字体。
- macOS / Linux 保持原生滚动体验；Windows WebView2 行为边界见 [`tech_docs/windows_platform.md`](tech_docs/windows_platform.md)。
- 系统权限不足时直接给出系统设置入口与重试按钮，不把权限问题伪装成模型或网络错误；不支持的能力明确降级提示。

## 10. 相关文档索引

### 10.1 功能交互规范

| 产品面 | 交互文档 |
|--------|----------|
| 全局侧栏、顶部 Tab、Agent 助理主对话、工作区树、Team AI、设置 | [`design/app_shell.md`](design/app_shell.md) |
| Launcher、对话/记录模式、共享 Composer 与运行环境菜单 | [`design/launcher_and_composer.md`](design/launcher_and_composer.md) |
| Task 创建、列表、详情、评论与结果通知 | [`design/task_center.md`](design/task_center.md) |
| Record 列表、录音、播放、转写、说话人、现场笔记与 AI 讨论 | [`design/records_and_recording.md`](design/records_and_recording.md) |

### 10.2 相关技术文档

| 领域 | 技术文档 |
|------|----------|
| 主题包与校验机制 | [`tech_docs/theme_system.md`](tech_docs/theme_system.md) |
| Task 存储、调度与通知投递 | [`tech_docs/task_center.md`](tech_docs/task_center.md) |
| 录音、语音转写与 Media Worker | [`tech_docs/recording_and_speech_recognition.md`](tech_docs/recording_and_speech_recognition.md) |
| Chat 滚动与窗口呈现 | [`tech_docs/chat_scroll_presentation_lifecycle.md`](tech_docs/chat_scroll_presentation_lifecycle.md) |
| 搜索与虚拟列表 | [`tech_docs/search_architecture.md`](tech_docs/search_architecture.md) |
| 国际化 | [`tech_docs/i18n_architecture.md`](tech_docs/i18n_architecture.md) |
