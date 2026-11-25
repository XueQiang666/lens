# Qoder 新格式修复 + Desktop 采集源 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 修复 Qoder 1.1.86 起 JSONL 不再写 `message.usage` 导致 CN 源静默断流的回归，并新增 `qoder-desktop` 源采集当前 Qoder Desktop 编辑器的请求级用量（估算口径）。

**Architecture:** 解析器在链尾无 usage 但有 `stop_reason` 时发射纯估算记录（实测新格式 428/428 链尾都带 stop_reason，可作可靠链尾信号）；适配器改为工厂函数，CN 与 Desktop 共用同一解析/估算/校准管线、各自独立游标；游标加 `parserVersion`，旧游标自动触发一次全量重建以补回断流期间的历史。

**Tech Stack:** Node.js 24 ESM，零运行时依赖，`node:test`，`node:sqlite`。

---

## 执行期审查修订（Task 2 质量审查后追加，均已提交并复审通过）

计划参考代码存在两处缺陷，已在 Task 2 审查修复中纠正（提交 1f92947 / fd8fb74 / ccebfeb），后续任务与验收以修订后行为为准：

1. **字节偏移**：`src/qoder/parse.mjs` 的 `state.offset` 原按 UTF-16 字符数推进，与 `readChunk` 的字节读取不匹配，中文文件会反复重读、估算翻倍。已改为 `Buffer.byteLength(chunkText.slice(0, consumed), 'utf8')`（与 workbuddy 适配器口径一致）。
2. **不可用源守卫**：旧游标（缺 `parserVersion`）+ 源目录不可用时，原逻辑会触发空重建并清空该源全部历史。已在 `src/cli.mjs` 与 `src/realtime/collector.mjs` 的 discover 之后加守卫：`available === false` 时记录 error run、保留旧游标（含 `last_error`）、跳过该源。副作用：目录存在但为空也按不可用处理（保护性取舍，接受）。

## 背景与已核实事实（执行者无需重新调查）

1. **断流回归**：Qoder 升级到 1.1.86-hotfix.5.x 后，会话 JSONL 的 assistant 条目不再携带 `message.usage`（CN 与 Desktop 都是）。现有解析器 `src/qoder/parse.mjs:118` `if (!usage) return;` 丢弃全部条目 → 中心库 qoder 最新事件停在 2026-11-18T07:46Z。旧版 1.1.79 文件仍有 usage（链尾携带）。
2. **当前编辑器落点**：Qoder Desktop 会话写在 `~/.qoder/projects/<项目键>/<会话id>.jsonl`；现有 qoder 源只读 `~/.qoder-cn/projects`（`src/config.mjs:34`）。
3. **新格式链结构不变**：assistant 碎片仍按 `parentUuid` 链合并；实测三个新格式文件链尾 100% 带非空 `stop_reason`（41/41、78/78、428/428），中间碎片 `stop_reason` 为 null。每链 `message.id` 唯一。
4. **模型字段变化**：新格式 `message.model` 恒为 `"auto"`；真实选择写在 `runtime-config` 条目的 `model`（如 `qmodel_latest_preview`）。旧格式 `message.model` 是真实键（历史 36675 条中仅 2 条 auto）。
5. **真实 token 不可得**：Desktop 缓冲库 usage 恒 0；`compactUsage` 只在压缩边界偶发；CN `shared_client/cache/db/local.db` 停在 2026-04。新记录只能估算、无 credits。
6. **Desktop 模型目录存在**：`%APPDATA%/com.qoder.app.stable/dynamic-text/qoder.v1.json`（48 个模型标签）与 `~/.qoder/.auth/dynamic-texts.json`。`models.mjs` 目前只找 CN 路径。
7. **双源先例**：`workbuddy-intl`（`src/adapters/workbuddy.mjs:284`）复用同一解析器、独立 id/游标，是本计划的模板。
8. **重建机制已存在**：`src/cli.mjs:173-175` 见 `result.rebuild` 即 `DELETE FROM usage_event WHERE source=?` 后重插。游标缺 `parserVersion` 视为旧版 → 触发重建，无需 schema 迁移。
9. **verify:m3 不会被破坏**：其总量对账只算与 token-panel 索引的交集行（`scripts/verify-m3.mjs:79-88`），新增事件不在索引内会被跳过。

**口径纪律（必须遵守，见 .keep-memory/conventions.md）**：
- 估算口径标 `token_quality='estimated'`、`timing_quality='approx'`；不新增质量标签。
- 对源文件只读，采集前后 mtime 不变。
- 不存消息正文；只存数字、模型名、标识。
- 版本只升 patch：0.1.22 → 0.1.23。提交信息英文 conventional commit；**不 push**。
- 中文文档禁用直角引号「」，一律中文双引号。

---

### Task 1: 解析器支持新格式（无 usage 链尾发射估算记录）

**Files:**
- Modify: `src/qoder/parse.mjs`（`initialFileState` 与 `processEntry` 的 assistant 分支）
- Test: `test/qoder.test.mjs`

- [ ] **Step 1: 写失败测试**

在 `test/qoder.test.mjs` 末尾追加（复用文件顶部已有的 `jsonl`、`REL`、`sampleEntries`、`estimateTokens`、`parseSessionChunk`、`initialFileState`）：

```js
const META = { relPath: REL, sessionId: 'sess-1', project: 'proj-a' };

function newFormatEntries() {
  return [
    { type: 'runtime-config', model: 'qmodel_latest_preview', contextWindow: 200000 },
    { type: 'user', promptId: 'p1', timestamp: '2026-11-19T10:00:00.000Z', message: { content: 'hello world' } },
    { type: 'assistant', uuid: 'n1', parentUuid: null, timestamp: '2026-11-19T10:00:01.000Z', message: { model: 'auto', content: [{ type: 'thinking', thinking: 'think' }] } },
    { type: 'assistant', uuid: 'n2', parentUuid: 'n1', timestamp: '2026-11-19T10:00:03.000Z', message: { model: 'auto', content: [{ type: 'text', text: 'answer' }], stop_reason: 'end_turn' } },
  ];
}

test('new format without usage emits estimate-only record at stop_reason tail', () => {
  const { records, state } = parseSessionChunk(jsonl(newFormatEntries()), initialFileState(), META);
  assert.equal(records.length, 1);
  const rec = records[0];
  assert.equal(rec.id, 'n2');
  assert.equal(rec.tokensIn, null);
  assert.equal(rec.tokensOut, null);
  assert.equal(rec.credits, null);
  assert.equal(rec.stopReason, 'end_turn');
  assert.equal(rec.model, 'qmodel_latest_preview');
  assert.equal(rec.tokensInEst, estimateTokens('hello world'));
  assert.equal(rec.tokensOutEst, estimateTokens('think') + estimateTokens('answer'));
  assert.equal(rec.chainStartTs, '2026-11-19T10:00:01.000Z');
  assert.equal(rec.promptTs, '2026-11-19T10:00:00.000Z');
  assert.equal(state.requests, 1);
  assert.equal(state.skippedNoEnd, 0);
});

test('interrupted chain without stop_reason is skipped and counted', () => {
  const entries = [
    { type: 'user', promptId: 'p1', timestamp: '2026-11-19T10:00:00.000Z', message: { content: 'first' } },
    { type: 'assistant', uuid: 'x1', parentUuid: null, timestamp: '2026-11-19T10:00:01.000Z', message: { model: 'auto', content: [{ type: 'text', text: 'partial' }] } },
    { type: 'user', promptId: 'p2', timestamp: '2026-11-19T10:01:00.000Z', message: { content: 'second' } },
    { type: 'assistant', uuid: 'x2', parentUuid: null, timestamp: '2026-11-19T10:01:02.000Z', message: { model: 'auto', content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' } },
  ];
  const { records, state } = parseSessionChunk(jsonl(entries), initialFileState(), META);
  assert.equal(records.length, 1);
  assert.equal(records[0].id, 'x2');
  assert.equal(state.skippedNoEnd, 1);
});

test('old and new format chains coexist in one file', () => {
  const { records } = parseSessionChunk(jsonl([...sampleEntries(), ...newFormatEntries()]), initialFileState(), META);
  assert.equal(records.length, 2);
  assert.equal(records[0].id, 'a2');
  assert.equal(records[0].credits, 0.5);
  assert.equal(records[1].id, 'n2');
  assert.equal(records[1].credits, null);
});

test('new format chain split across chunks emits once at tail', () => {
  const entries = newFormatEntries();
  const first = parseSessionChunk(jsonl(entries.slice(0, 3)), initialFileState(), META);
  assert.equal(first.records.length, 0);
  const second = parseSessionChunk(jsonl(entries.slice(3)), first.state, META);
  assert.equal(second.records.length, 1);
  assert.equal(second.records[0].tokensOutEst, estimateTokens('think') + estimateTokens('answer'));
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test test/qoder.test.mjs`
Expected: 新增 4 个测试 FAIL（records.length 0 ≠ 1 等），原有测试 PASS。

- [ ] **Step 3: 修改 parse.mjs**

3a. `initialFileState()` 返回对象追加两个字段（放在 `promptTs: null,` 之后）：

```js
    chainOpen: false,
    skippedNoEnd: 0,
```

3b. 把 `processEntry` 中从 `// assistant fragment chain` 到函数结尾的整段替换为：

```js
  // assistant fragment chain
  const continuesChain = entry.parentUuid && entry.parentUuid === state.lastAssistantUuid;
  if (!continuesChain) {
    if (state.chainOpen) state.skippedNoEnd += 1;
    state.pendingOut = 0;
    state.inputSnapshot = state.ctxTokens;
    state.chainStartTs = ts;
    state.promptTs = state.lastPromptTs;
  }
  state.pendingOut += contentTokens;
  state.ctxTokens += contentTokens;
  state.lastAssistantUuid = entry.uuid ?? null;
  state.chainOpen = true;

  const usage = message.usage && typeof message.usage === 'object' ? message.usage : null;
  const stopReason = typeof message.stop_reason === 'string' && message.stop_reason ? message.stop_reason : null;
  // Qoder 1.1.86+ drops message.usage; a non-empty stop_reason still marks
  // the chain tail, so emit an estimate-only record instead of losing it.
  if (!usage && !stopReason) return;
  const u = usage ?? {};

  const tokensIn = positiveOrNull(u.input_tokens);
  const tokensOut = positiveOrNull(u.output_tokens);
  const hasRecordedTokens = tokensIn !== null || tokensOut !== null;
  const messageModel = typeof message.model === 'string' && message.model ? message.model : null;

  records.push({
    id: typeof entry.uuid === 'string' ? entry.uuid : `${fileMeta.sessionId}:${state.offset}:${records.length}`,
    file: fileMeta.relPath,
    sessionId: fileMeta.sessionId,
    project: fileMeta.project,
    ts,
    model: (messageModel && messageModel !== 'auto' ? messageModel : null) || state.model || messageModel || 'unknown',
    credits: Number.isFinite(u.credits) ? u.credits : null,
    originalCredits: Number.isFinite(u.original_credits) ? u.original_credits : null,
    billable: u.billable !== false,
    tokensIn: hasRecordedTokens ? tokensIn : null,
    tokensOut: hasRecordedTokens ? tokensOut : null,
    cacheRead: positiveOrNull(u.cache_read_input_tokens),
    cacheCreate: positiveOrNull(u.cache_creation_input_tokens),
    tokensInEst: state.inputSnapshot ?? state.ctxTokens - state.pendingOut,
    tokensOutEst: state.pendingOut,
    ctxRatio: Number.isFinite(u.context_usage_ratio) ? u.context_usage_ratio : null,
    stopReason,
    promptId: state.lastPromptId,
    chainStartTs: state.chainStartTs,
    promptTs: state.promptTs,
  });
  state.requests += 1;
  state.pendingOut = 0;
  state.chainOpen = false;
```

3c. 更新文件头注释第 5-6 行，把 “only the last entry carries message.usage” 改为：

```js
// One API request is a chain of assistant entries (thinking / text / tool_use
// fragments linked by parentUuid). The tail carries message.usage (Qoder
// <=1.1.79) or at least a non-empty stop_reason (Qoder >=1.1.86, usage gone).
```

- [ ] **Step 4: 跑测试确认通过**

Run: `node --test test/qoder.test.mjs`
Expected: 全部 PASS（原 5 个 + 新 4 个）。

- [ ] **Step 5: 提交**

```bash
git add src/qoder/parse.mjs test/qoder.test.mjs
git commit -m "fix(qoder): emit estimate-only records for usage-less chain tails"
```

---

### Task 2: 适配器工厂 + parserVersion 重建 + Desktop 适配器

**Files:**
- Modify: `src/adapters/qoder.mjs`（整文件重写，见下）
- Test: `test/qoder.test.mjs`

- [ ] **Step 1: 写失败测试**

在 `test/qoder.test.mjs` 末尾追加，并把顶部 import 行
`import { normalizeQoder, qoderAdapter } from '../src/adapters/qoder.mjs';`
改为
`import { normalizeQoder, qoderAdapter, qoderDesktopAdapter } from '../src/adapters/qoder.mjs';`：

```js
test('qoder-desktop normalize uses its own source and provider', () => {
  const raw = {
    id: 'n2', file: REL, sessionId: 'sess-1', project: 'proj-a',
    ts: '2026-11-19T10:00:03.000Z', model: 'qmodel_latest_preview', credits: null,
    tokensInEst: 3, tokensOutEst: 3, calibratedIn: 3, calibratedOut: 3,
    stopReason: 'end_turn', chainStartTs: '2026-11-19T10:00:01.000Z', promptTs: '2026-11-19T10:00:00.000Z',
  };
  const event = qoderDesktopAdapter.normalize(raw);
  assert.equal(event.source, 'qoder-desktop');
  assert.equal(event.provider, 'qoder-desktop');
  assert.equal(event.token_quality, 'estimated');
  assert.equal(event.credits, null);
  assert.equal(event.credit_unit, null);
  assert.equal(normalizeQoder(raw).source, 'qoder');
});

test('qoder-desktop adapter reads new format files end to end', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const projectsDir = join(dir, 'projects');
    const full = join(projectsDir, REL);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, jsonl(newFormatEntries()), 'utf8');
    const cfg = { projectsDir };
    const discovery = await qoderDesktopAdapter.discover(cfg);
    assert.equal(discovery.available, true);
    const first = await qoderDesktopAdapter.readIncremental({}, cfg, discovery);
    assert.equal(first.events.length, 1);
    assert.equal(first.coverage.estimatedOnlyRecords, 1);
    assert.equal(first.coverage.recordedRecords, 0);
    assert.equal(first.cursor.parserVersion, 2);
    const event = qoderDesktopAdapter.normalize(first.events[0]);
    assert.equal(event.source, 'qoder-desktop');
    assert.equal(event.input_tokens, estimateTokens('hello world'));
  } finally {
    cleanup();
  }
});

test('stale cursor without parserVersion triggers full rebuild', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const { projectsDir } = setupProjects(dir);
    const cfg = { projectsDir };
    const discovery = await qoderAdapter.discover(cfg);
    const first = await qoderAdapter.readIncremental({}, cfg, discovery);
    assert.equal(first.rebuild, true);
    const staleCursor = { ...first.cursor };
    delete staleCursor.parserVersion;
    const second = await qoderAdapter.readIncremental(staleCursor, cfg, discovery);
    assert.equal(second.rebuild, true);
    assert.equal(second.events.length, 1);
    const third = await qoderAdapter.readIncremental(second.cursor, cfg, discovery);
    assert.equal(third.rebuild, false);
    assert.equal(third.events.length, 0);
  } finally {
    cleanup();
  }
});

test('coverage reports interrupted chains as skippedNoEnd delta', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const projectsDir = join(dir, 'projects');
    const full = join(projectsDir, REL);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, jsonl([
      { type: 'user', promptId: 'p1', timestamp: '2026-11-19T10:00:00.000Z', message: { content: 'first' } },
      { type: 'assistant', uuid: 'x1', parentUuid: null, timestamp: '2026-11-19T10:00:01.000Z', message: { model: 'auto', content: [{ type: 'text', text: 'partial' }] } },
    ]), 'utf8');
    const cfg = { projectsDir };
    const first = await qoderDesktopAdapter.readIncremental({}, cfg, await qoderDesktopAdapter.discover(cfg));
    assert.equal(first.events.length, 0);
    writeFileSync(full, jsonl([
      { type: 'user', promptId: 'p2', timestamp: '2026-11-19T10:01:00.000Z', message: { content: 'second' } },
      { type: 'assistant', uuid: 'x2', parentUuid: null, timestamp: '2026-11-19T10:01:02.000Z', message: { model: 'auto', content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' } },
    ]), { flag: 'a' });
    const second = await qoderDesktopAdapter.readIncremental(first.cursor, cfg, await qoderDesktopAdapter.discover(cfg));
    assert.equal(second.events.length, 1);
    assert.equal(second.coverage.skippedNoEnd, 1);
  } finally {
    cleanup();
  }
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test test/qoder.test.mjs`
Expected: 新测试 FAIL（`qoderDesktopAdapter` 未导出 / `parserVersion` undefined）。

- [ ] **Step 3: 重写 src/adapters/qoder.mjs 为以下完整内容**

```js
import { promises as fs } from 'node:fs';

import { defineAdapter } from './base.mjs';
import { scanSessionFiles } from '../qoder/scan.mjs';
import { initialFileState, parseSessionChunk } from '../qoder/parse.mjs';
import { resolveModelName } from '../qoder/models.mjs';
import { accumulateRecords, calibratedEstimate, emptySums, factorsFromSums } from '../qoder/calibration.mjs';

// Bump when parse semantics change: cursors written by older parsers trigger
// a one-time full rebuild so history is re-emitted under the new caliber.
const PARSER_VERSION = 2;

function factorSignature(calibration) {
  const sig = {};
  for (const [model, cal] of Object.entries(calibration ?? {})) {
    sig[model] = { in: cal.in ?? null, out: cal.out ?? null };
  }
  return JSON.stringify(sig);
}

async function readChunk(file, offset) {
  const length = file.size - offset;
  if (length <= 0) return '';
  let handle;
  try {
    handle = await fs.open(file.path, 'r');
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, offset);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle?.close().catch(() => {});
  }
}

function metaOf(file) {
  return { relPath: file.relPath, sessionId: file.sessionId, project: file.project };
}

export function normalizeQoder(raw, { source = 'qoder', provider = 'qoder-cn' } = {}) {
  const chainStart = raw.chainStartTs ? Date.parse(raw.chainStartTs) : NaN;
  const prompt = raw.promptTs ? Date.parse(raw.promptTs) : NaN;
  const tail = raw.ts ? Date.parse(raw.ts) : NaN;
  const ttft = Number.isFinite(chainStart) && Number.isFinite(prompt) ? Math.max(0, chainStart - prompt) : null;
  const duration = Number.isFinite(tail) && Number.isFinite(chainStart) ? Math.max(0, tail - chainStart) : null;

  return {
    source,
    event_id: raw.id,
    session_id: raw.sessionId || null,
    project_key: raw.project || null,
    project_path: null,
    agent_role: 'main',
    model_raw: raw.model || null,
    model_display: resolveModelName(raw.model),
    provider,
    ts_utc: raw.ts || null,
    input_tokens: raw.calibratedIn ?? null,
    cache_read_tokens: null,
    cache_write_tokens: null,
    output_tokens: raw.calibratedOut ?? null,
    reasoning_tokens: null,
    total_tokens: null,
    token_quality: 'estimated',
    ttft_ms: ttft,
    duration_ms: duration,
    generation_ms: null,
    output_tps: null,
    timing_quality: 'approx',
    credits: Number.isFinite(raw.credits) ? raw.credits : null,
    credit_unit: raw.credits !== null && raw.credits !== undefined ? 'qoder-credit' : null,
    status: raw.stopReason ? 'completed' : 'unknown',
    stop_reason: raw.stopReason || null,
    raw_ref: `${raw.file}#${raw.id}`,
  };
}

export function createQoderAdapter({ id, provider }) {
  return defineAdapter({
    id,

    async discover(sourceConfig = {}) {
      const projectsDir = sourceConfig.projectsDir;
      if (!projectsDir) return { available: false, reason: 'projectsDir not configured', files: [] };
      const files = await scanSessionFiles(projectsDir);
      return { available: files.length > 0, projectsDir, files };
    },

    async readIncremental(cursor = {}, sourceConfig = {}, discovery = {}) {
      const files = discovery.files ?? (await scanSessionFiles(sourceConfig.projectsDir));
      const prevFiles = cursor?.files ?? {};
      const prevSums = cursor?.sums ?? {};
      const prevCalibration = cursor?.calibration ?? {};
      const staleParser = (cursor?.parserVersion ?? 1) < PARSER_VERSION;

      const rotatedFiles = files
        .filter((file) => prevFiles[file.relPath] && file.size < prevFiles[file.relPath].offset)
        .map((file) => file.relPath);

      let nextFiles = {};
      let sums = { ...prevSums };
      let records = [];
      let bytesRead = 0;

      for (const file of files) {
        const prev = prevFiles[file.relPath];
        const unchanged = prev && prev.size === file.size && prev.mtimeMs === file.mtimeMs && prev.offset === file.size;
        if (unchanged) {
          nextFiles[file.relPath] = { ...prev };
          continue;
        }
        if (prev && file.size < prev.offset) {
          nextFiles[file.relPath] = { ...prev };
          continue;
        }
        const offset = prev?.offset ?? 0;
        const text = await readChunk(file, offset);
        bytesRead += Buffer.byteLength(text, 'utf8');
        const parsed = parseSessionChunk(text, prev?.state ?? initialFileState(), metaOf(file));
        records.push(...parsed.records);
        accumulateRecords(sums, parsed.records);
        nextFiles[file.relPath] = { offset: parsed.state.offset, size: file.size, mtimeMs: file.mtimeMs, state: parsed.state };
      }

      let calibration = factorsFromSums(sums);
      const factorsChanged = factorSignature(calibration) !== factorSignature(prevCalibration);
      const rebuild = rotatedFiles.length > 0 || factorsChanged || staleParser;

      if (rebuild) {
        nextFiles = {};
        sums = emptySums();
        records = [];
        for (const file of files) {
          const text = await readChunk(file, 0);
          const parsed = parseSessionChunk(text, initialFileState(), metaOf(file));
          records.push(...parsed.records);
          accumulateRecords(sums, parsed.records);
          nextFiles[file.relPath] = { offset: parsed.state.offset, size: file.size, mtimeMs: file.mtimeMs, state: parsed.state };
        }
        calibration = factorsFromSums(sums);
      }

      const events = records.map((rec) => {
        const est = calibratedEstimate(calibration, rec);
        return { ...rec, calibratedIn: est.tokensInEst, calibratedOut: est.tokensOutEst };
      });

      let skippedNoEnd = 0;
      for (const [relPath, fileState] of Object.entries(nextFiles)) {
        const prevCount = rebuild ? 0 : (prevFiles[relPath]?.state?.skippedNoEnd ?? 0);
        skippedNoEnd += (fileState.state?.skippedNoEnd ?? 0) - prevCount;
      }
      const recordedRecords = records.filter((rec) => rec.tokensIn !== null || rec.tokensOut !== null).length;

      return {
        events,
        cursor: { files: nextFiles, sums, calibration, parserVersion: PARSER_VERSION },
        filesScanned: files.length,
        bytesRead,
        badLines: 0,
        rotatedFiles,
        rebuild,
        calibration,
        coverage: {
          filesScanned: files.length,
          recordsProduced: events.length,
          recordedRecords,
          estimatedOnlyRecords: events.length - recordedRecords,
          skippedNoEnd,
          rebuild,
        },
      };
    },

    normalize(raw) {
      return normalizeQoder(raw, { source: id, provider });
    },
  });
}

export const qoderAdapter = createQoderAdapter({ id: 'qoder', provider: 'qoder-cn' });
export const qoderDesktopAdapter = createQoderAdapter({ id: 'qoder-desktop', provider: 'qoder-desktop' });
```

- [ ] **Step 4: 跑测试确认通过**

Run: `node --test test/qoder.test.mjs`
Expected: 全部 PASS。注意原有 “incremental, idempotent and rotation rebuild” 测试仍须绿（首次读取现在 rebuild=true 属预期）。

- [ ] **Step 5: 提交**

```bash
git add src/adapters/qoder.mjs test/qoder.test.mjs
git commit -m "feat(adapters): qoder adapter factory with desktop source and parser-version rebuild"
```

---

### Task 3: 配置、注册表与模型目录

**Files:**
- Modify: `src/config.mjs:34`（qoder 行后追加）
- Modify: `src/adapters/index.mjs`（import 与注册）
- Modify: `src/qoder/models.mjs`（`APP_ID` 常量与 `candidateFiles`）
- Test: `test/qoder.test.mjs`

- [ ] **Step 1: 写失败测试**

在 `test/qoder.test.mjs` 末尾追加，并在顶部 import 区追加：

```js
import { defaultConfig } from '../src/config.mjs';
import { listAdapters, resolveAdapters } from '../src/adapters/index.mjs';
import { resolveModelName } from '../src/qoder/models.mjs';
```

```js
test('qoder-desktop is configured, registered and resolvable', () => {
  const cfg = defaultConfig();
  assert.equal(cfg.sources['qoder-desktop'].enabled, true);
  assert.match(cfg.sources['qoder-desktop'].projectsDir, /\.qoder[\\/]projects$/);
  assert.ok(listAdapters().includes('qoder-desktop'));
  const ids = resolveAdapters(cfg).map((t) => t.adapter.id);
  assert.ok(ids.includes('qoder-desktop'));
  assert.ok(ids.includes('qoder'));
});

test('model resolution keeps working for known keys', () => {
  assert.equal(resolveModelName('dfmodel'), 'DeepSeek-V4-Flash');
  assert.equal(resolveModelName(''), 'unknown');
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test test/qoder.test.mjs`
Expected: “configured, registered and resolvable” FAIL。

- [ ] **Step 3: 三处实现**

3a. `src/config.mjs` 在 `qoder: { enabled: true, projectsDir: expand('~/.qoder-cn/projects') },` 之后追加一行：

```js
      'qoder-desktop': { enabled: true, projectsDir: expand('~/.qoder/projects') },
```

3b. `src/adapters/index.mjs`：import 行改为
`import { qoderAdapter, qoderDesktopAdapter } from './qoder.mjs';`
并在 `registerAdapter(qoderAdapter);` 后追加：

```js
registerAdapter(qoderDesktopAdapter);
```

3c. `src/qoder/models.mjs`：把 `const APP_ID = 'com.qodercn.app.stable';` 改为
`const APP_IDS = ['com.qodercn.app.stable', 'com.qoder.app.stable'];`
并把 `candidateFiles()` 整体替换为：

```js
function candidateFiles() {
  const files = [];
  for (const appId of APP_IDS) {
    if (process.platform === 'win32' && process.env.APPDATA) {
      files.push(path.join(process.env.APPDATA, appId, 'dynamic-text', 'qoder.v1.json'));
    } else if (process.platform === 'darwin') {
      files.push(path.join(os.homedir(), 'Library', 'Application Support', appId, 'dynamic-text', 'qoder.v1.json'));
    } else {
      files.push(path.join(os.homedir(), '.config', appId, 'dynamic-text', 'qoder.v1.json'));
    }
  }
  const qoderHome = process.env.QODER_HOME || path.join(os.homedir(), '.qoder-cn');
  files.push(path.join(qoderHome, '.auth', 'dynamic-texts.json'));
  files.push(path.join(os.homedir(), '.qoder', '.auth', 'dynamic-texts.json'));
  return files;
}
```

（CN 路径保持在前，原有解析顺序与结果不变；Desktop 目录作为补充候选。）

- [ ] **Step 4: 跑测试确认通过**

Run: `node --test test/qoder.test.mjs`
Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
git add src/config.mjs src/adapters/index.mjs src/qoder/models.mjs test/qoder.test.mjs
git commit -m "feat(config): register qoder-desktop source and desktop model catalog"
```

---

### Task 4: 界面来源标签与估算标记

**Files:**
- Modify: `desktop/renderer/dashboard.js:77`（SOURCE_LABELS）与 `:742`（估标签）
- Modify: `desktop/renderer/renderer.js:39`（悬浮框估标签）
- Test: `test/dashboard.test.mjs`

- [ ] **Step 1: 写失败测试**

在 `test/dashboard.test.mjs` 末尾追加：

```js
test('source labels cover both qoder builds and mark them estimated', () => {
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  assert.ok(js.includes("qoder: 'Qoder CN'"), 'CN label');
  assert.ok(js.includes("'qoder-desktop': 'Qoder Desktop'"), 'desktop label');
  assert.ok(js.includes("['qoder', 'qoder-desktop'].includes(r.source)"), 'dashboard est tag covers both');
  const floating = readFileSync(join(desktopDir, 'renderer', 'renderer.js'), 'utf8');
  assert.ok(floating.includes("['qoder', 'qoder-desktop'].includes(r.source)"), 'floating est tag covers both');
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test test/dashboard.test.mjs`
Expected: 新测试 FAIL，原有插值审计 PASS。

- [ ] **Step 3: 三处替换**

3a. `dashboard.js:77`：

```js
const SOURCE_LABELS = { workbuddy: 'WorkBuddy', 'workbuddy-intl': 'WorkBuddy 国际版', qoder: 'Qoder CN', 'qoder-desktop': 'Qoder Desktop' };
```

3b. `dashboard.js:742` 行内的 `r.source === 'qoder' ? '<span class="tag est">估</span>' : ''` 替换为：

```js
['qoder', 'qoder-desktop'].includes(r.source) ? '<span class="tag est">估</span>' : ''
```

3c. `renderer.js:39` 行内的 `r.source === 'qoder' ? ' (估)' : ''` 替换为：

```js
['qoder', 'qoder-desktop'].includes(r.source) ? ' (估)' : ''
```

（两处三元分支仍是纯字符串字面量，满足 dashboard.test.mjs 的 literalTernary 插值审计。）

- [ ] **Step 4: 跑测试确认通过**

Run: `node --test test/dashboard.test.mjs`
Expected: 全部 PASS（含插值审计）。

- [ ] **Step 5: 提交**

```bash
git add desktop/renderer/dashboard.js desktop/renderer/renderer.js test/dashboard.test.mjs
git commit -m "feat(desktop): label and estimate-tag both qoder sources"
```

---

### Task 5: 验收脚本（真实源独立复算对账）

**Files:**
- Create: `scripts/verify-qoder-desktop.mjs`
- Modify: `package.json`（scripts 区追加）

- [ ] **Step 1: 写验收脚本（完整内容如下）**

```js
#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { loadConfig } from '../src/config.mjs';
import { qoderDesktopAdapter } from '../src/adapters/qoder.mjs';

const CLI_PATH = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const results = [];

function check(name, pass, evidence) {
  results.push({ name, pass: Boolean(pass), evidence });
}

function cli(args, env) {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
  if (result.status !== 0) throw new Error(`cli ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  return JSON.parse(result.stdout);
}

// ---- independent baseline: re-implements estimation + chain replay without
// ---- importing lens parse/estimate code.

const CJK_RE = /[⺀-⻿　-〿぀-ヿ㇀-ㇿ㐀-䶿一-鿿豈-﫿＀-￯가-힯]/;

function est(text) {
  if (!text) return 0;
  let cjk = 0;
  let ascii = 0;
  for (const ch of text) {
    if (CJK_RE.test(ch)) cjk += 1;
    else ascii += 1;
  }
  const t = ascii / 4 + cjk / 1.6;
  return Math.max(t > 0 ? 1 : 0, Math.round(t));
}

function textOf(content) {
  const parts = [];
  (function walk(c) {
    if (c == null) return;
    if (typeof c === 'string') { parts.push(c); return; }
    if (Array.isArray(c)) { c.forEach(walk); return; }
    if (typeof c !== 'object') return;
    if (typeof c.text === 'string') parts.push(c.text);
    if (typeof c.thinking === 'string') parts.push(c.thinking);
    if (c.input !== undefined) { try { parts.push(JSON.stringify(c.input)); } catch { /* ignore */ } }
    if (c.type === 'tool_result' && c.content !== undefined) walk(c.content);
    if (Array.isArray(c.content) && c.type !== 'tool_result') walk(c.content);
  })(content);
  return parts.join('\n');
}

function replay(file) {
  const out = new Map();
  let ctx = 0;
  let pending = 0;
  let snapshot = 0;
  let lastUuid = null;
  let model = null;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let d;
    try { d = JSON.parse(line); } catch { continue; }
    if (d.type === 'runtime-config') { if (typeof d.model === 'string' && d.model) model = d.model; continue; }
    if (d.type !== 'assistant' && d.type !== 'user') continue;
    const m = d.message;
    if (!m || typeof m !== 'object') continue;
    const tokens = est(textOf(m.content));
    if (d.type === 'user') {
      const isTool = Boolean(d.toolUseResult) || Boolean(d.sourceToolAssistantUUID);
      if (!isTool || tokens > 0) ctx += tokens;
      continue;
    }
    const cont = d.parentUuid && d.parentUuid === lastUuid;
    if (!cont) { pending = 0; snapshot = ctx; }
    pending += tokens;
    ctx += tokens;
    lastUuid = d.uuid ?? null;
    const usage = m.usage && typeof m.usage === 'object' ? m.usage : null;
    const stop = typeof m.stop_reason === 'string' && m.stop_reason ? m.stop_reason : null;
    if (!usage && !stop) continue;
    const u = usage ?? {};
    const mm = typeof m.model === 'string' && m.model ? m.model : null;
    out.set(d.uuid, {
      inputEst: snapshot,
      outputEst: pending,
      model: (mm && mm !== 'auto' ? mm : null) || model || mm || 'unknown',
      ts: d.timestamp ?? null,
      credits: Number.isFinite(u.credits) ? u.credits : null,
    });
    pending = 0;
  }
  return out;
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'canvases', 'memory']);

function walkFiles(root, dir = root, depth = 0, acc = []) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      if (depth === 0 || !SKIP_DIRS.has(e.name)) walkFiles(root, full, depth + 1, acc);
      continue;
    }
    if (e.isFile() && e.name.endsWith('.jsonl')) acc.push(full);
  }
  return acc;
}

function baselineFor(projectsDir) {
  const perEvent = new Map();
  const files = walkFiles(projectsDir);
  for (const file of files) {
    for (const [id, rec] of replay(file)) perEvent.set(id, rec);
  }
  return { files, perEvent };
}

function mtimes(files) {
  const map = new Map();
  for (const f of files) { try { map.set(f, statSync(f).mtimeMs); } catch { /* vanished */ } }
  return map;
}

function sameMtimes(before, files) {
  for (const f of files) {
    const was = before.get(f);
    if (was === undefined) continue;
    try { if (statSync(f).mtimeMs !== was) return false; } catch { return false; }
  }
  return true;
}

// ---- Part A: CN source recovered from the usage-less format regression.

async function partA() {
  const config = loadConfig();
  const projectsDir = config.sources.qoder.projectsDir;
  const { files, perEvent } = baselineFor(projectsDir);
  if (files.length === 0) {
    check('QD-A CN source available', true, { skipped: true, projectsDir });
    return;
  }
  const home = mkdtempSync(join(tmpdir(), 'lens-verify-qd-a-'));
  const dbPath = join(home, 'lens.db');
  const env = { LENS_HOME: home };
  const before = mtimes(files);
  try {
    cli(['init', '--json', '--db', dbPath], env);
    const run = cli(['ingest', '--source', 'qoder', '--json', '--db', dbPath], env).runs[0];
    const db = openDatabase(dbPath);
    const rows = db.prepare("SELECT event_id, model_raw, input_tokens, output_tokens, credits, token_quality, timing_quality FROM usage_event WHERE source = 'qoder'").all();
    const calibrated = new Set(db.prepare("SELECT DISTINCT model_raw FROM calibration WHERE version = 'qoder-m3'").all().map((r) => r.model_raw));
    closeDatabase(db);

    const dbIds = new Set(rows.map((r) => r.event_id));
    const missing = [...perEvent.keys()].filter((id) => !dbIds.has(id));
    const uncalibratedRows = rows.filter((r) => !calibrated.has(r.model_raw));
    const mismatches = [];
    for (const row of uncalibratedRows) {
      const exp = perEvent.get(row.event_id);
      if (!exp) continue;
      if (row.input_tokens !== exp.inputEst || row.output_tokens !== exp.outputEst || row.model_raw !== exp.model) {
        mismatches.push({ event_id: row.event_id, db: { input: row.input_tokens, output: row.output_tokens, model: row.model_raw }, expected: exp });
      }
    }
    const creditMismatch = rows.filter((r) => {
      const exp = perEvent.get(r.event_id);
      return exp && exp.credits !== null && r.credits !== exp.credits;
    });
    const qualityBad = rows.filter((r) => r.token_quality !== 'estimated' || r.timing_quality !== 'approx').length;

    check('QD-A1 CN chain count matches independent replay', rows.length === perEvent.size && missing.length === 0, { db: rows.length, expected: perEvent.size, missing: missing.slice(0, 10), rowsNew: run.rowsNew });
    check('QD-A2 new-format history recovered (rows beyond old 36675 era)', run.rowsNew > 0, { rowsNew: run.rowsNew, rebuild: run.rebuild });
    check('QD-A3 uncalibrated estimates match independent replay', mismatches.length === 0, { checked: uncalibratedRows.length, mismatches: mismatches.slice(0, 10) });
    check('QD-A4 recorded credits preserved', creditMismatch.length === 0, { creditMismatch: creditMismatch.slice(0, 10) });
    check('QD-A5 quality labels estimated/approx', qualityBad === 0, { qualityBad });
    check('QD-A6 CN source files untouched', sameMtimes(before, files), { files: files.length });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

// ---- Part B: Desktop source full per-event reconciliation + idempotence.

async function partB() {
  const config = loadConfig();
  const projectsDir = config.sources['qoder-desktop'].projectsDir;
  const { files, perEvent } = baselineFor(projectsDir);
  if (files.length === 0) {
    check('QD-B Desktop source available', true, { skipped: true, projectsDir });
    return;
  }
  const home = mkdtempSync(join(tmpdir(), 'lens-verify-qd-b-'));
  const dbPath = join(home, 'lens.db');
  const env = { LENS_HOME: home };
  const before = mtimes(files);
  try {
    cli(['init', '--json', '--db', dbPath], env);
    const first = cli(['ingest', '--source', 'qoder-desktop', '--json', '--db', dbPath], env).runs[0];
    const db = openDatabase(dbPath);
    const rows = db.prepare("SELECT event_id, model_raw, input_tokens, output_tokens, credits, provider, token_quality, timing_quality, ts_utc FROM usage_event WHERE source = 'qoder-desktop'").all();
    closeDatabase(db);

    const mismatches = [];
    for (const row of rows) {
      const exp = perEvent.get(row.event_id);
      if (!exp) { mismatches.push({ event_id: row.event_id, reason: 'not in baseline' }); continue; }
      if (row.input_tokens !== exp.inputEst || row.output_tokens !== exp.outputEst || row.model_raw !== exp.model || Date.parse(row.ts_utc) !== Date.parse(exp.ts)) {
        mismatches.push({ event_id: row.event_id, db: { input: row.input_tokens, output: row.output_tokens, model: row.model_raw, ts: row.ts_utc }, expected: exp });
      }
    }
    const dbIds = new Set(rows.map((r) => r.event_id));
    const missing = [...perEvent.keys()].filter((id) => !dbIds.has(id));
    const creditsBad = rows.filter((r) => r.credits !== null).length;
    const providerBad = rows.filter((r) => r.provider !== 'qoder-desktop').length;
    const qualityBad = rows.filter((r) => r.token_quality !== 'estimated' || r.timing_quality !== 'approx').length;

    const second = cli(['ingest', '--source', 'qoder-desktop', '--json', '--db', dbPath], env).runs[0];

    check('QD-B1 Desktop per-event tokens/model/ts match independent replay', rows.length === perEvent.size && mismatches.length === 0 && missing.length === 0, { db: rows.length, expected: perEvent.size, mismatches: mismatches.slice(0, 10), missing: missing.slice(0, 10) });
    check('QD-B2 no credits, provider qoder-desktop, estimated/approx', creditsBad === 0 && providerBad === 0 && qualityBad === 0, { creditsBad, providerBad, qualityBad });
    check('QD-B3 second ingest adds zero rows', second.rowsNew === 0 && second.rebuild === false, { rowsNew: second.rowsNew, rebuild: second.rebuild });
    check('QD-B4 Desktop source files untouched', sameMtimes(before, files), { files: files.length });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

// ---- Part C: synthetic fixture — mixed formats, coverage, rebuild, rotation.

function jsonl(entries) {
  return `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`;
}

async function partC() {
  const home = mkdtempSync(join(tmpdir(), 'lens-verify-qd-c-'));
  const projectsDir = join(home, 'projects');
  const rel = 'proj-x/sess-y.jsonl';
  const full = join(projectsDir, rel);
  const dbPath = join(home, 'lens.db');
  const configPath = join(home, 'lens.config.json');
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(configPath, JSON.stringify({ sources: { 'qoder-desktop': { enabled: true, projectsDir } } }), 'utf8');
  const env = { LENS_HOME: home };
  const args = ['ingest', '--source', 'qoder-desktop', '--json', '--db', dbPath, '--config', configPath];
  const cfg = { projectsDir };

  try {
    writeFileSync(full, jsonl([
      { type: 'runtime-config', model: 'qfmodel', contextWindow: 200000 },
      { type: 'user', promptId: 'p1', timestamp: '2026-11-19T10:00:00.000Z', message: { content: 'hello world' } },
      { type: 'assistant', uuid: 'a1', parentUuid: null, timestamp: '2026-11-19T10:00:01.000Z', message: { model: 'qfmodel', content: [{ type: 'thinking', thinking: 'think' }] } },
      { type: 'assistant', uuid: 'a2', parentUuid: 'a1', timestamp: '2026-11-19T10:00:03.000Z', message: { model: 'qfmodel', content: [{ type: 'text', text: 'answer' }], usage: { credits: 0.5 }, stop_reason: 'stop' } },
      { type: 'user', promptId: 'p2', timestamp: '2026-11-19T11:00:00.000Z', message: { content: 'second prompt' } },
      { type: 'assistant', uuid: 'b1', parentUuid: null, timestamp: '2026-11-19T11:00:01.000Z', message: { model: 'auto', content: [{ type: 'text', text: 'interrupted' }] } },
      { type: 'user', promptId: 'p3', timestamp: '2026-11-19T12:00:00.000Z', message: { content: 'third prompt' } },
      { type: 'assistant', uuid: 'c1', parentUuid: null, timestamp: '2026-11-19T12:00:02.000Z', message: { model: 'auto', content: [{ type: 'text', text: 'reply' }], stop_reason: 'end_turn' } },
    ]), 'utf8');

    cli(['init', '--json', '--db', dbPath, '--config', configPath], env);
    const run = cli(args, env).runs[0];
    const db = openDatabase(dbPath);
    const rows = db.prepare("SELECT event_id, credits FROM usage_event WHERE source = 'qoder-desktop' ORDER BY event_id").all();
    closeDatabase(db);
    check('QD-C1 mixed formats: old credits kept, new estimate-only', rows.length === 2 && rows.find((r) => r.event_id === 'a2')?.credits === 0.5 && rows.find((r) => r.event_id === 'c1')?.credits === null, { rows, coverage: run.coverage });
    check('QD-C2 coverage reports interrupted chain', run.coverage?.skippedNoEnd === 1 && run.coverage?.estimatedOnlyRecords === 1 && run.coverage?.recordedRecords === 1, { coverage: run.coverage });

    const discovery = await qoderDesktopAdapter.discover(cfg);
    const first = await qoderDesktopAdapter.readIncremental({}, cfg, discovery);
    const stale = { ...first.cursor };
    delete stale.parserVersion;
    const rebuilt = await qoderDesktopAdapter.readIncremental(stale, cfg, discovery);
    check('QD-C3 stale parser cursor triggers rebuild', rebuilt.rebuild === true && rebuilt.events.length === 2, { rebuild: rebuilt.rebuild, events: rebuilt.events.length });

    const original = statSync(full).size;
    truncateSync(full, Math.floor(original / 2));
    const fourth = cli(args, env).runs[0];
    check('QD-C4 truncation triggers rebuild and purge', fourth.rebuild === true && fourth.rowsRemoved >= 1, { rebuild: fourth.rebuild, rowsRemoved: fourth.rowsRemoved, rotatedFiles: fourth.rotatedFiles });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

await partA();
await partB();
await partC();

const failed = results.filter((r) => !r.pass);
process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, results }, null, 2)}\n`);
process.exit(failed.length === 0 ? 0 : 1);
```

- [ ] **Step 2: package.json scripts 区追加**

在 `"verify:m11": "node scripts/verify-m11.mjs",` 之后追加：

```json
    "verify:qoder-desktop": "node scripts/verify-qoder-desktop.mjs",
```

- [ ] **Step 3: 跑验收**

Run: `npm run verify:qoder-desktop`
Expected: 退出码 0，`ok:true`，QD-A1…QD-C4 全 pass（A/B 若目录不存在则 skipped）。
若 QD-A3 出现 mismatch：先核对 model_raw 是否落在 calibration 表（落在则应跳过），再核对独立 replay 与解析器的 user 工具结果行规则是否一致；不得通过放宽断言掩盖差异。

- [ ] **Step 4: 回归旧验收**

Run: `npm run verify:m3`
Expected: 退出码 0（交集对账不受新增事件影响，见背景第 9 条）。

- [ ] **Step 5: 提交**

```bash
git add scripts/verify-qoder-desktop.mjs package.json
git commit -m "test(verify): independent reconciliation for qoder new format and desktop source"
```

---

### Task 6: 真实采集、文档、版本与收尾

**Files:**
- Modify: `package.json:3`（version 0.1.22 → 0.1.23）
- Modify: `CHANGELOG.md`（顶部追加 0.1.23 节）
- Modify: `docs/01-token-usage-analysis.md`（§3.4 附近订正 + 数据源表）
- Modify: `.keep-memory/open-loops.md` 与当日 log（经 kom）

- [ ] **Step 1: 全量单测**

Run: `npm test`
Expected: 全部 PASS（原 81 项 + 新增约 11 项）。

- [ ] **Step 2: 真实库采集**

Run: `node src/cli.mjs ingest --json`
Expected: `runs` 中 `qoder` 的 `rebuild:true`、`rowsNew>0`（补回 11-18 之后断流的历史）；`qoder-desktop` 的 `rowsNew>0`；其余源正常。若 qoder 的 rowsNew 为 0，检查是否游标已带 parserVersion 2（说明此前已跑过）——用 `node src/cli.mjs status --json` 核对两源水位。

- [ ] **Step 3: 报表核对**

Run: `node src/cli.mjs report source --json`
Expected: 出现 `qoder` 与 `qoder-desktop` 两行；qoder-desktop 的 token_quality 全为 estimated、credits 为 null；请求数与验收脚本基线一致。

- [ ] **Step 4: 版本号与 CHANGELOG**

`package.json` version 改为 `"0.1.23"`。`CHANGELOG.md` 在 `# Changelog` 后追加：

```markdown
## 0.1.23 — 2026-11-19

Qoder 新格式修复与 Desktop 采集源：救活断流的 CN 源，把当前编辑器纳入采集。

- **背景**：Qoder 升级 1.1.86 后会话 JSONL 不再写 `message.usage`，旧解析器把无 usage 的链尾整条丢弃，CN 源自 11-18 07:46 起静默断流；当前 Qoder Desktop 编辑器的数据根 `~/.qoder/projects` 也从未被采集。
- **解析器**：链尾无 usage 但有非空 `stop_reason` 时发射纯估算记录（实测新格式链尾 100% 带 stop_reason）；`message.model="auto"` 时回退 runtime-config 的真实模型键；中断链（无链尾）计入 coverage.skippedNoEnd 报差额。
- **新源 qoder-desktop**：与 qoder 共用解析/估算/校准管线（适配器工厂），独立游标与 `(source,event_id)` 唯一键；默认 enabled，指向 `~/.qoder/projects`。真实 token 与积分在新版落盘中不可得，新记录只有估算口径（estimated/approx），无 credits。
- **一次性重建**：游标新增 parserVersion=2，旧游标自动触发全量重建，补回断流期间历史；不改 schema。
- **模型目录**：models.mjs 增补 Desktop 候选（com.qoder.app.stable dynamic-text 与 ~/.qoder/.auth），CN 顺序不变。
- **UI**：来源标签 Qoder CN / Qoder Desktop，两源都带“估”标记。
- **验证**：新增 verify:qoder-desktop（真实源独立复算逐条对账 + 幂等 + mtime 不变 + 混合格式/中断/重建/轮转夹具）；verify:m3 回归通过。
```

- [ ] **Step 5: docs/01 订正**

在 `docs/01-token-usage-analysis.md` §3.4 标题下追加一段（中文双引号，不用直角引号）：

```markdown
> **2026-11-19 订正（格式断流与新源）**：Qoder 1.1.86 起会话 JSONL 的 assistant 条目不再携带 `message.usage`（CN 与 Desktop 皆然），真实 token/积分落盘断供；链尾仍带非空 `stop_reason`，解析器据此发射纯估算记录，CN 源恢复采集（估算口径、无新增校准样本）。Qoder Desktop（当前编辑器，数据根 `~/.qoder/projects`）新增为独立源 `qoder-desktop`，与 CN 同管线同口径。偶发的真实 token 仅见于压缩边界 `compactUsage`，暂未采集。
```

并在 §2 数据源表 Qoder CN 行后追加一行：

```markdown
| Qoder Desktop | `~/.qoder/projects/**/*.jsonl` | 当前编辑器；1.1.86 起无 usage | 2026-11-19 起采 | 估算（无真实字段） | 近似（消息时间差） | JSONL tail，同 qoder 管线 |
```

- [ ] **Step 6: 提交**

```bash
git add package.json CHANGELOG.md docs/01-token-usage-analysis.md
git commit -m "chore(release): 0.1.23 qoder new-format recovery and desktop source"
```

- [ ] **Step 7: 重启 serve 使新源进入实时采集**

采集器在启动时解析适配器列表，必须重启才加载 qoder-desktop。按约定精确枚举进程（不盲杀镜像名；Git Bash 下 taskkill 用双斜杠）：

```bash
powershell -NoProfile -Command 'Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like "*cli.mjs serve*" } | ForEach-Object { Write-Output $_.ProcessId; Stop-Process -Id $_.ProcessId -Force }'
```

然后后台重启：`node src/cli.mjs serve`（run_in_background），并用 `curl -s http://127.0.0.1:8787/health` 确认存活。Electron 主窗/悬浮框需用户重启 `npm run desktop` 才加载新标签——在收尾汇报中提示，不代杀用户窗口。

- [ ] **Step 8: 记忆收尾**

```bash
kom log "0.1.23：Qoder 1.1.86 无 usage 断流修复（stop_reason 链尾估算发射 + parserVersion 重建）+ qoder-desktop 新源（~/.qoder/projects），verify:qoder-desktop 独立复算全绿，CN 历史补回" --focus "等用户重启 npm run desktop 验收 Qoder CN/Desktop 双源标签与估算标记；观察 qoder-desktop 实时入库与 skippedNoEnd 差额；compactUsage 校准样本未采（待拍板）"
```

（kom 脚本路径见全局指令文件 keep-one-memory 块；找不到时直接手改 `.keep-memory/open-loops.md` 与当日 log。）

---

## 范围外（明确不做）

- `compactUsage` 压缩边界真实 token 的采集/校准（待用户拍板）。
- WorkBuddy 双目录 A/B/C 决策（另一条在途事项，不碰）。
- schema 迁移（parserVersion 走游标，无需动 schema）。
- Desktop `main.sqlite` / 缓冲库（当时的 usage 恒 0，无采集价值）；Qoder CN 0.5.12+ 的 `turn_credits` 已由 `qoder-credits` 适配器另行接入，见 `docs/01-token-usage-analysis.md` §3.4。
- git push（等用户明确指令）。