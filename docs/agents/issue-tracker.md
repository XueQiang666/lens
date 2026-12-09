# Issue tracker

## 公开渠道：GitHub Issues

本仓库公开后，缺陷报告、功能请求与讨论走 GitHub Issues（https://github.com/XueQiang666/lens/issues）。提交前先搜是否已有同类；安全类问题**不要**开公开 issue，按 `SECURITY.md` 走私密报告。

Issue 正文请包含：Lens 版本（界面右下角或 `lens --version`）、操作系统、涉及的来源适配器（如 codearts/qoder/dsh）、复现步骤、期望与实际、以及脱敏后的截图或日志片段。任何 token、cookie、数据库文件、含提示词正文的日志都不要贴。

## 本地渠道：`.scratch/`

设计与实现过程中的探索材料放在 `.scratch/<feature-slug>/` 的 Markdown 文件里。该目录**不入版本库**（见 `.gitignore`），只在本机保留。

## 约定

- 每个功能一个目录：`.scratch/<feature-slug>/`
- spec 是 `.scratch/<feature-slug>/spec.md`
- 实现 issues 是每个 ticket 一个文件，位于 `.scratch/<feature-slug>/issues/<NN>-<slug>.md`，从 `01` 开始编号，永远不是单个合并的 tickets 文件
- Triage 状态记录为每个 issue 文件顶部附近的 `Status:` 行（角色字符串见 `triage-labels.md`）
- 评论和对话历史追加到文件底部的 `## Comments` 标题下

## 当技能说“发布到 issue tracker”

公开可讨论的内容 → GitHub Issue。仅本机相关的探索、草稿与一次性分析 → 在 `.scratch/<feature-slug>/` 下创建新文件（如需要则创建目录）。

## 当技能说“获取相关 ticket”

阅读引用路径处的文件，或按编号/链接打开对应的 GitHub Issue。用户通常会直接传递路径或 issue 编号。

## Wayfinding 操作

由 `/wayfinder` 使用。**地图** 是一个文件，每个 ticket 一个 **子** 文件。

- **地图**：`.scratch/<effort>/map.md`（Notes / Decisions-so-far / Fog body）。
- **子 ticket**：`.scratch/<effort>/issues/NN-<slug>.md`，从 `01` 开始编号，body 中包含问题。`Type:` 行记录 ticket 类型（`research`/`prototype`/`grilling`/`task`）；`Status:` 行记录 `claimed`/`resolved`。
- **阻塞**：顶部附近的 `Blocked by: NN, NN` 行。当它列出的每个文件都是 `resolved` 时，ticket 解除阻塞。
- **前沿**：扫描 `.scratch/<effort>/issues/` 寻找开放、未阻塞、未认领的文件；按编号第一个的获胜。
- **认领**：在任何工作之前设置 `Status: claimed` 并保存。
- **解决**：在 `## Answer` 标题下追加答案，设置 `Status: resolved`，然后将上下文指针（gist + 链接）追加到 `map.md` 中地图的 Decisions-so-far。
