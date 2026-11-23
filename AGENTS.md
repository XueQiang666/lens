# AGENTS.md



## 记忆中心

回答以下问题之前，先调用 lens-memory 的 memory_search 工具：
- “之前/上次/历史上我们是怎么做的”
- 决策原因、约定、口径（“为什么这么定”）
- 项目事实（部署方式、配置位置、负责人）

需要记住长期有效的事实（决策、约定、偏好、项目事实）时，用 memory_save：
一条事实一次调用；标题写祈使句（如 “deploy: docker compose 单机”）；
正文带足够上下文能独立成立；不要存聊天记录、密钥、令牌。

任务收尾（会话将结束 / 用户说“先到这”）时更新接力棒：
用 memory_list（kind=relay）找到本项目的接力棒条目（pinned），
memory_update 正文为“焦点 + 下一步”；没有就 memory_save 新建（kind=relay、tags 含 relay、pin 置真）。
接力棒只放进度与下一步；长期事实另走 memory_save，同一事实不双写。
