# 缺陷清单与修复排期：全库审计落地（D01 起）

> 状态：P0（0.1.54）、P1（0.1.55）、P2（0.1.57）、P3（0.1.58，2026-11-21）已完成（D17-3 报表拉行重构按"先压测再动"约定缓做）。承接 2026-11-21 全库代码与架构审计（证据与复现见 `docs/audit-2026-11-21/research/`，研究验证器 full 通过、14 条已验证证据）。本文按 04 排期卡格式整理为项目缺陷文档：编号 D01–D17，泳道沿用 04 六泳道，验收标准可独立复算。基线数字为 2026-11-21 只读快照（真实库 `~/.lens/lens.db`），会随使用漂移，验收时以同一时刻复算值为准，不硬编码本文数字。修复未开工；批次采纳与开工顺序待用户拍板，版本纪律 patch-only、push 须明确指令。

## 一、总原则

1. **先止血，后打磨。** 数据丢失类（D01/D02）与测试红灯（D04）优先；口径类次之；架构去重与边界防护随批顺手。
2. **修复必须带回归证据。** 每项缺陷的验收标准即回归测试；跨块/跨帧/边界用例补进对应 verify 脚本，独立复算不导入被测函数（沿用 24 个 verify 脚本纪律）。
3. **口径变更走重建回填。** 解析语义变更升 parserVersion 触发全量重建（raccoon v2→v3、dsh v4→v5），历史按新口径重发；入库层守门变更（D05）评估是否需迁移回填。
4. **层间组合要有验收。** 本次审计的核心教训：单层各自正确、组合偏离约定（cacheWrite 双计、短名合并下钻漏行）。新增验收覆盖"设 cacheWrite 价后金额不双计""合并行与下钻行数一致"等组合断言。
5. **实时层稳态机制不动。** 缓存失效链路（data_version）、参数规范化 key、快照增量聚合已验证正确（审计 E6/E7/E13/E14），修复只碰边界，不重构稳态。
6. **整批修完统一验证。** 多笔修复期间不逐笔跑全量验收，整批完成后统一跑 npm test + 受影响 verify 脚本（沿用 2026-10-07 工作流约定）。

## 二、缺陷总表

| 代码 | 缺陷 | 泳道 | 严重度 | 人日 | 含缓冲 | 批次 | 依赖 | 证据 |
|---|---|---|---:|---:|---:|---|---|---|
| D01 | raccoon 跨 chunk 请求静默丢失 | 数据可信 | 高 | 0.5 | 0.58 | P0 | 无 | E16 复现 |
| D02 | dsh torn 帧补全后永久跳过 | 数据可信 | 高 | 0.5 | 0.58 | P0 | 无 | E8 复现 |
| D03 | 项目短名合并后下钻漏行 | 成本与价值 | 高 | 0.5 | 0.58 | P1 | 无 | E2 复现 + 真实库 3004 条 |
| D04 | dsh badFrames 计数失效（npm test 红灯） | 数据可信 | 中 | 0.25 | 0.29 | P0 | 与 D02 同文件串行 | E19 复现 |
| D05 | total_tokens 透传 / 负数不拦截 | 数据可信 | 中 | 0.25 | 0.29 | P1 | 无 | E4/E15 复现 |
| D06 | cacheWrite 计价双计潜伏 | 成本与价值 | 中 | 0.5 | 0.58 | P1 | 无 | E3b 复现（虚高 123%） |
| D07 | recap --days N 成本窗口错位 | 产品化 | 中 | 0.25 | 0.29 | P1 | 无 | E10 复现 |
| D08 | /snapshot 午夜不滚动 day | 观测与告警 | 中 | 0.25 | 0.29 | P2 | 无 | E12 验证 |
| D09 | 采集编排三处重复 | 工程硬化 | 中 | 1 | 1.15 | P2 | D01/D02/D05 先修再抽共享 | 代码比对 |
| D10 | ingest_run 无保留策略 | 工程硬化 | 中 | 0.5 | 0.58 | P2 | 无 | 真实库 24.9 万行、表+索引占库 34.5% |
| D11 | openDatabase 无 busy_timeout | 工程硬化 | 中 | 0.1 | 0.12 | P2 | 无 | grep 确证（未并发复现） |
| D12 | CLI recap --days 边界未防护 | 产品化 | 中 | 0.1 | 0.12 | P2 | 无 | E17/E18 复现 |
| D13 | workbuddy 游标 O(n²) 全量重写 | 工程硬化 | 中 | 0.5 | 0.58 | P3 | 无 | 代码 + 游标 241.6KB |
| D14 | matrix/project 会话数跨源重复计数 | 成本与价值 | 低 | 0.25 | 0.29 | P3 | 无 | E11 复现（真实库当前 0 例） |
| D15 | qoder 读失败无 per-file 隔离 | 数据可信 | 低 | 0.25 | 0.29 | P3 | 无 | 代码对照确证 |
| D16 | Electron SSE 重连无 Last-Event-ID | 观测与告警 | 低 | 0.25 | 0.29 | P3 | 无 | 代码直读 |
| D17 | 低危观察项打包（zcode 重建 / idleSkip / 报表拉行 / 桥语义 / POST 上限） | 工程硬化 | 低 | 0.5 | 0.58 | P3 | 无 | 静态分析为主 |

> 编号续接：D18–D21（MCP 会话空闲即删、`/health` 写副作用、prune 不关 transport、Claude Code 钩子命令不可执行）
> 与 D22（重启清空 MCP 会话表、客户端拿旧 id 无路可走）原登记于 `docs/12-mcp-session-defects.md`；该文档随记忆中心移除，已于 2026-11-24 归档至 `lens-archive/2026-11-24-memory-removal/code/docs/`。上述缺陷不在本卡批次内。
> D18–D20 已修（0.1.96）、D21 已修（0.1.98）、D22 已修（0.1.99），2026-11-23 同日收口。

合计 6.45 人日，含 15% 缓冲 7.48 人日（逐项按 04 同款十进制四舍五入到分位后求和）。P0 = 1.25 人日（1.45 含缓冲）；P1 = 1.5 人日（1.74）；P2 = 1.95 人日（2.26）；P3 = 1.75 人日（2.03）。

> 编号说明：D04 严重度为中但列 P0——它是当前唯一测试红灯，且与 D02 同文件（decodeFrames），一并修避免两次动同一函数。P0 三项在"数据可信"泳道内串行（D01 与 D02/D04 文件面不相交，可并行）。

## 三、逐缺陷范围与验收

### D01 raccoon 跨 chunk 请求静默丢失

- 泳道：数据可信；严重度：高；批次 P0；0.5 人日。
- 快照证据（E16，合成源驱动真实适配器）：首轮读入 session + step/start + request/header（0 事件）；追加 assistant/message(usage) + step/end 后增量 events=0，但 coverage.requests=1、stepsWithUsage=1（统计与事件背离）；强制重建 events=1，证明数据在源里但增量丢失。
- 位置与机制：`src/adapters/raccoon.mjs:167`（`if (state.startedAt === null) continue;`）+ 423-450 tail 分支。step/start 在上一块、usage 在下一块时，tail 块内新建 step 状态 startedAt=null，请求被跳过且不进 skippedNoUsage；游标 offset 照常推进，下轮 unchanged 短路，永久丢失。serve 1s/5s 轮询下"step 开始与 usage 落盘分属两次读取"是常态场景。
- 范围与理由：raccoon 是日常主力源之一（真实库 1788 行为重建后全量口径），增量期间新跨块请求不入库且 reconcile 无法暴露（raccoon 无 enqueue/start/end 审计）。dsh v3 与 codebuddy 已用游标状态解决同类问题，raccoon 漏套同一模式。
- 验收标准：
  1. 游标持久化 per-file 未闭合 step 状态（startedAt / firstChunkAt / model / provider / 已发消息 ordinal），照 dsh parseState 模式；跨块请求的模型与时长完整
  2. 新增回归：构造"step/start 在首块、usage 在尾块"的两段读取，事件数与整文件重读一致（独立复算）
  3. parserVersion 2→3 触发全量重建回填；重建后真实库行数与独立扫源复算一致，源 mtime 不变
  4. coverage 的 requests 计数与产出事件数勾稽（背离即报）
- 备注：与 D09 的关系——先按现结构修 D01，D09 抽共享函数时把该修复一并带入 cli/collector 两路；不阻塞。

### D02 dsh torn 帧补全后永久跳过

- 泳道：数据可信；严重度：高；批次 P0；0.5 人日。
- 快照证据（E8）：首帧正常（1 事件）；追加 magic+3 字节 torn 帧 → badFrames=1、游标 frames=2；把 torn 替换为完整第二帧（含 1 条请求）→ 增量 events=0。
- 位置与机制：`src/adapters/dsh.mjs:457-470`（增量按 `prev.frames` 续读）+ 502-509（`frames = splitFrames(buffer).length` 把 torn 帧计入游标）。帧补全后 splitFrames 总数不变，续读起点指向其后，补全内容永不解码。dsh 每追加一批压缩成一帧，写入中途被读到是常态，丢整帧请求。
- 范围与理由：与 D01 同根因（增量切割点落在数据中间），但 dsh 的游标把"看到的帧数"当"读到的帧数"。coverage.badFrames 留痕但无自动补救。
- 验收标准：
  1. 游标改记"已成功解码帧数"（或最后成功帧的字节偏移），torn 帧不计入续读起点
  2. 新增回归：torn 帧 → 补全 → 增量必须采到补全内容（独立复算帧切分）
  3. parserVersion 4→5 触发全量重建回填；重建后真实库与独立扫源复算一致，源 mtime 不变
  4. verify:m11 增补 torn-补全用例；既有 12 项不回退
- 备注：与 D04 同文件（decodeFrames 及其调用方），同一批内串行修改。

### D03 项目短名合并后下钻漏行

- 泳道：成本与价值；严重度：高；批次 P1；0.5 人日。**2026-11-21 完成（0.1.55）：shortNameMerges 下沉 project-key.mjs 三处同源，真实库三对键下钻差额归零（5767/5512/32908），verify:m17 增 M17-9 逐项目含单元格断言。**
- 快照证据（E2 + 真实库 2026-11-21 只读复算）：合成库合并行 requests=2、下钻 totalRequests=1。真实库三对键：d-workspace-keep-one-memory 合并 5519 / 下钻 4386（漏 1133）；d-workspace-lens 5233 / 4218（漏 1015）；d-workspace-novel-selector 32908 / 32052（漏 856）；合计漏 3004 条。
- 位置与机制：`src/report/engine.mjs:520-546` 与 `src/report/matrix.mjs:158-178` 在展示层做短名合并（`lens`→`d-workspace-lens`），但 `engine.mjs:223-231` rawProjectKeysFor 下钻反查不做合并，短名原始键的行丢失。matrix 单元格下钻（project+source）同样漏。
- 范围与理由：下钻是 M17 验收过的核心交互（0.1.42 修过 proj_/盘符变体落空），短名合并是 0.1.15 引入的展示规则——两层规则不一致属回归缺口，真实库已受影响。
- 验收标准：
  1. 短名合并规则下沉为共享函数（engine 与 matrix 与下钻三处同源），或 rawProjectKeysFor 复用合并对
  2. 新增组合验收：同一快照下"合并行 requests == 下钻 totalRequests"逐项目断言（含 matrix 单元格 project+source 组合）
  3. verify:m17 增补该断言；既有八项不回退；真实库三对键下钻差额归零（以验收时刻复算为准）
- 备注：不改展示键与存储键分离的既定架构（conventions 2026-11-20），只让下钻解析认识合并规则。

### D04 dsh badFrames 计数失效（npm test 唯一红灯）

- 泳道：数据可信；严重度：中；批次 P0；0.25 人日。
- 快照证据（E19）：Node v24.15.0 `zstdDecompressSync(Buffer[28 b5 2f fd 00 01 02])` 不抛错、返回长度 0 → onBadFrame 不触发 → badFrames=0 → `test/dsh.test.mjs:396` 断言 badFrames>0 失败。npm test 267 项 266 过 1 败；源码与测试均为已提交状态（非本地改动引入）。
- 位置与机制：`src/adapters/dsh.mjs:70-84` decodeFrames 只在解压抛错时计 badFrame；运行时对 torn 帧返回空串的行为使计数失效，torn 帧被静默当空帧，与 D02 叠加时丢帧无痕迹。
- 范围与理由：覆盖审计失真；测试红灯必须归零。全帧 torn 的兜底（475 行 text.length===0 判 unreadable）仍有效，修的是计数口径。
- 验收标准：
  1. "输入非空但解码输出为空"的帧计 badFrame（或校验 zstd 帧尾 checksum，二选一以实测为准）
  2. `test/dsh.test.mjs:378` 用例转绿；npm test 267 项全绿
  3. 正常空帧（合法压缩的空内容）不误计——用真实源帧验证边界
- 备注：CHANGELOG 0.1.53 记"全量 267 项全绿"与当前红灯并存，说明是运行时行为差异（Node 版本相关）；修复后在 CHANGELOG 注明根因，不改历史条目。

### D05 total_tokens 透传 / 负数不拦截

- 泳道：数据可信；严重度：中；批次 P1；0.25 人日。**2026-11-21 完成（0.1.55）：normalizeEvent 强制 total=input+output（两列非 null）、负数 token/时长/积分/速率计坏行拒收；真实库 0 行不一致 0 负数；npm test 与 m0/m1 不回退。**
- 快照证据（E4/E15）：源给 total=999（input=100, output=10）原样入库；input=-5 也入库。真实库当前 0 行 total≠input+output（各适配器自觉复算），属"约定靠自觉、入库层无守门"。
- 位置与机制：`src/store/events.mjs:116-118` 仅 total 为 null 时复算；59-63 toInteger 只查 finite 不查负。conventions.md:39 明文"total_tokens 一律按 input+output 复算"。
- 范围与理由：未来新适配器（如待拍板的 Codex）或源格式漂移时口径失守无告警。把约定变成入库层强制不变量。
- 验收标准：
  1. input 与 output 均非 null 时 total 一律复算（源值仅作审计对照，可入 chunk_stats_json 或弃用，拍板后定）；任一为 null 时保留现行为
  2. 负数 token/时长计坏行（rows_bad）不入库，显式报告
  3. 新增单测：透传值被纠正、负数被拒；全量 npm test 与 verify:m0/m1 不回退
  4. 真实库迁移评估：当前 0 行不一致则无需回填，验收脚本断言全库 total=input+output（两列非 null 的行）
- 备注：workbuddy 透传 payload.total_tokens 是唯一现行透传源，实测与复算一致；修改后其 rows_dup/rows_new 口径不变。

### D06 cacheWrite 计价双计潜伏

- 泳道：成本与价值；严重度：中；批次 P1；0.5 人日。**2026-11-21 完成（0.1.55）：freshInput 减 cacheWrite、无独立价回落 input 价不报缺价；真实库 cost 合计 37617.3666 修复前后逐分守恒（HEAD 基线对照）；verify:m16 增 M16-9、m16/m17 复算公式同步；conventions 补记、04 受阻解除。**
- 快照证据（E3/E3b）：minimax 入库 input=26151 已含 cacheWrite=26151；无 cacheWrite 价时金额 0.0554（恰好正确，但 missingPriceFields 误报 cacheWrite 缺价）；设 cacheWrite 价 2.6 后金额 0.1234，虚高 123%。真实库 minimax 17 行 cacheWrite>0 合计 72404 token；当前 catalog 无 cacheWrite 价故金额未错。
- 位置与机制：`src/pricing/peak.mjs:102-121` bucketCost 的 freshInput=input−cacheRead（不减 cacheWrite），cacheWrite 另桶独立计费；而 minimax.mjs:159 / dsh.mjs:269 入库 input 已折入 cacheWrite。两层口径组合即双计。
- 范围与理由：`price set --cache-write` 是 CLI 帮助的合法操作，用户一设价即触发；04 排期"受阻：缓存写成本口径"的前提（所有源 cache_write 均 0/null）已被 M28 打破（minimax 有真实 cacheWrite），该项应解除受阻并先修口径。
- 验收标准：
  1. freshInput = input − cacheRead − cacheWrite（与入库"cacheWrite⊂input"口径对齐）；cacheWrite 桶只计差价（有独立价按独立价，无价回落 input 价，不报缺价）
  2. 新增组合验收：设 cacheWrite 价前后，同一 token 桶金额只按一种口径计（独立复算断言不双计）；verify:m16/m17 同步更新复算公式
  3. 真实库 cost/matrix 合计在修复前后逐分对比：当前无 cacheWrite 价，金额应不变（证明修复不扰动现行数字）
  4. conventions 补记 cacheWrite⊂input 的计价规则；04"受阻"条目更新为已解除
- 备注：reasoning⊂output 的现行处理正确，不动。

### D07 recap --days N 成本窗口错位

- 泳道：产品化；严重度：中；批次 P1；0.25 人日。**2026-11-21 完成（0.1.55）：parseRange 支持任意正整数 Nd、非法 range 抛错（API 返 400）；recap --days 14 成本窗口正确（请求 1 不含 40 天前）；CLI 帮助更新、recap --days 限正整数。**
- 快照证据（E10）：40 天前 + 今天各 1 条，`recap --days 14` 的 cost totalRequests=2（期望 1）；parseRange('14d') 返回 label=all、since=null。默认 7/30 恰好命中枚举故平时正常。
- 位置与机制：`src/cli.mjs:637` 用 `range:${days}d` 传给 buildReport，而 `src/time.mjs:28-31` parseRange 只认 today/7d/30d/all，其余静默落 all。
- 范围与理由：recap 骨架的"全源成本"行与标题窗口不符，属静默口径错误（比报错更危险）。
- 验收标准：
  1. parseRange 支持任意正整数 Nd（本地日起点，与 7d/30d 同语义），或 recap 改用 queryRecap 已算出的 since/until 显式传窗（二选一，倾向前者：CLI report 也受益）
  2. 新增回归：days=14 时窗口外事件不计入 cost；days=7/30 行为不变
  3. 非法 range 值不再静默落 all（显式报错或文档化 fallback，拍板后定）
- 备注：与 D12 同属 recap 输入面，可同批顺手。

### D08 /snapshot 午夜不滚动 day

- 泳道：观测与告警；严重度：中；批次 P2；0.25 人日。**2026-11-21 完成（0.1.57）：snapshot 注入 now 时钟、每读检查跨日 reload；注入时钟跨日回归（day/totals 归零）；m5 全绿、稳态不回退。**
- 快照证据（E12/E5）：snapshot() 不重算 day（day 仅 reload 时固化）；午夜后无新事件、无外部写、无重启时，today.day 与 totals 停留昨日，第一条今日事件 apply 才触发 reload 修正。悬浮框"今日"读数与心电图跨日清空（renderer.js beatDay 比较）受影响。
- 位置与机制：`src/realtime/snapshot-state.mjs:22-52`（reload 固化 day）、82-127（snapshot 不检查跨日）、54-80（apply 仅 rowDay!==day 时 reload）。
- 范围与理由：影响窗口是 00:00 → 当日第一条新事件之间，对夜间观察场景可见；M29 内存化快照引入的边界缺口。
- 验收标准：
  1. snapshot() 内检查 localDayKey(now)!==day 则 reload（或 collector idle tick 顺带检查，二选一以开销最小为准）
  2. 新增回归：fake 时钟或注入 now 驱动跨日，无新事件时 snapshot 的 day/totals 正确归零重算
  3. 稳态不回退：E13 类增量聚合一致性断言保留；verify:m5/m15 全绿，空闲 CPU 承诺不回退
- 备注：不动 data_version 缓存链路（已验证正确）。

### D09 采集编排三处重复

- 泳道：工程硬化；严重度：中；批次 P2；1 人日。**2026-11-21 完成（0.1.57）：ingestSource 共享编排 + deriveDimensions 入 store 单份，cli/collector 调用 hooks 保持实时行为；CLI/ingestSource/真实 collector 三路逐行一致回归；recap 不强并。**
- 快照证据（代码比对）：`src/cli.mjs:233-340` commandIngest 与 `src/realtime/collector.mjs:63-161` tick 逐字重复约 80 行（rebuild 事务分支、rotatedFiles 清理、coverage/calibration 落库、saveSourceState、recordIngestRun）；deriveDimensions 在 cli.mjs:106-134 与 collector.mjs:14-36 各一份；recap/store.mjs 是第三套骨架。
- 范围与理由：D01/D05 类修复须两处同步易漏，是本次数据丢失 bug 的结构性温床。先修 P0/P1 再抽共享，避免重构与修复互相干扰。
- 验收标准：
  1. 抽 ingestSource(db, adapter, sourceCfg, prev, hooks) 共享函数，cli/collector 调用；deriveDimensions 移入 store 层单份
  2. onCommit/onEvents/onAlert 钩子保持 collector 现有行为（ring/SSE/快照 bump 不变）
  3. 全量 npm test + verify:m0/m1/m5/m9/m11/m27/m28 全绿；CLI 与 serve 对同一临时源产出逐行一致
  4. recap 骨架不强并（事务/轮转语义不同），只复用 normalize/insert 层
- 备注：纯重构不改口径；与 D01/D02 的游标新字段一并带入共享路径。

### D10 ingest_run 无保留策略

- 泳道：工程硬化；严重度：中；批次 P2；0.5 人日。**2026-11-21 完成（0.1.57）：空转不记 run + pruneIngestRuns 每源 newest-200 + 有新增/坏行/错误全留；真实库首清 279589→7714 行、dbstat 34.3MB→1.1MB；清理后 0 新增空转、recentRuns 不回退。**
- 快照证据（真实库 2026-11-21 只读，数字漂移中）：ingest_run 248751 行（84.1% 空转），表 18.1MB + idx_ingest_source_time 11.0MB = 29.1MB，占库页面总量 84.3MB 的 34.5%；usage_event 31.0MB——审计表与业务表几乎等重。增速约 11 万行/天，一月约 330 万行。
- 位置与机制：`src/store/state.mjs:32-48` recordIngestRun 只插不删；collector 每 tick 每源一行。backup 有保留策略，ingest_run 没有。
- 范围与理由：库体积、备份时间、recentIngestRuns 查询都被空转行主导；违背 M15 资源承诺的精神。
- 验收标准：
  1. 空转 tick（rows_new/dup/bad 全 0 且无 error）不记 run 或聚合为心跳（拍板后定；倾向不记，状态已由 source_state.last_ok_at 表达）
  2. 保留策略：每源最近 N 条 + 有变更/有错误的 run 全留（N 默认值拍板，建议 200）；清理只删自家表行，不碰其他表
  3. 新增验收：连续空转采集后 ingest_run 行数不增长；有变更时 run 完整可查；清理幂等
  4. 真实库首次清理后 dbstat 复算：ingest_run 占用显著下降（以验收时刻为准）；/api/collectors 与口径视图的 recentRuns 展示不回退
- 备注：清理属中心库自身维护，不违反"源数据只读"护栏；首次清理量大会短暂持锁，与 D11 同批修。

### D11 openDatabase 无 busy_timeout

- 泳道：工程硬化；严重度：中；批次 P2；0.1 人日。**2026-11-21 完成（0.1.57）：写连接 busy_timeout=5000；并发回归（持事务 600ms 第二连接超时内成功）；m10 全绿。**
- 快照证据：grep 全仓无 busy_timeout/busyTimeout；node:sqlite 默认 0。serve 常驻写 + 用户手动 CLI（recap/price set/ingest/backup）并发写即抛 SQLITE_BUSY。机制确证，未构造并发复现（medium 置信度）。
- 位置与机制：`src/db/index.mjs:4-11` openDatabase 只设 WAL。
- 验收标准：
  1. 写连接设 PRAGMA busy_timeout（建议 5000ms；只读连接可不设）
  2. 新增并发回归：两连接同时写（一个持事务 sleep），第二个在超时内成功而非立即抛错
  3. verify:m10 备份路径不回退（VACUUM INTO 与 busy_timeout 兼容）
- 备注：一行改动 + 一个回归，随 P2 顺手。

### D12 CLI recap --days 边界未防护

- 泳道：产品化；严重度：中；批次 P2；0.1 人日。**2026-11-21 完成（0.1.57）：assertRecapDays 单一校验源四处同源；CLI exit 1 / API 400；0.5/0/-1/40000/非数字边界单测全绿。**
- 快照证据（E17/E18）：`--days 0.5` → recapDayKeys(0.5)=[] → boundsOf 读 dayKeys[0].split 抛 TypeError；`--days 40000` → IN 占位符超 SQLite 变量上限抛 too many SQL variables。server 侧 clamp 1–3650 但 CLI 只校验 >0。
- 位置与机制：`src/cli.mjs:616-617`（只校验正数）+ `src/recap/query.mjs:3-12`（无整数/上限/空数组防御）。
- 验收标准：
  1. CLI 与 server 统一校验：正整数且 ≤3650，非法值显式报错（退出码 1 / HTTP 400）
  2. queryRecap 对空 dayKeys 防御（返回空窗口而非抛 TypeError）
  3. 新增边界单测：0.5 / 0 / -1 / 40000 / 非数字全部被拒或安全降级
- 备注：与 D07 同批同文件面。

### D13 workbuddy 游标 O(n²) 全量重写

- 泳道：工程硬化；严重度：中；批次 P3；0.5 人日。**2026-11-21 完成（0.1.58）：audit Set/Map 化 + auditVersion 2（v1 就地升级不重扫）；coverageTotals 热路径免转换、仅 missing-end 时索引。3 万请求 + 3k 缺失 end 重压 fixture：空闲 tick ~121–203ms→~21ms，覆盖计数与归因前后逐项一致；m26 独立复算 8/8 不回退。**
- 快照证据：audit.enqueueIds/startIds/endIds 用数组 includes 查重（`src/adapters/workbuddy.mjs:333/340/348`），coverageTotals:189 再套 find+includes；真实库 workbuddy 游标 241.6KB（十源最大），每 tick JSON.stringify 全量重写 source_state。
- 范围与理由：日志保留约一个月（约 3.6 万请求），n 增长后每 tick 数万次线性扫描 + 大 JSON 序列化，压迫 M15 空闲 CPU<1% 承诺。
- 验收标准：
  1. 查重改 Set/对象键（游标序列化格式兼容或升 auditVersion 触发重扫，二选一以不丢覆盖审计为准）
  2. 覆盖三计数与归因结果在改造前后逐 id 一致（verify:m26 独立复算不回退）
  3. 性能证据：合成 3 万请求日志下每 tick 耗时对比（改造前/后），空闲 CPU 复测 <1%
- 备注：rotatedMissingIds 的 includes 同理顺手改。

### D14 matrix/project 会话数跨源重复计数

- 泳道：成本与价值；严重度：低；批次 P3；0.25 人日。**2026-11-21 完成（0.1.58）：json_group_array(DISTINCT) + JS Set 跨源/短名合并去重，requests/tokens 不变；跨源同 id 回归 sessions=1，M17-10 增断言，m17 10/10。**
- 快照证据（E11）：同 session_id 跨源 a/b 各 1 条，matrix sessions=2（真实唯一 1）。真实库当前跨源同 id 为 0 例（2026-11-21 复算），属潜伏口径错误；qoder 系两源共用 uuid 空间，未来可能命中。
- 位置与机制：`engine.mjs:474/508`、`matrix.mjs:83/148` COUNT(DISTINCT session_id) 按 source×project 分组后相加。
- 验收标准：
  1. 合并后对 session_id 去重计数（SQL 外层 COUNT(DISTINCT) 或 JS Set，以与现分组结构最小改动为准）
  2. 新增回归：跨源同 id 场景 sessions=1；单源场景数字不变
  3. verify:m17 会话数断言同步；requests/tokens 不受影响
- 备注：短名合并路径的 sessions 相加同理。

### D15 qoder 读失败无 per-file 隔离

- 泳道：数据可信；严重度：低；批次 P3；0.25 人日。**2026-11-21 完成（0.1.58）：增量/rebuild 两路 try/catch 隔离，失败文件不进 scannedFiles/游标（rebuild 删冻结条目下轮整读），coverage.unreadableFiles 计数；故障注入回归绿，m3 11/11、qoder-desktop 16/16 不回退。**
- 快照证据（代码对照）：`src/adapters/qoder.mjs:160/177` readChunk 无 try/catch；dsh.mjs:445-455 与 raccoon.mjs:350-356 均有隔离。单文件读失败（权限/占用/瞬时 IO）→ 整源 readIncremental 抛出 → 游标不推进、整源停摆到下轮。
- 验收标准：
  1. 照 dsh unreadable 集合模式隔离读失败文件：失败文件不进 scannedFiles、不写游标、下轮重试；其余文件正常入库
  2. 新增故障注入回归：一文件不可读时其余文件事件照常产出，coverage 显式计读失败
  3. verify:m3 / verify:qoder-desktop 不回退
- 备注：重建路径（177 行）同样加隔离，避免 purge 掉补不回的文件（沿用 dsh 教训）。

### D16 Electron SSE 重连无 Last-Event-ID

- 泳道：观测与告警；严重度：低；批次 P3；0.25 人日。**2026-11-21 完成（0.1.58）：主进程记录 usage seq 重连带 Last-Event-ID；根因修在 RingBuffer.since——超前于本 boot 的 id 判为重启前旧 id 回放全量（否则 serve 重启后重连饿死），客户端纯 max。真实 ring stub 回归：补发恰好一次、重启后新帧可达；m6/m20 clients=1 口径不变。**
- 快照证据（代码直读）：`desktop/main.mjs:269` startAlertStream 的 http.get 无 Last-Event-ID 头；serve `/events` 支持补发（server.mjs:124-127）但桌面不用。serve 重启或断线期间 usage/alert 帧丢失；悬浮框今日读数靠 /snapshot 轮询兜底，告警徽标会漏。
- 验收标准：
  1. 主进程记录最后收到的 usage seq，重连时带 Last-Event-ID；ring 容量外的缺口由 /snapshot 预填兜底（现行机制）
  2. 新增回归（stub SSE 源）：断线重连后补发帧恰好一次、不重复（渲染端 streamKeys 去重已有）
  3. verify:m6/m20 的 clients=1 口径不变（仍是主进程单连接）
- 备注：alert 帧无 seq，重连缺口靠 /api/alerts 拉取兜底（renderAlerts 已有），不新增协议。

### D17 低危观察项打包

- 泳道：工程硬化；严重度：低；批次 P3；0.5 人日（整包）。**2026-11-21 完成 1/2/4/5（0.1.58）：zcode header 身份检测重建+purge 限定前缀；/health bootId + idleSkip tickToken 纳入；isTrustedSenderUrl 锚定 renderer 根；POST 流式 413。各项聚焦回归绿，m20 静态审计 10/10 不回退。第 3 项（报表拉行重构）按"先压测再动"约定缓做。**
- 内容（各项独立可拆，拍板后可单独降级不做）：
  1. zcode 无 rebuild/轮转路径：源库被外部重建时水位失效、旧事件残留。加源库身份检测（如 file header change counter 或 mtime+size 突变）触发水位重置与按 raw_ref 清理。
  2. idleSkip 依赖 lastSeq 单调：serve 重启归零再涨回旧值会误判跳过约 30s。/health 暴露 bootId（或 startedAt），tickToken 纳入。
  3. latency/heatmap/hourly 全量拉行到 JS、rawProjectKeysFor 全表 DISTINCT：range=all 时 6.8 万行线性放大。改 SQL 聚合/限定列（先压测再动，无实测证据不重构）。
  4. isTrustedSenderUrl 用 includes 而非锚定前缀：改 startsWith(自家 renderer 根)。攻击面极小，属语义收紧。
  5. POST body 上限在 'end' 才检查：data 事件累计超限即 destroy。回环+桥已限 64KB，属纵深防御。
- 验收标准：每项一个聚焦回归；3/4/5 不改变现有白名单与 CSP 口径（verify:m20 静态审计不回退）；1/2 补边界用例。
- 备注：本包是"观察项"性质，若工期紧张可整包缓做，不阻塞 P0–P2。

## 四、批次与开工建议

| 批次 | 内容 | 人日（含缓冲） | 理由 |
|---|---|---:|---|
| P0 止血 | D01 + D02 + D04 | 1.25（1.45） | 数据丢失 + 测试红灯；D01 与 D02/D04 文件面不相交可并行，D02/D04 同文件串行 |
| P1 口径 | D03 + D05 + D06 + D07 | 1.5（1.74） | 报表可信度；D03 真实库已受影响；D06 解除 04"缓存写受阻"前提 |
| P2 架构与边界 | D09 + D10 + D11 + D08 + D12 | 1.95（2.26） | 去重防复发 + 资源保留 + 并发守门 + 时间/输入边界 |
| P3 打磨 | D13 + D14 + D15 + D16 + D17 | 1.75（2.03） | 性能与低危观察项，可整批或拆散随批顺手 |

- 每批完成：npm test 全绿 + 受影响 verify 脚本全绿 + 新增回归用例；整批统一验证（不逐笔跑全量）。
- 版本：每批一个 patch（0.1.54 起），CHANGELOG 记缺陷编号与根因；D01/D02 的 parserVersion 升级在 CHANGELOG 显式标注"触发全量重建"。
- 提交：英文 conventional commit（fix/refactor），按缺陷分组；push 等明确指令。
- 记忆层：每批收尾 kom log 更新焦点；本文落地后在 04 排期"可选与受阻"更新缓存写条目状态。

## 五、护栏（沿用 04 第六节，修复期间不破）

- 采集只读：不写/不迁移/不删除任何源数据文件，采集前后 mtime 不变（D01/D02 重建回填同样只读源）
- 隐私最小化：不存消息正文/密钥/完整提示词（D13 游标改造不得把正文带入游标）
- 回环绑定：serve 仅 127.0.0.1，CSP connect-src 'none'（D16/D17 不放宽）
- 口径不混：真实/估算/近似/积分分列，跨源 token 不直接加总（D05/D06 是强化不是放宽）
- 版本纪律：只自裁升 patch，minor/major 与 push 须明确指令
- 本地自包含：禁 CDN/远程加载

## 六、证据与复算

- 审计证据链：`docs/audit-2026-11-21/research/`（final 报告 + dim01–04 + evidence.json 14 条 verified + sources/read-*.json 原始实验输出 + qa 验证报告 full）。
- 复现脚本：会话临时目录 `.box-agent-scratch/audit-captures.mjs`（E1–E19 驱动真实模块代码）；本文快照数字以 2026-11-21 只读复算为准，验收时同一时刻重算，不硬编码。
- 置信度分级：高 = 运行时复现/真实库统计（D01–D08、D10、D12–D14）；中 = 机制确证未复现（D11、D15、D16）；低/观察 = 静态分析（D17 之 3）。
- 未覆盖项（审计缺口，修复时不得声称已验证）：24 个 verify 脚本内部正确性、Electron 真窗视觉/DPI、打包产物、性能压测。