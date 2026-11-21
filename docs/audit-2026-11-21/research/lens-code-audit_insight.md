# lens 审计 · 跨维度洞察

## Insight: 适配器协议缺少"跨块状态续接"契约，是数据丢失 bug 的共同根因

Derived From: Dim 01（F1.1/F1.2）, Dim 03（F3.2）
Evidence Cluster: raccoon.mjs:167/423-450, dsh.mjs:32-36/457-470, codebuddy.mjs pendingSteps, base.mjs defineAdapter
Rationale: dsh v3 注释明确记载"增量切割曾抹掉跨帧请求的模型与时序"并用 parseState 修复；codebuddy 用 pendingSteps 游标解决同类问题；raccoon v2 只修了 event_id 碰撞（messageIndex）却没修跨块 step 状态。三个适配器面对同一个结构性问题（增量读取的切割点落在请求中间），两个自觉解决、一个遗漏。defineAdapter 只校验方法存在，对游标内容零约束，教训写在注释/记忆里而非协议里。
Implications: 这不是孤立 bug 而是协议缺口。待拍板的 M4 Codex 适配器若照 raccoon 模式写会复现。修复应提炼共享的"未闭合请求跟踪器"+ 协议文档化游标契约 + 验收脚本增加通用"跨块不丢"断言，而非逐个适配器打补丁。
Confidence: high

## Insight: 口径纪律"文档强、守门弱"，约定靠适配器自觉而非入库层强制

Derived From: Dim 01（F1.6）, Dim 02（F2.1/F2.2/F2.3）
Evidence Cluster: conventions.md:39/122-124, events.mjs:116-118, peak.mjs:102-121, engine.mjs:223-231, cli.mjs:637
Rationale: 项目有极强的口径文化（cache⊂input、跨源不加总、估算标 estimated、成本溯源），24 个 verify 脚本独立复算守护。但守门集中在"验收脚本事后复算"，入库层（normalizeEvent）与计价层（bucketCost）本身不强制：total 透传、cacheWrite 双计、短名合并下钻漏行、recap 窗口错位，都是"两层各自正确、组合起来偏离约定"。验收脚本测的是各自口径，测不到层间组合。
Implications: 修复方向是把关键口径下沉为入库/计价的强制不变量（total 必复算、freshInput 扣 cacheWrite、下钻复用合并规则），并增加"层间组合"验收（如设 cacheWrite 价后金额不双计、合并行下钻行数一致）。单靠新增适配器自觉不可持续。
Confidence: high

## Insight: 审计表（ingest_run）反成资源负担，"全量留痕"与"常驻高频"未做取舍

Derived From: Dim 03（F3.3/F3.4）
Evidence Cluster: state.mjs:32-48, collector.mjs:139, 真实库 dbstat（ingest_run 25.7MB/32%）, workbuddy 游标 241.6KB
Rationale: 每 tick 每源插一行 ingest_run（含 83.4% 空转），2 天 21.9 万行；workbuddy 游标把全量 audit 数组每 tick 重写。设计意图是"可审计"，但常驻 1s 轮询 × 9 源 × 无保留策略，使审计数据体积超过业务数据（usage_event 31MB）。backup 有保留策略，ingest_run 没有——留痕纪律只覆盖了备份，没覆盖审计表自身。
Implications: 一个月 ~330 万行 ingest_run 会拖慢备份/查询/VACUUM。需要"空转不记或聚合心跳 + 保留策略"，与 M15 空闲 CPU 承诺一致。这是规模增长后的必然问题，当前 2 天已显现。
Confidence: high

## Insight: 实时层核心机制正确，问题集中在"时间边界"与"重连边界"

Derived From: Dim 04（F4.1/F4.2/F4.3, E6/E7/E13/E14）
Evidence Cluster: snapshot-state.mjs, cache.mjs, server.mjs:176, main.mjs:269, dashboard.js:2567
Rationale: data_version 缓存失效、参数序无关 key、增量聚合一致性均验证正确——实时层的"稳态"设计扎实。缺陷都在边界：午夜（day 不滚动）、serve 重启（lastSeq 归零误判、SSE 无 Last-Event-ID）、非法输入（days 非整数/超大）。稳态正确而边界失守，是"主路径测试充分、边界用例缺失"的典型。
Implications: 修复成本低（snapshot 加跨日检查、重连带 seq、days 校验），且不应触碰已验证正确的稳态机制。验收脚本宜补边界用例（跨日快照、重启补发、非法 days）。
Confidence: high

## 无跨维度推断的部分

性能（F2.5/F2.6）仅静态分析，未压测，不做"会导致卡顿"的因果断言。安全（F3.7/F3.8）攻击面极小，不做"可被利用"的断言。这些保留为观察项。