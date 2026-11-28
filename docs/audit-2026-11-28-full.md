# Lens 全库代码审查报告

- 审查对象：`D:\workspace\lens`，v0.1.131，HEAD `67d9e21`（工作区干净）
- 审查日期：2026-11-28
- 范围：`src/` 85 文件、`desktop/` 全部主进程与渲染端、`scripts/gate.mjs`，共约 70 万字节
- 方法：9 路并行只读审查（8 个子代理分模块 + 主代理亲读桌面端与安全面），所有高危结论由主代理回原文逐行复核；报告只保留能在原文定位的问题

## 优先级定义

| 等级 | 含义 | 处置节奏 |
| --- | --- | --- |
| P0 | 静默数据丢失、静默失败、进程/资源失控。用户无法察觉且不可自愈 | 立即修，单独提交，配回归测试 |
| P1 | 高概率正确性错误或安全纵深缺口，有明确触发路径 | 本迭代内修完 |
| P2 | 影响可控或需要特定条件，主要是口径偏差与可维护性 | 排期修，随模块重构一并处理 |
| P3 | 代码卫生与潜在隐患，当前无实际触发面 | 顺手修 |

严重度（Critical/High/Medium/Low）描述“坏了多严重”，优先级描述“多急”。两者不必一致：例如凭据锁死是 High 且 P1，因为它需要连续 92 次删除失败才触发。

---

# 0. 结论摘要

这个项目的安全基本面比同类工具好得多：唯一运行时依赖是 MCP SDK，SQL 全参数化，凭据走 Windows Credential Manager 且经 stdin 传递，`trustedLoopbackSource` 挡住了 DNS rebinding，渲染端 CSP 是 `connect-src 'none'`。**没有发现可被远程利用的注入或提权链。**

真正的问题集中在另一处：**采集管道的静默失效**。多个适配器在遇到上游格式漂移时选择 `continue` 而不是记账，异常路径上不推进游标也不报错，于是“数据没进来”和“数据本来就没有”在系统里长得一模一样。这是这类工具最致命的失败模式——用户看到的是漂亮的空图表，而不是错误。

具体分布：

- **代码缺陷 70 项**，其中 P0 级 8 项、P1 级 15 项、P2 级 35 项、P3 级 12 项。最高危的一类不是崩溃，是静默：`backup restore --apply=true` 会安静地什么都不做并退出 0；MiniMax 适配器遇到一个越界时间戳就永久停摆；SQLite 源把库版本号当 schema cookie，导致真正的 schema 变更检测不到、库版本升级反而全量重灌。
- **架构缺陷 15 项**（High 4 / Medium 8 / Low 3）。核心是 `src/report/engine.mjs` 一个函数 653 行装 14 类报表，以及同一套九列 GROUP BY 在四个文件里各写一遍——口径改一次要动四处，且已经出现漂移。
- **安全问题 23 项**（High 5 / Medium 13 / Low 5），无 Critical。最高危是 `/report` 页面既免鉴权下发凭据 cookie、又缺 `frame-ancestors`，构成点击劫持面；其次是读请求体时按字符数而非字节数限长，导致上限形同虚设且多字节字符会被切坏。

合计 **108 项**：按类别是代码缺陷 70 + 架构缺陷 15 + 安全问题 23；按优先级是 P0 8 + P1 20 + P2 59 + P3 21。

---

# 1. 问题总表（按严重度降序）

## 1.1 P0 — 立即修

| ID | 位置 | 问题 | 严重度 | 置信度 |
| --- | --- | --- | --- | --- |
| D53 | `src/cli.mjs:1057,1063` | `backup restore --apply=true` 静默降级为 dry-run，退出码 0 | High | 确定 |
| D46 | `src/adapters/minimax.mjs:145` | 越界时间戳抛 RangeError，整源永久停摆 | High | 确定 |
| D47 | `src/adapters/sqlite-state.mjs:17` | schemaCookie 读错偏移（96 应为 40） | High | 确定 |
| D48 | `src/adapters/codebuddy.mjs:366` | 轮转判定缺文件身份，历史静默丢失 | High | 确定 |
| D49 | `src/adapters/dsh.mjs:260`、`src/adapters/raccoon.mjs:162` | 类型硬判静默丢整条记录，且不记账 | High | 确定 |
| D50 | `src/adapters/file-state.mjs:120`、`src/adapters/codebuddy.mjs:396`、`src/adapters/dsh.mjs:516` | 无上限整文件读入内存 | High | 确定 |
| D51 | `src/store/backup-worker.mjs:26,46` | `intervalHours` 为 NaN 时每 60 秒全库 VACUUM INTO | High | 确定 |
| D52 | `src/cli.mjs:939,981-982` | `--interval`/`--buffer` 无校验，NaN 直入定时器与缓冲区 | High | 确定 |

## 1.2 P1 — 本迭代修

| ID | 位置 | 问题 | 严重度 | 置信度 |
| --- | --- | --- | --- | --- |
| D54 | `src/store/credits.mjs:93,102,104`；`src/store/activity.mjs:73,82,84` | 延迟事务先读后写，busy_timeout 对 BUSY_SNAPSHOT 无效 | High | 确定 |
| D55 | `src/store/activity.mjs:68,84-89` | `UNIQUE(source, raw_ref)` 冲突时静默丢行 | High | 确定 |
| D56 | `src/adapters/qoder.mjs:218-220` | 校准因子每变必全量重建，O(n²) | High | 确定 |
| D57 | `src/adapters/qoder.mjs:149`、`src/qoder/calibration.mjs:17,23` | cursor 里存无界样本数组 | High | 确定 |
| D58 | `src/adapters/qoder-credits.mjs:30`、`src/adapters/zcode.mjs:8` | 未设 `busy_timeout` | High | 确定 |
| D59 | `src/store/ingest.mjs:135-138` | 轮转分支不清 `credit_event`，重复计费 | High | 较可能 |
| D60 | `src/adapters/miaoshou.mjs:174-177` | 单侧 usage 整条丢弃，已消耗 input 归零 | High | 确定 |
| D61 | `src/qoder/parse.mjs:61-65`、`src/adapters/qoder.mjs:297` | 畸形行永久静默丢弃，`badLines` 恒 0 | High | 确定 |
| D62 | `src/qoder/parse.mjs:150` | 兜底 event_id 依赖块内偏移，插入/删除一行即重复计费 | High | 较可能 |
| D63 | `src/adapters/zcode.mjs:64,80-81` | 查询依赖 `session` 表但 discover 不校验 | High | 较可能 |
| D64 | `src/pricing/holidays.mjs:22`、`pricing/holidays.json`（仓库根，经 `holidays.mjs:3` 的 `new URL('../../pricing/holidays.json', import.meta.url)` 加载） | 假日日历只覆盖 2026，其余年份静默按工作日计价 | High | 确定 |
| D65 | `src/pricing/peak.mjs:48`、`src/pricing/store.mjs:108-120` | 无调休补班日数据，调休周六被判低谷 | High | 确定 |
| D66 | `src/cli.mjs:75-80` | 布尔 flag 吞掉位置参数；`--json=false` 仍为真 | High | 确定 |
| D67 | `src/realtime/snapshot-state.mjs:91,109` | 快照窗口只在读取时裁剪，无轮询即无界增长 | High | 确定 |
| D83 | `src/time.mjs:121-128,89-94` | DST 时区日切错一天、date-only 上界越界 | High | 确定 |
| S01 | `src/realtime/server.mjs:566,573,576` | `/report` 免鉴权下发 cookie 且无 `frame-ancestors` | High | 较可能 |
| S02 | `src/realtime/server.mjs:322-325` | 请求体按字符数限长，逐块 toString 破坏多字节 | High | 确定 |
| S03 | `src/realtime/server.mjs:563,568` | 畸形 `req.url` 使 `new URL` 抛错，回调无异常边界 | High | 确定 |
| S09 | `src/accounts/credential-store.mjs:247,183` | stale 列表无写入上限，凭据可被自身锁死 | High | 确定 |
| S12 | `src/db/migrations.mjs:567,579` | 声明 CASCADE 但全库未开 `PRAGMA foreign_keys` | High | 确定 |

## 1.3 P2 — 排期修

| ID | 位置 | 问题 | 严重度 |
| --- | --- | --- | --- |
| D68 | `src/realtime/server.mjs:170-183,628-630` | SSE 广播无 error 监听、无背压 | Medium |
| D69 | `src/realtime/server.mjs:218-226` | `/api/report?range=today` 跨日不失效 | Medium |
| D70 | `src/realtime/collectors.mjs:59-91` | 全表聚合被每秒版本 bump 打穿 | Medium |
| D71 | `src/recap/store.mjs:310,219-224,393-396` | 重建路径不清旧行，计数翻倍 | Medium |
| D72 | `src/recap/expanded-store.mjs:185` | 空解码文本不推进游标，每轮重读整文件 | Medium |
| D74 | `src/alerts/rules.mjs:84`、`src/adapters/zcode.mjs:55`、`src/adapters/qoder.mjs:109` | 错误率规则把“无状态”当失败 | Medium |
| D75 | `src/recap/parse.mjs:7`、`src/recap/store.mjs:170,227-231` | TODO 规则过宽，引文截断导致去重碰撞 | Medium |
| D76 | `src/store/backup.mjs:87,91` | `pruneBackups` 的 unlink 无 try/catch | Medium |
| D77 | `src/db/migrations.mjs:6-15`、`src/store/events.mjs:148,167` | 触发器改写 credits 后回读为 NULL | Medium |
| D78 | `src/store/restore.mjs:90` | `needsMigration` 算出后从不使用 | Medium |
| D79 | `src/store/restore.mjs:198` | CLI 恢复路径无目录白名单 | Medium |
| D80 | `src/db/index.mjs:48-49,4` | 迁移跳过判定与必检表清单过窄 | Medium |
| D81 | `src/store/alerts.mjs:6,30` | 告警日界用进程时区，且先 COUNT 再插有 TOCTOU | Medium |
| D82 | `src/adapters/codearts.mjs:15-16` | 无时区时间按进程本地时区解释 | Medium |
| D84 | `src/adapters/file-state.mjs:124-131` | 快照失败无退让，活跃文件可能永久卡住 | Medium |
| D85 | `src/adapters/codebuddy.mjs:92-97` | 中间态 map 按插入序截断，时长/模型归属降级 | Medium |
| D86 | `src/adapters/doubaowork.mjs:383-384` | unchanged 判定缺 `offset === size`，尾行永久丢失 | Medium |
| D87 | `src/qoder/scan.mjs:27,43-44` | 根层跳过名单失效 | Medium |
| D88 | `src/adapters/qoder-credits.mjs:62`、`src/adapters/minimax.mjs:137` | 时间单位无校验，秒级时间戳落到 1970 | Medium |
| D89 | `src/pricing/amounts.mjs:5-7`、`src/report/cost.mjs:188` | 零金额币种污染币种集合，单币种合计变 null | Medium |
| D90 | `src/report/engine.mjs:523,544-548` | 二次截断丢行，top-N 不是真 top-N | Medium |
| D91 | `src/report/engine.mjs:911,523,699`；`src/report/cost.mjs:201`；`src/report/matrix.mjs:291` | limit 未校验，-1/NaN 直传 SQL | Medium |
| D92 | `src/report/matrix.mjs:288`、`src/report/cost.mjs:236-240` | 多币种金额排序量纲混算 | Medium |
| D93 | `src/report/project-key.mjs:20,29,47` | project-key 归一化与短名合并误合并 | Medium |
| D94 | `src/report/engine.mjs:553,555` | session 元信息键用 `:` 拼接，与同文件键策略冲突 | Medium |
| D95 | `src/report/engine.mjs:492-501` | `usage_event.credits` 与 `credit_event.credits` 可能双计 | Medium |
| D98 | `src/cli.mjs:243,257` | ingest 无 try/finally，异常时连接泄漏 | Medium |
| D99 | `src/cli.mjs:888`、`src/store/alerts.mjs:22` | `alerts --limit` 无校验 | Medium |
| D100 | `src/cli.mjs:1037-1052` | shutdown 用 `process.exit(0)` 且无 once 守卫 | Medium |
| D101 | `src/cli.mjs:797` | recap `--llm` 失败仍退出 0 | Medium |
| D102 | `src/cli.mjs:62-84` | 未知参数静默忽略 | Medium |
| D103 | `src/config.mjs:88-92,97-101,117` | 配置读写可能指向不同文件 | Medium |
| D104 | `src/config.mjs:99` | 损坏配置抛裸 SyntaxError，不含路径 | Medium |
| D105 | `src/realtime/ring-buffer.mjs:16,26` | 淘汰无 truncated 标记；重启后全量重放产生重复 seq | Medium |
| D106 | `src/store/events.mjs:167` | 每条插入后再 `SELECT *` 全行回读（N+1） | Medium |
| S04 | `src/realtime/server.mjs:336-343` | JSON 解析失败统一 500 并回显解析器原文 | Medium |
| S05 | `src/realtime/server.mjs:311,339,342,444,465`；`src/mcp/usage.mjs:315` | 500 响应普遍回显内部 `error.message` | Medium |
| S06 | `src/mcp/usage.mjs:30,33,40-41` | MCP origin 校验接受 `null`，不校验端口与协议 | Medium |
| S07 | `src/realtime/server.mjs:608-613` | 六个变更端点不校验 Content-Type | Medium |
| S08 | `src/accounts/credential-store.mjs:109` | `powershell.exe` 用相对名启动 | Medium |
| S10 | `src/accounts/credential-store.mjs:236-239,260,269` | tombstone 重置路径存在崩溃孤儿窗口 | Medium |
| S11 | `src/accounts/redact.mjs:2-6` | 脱敏模块未接线，且键名覆盖有洞 | Medium |
| S14 | `src/recap/llm.mjs:57-88`、`src/cli.mjs:783` | LLM 出口无白名单、无脱敏，文档宣称仅回环 | Medium |
| S15 | `src/recap/render.mjs:105,115,128` | recap Markdown 未转义插值 | Medium |
| S16 | `desktop/main.mjs:521-822` | 20 处 IPC 无 sender 校验 | Medium |
| S17 | `desktop/main.mjs` 全文 | 无单实例锁 | Medium |
| S18 | `desktop/main.mjs` 全文 | 无 `will-navigate`/`setWindowOpenHandler` | Medium |
| S19 | `desktop/settings.mjs:44-48` | 设置直写文件，无 tmp+rename、无锁、无 mode | Medium |

## 1.4 P3 — 顺手修

| ID | 位置 | 问题 | 严重度 |
| --- | --- | --- | --- |
| D96 | `src/realtime/cache.mjs:71-73` | PRAGMA 失败时把基线清空，漏一次失效通知 | Low |
| D97 | `src/store/calibration.mjs:8,22` | 无条件 BEGIN/ROLLBACK，不检查 `db.isTransaction` | Low |
| D107 | `src/report/matrix.mjs:294` | 输出 `limit+1` 行，破坏分页契约 | Low |
| D108 | `src/report/engine.mjs:356-362` | `estimatedModels` 不套时间过滤，口径不一致 | Low |
| D109 | `src/cli.mjs:292` | Markdown 导出未转义 `|` | Low |
| D110 | `src/cli.mjs:392` | 引用 `meta.filters`，该字段从不返回 | Low |
| D111 | `src/report/cost.mjs:231-232` | 未定价时 `peak_amount` 返回 0 而非 null | Low |
| D112 | `src/realtime/collector.mjs:116-119` | 重挂 pending 定时器固定用 idleMs | Low |
| D113 | `src/realtime/data-risk.mjs:22-24` | 未来时间戳得负 age，永不判 stale | Low |
| D114 | `src/recap/store.mjs:167`、`src/recap/extract.mjs:93` | `includes('子代理')` 使会话被整体误标 | Low |
| D115 | `src/recap/todo-state.mjs:9,98` | `undo` 可连续执行，状态机允许来回翻转 | Low |
| D116 | `src/recap/todo-state.mjs:36-42` | `findTodoByKey` 全表扫描并逐行算 sha256 | Low |
| S13 | `src/accounts/authorization.mjs:10-11` | 查表未做 own-property 校验 | Low |
| S20 | `src/realtime/auth-token.mjs:11-24` | `chmod 0o600` 在 Windows 不映射 ACL | Low |
| S21 | `src/realtime/server.mjs:309-313,557` | 状态码靠消息字符串匹配 | Low |
| S22 | `src/realtime/report-page.mjs:129` | `table()` 不转义，依赖调用方隐式契约 | Low |
| S23 | `src/adapters/miaoshou.mjs:78-88` | 正则先跑全串再截断，存在 ReDoS 面 | Low |

## 1.5 架构缺陷索引（A01-A15，详述见第 3 节）

架构项不进上面的严重度排序表，因为它们全部是“结构性成因”而非独立可复现的故障点；它们与上表的 D/S 项是因果交叉关系（如 A03 直接产出 D58，A04 直接产出 D48/D50）。

| ID | 位置 | 问题 | 严重度 | 优先级 |
| --- | --- | --- | --- | --- |
| A01 | `src/report/engine.mjs:319-972` | 单函数 653 行装 14 类报表 | High | P2 |
| A02 | `src/report/cost.mjs:27-76`、`matrix.mjs:101-154`、`billing.mjs:26-44`、`engine.mjs:148-158` | 同一套九列 GROUP BY 抄四份 | High | P2 |
| A03 | `src/adapters/*` | 工具函数与 IO 骨架大量重复（toInt 6 份、walker 8 份、切块 6 份、projectKey 4 份算法各异） | High | P2 |
| A04 | `src/adapters/file-state.mjs` vs `codebuddy.mjs:366`、`dsh.mjs` | 轮转/游标逻辑分裂两套 | High | P2 |
| A05 | `src/realtime/server.mjs` | 单文件 659 行职责过载 | Medium | P2 |
| A06 | `src/realtime/server.mjs:309-313,557` | 错误分类靠消息前缀匹配 | Medium | P2 |
| A07 | `src/realtime/server.mjs:319-345` vs `src/mcp/usage.mjs:44-67` | `readBody` 双实现语义分裂 | Medium | P2 |
| A08 | `src/adapters/dsh.mjs:24` | 跨适配器 import 造成耦合 | Low | P3 |
| A09 | `src/adapters/base.mjs:72` | `chunked` 只是声明，无人实现 | Medium | P3 |
| A10 | `src/cli.mjs:55`、`:1187-1239` | 命令注册三处维护（`COMMANDS` 零引用） | Medium | P2 |
| A11 | `src/config.mjs:125-133` vs `desktop/settings.mjs:44-48` | 两套配置持久化，正确性不同 | Medium | P2 |
| A12 | `src/store/backup.mjs:125`、`src/store/restore.mjs:32` | `countQuery` 模板拼进 SQL | Low | P3 |
| A13 | `src/adapters/index.mjs:17,35` | 注册表重复 id 静默覆盖，未知 source 静默跳过 | Low | P3 |
| A14 | `src/store/events.mjs:167` | 事件插入后逐条回读（N+1） | Medium | P2 |
| A15 | `src/realtime/collector.mjs:45` | 无跨进程互斥，`ticking` 只是进程内单飞 | Medium | P2 |

---

# 2. 一、代码缺陷

## 2.1 P0 级

### D53 `backup restore --apply=true` 静默降级为 dry-run

**位置**：`src/cli.mjs:1057`、`src/cli.mjs:1063`

```js
if (flags.apply === true && flags['dry-run'] === true) throw new Error('backup restore accepts either --dry-run or --apply');
...
apply: flags.apply === true,
```

**成因**：`parseArgs` 对 `--key=value` 形式走 `src/cli.mjs:69-70`，返回的是字符串：

```js
const eq = token.indexOf('=');
if (eq !== -1) { flags[token.slice(2, eq)] = token.slice(eq + 1); continue; }
```

于是 `--apply=true` 得到 `flags.apply === "true"`，严格比较 `=== true` 失败。而 `--apply`（空格形式）走 `:76` 分支得到布尔 `true`，两者行为不同。

**影响**：数据恢复场景下最危险的失败方向——用户以为已经恢复，实际什么都没做，退出码还是 0。同时 `:1057` 的互斥检查也失效：`--apply=true --dry-run=true` 不会报错，会静默按 dry-run 跑。

**修法**：`parseArgs` 对已知布尔型 flag 维护白名单，`=` 形式的值做 `value === 'true'` 归一；`apply` 的读取改成 `flags.apply === true || flags.apply === 'true'`。互斥检查用归一后的值。

**严重度** High · **优先级** P0 · **置信度** 确定

---

### D46 MiniMax 越界时间戳抛 RangeError，整源永久停摆

**位置**：`src/adapters/minimax.mjs:145`，`toInt` 在 `:41-45`

```js
function toInt(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? Math.trunc(num) : null;
}
...
endedAt: timestamp !== null ? new Date(timestamp).toISOString() : null,
```

**成因**：`toInt` 只保证结果是有限整数。`Number.isFinite(1e300)` 为真，`Math.trunc(1e300)` 仍是 `1e300`，而 `new Date(1e300).toISOString()` 抛 `RangeError: Invalid time value`。该行在 `parseMiniMaxLines` 内，函数里只有 `JSON.parse` 有 try/catch（`:115-120`），异常直接穿出。

**影响**：异常穿到 `src/store/ingest.mjs:202-204` 被捕获后记 `run.error`，但 `cursor: previous?.cursor ?? null` 不前进。下一个 tick 读到同一条记录又炸。该源从此零采集，界面上只剩一行 `last_error`。触发条件只是上游把 `timestamp` 写成秒/微秒或浮点——这类漂移在日志格式里很常见。

**修法**：`toInt` 之后加 `isValidDateRange` 检查（如 `|ms| < 8.64e15`），越界返回 null 并 `badLines += 1`；把整行 `events.push` 包进 try/catch，单行失败只记 `badLines`。

**严重度** High · **优先级** P0 · **置信度** 确定

---

### D47 SQLite 源把库版本号当 schema cookie

**位置**：`src/adapters/sqlite-state.mjs:17`

```js
changeCounter: header.readUInt32BE(24),
schemaCookie: header.readUInt32BE(96),
```

**成因**：SQLite 数据库头是 100 字节。offset 24 是 file change counter，offset 40 是 schema cookie，offset 96 是 `SQLITE_VERSION_NUMBER`（写入方库版本，如 3045000）。读到 96 就是拿到了“上游用什么版本的 SQLite 写的这个库”。

**影响**：双向都错。

1. 上游 IDE 升级内置 SQLite → 版本号变化 → `sqliteSourceRebuilt`（`:28`）返回 true → 该源全量 purge 重灌。重建本身有代价（qoder 的 O(n²) 重建见 D56），且期间数据短暂不可见。
2. 真正的 schema 变更（表结构变了）不被这条判定捕获，只能等查询报错。

**修法**：改成 `header.readUInt32BE(40)`。同时加一条单测，用真实 SQLite 文件断言读到的 schema cookie 与 `PRAGMA schema_version` 一致。

**严重度** High · **优先级** P0 · **置信度** 确定

---

### D48 CodeBuddy 轮转判定缺文件身份

**位置**：`src/adapters/codebuddy.mjs:366-367`

```js
const rotated = prev !== undefined && file.size < prev.offset;
const unchanged = prev && !rotated && prev.size === file.size && prev.mtimeMs === file.mtimeMs && prev.offset === file.size;
```

**成因**：全仓唯一不使用 `file-state.mjs` 的文件适配器（其他源走 `identity + head + anchor` 三重判定）。这里只比“新尺寸小于旧 offset”。

**影响**：

- 日志被同名替换（IDE 重启、按天目录复用），新文件恰好比旧 offset 长 → 从旧 offset 续读 → 半行错位、整段历史丢失，且不进 `rotatedFiles`（不触发清理）。
- `size + mtime` 都没变但内容换了 → 整文件漏采。

两种都是静默的，`coverage` 依然显示正常。

**修法**：迁到 `file-state.mjs` 的 `identity + head` 判定，与 raccoon/codearts 统一。

**严重度** High · **优先级** P0 · **置信度** 确定

---

### D49 dsh / raccoon 类型硬判静默丢记录

**位置**：`src/adapters/dsh.mjs:260`、`src/adapters/raccoon.mjs:162`

```js
if (!Number.isFinite(data.turn) || !Number.isFinite(data.step)) continue;
```

**成因**：同文件里明明有 `toInt()`（`dsh.mjs:45`、`raccoon.mjs:30`）却在这里不用。上游把 `turn`/`step` 写成字符串 `"3"` 即整条 `continue`。

**影响**：全量用量静默消失，且不 `badLines += 1`。`coverage.steps` 与 `badLines` 都为零，事后完全无法察觉。这两个源是 dsh 与 raccoon，恰是默认启用且数据量最大的两个。

**修法**：改成 `const turn = toInt(data.turn); if (turn === null) { badLines += 1; continue; }`，`step` 同理。

**严重度** High · **优先级** P0 · **置信度** 确定

---

### D50 无上限整文件读入内存

**位置**：`src/adapters/file-state.mjs:120`、`src/adapters/codebuddy.mjs:396`、`src/adapters/dsh.mjs:516`

```js
const buffer = Buffer.alloc(before.size - offset);   // file-state.mjs:120
const buffer = Buffer.alloc(length);                  // codebuddy.mjs:396
buffer = await fs.readFile(file.path);                // dsh.mjs:516
```

**成因**：三个地方都按“文件剩余大小”一次性分配缓冲。增量是按行/帧做的，但字节层面是整块读。`dsh.mjs:506-507` 的注释明确说这是有意为之（“Multi-frame files are decoded whole: the frame boundary is the only safe resume unit, and per-file decode measured ~55 ms on a 9 MB session”），即在 9MB 量级上做了测量并接受，但没有设上限。

**影响**：GB 级 `history.jsonl` / `.log` / dsh 会话文件直接吃满堆。Node 24 的 `MAX_LENGTH` 名义上是 2^53，实际 `Buffer.alloc` 受 V8 堆上限约束，超限抛 `ERR_OUT_OF_RANGE` 或 `RangeError`，异常被 `src/store/ingest.mjs:202` 吞成 `run.error`，该源长期零进展。首次接入一个历史很长的项目就会撞上。

**修法**：`file-state.mjs` 与 `codebuddy.mjs` 改分块读（如 4MB 一块）用 `lastIndexOf('\n')` 对齐行边界（这个模式仓里已有六份实现，见 A03）。`dsh.mjs` 的整帧解码是设计决定，加一个硬上限（如 256MB）+ 超限时明确报 `file_too_large` 而不是静默失败，即可。

**严重度** High · **优先级** P0 · **置信度** 确定

---

### D51 `intervalHours` 为 NaN 时每 60 秒做一次全库备份

**位置**：`src/store/backup-worker.mjs:26`、`:46`

```js
intervalHours: Math.max(1, Number(block.intervalHours ?? 24)),
...
if (!force && Date.now() - lastRunAt < cfg.intervalHours * 3600000) return null;
```

**成因**：`Math.max(1, NaN)` 返回 `NaN`（`Math.max` 遇 NaN 全返回 NaN，不是 1）。`Date.now() - lastRunAt < NaN` 恒为 false，节流形同不存在，而 `:90` 每 60 秒触发一次 tick。

**影响**：配置里写 `"intervalHours": "24h"` 即每 60 秒 `VACUUM INTO` 一份全库快照。磁盘被快速写满，然后备份自身因为写不下而失败——恰好把用户最需要备份的时候变成最没空间的时候。同时每次全库 VACUUM 会锁库，采集侧跟着超时。

**修法**：`const n = Number(block.intervalHours); intervalHours = Number.isFinite(n) && n >= 1 ? n : 24;`，非法值走 `error` 字段报告（这个文件已有该机制，`:28-30`）。

**严重度** High · **优先级** P0 · **置信度** 确定

---

### D52 `serve --interval` / `--buffer` 无校验

**位置**：`src/cli.mjs:939`、`:981-982`

```js
const ring = new RingBuffer(Number(flagString(flags, 'buffer') ?? 500));
activeIntervalMs: Number(flagString(flags, 'interval') ?? ... ?? 1000),
```

**成因**：只做 `Number()`，无 `Number.isFinite`、无范围校验。对比 `src/realtime/collector.mjs:114-115` 的 `setIntervals` 有校验，构造入参却没有。

**影响**：

- `lens serve --interval abc` → `Number('abc')` 是 NaN → Node 的 `setTimeout(fn, NaN)` 降级为 1ms 并打一条 `TimeoutNaNWarning` → collector 进入 1ms 轮询，CPU 打满。
- `--buffer abc` → `RingBuffer(NaN)` 的 `items.length > NaN` 恒 false → 永不淘汰 → 实时缓冲无界增长直至 OOM。

**修法**：抽一个 `numberFlag(flags, key, {min, max, fallback})`，所有数值 flag 走它。

**严重度** High · **优先级** P0 · **置信度** 确定

---

## 2.2 P1 级（节选说明，完整清单见总表）

### D54 延迟事务先读后写，busy_timeout 救不了 BUSY_SNAPSHOT

**位置**：`src/store/credits.mjs:93,102,104`、`src/store/activity.mjs:73,82,84`

```js
if (transaction) db.exec('BEGIN');       // 93 —— deferred
const prior = existing.get(...);          // 102 —— 建立读快照
const inserted = insert.run(...);         // 104 —— 升级为写
```

**成因**：`BEGIN` 是 deferred 事务。WAL 模式下读事务先建立快照，若其他进程（CLI 采集或 serve）在此之后提交了写，本连接再升级为写会立即返回 `SQLITE_BUSY_SNAPSHOT`，**busy handler 不被调用**，`src/db/index.mjs:33` 的 `busy_timeout=5000` 完全无效。

**影响**：CLI 与 serve 同时采集时随机整批失败（批量 upsert 整体 ROLLBACK），表现为采集丢轮次。`test/db-busy.test.mjs` 只覆盖了“无读直接写”的场景，掩盖了这条路径。

**修法**：需要读后写的批量操作改用 `BEGIN IMMEDIATE`（仓里 `src/config.mjs:125` 已是这个写法），或把“先读判重”改成纯写 + `ON CONFLICT`。

**严重度** High · **优先级** P1 · **置信度** 确定

---

### D55 activity 表第二个唯一索引导致静默丢行

**位置**：`src/store/activity.mjs:68,84-89`，索引定义在 `src/db/migrations.mjs:500`

```js
const insert = db.prepare(`INSERT OR IGNORE INTO activity_session (${ACTIVITY_COLUMNS.join(', ')}) VALUES (${placeholders})`);
...
if (changes === 0) continue;   // 既不 inserted++ 也不进 bad / duplicates
```

**成因**：`activity_session` 除主键 `(source, session_id, agent_id)` 外还有 `UNIQUE(source, raw_ref)`。代码只按主键判存在，忽略了第二个唯一索引。

**影响**：`raw_ref` 相同但 `session_id`/`agent_id` 变化的行被永久丢弃，且不进 `bad`、不进 `duplicates`，`run.activityBad` 失真。会话归属改变（重命名、切换 agent）时会静默少一行。

**修法**：`changes === 0` 时做一次 `SELECT` 定位冲突索引，按结果记 `duplicates` 或 `bad`；或把 `raw_ref` 的唯一性显式建模成 UPSERT。

**严重度** High · **优先级** P1 · **置信度** 确定

---

### D56 Qoder 校准因子每变必全量重建

**位置**：`src/adapters/qoder.mjs:218-220`

```js
const factorsChanged = factorSignature(calibration) !== factorSignature(prevCalibration);
const rebuild = files.length > 0 && (pendingRebuild || rotatedSet.size > 0 || factorsChanged || staleParser);
```

**成因**：`calibration` 的 `sums` 随每条带 recorded token 的记录变化，于是 `factorSignature` 每次都不同。只要新增一条记录就 `rebuild`，进入 `:223-264` 从 offset 0 重读**所有** jsonl，配合 ingest 的 purge + reinsert 全表重写。

**影响**：真实使用中每条新消息都触发一次全库重解析。历史越长越慢，呈 O(n²)。这是 qoder 源最常见的性能投诉来源。

**修法**：把“校准因子变化”与“需要重解析”解耦。因子变化只需重算金额（一次 UPDATE），不需要重读文件；只有 `pendingRebuild`/`rotatedSet`/`staleParser` 才触发重建。

**严重度** High · **优先级** P1 · **置信度** 确定

---

### D57 Qoder cursor 里存无界样本数组

**位置**：`src/adapters/qoder.mjs:149`、`src/qoder/calibration.mjs:17,23`

```js
let sums = { ...prevSums };                                    // 浅拷贝
(bucket.pairsIn ??= []).push([rec.tokensIn, rec.tokensInEst]); // 原地改 bucket
```

**成因**：`{...prevSums}` 只复制顶层，`bucket` 是同一对象引用，`accumulateRecords` 原地 push。`pairsIn`/`pairsOut` 每条记录存一对样本，最终整份 `sums` 序列化进 `source_state.cursor`（`qoder.mjs:289`）。

**影响**：cursor 随历史无限膨胀。`source_state` 每轮被读写，JSON 序列化/反序列化成本线性增长；同时旧 cursor 的 `sums` 被同步污染，`qoder.mjs:216`/`:235` 的错误路径复用 `prevSums` 时拿到的是已被改写的值。

**修法**：样本只保留固定窗口（如最近 500 对）或改成流式充分统计量（sum/sumsq/count），不存原始对。

**严重度** High · **优先级** P1 · **置信度** 确定

---

### D58 两个 SQLite 源未设 busy_timeout

**位置**：`src/adapters/qoder-credits.mjs:30`、`src/adapters/zcode.mjs:8`

```js
const db = new DatabaseSync(dbPath, { readOnly: true });
```

**成因**：三处 `openSource` 实现里只有 `src/adapters/miaoshou.mjs:61` 设了 `PRAGMA busy_timeout = 2000`。同仓 `src/db/index.mjs:33` 对自家库都设了 5000ms，口径不一致。

**影响**：上游 IDE 正在写库时 `BEGIN`/读直接抛 `SQLITE_BUSY`，整源该 tick 失败。IDE 活跃时采集会周期性断流。

**修法**：抽 `adapters/sqlite-source.mjs`（见 A03），统一 open + busy_timeout + identity + rebuild 判定。

**严重度** High · **优先级** P1 · **置信度** 确定

---

### D59 轮转分支不清 credit_event，重复计费

**位置**：`src/store/ingest.mjs:135-138`

```js
run.rowsRemoved += deleteEventsByRawRefPrefix(db, adapter.id, `${relPath}:`);
if (activity) run.rowsRemoved += deleteActivityByRawRefPrefix(...);
```

**成因**：rebuild 分支（`:118`）会调 `purgeRebuildCredits`，轮转分支不删。

**影响**：文件轮转后旧积分行残留，与新文件重复计费。积分是钱，这条影响面直接。

**修法**：轮转分支补 `deleteCreditsByRawRefPrefix`。

**严重度** High · **优先级** P1 · **置信度** 较可能（需确认轮转路径下 credit_event 的 raw_ref 前缀格式）

---

### D60 妙手单侧 usage 整条丢弃

**位置**：`src/adapters/miaoshou.mjs:174-177`

```js
if (input === null || output === null) { badEvents += 1; continue; }
```

**成因**：要求两侧 token 都在。对比 `minimax.mjs:128` 缺失记 0、`zcode.mjs` 单侧保留。

**影响**：仅缺 `output_tokens` 的完成事件被整条丢，已消耗的 input 也归零。三家源对同一件事三种口径，聚合后的 token 总量无法互相校验。

**修法**：缺失侧记 0，保留记录，用 `token_quality` 标记不完整（这套机制已存在）。

**严重度** High · **优先级** P1 · **置信度** 确定

---

### D61 Qoder 畸形行永久静默丢弃

**位置**：`src/qoder/parse.mjs:61-65`、`src/adapters/qoder.mjs:297`

```js
try { entry = JSON.parse(line); } catch { continue; }
...
badLines: 0,   // 硬编码
```

**成因**：行已被计入 `consumed`（`parse.mjs:56`），offset 前进，永不重试，且无计数。外层 `badLines: 0` 是硬编码；`processEntry` 的 try/catch（`:66-70`）同样全吞。

**影响**：上游 schema 漂移时数据静默消失，`coverage` 显示 complete。与 D49 同类，但这里连 `continue` 前的计数都没有。

**修法**：`catch { badLines += 1; continue; }`，并把 `badLines` 真实透出。

**严重度** High · **优先级** P1 · **置信度** 确定

---

### D62 Qoder 兜底 event_id 依赖块内偏移

**位置**：`src/qoder/parse.mjs:150`

```js
id: entry.uuid ?? `${fileMeta.sessionId}:${state.offset}:${records.length}`
```

**成因**：`state.offset` 在整个块解析期间不变，只靠 `records.length` 区分。上游插入或删除一行，后续所有记录的 `records.length` 全部错位。

**影响**：同一请求换 id → `INSERT OR IGNORE` 失效 → 重复计费。这正是 D56 全量重建时会踩的路径。

**修法**：兜底 id 用内容哈希（`sha256(sessionId + lineText)`），与行位置解耦。

**严重度** High · **优先级** P1 · **置信度** 较可能

---

### D63 ZCode 查询依赖 session 表但 discover 不校验

**位置**：`src/adapters/zcode.mjs:64`、`:80-81`

```js
FROM model_usage m LEFT JOIN session s ON m.session_id = s.id
```

**成因**：`discover` 只校验 `model_usage` 存在。

**影响**：上游删掉 `session` 表时 prepare 抛错，`discover` 仍返回 available，每 tick 失败且永远不降级——用户看到“源正常但没有新数据”。

**修法**：`discover` 校验查询涉及的全部表；或把 `LEFT JOIN` 改成子查询，表缺失时降级为不取 session 字段。

**严重度** High · **优先级** P1 · **置信度** 较可能

---

### D64 / D65 计价日历只覆盖 2026 且无调休

**位置**：`src/pricing/holidays.mjs:22`、`pricing/holidays.json`（在仓库根，不在 `src/` 下）、`src/pricing/peak.mjs:48`、`src/pricing/store.mjs:108-120`

```js
if (!localDate || timezone !== HOLIDAY_CALENDAR_TIMEZONE || !years.has(localDate.slice(0,4))) {
  return { isHoliday: false, covered: false, version: null };
}
...
rule.weekdays?.includes(Number(dow)) ?? true   // 默认 [1,2,3,4,5]
```

**成因**：`holidays.json` 实测 `version: "2026.11.25"`、`ranges` 共 7 段，覆盖年份集合为 `["2026"]`，无调休补班记录。`cost.mjs:22` 在 `covered: false` 时仍照常判峰谷，而 `cost.mjs:57` 对外声称 `excludeHolidays` 默认 true。

**影响**：两个方向相反的误差。2025/2027 的法定假日按工作日高峰计价 → 系统性高估；调休上班的周六被判低谷 → 低估。行级不标记，只有 `summary.peakCalendarCovered` 一个汇总位，用户在报表上看不出哪些行是猜的。

**修法**：`covered: false` 时金额标记为 `estimated: false` 并在 UI 显式提示；`holidays.json` 增加 `makeupWorkdays` 段；年份不覆盖时拒绝出峰谷金额而不是猜。

**严重度** High · **优先级** P1 · **置信度** 确定（已用 `node -e` 读出实际覆盖年份）

---

### D66 布尔 flag 吞掉位置参数

**位置**：`src/cli.mjs:75-80`

```js
if (next === undefined || next.startsWith('--')) { flags[key] = true; }
else { flags[key] = next; index += 1; }
```

**成因**：只以 `--` 前缀判断“是否带值”，不区分布尔型与取值型 flag。

**影响**：`lens report --json cost` → `flags.json = "cost"`，`positional = []`，report 退化为默认 kind，用户要的 `cost` 报表没出来。`--json=false` 得到字符串 `"false"`，真值判断仍输出 JSON。

**修法**：每个命令声明 flag 规格（布尔 / 取值 / 可选取值），解析器按规格消费。这个改动同时解掉 D102（未知参数静默忽略）。

**严重度** High · **优先级** P1 · **置信度** 确定

---

### D67 快照窗口只在读取时裁剪

**位置**：`src/realtime/snapshot-state.mjs:91`、`:109`

```js
window.push({ source: row.source, ... });          // 每条事件都 push
...
window = window.filter((row) => row.ts_utc >= since);   // 只在 snapshot() 里
```

**成因**：唯一的裁剪在 `snapshot()` 内。而 `snapshot()` 只在客户端拉 `/snapshot` 时被调用。

**影响**：只调 `/api/report`、不调 `/snapshot` 的会话（或客户端关闭后进程继续跑）会让 `window` 永久累积当日全部事件。一个跑满一天、事件密集的 serve 进程会稳定吃内存。

**修法**：`push` 时按 `ACTIVE_WINDOW_MS` 做惰性裁剪（如每 N 次 push 触发一次），或改成环形结构。

**严重度** High · **优先级** P1 · **置信度** 确定

---

### D83 DST 时区日切错一天

**位置**：`src/time.mjs:121-128`、`:89-94`

```js
const offset = localOffsetMs(new Date(guess - ms), timezone);   // 单次修正
```

**成因**：`startOfLocalDay` 先用 `Date.UTC` 造本地午夜再用单次 offset 修正，跳变日不收敛；`parseWall` 的 end 用 `23:59:59.999` 拼接后 `wallMatches` 回验在跳变日仍相等，故未拦下。

实测（`America/Santiago` 2026-04-05）：`startOfLocalDay` 返回 `2026-04-05T03:00:00.000Z`，而该时刻 `localDayKey` 为 `2026-04-04`，差一天。`since=2026-09-05&until=2026-09-06` 得 `until=2026-09-07T02:59:59.999Z`，多出一天。

**影响**：DST 时区的 `today`/`7d`/自定义区间整体错一天。默认 `Asia/Shanghai` 无 DST，所以默认配置不受影响——但 `config.timezone` 是可配的。

**修法**：offset 修正改成迭代到稳定（最多两次）；`parseWall` 的 end 用 `startOfNextDay` 减 1ms 而不是硬拼 `23:59:59.999`。

**严重度** High · **优先级** P1 · **置信度** 确定（已实测）

---

## 2.3 P2 / P3 级要点（完整表见第 1 节）

**报表口径类**：`src/report/engine.mjs:523,544-548` 的二次截断（先 SQL `LIMIT` 再 `.slice`）让 top-N 不是真 top-N，被挤出的是 token 更高的行；`src/pricing/amounts.mjs:5-7` 让 0 元币种进入币种集合，使单币种合计变 null；`src/report/matrix.mjs:288` 与 `src/report/cost.mjs:236-240` 在多币种时拿不同量纲的金额当同一标尺排序。这三条合起来的效果是：报表在边界条件下静默给出错误的排序与合计。

**limit 未校验**：`engine.mjs:911,523,699`、`cost.mjs:201`、`matrix.mjs:291` 全是裸 `Number(flagString(...))`。SQLite 里 `LIMIT -1` 就是无限制，`LIMIT NaN` 转 NULL 同样无限制——`lens report --limit -1` 会把全表拉出来。而 `matrix.mjs:292` 的 `all.slice(0, NaN)` 得到空数组。同仓 `activity.mjs:51-52` 已有 `Math.max(1, Math.min(1000, ...))` 的正确写法。

**事务与锁**：`src/store/backup.mjs:87,91` 的 `unlinkSync` 无 try/catch，单个文件被占用就让整次备份抛错，而快照其实已落盘，`lastRunAt` 还被推进，状态自相矛盾。`src/store/calibration.mjs:8,22` 无条件 `BEGIN`/`ROLLBACK`，被事务内调用会抛 “cannot start a transaction within a transaction”。

**CLI 卫生**：`src/cli.mjs:243,257` 的 `closeDatabase` 在 for-await 循环之后而非 finally 内（对比 `:752-764` recap 的正确写法），扫描中途抛错即漏关，Windows 下残留文件锁。`:1037-1052` 用 `process.exit(0)` 会截断 stdout flush 与未完成写盘，且 SIGINT/SIGTERM 重复触发会二次进入 shutdown。`:55` 定义的 `COMMANDS` 全文零引用，实际分发在 `:1187-1239` 硬编码 switch，新增命令要改三处。

**适配器一致性**：`doubaowork.mjs:383-384` 的 unchanged 判定缺 `offset === size`（`minimax.mjs:246`、`workbuddy.mjs:305` 都有），上游不再写入时尾行永久丢失。`codearts.mjs:15-16` 用 `Date.parse` 把无时区时间按进程本地时区解释，`sourceConfig.timezone` 完全未使用。`qoder/scan.mjs:27` 的 `depth === 0 || !SKIP_DIRS.has(...)` 让根层的 `node_modules`/`.git` 不被跳过。

**复盘**：`src/recap/store.mjs:310` 丢弃了 `loadCursor` 返回的 `needsReset`，游标版本不符时 `prev` 为空、`reset` 为 true，但 `clearSession` 只在 `rebuild` 时执行，`applyRows` 仍累加 → 计数翻倍。`expanded-store.mjs:185` 的 `if (!text) continue;` 跳过 `saveSourceState`，而无文本帧的 dsh 会话文件每 30 秒被完整重读重解。

---

# 3. 二、架构缺陷

### A01 `engine.mjs` 单函数 653 行装 14 类报表

**位置**：`src/report/engine.mjs`（1141 行），`buildReport` 在 `:319-972`

**成因**：14 个报表 kind（reconcile / latency / weekly / monthly / hourly / session / project / heatmap / composition / status 等）用一个大 switch/if 链分发，共享同一个 `queryClause`/`queryParams` 上下文。

**影响**：任何单报表改动都要在 653 行里定位；新增一类报表必须复制整段骨架；单测只能整体快照，无法按报表隔离。这也是下面 A02 重复代码的温床。

**修法**：按 kind 拆成 `report/kinds/*.mjs`，每个导出 `build(ctx)`，注册表分发。共享的时间过滤与 credit 合并抽成 `ctx` 能力。

**严重度** High · **优先级** P2

---

### A02 同一套九列 GROUP BY 在四个文件里各写一遍

**位置**：`src/report/cost.mjs:27-76`、`src/report/matrix.mjs:101-154`、`src/report/billing.mjs:26-44`、`src/report/engine.mjs:148-158`

**成因**：`substr(ts_utc,1,10)` / `strftime('%H')` / `%M` + `MIN(ts_utc)` 这套分桶表达式被复制四份。

**影响**：峰谷口径或分桶规则改一次要动四处，且已经出现细节漂移（`engine.mjs:356-362` 的 `estimatedModels` 就不套时间过滤）。

**修法**：抽 `report/buckets.mjs`，导出 `dayBucket(column)`/`hourBucket(column)`/`minuteBucket(column)` 常量表达式与对应的 `GROUP BY` 片段。

**严重度** High · **优先级** P2

---

### A03 工具函数与 IO 骨架大量重复

**位置与计数**（全部逐字复制）：

| 函数 | 份数 | 位置 |
| --- | --- | --- |
| `toInt` | 6 | `dsh.mjs:45`、`raccoon.mjs:30`、`codebuddy.mjs:59`、`minimax.mjs:41`、`workbuddy.mjs:87`、`zcode.mjs:11` |
| `toToken`（变体） | 2 | `codearts.mjs:7`、`miaoshou.mjs:21` |
| `projectKeyFromPath` | 4，算法各异 | `raccoon.mjs:39`、`codearts.mjs:19`、`miaoshou.mjs:32`、`workbuddy.mjs:73` |
| 递归 walker | 8 | `codebuddy.mjs:104`、`codearts.mjs:26`、`dsh.mjs:430`、`raccoon.mjs:376`、`doubaowork.mjs:166`、minimax、workbuddy、qoder |
| `lastIndexOf('\n')` 切块 | 6 | `minimax.mjs:271`、`workbuddy.mjs:342`、`doubaowork.mjs:407`、`codearts.mjs:227`、`codebuddy.mjs:409`、`raccoon.mjs:478` |
| `openSource`/`openReadOnly` | 3 | `miaoshou.mjs:58`、`qoder-credits.mjs:29`、`zcode.mjs:7` |

**影响**：`projectKeyFromPath` 四份算法不同（一份替换分隔符、一份归 `-`、一份取相对路径首段），同一个 cwd 在不同源会得到不同 `project_key`，维度聚合必然分裂。`openSource` 三份的 `busy_timeout` 差异直接产生了 D58。

**修法**：抽 `adapters/util.mjs`（toInt/toToken）、`adapters/walk.mjs`（walker）、`adapters/line-source.mjs`（切块 + offset + anchor）、`adapters/sqlite-source.mjs`（open + busy_timeout + identity + rebuild 判定）。`projectKey` 收归 `src/report/project-key.mjs` 一处。

**严重度** High · **优先级** P2

---

### A04 轮转/游标逻辑分裂两套

**位置**：`raccoon`/`codearts` 走 `src/adapters/file-state.mjs`（identity + head + anchor + 快照 guard）；`dsh`/`codebuddy` 手写 `size`/`mtime` 比较（`codebuddy.mjs:366`、`dsh.mjs` 内）。

**成因**：`file-state.mjs` 是后加的，两个老适配器没迁。

**影响**：这正是 D48 与 D50 的土壤。两套实现的正确性不在同一水平，而用户看不出哪个源用了哪套。

**修法**：同 A03，强制全部文件适配器走 `file-state.mjs`。

**严重度** High · **优先级** P2

---

### A05 `server.mjs` 单文件 659 行职责过载

**位置**：`src/realtime/server.mjs`

**成因**：路由分发、鉴权、版本缓存、SSE 广播、10 个业务 handler、配置写回全在一个闭包里。

**影响**：新增端点要改 4 处（路由表、handler、错误分档、缓存键）；错误分类只能靠 `message.startsWith(...)`（见 A06）。

**修法**：拆 `server/routes/*.mjs`，每路由声明 `{method, path, public, handler, errors}`；错误分类改为携带 `code` 的自定义错误类。

**严重度** Medium · **优先级** P2

---

### A06 错误分类靠消息前缀匹配

**位置**：`src/realtime/server.mjs:309-313`、`:557`

```js
error instanceof RangeInputError || CreditLedgerInputError || error.code === 'invalid_todo_action'
  || 'invalid_todo_transition' || message.startsWith('unknown report kind') || message.startsWith('invalid days')
```

**成因**：早期没有统一错误类型，逐个补 `instanceof` 与字符串前缀。

**影响**：改一句文案就静默从 400 变 500。`src/accounts/service.mjs:15` 抛的是无 `code` 的普通 `Error`，`:557` 的 `error?.message === 'account not found'` 同理脆弱。

**修法**：定义 `HttpError { status, code }`，业务层只抛这个。

**严重度** Medium · **优先级** P2

---

### A07 `readBody` 双实现语义分裂

**位置**：`src/realtime/server.mjs:319-345`（parse 失败 → 500）vs `src/mcp/usage.mjs:44-67`（失败 → 400 `-32700`，且用 `Buffer.concat` 正确累计字节）

**影响**：同一概念两套行为；MCP 那份是对的，HTTP 那份两处都错（见 S02、S04）。

**修法**：抽 `src/realtime/body.mjs`，两处共用。

**严重度** Medium · **优先级** P2

---

### A08 跨适配器 import 造成耦合

**位置**：`src/adapters/dsh.mjs:24` 从 `raccoon.mjs` 导入 `projectKeyFromPath`

**影响**：import dsh 会连带加载 raccoon 与 file-state。适配器本应是并列的叶子模块。

**修法**：随 A03 一并收到 `adapters/util.mjs`。

**严重度** Low · **优先级** P3

---

### A09 `base.mjs` 的 `chunked` 只是声明

**位置**：`src/adapters/base.mjs:72`

**成因**：`chunked` 声明了，但运行时并不校验游标是否真的带 `parseState`。`assertCrossChunkContinuity` 只出现在两个测试文件里，由 `scripts/verify-m38.mjs:54` 用字符串 grep 把关。

**影响**：契约靠文档与 grep 维持，新增适配器漏实现不会被发现。

**修法**：在 `resolveAdapters` 里对 `chunked: true` 的适配器断言导出 `parseState`/`serializeState`。

**严重度** Medium · **优先级** P3

---

### A10 命令注册三处维护

**位置**：`src/cli.mjs:55` 的 `COMMANDS` 零引用；实际分发在 `:1187-1239` 硬编码 switch；help 文本另有一份。

**影响**：新增命令易漏，`COMMANDS` 是死代码会误导后来者。

**修法**：删 `COMMANDS`，改成 `{ name, help, flags, run }` 注册表，switch 与 help 都从注册表生成。

**严重度** Medium · **优先级** P2

---

### A11 两套配置持久化，正确性不同

**位置**：`src/config.mjs` 的 `mutateConfig`（`:125` `BEGIN IMMEDIATE` + `:130` tmp `mode:0o600` + `:133` rename + EPERM 重试）vs `desktop/settings.mjs:44-48` 的 `saveSettings`（直接 `writeFileSync`）

**成因**：桌面端后加，没复用主配置的原子写。

**影响**：`saveSettings` 在 float 拖动每帧、main resize/move 400ms 防抖时被调用，同步阻塞主进程，且无 tmp+rename 意味着断电/崩溃会留下半截 JSON（下次 `loadSettings` 静默回退默认值，用户设置全丢）。文件无 `mode`，同机其他用户可读。

**修法**：抽 `src/atomic-write.mjs`（tmp + fsync + rename + mode），两处共用；`saveSettings` 加防抖。

**严重度** Medium · **优先级** P2

---

### A12 `countQuery` 模板拼进 SQL

**位置**：`src/store/backup.mjs:125`，另 `src/store/restore.mjs:32` 的 `FROM ${table}`

```js
rows = countQuery ? snap.prepare(`SELECT COUNT(*) AS n FROM ${countQuery}`).get().n : null;
```

**成因**：为了复用，把表名做成参数。

**影响**：**当前无注入面**——所有调用方传常量（`backup-worker.mjs:63`、`restore.mjs:218`、`scripts/restore-drill.mjs:30` 都传 `'usage_event'`；`restore.mjs` 的 `table` 来自常量 `COUNT_TABLES`）。但接口形状鼓励未来传入变量。

**修法**：改成 `assertTableName(name)`（正则 `^[a-z_][a-z0-9_]*$` + 与 `sqlite_master` 比对），或直接传枚举。

**严重度** Low · **优先级** P3

---

### A13 注册表重复 id 静默覆盖，未知 source 静默跳过

**位置**：`src/adapters/index.mjs:17`、`:35`

```js
registry.set(adapter.id, adapter);        // 重复 id 静默覆盖
...
// resolveAdapters 遇未知 source: continue
```

**影响**：`lens ingest --source 拼错` 退出码 0、无任何提示，什么也没采。

**修法**：重复 id 抛错；未知 source 抛错并列可用 id。

**严重度** Low · **优先级** P3

---

### A14 事件插入后逐条回读

**位置**：`src/store/events.mjs:167`

**成因**：`INSERT OR IGNORE` 后需要拿到真实行（含触发器改写后的值），于是重新 `SELECT *`。

**影响**：36 列 + 长 `raw_ref`，N+1 查询。批量 1 万事件即 1 万次往返。这个模式还直接导致了 D77（触发器把 `credits` 挪走后回读到 NULL）。

**修法**：`INSERT ... RETURNING *`（SQLite 3.35+，Node 22 内置的版本支持），一次拿到。

**严重度** Medium · **优先级** P2

---

### A15 无跨进程互斥

**位置**：`src/realtime/collector.mjs:45` 的 `ticking` 只是进程内单飞

**影响**：CLI 与 serve 同时运行会并发 ingest。事件层靠 DB `UNIQUE` 兜底，但 `rebuild` 的 purge + reinsert 交错时可能互删。`src/accounts/service.mjs:18-27` 的 `queues` 同理，CLI（`cli.mjs:991,1123` 各自 `createCredentialStore()`）与 serve 可跨进程并发操作同一账号。

**修法**：ingest 层加一个基于文件的进程锁（`src/store/restore.mjs:148-165` 已有 `acquireRestoreMutex` 的实现可复用），或把 rebuild 改成幂等的版本化写入。

**严重度** Medium · **优先级** P2

---

# 4. 三、安全问题

先说结论：**没有 Critical，没有发现可被远程利用的注入或提权链**。以下按可利用性排序。

### S01 `/report` 免鉴权下发凭据 cookie，且缺 `frame-ancestors`

**位置**：`src/realtime/server.mjs:566`、`:573`、`:576`

```js
const publicRoute = req.url === '/health' || req.url === '/report';   // 566
'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:"   // 573
'Set-Cookie': `lens_auth=${bootToken}; Path=/; HttpOnly; SameSite=Strict; Max-Age=3600`   // 576
```

**成因**：`/report` 为了让用户点开链接就能看，设计成免鉴权，但它在响应里直接把 boot token 写进 cookie。同时 CSP 没有 `frame-ancestors`，全文件也没有 `X-Frame-Options`。

**影响**：任意网页可以 iframe 嵌入 `http://127.0.0.1:8787/report`，页面内的 POST（重载、切换采集间隔、关备份、吊销账户）是同源请求，携带 cookie 且 `Origin` 合法，能通过 `trustedLoopbackSource`。用户被诱导点击即完成操作，无需知道 token。

**缓解现状**：`SameSite=Strict` 让跨站顶层导航拿不到 cookie，但 iframe 场景下 cookie 是同源发送的，Strict 不拦。`sec-fetch-site` 检查对 iframe 内发起的同源请求返回 `same-origin`，同样不拦。

**修法**：`:573` 加 `frame-ancestors 'none'`，响应头加 `X-Frame-Options: DENY`。更彻底的做法是 `/report` 不直接下发 cookie，改成页面加载时用一个一次性 code 换 cookie。

**严重度** High · **优先级** P1 · **置信度** 缺头与免鉴权确定，端到端可利用较可能（需用户点击）

---

### S02 请求体按字符数限长，且逐块 toString 破坏多字节

**位置**：`src/realtime/server.mjs:322-325`

```js
req.on('data', (chunk) => {
  body += chunk;
  if (body.length > maxBytes) { ... }
});
```

**成因**：两个错误叠在一起。

1. `body.length` 是 UTF-16 码元数，不是字节数。`maxBytes` 的实际约束放大到约 3 倍。
2. `body += chunk` 对每个 Buffer 独立调 `toString('utf8')`。跨 TCP 分片的多字节序列被替换成 U+FFFD。

**影响**：字节上限形同虚设（64KB 的名义上限实际可到约 192KB）；中文或 emoji 载荷（`modelKey`、`alias`、`note`）恰好跨 chunk 时 JSON 损坏 → 500，且用户看到的是“服务器错误”，无法自查。这是随机失败，最难排查的那一类。

**修法**：`chunks.push(chunk)` + 累计 `chunk.length` 判限 + `Buffer.concat(chunks).toString('utf8')`。同仓 `src/mcp/usage.mjs:47-49` 已是正确写法，直接照搬。

**严重度** High · **优先级** P1 · **置信度** 确定

---

### S03 畸形 `req.url` 使 `new URL` 抛错，请求回调无异常边界

**位置**：`src/realtime/server.mjs:563`、`:568`

```js
http.createServer((req, res) => {
  ...
  const url = new URL(req.url, 'http://127.0.0.1');
```

**成因**：整个请求回调没有 try/catch。`GET //[ HTTP/1.1` 触发 `ERR_INVALID_URL`，冒泡成进程级 `uncaughtException`（`src/cli.mjs:931` 只 `console.error` 后继续）。

**影响**：该连接永不响应（挂到超时），进程在未定义状态继续跑。无 `uncaughtException` 的宿主（测试、内嵌调用）直接崩。需要 token 才能到达该行（`:567` 在前），所以不构成未授权 DoS，但仍是健壮性缺口——本地任何持有 token 的进程可反复触发。

**修法**：`new URL` 包 try/catch 回 400；整个回调加顶层 try/catch 兜底 500 且不回显内部消息。

**严重度** High · **优先级** P1 · **置信度** 确定（已实测触发）

---

### S04 / S05 错误信息外泄

**位置**：`src/realtime/server.mjs:311`、`:339`、`:342`、`:444`、`:465`；`src/mcp/usage.mjs:315`

```js
return sendJson(res, { error: String(error?.message ?? error) }, 500);
```

**成因**：所有 500 路径都把 `error.message` 原样回传。JSON 语法错误（本应 400）也走 500 并回显 `Unexpected token ... in JSON at position N`。

**影响**：SQL、绝对路径、依赖内部细节泄漏给任何持有 token 或能触发 MCP 的进程。错误码语义也错：前端无法区分可重试与否。`test/server-guards.test.mjs:74-82` 已把 500 写成断言，缺陷被测试固化。

**修法**：对外统一 `{ error: code }`，细节只进服务端日志。改测试断言。

**严重度** Medium · **优先级** P2 · **置信度** 确定

---

### S06 MCP 的 origin 校验弱于 HTTP 面

**位置**：`src/mcp/usage.mjs:30`、`:33`、`:40-41`

```js
if (origin && origin !== 'null') { ... }
```

**成因**：`Origin: null`（sandboxed iframe、`file://` 页面）直接放行；后续只比 hostname，不校验端口与协议。

**影响**：任意本地端口上的页面或本地 HTML 文件可绕过 origin 判定。仍需 bearer token，所以不是提权，只是纵深削弱。

**修法**：与 `http-auth.mjs` 的 `trustedLoopbackSource` 对齐——`null` 一律拒绝，比完整 `host:port` 而非仅 hostname。

**严重度** Medium · **优先级** P2 · **置信度** 确定

---

### S07 六个变更端点不校验 Content-Type

**位置**：`src/realtime/server.mjs:608-613`（collectors/interval/backup/alerts/todos/accounts/revoke）

**成因**：只有 `:605-607` 的 pricing 路由走 `handlePricingMutation`，那里强制 `application/json`（`:348-349`）。

**影响**：失去一道 CSRF 纵深防御。当前靠 `trustedLoopbackSource` 的 Origin 与 `sec-fetch-site` 拦住，但那正是 S01 里被 iframe 绕过的同一层。

**修法**：抽 `requireJson(req)` 中间件，所有 POST 统一走。

**严重度** Medium · **优先级** P2 · **置信度** 确定

---

### S08 `powershell.exe` 用相对名启动

**位置**：`src/accounts/credential-store.mjs:109`

```js
const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', POWERSHELL_SCRIPT], ...
```

**成因**：命令本身不可注入（`POWERSHELL_SCRIPT` 是常量，secret 走 stdin 不在 argv，无临时文件——这几点都做对了）。但可执行文件按 Windows 搜索顺序解析（应用目录 → 当前目录 → PATH）。

**影响**：工作目录投放同名 `powershell.exe` 即可拿到 stdin 的明文密钥。

**修法**：用 `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` 绝对路径。

**严重度** Medium · **优先级** P2 · **置信度** 确定

---

### S09 凭据 stale 列表无写入上限，可自锁死

**位置**：`src/accounts/credential-store.mjs:247`、`:183`、`:274`

```js
const stale = previous?.state === 'active'
  ? [...previous.stale, { generation: previous.generation, chunks: previous.chunks }] : [];
...
if (meta.stale.length > MAX_CHUNKS * 2) throw credentialError();   // :183，= 92
```

**成因**：`set()` 每次写新 generation 都把旧 generation 追加进 `stale`，只有 `tryDelete` 成功才回写清空（`:274`）。而 `parseMeta` 硬性要求 `stale.length <= 92`。写入侧完全没有上限校验。

**影响**：删除失败（`CredDeleteW` 返回非 1168，如访问被拒）时 stale 只增不减。92 次 `set()` 后写出的 meta 自己都解析不了，此后 `get()`/`delete()` 在 `readMeta` 阶段全部抛错——凭据永久不可读且**无法通过 revoke 清除**，成为 Credential Manager 里的孤儿密钥。

**修法**：`set()` 里 `stale` 超阈值时拒绝写入并报错，或强制先清理；`parseMeta` 的阈值与写入侧共享同一常量。

**严重度** High · **优先级** P1 · **置信度** 确定（逻辑可证，触发需删除持续失败）

---

### S10 tombstone 重置路径的崩溃孤儿窗口

**位置**：`src/accounts/credential-store.mjs:236-239`、`:260`、`:269`

**成因**：`set()` 在 `previous.state === 'deleted'` 时先删旧 generations，随后先写新 chunk（`:260`）再写 meta（`:269`）。若进程在两步之间崩溃（不是抛错，`catch` 里的 `tryDelete(targets)` 不执行），新 generation 的 chunk 已落盘却无 meta 记录，而 tombstone 仍写着旧 generations。

**影响**：后续 `delete()` 只删旧列表，新 chunk 永久泄漏在凭据管理器里。

**修法**：先写 meta（state: pending）再写 chunk，最后更新 meta 为 active；或把 generation 写进一个可扫描的前缀，`delete()` 时按前缀扫全部而非只删 meta 列出的。

**严重度** Medium · **优先级** P2 · **置信度** 较可能

---

### S11 脱敏模块未接线，键名覆盖有洞

**位置**：`src/accounts/redact.mjs:2-6`

**成因**：`redactAccountText` 全仓仅被 `test/account-redact.test.mjs` 引用，`service.mjs`/`http.mjs` 均未调用。`SENSITIVE_KEY` 是精确名匹配，漏 `secret_key`、`private_key`、`x-api-token`、`session_token` 等变体。

**缓解现状**：`server.mjs:553-558` 只回 `{ error: code }`，`service.mjs:4-8` 只保留白名单内的 `code`，故当前未实际泄漏。但这是“靠调用方克制”而非纵深防御。

**修法**：接线到 `service.mjs` 的错误路径；`SENSITIVE_KEY` 改成前缀/包含匹配。

**严重度** Medium · **优先级** P2 · **置信度** 确定

---

### S12 声明了 CASCADE 但没开 `foreign_keys`

**位置**：`src/db/migrations.mjs:567`、`:579`，`src/db/index.mjs:29-43`

```sql
REFERENCES credit_account(account_id) ON DELETE CASCADE
```

**成因**：SQLite 外键默认关闭，且需每连接开启。`openDatabase` 只设了 `busy_timeout` 与 WAL，全仓 `grep foreign_keys` 零命中。

**影响**：删除账号后 `account_sync_state` / `account_audit` 留孤儿行；审计链可指向不存在的 account，`account_audit` 无限增长。当前没有 `DELETE FROM credit_account`，所以还没爆发——一旦新增硬删除就静默留下脏数据。

**修法**：`openDatabase` 里 `db.exec('PRAGMA foreign_keys = ON')`。注意先清理存量孤儿行，否则开启后历史数据会触发约束错误。

**严重度** High · **优先级** P1 · **置信度** 确定

---

### S13 查表未做 own-property 校验

**位置**：`src/accounts/authorization.mjs:10-11`

```js
const next = TRANSITIONS[current][action];
```

**成因**：`Object.hasOwn` 只用于 `current`，未用于 `action`。`nextAccountStatus('pending', '__proto__')` 返回 `Object.prototype`（真值）而非抛错。

**影响**：当前 action 全为内部字面量，且 `status` 列有 CHECK 约束会拒绝写入，影响受限。

**修法**：`if (!Object.hasOwn(TRANSITIONS[current], action)) throw ...`。

**严重度** Low · **优先级** P3 · **置信度** 确定

---

### S14 LLM 出口无白名单、无脱敏，文档却宣称仅回环

**位置**：`src/recap/llm.mjs:57-88`、`src/cli.mjs:783`、`src/recap/render.mjs:142`

**成因**：`buildPolishMessages` 把干净的用户原文（最多 24000 字）POST 到 `baseUrl`。`baseUrl` 来自 `--ollama` 或 `config.recap.baseUrl`，无 scheme/host 校验。而 `render.mjs:142` 硬编码“数据仅发往本机回环”。

**影响**：用户改配置指向远端即静默外发全部会话正文，而文档说不会。这是隐私承诺与实际行为不一致，属于文档缺陷叠加实现缺陷。

**修法**：`baseUrl` 非回环时在 CLI 与渲染产物里显式警告；文档改成准确描述。

**严重度** Medium · **优先级** P2 · **置信度** 确定

---

### S15 recap Markdown 未转义插值

**位置**：`src/recap/render.mjs:105`、`:115`、`:128`

```js
${headline(session)}      // 用户原文前 50 字
${todo.quote}
${p.project}
```

**成因**：直插表格单元格。文件里已有 `mdEscape`（`:46-48`）却只用于 credits（`:52`）。

**影响**：含 `|`、换行、`<` 的原文会破坏表格或注入 HTML。`--out` 产物是 Markdown，可能被发布出去。

**修法**：所有用户可控字段统一走 `mdEscape`。

**严重度** Medium · **优先级** P2 · **置信度** 确定

---

### S16 20 处 IPC 无 sender 校验

**位置**：`desktop/main.mjs:521-822`

有 `trustedSender` 校验的 10 处：`set-update-settings:542`、`check-update:557`、`restart-serve:567`、`restore-list:591`、`restore-preview:597`、`stop-serve:610`、`restore-apply:620`、`api-request:642`、`export-csv:651`、`set-float-settings:685`。

无校验的 20 处：`get-settings:521`、`get-port:522`、`app-info:533`、`update-settings:535`、`stream-state:670`、`set-autostart:671`、`toggle-click-through:677`、`set-click-through:678`、`take-navigate:720`、`open-settings:725`、`float-get-bounds:734`、`float-get-cursor:739`、`float-set-bounds:740`、`float-persist:745`、`float-hide:769`、`float-set-ignore:788`、`float-pointer-state:793`、`open-dashboard:798`、`alerts-ack:816`、`alerts-unread:817`、`set-open-main-on-start:818`。

**影响**：两个窗口都是本地 `file://` 加载，渲染端本身无可注入面（CSP `connect-src 'none'`、`esc()` 覆盖 20 处 innerHTML、无 `fetch`/`window.open`/`location` 赋值）。所以当前没有可利用链。但 `api-request` 有校验、`get-settings`（返回整个 settings 含 `port`/`updateCheckUrl`）没有，这种不一致说明校验是逐个补的而非统一施加——将来加一个渲染端 sink 就会变成真问题。

**修法**：注册 IPC 时统一包一层 `guard(handler)`，默认要求 `trustedSender`，例外显式标注。

**严重度** Medium · **优先级** P2 · **置信度** 确定（缺校验确定，可利用性低）

---

### S17 无单实例锁

**位置**：`desktop/main.mjs` 全文，`grep requestSingleInstanceLock` 零命中

**影响**：二次启动会起第二个托盘 + 悬浮窗 + SSE 连接。两个实例同时 `saveSettings` 到同一文件（见 A11），后写的覆盖前者；两个 SSE 客户端各自维护 `lastEventSeq`，告警会弹两次。

**修法**：`app.requestSingleInstanceLock()`，第二实例 `app.quit()` 并 focus 已有窗口。

**严重度** Medium · **优先级** P2 · **置信度** 确定

---

### S18 未拦截导航与新窗口

**位置**：`desktop/main.mjs` 全文，无 `will-navigate`、无 `setWindowOpenHandler`、无 `openExternal`（唯一 webContents 事件是 `:322` 的 `did-finish-load`）

**成因**：窗口只加载本地 `file://`，作者认为不需要。

**影响**：当前渲染端没有可触发的导航源（无 `<a href>`、无 `target=`、无 `location` 赋值）。但只要将来有任何一处引入外链或 `window.open`，就会在具备 preload 桥的窗口里打开外部页面——那是完整的提权路径。

**修法**：两个窗口都加 `setWindowOpenHandler(() => ({ action: 'deny' }))` 与 `will-navigate` 白名单。这是低成本高收益的加固。

**严重度** Medium · **优先级** P2 · **置信度** 确定

---

### S19 设置文件非原子写

见 A11，此处不重复。安全侧补充：文件无 `mode`，同机其他用户可读（内容只有窗口位置与端口，敏感度低）。

**严重度** Medium · **优先级** P2

---

### S20 `chmod 0o600` 在 Windows 不映射 ACL

**位置**：`src/realtime/auth-token.mjs:11-24`

**成因**：Node 在 Windows 上 `chmod` 只改只读位，不写 ACL。token 文件实际继承父目录 ACL。全仓无 `icacls`/`Set-Acl`。

**影响**：同用户威胁模型下不升级（其他用户默认无法读用户目录）。只在共享机器或多用户场景有意义。

**修法**：文档标注该限制，或启动时用 `icacls` 收紧。

**严重度** Low · **优先级** P3 · **置信度** 确定

---

### S21 状态码靠消息字符串匹配

见 A06。安全侧含义：`error?.message === 'account not found'` 这类判断让“改文案”变成“改 HTTP 语义”，审计日志里的状态码可能失真。

**严重度** Low · **优先级** P3

---

### S22 `table()` 不转义，依赖调用方隐式契约

**位置**：`src/realtime/report-page.mjs:129`、`:134`

```js
html += `<tr>...<td>${rows[r][c]}</td>...`;   // 不转义
el.innerHTML = html + '</tbody>';
```

**成因**：`table()` 假定调用方已对每格做 `esc()`/`num()`。当前所有调用方确实这么做了（页面只渲染数字与标签，不接收消息正文），所以**未发现可用 XSS**。

**影响**：隐式契约。新增一列忘记 `esc` 就是 XSS，而代码里没有任何机制阻止。

**修法**：`table()` 内部统一 `esc(String(cell))`，需要富文本的列单独走 `raw` 标记。

**严重度** Low · **优先级** P3 · **置信度** 确定

---

### S23 妙手正则先跑全串再截断

**位置**：`src/adapters/miaoshou.mjs:78-88`

**成因**：`.slice(0, 300)` 在四个 `replace` 之后。超长上游错误文本（含巨型 URL/JSON）会先被四条回溯型正则全文扫描。

**影响**：存在 ReDoS/卡顿面。同函数 `failureFileKeys` WeakMap（`:91-96`）还保留未脱敏文件名。

**修法**：先 `slice(0, 4000)` 再跑正则（留余量给脱敏替换后的长度）。

**严重度** Low · **优先级** P3 · **置信度** 存疑（未构造出实际慢输入）

---

# 5. 已核查为无问题的项（避免重复排查）

以下是我逐项核对后确认**没有**问题的点，列出来是为了让后续审查不必重走：

**注入面**

- SQL：`src/report/engine.mjs:244` 的排序走 `SORTABLE_COLUMNS` 白名单（`:196`），其余全部 `?` 占位符；`search` 已转义 `[\\%_]`（`src/credits/ledger.mjs:61`）。
- `src/adapters/miaoshou.mjs:67` 的 `PRAGMA table_info(${table})` 中 `table` 来自 `required` 对象的常量键。
- `src/store/restore.mjs:32` 的 `FROM ${table}` 中 `table` 来自常量 `COUNT_TABLES`。
- `src/recap/query.mjs:71` 与 `src/recap/todo-state.mjs:67` 的 placeholders 由 `keys.map(() => '?')` 生成，且 `query.mjs:66` 有 `keys.length >= 1` 守卫、`todo-state.mjs:64` 有 `!keyed.length` 早返回。
- `src/store/backup.mjs:118` 的 `VACUUM INTO` 路径做了单引号转义（`replaceAll("'", "''")`）。
- 全库 `eval(` / `new Function` 零命中。
- `child_process` 只有两处真实调用（`credential-store.mjs:109`、`serve-control.mjs`），脚本均为常量，无用户输入进 argv。

**凭据面**

- 硬编码 `api key|secret|password|token = '...'` 扫描零命中。
- `src/accounts/credential-store.mjs` 整体是本次审查中安全性最高的模块：secret 只经 stdin、分块 + sha256 + 严格 base64 回编码校验（`:191-202`）、写新代后清旧代、删除先写墓碑（`:291-308`）、失败回滚。
- `credit_account` 表（`src/db/migrations.mjs:552-580`）无任何 secret/token 列，凭据只在 Windows 凭据管理器。
- `/api/accounts` 不泄漏：`service.mjs:47` 已剥离 `provider_subject_hash`/`credential_ref`。
- `src/accounts/http.mjs`：https 强制、origin 白名单、header/CRLF 校验、64KB 双向上限、10s 超时、跨 origin 重定向拒绝、错误码白名单——未发现缺陷。

**鉴权面**

- `src/realtime/http-auth.mjs:14-28` 的 `trustedLoopbackSource`：Host 必须精确等于 `127.0.0.1:port`/`localhost:port`，缺失 Host（HTTP/1.0）直接 false，DNS rebinding 与绝对 URI 均被拦。
- `safeEqual` 先比长度再 `timingSafeEqual`，无长度侧信道。
- `src/realtime/auth-token.mjs` 的 `readServeAuth` 校验 version/token 长度/port 范围，`clearServeAuth` 只在 token 匹配时删。

**桌面端**

- 两个窗口均 `contextIsolation: true`、`nodeIntegration: false`、`webSecurity: true`。
- `dashboard.html:9` 与 `index.html:5` 的 CSP `connect-src 'none'` 证明渲染进程不能直接联网。
- `desktop/renderer/dashboard.js` 20 处 innerHTML 全部经 `esc()`（`:58-60` 转义 `& < > " '`）或数值化；无 `fetch`/`XHR`/`window.open`/`location` 赋值。
- `desktop/ipc-bridge.mjs` 的 `validateRequest` 做了路径归一化（3 次 decode 后比对）、`.`/`..` 段拒绝、白名单前缀、64KB body 上限。
- `desktop/main.mjs:72-96` 的 restore 预览令牌机制（UUID + 5 分钟过期 + 一次性消费 + 路径比对 + 防重入）设计正确。

**其他**

- `scripts/gate.mjs` 不可被 `--fast` 跳过关键验证（`FAST_SKIP` 仅含 `verify:m20`），超时与首败都正确置 `pass: false`，退出码正确。
- `src/config.mjs` 的 `mutateConfig` 并发写有锁且原子（`BEGIN IMMEDIATE` + busy_timeout + tmp `mode:0o600` + rename + EPERM 重试）。
- `src/store/state.mjs` 的水位回退保护（`COALESCE(excluded.cursor_json, ...)`）正确。
- `src/db/index.mjs:51-75` 迁移整体单事务 + 事务内重读 applied 集合，双进程并发迁移幂等性有测试覆盖。
- `src/realtime/collector.mjs:44-92` 的定时器：递归 `setTimeout` + `finally` 重挂 + `ticking` 防重入 + `stop()` 清 timer，无漂移累积、无重复定时器。
- `src/realtime/ring-buffer.mjs` 的 `since()` 对 `NaN`/超界返回全量，但 `server.mjs:195` 有 `.slice(-replayLimit)` 兜底，无放大泄漏。
- `src/store/stop-reason.mjs`：别名表冻结、未知值透传、空值返 null 均正确。
- `src/report/stats.mjs:19-22` 除零返回 null，`billing` 投影用 `monthToDate > 0` 挡住 0 分母。
- `ts_utc` 统一 ISO 文本，字典序比较等价时间序。
- CSV 导出已防公式注入（`src/cli.mjs:296-301`）。
- 未发现路径穿越：`scan.mjs`/`walkSessions` 均由 `path.join` + `readdir` 组成，未跟随 symlink（`isDirectory()` 对符号链接返回 false）。

---

# 6. 修复路线图

## 第一批：P0，一周内，每项单独提交

1. **D53** `--apply=true` 静默失败。改 `parseArgs` 布尔归一 + 加回归测试。这是唯一会让用户以为数据已恢复的缺陷，排第一。
2. **D46 / D49 / D61** 三个“静默丢数据”的适配器问题。统一改成“能救则救，不能救必须记账”。
3. **D47** schemaCookie 偏移。一行改动 + 用真实 SQLite 文件断言。
4. **D48** CodeBuddy 迁到 `file-state.mjs`。
5. **D51 / D52** 两个 NaN 入口。抽 `numberFlag` 与 `finiteOr` 工具。
6. **D50** 分块读。这项工作量最大，可以最后做，但要在同一批里，因为它和 D48 改的是同一批文件。

## 第二批：P1，本迭代

按“用户可感知”排序：D64/D65（计价金额错，直接看到错数字）→ D56/D57（Qoder 越用越慢，最终不可用）→ D54/D55/D58/D59（并发与重复计费）→ S01/S02/S03（安全纵深与随机 500）→ D66/D83（CLI 与时间口径）→ D67/S09/S12。

S12 开 `foreign_keys` 之前要先清存量孤儿行，单独一个迁移。

## 第三批：P2，随模块重构

架构三项（A01/A02/A03）必须一起做，因为它们动的是同一批文件。建议顺序：

1. 先抽 `adapters/util.mjs` + `adapters/sqlite-source.mjs` + `adapters/line-source.mjs`（A03/A04），这一步会顺手消掉 D58、D48、D50 的一部分。
2. 再拆 `report/engine.mjs`（A01），同时抽 `report/buckets.mjs`（A02）。
3. 最后拆 `server.mjs`（A05/A06/A07），因为它的错误分类依赖前两步抽出的错误类型。

## 第四批：P3，顺手

按文件顺手改，不单独排期。

---

# 7. 一句话总结

**安全面可以放心，采集面需要重建。** 这个项目的鉴权、凭据、SQL 参数化、CSP 都做得比同类工具扎实；真正的风险在“数据没进来但没人知道”——八个 P0 里有五个是纯粹的静默丢数据（D53/D46/D47/D48/D49），两个是资源失控（D50 无上限读、D51 每 60 秒全库 VACUUM），一个是参数未校验（D52）。修完第一批之后，建议补一组“适配器必须记账”的契约测试：任何 `continue` 之前，`badLines` 或 `skipped` 必须加一，用测试强制这个纪律，比逐个修更有价值。
