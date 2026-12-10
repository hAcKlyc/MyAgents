# 从远程或本地来源安装 Skill

MyAgents 支持从 GitHub 链接、`npx skills add` 命令、HTTPS ZIP 或本地路径安装 Skill。安装结果始终是 MyAgents 受管目录中的独立副本，不依赖也不修改本地源码目录。

## GUI 操作

**设置 → 技能 → 新建 → 从链接导入**，粘贴以下任意格式并点击 **解析并预览**：

```text
foo/bar
https://github.com/anthropics/skills
https://github.com/vercel-labs/skills/tree/main/skills/react-best-practices
foo/bar@baz
npx skills add foo/bar --skill baz
https://example.com/x.zip
```

MyAgents 解析仓库坐标后，从 `codeload.github.com` 下载压缩包（默认按 `main` → `master` 回退分支），在内存中解包扫描 `SKILL.md`，再按候选情况决定交互：

| 模式 | 触发条件 | 交互 |
| --- | --- | --- |
| **直接安装** | 仓库仅含单个 Skill 且无同名冲突 | 一步完成，无需确认 |
| **Claude Plugins 插件选择** | `.claude-plugin/marketplace.json` 含指向仓库内可安装技能的插件条目 | 先选合集，再勾选具体 Skill |
| **多 Skill 选择** | 仓库含多个 `SKILL.md` 且未指定子路径 | 列出全部候选供勾选 |
| **冲突确认** | 目标目录已存在 | 由用户选择覆盖或取消 |

## CLI 操作

```bash
# 查看已安装技能
myagents skill list

# 从 GitHub 链接或 npx 命令安装
myagents skill add foo/bar
myagents skill add https://github.com/vercel-labs/skills/tree/main/skills/react-best-practices
myagents skill add foo/bar --skill baz
myagents skill add "npx skills add foo/bar --skill baz"

# 从本地目录、.zip 或 .skill 安装
myagents skill add ./private-skill
myagents skill add ../packages/private-skill --scope project
myagents skill add /absolute/path/private.skill
myagents skill add file:///absolute/path/private-skill

# 从 Claude Plugins 市场安装插件合集
myagents skill add anthropics/skills --plugin document-skills
myagents skill add anthropics/skills --plugin example-skills

# 常用选项：装到当前工作区 / 强制覆盖 / 仅校验不落盘
myagents skill add foo/bar --scope project
myagents skill add foo/bar --force
myagents skill add foo/bar --dry-run

# 管理与同步 ~/.claude/skills
myagents skill info my-skill
myagents skill remove my-skill
myagents skill enable my-skill
myagents skill disable my-skill
myagents skill sync
myagents skill sync --apply
```

## 支持的常见市场

| 来源 | 形态 | 使用方式 |
| --- | --- | --- |
| [Anthropic 官方 skills 仓库](https://github.com/anthropics/skills) | `.claude-plugin/marketplace.json` | `myagents skill add anthropics/skills --plugin document-skills` |
| [Anthropic 官方 plugins 目录](https://github.com/anthropics/claude-plugins-official) | 同上 | 粘贴 URL，按提示选择合集 |
| [Vercel `skills.sh`](https://skills.sh) / [vercel-labs/skills](https://github.com/vercel-labs/skills) | 标准 GitHub 仓库 | 粘贴 URL 或 `owner/repo` |
| [SkillsMP](https://skillsmp.com) | 聚合站（底层指向 GitHub） | 复制源仓库 URL 粘贴至 MyAgents |
| 任意公开 GitHub 仓库 | 含 `SKILL.md` 即可 | 直接粘贴链接 |

## 安全与路径约束

| 限制项 | 规则 | 原因 |
| --- | --- | --- |
| 下载包 / 来源树总大小 | 50 MiB | 防止超大来源阻塞服务 |
| 单文件大小 | 5 MiB | 控制解包与复制内存占用 |
| 文件总数 | 2000 | 防止 zip bomb |
| 下载超时 | 每个候选 ZIP 10 分钟 | 兼顾代理网络并保证有界中断 |
| Zip-Slip / 压缩包符号链接 | 拒绝 | 防止路径越界与链接注入 |
| 本地符号链接 / junction | 根目录与树内条目均拒绝 | 仅安装实体副本，不跟随越界路径 |

- **网络与代理**：GitHub 下载使用 MyAgents 通用代理配置；任意 HTTPS ZIP 启用逐跳 SSRF 校验与 DNS pinning。
- **路径规则**：本地相对路径必须显式写作 `./...` 或 `../...`（按当前终端目录解析），`foo/bar` 始终解析为 GitHub `owner/repo`。
- **来源范围**：粘贴 `npx skills add` 时由 MyAgents 自行解析来源与 `--skill`，安装作用域由当前 GUI 或 `--scope` 决定；Git 坐标仅支持公开 GitHub，其他站点直连下载请使用 HTTPS ZIP。

Skill 内容归属、启停与 `skill sync` 的读写边界见 [CLI 架构](../tech_docs/cli_architecture.md)。
