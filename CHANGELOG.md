# Changelog

## 0.1.9 — 2026-11-19

修复 M6 悬浮框无法连接采集器的硬伤（把项目跑起来时暴露）。

- `desktop/preload.mjs` → `desktop/preload.cjs`：preload 改 CommonJS（`require('electron')`）。原 ESM `.mjs` 在 Electron 沙箱渲染端按 CommonJS 加载，`import` 报 SyntaxError，`window.lens` 未暴露，renderer 取 `getPort` 抛 TypeError，SSE 从不连接——悬浮框此前从未真正显示数据。
- `desktop/main.mjs`：两处 preload 路径指向 `.cjs`；主窗口 webPreferences 加 `webSecurity:false`，让 file:// 渲染端跨源连 127.0.0.1 采集器；服务端保持无 CORS 头（外部网站读不到本机用量，比开 `ACAO:*` 更保隐私）。
- 验证：修复后 SSE clients:1、渲染端日志无 preload/getPort 错、32 单测仍绿；真实库采集 43,774 条，serve + 悬浮框实时显示今日用量。
- 待办（已登记）：verify:m6 补 live 连接断言防回归；`webSecurity:false` → 主进程 IPC 桥接硬化（去 dev 安全警告）。

## 0.1.8 — 2026-11-19

M7 事后多维查询与报表。

- `src/report/stats.mjs`：nearest-rank 分位数（P50/P90，`Math.ceil(p/100×n)` 取秩）、`summarize`（count/avg/p50/p90）、`ratio`（分母 0 或非有限返回 null）、`weekStart`（ISO 周一为周首）、`monthKey`；纯函数，报表与验收共用同一口径。
- `src/cli.mjs` `report` 扩展为十种 kind：daily / weekly / monthly（按本地日聚合后再按周/月桶合并）、source / model / project / session / agent（维度分组）、reconcile（按源对账 + 质量分布）、latency（首字/输出速率/响应时长的均值与 P50/P90、缓存命中率、错误率、估算占比）。
- 口径分列：source 报表每行带 `estimated_ratio`，summary 给 `totalRequests / estimatedRequests / estimatedRatio`，`crossSourceTokenSum=null`（跨源 token 不直接加总，只报估算占比）；latency 的 `cache_hit_rate = sum(cache_read)/sum(input)`。
- 输出：`--format md` 渲染 Markdown 表格（`mdTable`/`outputReport`）；`--json` 字段名稳定（requests/input_tokens/cache_read_tokens/output_tokens/total_tokens/credits）。
- 过滤：`buildFilters` 新增 `--quality`（token_quality）与 `--timing-quality`（timing_quality），可按口径筛选事件。
- 测试：`test/report.test.mjs` 覆盖 nearest-rank 分位数 / ratio 守卫 / weekStart / monthKey / 跨零点本地日归属 / source summary（crossSourceTokenSum=null）/ latency 分位数 / monthly 周期 / Markdown 输出。
- `scripts/verify-m7.mjs`：独立复算（不导入 stats）真实源全量入库后核对——来源求和等于总数 / 跨源估算占比 / 口径标签（qoder estimated+approx，workbuddy+zcode recorded+exact）/ 分位数与缓存命中率 / WorkBuddy output_tps 公式 / reconcile 匹配 SQL / 会话与项目下钻条数一致 / JSON 字段稳定，8 项检查。
- 修复：验收脚本临时目录清理在 Windows 的 EPERM 改为非致命（try/catch，残留临时目录无害）；`cli` 助手 spawnSync maxBuffer 提到 256MB（工具可合法输出数万行 JSON）；M7-7 下钻改为最小会话 + 项目（贴合“下钻到请求级明细”，避免整源数万行输出）。

## 0.1.7 — 2026-11-19

M6 Electron 悬浮框与设置。

> 版本线重置：此前 0.2.0–0.6.0 是里程碑内部临时编号。正式版本自 0.1.7 起仅升 patch；升 minor / major 须用户明确命令。

- `desktop/main.mjs`：无边框 / 透明 / 置顶（screen-saver 级）/ 不抢焦点（focusable:false）/ 跳过任务栏的悬浮窗；托盘菜单（显示隐藏 / 设置 / 切换点击穿透 / 退出）；点击穿透默认开、可切换（setIgnoreMouseEvents forward）；窗口关闭不退出（托盘常驻）。
- `desktop/settings.mjs`：设置持久化到 `LENS_HOME/desktop-settings.json`；开机自启默认关，仅应用用户持久化选择（app.setLoginItemSettings）。
- `desktop/renderer/`：悬浮界面连本地 `/snapshot` 与 SSE `/events`，显示最近请求（首字 / 速率 / 时长 / 输入输出）、今日累计（按来源分列，Qoder 标“估”）、活跃会话；空闲 5 分钟清空最近请求；所有动态字符串经 HTML 转义，只显示数字与模型名，不显示正文；设置面板含自启与穿透开关。
- 采集器与界面分离：界面只连独立运行的 `serve`，不 import collector；界面崩溃 / 关闭不影响入库。
- Electron 45 作为 devDependency；采集器仍零第三方运行时依赖。`package.json` main 指向 desktop/main.mjs，新增 `desktop` 脚本。
- 测试：`test/desktop.test.mjs` 设置默认与持久化；`scripts/verify-m6.mjs` 启动 Electron 捕获 ready 诊断（窗口属性 / 自启默认关）+ 渲染无正文 / 进程分离静态检查，5 项自动化检查；透明渲染 / 穿透手感 / 不抢焦点 / 多屏 DPI 列为手工验证项。

## 0.5.0 — 2026-11-19

M5 实时层。

- `src/realtime/ring-buffer.mjs`：内存最近窗口（默认 500 条），单调 seq 作 SSE event id；全量历史仍以 SQLite 为准。
- `src/realtime/collector.mjs`：常驻采集器，定时轮询各启用适配器增量入库 + 推送 ring / SSE；有新事件走活跃间隔（默认 1s）、空闲降频（默认 5s）；单源 try/catch 隔离并记 `ingest_run` 错误；游标持久化，重启不重复入库；stop 等待在途 tick 完成再关库，避免写已关闭连接。
- `src/realtime/aggregate.mjs`：今日总量 / 活跃会话（最近 5 分钟）/ 最近请求 / 快照，全部从 SQLite 计算，保证与 `report`/`query` 同区间一致。
- `src/realtime/server.mjs`：`node:http` 本地服务，绑定 127.0.0.1；`/events` SSE 推送 + `Last-Event-ID` 补发最近 50 条 + 15s 心跳；`/snapshot` 实时聚合；`/health`。
- `store/events.insertEvents` 返回 `insertedEvents`（仅新插入行），采集器只把真正新增的事件推入实时流，重复入库不重推。
- CLI 新增 `serve` 命令（`--port` / `--interval` / `--idle-interval` / `--buffer` / `--source`），SIGINT/SIGTERM 优雅停。
- 测试：`test/realtime.test.mjs` 覆盖 ring / 聚合 / 采集器增量与单源隔离 / 重启恢复；`scripts/verify-m5.mjs` 端到端 SSE 计时（201ms）/ 字段一致 / 断线补发 / 聚合对账 / 重启恢复 / 单源隔离 / 空闲只读，7 项检查。
- 修复：ring push 的 seq 简写引用错误；采集器 stop 与在途 tick 的关库时序；测试临时目录清理在 Windows 的 EPERM 重试。

## 0.4.0 — 2026-11-19

M3 Qoder CN 适配器。

- `src/qoder/`：从 token-panel 迁移同口径核心——`estimate.mjs`（ASCII/4 + CJK/1.6 启发式估算与文本抽取）、`scan.mjs`（projects 递归扫描，跳过 node_modules/.git/canvases/memory）、`parse.mjs`（parentUuid 链式片段合并，链尾 usage 产请求记录，输入快照 + 输出累计）、`models.mjs`（本地模型目录缓存 + 静态回退真名映射）、`calibration.mjs`（按模型桶级学习因子，阈值 estIn≥2000 / estOut≥500，clamp 0.5–2，扩展 sample_count）。
- `parse.mjs` 时序扩展：记录链首 assistant 时间戳与触发提问时间戳，派生近似首字（提问→链首）与响应时长（链首→链尾），`timing_quality=approx`。
- `src/adapters/qoder.mjs`：文件 offset 增量 + 滚动状态游标；`input/output` 取校准后估算，`token_quality=estimated`，积分真实单列（`credit_unit=qoder-credit`），不混 recorded 缓存子集；校准因子变化或文件轮转触发全量重建（DELETE + 重扫），保证历史事件口径与最新因子一致。
- `src/store/calibration.mjs`：校准因子落 `calibration` 表（model_raw / direction / factor / sample_count / sample_tokens / version）。
- CLI `ingest` 审计行新增 `rebuild`、`calibration_written`；rebuild 时按源清理旧事件。
- 测试：`test/qoder.test.mjs` 覆盖估算 / 链合并 / 校准阈值 / 近似时序 / 增量幂等 / 轮转重建。
- `scripts/verify-m3.mjs`：与 token-panel `index.json` 快照按 id 交集全量对账（逐事件校准估算 / 总量 / 因子 / sample_count / 质量标记）+ 合成副本时序复算 / 增量 / 重建，11 项检查。

## 0.3.0 — 2026-11-19

M2 ZCode 适配器。

- `src/adapters/zcode.mjs`：只读打开 `db.sqlite`（`DatabaseSync` readOnly，每次采集开闭连接），查询 `model_usage` 并 LEFT JOIN `session` 取 `project_id` / `directory` 形成项目维度；不取会话标题，避免落入用户输入片段。
- 增量水位 `completed_at`（毫秒 epoch）：`>= watermark` 重读边界毫秒，靠 `(source, event_id)` 唯一去重，避免同毫秒后续插入被漏；`completed_at IS NULL` 的未完成行不采，计入 `coverage.nullCompleted`。
- `event_id = logical_request_id:attempt_index`（实测唯一）；`input_tokens` 含缓存，`cache_read_input_tokens` / `cache_creation_input_tokens` / `reasoning_tokens` 单列；`total_tokens` 取 `computed_total_tokens`（实测 = input + output）。
- 时序 `time_to_first_token_ms → ttft`、`duration_ms → duration`，派生 `generation_ms` 与 `output_tps`；`token_quality=recorded`、`timing_quality=exact`；`agent_role` 映射 `query_source`（main_turn / subagent / compact / session_title）。
- `turn_usage` 只用于轮级总量交叉校验，不写事件表；不采 `model-io-*.jsonl` 避免重复。
- 测试：`test/zcode.test.mjs` 合成 sqlite 覆盖 discover / 字段映射 / 水位增量 / 幂等去重 / null-completed 排除。
- `scripts/verify-m2.mjs`：独立复算真实库（不导入适配器）全量逐事件 / 按日 / 按会话 / 按 query_source 对账 + token 总量 / 缓存子集 / 轮级交叉 / 源文件 mtime 不变，11 项检查。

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
