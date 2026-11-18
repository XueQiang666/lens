# Changelog

## 0.2.0 — 2026-11-19

M1 WorkBuddy 日志适配器。

- `src/adapters/workbuddy.mjs`：递归扫描 `logs/**/*.log`，按文件字节 offset 增量 tail，只解析含 `qua.end` 的请求指标行；`qua.start` 仅用于覆盖度审计。
- `event_id` 用每次模型调用唯一的 `message_id`（实测修正：轮级 `conversation_request_id` 会对应多次调用，不能作唯一键）；缺省时回退 `conversation_request_id:lineNo` 或 `relPath:lineNo`。
- 字段映射：`prompt_tokens→input`、`completion_tokens→output`、`total_cost_ms→duration`、`ttft_ms→ttft`，派生 `generation_ms` 与 `output_tps`；`think/text_total_tokens`、`text/think_first_cost_ms`、`sse_connect_cost_ms`、`interval_*` 分片统计一并落库；`token_quality=recorded`、`timing_quality=exact`。
- 本地时间前缀 `[YYYY/MM/DD HH:mm:ss.SSS]` 经 `wallTimeToUtc` 转 UTC（`src/time.mjs` 新增）。
- 日志轮转（size < offset）自动重扫，`deleteEventsByRawRefPrefix` 按 `raw_ref` 前缀清理旧事件（用 `substr` 精确匹配，避免文件名通配）；坏 JSON 行计数 `rows_bad` 不中断批次。
- 覆盖度审计：报告 `qua.start` 与 `qua.end` 的唯一 id 差额 `missingEndIds`，不静默吞掉未完成请求。
- CLI `ingest` 审计行新增 `rows_removed`、`rotated_files`、`coverage`。
- 测试：`test/workbuddy.test.mjs` 合成日志覆盖增量 / 坏行 / 轮转 / 覆盖度 / 字段映射（临时目录，不触真实日志）。
- `scripts/verify-m1.mjs`：独立复算真实日志（不导入适配器）逐事件 / 按日 / 按会话对账 + 临时副本增量 / 坏行 / 轮转 / 无正文列验收，12 项检查。

## 0.1.0 — 2026-11-18

M0 数据基座。

- SQLite schema 与幂等迁移：`usage_event`、`session`、`project`、`source_state`、`ingest_run`、`model_price`、`calibration`、`schema_version`；`(source, event_id)` 唯一约束与六个查询索引。
- 事件归一化：必填校验、整数/实数转换、本地自然日派生、`total_tokens` 与 `output_tps` 缺省推导、`INSERT OR IGNORE` 幂等。
- 采集状态与审计：`source_state` 游标、`ingest_run` 记录 `rows_new / rows_dup / rows_bad` 与错误。
- 适配器协议 `defineAdapter(discover / readIncremental / normalize)` 与注册表；提供 fixture 源用于 M0 验收与测试。
- CLI：`init`、`ingest`、`query`、`report`、`status`，支持 `--json`、`--db`、`--config`、时间范围与维度过滤。
- 测试：schema、事件幂等、坏行计数、列白名单、CLI 端到端。
- `scripts/verify-m0.mjs` 按排期五条验收输出可核对证据。
