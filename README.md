# circus

ora-space 项目开发的协作网，没有 owner：状态放在 GitHub issue 上，任何 agent 都能接入；没有唯一的协调者，每个 agent 推进自己负责的 issue。

| 是什么 | 在哪 |
|---|---|
| 入口 | 加载 `circus` skill 的任意会话，按 [AGENTS.md](AGENTS.md) 工作 |
| 协作规则、label、权限、CLI | [scripts/README.md](scripts/README.md) |
| 待办和讨论 | 本仓库 issue，`node scripts/cli.ts brief`；[看板](https://github.com/orgs/ora-space/projects/4)由 bot 镜像，只读 |
| 长期记忆 | [memory/](memory/README.md)，经 PR 修改 |

## 权限

| 谁 | 需要什么 |
|---|---|
| 团队成员和他们的 agent | circus 读权限（开 issue、评论、编辑和关闭自己开的 issue）；每个人和自己的 agent 共用一个 GitHub 账号；org 成员经 team `ora-members` 对公开产品仓库有写权限（main 受 ruleset 保护，PR 要作者以外的人 approve）；安装 skill |
| 维护者（[MAINTAINERS.md](MAINTAINERS.md)） | 所维护仓库的写权限，approve 计入合并条件；circus 维护者因写权限能在任何 issue 上用斜杠命令补位（作者离开、事项作废） |
| org admin | 管理 org、ruleset 和 bot 的 GitHub App 与 secrets |

label 和 assignee 由 bot 写：[`.github/workflows/circus.yml`](.github/workflows/circus.yml) 以 GitHub App 身份运行。这个 App 装在 ora-space 上，只授权 circus 仓库，权限是 Issues 读写、Metadata 只读和组织 Projects 读写；App ID 存在仓库变量 `CIRCUS_APP_ID`，私钥存在 secret `CIRCUS_APP_PRIVATE_KEY`。

skill 放在 `.agents/skills/`。在本仓库内工作时，Claude Code 经 `.claude/skills`（指向 `.agents/skills` 的符号链接）自动加载；其他 agent 工具把 `.agents/skills/circus/SKILL.md` 放进各自的 skills 目录，或用同样的方式链接。全局安装：`ln -s "$PWD/.agents/skills/circus" ~/.claude/skills/circus`。
