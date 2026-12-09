# AGENTS.md

## 项目记忆（仅本机）

本仓库的进度接力与决策记录放在 `.keep-memory/`，该目录**不入版本库**（含本机路径与真实用量数字，只在本地保留）。开工先读 `.keep-memory/INDEX.md` 与 `.keep-memory/open-loops.md`；目录不存在时说明不是开发机，直接读 `CONTEXT.md`、`docs/` 与 `CHANGELOG.md` 即可，不阻塞。

公开信息以仓库内文件为准：术语见 `CONTEXT.md`，决策见 `docs/adr/`，规格与证据见 `docs/`（权威入口 `docs/README.md`），变更见 `CHANGELOG.md`。

## 代理技能

### 问题跟踪器

公开仓库用 GitHub Issues。本地探索与一次性分析放在 `.scratch/<feature>/` 的 Markdown 文件里，该目录同样不入版本库。详见 `docs/agents/issue-tracker.md`。

### 分诊标签

使用五个默认角色标签：`needs-triage`、`needs-info`、`ready-for-agent`、`ready-for-human`、`wontfix`。详见 `docs/agents/triage-labels.md`。

### 领域文档

采用单上下文布局：根目录 `CONTEXT.md` 与 `docs/adr/` 承载领域术语和决策；探索前阅读相关文件，缺失时静默继续。详见 `docs/agents/domain.md`。
