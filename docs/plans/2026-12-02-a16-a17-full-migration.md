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
A17a-1 失败注入基线
  → A17a-2 commitBatch
  → A17a-3 cursor 同事务
  → A17a-4 publish 分离
  → A16-1 契约矩阵
  → A16-2 runner
  → A16-3..9 逐适配器迁移
  → A16-10 SQLite/DSH 契约收口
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

## 2. A16：文件适配器状态机

### Task 5：建立适配器契约矩阵

**Files:**
- Create: `test/adapter-contract.test.mjs`
- Read: `src/adapters/file-state.mjs`
- Read: `src/adapters/base.mjs`

**Step 1: 先写矩阵测试**

参数化列出文件适配器：

```js
const FILE_ADAPTERS = [
  'codebuddy', 'workbuddy', 'workbuddy-intl', 'minimax',
  'codearts', 'raccoon', 'qoder', 'qoder-desktop', 'doubaowork',
];
```

每个适配器必须通过 9 个场景：

1. first read
2. unchanged
3. append complete line
4. append half line
5. truncate to empty
6. same-size rewrite
7. larger rewrite with changed head
8. unreadable file
9. parserVersion upgrade with one unreadable file

断言统一字段：`events`、`creditEvents`、`errors`、`rotatedFiles`、`cursor.files[rel].offset`、版本字段。

**Step 2: 允许按适配器暂时 `skip`**

迁移前尚未具备统一契约的用 `test.skip('A16 ...')` 标记，迁移一个打开一个。禁止全量 skip 后忘记开启。

**Step 3: 运行**

Run: `node --test test/adapter-contract.test.mjs`
Expected: 至少一个未迁移适配器失败或 skip，测试文件本身可运行。

**Step 4: Commit**

```bash
git add test/adapter-contract.test.mjs
git commit -m "test: define file adapter contract matrix"
```

---

### Task 6：实现 runner 与 cursor 合并

**Files:**
- Create: `src/adapters/file-incremental/decide.mjs`
- Create: `src/adapters/file-incremental/cursor.mjs`
- Create: `src/adapters/file-incremental/runner.mjs`
- Test: `test/file-incremental-runner.test.mjs`

**Step 1: 写单元测试**

`decide.mjs`：

- 无 prev → first
- offset==size 且指纹相同 → unchanged
- size>offset → append
- size<offset / identity 变化 / head 变化规则 → rotation
- parserVersion 老 → rescan

`cursor.mjs`：

- 成功 append 才更新 offset
- 成功 rotation 才进入 rotatedFiles
- 失败保持旧 entry
- rescan 未完成时版本不推进

`runner.mjs`：

- 文件读取失败不进入 rotatedFiles
- 零字节 rotation 进入 rotatedFiles
- snapshot guard 失败不推进
- bytesRead/errors 聚合正确

**Step 2: 运行失败**

Run: `node --test test/file-incremental-runner.test.mjs`
Expected: FAIL，模块不存在。

**Step 3: 写最小实现**

runner 接收：

```js
export async function runFileBatch({
  files,
  cursor,
  parserVersion,
  auditVersion = null,
  rescan = false,
  inspect,
  readFile,        // adapter hook
  parse,           // adapter hook
  finalize,        // adapter hook，可选 credit/audit
  now = Date.now(),
}) { ... }
```

强制不变量：

- 只有 `readFileSnapshot + assertFileSnapshot + parse` 都成功后才写 `nextFiles`
- `rotatedFiles` 只在成功读取后 push
- 读取失败保留 prev，并写 `errors`
- 版本只在 `rescanComplete` 时推进

**Step 4: 运行通过**

Run: `node --test test/file-incremental-runner.test.mjs`
Expected: PASS。

**Step 5: Commit**

```bash
git add src/adapters/file-incremental test/file-incremental-runner.test.mjs
git commit -m "feat: add file incremental runner"
```

---

### Task 7：迁移 CodeBuddy

**Files:**
- Modify: `src/adapters/codebuddy.mjs`
- Modify: `test/codebuddy.test.mjs`
- Modify: `test/adapter-contract.test.mjs`

**Step 1: 打开契约测试**

移除 codebuddy 的 skip，运行：

`node --test test/adapter-contract.test.mjs test/codebuddy.test.mjs`
Expected: 新 runner 路径失败。

**Step 2: 用 runner 替换手写循环**

保留 CodeBuddy 独有的：

- conversation/model 解析
- subagent 推断
- parserVersion=当前值
- credit/activity 归一化

删除手写的 unchanged/rotation/nextFiles/rotatedFiles 逻辑。

**Step 3: 运行**

Run: `node --test test/codebuddy.test.mjs test/adapter-contract.test.mjs test/ingest-shared.test.mjs`
Expected: PASS。

**Step 4: 验证真实源只读**

Run: `npm run verify:m27`
Expected: 通过；若本机日志缺失，记录 unavailable，不伪造通过。

**Step 5: Commit**

```bash
git add src/adapters/codebuddy.mjs test/codebuddy.test.mjs test/adapter-contract.test.mjs
git commit -m "refactor(codebuddy): use shared file incremental runner"
```

---

### Task 8：迁移 WorkBuddy 与 WorkBuddy Intl

**Files:**
- Modify: `src/adapters/workbuddy.mjs`
- Test: `test/workbuddy.test.mjs`
- Test: `test/adapter-contract.test.mjs`

**Step 1: 打开 WorkBuddy 契约测试**

Run: `node --test test/adapter-contract.test.mjs`
Expected: workbuddy 失败。

**Step 2: 接入 runner**

保留：

- `qua.end` 解析
- coverage/audit 逻辑
- creditEvents
- 两个 adapter 共用 parser

runner 负责：

- rotatedFiles
- parserVersion/auditVersion 联合推进
- 不可读文件保留
- errors 聚合

**Step 3: 运行**

Run: `node --test test/workbuddy.test.mjs test/adapter-contract.test.mjs`
Expected: PASS。

**Step 4: 真实源只读验证**

Run: `npm run verify:m26`
Expected: 记录真实日志基线；历史 end-only 漂移不得强行改成通过。

**Step 5: Commit**

```bash
git add src/adapters/workbuddy.mjs test/workbuddy.test.mjs test/adapter-contract.test.mjs
git commit -m "refactor(workbuddy): use shared file incremental runner"
```

---

### Task 9：迁移 MiniMax

**Files:**
- Modify: `src/adapters/minimax.mjs`
- Test: `test/minimax.test.mjs`
- Test: `test/adapter-contract.test.mjs`

**Steps:**

1. 打开契约测试，确认失败。
2. 保留 sessionId 目录解码、manifest 兜底、空轮转行号重置。
3. runner 接管 offset/anchor/rotation/unchanged。
4. Run: `node --test test/minimax.test.mjs test/adapter-contract.test.mjs`
5. Commit: `refactor(minimax): use shared file incremental runner`

---

### Task 10：迁移 CodeArts

**Files:**
- Modify: `src/adapters/codearts.mjs`
- Test: `test/codearts.test.mjs`
- Test: `test/adapter-contract.test.mjs`

**Steps:**

1. 打开契约测试。
2. 保留 `meta.json` 非对象回退目录身份。
3. 保留 sessionId、format 解析。
4. runner 接管文件推进与错误。
5. Run: `node --test test/codearts.test.mjs test/adapter-contract.test.mjs`
6. Commit: `refactor(codearts): use shared file incremental runner`

---

### Task 11：迁移 Raccoon

**Files:**
- Modify: `src/adapters/raccoon.mjs`
- Test: `test/raccoon.test.mjs`
- Test: `test/adapter-contract.test.mjs`

**Steps:**

1. 保留 chunked state、transcript 解析。
2. runner 接管 prefixHash、anchor、rotation、版本。
3. 确认 D167 的 prefix hash 检查点字段仍写入。
4. Run: `node --test test/raccoon.test.mjs test/adapter-contract.test.mjs`
5. Run: `npm run verify:m26` 只读对账。
6. Commit: `refactor(raccoon): use shared file incremental runner`

---

### Task 12：迁移 Qoder / Qoder Desktop

**Files:**
- Modify: `src/adapters/qoder.mjs`
- Test: `test/qoder.test.mjs`
- Test: `test/adapter-contract.test.mjs`

**Steps:**

1. 两个 adapter 共用 runner，保持同一 transcript parser。
2. 保留 compact-event 口径与 project 归属。
3. Run: `node --test test/qoder.test.mjs test/adapter-contract.test.mjs`
4. Run: `npm run verify:qoder-v01`
5. Commit: `refactor(qoder): use shared file incremental runner`

---

### Task 13：迁移 DoubaoWork

**Files:**
- Modify: `src/adapters/doubaowork.mjs`
- Test: `test/doubaowork.test.mjs`
- Test: `test/adapter-contract.test.mjs`

**Steps:**

1. 保留 activity 与 transcript 双输出。
2. runner 接管扫文件与 cursor。
3. Run: `node --test test/doubaowork.test.mjs test/adapter-contract.test.mjs`
4. Run: `npm run verify:doubaowork`
5. Commit: `refactor(doubaowork): use shared file incremental runner`

---

### Task 14：收口 SQLite 源与 DSH

**Files:**
- Modify: `src/adapters/zcode.mjs`
- Modify: `src/adapters/qoder-credits.mjs`
- Modify: `src/adapters/miaoshou.mjs`
- Modify: `src/adapters/dsh.mjs`
- Test: `test/sqlite-state.test.mjs`
- Test: `test/dsh.test.mjs`

**Steps:**

1. 不改 SQLite 读写，只统一 `sqliteSourceRebuilt` 与 parserVersion 版本契约。
2. 抽出 `src/adapters/sqlite-incremental.mjs`，提供 identity/rebuild/build 结果，不包 parser。
3. Miaoshou 的 per-db 错误与版本保留接入同一契约。
4. DSH 保留帧解码，只接 runner 的失败、版本、errors 契约。
5. Run: `node --test test/sqlite-state.test.mjs test/zcode.test.mjs test/qoder-credits.test.mjs test/miaoshou.test.mjs test/dsh.test.mjs`
6. Commit: `refactor: align sqlite and dsh cursor contracts`

---

### Task 15：删除重复实现并加架构守护

**Files:**
- Modify: adapters after migration
- Create: `test/adapter-architecture.test.mjs`
- Read: `src/adapters/file-incremental/runner.mjs`

**Step 1: 写架构测试**

扫描 `src/adapters/*.mjs`，断言：

- 不允许出现 `parserVersion: PARSER_VERSION` 直接写 cursor。
- 不允许在迁移后的文件 adapter 中手写 `rotatedFiles.push`。
- 不允许绕过 `assertFileSnapshot` 直接使用 snapshot。
- 只允许 `file-incremental/runner.mjs` 维护 `nextFiles`。

**Step 2: 删除死代码**

删除旧 helper、未使用 import、双路径开关。

**Step 3: 运行**

Run: `node --test test/adapter-architecture.test.mjs test/adapter-contract.test.mjs`
Expected: PASS。

**Step 4: 全量回归**

Run: `npm test`
Expected: 全绿。

**Step 5: Commit**

```bash
git add src/adapters test/adapter-architecture.test.mjs
git commit -m "refactor: enforce shared adapter cursor contract"
```

---

## 3. A17b：实时服务拆分

### Task 16：抽 SSE hub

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

---

### Task 17：抽 HTTP router 与鉴权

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

---

### Task 18：抽配置写与 collector 生命周期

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

---

### Task 19：收口 server 门面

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

---

## 4. 总验收

### 4.1 必跑

```bash
npm test
node --test test/ingest-transaction.test.mjs test/adapter-contract.test.mjs test/file-incremental-runner.test.mjs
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
| A16 | 8–12 | A16-1..10 |
| A17b | 2–3 | A17b-1..4 |
| 总验收 | 3–4 | 性能、真实源、门禁 |
| **合计** | **16–23** | 每个 Task 独立 commit |

建议先做 Task 1–4，完成后再评估 A16 的抽象是否成立；不要在 A17a 未稳定时开始批量迁移适配器。

---

## 7. A16 抽象评估（2026-12-02，A17a 之后）

> **结论先行：单个 `runner.mjs` 不成立；共享原语层成立。** 建议把 Task 6 换成 6a/6b 两个小抽取，取消 Task 7–13 的逐适配器迁移。本节只记录评估，Task 5–15 的改写待拍板。

### 7.1 现状：9 个文件源，三种读法

| 形状 | 源 | 读单位 | 轮转后的动作 | 游标里的源级派生状态 |
|---|---|---|---|---|
| A 行尾增量 + 逐文件替换 | codebuddy / workbuddy / workbuddy-intl / minimax / codearts | 行 | 只清该文件的 raw_ref 前缀 | 无 |
| B 行尾增量 + 整源重建 | raccoon / qoder / qoder-desktop / doubaowork | 行 | 清所有 scannedFiles，全部从 0 重放 | 有（sums/calibration/aggregate/session 树） |
| C 整文件帧解码 | dsh | zstd 帧 | 整源重建 | 有（frames 索引 + parseState） |

SQLite 源（zcode / qoder-credits / miaoshou）按 0.2 不进入本抽象。

### 7.2 量化

- 7 个实现的 `readIncremental` 合计 **1,117 行**；跨 ≥5 个适配器**逐字相同**的行只有 **47 行（4%）**。
- 五段骨架（轮转判定 → unchanged → 读尾+快照 → parse → 写游标）人人都有，但每段的变量名、错误恢复策略、per-file state 形状都不同。
- 其中真正通用且零分歧的只有"读尾 + 定锚 + 快照复核 + 错误记账"，约 25–30 行/适配器，合计约 200 行。
- 适配器测试 143 条（不含 dsh），全部压在行为上；任何骨架重写都要用它们做安全网。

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

B 族的整源重建不是历史包袱，是必需的：它们的游标带源级派生值（qoder 的校准分档、doubaowork 的会话聚合、raccoon/dsh 的 session 树），任何一个文件轮转都会让整源派生值失效，逐文件替换救不回来。

### 7.4 仍然成立的抽象

共享原语层已经成立，而且已经在用（R16/A03/A04 的成果）：`walkFiles`、`inspectFile`、`readFileSnapshot`、`assertFileSnapshot`、`createSnapshotGuard`、`linePrefix`、`nextLineOffset`、`readLineAnchor`、`isReplacement`、`hasFileTracking`、`nextUpgradeVersion`。

真正还没抽的只剩一段：**读尾 + 定锚 + 快照复核 + 错误记账**。7 个行读适配器逐字重复，只有两个参数不同（轮转时 `fallbackAnchor` 是否置空、`allowZeroAnchor`）。

```js
// src/adapters/file-incremental/tail.mjs
export async function readLineTail(file, offset, {
  fallbackAnchor = null,
  allowZeroAnchor = false,
} = {}) { /* ... */ }
// → { snapshot, consumable, nextOffset, anchor, bytesRead }
// 失败即抛错，调用方统一转成 errors.push(`${relPath}: ${msg}`) 并保留 prev
```

7/7 覆盖，0 个特判，预计减 150–200 行。

### 7.5 对计划的修订建议

| 原任务 | 建议 | 理由 |
|---|---|---|
| Task 5 契约矩阵 | **保留，改口径** | 行为矩阵是任何重构的安全网。但 9 场景 × 9 源有 3 处不适用：minimax/codearts 没有 parserVersion；raccoon/qoder/doubaowork 的"轮转"表现为 rebuild 而非逐文件 purge。改为"通用场景 + 每源声明期望"，不适用处显式 skip 并注明原因 |
| Task 6 runner/decide/cursor | **替换为 6a `readLineTail`（必做）+ 6b `planFileScan`（可选）** | 6a 零特判；6b 要 fingerprint/rotationPolicy 两个钩子，等 6a 落地且契约矩阵全绿后再评估 |
| Task 7–10（A 族迁移） | **取消** | 6a 之后剩下的差异只有 parse 与 identity，属正常分工；再抽就要引入钩子 |
| Task 11–13（B 族迁移） | **取消** | 整源重建是架构必需，不是重复 |
| Task 14（SQLite/DSH 收口） | **保留但缩到版本契约** | `nextUpgradeVersion` 已统一；DSH 的帧解码不进入行读抽象 |
| Task 15 架构守护 | **保留，改断言对象** | 断言"文件适配器必须走 readFileSnapshot + assertFileSnapshot，禁止自己 fs.readFile 会话日志；版本字段必须走 nextUpgradeVersion"，而不是断言 nextFiles 归属 |

人力：A16 从 8–12 人日降到 **2–3 人日**（6a 半天 + 契约矩阵 1 天 + 守护 0.5 天）。

### 7.6 待拍板

1. 是否接受"取消统一 runner、只抽 `readLineTail`"这一改口径？
2. Task 5 契约矩阵现在做，还是先做 6a 再补？
