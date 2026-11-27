# 第一阶段排期与验收：跨智能体用量统计

> 状态：历史第一阶段排期（M0–M10 已完成）。当前排期见 `docs/11-phase4-schedule.md` 与 `docs/12-credit-ledger-account-roadmap.md`；本文保留作基线追溯。
> 目标：实时层（请求结束后秒级）+ 事后层（SQLite 多维度分析）+ 桌面悬浮框。

## 一、总原则

1. **先对账，后统计。** 每个源先证明“采到的条数、总量与源数据一致”，再谈多维度报表。
2. **先精确源，后估算源。** WorkBuddy 与 ZCode 先行；Qoder 第三；Codex 可选。
3. **实时层与事后层共用同一套事件模型和解析器。** 实时事件同时进内存与 SQLite，不维护两套逻辑。
4. **实时是请求结束后的秒级更新，不是逐 token 流式。** 不在第一阶段做网络拦截。
5. **口径不许混。** 报表必须能看出真实记录、近似、本地估算、积分。
6. **采集只读。** 不写任何客户端数据文件；中心库只写 `lens.db`。
7. **每个里程碑完成并自测通过后提交；全量 gate 与推送等明确指令。**

## 二、里程碑总表

| 里程碑 | 内容 | 依赖 | 工作量（人日） | 完成标志 |
|---|---|---|---:|---|
| M0 | 数据基座：schema、适配器协议、CLI 骨架 | 无 | 0.5 | 空库可初始化，重复运行幂等 |
| M1 | WorkBuddy 日志适配器 | M0 | 1.0 | 日志指标行逐字段对账通过 |
| M2 | ZCode 适配器 | M0 | 0.5 | 5,871 条对账通过 |
| M3 | Qoder CN 适配器 | M0 | 1.0 | 36,675 条对账通过 |
| M4 | Codex 适配器（可选） | M0 | 0.5 | 547 条对账通过 |
| M5 | 实时层：事件总线、SSE、活跃会话 | M1、M2 | 1.0 | 请求结束后 2 秒内推送 |
| M6 | 桌面悬浮框与设置 | M5 | 1.5 | 数字与 CLI 一致；置顶/穿透可用；自启开关默认关 |
| M7 | 事后多维查询与报表 | M1–M3 | 1.0 | 维度查询、口径分列、对账可复算 |
| M8 | 完整程序界面：主窗口多维分析 + 实时 | M5、M7 | 1.0 | 界面与 CLI 同口径；三维筛选 + 下钻 + 实时页；live 连接断言 |
| M9 | 小浣熊（office-raccoon）会话适配器 | M0 | 1.0 | 逐请求 usage 与源一致；中断步显式报告；增量/轮转/半行重试 |
| M10 | 数据库备份：一致快照与保留策略 | M0 | 0.5 | 快照自包含且 integrity ok；不覆盖、不误删；WAL 已提交行完整 |

合计约 9.5 人日（含可选的 M4 与 M9）。M4 可单独决定做或不做。

## 三、M0 数据基座

### 范围

- 建立 `lens.db`：`usage_event`、`session`、`project`、`source_state`、`ingest_run`、`model_price`、`calibration`。
- 定义适配器协议：`discover()`、`readIncremental(cursor)`、`normalize(raw)`。
- CLI 骨架：`ingest`、`query`、`report`，支持 `--json`。
- 配置：`lens.config.json`，记录源路径、时区、币种、实时端口。
- schema 版本与迁移入口。

### 验收标准

1. 空目录初始化，所有表、唯一约束、索引存在（用 `sqlite_master` 自报表名与索引名）。
2. 插入两条相同 `(source, event_id)` 的事件，第二条被忽略，总数为 1。
3. 重复运行 `ingest`，`ingest_run.rows_new` 为 0。
4. 查询无结果时退出码为 0。
5. 抽查 10 条事件，`raw_ref` 只指向源文件与行号/主键；库内无消息正文。

## 四、M1 WorkBuddy 日志适配器

### 范围

- 扫描 `~/.workbuddy-ai/logs/<日期>/*.log`，按文件 offset 增量 tail；只解析含 `qua.end` 的行。
- 解析行前缀 `[时间] [Info] [pid] [ModelProvider] [SseMonitor#...] qua.end: {JSON}`，提取 JSON。
- 字段映射：`conversation_id`、`conversation_request_id`、`message_id`、`model`、`agent_name`、`scene`、`finish_reason`、`total_cost_ms`、`sse_connect_cost_ms`、`ttft_ms`、`text_first_cost_ms`、`text_total_cost_ms`、`think_first_cost_ms`、`think_total_cost_ms`、`prompt_tokens`、`completion_tokens`、`total_tokens`、`text_total_tokens`、`think_total_tokens`、分片间隔分布。
- 事件 id 用 `message_id`（单次模型调用唯一）；`conversation_request_id` 是轮级 id，一轮可含多次调用，不能当事件键（2026-11-19 实测修正：7 条 qua.end 行有 7 个唯一 message_id、但只有 6 个轮级 id）。缺失时兜底 `relPath:lineNo`。
- 写 `ttft_ms`、`duration_ms`、`generation_ms`、`output_tps`；`timing_quality=exact`，`token_quality=recorded`。
- 日志轮转/缺失/坏行处理：不崩溃，坏行计数。
- 可选：读取 `~/.workbuddy/workbuddy.db` 的 `session_usage`，只作为会话上下文占比参考，不当作累计 token。

### 验收标准

1. 扫描当前日志目录，文件数与目录一致（写卡时 236 个 `.log`）；入库事件数等于 `qua.end` 行的唯一 `message_id` 数；原始行数与去重差额显式报告，不静默。
2. 对全部 `qua.end` 样本逐条比对：`ttft_ms`、`total_cost_ms`、`prompt_tokens`、`completion_tokens`、`total_tokens` 全部一致（写卡时 7 行 / 7 个唯一 message_id）。
3. 按本地日聚合与日志动态复算一致：请求数、会话数、prompt / completion / total、平均 TTFT、平均时长（写卡时 11-18 为 5 条 / 4 会话 / 98,283 / 1,035 / 99,318 / 2,731ms / 4,269ms，数字会漂移，以同一时刻复算为准）。
4. 会话聚合：按 `conversation_id` 汇总的 token 与请求明细求和一致。
5. 二次运行 `rows_new` 为 0；追加一行日志后 `rows_new` 为 1；再跑一次为 0。
6. 手工构造一行坏 JSON，采集不中断，`rows_bad` 为 1。
7. 覆盖率审计：统计时间窗内 `qua.end` 行数与入库事件数；若存在请求但无 `qua.end`，输出差额，不静默。
8. 不读取日志中的正文内容；入库字段只有指标、模型、会话标识。
9. 日志轮转（文件变小）触发整文件重扫，并删除该文件旧事件；重扫后总数与源一致。

## 五、M2 ZCode 适配器

### 范围

- 只读打开 `~/.zcode/cli/db/db.sqlite`，查询 `model_usage`。
- 增量水位：`completed_at` 最大值；事件 id 用 `logical_request_id` + `attempt_index`。
- 归一化：`input_tokens` 含缓存，`cache_read_input_tokens` 单列；`reasoning_tokens` 单列；`computed_total_tokens` 用于校验。
- 时序：`time_to_first_token_ms`、`duration_ms`、`generation_ms`、`output_tps`；`timing_quality=exact`。
- 记录 `session.directory` 与 `project_id`，形成项目维度。
- 不采 `model-io-sess_*.jsonl`，避免与 DB 重复。

### 验收标准

1. 首次采集后请求数为 `count(*)`（写卡时 5,871，源库持续增长，验收以同一时刻复算为准）；会话数与项目数按源库 distinct 复算（写卡时 23 / 8）。
2. 总量校验：`sum(input_tokens) + sum(output_tokens) = sum(computed_total_tokens)`（写卡时 1,419,380,511）；库内 `total_tokens` 复算一致。
3. 对任意 3 条事件，`cache_read_tokens <= input_tokens`。
4. 按 `query_source` 聚合与源库一致（main_turn 5,602 / subagent 255 / compact 8 / session_title 6）。
5. 时序抽样 3 条：`ttft_ms` 与 `duration_ms` 与源表一致；`output_tps = output_tokens / generation_ms × 1000` 复算一致。
6. 重复运行 `rows_new` 为 0。
7. ZCode 运行期间采集不报锁错误；只读连接在 1 秒内关闭。
8. `turn_usage` 只用于校验，不写事件表；抽样 3 个轮次，轮级总量与请求级求和一致。

## 六、M3 Qoder CN 适配器

### 范围

- 迁移 token-panel 的文件扫描、链式片段合并、估算规则、校准思路。
- 文件游标：`size + mtime + offset`；文件变小视为重写，整文件重扫并删除旧记录。
- 估算与校准：输入按上下文累计、输出按文本估算；按模型学习因子；样本阈值沿用输入 ≥ 2,000、输出 ≥ 500。
- 时序近似：按 `promptId` 分组，记录提问消息到首个 assistant 片段的时间差为首字；链首到链尾为响应时长；`timing_quality=approx`。
- 模型真名映射：优先读 Qoder 本地模型目录缓存，回退静态表。

### 验收标准

1. lens 库内包含 `~/.qoder-cn/token-meter/index.json` 快照的全部请求 id（写卡时 36,675；index.json 是 token-panel 历史快照，JSONL 持续增长，验收以同一时刻独立复算为准）；快照之后新增的请求显式报数。
2. 再次运行 `rows_new` 为 0；`rows_dup` 与现有条数一致。
3. 交集内（index.json 快照 id）校准估算总量与 token-panel `calibratedEstimate` 同口径一致（ASCII/4 + CJK/1.6，因子 clamp 0.5–2，桶级阈值 estIn≥2000 / estOut≥500）；差异为 0 或有明确规则说明，新增请求另计。
4. 校准因子可复算：`group/auto-deepseek-v4-1-flash` 输入/输出因子为 1.662 / 1.233（写卡时，现值以扫描 records 复算为准），且 `sample_count` 落库。
5. 任选 3 个会话，用源 jsonl 手工复算请求数，与库内一致。
6. 追加一条请求后重跑，`rows_new` 为 1；再跑一次为 0。
7. 截断文件后重跑，旧记录被清除并重扫，总数一致。
8. 时序抽样 3 条：首字与时长按消息时间戳复算一致，且标 `timing_quality=approx`、`token_quality=estimated`。
9. 报表中 Qoder 的 token 全部标“估算”，不出现无标记的“真实”。

## 七、M4 Codex 适配器（可选）

### 范围

- 解析 `~/.codex/sessions/**/rollout-*.jsonl` 与 `~/.codex/archived_sessions/*.jsonl`。
- 只用 `token_usage_record`，不用累计型 `token_count`。
- 事件 id 用 `response_id`；按 `session_id` 合并两个目录。
- 时序近似：`task_started` 到首个输出事件的时间差；`timing_quality=approx`。
- 文件 offset 增量；坏行计数。

### 验收标准

1. 请求数 547（写卡时）、会话数 15、扫描文件数 23。
2. 输入、缓存、输出总量与直接解析一致（写卡时 153,328,991 / 138,307,065 / 767,732）。
3. `sessions` 与 `archived_sessions` 同一 `session_id` 不重复。
4. 重复运行 `rows_new` 为 0。
5. 坏行测试：非法 JSON 副本不中断，`rows_bad` 为 1。
6. 不采 `event_msg.token_count`；抽查 3 条与 `token_usage_record` 一致。

## 八、M5 实时层

### 范围

- 采集器常驻进程：文件 tail、SQLite 轮询、事件归一化、SQLite 写入、内存 ring buffer。
- 本地 HTTP 服务 + SSE：推送最近事件与会话聚合。
- 活跃会话识别：最近 5 分钟有事件的会话；按最近请求时间排序。
- 空闲降频：无新增时降低轮询频率；文件 tail 用轻量轮询或监听。
- 断线重连：客户端带 `Last-Event-ID`，补发最近 N 条（默认 50）。
- 实时聚合只保留最近窗口；全量以 SQLite 为准。

### 验收标准

1. 新请求写完后 2 秒内出现在 SSE 流中（WorkBuddy 日志尾部追加后计时）。
2. 同一事件在实时流与 SQLite 中各出现一次，字段一致。
3. 客户端断开 10 秒再重连，能收到断线期间的最近事件，不重复、不丢关键事件。
4. 实时聚合的今日总量与 `report today` 一致（同一时刻）。
5. 空闲 1 分钟 CPU 占用低于 1%；采集器不抢客户端数据文件锁。（CPU 占用未仪器化，验收脚本以空闲降频 + 只读阶段源文件 mtime 不变佐证；上线前补一次实测）
6. 杀掉采集器再启动，从游标恢复，不重复入库。
7. 单源路径失效时，其他源继续采集，`ingest_run` 记录错误。

## 九、M6 桌面悬浮框与设置

### 范围

- Electron 悬浮框（已拍板）：置顶、半透明、可切换点击穿透、不抢焦点。
- 显示：
  - 当前活跃会话：来源、模型、请求数、累计 token。
  - 最近一次请求：首字、输出速率、响应时长、输入/输出 token。
  - 今日累计：按来源分列，Qoder 标“估算”。
  - 状态：请求中计时 / 空闲。
- 只显示数字与模型名，不显示提问内容。
- 托盘图标：显示/隐藏、设置、退出。
- 设置面板：开机自启开关，默认关闭；开关状态持久化，重启后保持；首次安装时提示开启。
- 采集器与界面分离；界面崩溃不影响入库；悬浮框关闭不影响采集器常驻。

### 验收标准

1. 悬浮框置顶、透明、点击穿透可切换；打开时不抢当前窗口焦点。（窗口属性已自动化断言；透明渲染效果、穿透手感、不抢焦点需手工验证）
2. 当前会话、最近请求、今日累计的数字与 CLI 同区间报告一致。
3. 请求进行中显示“请求中 + 已耗时”；请求结束后 2 秒内更新首字、速率、时长。
4. 空闲 5 分钟后显示空闲，不残留上一次请求数字。
5. 页面不显示任何提问或回复正文；只显示来源、模型、数字。
6. 强制结束悬浮框进程，采集器继续运行；重开悬浮框能恢复显示。
7. 多屏/缩放 100% 与 150% 下布局不溢出（至少手工验证一次）。（待手工验证）
8. 开机自启开关：默认关闭；开启后当前用户登录时启动采集器，关闭后移除启动项；重启后状态保持；开发模式与打包模式的差异有说明。

## 十、M7 事后多维查询与报表

### 范围

- 维度：时间（今天/本周/本月/自定义）、来源、模型、项目、会话、代理角色、状态、口径、时序质量。
- 指标：请求数、输入、缓存读、输出、推理、正文、思考、总量、缓存命中率、首字均值/P50/P90、输出速率均值/P50/P90、响应时长均值/P50/P90、积分、费用参考值、错误率、取消率。
- 报表：`report daily|weekly|monthly`、`report source|model|project|session|agent`、`report reconcile`、`report latency`。
- 输出：终端表格、`--json`、Markdown。
- 口径分列：真实记录、近似、本地估算、混合。

### 验收标准

1. 同一区间按来源分组的请求数之和等于总数。
2. Qoder 的 token 全部标“估算”，时序全部标“近似”；ZCode 与 WorkBuddy 标“真实/精确”；Codex 的 token 标“真实”、时序标“近似”。
3. 缓存命中率 = `sum(cache_read) / sum(input)`，用 SQL 直接复算一致。
4. 首字与速率的分位数用同一批数据复算一致；WorkBuddy 的 `output_tps` 与 `completion_tokens × 1000 ÷ generation_ms` 一致。
5. 跨源总表不出现单一“总 token”；若显式加总，必须同时显示估算占比。
6. 对账表按源复算：请求数、输入、缓存、输出、积分与源数据一致。
7. 任选一个项目、一个会话，下钻到请求级明细，条数与聚合值一致。
8. JSON 输出字段名与文档一致，可稳定解析。
9. 时区测试：跨零点请求的本地日归属正确。

## 十一、M8 完整程序界面（主窗口多维分析 + 实时）

### 范围

- 主窗口（普通可聚焦 Electron 窗口，启动即开）：总览 / 时间 / 编辑器 / 模型 / 时延 / 实时六视图；悬浮框保留，托盘可互开。
- 筛选条：时间（今天 / 近 7 天 / 近 30 天 / 全部 / 自定义起止）× 编辑器 × 模型 × 口径；编辑器/模型下拉选项来自 `/api/dimensions`，口径为固定枚举（recorded/estimated/mixed，与 schema 的 token_quality 一致）。自定义日期边界按报告时区墙钟解释（日起点=当地 00:00，日终点=当地 23:59:59.999）。
- 时间视图：日 / 周 / 月粒度切换，请求数 / 总 token / 输入 / 输出 / 积分指标切换，趋势图 + 分期明细表。
- 编辑器 / 模型视图：分组表 + 图表，行点击下钻到请求级明细（聚合摘要 + 最近 200 条）。
- 实时视图：今日累计（分源）、活跃会话、请求流；SSE 秒级推送，打开时用 snapshot 最近窗口预填。
- 服务端只读分析 API：`/api/report`、`/api/query`、`/api/dimensions`，与 CLI 共用 `src/report/engine.mjs`，参数与 CLI flag 同名。
- 零第三方运行时依赖：vanilla JS + 内联 SVG 图表；Electron 仍为 devDep。

### 验收标准

1. serve 启动即带分析 API；`/api/report?kind=source` 与 `report source --json` 及独立 SQL 复算三方一致。
2. 日 / 周 / 月报表请求数求和等于同区间总数。
3. model 报表与独立 SQL group-by 一致（行数、请求数、总量）。
4. 组合筛选（source + model）下钻：明细条数 = 聚合请求数 = SQL 计数。
5. 跨源口径保留：`crossSourceTokenSum=null`，估算占比与 SQL 复算一致；Qoder 标估、时序近似标签不丢。
6. `/api/dimensions` 与 SQL distinct 一致；未知 kind 返回 400，既有端点不受影响。
7. Electron 主窗口创建且渲染端真实连接 serve（SSE clients≥2，无 preload 报错）——防 preload 类回归。
8. 界面只显示数字与模型名，动态字符串全部转义；CSP 仅允许回环连接；无消息正文。
9. 视觉项（多 DPI / 窄屏堆叠）至少手工或截图验证一次：1280×800 五视图截图 + 438px 窄屏堆叠截图；100%/150% DPI 手感仍列手工。

## 十一之二、M9 小浣熊（office-raccoon）适配器

### 范围

- 只读 `~/.office-raccoon/agent/sessions/<哈希目录>/session.jsonl`；目录名是存储哈希，真实会话 id 取首行 `session` 记录。
- 请求识别：`step/start` → `request/header`（模型/provider）→ `assistant/chunk*` → `assistant/message`（带 usage）→ `step/end`。
- token：取 `assistant/message.message.usage` 的 `prompt_tokens / completion_tokens / total_tokens`，`token_quality=recorded`。
- 时序：`step/start` → 首个 `assistant/chunk` 为首字，`step/start` → `assistant/message` 为时长，`timing_quality=approx`。
- 维度：会话 id、`session.cwd` → 项目键（`D--workspace-lens` 风格）、模型真名、`origin=subagent` → `agent_role`。
- 增量：offset tail + size/mtime 快捷判定；半行（`size === -1`）下轮整文件重读去重；文件变小重扫并删除旧事件。
- 覆盖审计：中断 step（有请求头/片段但无 usage）计入 `coverage.skippedNoUsage` 与 `missingUsage`。
- 隐私：JSONL 含正文，只取 usage/模型/标识/时序，正文不入库、不出适配器。

### 验收标准

1. 源内每个 usage 请求 id 均已入库，库内不存在源里没有的 id（活源追加窗口容忍 ≤10 条落后）。
2. 抽样逐条 `input_tokens / output_tokens` 与源 usage 完全一致。
3. `total_tokens = input + output` 全表成立；`token_quality` 全为 recorded、`timing_quality` 全为 approx。
4. 会话 / 项目 / 模型三维度均有数据（distinct 计数 ≥1）。
5. 中断 step 显式报告，且 `steps = stepsWithUsage + missingUsage`。
6. 临时副本：首轮入库 1 条并报 1 个中断步；重跑 rowsNew=0 且源 mtime 不变。
7. 追加 tail 增量入库且标签正确；坏行计 rowsBad 不中断；文件变小触发重扫并清除旧事件。
8. 半行回归：写到一半时不得声称整文件已读（`size=-1`），补全后该请求必须入库。

## 十一之三、M10 数据库备份

### 范围

- `lens backup`：对中心库做事务一致快照，默认落在 `<dataDir>/backups`（与库同域，不放进项目仓库）。
- 快照方式用 SQLite `VACUUM INTO`（WAL 模式下文件拷贝可能得到空库/撕裂库），生成后独立连接校验 `integrity_check` 并统计 `usage_event` 行数，失败即报错。
- 命名 `lens-YYYY-MM-DD-HHmmss.db`；同秒冲突加 `-N` 序号，绝不覆盖既有快照。
- 保留策略 `--keep N`（默认 7，`0` 表示清空快照），只删匹配命名的文件。
- `--list` 按编码时间戳 + 同秒序号排序输出最新在前。

### 验收标准

1. 快照文件可独立只读打开（无 `-wal` 依赖），`integrity_check` 为 ok，行数与返回的 `rows` 一致。
2. 快照聚合值（请求/输入/输出/总量）与同一时刻实时库一致。
3. 保留策略保留最新 N 份，且不删除目录中的非快照文件。
4. 同一秒内两次备份产生两个不同文件，命名均可被列表识别。
5. `--list` 按时间倒序，同秒按序号倒序。
6. WAL 陷阱：写入方保留未 checkpoint 的已提交行时，普通文件拷贝会丢失（或不可读），快照必须完整捕获。
7. 库不存在时报错非零退出，不产出空备份。

## 十二、非功能验收（每个里程碑都适用）

1. **只读源**：采集前后源文件 mtime 不变；不修改 Qoder、ZCode、WorkBuddy、Codex 的数据文件。
2. **幂等**：同一输入重复采集，事件数不变。
3. **失败隔离**：一个源路径失效，其他源照常，`ingest_run` 记录错误。
4. **性能**：无新增时增量采集 < 2 秒；WorkBuddy 日志 tail 延迟 < 1 秒；ZCode 轮询 < 1 秒；Qoder 不触发全量重读。
5. **隐私**：中心库与悬浮框不含消息正文、密钥、完整提示词；无网络请求。
6. **可审计**：每次采集能回答“扫了多少文件、读了多少字节、新增/重复/坏行各多少”。
7. **口径**：所有报表输出带口径标签；估算与近似不冒充真实。
8. **一致性**：实时层与事后层同区间数字一致；悬浮框与 CLI 一致。
9. **自启开关**：默认关闭；开启/关闭幂等；重启后状态保持；不写系统级服务，只用当前用户的启动项。

## 十三、开工前拍板项

| # | 事项 | 推荐 | 备选 |
|---|---|---|---|
| 1 | 技术栈 | Node.js 24 ESM + 内置 `node:sqlite` | Python 3 标准库；或 Node + `better-sqlite3` |
| 2 | 悬浮框 | 已拍板：Electron，采集器独立进程 | 已定，不再比较 |
| 3 | 实时粒度 | 请求结束后秒级更新 | 逐 token 流式（需要网络拦截，第一阶段不做） |
| 4 | WorkBuddy 采集与自启 | 已拍板：常驻采集；开机自启由设置开关控制，默认关 | 手动刷新（会因日志滚动丢历史） |
| 5 | Trae | 已拍板：第一阶段不做 | 另开官方接口调研（需登录态，粒度未知） |
| 6 | Qoder 展示 | 真实/估算分列，积分单列 | 只展示积分；或折算金额（不推荐） |

## 十四、风险与依赖

- **WorkBuddy 日志覆盖未证实**：当前 7 条样本；上线后要做覆盖率审计，差额必须显式报告。
- **WorkBuddy 日志保留约一个月**：采集器常驻；开机自启默认关，用户忘记开启时只能补采未被轮转的部分；设置面板要提示，首次安装时引导开启。
- **Qoder 估算与近似时序**：报表必须标口径，不能与其他源混加。
- **Trae 已拍板第一阶段不做**：加密库不逆向；官方接口调研单独决定。
- **Codex 数据停更**：适配器可选，不阻塞主线。
- **悬浮框常驻成本**：空闲降频、多文件 tail 的 IO 要实测。
- **数字会漂移**：本文所有基线都是 2026-11-18 快照，验收以同一时刻源数据复算为准。
- **提交纪律**：每个里程碑完成并自测通过后提交；推送等明确指令。
