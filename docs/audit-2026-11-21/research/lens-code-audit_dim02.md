# lens 审计 · 维度 02：口径一致性与报表正确性

Route: C · 证据：代码直读 + 运行时复现（E2/E3/E10/E11）+ 真实库只读统计

## 现状

报表统一走 src/report/engine.mjs（CLI 与 /api/* 共用），成本走 pricing/cost.mjs 单一公式，项目键归一化在 project-key.mjs。口径纪律（cache⊂input、reasoning⊂output、跨源不加总、估算标 estimated）写在 conventions.md 与 docs/01，由 24 个 verify 脚本独立复算守护。

## 发现

### F2.1（高）项目短名合并后下钻漏行 — 已复现 E2

- 位置：src/report/engine.mjs:520-546（project 视图短名合并）、matrix.mjs:158-178（同款合并）vs engine.mjs:223-231 rawProjectKeysFor（下钻解析，**不做合并**）。
- 机制：展示层把 `lens`（workbuddy 短名）并入 `d-workspace-lens`（dsh 全路径），合并行 requests=2；用户点击下钻时 buildFilters 用归一化键 `d-workspace-lens` 反查原始键，只匹配到 dsh 的 1 条，workbuddy 的 `lens` 行丢失。
- 复现：project 视图合并行 requests=2，下钻 source 报表 totalRequests=1。
- 真实库影响面：3 对键受影响——keep-one-memory（1133 条）、lens（1015 条）、novel-selector（856 条），合计 3004 条请求在下钻时漏计。matrix 单元格下钻（project+source）同样漏。
- 修复方向：rawProjectKeysFor 复用短名合并规则（把合并对的两个原始键都纳入 IN）；或把合并规则下沉为共享函数，展示与下钻共用。

### F2.2（中）cacheWrite 计价与"折入 input"口径冲突 — 已复现 E3/E3b

- 位置：src/pricing/peak.mjs:102-121 bucketCost（freshInput=input−cacheRead，cacheWrite 独立计费）vs minimax.mjs:159 / dsh.mjs:269（input 已含 cacheWrite）。
- 机制：minimax/dsh 入库 input=input+cacheRead+cacheWrite。bucketCost 只从 input 扣 cacheRead，cacheWrite 部分留在 freshInput 按 input 价计，**同时**又按 cacheWrite 价独立计一次。
  - 无 cacheWrite 价（当前 catalog 全部如此）：freshInput 含 cacheWrite 按 input 价计，cacheWrite 桶 missing 报缺价 → 金额恰好正确（E3：0.0554），但 missingPriceFields 误报 cacheWrite 缺价。
  - 有 cacheWrite 价（`price set --cache-write` 可设）：cacheWrite 部分被换价重计（E3b：0.1234 vs 正确 0.0554，**虚高 123%**）。
- 真实库影响面：minimax 17 行 cacheWrite>0（合计 72404 token）；当前无 cacheWrite 价所以金额未错，但这是一个"用户按 CLI 帮助设价即触发"的潜伏双计。
- 修复方向：bucketCost 的 freshInput 改为 input−cacheRead−cacheWrite（与入库口径对齐），或对 cacheWrite⊂input 的源在计价前归一。需同步 verify-m16/m17 的独立复算。

### F2.3（中）recap --days N 的成本窗口错位 — 已复现 E10

- 位置：src/cli.mjs:637 `buildReport(db,{kind:'cost',flags:{range:`${days}d`},config})` vs src/time.mjs:28-31 parseRange 只认 today/7d/30d/all。
- 机制：days=14 时 range='14d' 落入 parseRange 的 fallback → label='all'、无窗口 → 成本统计**全量历史**而非近 14天。recap 骨架的"全源成本"行与标题窗口（14 天）不符。days=7/30 恰好命中所以默认值正常。
- 复现：40 天前 + 今天各 1 条，days=14 的 cost totalRequests=2（期望 1）。
- 修复方向：parseRange 支持任意 Nd；或 recap 用 since/until 显式传窗口（queryRecap 已算出 sinceMs/untilMs）。

### F2.4（低）matrix/project 的 sessions 跨源重复计数 — 已复现 E11

- 位置：engine.mjs:474/508（COUNT(DISTINCT session_id) 按 source×project 分组后相加）、matrix.mjs:83/148（同款）。
- 机制：同一 session_id 出现在两个源（如 qoder 与 qoder-desktop 共享会话 id 空间）时，合并行 sessions=2 而真实唯一会话=1。project 视图注释声称"sessions"是会话数。
- 影响：会话数虚高；tokens/requests 不受影响。真实库 session 表 434 行，跨源同 id 概率低但存在（qoder 系两源共用 uuid 空间）。

### F2.5（低）latency/heatmap/hourly 全量拉行到 JS

- 位置：engine.mjs:288-317（latency）、349-398（hourly）、591-630（heatmap）。
- 机制：SELECT 无聚合，把窗口内全部事件行拉进 JS 逐行计算。range=all 时 6.8 万行 × 多列；hourly 注释自称"cheap SQL key"但实际拉全行。数据量增长后 /api/report 延迟线性上升，且 cachedJson 只在版本不变时命中。
- 对照：cost/matrix 已用 SQL GROUP BY 小时桶（正确范式）。latency 的分位数需逐行值，可改为 SQL 排序 + 限定列；heatmap/hourly 可完全 SQL 聚合（本地时区偏移固定时）。

### F2.6（低）rawProjectKeysFor 每次下钻全表 DISTINCT

- 位置：engine.mjs:225 `SELECT DISTINCT project_key, project_path FROM usage_event`（无窗口）。
- 机制：每次带 project 过滤的查询都全表扫描去重（6.8 万行），再 JS 归一化匹配。idx_event_project_ts 可覆盖但 DISTINCT 两列仍需扫。下钻高频时成本可观。

## 受影响系统

cost/matrix/project 视图与导出、recap 骨架成本行、所有下钻路径、/report 页。

## 置信度

F2.1/F2.2/F2.3：高（复现 + 真实库影响面统计）。F2.4：高（复现）。F2.5/F2.6：中（静态分析，未压测）。