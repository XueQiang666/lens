# lens 审计 · 维度 01：数据完整性与采集正确性

Route: C · 证据：代码直读 + 运行时复现（E8/E16/E19）+ 真实库只读统计

## 现状

7 个真实源适配器 + fixture，统一 discover/readIncremental/normalize 协议（src/adapters/base.mjs），游标持久化在 source_state.cursor_json。增量读取普遍采用"只消费完整行/帧 + 唯一键去重"策略，轮转触发重扫。dsh（v4）与 codebuddy 已把跨块上下文（模型选择、未闭合 step、request→conv 映射）写入游标；raccoon（v2）只把 session 身份写入游标，**不保存未闭合 step 的状态**。

## 发现

### F1.1（高）raccoon 跨 chunk 请求被静默丢弃 — 已复现 E16

- 位置：src/adapters/raccoon.mjs:423-450（增量 tail 分支）+ parseRaccoonSession（60-214）。
- 机制：tail 块只含 `assistant/message`（usage）而 `step/start` 在上一块时，parseRaccoonSession 在本块内新建 step 状态，startedAt=null；第 167 行 `if (state.startedAt === null) continue;` 直接跳过该请求——**不产出事件、不计入 skippedNoUsage**。游标 offset 照常推进到文件尾，下一轮 unchanged 短路，该请求永久丢失。
- 复现：首轮读入 session+step/start+request/header（0 事件，coverage.skippedNoUsage 计 1）；追加 assistant/message+step/end 后增量读取 **events=0**，但 coverage.requests=1、stepsWithUsage=1（统计说"有 1 个请求"，事件却没了）；强制重建后 events=1，证明数据在源里。
- 影响面：serve 常驻 1s/5s 轮询，任何"step 开始与 usage 落盘分属两次读取"的请求都命中。真实库 raccoon 1788 行是重建后的全量口径；**增量期间新产生的跨块请求不会入库**，且 coverage 的 requests 计数与事件数背离，reconcile 报表无法暴露（它只对账 enqueue/start/end，raccoon 无此审计）。
- 对照：dsh v3 注释（src/adapters/dsh.mjs:32-36）明确记载了同类 bug 的修复（"the incremental read may cut between step/start and its usage, which used to erase the model and timing"），codebuddy 用 pendingSteps 游标解决；raccoon 未套用同一模式。
- 修复方向：raccoon 游标增加 per-file 未闭合 step 状态（startedAt/firstChunkAt/model/emitted ordinal），照 dsh parseState 模式；或增量块解析时从游标恢复 step 状态。升 parserVersion 触发重建回填。

### F1.2（高）dsh torn 帧补全后被永久跳过 — 已复现 E8

- 位置：src/adapters/dsh.mjs:457-470（增量按帧数续读）+ 502-509（游标 frames 计数）。
- 机制：增量读取把"上一轮 frames 计数"作为本轮解码起点。torn 帧（半写入的尾帧）本轮解码失败被跳过，但 `frames = splitFrames(buffer).length` **把 torn 帧也计入游标**。下一轮该帧补全后，splitFrames 总数不变（torn 与补全是同一帧位置），startIndex=prev.frames 指向其后 → 补全内容永不解码。
- 复现：首帧正常（1 事件）；追加 magic+3 字节垃圾 → badFrames=1、游标 frames=2；把垃圾替换为完整第二帧（2 条记录）→ 增量 events=0。
- 影响面：dsh 每追加一批压缩成一帧，写入中途被读到是常态（serve 1s 轮询 vs 应用写盘）。丢的是整帧请求。与 F1.1 不同，dsh 的 coverage.badFrames 会留下痕迹，但无自动补救。
- 修复方向：游标记录"已成功解码的帧数"而非"看到的帧数"；或记录最后成功帧的字节偏移，下轮从该偏移重切。torn 帧补全后自然重读。

### F1.3（中）dsh badFrames 计数依赖"解压抛错"，Node 24.15 对 torn 帧返回空串不抛错 — 已复现 E19

- 位置：src/adapters/dsh.mjs:70-84 decodeFrames 的 catch 分支。
- 机制：`zlib.zstdDecompressSync(Buffer[magic+00 01 02])` 在 Node v24.15.0 实测**不抛错、返回长度 0**。onBadFrame 不触发，badFrames=0。这正是 npm test 唯一失败用例（test/dsh.test.mjs:396 断言 badFrames>0）的根因。
- 影响：torn 帧被静默当作"空帧"，覆盖审计失真；与 F1.2 叠加时丢帧无痕迹。全帧 torn 的兜底（475 行 text.length===0 判 unreadable）仍有效，所以测试的 scannedFiles=[] 断言通过、只有 badFrames 断言失败。
- 修复方向：decodeFrames 对"输入非空但输出为空"的帧也计 badFrame（或校验 zstd 帧尾 checksum）；同时修复测试期望与运行时行为的偏差。

### F1.4（中）qoder 读失败无 per-file 隔离

- 位置：src/adapters/qoder.mjs:160/177 readChunk 无 try/catch；对比 dsh.mjs:445-455、raccoon.mjs:350-356 均有。
- 机制：任一文件打开/读取抛错（权限、占用、瞬时 IO）→ 整个 readIncremental 抛出 → collector 记 run.error、游标不推进。单文件故障放大为整源停摆；下一轮重试可能恢复，但期间该源所有新请求延迟入库。
- 修复方向：照 dsh 的 unreadable 集合模式隔离读失败文件。

### F1.5（低）zcode 无 rebuild/轮转路径

- 位置：src/adapters/zcode.mjs:87-121。水位 >= 重读边界正确，但源库被外部重建（db.sqlite 删除重来）时，completed_at 水位可能高于新库全部行 → 永远读不到新数据；旧事件残留。源库 mtime/size 变化未检测。
- 影响：ZCode 重装/清库场景。真实库 zcode 8071 行正常。

### F1.6（低）normalizeEvent 不强制 total=input+output、不拦截负数 — 已复现 E4/E15

- 位置：src/store/events.mjs:116-118（仅 null 时复算）、59-63（toInteger 只查 finite）。
- 机制：源给 total=999（input=100,output=10）原样入库；input=-5 也入库。conventions.md:39 明文"total_tokens 一律按 input+output 复算"，但守门只在各适配器自觉（workbuddy 透传 payload.total_tokens，当前真实库 0 行不一致）。
- 影响：未来新适配器或源格式漂移时口径失守无告警。属架构缺口而非现行数据错误。

## 受影响系统

serve 常驻采集（所有源）、CLI ingest、reconcile/口径视图、悬浮框今日读数（依赖入库完整性）。

## 置信度

F1.1/F1.2/F1.3：高（运行时复现 + 代码定位）。F1.4/F1.5：中（代码直读，未构造故障注入）。F1.6：高（复现）但现行数据无影响（真实库统计）。