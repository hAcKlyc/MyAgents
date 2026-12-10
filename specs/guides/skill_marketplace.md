# 从远程或本地来源安装 Skill

MyAgents 支持从 GitHub 链接、`npx skills add` 命令、HTTPS zip 或本地来源安装 Skill。安装结果始终是 MyAgents 管理目录中的实体副本，不会依赖或改写本地源码目录。

## GUI 操作

**设置 → 技能 → 新建 → 从链接导入**

在弹出的对话框中粘贴任意一种形式：

```
foo/bar
https://github.com/anthropics/skills
https://github.com/vercel-labs/skills/tree/main/skills/react-best-practices
foo/bar@baz
npx skills add foo/bar --skill baz
https://example.com/x.zip
```

点击 **解析并预览** — MyAgents 会：

1. 解析链接，抽出 GitHub 仓库坐标
2. 从 `codeload.github.com` 下载 zip（默认分支 `main` → `master` 自动回退）
3. 解包到内存，扫描所有 `SKILL.md`
4. 根据候选和目标目录决定直接安装或显示确认：

| 模式 | 触发条件 | 交互 |
|------|---------|------|
| **直接安装** | 仓库只有单个 skill 且无同名冲突 | 一步到位，无需确认 |
| **Claude Plugins 插件选择** | `.claude-plugin/marketplace.json` 中存在指向仓库内可安装技能的插件条目 | 选择合集，再勾选要装的 skill |
| **多 skill 选择** | 仓库含多个 `SKILL.md` 且没指定子路径 | 列出所有候选，用户勾选要装的 |
| **冲突确认** | 目标文件夹已存在 | 让用户决定覆盖或取消 |

## CLI 操作

```bash
# 列出已安装
myagents skill list

# 从 GitHub 链接安装
myagents skill add foo/bar
myagents skill add https://github.com/vercel-labs/skills/tree/main/skills/react-best-practices
myagents skill add foo/bar --skill baz
myagents skill add "npx skills add foo/bar --skill baz"     # 整条 npx 命令照抄

# 从本地来源安装（目录、.zip、.skill）
myagents skill add ./private-skill
myagents skill add ../packages/private-skill --scope project
myagents skill add /absolute/path/private.skill
myagents skill add file:///absolute/path/private-skill

# 从 Claude Plugins 市场安装某个插件合集
myagents skill add anthropics/skills --plugin document-skills
myagents skill add anthropics/skills --plugin example-skills

# 装到当前工作区而非全局
myagents skill add foo/bar --scope project

# 覆盖已存在的同名技能
myagents skill add foo/bar --force

# 只验证不落盘
myagents skill add foo/bar --dry-run

# 其他管理命令
myagents skill info my-skill
myagents skill remove my-skill
myagents skill enable my-skill
myagents skill disable my-skill

# 预览可导入的 ~/.claude/skills 技能，再显式导入
myagents skill sync
myagents skill sync --apply
```

## 支持的市场

| 市场 | 形态 | 如何在 MyAgents 使用 |
|------|------|---------------------|
| [Anthropic 官方 skills 仓](https://github.com/anthropics/skills) | `.claude-plugin/marketplace.json` | `myagents skill add anthropics/skills --plugin document-skills` |
| [Anthropic 官方 plugins 目录](https://github.com/anthropics/claude-plugins-official) | 同上 | 粘 URL，按提示选插件合集 |
| [Vercel `skills.sh`](https://skills.sh) / [vercel-labs/skills](https://github.com/vercel-labs/skills) | 标准 GitHub 仓库 | 粘 URL 或 `owner/repo` 直接装 |
| [SkillsMP](https://skillsmp.com) | 聚合站（底层指向 GitHub） | 在站上拿到源仓库 URL 后粘给 MyAgents |
| 任意 GitHub 仓库 | 含 `SKILL.md` 即可 | 直接粘链接 |

## 安全约束

| 限制 | 值 | 原因 |
|------|-----|------|
| 下载包 / 来源树总大小 | 50 MiB | 防止超大来源阻塞服务 |
| 单文件大小 | 5 MiB | 限制解包与复制时的内存占用 |
| 文件总数 | 2000 | 防止 zip bomb |
| 下载超时 | 每个候选 ZIP 10 分钟 | 兼顾代理网络并有界中断 |
| Zip-Slip / archive symlink | 拒绝 | 压缩包不能越界或注入链接 |
| 本地 symlink / junction | source root 与树内条目均拒绝 | 安装实体副本，不跟随边界外路径 |

GitHub 下载使用 MyAgents 的通用代理基线；任意 HTTPS zip 使用逐跳 SSRF 校验和 DNS pinning。国内用户遇到 GitHub 访问不稳时，可在设置 → 通用 → 代理中配置代理。

本地相对路径必须显式写成 `./...` 或 `../...`，由 CLI 按当前终端目录解析。`foo/bar` 始终是 GitHub `owner/repo` 简写。

粘贴 `npx skills add` 时，MyAgents 自行解析来源和 `--skill`，安装范围由当前 GUI 或 `myagents skill add --scope` 决定。Git 仓库坐标仅支持公开 GitHub。来自其他站点的直接下载应使用 HTTPS ZIP。

Skill 内容归属、启停和 `skill sync` 的读写边界见 [CLI 架构](../tech_docs/cli_architecture.md#bundle-authority-与-launcher-收敛)。
