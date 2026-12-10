# 界面国际化架构（i18n）

本文描述 MyAgents 产品界面的国际化框架。该框架仅覆盖产品 UI 文案与原生界面元素（如托盘菜单）；AI 输出内容、用户工作区文件与日志原文不在翻译范围内。

## 核心模型

语言选择分为两层：

| 概念 | 含义 | 负责模块 / 存储位置 |
|------|------|---------------------|
| `UiLanguage` | 用户配置值：`system` 或显式 locale | `AppConfig.uiLanguage` |
| `SupportedLocale` | 当前实际渲染的 locale | `src/shared/i18n.ts` + `src-tauri/src/i18n.rs` |

`UiLanguage` 持久化在 `~/.myagents/config.json::uiLanguage`。全新安装默认 `system`；老配置缺少该字段时迁移为 `zh-CN`，避免存量用户升级后界面语言突变。

支持的 locale 必须显式列入白名单。新增语言不能只加 JSON 文件，还须同步更新 TypeScript 共享定义、Rust 原生定义、设置页选项、格式化逻辑与测试。

## 文件分工

| 文件 | 职责 |
|------|------|
| `src/shared/i18n.ts` | 前后端共享的 locale 白名单、归一化与回退规则 |
| `src/shared/config-types.ts` | `AppConfig.uiLanguage` 类型与默认值 |
| `src/renderer/i18n/index.ts` | i18next 初始化、namespace 与资源注册 |
| `src/renderer/i18n/locales/<locale>/*.json` | Renderer 文案资源 |
| `src/renderer/i18n/I18nLanguageSync.tsx` | 主窗口语言同步 |
| `src/renderer/i18n/FloatingI18nBootstrap.tsx` | 悬浮球 / 伴随窗口语言初始化 |
| `src/renderer/i18n/format.ts` | 日期、相对时间等按 locale 格式化工具 |
| `src-tauri/src/i18n.rs` | 原生 UI 语言状态、`system` 解析、托盘文案与 Tauri 命令 |
| `src-tauri/src/tray.rs` | 托盘菜单句柄保存与文案刷新 |

Renderer 文案按 namespace 分组，目前包含 `common`、`app`、`settings`、`chat`、`launcher`、`task`。统一 Record 列表、详情页、录音/转写与语音模型资源卡当前复用 `task` namespace；托盘“正在录音...”属于原生文案，维护在 Rust locale 表中。新功能优先复用已有 namespace，形成独立产品模块时再新增。

## 同步链路

### 主窗口

主窗口挂载完整 `ConfigProvider`。用户在设置页切换语言时调用 `updateConfig({ uiLanguage })`：

1. Tauri 环境下 `ConfigProvider` 调用 `cmd_set_ui_language`；
2. Rust 侧持有 `UI_LANGUAGE_MIRROR_LOCK`，先在 `with_config_lock` 内写盘；
3. 写盘成功后刷新托盘菜单，并广播 `ui-language-changed` 事件；
4. `I18nLanguageSync` 收到事件后切换 i18next 语言；
5. `ConfigProvider` 重新读盘同步前端配置状态。

写盘失败时必须保持原子回退：不更新托盘、不广播成功事件、不向设置页返回成功。

### 悬浮球与伴随窗口

悬浮球窗口不挂载完整 `ConfigProvider`，不依赖主窗口 React 状态。`FloatingI18nBootstrap` 启动时直接读取 Rust 原生语言状态，待语言就绪后再渲染子树以防首帧闪烁，后续同步监听 `ui-language-changed`。

### Admin CLI 与外部配置写入

当 Admin CLI 或其他外部入口修改 `uiLanguage` 后，主窗口刷新配置时须调用 `cmd_sync_ui_language_from_config`，触发 Rust 重新读盘、刷新托盘并广播事件，不能仅更新前端状态导致原生托盘停留在旧语言。

## 系统语言解析（System Locale）

`system` 表示跟随操作系统语言。Tauri 环境下以 Rust 解析结果为准（通过 `sys-locale` 与环境变量解析），Renderer 从 `cmd_get_ui_language_state` 与变更事件获取；浏览器开发模式或原生状态尚未就绪时，Renderer 按配置与 `navigator.languages` 计算回退值。禁止在新的前端代码中另写一套系统语言解析，以免主窗口、浮窗与托盘语言不一致。

## 新增语言步骤

以新增 `ja-JP` 为例，必须同步完成以下七项：

1. `src/shared/i18n.ts`：加入 `SUPPORTED_LOCALES` 并补充类型与归一化测试；
2. `src/renderer/i18n/locales/ja-JP/*.json`：补齐全部 namespace，键集合与默认回退语言保持一致；
3. `src/renderer/i18n/index.ts`：导入并注册 `ja-JP` 资源；
4. 设置页语言选择器：补充显示名（如 `common.language.jaJP`）；
5. `src-tauri/src/i18n.rs`：补充 Rust 枚举、serde 映射、系统语言解析、托盘文案表与测试；
6. 格式化工具：核查 `src/renderer/i18n/format.ts`、定时任务自然语言描述与任务中心时间文案是否需要语言分支或 `Intl` locale；
7. 回归测试：覆盖共享归一化、旧配置迁移、前端文案渲染与 Rust 系统语言解析。

仅添加 JSON 文件不完整，因为原生托盘与配置白名单不会自动识别新语言。

## 开发约束

- 新增用户可见文案优先使用 `useTranslation()` 与 locale JSON，已接入 i18n 的页面不得回退到硬编码中文。
- 原生文案仅限无法由 React 渲染的系统 chrome，常规产品界面归属 Renderer JSON。
- Record / 录音 / 语音识别的新文案须保持 `zh-CN` / `en-US` 键集合一致；状态码、CLI 错误码、任务阶段与埋点枚举属于稳定协议值，不做翻译，仅在前端映射为多语言展示文案。
- Tauri 环境下修改 `AppConfig.uiLanguage` 必须走 `ConfigProvider.updateConfig` / `cmd_set_ui_language`，禁止绕过原生配置入口直接写盘。
- 格式化函数应显式接收 locale 或读取 i18next 当前语言；公共工具为兼容旧调用可默认 `zh-CN`，但新调用方须传入当前 locale。
