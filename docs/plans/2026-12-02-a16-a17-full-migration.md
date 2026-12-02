# Lens A16/A17 完整迁移实施计划

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 在不改变现有采集口径、数据库 schema 和外部行为的前提下，把文件适配器收敛为统一增量状态机（A16），把 ingest 收敛为“数据+维度+cursor 同事务、副作用可重试”的提交单元（A17），并拆分实时服务职责（A17b）。

**Architecture:** 先建立短事务提交单元，再以绞杀者模式逐个迁移文件适配器，最后只移动代码拆分实时服务。文件读取、解析、哈希全部在写事务外；事务只做 purge/insert/维度/cursor；实时推送在提交后发布且失败不回退 cursor。

**Tech Stack:** Node.js ESM、`node:sqlite`、`node:test`、Electron 桌面端、SQLite WAL、TDD、patch-only 版本纪律。

---

## 0. 执行基线

- 当前版本：`0.1.168`；当前 schema：`v22`；当前测试基线：`871/871`。
- 当前提交：以开工时 `git log -1` 为准，不硬编码到实现里。
- 本计划不改数据库 schema、不 bump parserVersion、不改报表口径。
- 推送纪律：每个任务独立 commit；用户未明确要求时不 push；本计划落盘时已获用户授权推送计划本身。
- 每完成一张卡，更新 `docs/06-defect-schedule.md` 或新增架构迁移记录，并写 `.keep-memory` 接力棒。

### 0.1 当前问题证据

1. `src/store/ingest.mjs:139-183`：rebuild、rotation、普通追加是三条不同事务路径。
2. `src/store/ingest.mjs:248-266`：维度与 cursor 在数据提交之后，分别写不同事务。
3. `src/adapters/codebuddy.mjs`、`workbuddy.mjs`、`minimax.mjs`、`codearts.mjs`、`raccoon.mjs`、`qoder.mjs`、`doubaowork.mjs`：各自维护 unchanged/rotation/半行/错误登记/parser 版本收尾。
4. `src/adapters/file-state.mjs`：只提供读取原语，没有提供“成功后才登记”的状态机。
5. `src/realtime/server.mjs`：HTTP、SSE、配置写、collector 生命周期、MCP 入口集中在一个大模块。

### 0.2 不做什么

- 不把所有来源抽象成同一个 parser；只统一文件推进状态机。
- 不把 SQLite 源强行套进文件 runner；它们只共享版本/重建契约。
- 不在同一 commit 同时改 A16 与 A17b。
- 不为迁移长期保留 legacy/new 双路径；每个适配器迁移完成后删除旧实现，回滚用 `git revert`。
- 不把文件 IO 放进 `BEGIN IMMEDIATE`。

### 0.3 依赖顺序

```text
A17a-1..4 提交单元（已完成，0.1.169）
  → A16-5 契约矩阵（已完成，0.1.169）
  → A16-6a readLineTail（已完成，0.1.171；6 个适配器已换，qoder 按差异保留）
  → A16-6b planFileScan（暂缓）
  → A16-7 SQLite/DSH 版本契约（已完成，0.1.172）
  → A16-8 架构守护（已完成，0.1.172）
  → A17b-1..4 实时服务拆分
  → 总验收
```

A17b 可在 A16-2 之后与适配器迁移并行，但文件面不能与 A17a 冲突。

---

## 1. A17a：ingest 提交单元

### Task 1：先固定“cursor 与数据不同事务”的失败证据

**Files:**
- Create: `test/ingest-transaction.test.mjs`
- Read: `src/store/ingest.mjs:139-266`
- Read: `src/store/state.mjs:16-32`
- Read: `src/store/events.mjs:148-188`

**Step 1: 写失败测试**

测试要覆盖三件事：

```js
test('A17a-1 commit failure leaves rows, dimensions and cursor all unchanged', async () => {
  // fixture adapter emits one event and cursor {offset: 10}
  // CREATE TRIGGER fail_session BEFORE INSERT ON session BEGIN SELECT RAISE(ABORT, 'boom'); END;
  // ingestSource(...) must reject
  // assert usage_event/session/source_state.cursor_json unchanged
});

test('A17a-1 post-commit hook failure keeps the committed cursor', async () => {
  // hooks.onCommit throws
  // assert usage_event exists and source_state cursor == new cursor
  // assert next run is duplicate, not replay
});

test('A17a-1 rebuild purge and insert roll back together', async () => {
  // seed old row, force rebuild, fail insert
  // assert old row still present
});
```

**Step 2: 运行并确认失败**

Run: `node --test test/ingest-transaction.test.mjs`
Expected: 第 1、3 条失败，证明 cursor/数据不在同一事务；第 2 条当前可能通过，作为 D124 的防回归。

**Step 3: 不修改生产代码**

本任务只落测试和证据，不实现。

**Step 4: 运行相关既有测试**

Run: `node --test test/ingest-shared.test.mjs test/collectors.test.mjs`
Expected: 全绿，确认测试夹具没有破坏现有语义。

**Step 5: Commit**

```bash
git add test/ingest-transaction.test.mjs
git commit -m "test: capture A17 ingest transaction boundary"
```

---

### Task 2：建立 `commitIngestBatch`

**Files:**
- Create: `src/store/ingest/commit.mjs`
- Modify: `src/store/ingest.mjs`
- Test: `test/ingest-transaction.test.mjs`

**Step 1: 写失败测试**

在 Task 1 的测试中增加一个纯单元测试：调用 `commitIngestBatch`，断言：

- purge、insertEvents、upsertCreditEvents、upsertActivitySessions、deriveDimensions、saveSourceState 的调用顺序固定。
- 任一步抛错时只 `ROLLBACK` 一次。
- 成功时只 `COMMIT` 一次。
- 返回 `{inserted, credits, activityResult, removed, committedCursor}`。

可用可注入的 `db` spy 或 SQLite trigger 实现，不 mock 整个数据库。

**Step 2: 运行失败**

Run: `node --test --test-name-pattern="commitIngestBatch" test/ingest-transaction.test.mjs`
Expected: FAIL，模块不存在。

**Step 3: 写最小实现**

`src/store/ingest/commit.mjs` 至少导出：

```js
export function commitIngestBatch(db, bundle, {
  timezone = 'Asia/Shanghai',
  deriveDimensions,
} = {}) {
  const owns = !db.isTransaction;
  if (owns) db.exec('BEGIN IMMEDIATE');
  try {
    // 1. purge rebuild / rotated prefixes
    // 2. insertEvents(..., { transaction: false })
    // 3. upsertCreditEvents/upsertActivitySessions(..., { transaction: false })
    // 4. deriveDimensions(db, bundle.allNormalizedRows)
    // 5. saveSourceState(db, bundle.source, {
    //      cursor: bundle.nextCursor,
    //      coverage: bundle.coverage,
    //      error: null,
    //    })
    if (owns) db.exec('COMMIT');
    return result;
  } catch (error) {
    if (owns && db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}
```

约束：

- bundle 中必须有 `source`、`nextCursor`、`events`、`creditEvents`、`activity`、`rebuild`、`rotatedFiles`、`coverage`、`allNormalizedRows`。
- rebuild 和 rotation 的 purge 只能在此处实现一次。
- `deriveDimensions` 由 `ingest.mjs` 注入，避免 store 层直接依赖报表层。

**Step 4: 运行通过**

Run: `node --test test/ingest-transaction.test.mjs test/ingest-shared.test.mjs`
Expected: PASS。

**Step 5: Commit**

```bash
git add src/store/ingest/commit.mjs src/store/ingest.mjs test/ingest-transaction.test.mjs
git commit -m "feat: add transactional ingest batch"
```

---

### Task 3：把 cursor 与数据放进同一事务

**Files:**
- Modify: `src/store/ingest.mjs`
- Modify: `src/store/ingest/commit.mjs`
- Test: `test/ingest-transaction.test.mjs`

**Step 1: 写失败测试**

新增断言：

1. 数据 insert 成功后 `saveSourceState` 抛错：usage/session/cursor 全部回滚。
2. 数据 insert 失败：cursor 保持上一轮值。
3. 成功提交后 `source_state` 的 `cursor_json` 等于本轮返回 cursor。

**Step 2: 运行失败**

Run: `node --test --test-name-pattern="cursor" test/ingest-transaction.test.mjs`
Expected: 至少第 1 条失败。

**Step 3: 实现**

- `ingest.mjs` 不再在 Task 2 之后单独调用 `saveSourceState`。
- 成功路径只调用 `commitIngestBatch`。
- 失败路径在 rollback 后用**旧 cursor**写 source_state 和错误。
- `saveSourceState` 不新开事务；`recordIngestRun` 通过 `db.isTransaction` 自动加入。
- 保持 `coverage_json` 合并语义不变。

**Step 4: 运行通过**

Run: `node --test test/ingest-transaction.test.mjs test/ingest-shared.test.mjs test/collectors.test.mjs`
Expected: PASS。

**Step 5: Commit**

```bash
git add src/store/ingest.mjs src/store/ingest/commit.mjs test/ingest-transaction.test.mjs
git commit -m "fix: commit ingest rows and cursor atomically"
```

---

### Task 4：把 publish 副作用移出提交单元

**Files:**
- Create: `src/store/ingest/publish.mjs`
- Modify: `src/store/ingest.mjs`
- Test: `test/ingest-transaction.test.mjs`

**Step 1: 写失败测试**

- `onCommit`、ring、`onEvent` 抛错时：提交数据保留，cursor 保留，`run.error` 含阶段名。
- publish 失败后第二次 ingest 只出现 duplicate，不重读。
- publish 成功时回调顺序为 `onCommit → onEvent/ring`。

**Step 2: 运行失败**

Run: `node --test --test-name-pattern="publish" test/ingest-transaction.test.mjs`
Expected: FAIL。

**Step 3: 实现**

`publish.mjs` 导出：

```js
export function publishIngestBatch(hooks, committed, { reset }) {
  const failures = [];
  // onCommit
  // per-event ring push + onEvent
  return failures;
}
```

`ingest.mjs`：

1. `commitIngestBatch`
2. `publishIngestBatch`
3. 有失败时二次 `saveSourceState`，写入**已提交 cursor** + 合并错误
4. `recordIngestRun`

publish 不得抛出到提交 catch。

**Step 4: 运行通过**

Run: `node --test test/ingest-transaction.test.mjs test/ingest-shared.test.mjs test/realtime.test.mjs`
Expected: PASS。

**Step 5: Commit**

```bash
git add src/store/ingest/publish.mjs src/store/ingest.mjs test/ingest-transaction.test.mjs
git commit -m "refactor: isolate post-commit ingest publishing"
```

---

## 2. A16：文件适配器契约与共享原语

> 本节按第 7 节的评估结论改写：**取消统一 runner**，只抽真正零分歧的通用段；契约矩阵先行，作为后续任何改动的安全网。
>
> **状态：已收口（0.1.172）。** Task 5 / 6a / 7 / 8 全部完成，Task 6b 按计划暂缓。起点 `npm test` 882，收口 963。

### Task 5：建立适配器契约矩阵

**Files:**
- Create: `test/adapter-contract.test.mjs`
- Read: `src/adapters/file-state.mjs`、`src/adapters/line-source.mjs`

**目标：** 把 9 个文件源在 9 种情况下的可观察行为固定下来。矩阵只断言行为（行数、cursor offset、替换是否被上报、版本字段），不断言实现形状，所以它既能守住现在的循环，也能验收将来抽出的 `readLineTail`。

**Step 1: 声明每个源的期望，而不是假设**

```js
const SOURCES = [
  {
    id: 'raccoon',
    adapter: raccoonAdapter,
    rotation: 'rebuild',                                             // 'purge' | 'rebuild'
    parserVersion: { key: 'parserVersion', previous: 1, current: 3 }, // 或 null
    create(dir) { /* → { config, rel, file, initial, next, half, sameSize, bigger } */ },
  },
  // ...
];
```

- `rotation`：被替换的文件如何上报。`purge` = 逐文件进 `rotatedFiles`；`rebuild` = 整源重读。两者都合法，**非法的是两者都不报**。
- `parserVersion`：`null` 表示该源没有语法版本契约（minimax、codearts）。对应场景显式 `skip` 并写明原因，不允许静默通过。

**Step 2: 九个场景**

1. 首读：产出行，cursor 停在 EOF，`guard.validate` 存在，版本推进到当前值
2. 未变更：零新增行，offset 不动，不触发 rebuild
3. 追加一条完整记录：恰好 1 行，offset 前进
4. 追加半行（无结尾换行）：零新增行，offset 不动
5. 截断到空：上报替换，offset 归零
6. 同尺寸改写：上报替换，offset 不回退到旧值
7. 变大且头部变化：上报替换
8. 单文件不可读：只记一条带文件名的错误，该文件保留旧 offset 供下轮重试
9. 语法版本升级 + 一个文件不可读：版本不推进

**Step 3: 验证矩阵有牙**

临时把 `linePrefix` 改成吞掉半行，跑矩阵，确认半行场景变红后再改回。矩阵不是摆设，它必须能抓到它声称要抓的东西。

**Step 4: 运行**

Run: `node --test test/adapter-contract.test.mjs`
Expected: 61 pass / 2 skip（minimax、codearts 无版本契约）。

**Step 5: Commit**

```bash
git add test/adapter-contract.test.mjs
git commit -m "test: define file adapter contract matrix"
```

---

### Task 6a：抽 `readLineTail`

**Files:**
- Create: `src/adapters/file-incremental/tail.mjs`
- Modify: 6 个行读适配器（qoder 除外，见下）
- Test: `test/file-incremental-tail.test.mjs`（单元契约）+ `test/adapter-contract.test.mjs`（Task 5 的矩阵即验收）

**为什么只抽这一段：** 6 个适配器在"读尾 + 定锚 + 快照复核 + 错误记账"上逐字重复，只有两个参数不同（轮转时 `fallbackAnchor` 是否置空、`allowZeroAnchor`）。再往上抽就会碰到 parse / identity / 轮转策略，那是正常分工，不是重复。

**qoder 为什么不进来：** 它的 cursor 不是 `linePrefix` 算出来的，而是解析器在 `parseSessionChunk` 里逐条记录推进出来的（`parsed.state.offset`），随后直接 `readBoundaryAnchor(file.path, parsed.state.offset)`。它确实也重复了"定锚 + 快照复核"两行，但没有"读尾切整行"这一步。把 offset 做成入参覆盖项，会把 helper 变成"读 + 断言"，契约反而变模糊——这一处按差异对待，不抽。

**Step 1: 先写失败测试**

`test/file-incremental-tail.test.mjs`：

- 正常读：返回 `{ snapshot, consumable, nextOffset, anchor, bytesRead }`，`nextOffset` 只停在最后一个完整行
- 半行：`consumable` 为空、`nextOffset` 等于入参 offset
- 读失败：抛错，由调用方转成 per-file error
- 读取期间文件变化：抛 `file changed`，不返回部分结果
- `allowZeroAnchor`：offset 为 0 时是否计算锚

**Step 2: 实现**

```js
// src/adapters/file-incremental/tail.mjs
export async function readLineTail(file, offset, {
  fallbackAnchor = null,
  allowZeroAnchor = false,
} = {}) {
  // readFileSnapshot → linePrefix → nextLineOffset → readLineAnchor → assertFileSnapshot
  // 任何一步失败都抛出，不做部分返回
}
```

**Step 3: 逐适配器替换，每换一个跑一次矩阵**

顺序：codebuddy → workbuddy → minimax → codearts → doubaowork → raccoon。
每个适配器一次 commit，矩阵全绿才算换完。

**Step 4: 全量回归**

Run: `npm test`
Expected: 全绿，测试数不少于迁移前基线。

**Step 5: Commit**

每个适配器一条：`refactor(<id>): read file tail through the shared helper`

**落地结果（2026-12-02，0.1.171）：** 已完成。`tail.mjs` 40 行（含 docstring），6 个适配器净减 87 行，适配器层净减 47 行。

净行数远低于评估时估的 150–200 行——评估算的是"重复的物理行数"，实际重复的是 12 行一段，抽出去之后每个调用点还要留 8 行（try/catch + 解构 + 记账）。**这次抽象的价值不在行数，而在顺序**：快照 → 切行 → 定锚 → 复核这四步的先后关系原先散在 6 个文件里，任何一处调换都不会有人发现；现在它只有一个定义，且有测试盯着（见下）。

两处被顺手改掉的旧行为，都是失败路径上的：

- `bytesRead` 改为只计成功读出的尾（原先在快照之后、定锚之前就累加，失败文件也会计入下一 tick 要重读的字节）。
- doubaowork 的 `parseCompleteLines` 挪到定锚之后，失败文件不再把 badLines 计进本轮总数；raccoon 的两个 catch 原先对"无 prev"处理不一致，现在统一为"读不到就从头重读"。

变异验证：去掉 `tail.mjs` 里的 `assertFileSnapshot` 后，**契约矩阵 63 条全绿**——矩阵只覆盖"读之前文件已被替换"，`readFileSnapshot` 自带的断言就能抓住；真正被这次抽取保护的是"快照与定锚之间"那个窗口。为此新增 `readLineTail re-asserts the snapshot after the anchor read`：在定锚那次 open 里把文件截短，去掉复核即变红，其余 8 条仍绿。这条用例才是这段抽象存在的理由。

---

### Task 6b：抽 `planFileScan`（暂缓）

**只在 Task 6a 落地且矩阵全绿后评估。**

可抽的是"轮转判定 + unchanged 判定 + 错误记账"的预扫。它需要两个钩子：`fingerprintFields`（codearts 比 ctimeMs、raccoon 不比 offset）与 `rotationPolicy`（`purge` vs `rebuild`）。两个钩子仍在 3 个护栏以内，但收益约 120 行、风险是 7 个适配器与 143 条既有测试。**先不做**，等第二个真实需求出现再动。

---

### Task 7：收口 SQLite 源与 DSH 的版本契约（已完成，0.1.172）

**Files:**
- Modify: `src/adapters/zcode.mjs`、`qoder-credits.mjs`、`miaoshou.mjs`、`dsh.mjs`
- Test: `test/sqlite-state.test.mjs`、`test/dsh.test.mjs`

**Steps:**

1. 不改 SQLite 读写，只统一 `sqliteSourceRebuilt` 与 parserVersion 的版本契约。
2. 确认每个源的版本字段都走 `nextUpgradeVersion`，没有手写 `previous >= 0 ? previous : 0`。
3. DSH 的帧解码不进入行读抽象；只接失败、版本、errors 契约。
4. Run: `node --test test/sqlite-state.test.mjs test/zcode.test.mjs test/qoder-credits.test.mjs test/miaoshou.test.mjs test/dsh.test.mjs`
5. Commit: `refactor: align sqlite and dsh cursor contracts`

**落地结果：** 检测侧原本有五种写法（`?? 0 < V`、`?? 1 < V`、`!== V`、`hasCursor && !== V`），同一个 cursor 在一个适配器里算过期、在另一个里算当前；写入侧 doubaowork / qoder / raccoon 手写"升级没完成就保留旧版本"的三元。两侧各收敛成一个函数，`floor` 作为每源事实：0 = 旧 cursor 强制重扫，1 = 字段无迁移引入。

**两个源此前根本没有契约**，这是本任务真正的发现：zcode 从不写 `parserVersion`，所以 `normalizeZCode` 一改，历史行永远停在旧形状；qoder-credits 写死 `parserVersion: 1` 且从不读回，字段是装饰。两者都补了真实版本 + 重建判定，`floor` 取 1 —— 引入字段本身不是一次 parser 变更，不该收一次重扫的钱。

**两处行为变更**（都在现网到不了的路径上）：miaoshou 与 doubaowork 的 `!==` 改为 `<`，降级不再触发重扫——用旧语法重写历史只会得到更差的数据。

**DSH 按计划只接版本与错误契约**：帧解码不进行读抽象，`errors.push(`${relPath}: ${message}`)` 的形状与其余文件适配器一致，未改。

---

### Task 8：加架构守护（已完成，0.1.172）

**Files:**
- Create: `test/adapter-architecture.test.mjs`

**Step 1: 写架构测试**

扫描 `src/adapters/*.mjs`，断言：

- 文件适配器不允许直接 `fs.readFile` / `readFileSync` 读会话日志（必须走 `readFileSnapshot`）
- 不允许绕过 `assertFileSnapshot` 使用 snapshot
- 版本字段必须走 `nextUpgradeVersion`，不允许手写三元表达式

**Step 2: 删除死代码**

删除 Task 6a 之后残留的未使用 import 与重复 helper。

**Step 3: 运行**

Run: `node --test test/adapter-architecture.test.mjs test/adapter-contract.test.mjs`
Expected: PASS。

**Step 4: 全量回归**

Run: `npm test`

**Step 5: Commit**

```bash
git add src/adapters test/adapter-architecture.test.mjs
git commit -m "refactor: enforce shared adapter file contract"`

**落地结果：** 五条规则，每条都对应一次真实发生过的问题：

1. 文件适配器不得裸读会话日志 —— 三处旁路元数据（codearts 的 `meta.json`、minimax 的 `manifest.json`、doubaowork 的 assignment）显式进白名单并写理由，白名单本身也断言"不多不少"。匹配的是标识符而非调用点，别名导入同样拦。
2. `linePrefix` / `nextLineOffset` 只许 `tail.mjs` 用 —— 这条是防止 Task 6a 被撤销：重抄那段 12 行就是上次重复的来源。
3. `snapshots.push` 的文件必须要么自己 `assertFileSnapshot`、要么走 `readLineTail`。
4. `parserVersion` 比较必须走 `needsParserUpgrade`。
5. 存了版本字段却不 import 读侧，就是 qoder-credits 那个 bug 的签名。

五条各自变异验证过：往 codebuddy 塞一个别名裸读、往 codebuddy 塞一个内联 `linePrefix`、给无断言文件塞 `snapshots.push`、手写 `(cursor?.parserVersion ?? 0) < 2`、只写 `parserVersion: 1` —— 每次恰好红一条，其余四条保持绿。
```

---

## 3. A17b：实时服务拆分

### Task 9：抽 SSE hub

**Files:**
- Create: `src/realtime/sse-hub.mjs`
- Modify: `src/realtime/server.mjs`
- Test: `test/server-guards.test.mjs`

**Steps:**

1. 把 `createClientSet`、heartbeat、buffer cap、`endAll` 移入 `sse-hub.mjs`。
2. `server.mjs` 只 import 并组合。
3. 不改事件格式、不改 1MiB 上限、不改 ping 周期。
4. Run: `node --test test/server-guards.test.mjs test/realtime.test.mjs`
5. Commit: `refactor(realtime): extract sse hub`

**落地结果：** `sse-hub.mjs` 接管帧格式、客户端集合、1 MiB 写缓冲上限与 15s ping。`server.mjs` 790 → 719 行。三条新用例分别钉 wire format、heartbeat 只启一个 + stop 幂等、停滞客户端被丢弃——心跳与缓冲上限是协议面，不是调参，所以每条都要能单独失败。

---

### Task 10：抽 HTTP router 与鉴权

**Files:**
- Create: `src/realtime/http-router.mjs`
- Modify: `src/realtime/server.mjs`
- Test: `test/server-guards.test.mjs`
- Test: `test/mcp-session.test.mjs`, `test/mcp-stdio.test.mjs`, `test/server-routes.test.mjs`

**Steps:**

1. 移入 URL 解析、auth token、body 上限、JSON error、route dispatch。
2. 保持 `/health`、`/events`、`/snapshot`、`/api/*` 行为不变。
3. 不移动业务 handler 实现，先只移动分派层。
4. Run: `node --test test/server-guards.test.mjs test/mcp-session.test.mjs test/mcp-stdio.test.mjs test/server-routes.test.mjs`
5. Run: `npm run verify:m5`
6. Commit: `refactor(realtime): extract http router`

**落地结果：** 分派层搬进 `http-router.mjs`（94 行），`server.mjs` 719 → 669 行。九条用例里两条是**记录已发布行为**而非背书：`/health?probe=1` 仍需 token（公开 URL 按原始字符串比对，改成解析后 pathname 会顺带把 `/report?range=today` 也公开）、未知 `/api` 路径的 POST 回 405 而非 404。响应助手是 import 回来而不是删掉——`readBody` 的 catch 与 `/api` 兜底还在用；`requireJson` 和两个 http-auth 导入随分派体一起消失。往 router 注入一次 `throw`，7 条 live server 用例变红，说明接线是活的而不是死代码。

---

### Task 11：抽配置写与 collector 生命周期

**Files:**
- Create: `src/realtime/config-mutations.mjs`
- Create: `src/realtime/lifecycle.mjs`
- Modify: `src/realtime/server.mjs`
- Test: `test/config-concurrency.test.mjs`
- Test: `test/serve-control.test.mjs`

**Steps:**

1. 配置 mutation 统一“先持久化、后改运行态”。
2. collector/recap 的 start/stop/tick 状态移入 lifecycle。
3. listen/close 保留 error reject 与 SSE destroy。
4. Run: `node --test test/config-concurrency.test.mjs test/serve-control.test.mjs test/server-guards.test.mjs`
5. Run: `npm run verify:m15`
6. Commit: `refactor(realtime): extract config mutations and lifecycle`

**落地结果：** `server.mjs` 642 行。五处写 `config.json` 的 handler 收敛到 `config-mutations.mjs` 的一个 `commit(save, apply)`：先落盘、再改运行态，顺序不再由每个 handler 各自记得（D155）。`lifecycle.mjs` 接管 listen/close，三个钩子按资源生命周期命名——`onBound`（端口到手才起心跳）、`destroyStreams`（必须先于 `server.close()`，否则 SSE 连接永不结束）、`onClosed`（端口释放后再关自己打开的库）。

两处**与计划不符的实测**：计划写"collector/recap 的 start/stop/tick 状态移入 lifecycle"，但 `server.mjs` 从来没有 collector 的 start/stop——它们在 `cli.mjs` 的 `commandServe` 里，server 只拿到注入的实例并读 `status`。硬搬会把 CLI 的关停顺序拆到两个文件，所以只搬了 server 自己拥有的 listen/close 状态机。另外 `close()` 加了记忆化：信号关停与启动失败两条路径都会 await 它，第二次 `server.close()` 会报 `ERR_SERVER_NOT_RUNNING`，而 `onClosed` 会对已关闭的库再跑一次。

十条新用例，四处变异各自只红一条：把 `commit` 改成先 apply 后 save → 只有"写失败不改运行态"红；去掉 `onError` 里的 `off('listening')` → 只有 EADDRINUSE 红；去掉 close 记忆化 → 只有幂等用例红；把 `destroyStreams` 挪进 close 回调 → 只有顺序用例红（第一版断言分不出这两种顺序，改成把 `server.close` 本身记进同一条时间线才有牙）。

---

### Task 12：收口 server 门面

**Files:**
- Modify: `src/realtime/server.mjs`
- Test: all realtime tests

**Step 1: 断言门面只做组合**

`server.mjs` 最终只保留：

- `createRealtimeServer` 参数解析
- 组装 hub/router/mutations/lifecycle
- 对外 getter（clientCount/authToken/bootId/routes）

**Step 2: 运行**

Run: `node --test test/server-guards.test.mjs test/mcp-session.test.mjs test/mcp-stdio.test.mjs test/config-concurrency.test.mjs test/serve-control.test.mjs`
Expected: PASS。

**Step 3: 运行验收**

Run: `npm run verify:m5 && npm run verify:m15`
Expected: PASS。

**Step 4: Commit**

```bash
git add src/realtime
git commit -m "refactor(realtime): finalize server facade"
```

**落地结果：** 门面 642 → 215 行，只剩参数解析、共享状态、三组 handler 的组装、routes 接线、router/lifecycle 构造与 getter。handler 按"读什么"分家：`handlers/read-api.mjs`（读 SQLite 的 GET /api/*）、`handlers/writes.mjs`（改状态的 POST /api/*）、`handlers/live.mjs`（读内存的 /events /snapshot /health /report）、`handlers/recap-report.mjs`（纯聚合）。

**总行数反而从 642 涨到 794（+152）**，全是四份模块头——import、工厂签名、导出。这是用行数换"打开门面能一眼看完整个服务面"，不是净减；如果按净减行数考核，这一步应该撤销。

顺带收敛掉两处重复：五份 `version.bump(); results.clear();` 并成 `onDataChanged`，`riskCache.at = 0` 收成 `onBackupConfigChanged`。四处新增守护（`test/realtime-architecture.test.mjs`）：门面不得自行分派路由、不得查库、不得声明 `handle*`、handler 不得自带监听器或反向构造 server——把一段 handler 贴回门面，前三条同时变红。

---

## 4. 总验收

### 4.1 必跑

```bash
npm test
node --test test/ingest-transaction.test.mjs test/adapter-contract.test.mjs test/file-incremental-tail.test.mjs
npm run verify:m5
npm run verify:m11
npm run verify:m15
npm run verify:m18
npm run verify:m26
npm run verify:qoder-credits
npm run verify:restore-drill
npm run verify:dependencies
```

### 4.2 断言

- `npm test` 全部通过，且测试数不少于迁移前基线。
- 每个迁移适配器的普通/半行/轮转/不可读场景都有回归。
- ingest 失败注入覆盖：insert 失败、derive 失败、cursor 写入失败、publish 失败。
- 任意 publish 失败后下一轮只 duplicate，不 replay。
- 文件读取失败不会出现“源健康但 cursor 不前进”。
- 真实源 mtime 不变；真实日志缺失时明确记录 unavailable。
- `verify:m18` 若受本机单实例锁影响，记录 electronOut，不伪造通过。

### 4.3 性能

- 迁移前后对同一 10MB 会话做 ingest 计时，差异不得超过 20%。
- 大文件 raccoon 前缀哈希仍遵守 ≤1MiB 精确、较大文件检查点策略。
- 事务内不得出现 `await` 文件 IO。

### 4.4 验收记录（2026-12-02，0.1.173）

**4.1 必跑**

| 命令 | 结果 |
|---|---|
| `npm test` | 991 项，989 pass / 2 skip / 0 fail |
| `node --test ingest-transaction adapter-contract file-incremental-tail` | 83 项，81 pass / 2 skip |
| `verify:m5` | 7/7 |
| `verify:m11` | 14/14 |
| `verify:m15` | 8/8 |
| `verify:m18` | 7/8，M18-8 见下 |
| `verify:m26` | 4 项失败，见下 |
| `verify:qoder-credits` | 8/8 |
| `verify:restore-drill` | `ok: true` |
| `verify:dependencies` | **阻塞**：1 high + 6 moderate，见下 |

**三项非绿，逐条说明（不伪造通过）**

1. **`verify:m18` M18-8**（Electron 告警视图 + 静音开关 + 浮动徽标）：`ready: false`、`fetch failed`，Electron 输出 `Unable to move the cache: 拒绝访问。 (0x5)`。本机 Electron 缓存目录被占用，属于 4.2 已预告的"本机单实例锁"情形，按约定记录 `electronOutput` 不改判。其余 7 项（阈值、SSE 告警、冷却去重、错误率、静音持久化、告警历史、CLI 参数校验）全绿。
2. **`verify:m26`**：M26-1/2/5/6 失败。该脚本读的是本机**正在写入**的真实 WorkBuddy 日志（`~/.workbuddy/logs`），并把它与同一时刻的独立行扫描对比。连跑两次：第一次 `countProblems` 有 1 条（lens 576 / 独立 575），第二次为空；两次的计数本身也从 576 漂到 579，`M26-6` 的 `changed` 从 5 变 2。结论：**这是活日志漂移，不是缺陷**，该脚本在本机活跃时无法作为稳定门禁。
3. **`verify:dependencies`**：`tar <=7.5.24` 为 high（transitive，经 `electron-builder` 链），另有 6 个 moderate 同链。修复需要 `electron-builder` 跨大版本升级（25.1.0），属构建工具链决策，本次不动。该问题与 A16/A17b 无关：`package.json` 在迁移区间只改了版本号。

**4.2 断言**

- 测试数：起点 882 → 收口 991，只增不减。
- 每个迁移适配器的普通/半行/轮转/不可读场景：`adapter-contract.test.mjs` 逐源覆盖，2 处 skip 是 minimax/codearts 无 `parserVersion`，已注明原因。
- ingest 失败注入四项齐全：insert（`A17a-3 an insert failure keeps the previous cursor`）、derive（`A17a-1 a dimension failure…`）、cursor 写入（`A17a-3 a cursor write failure…`）、publish（`A17a-1 post-commit hook failure keeps the committed cursor`）。
- publish 失败后下一轮只 duplicate：同一用例断言 `rowsNew === 0 && rowsDup === 1`。
- 读失败不出现"源健康但 cursor 不前进"：`an unreadable file is one scoped error and keeps its cursor` 同时断言 `errors.length > 0` 与 offset 不变。
- 真实源 mtime：`M26-6` 在本机活跃时必然报 changed，按第 2 条处理。

**4.3 性能**

- 10 MiB 会话 ingest 计时（同一脚本、同一机器，各 3 轮取中位数，减去空跑以剔除进程启动）：基线 `69a800f`（A16 之前）**1132 ms**，HEAD **1186 ms**，**+4.8%**，在 20% 阈值内；两者样本区间重叠（HEAD 1136–1264 / 基线 1130–1176），差异在噪声量级。
- 前缀摘要与事务代码在迁移区间零改动（`git diff 69a800f..HEAD -- src/adapters/file-state.mjs src/recap/store.mjs src/store/` 为空），故"≤1MiB 精确 + 检查点"与"事务内无 `await` 文件 IO"按构造成立；`commitIngestBatch` 是同步函数，全文件 `await` 计数为 0。

---

## 5. 风险与回滚

| 风险 | 预防 | 回滚 |
|---|---|---|
| 抽象过度 | runner 不出现超过 3 个 adapter 特判 | 保留该 adapter 专用实现 |
| cursor 格式变化 | 新字段可选；parserVersion 不变 | revert 单 adapter commit |
| 长事务 | 只包 DB 操作 | revert A17a 单卡 |
| 维度失败阻断批次 | 先跑失败注入；决定事务内 upsert | 回退到 publish 阶段并保留自愈 |
| 服务拆分行为变化 | 只移动代码、不改协议 | revert A17b 单卡 |
| 真实源验证不稳定 | fixture 入门禁，真实源只读对账 | 记录 unavailable，不改测试 |

---

## 6. 人力与批次

| 阶段 | 人日 | 批次 |
|---|---:|---|
| A17a | 3–4 | A17a-1..4 |
| A16 | 2–3 | 契约矩阵 + readLineTail + 守护 |
| A17b | 2–3 | A17b-1..4 |
| 总验收 | 3–4 | 性能、真实源、门禁 |
| **合计** | **16–23** | 每个 Task 独立 commit |

建议先做 Task 1–4，完成后再评估 A16 的抽象是否成立；不要在 A17a 未稳定时开始批量迁移适配器。

---

## 7. A16 抽象评估（2026-12-02，A17a 之后）

> **结论先行：单个 `runner.mjs` 不成立；共享原语层成立。** 建议把 Task 6 换成 6a/6b 两个小抽取，取消 Task 7–13 的逐适配器迁移。**该建议已于 2026-12-02 被接受并按此重写第 2 节。**

### 7.1 现状：9 个文件源，三种读法

| 形状 | 源 | 读单位 | 轮转后的动作 | 游标里的源级派生状态 |
|---|---|---|---|---|
| A 行尾增量 + 逐文件替换 | codebuddy / workbuddy / workbuddy-intl / minimax / codearts / doubaowork | 行 | 只清该文件的 raw_ref 前缀 | 无（doubaowork 另带 per-file aggregate） |
| B 行尾增量 + 整源重建 | raccoon / qoder / qoder-desktop | 行 | 清所有 scannedFiles，全部从 0 重放 | 有（sums/calibration/session 树） |
| C 整文件帧解码 | dsh | zstd 帧 | 整源重建 | 有（frames 索引 + parseState） |

SQLite 源（zcode / qoder-credits / miaoshou）按 0.2 不进入本抽象。

### 7.2 量化

- 7 个实现的 `readIncremental` 合计 **1,117 行**；跨 ≥5 个适配器**逐字相同**的行只有 **47 行（4%）**。
- 五段骨架（轮转判定 → unchanged → 读尾+快照 → parse → 写游标）人人都有，但每段的变量名、错误恢复策略、per-file state 形状都不同。
- 其中真正通用且零分歧的只有"读尾 + 定锚 + 快照复核 + 错误记账"，约 25–30 行/适配器，合计约 200 行。
- 适配器测试 143 条（不含 dsh），全部压在行为上；任何骨架重写都要用它们做安全网。
- Task 5 的契约矩阵新增 63 条（61 pass / 2 显式 skip），覆盖 7 个实现 × 9 个场景。

### 7.3 为什么单个 runner 不成立

要把 A/B 两族塞进同一个 `runFileBatch`，至少需要 8 个策略钩子：

1. `resolveFileIdentity` —— minimax（目录名/manifest）、codearts（meta.json）、raccoon（session 头）、doubaowork（assignment）、codebuddy（无）
2. `fingerprintFields` —— codearts 的 unchanged 比 ctimeMs，raccoon 不比 offset
3. `rotationPolicy` —— `purge-file`（A 族）vs `rebuild-source`（B 族）
4. `partialLinePolicy` —— 留尾重试（5 个行读源）/ `size:-1` 哨兵（raccoon）/ `partial` 字节数（doubaowork）
5. `preScan` —— workbuddy/minimax/raccoon 的轮转预扫、doubaowork 的 metadata 预扫
6. `sourceAggregate` —— qoder 的 sums/calibration、doubaowork 的 aggregate
7. `rebuildTriggers` —— parserVersion / auditVersion / pendingRebuild / forceRebuild 四种
8. `outputs` —— creditEvents / activity / recalibrate / calibration / scannedFiles

第 5 节自己写的护栏是"runner 不出现超过 3 个 adapter 特判"。8 > 3，按计划自己的标准就该判不成立。

B 族的整源重建不是历史包袱，是必需的：它们的游标带源级派生值（qoder 的校准分档、raccoon/dsh 的 session 树），任何一个文件轮转都会让整源派生值失效，逐文件替换救不回来。doubaowork 是边界案例：它同样带 per-file aggregate，但轮转只走逐文件 purge，所以归 A 族——这也说明"带派生状态"并不必然推出"必须整源重建"。

### 7.4 仍然成立的抽象

共享原语层已经成立，而且已经在用（R16/A03/A04 的成果）：`walkFiles`、`inspectFile`、`readFileSnapshot`、`assertFileSnapshot`、`createSnapshotGuard`、`linePrefix`、`nextLineOffset`、`readLineAnchor`、`isReplacement`、`hasFileTracking`、`nextUpgradeVersion`。

真正还没抽的只剩一段：**读尾 + 定锚 + 快照复核 + 错误记账**。6 个行读适配器逐字重复，只有两个参数不同（轮转时 `fallbackAnchor` 是否置空、`allowZeroAnchor`）。qoder 是第 7 个行读适配器，但它的 cursor 来自解析器而非 `linePrefix`，不属于同一形状。

```js
// src/adapters/file-incremental/tail.mjs
export async function readLineTail(file, offset, {
  fallbackAnchor = null,
  allowZeroAnchor = false,
} = {}) { /* ... */ }
// → { snapshot, consumable, nextOffset, anchor, bytesRead }
// 失败即抛错，调用方统一转成 errors.push(`${relPath}: ${msg}`) 并保留 prev
```

6/7 覆盖，0 个特判。**实际净减 47 行（适配器层），远低于此处估的 150–200 行**——重复的是一段 12 行的代码，抽走后每个调用点仍要留 try/catch 与解构。价值在把"快照 → 切行 → 定锚 → 复核"的顺序收敛成一处，不在行数。

### 7.5 对计划的修订建议

> 下表的任务编号是**改写前**的编号，仅作为评估记录；改写后的实际范围见第 2 节 Task 5–8。

| 原任务 | 建议 | 理由 |
|---|---|---|
| Task 5 契约矩阵 | **保留，改口径** | 行为矩阵是任何重构的安全网。但 9 场景 × 9 源有 3 处不适用：minimax/codearts 没有 parserVersion；raccoon/qoder 的"轮转"表现为 rebuild 而非逐文件 purge。改为"通用场景 + 每源声明期望"，不适用处显式 skip 并注明原因 |
| Task 6 runner/decide/cursor | **替换为 6a `readLineTail`（必做）+ 6b `planFileScan`（可选）** | 6a 零特判；6b 要 fingerprint/rotationPolicy 两个钩子，等 6a 落地且契约矩阵全绿后再评估 |
| Task 7–10（A 族迁移） | **取消** | 6a 之后剩下的差异只有 parse 与 identity，属正常分工；再抽就要引入钩子 |
| Task 11–13（B 族迁移） | **取消** | 整源重建是架构必需，不是重复 |
| Task 14（SQLite/DSH 收口） | **保留但缩到版本契约** | `nextUpgradeVersion` 已统一；DSH 的帧解码不进入行读抽象 |
| Task 15 架构守护 | **保留，改断言对象** | 断言"文件适配器必须走 readFileSnapshot + assertFileSnapshot，禁止自己 fs.readFile 会话日志；版本字段必须走 nextUpgradeVersion"，而不是断言 nextFiles 归属 |

人力：A16 从 8–12 人日降到 **2–3 人日**（6a 半天 + 契约矩阵 1 天 + 守护 0.5 天）。

### 7.6 拍板结果（2026-12-02）

1. **接受**"取消统一 runner、只抽 `readLineTail`"的改口径，第 2 节已按此重写（Task 5–8）。
2. **先做 Task 5 契约矩阵**，已完成：`test/adapter-contract.test.mjs`，61 pass / 2 skip。
3. **Task 6a 已完成（0.1.171）**：`readLineTail` 抽出，6 个适配器逐个替换，矩阵全程 61 pass / 2 skip，`npm test` 953/953。
4. **Task 7 / Task 8 已完成（0.1.172），A16 收口。** 版本契约两侧各一个函数，架构守护五条规则；`npm test` 963/963。
5. 下一步：A17b 实时服务拆分（Task 9–12），从 SSE hub 开始——`server.mjs` 现在 790 行，四个任务拆完只留组装。
6. **A17b 已完成（0.1.173）**：`server.mjs` 790 → 719 → 669 → 642 → **215** 行，四个任务各自一个 commit。实时层现在是 `sse-hub` / `http-router` / `config-mutations` / `lifecycle` / `handlers/*` 五块加一个组合根。`npm test` 991（989 pass / 2 skip），`verify:m5` 7/7、`verify:m15` 8/8。
