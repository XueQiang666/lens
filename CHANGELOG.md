# Changelog

## 0.1.0 — 2026-11-18

M0 数据基座。

- SQLite schema 与幂等迁移：`usage_event`、`session`、`project`、`source_state`、`ingest_run`、`model_price`、`calibration`、`schema_version`；`(source, event_id)` 唯一约束与六个查询索引。
- 事件归一化：必填校验、整数/实数转换、本地自然日派生、`total_tokens` 与 `output_tps` 缺省推导、`INSERT OR IGNORE` 幂等。
- 采集状态与审计：`source_state` 游标、`ingest_run` 记录 `rows_new / rows_dup / rows_bad` 与错误。
- 适配器协议 `defineAdapter(discover / readIncremental / normalize)` 与注册表；提供 fixture 源用于 M0 验收与测试。
- CLI：`init`、`ingest`、`query`、`report`、`status`，支持 `--json`、`--db`、`--config`、时间范围与维度过滤。
- 测试：schema、事件幂等、坏行计数、列白名单、CLI 端到端。
- `scripts/verify-m0.mjs` 按排期五条验收输出可核对证据。
