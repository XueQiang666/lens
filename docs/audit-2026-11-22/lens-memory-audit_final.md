# lens 记忆中心代码 Bug 与架构审计报告（第二轮）

审计日期：2026-11-22 · 路由：C（仅本仓库证据，无外部检索）· 范围：上轮审计后新增的未审代码
方法：通读 src/memory 13 模块（约 3400 行）+ /api/memory 挂载（server.mjs）+ /mcp（mcp.mjs）+ desktop 三件（serve-control / ipc-bridge / main 接线）+ cli.mjs serve/记忆子命令接线；运行时复现 R1–R9（临时库驱动真实代码，脚本 `.box-agent-scratch/audit2-captures.mjs`）；真实库 `~/.lens/memory.db` 只读统计；npm test 基线全绿（exit 0）。
基线：HEAD 102ea90（0.1.75，未推送，master ahead 10）。

## 与上轮审计的关系

上轮（docs/audit-2026-11-21/research/lens-code-audit_final.md）12 项发现已**全部修复落地**，逐项核对 CHANGELOG 与代码确认：

| 上轮项 | 修复批次 | 现状 |
|---|---|---|
| H1 raccoon 跨 chunk 丢请求 | P0 D01（parseState v3，回填 401 条） | ✅ |
| H2 dsh torn 帧永久跳过 | P0 D02（offsets 游标 v5） | ✅ |
| M1 badFrames 失效 | P0 D04（frameLength 结构判 torn） | ✅ |
| H3 短名合并下钻漏行 | P1 D03（canonicalProjectKey 单一来源） | ✅ |
| M2 cacheWrite 双计 / M3 recap 窗口 / M5 total 透传 | P1 D05/D06/D07 | ✅ |
| A1 采集三处重复 / A3 ingest_run 无保留 / A5 无 busy_timeout / M4 午夜不滚 / M6 recap 边界 | P2 D08–D12（ingestSource、busy_timeout=5000、pruneIngestRuns） | ✅ |
| A4 workbuddy O(n²) / M7 会话重复 / L1 qoder 隔离 / L3 L4 SSE 续传 / L2 zcode 水位 / L6 守门 | P3 D13–D17 | ✅ |

上轮遗留**唯一未闭环**：**A2 适配器跨块契约未协议化**（`defineAdapter` 仍只验三方法存在，parseState 模式仍是 raccoon/dsh 各自私有实现）——本轮 A-6 维持原建议。

本轮审计对象即上轮之后落地的整块新代码：记忆中心 M30–M34 + 0.1.60–0.1.75（独立库、trigram/FTS5、hybrid RRF、sqlite-vec、MCP Streamable HTTP、/api/memory 页面域、kom 退役、dsh hooks 桥、调用明细 0.1.75）。

## Executive Summary

记忆中心的底子扎实：独立库 + 独立迁移线（写锁内复查、WAL 竞态容忍）、store 层事务纪律完整（唯一约束竞态收敛为 dedup）、agents 写配置面防护到位（注册表锁路径、写前备份、解析失败拒写）、MCP Origin/Host 校验 + 注入扫描 + 审计不落正文（0.1.75 放开出入参后正文按 id 回库取，口径自洽）。

但发现 **1 个 serve 存活性缺陷**（单请求可杀死进程）、**1 个检索正确性缺陷**（编辑后向量永久陈旧）、**5 个 MCP/API 工具面缺陷**（全部运行时复现）、若干保真/事务/资源项。核心结论：

1. **跨层契约缺失是本轮 bug 的共同根因**：MCP snake_case↔camelCase 无映射层（M-1/M-2 两处参数静默失效）、audit detail 形态无单一来源（M-3：0.1.75 改明细形态后 feedbackReport 全盲）、save/update 两条写路径不对称（M-4 项目键不归一化、H-2 向量不失效）。与上轮「守卫按洞逐点补、缺表驱动契约则反复漏」的结论同构。
2. **错误边界不对称**：usage 域 `handleApi` 与 `/mcp` 都有 try/catch→500，唯独 `/api/memory/*` 裸挂且全仓无 `unhandledRejection` 兜底——一个坏请求即可终止常驻 serve。
3. **上轮教训正待重演**：`memory_mcp_call` 自 0.1.75 起每行携带最多 16KB 出入参明细且无保留策略——ingest_run 27.9 万行占库 32% 的教训完全同构，趁早定策略成本最低。

## Verified Findings（按严重度）

### 高 — 存活性与检索正确性

**H-1 · `/api/memory/*` 无错误边界，单个坏请求杀死 serve 进程**（R9 复现）
- 位置：src/realtime/server.mjs:311（裸挂 `return memoryApi(req, res, url)`）+ src/memory/agents.mjs:429（`if (!editor[target])` 只挡 falsy）。
- 机制：`POST /api/memory/agents/apply {"editor":"zcode","target":"id","action":"apply"}` → `editor['id']` truthy 通过守卫 → `editorPath` 执行 `join(home, undefined)` 抛 TypeError → handleApiMemory 的 promise 拒绝且无人接 → **全仓无 `unhandledRejection` 处理器** → Node 默认 `--unhandled-rejections=throw` → serve 进程退出（用量监控 + MCP + SSE 全下线）。
- 同类触发面：`/api/memory/maintenance` 的 `conflictEntries`（api.mjs:76-86）对腐坏 `conflicted_with` JSON 的 `JSON.parse` 未包裹；`/api/memory/agents` GET 的 `targetStatus→readFileSync`（existsSync 与读取间竞态）。
- 对照：usage 域 `handleApi`（server.mjs:220）有 try/catch→400/500；`/mcp` handler（mcp.mjs:367-424）整体 try/catch→jsonrpc 500。唯独 memoryApi 裸挂。
- 复现 R9：handler 调用返回 `REJECTED: The "path" argument must be of type string. Received undefined`。
- 修复：server.mjs 挂载处包 try/catch→500 JSON；cli serve 进程加 `unhandledRejection`/`uncaughtException` 兜底（记录后继续跑——对常驻监控服务，活着比干净退出重要）。

**H-2 · 编辑记忆不失效向量，语义检索永久命中旧内容**（R3 复现）
- 位置：src/memory/store.mjs:285-287（updateMemory 的 UPDATE 列清单不含 embedding_*）。
- 机制：updateMemory 改 title/body/tags 后 `embedding_status` 仍为 `'ready'`；worker 只捞 `pending` 行（embed.mjs:160）；`ensureEmbeddingVersion` 仅在模型/维度变更时整体重置（embed.mjs:126-136）→ 旧向量持续参与向量召回与近重去除重（NEAR_DUPLICATE_SIMILARITY=0.97 用的是陈旧向量），直到用户更换 embedding 模型才全量重嵌。
- 影响：MCP `memory_update` 与页面 `/api/memory/item/:id/update` 全部命中；语义搜索对编辑过的条目返回旧内容语义、近重去重失真。
- 复现 R3：手工置 ready+向量后改 body，`embedding_status` 仍 `ready`、BLOB 不变。
- 修复：内容实际变更（title/body/tags）时置 `embedding_status='pending'`（并考虑 `embedding=NULL` 让近重去重跳过陈旧向量）。

### 中 — MCP/API 工具面

**M-1 · MCP `memory_list` 的 `project_key` 过滤静默失效**（R1 复现）
- 位置：src/memory/mcp.mjs:314-317（`listMemory(db, args)` 原样传 snake_case args）vs store.mjs:208（listMemory 只读 camelCase `projectKey`）。
- 复现 R1：两项目各 1 条，`{project_key:'d-workspace-alpha'}` 返回 2 行。
- 对照：`memory_search`/`memory_context` 的 handler 都手工解构映射了 `project_key`，唯独 `memory_list` 漏了。
- 修复：handler 解构映射；补「传 project_key 后跨项目行不可见」回归。

**M-2 · MCP `memory_save` 的 `pin` 被静默丢弃**（R2 复现）
- 位置：src/memory/mcp.mjs:184-201（args 含 `pin`）vs store.mjs:140（saveMemory 只读 `input.pinned`）。
- 影响：schema 广告的置顶功能静默失效；**直接打击接力棒工作流**——AGENTS.md 指示「memory_save 新建（kind=relay、tags 含 relay、pin 置真）」，实际落库 `pinned=0`，memory_list 的 pinned-first 排序失效。CLI 侧 `memorySaveInput` 正确做了 `pin→pinned` 映射（cli.mjs），MCP 漏了。
- 复现 R2：`saveMemory({...args pin:true, source:'mcp'})` → `pinned=0`。
- 修复：saveMemory 兼容 `input.pin ?? input.pinned`，或 handler 侧映射。

**M-3 · `feedbackReport` 对 0.1.75 之后的调用明细全盲，precision@k/MRR 回归**（R5 复现）
- 位置：src/memory/report.mjs:186-192（只认数组 detail）vs mcp.mjs:92-116（0.1.75 起 `auditDetail` 写 `{input, output:{rows|items}}` 对象）。
- 机制：`JSON.parse(detail)` 得到对象 → `!Array.isArray(ids)` → continue → 新调用全部跳过 → eval/stats/calls 页 `queries.rated` 恒 0、precision/MRR 恒 null。
- 测试盲区：test/memory-report.test.mjs:94-95 夹具写死旧形态 `'[3,7,9]'`，绿灯测不出回归。api.mjs:293-302 还养着 legacy 包装分支（`{legacyIds}`），形态契约三处散落。
- 复现 R5：写入 0.1.75 形态 detail + item 反馈 → `rated=0, precisionAtK=null`。
- 修复：feedbackReport 双形态兼容（对象取 `output.rows[].id` / `output.items[].id`）；夹具补新形态；detail 形态抽共享常量（见 A-4）。

**M-4 · `updateMemory` 的 projectKey 不归一化，更新后条目从项目视图消失**（R4 复现）
- 位置：src/memory/store.mjs:247（`patch.projectKey` 原样入 `next.projectKey`）vs store.mjs:133（saveMemory 统一走 `memoryProjectKey`）。
- 机制：save 侧归一成 `d-workspace-foo`，update 侧原样存 `D:\Workspace\Foo`；查询侧（listMemory/searchHybrid）统一归一 → 过滤对不上。
- 影响：页面 `/api/memory/item/:id/update` 可传 projectKey（MCP memory_update 不暴露该字段）；违反上轮 D03 刚立的「项目键口径单一来源」纪律。
- 复现 R4：save 归一 `d-workspace-foo`，update 后存回 `D:\Workspace\Foo`。
- 修复：`next.projectKey` 过一遍 `memoryProjectKey`（保持 null 语义）。

**M-5 · `buildRecallContext` 的 `limit` 参数传错位置，被静默忽略**（R6 复现）
- 位置：src/memory/recall.mjs:28-32（limit 放进 searchHybrid 第 5 参 options）vs search.mjs:43（topK 读 `filters.limit`）。
- 现状：CLI recall 与 MCP memory_context 均未传 limit，属潜伏雷；zod 层将来暴露 limit 会无声失效。
- 复现 R6：`retrieval.topK=2` + `options.limit=1` → 返回 2 条。
- 修复：并入 `recallFilters.limit`。

### 低 — 保真/事务/边界

| # | 发现 | 位置 | 证据 |
|---|---|---|---|
| L-1 | `importMemory` 丢 archived 状态（归档条目导入后复活为 active）、created/updated 重置为导入时刻；逐条 saveMemory 各自开事务，无整体事务，崩溃半途留残局 | store.mjs:476-499 | R7 复现：export 含 1 archived + 1 pinned，导入后 archived→active（pinned 保留，超预期预判） |
| L-2 | `resolveConflict` 多语句（supersede 归档他人 + superseded_by + 清标记 + 审计）不包事务，autocommit 散装；与 store 层 `runInTransaction` 纪律不一致 | api.mjs:88-121 | 代码确证 |
| L-3 | `/api/memory/search` limit 无上限校验（`Number(query.get('limit'))` 直入）；`backupMemory` 源连接无 busy_timeout（默认 0，serve 并发写时 VACUUM INTO 立即 SQLITE_BUSY→500） | api.mjs:166、api.mjs:135 | 代码确证 |
| L-4 | `applyConfig` 的 target 合法性判断是「truthy 即合法」（`editor['id']`/`'name'`/`'clients'` 都能进分支后炸），根因与 H-1 同 | agents.mjs:429 | R8 复现（TypeError） |

## 架构发现与优化建议

**A-1 · 错误边界不对称（对应 H-1，最高性价比）**
server.mjs 三类 handler 两种纪律。建议：① memoryApi 挂载处包 try/catch→500；② serve 进程加 `unhandledRejection`/`uncaughtException` 兜底日志。两行级别改动，消除整类单请求崩溃。

**A-2 · 向量索引生命周期挂在读路径**（机制确证未复现，中危）
- 位置：src/memory/vec.mjs:50-90 + search.mjs:95。
- 机制：`ensureVecIndex` 在每次语义搜索调用；`needsRebuild = state.count !== readyCount`；失配即 **DROP TABLE + CREATE VIRTUAL TABLE + 全量重插**，且 DROP/CREATE 在 `BEGIN IMMEDIATE` 之外。worker 每 5s 批量 ready 一批（embed.mjs:198 逐行 UPDATE）→ **背填期间每次搜索都是一次全量重建**。跨进程（serve + CLI）并发重建有 SQLITE_BUSY 面（busy_timeout=5000 内能等，超出即搜索报错——searchHybrid 对 ensureVecIndex 异常无捕获）。
- `vecInsert`/`vecDelete` 已导出但全仓无调用（死代码）——写路径从未维护索引，全靠读路径 count 失配兜底。
- 建议：重建挪 worker 写侧（批次完成后增量 vecInsert 或节流重建）、读路径容忍陈旧索引、重建整体入事务。

**A-3 · MCP 参数边界无映射层（M-1/M-2/M-5 共同根因）**
snake_case↔camelCase 全靠各 handler 手工解构，三处各漏一个（list/search/context 三分天下漏一）。方法论上与上轮结论同构：守卫按已发现的洞逐点补，不如立表驱动契约。建议：统一映射 helper + 「每个带过滤的 tool 传参后跨域行不可见」通用回归断言。

**A-4 · audit detail 形态无契约（M-3 根因）**
detail 形态散在 mcp.mjs（写，0.1.75 新形态）、api.mjs（读，legacy 包装分支）、report.mjs（读，只认 legacy）三处。建议：形态常量/取 id 的 shapeOf 单一来源 + feedbackReport 双形态兼容。

**A-5 · `memory_mcp_call` 无保留策略——用量域教训正待重演**
0.1.75 起每行携带出入参明细（16KB 封顶，入参 4KB 字段级截断）。真实库现状：13 行 / detail 合计 1849 字节（MCP 今日才上线，健康）；增长模型：每日数百调用 × ≤16KB × 一年 ≈ 数百 MB 量级，与 ingest_run（27.9 万行、25.8MB、占库 32%）完全同构。建议趁早定策略：保留 N 天（如 30）或 newest 10000 + 定期清理（ingest_run 的 pruneIngestRuns 模式直接可抄）。

**A-6 · 上轮遗留确认：适配器跨块契约仍未协议化**
`defineAdapter`（base.mjs）仍只验 discover/readIncremental/normalize 三方法；parseState「未闭合请求续接」模式仍是 raccoon/dsh 私有实现。下个新适配器照旧模式写会复现同族数据丢失。原建议维持：parseState 模式进 base.mjs 协议文档 + verify 加通用「跨块不丢」断言。

**A-7 · 桌面端重启丢启动参数**（低）
`restartServe`（serve-control.mjs:214）只带 `--port`；手工 `--db`/`--config` 起的 serve 被换成默认库，重启后数据「消失」观感。可从旧进程命令行回读参数（commandLineOf 已有）。

**A-8 · 展示口径小项**（低）
`callAnalytics` byDay 用 `created_at.slice(0,10)` 即 UTC 日期，与用量域本地时区口径不一致；`searchMemory`/MCP 回退路径的 shortTerms 后过滤发生在 LIMIT 之后，可能截掉满足条件的行；MCP 无 embedding 回退路径不做 touchAccess（与 searchHybrid 行为不一致）。

## 修复批次建议

| 批次 | 项 | 理由 |
|---|---|---|
| P0 | H-1、H-2 | serve 存活性 + 检索正确性；H-1 是两行级改动（挂载 try/catch + 进程兜底），H-2 是 update 列清单 + pending 置位 |
| P1 | M-1、M-2、M-3、M-4、M-5 | MCP/页面工具面正确性；M-2 直接影响接力棒流程（pin 置真） |
| P2 | A-2、L-1、L-2 | 索引生命周期去读路径化 + 导入保真（status/时间戳）与整体事务 + 冲突处置事务化 |
| P3 | L-3、L-4、A-5、A-6、A-7、A-8 | 边界防护、保留策略、适配器协议契约、重启参数、展示口径 |

每批修复后跑 `npm test` + 对应 verify 脚本；按项目约定整批修完统一验证，推送/打 tag 等用户明确指令。

## 方法与证据分级

- 证据分级：高 = 代码直读 + 运行时复现（H-1/H-2/M-1~M-5/L-1/L-4，R1–R9，9/9 实锤）；中 = 机制确证未复现（A-2、L-2、L-3、A-7）。
- 复现脚本：`.box-agent-scratch/audit2-captures.mjs`（临时库驱动真实模块，随会话回收；沿用上轮 audit-captures.mjs 惯例）。
- 真实库只读统计（`~/.lens/memory.db`）：528 条目 / 13 次调用 / 542 审计行 / 0 反馈；库 8.9MB，memory_item 表 2.7MB，memory_mcp_call 12KB——现状健康，A-5 为前瞻项。
- 未覆盖：渲染端页面 JS（desktop/renderer，已有 QA 面与冒烟）、打包产物、Electron 真窗行为、embedding 远程供应商真实调用、性能压测。
- npm test 基线全绿（exit 0）；M-3 的测试盲区已单独标注（夹具写死旧形态）。

## Sources

- 复现脚本：`.box-agent-scratch/audit2-captures.mjs`（R1–R9，输出 9/9 confirmed bugs）
- 上轮报告：docs/audit-2026-11-21/research/lens-code-audit_final.md（修复状态对照见本文件第一节）
- 修复台账：CHANGELOG.md 0.1.57–0.1.58（D01–D17）、0.1.60–0.1.75（M30–M34 / kom 退役 / 明细）
- 关键代码锚点：src/realtime/server.mjs:311 · src/memory/{store,api,mcp,report,recall,vec,embed,agents}.mjs · src/adapters/base.mjs（defineAdapter）

## 复审记录（2026-11-22 · 独立复核）

方法：逐项回读代码锚点（server/store/mcp/report/recall/search/vec/embed/api/agents/base/serve-control/cli）+ 独立重跑复现脚本（9/9 复现）+ 独立复跑 npm test（413 tests / 413 pass / exit 0）+ 真实库只读抽查 + 实测 node:sqlite 默认 busy_timeout（Node 24.21 → 0）。

### 逐项复核结论

| 项 | 复核 | 关键复核点 |
|---|---|---|
| H-1 | ✅ 成立 | server.mjs:311 裸挂；agents.mjs:429 truthy 守卫；editorPath `join(home, undefined)` 报错文案与 R9 逐字一致；全仓 grep 无 unhandledRejection；对照组 handleApi / /mcp 两处 try/catch 属实 |
| H-2 | ✅ 成立 | UPDATE 列清单无 embedding_*；worker 只捞 `pending`；ensureEmbeddingVersion 仅模型/维度变更重置；NEAR_DUPLICATE_SIMILARITY=0.97（search.mjs:15） |
| M-1 | ✅ 成立 | listMemory 只读 `projectKey`（store.mjs:208）；search/context handler 有解构，list 直传 |
| M-2 | ✅ 成立 | saveMemory 只读 `input.pinned`（store.mjs:140）；CLI memorySaveInput（src/cli.mjs:886）pin→pinned 映射正确，MCP 直传漏 |
| M-3 | ✅ 成立 | report.mjs:185-191 只认数组；api.mjs:293-302 legacy 包装；test 夹具 `'[3,7,9]'`（test/memory-report.test.mjs:94-95） |
| M-4 | ✅ 成立 | store.mjs:247 原样 vs :133 归一；页面路由透传 patch（api.mjs:197-203） |
| M-5 | ✅ 成立 | recall.mjs:28-32 limit 在 options（第 5 参），search.mjs:43 读 `filters.limit` |
| L-1 | ✅ 成立 | importMemory 逐条 saveMemory、不传 status（saveMemory 恒插 active）、时间戳统一 now |
| L-2 | ✅ 成立 | resolveConflict 多语句 autocommit 散装 |
| L-3 | ✅ 成立 | limit 无上限；backupMemory 新开连接无 busy_timeout，实测 node:sqlite 默认 timeout=0 |
| L-4 | ✅ 成立 | 同 agents.mjs:429，R8 复现 |
| A-2 | ✅ 机制确证 | needsRebuild=count 失配；DROP/CREATE 在 BEGIN IMMEDIATE 外（vec.mjs:71-77）；search.mjs:95 每次搜索调用且无捕获；vecInsert/vecDelete 全仓无调用；serve 侧 worker intervalMs=5000（cli.mjs:734，与报告"每 5s"一致） |
| A-5 / A-6 / A-7 / A-8 | ✅ 成立 | 16KB 封顶 / 4KB 字段截断属实；defineAdapter 只验三方法；restartServe 只带 --port；byDay `slice(0,10)`=UTC（report.mjs:110）；MCP 回退路径确无 access touch（searchHybrid 有，search.mjs:208） |

### 复审新增发现 M-6 · MCP memory_save 的 project_key / session_id 与 pin 同根静默丢弃（P1）

- 位置：src/memory/mcp.mjs:184-201（handler `saveMemory(db, { ...args, source: 'mcp' })` 直传，schema 广告 `project_key`/`session_id`）vs store.mjs:133-134（saveMemory 只读 `input.projectKey`/`input.sessionId`）。
- 复现（复审临时库）：snake_case 传参落库 project_key=null、session_id=null；camelCase 对照组正常。
- 影响：MCP save 的每一条记忆无项目归属进全局池——项目过滤、项目 boost、按项目浏览对 MCP 新增条目全部失效，且掩盖 M-1（过滤"能用"但池子不全）。影响面大于 M-2（pin），同属 A-3 映射层根因。
- 真实库佐证：唯一一条 source='mcp' 的条目 project_key 为 NULL（其调用 detail 为 null，系 0.1.75 前落库，无法判断当时是否传参——机制以临时库复现为准）。
- 修复：并入 M-2 同一提交（handler 解构或 saveMemory 兼容 snake_case），A-3 统一映射层覆盖；回归断言与 M-1 的跨域过滤回归合并。
- 本轮审计复现脚本未覆盖此项（只测了 pin），是复审发现的唯一实质遗漏。

### 小勘误

- 报告头"master ahead 10"：实测 `git status -sb` = ahead 13（origin/master 时点差异，不影响结论）。
- 复现脚本内部编号为 B*（B1…B23b），报告记作 R1–R9，对应：B2=R1/M-1、B3=R2/M-2、B1=R3/H-2、B8=R4/M-4、B4=R5/M-3、B5=R6/M-5、B7=R7/L-1、B23=R8/L-4、B23b=R9/H-1。

### 修复批次建议（复审后）

维持 P0/P1/P2/P3 划分，唯一变更：**P1 增加 M-6**（与 M-2 同一提交修复）。

### 修复落地（2026-11-22 · 0.1.76）

P0–P3 全部修复于 0.1.76 单一提交（批次结构见提交信息与 CHANGELOG 0.1.76）。npm test 428/428（+15 回归）；复现脚本终验 9 项中 7 项转 OK，余 2 项（B2/B3）系脚本直调 store 层的旧框架——修复按 A-3 落在 MCP 边界（mapMcpArgs），产品路径由 MCP round-trip 回归覆盖。B23b 在直调 handler 路径下亦从"进程杀死"转为 400。
