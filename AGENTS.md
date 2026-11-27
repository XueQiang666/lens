# AGENTS.md

<!-- keep-one-memory:start -->
<!-- 由 kom wire / kom init 自动维护，请勿在此块内手写内容 -->
- 项目记忆（开工先读）：`.keep-memory/INDEX.md`（定位 / 常用命令 / 术语）与 `.keep-memory/open-loops.md`（进度接力棒，接着上次干）。
- 本项目约定见 `.keep-memory/conventions.md`；历史决策见 `.keep-memory/decisions.md`。
- 查具体条目先检索：`kom search <关键词…>`（条目级、带 id；跨层含日志与归档），比盲读文件快。
- 收尾要写（任务完成 / 会话将结束 / 用户说“先到这”）：用 `kom log "<摘要>" --focus "<下一步>"`（或 `kom focus "<焦点>"`）更新 `.keep-memory/open-loops.md` 与当日 `.keep-memory/log/`；不写等于下次会话从旧水位开始。
- kom 脚本路径见本机全局指令文件（如 ~/.claude/CLAUDE.md）的 keep-one-memory 块；没有 Node 或找不到脚本时，直接读上述 Markdown 记忆即可，不阻塞。
<!-- keep-one-memory:end -->

## 代理技能

### 问题跟踪器

issues 与 spec 存放在 `.scratch/<feature>/` 的本地 Markdown 文件中。详见 `docs/agents/issue-tracker.md`。

### 分诊标签

使用五个默认角色标签：`needs-triage`、`needs-info`、`ready-for-agent`、`ready-for-human`、`wontfix`。详见 `docs/agents/triage-labels.md`。

### 领域文档

采用单上下文布局：根目录 `CONTEXT.md` 与 `docs/adr/` 承载领域术语和决策；探索前阅读相关文件，缺失时静默继续。详见 `docs/agents/domain.md`。
