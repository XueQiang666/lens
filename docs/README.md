# Lens 文档导航

本目录保留既有文件路径，避免破坏门禁、验收证据与历史引用；通过本页、根目录 `CONTEXT.md` 与 `docs/adr/` 建立现行权威层。

## 权威矩阵

| 类别 | 权威入口 | 用途 |
| --- | --- | --- |
| 领域术语 | [CONTEXT.md](../CONTEXT.md) | 项目专有名词的唯一语义来源 |
| 架构决策 | [docs/adr/](adr/) | 难以逆转、有真实取舍的架构与边界决定 |
| 指标与口径 | [01-token-usage-analysis.md](01-token-usage-analysis.md) §6–§7 | 数据模型、token 质量、时序质量、积分与实时口径 |
| 现行缺陷账 | [06-defect-schedule.md](06-defect-schedule.md) | 缺陷编号、修复范围与验收证据；已关闭条目保留作历史证据 |
| 第四阶段排期 | [11-phase4-schedule.md](11-phase4-schedule.md) | M44–M47 现行排期；M42/M43/M48 已取消 |
| 账号与积分路线 | [12-credit-ledger-account-roadmap.md](12-credit-ledger-account-roadmap.md) | M49+ 唯一权威排期；M53 未通过，M54–M56 暂停 |
| 下一迭代可靠性收尾 | [13-reliability-wrap-up-roadmap.md](13-reliability-wrap-up-roadmap.md) | 2026-11-30 → 12-04；恢复向导、妙手真实验收、完整门禁 |
| 客户端界面审查 | [14-ui-review-2026-11-27.md](14-ui-review-2026-11-27.md) | 悬浮框与主界面的 IA、层级、状态反馈、尺寸适配与遮挡冲突；P0–P2 问题账与修复批次 |
| A16/A17 架构迁移 | [plans/2026-12-02-a16-a17-full-migration.md](plans/2026-12-02-a16-a17-full-migration.md) | 文件适配器状态机、ingest 提交单元、实时服务拆分的逐任务方案 |
| 备份外送与跨机合并 | [15-backup-sync-share-roadmap.md](15-backup-sync-share-roadmap.md) | M57–M61：加密外送、事实分片、逐表合并规则、私有仓云端同步与验收门控 |
| 工程技能规范 | [agents/](agents/) | 问题跟踪器、分诊标签、领域文档消费规则 |

## 按任务选择入口

- **改采集或报表口径**：先读 `CONTEXT.md`，再读 `01` §6–§7 和相关 ADR，最后查 `06` 是否已有缺陷编号。
- **做排期或需求**：M49+ 只看 `12`；M44–M47 看 `11`；下一迭代可靠性收尾看 `13`；更早的 `02`、`04`、`05` 是历史基线。
- **排查回归**：先查 `06` 的验收标准，再到 `audit-*`、`restore-drill.md` 找原始证据。
- **改桌面安全边界**：读 [ADR-0003](adr/0003-renderer-zero-network-ipc.md)，不要重新打开已废弃的 `webSecurity:false` 方案。
- **复盘或待办相关改动**：读 [ADR-0004](adr/0004-recap-structural-facts-only.md)，确保正文不落库、状态与审计同事务。
- **改客户端界面或悬浮框**：先读 `14` 的 P0/P1 清单，确认不重新引入已记录的遮挡、静默失败与精度问题。
- **做备份外送 / 多机合并**：读 [15](15-backup-sync-share-roadmap.md) 的 §3 口径与 §四/§五 排期；先过 G1 隐私闸门再动代码，合并只并事实表、游标与凭据不跨机。

## 历史与证据

以下文件保留原路径，用于追溯，不代表当前待办或现行规格：

- `02-roadmap-token-usage.md`：M0–M10 历史排期，已完成。
- `03-direction-assessment.html`、`04-phase2-schedule.html`、`05-decision-brief.html`：2026-11-20 交互快照；Markdown 与后续排期优先。
- `04-phase2-schedule.md`、`05-decision-brief.md`：第二阶段历史基线；开放决策以本文、`11`、`12` 与 ADR 的现行状态为准。
- `10-post-development-analysis.md`：2026-11-23 产品方向快照；记忆中心相关结论已失效。
- `superpowers/plans/`：历史实施计划与执行证据。
- `audit-*`、`restore-drill.md`：不可变验收证据。
- `ui-preview/`：设计预览与截图，不是产品规格。

## 维护规则

1. 排期与需求只维护一份权威 Markdown；HTML 快照不再同步导出。
2. 已完成事项从接力棒移除，结论只留当日日志；文档只保留长期有效的口径、决策与证据指针。
3. 新增难以逆转的架构决定时追加 ADR；普通实现细节留在代码、CHANGELOG 或日志。
4. 发现文档与代码冲突时，先订正权威入口，再更新历史文档的状态说明，不静默覆盖历史。
