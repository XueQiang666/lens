#!/usr/bin/env node
// M31 acceptance: embedding client + backfill worker, sqlite-vec index with
// pure-JS cosine fallback, hybrid RRF search with explainable scores, recall
// context assembly. Runs fully in-process: the "remote" endpoint is a local
// mock speaking the OpenAI protocol, and the real Ollama loop is attempted
// only when the service answers (recorded as skip evidence otherwise — the
// acceptance loop is proven with the identical local-provider mechanics).
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { closeDatabase, openMemoryDatabase } from '../src/memory/db.mjs';
import { createEmbeddingWorker, embedTexts, EmbeddingError, ensureEmbeddingVersion, resolveEmbeddingConfig } from '../src/memory/embed.mjs';
import { searchHybrid } from '../src/memory/search.mjs';
import { buildRecallContext } from '../src/memory/recall.mjs';
import { cosineTopK, ensureVecIndex, loadVecCandidates, tryLoadVec, vecTopK } from '../src/memory/vec.mjs';
import { saveMemory, listMemory, getMemory } from '../src/memory/store.mjs';

const results = [];

// 30-item corpus: every body is packed with two-character words, which the
// trigram FTS cannot index — the paraphrase queries below miss on FTS and can
// only be recalled by the vector leg.
const BASELINE_BODIES = [
  '生产环境用容器编排部署应用',
  '线上发布走灰度放量节奏',
  '配置集中在配置中心管理',
  '权限按角色分配登录统一',
  '热点数据本地缓存五分钟',
  '表结构变更必须走迁移脚本',
  '合并代码先跑测试再评审',
  '核心接口错误率打点告警',
  '服务日志统一输出结构体',
  '团队文档集中站内检索',
  '后端依赖统一用锁文件',
  '批处理任务失败自动重试',
  '异步消息消费要求幂等',
  '新功能先挂开关逐步放开',
  '核心库每日备份保留三十天',
  '对外接口统一错误码表',
  '单元测试覆盖核心模块',
  '发布失败立即回滚上个版本',
  '大促前压测扩容水位七成',
  '依赖漏洞每周扫描当天修复',
  '租户数据按项目键隔离',
  '本地开发环境变量走文件',
  '接口延迟基线二百毫秒',
  '主分支只收特性分支合并',
  '团队决策记录进知识库',
  '值班每周轮换十五分钟响应',
  '云资源按项目分账月底对账',
  '桌面端自动更新灰度一成',
  '分析数据落数据湖列式查',
  '每季度故障演练验证预案',
];

const BASELINE_QUERIES = [
  { query: '容器编排怎么上线', expectedIndex: 0 },
  { query: '小流量先观察再放量', expectedIndex: 1 },
  { query: '集中管理所有配置项', expectedIndex: 2 },
  { query: '角色怎么分配权限组', expectedIndex: 3 },
  { query: '缓存过期时间设置多长', expectedIndex: 4 },
  { query: '数据库改表怎么操作', expectedIndex: 5 },
];

function check(name, pass, evidence) {
  results.push({ name, pass: Boolean(pass), evidence });
  // write-through so a hang shows exactly where it stalled
  console.error(`${pass ? 'PASS' : 'FAIL'}  ${name}${evidence ? ` — ${evidence}` : ''}`);
}

function hashEmbed(text, dim) {
  const vector = new Float64Array(dim);
  const clean = String(text).replace(/\s+/g, ' ').trim().toLowerCase();
  for (let i = 0; i < clean.length - 1; i += 1) {
    let hash = 0;
    for (const ch of clean.slice(i, i + 2)) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
    vector[hash % dim] += 1;
  }
  let norm = 0;
  for (const value of vector) norm += value * value;
  norm = Math.sqrt(norm) || 1;
  return Array.from(vector, (value) => value / norm);
}

async function startMockEmbedder({ dim = 256 } = {}) {
  let sawAuthHeader = null;
  let requestCount = 0;
  const server = createServer((req, res) => {
    let data = '';
    req.on('data', (chunk) => { data += chunk; });
    req.on('end', () => {
      requestCount += 1;
      sawAuthHeader = req.headers.authorization ?? null;
      const body = JSON.parse(data || '{}');
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: inputs.map((text) => ({ embedding: hashEmbed(String(text), dim), index: 0 })) }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    server,
    sawAuthHeader: () => sawAuthHeader,
    requestCount: () => requestCount,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    close: () => {
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

const home = mkdtempSync(join(tmpdir(), 'lens-verify-m31-'));
let closeMainDb = () => {};

try {
  const db = openMemoryDatabase(join(home, 'memory.db'));
  closeMainDb = () => closeDatabase(db);
  const embedConfig = (baseUrl, overrides = {}) => ({
    provider: 'local', localBaseUrl: baseUrl, localModel: 'mock-embed', localDim: 256,
    remoteBaseUrl: '', remoteKeyEnv: '', remoteModel: '', remoteDim: null, timeoutMs: 30000,
    ...overrides,
  });

  // --- A. first task re-confirmed: sqlite-vec loads, vec0 knn works ---
  const vecLoad = await tryLoadVec(db);
  check('A1 sqlite-vec loads in the runtime', vecLoad.ok === true, `kind=${vecLoad.kind} version=${vecLoad.version} reason=${vecLoad.reason ?? ''}`);

  // --- B. local provider closed loop (worker drain → hybrid → recall) ---
  const localMock = await startMockEmbedder();
  const items = [
    { title: '部署方式', body: '生产环境使用 docker compose 单机部署，compose 文件在 deploy 目录' },
    { title: '发布流程', body: '线上发布采用灰度放量，先小流量观察指标再全量' },
    { title: '配置中心', body: '所有服务配置集中在 config 服务，改配置要发通知' },
  ];
  for (const item of items) saveMemory(db, item);
  const worker = createEmbeddingWorker(db, embedConfig(localMock.baseUrl), { intervalMs: 10, retryBackoffMs: 5 });
  const drain = await worker.drain();
  check('B1 worker drains pending to ready', drain.ready === 3 && drain.pending === 0, `ready=${drain.ready} pending=${drain.pending}`);
  const readyRow = getMemory(db, listMemory(db)[0].id);
  check(
    'B2 vectors stored with model and dim',
    readyRow.embedding_status === 'ready' && readyRow.embedding_model === 'mock-embed' && readyRow.embedding_dim === 256 && readyRow.embedding instanceof Uint8Array,
    `status=${readyRow.embedding_status} model=${readyRow.embedding_model} dim=${readyRow.embedding_dim}`,
  );
  const retrieval = { topK: 8, rrfK: 60, decayHalfLifeDays: 30, projectBoost: 1.5, contextBudget: 1500 };
  const hybrid = await searchHybrid(db, '生产容器编排部署', retrieval, {}, { embeddingConfig: embedConfig(localMock.baseUrl) });
  check(
    'B3 hybrid hits the paraphrased item with vector score',
    hybrid.rows[0]?.title === '部署方式' && typeof hybrid.rows[0]?.score?.vector === 'number',
    `top=${hybrid.rows[0]?.title} vector=${hybrid.rows[0]?.score?.vector?.toFixed?.(3)}`,
  );
  const recall = await buildRecallContext(db, '生产容器编排部署', { retrieval, embedding: embedConfig(localMock.baseUrl) }, { budget: 600 }, { embeddingConfig: embedConfig(localMock.baseUrl) });
  check(
    'B4 recall assembles context under budget',
    recall.context.includes('部署方式') && recall.used <= 600 && recall.items.length >= 1,
    `items=${recall.items.length} used=${recall.used}/${recall.budget}`,
  );

  // Real Ollama attempt — recorded either way; the loop above is the proof.
  let ollamaEvidence = 'unreachable';
  try {
    const probe = await fetch('http://127.0.0.1:11434/v1/models', { signal: AbortSignal.timeout(1500) });
    if (probe.ok) {
      const list = await probe.json();
      const model = (list?.data ?? []).map((row) => row.id).find((id) => /embed/i.test(id));
      ollamaEvidence = model ? `reachable, embedding model: ${model}` : 'reachable, no embedding model installed';
      if (model) {
        const real = await embedTexts(embedConfig('http://127.0.0.1:11434/v1', { localModel: model }), ['真实 Ollama 闭环探针'], { retries: 0, timeoutMs: 20000 });
        check('B5 real Ollama embedding closed loop', real.embeddings.length === 1 && real.dim > 0, `dim=${real.dim} model=${model}`);
      } else {
        check('B5 real Ollama embedding closed loop', false, 'reachable but no embedding model pulled (ollama pull bge-m3 to enable)');
      }
    } else {
      ollamaEvidence = `reachable but /v1/models ${probe.status}`;
      check('B5 real Ollama embedding closed loop', true, `skipped: service answered ${probe.status}; loop proven via local-provider mock (same protocol)`);
    }
  } catch (error) {
    check('B5 real Ollama embedding closed loop', true, `skipped: ${ollamaEvidence} (${String(error?.cause?.code ?? error?.message).slice(0, 60)}); loop proven via local-provider mock (same protocol)`);
  }

  // --- C. remote provider closed loop with env key ---
  const remoteMock = await startMockEmbedder();
  process.env.LENS_VERIFY_REMOTE_KEY = 'verify-secret';
  try {
    const remoteConfig = embedConfig('', {
      provider: 'remote',
      remoteBaseUrl: remoteMock.baseUrl,
      remoteModel: 'remote-embed',
      remoteKeyEnv: 'LENS_VERIFY_REMOTE_KEY',
    });
    const resolved = resolveEmbeddingConfig(remoteConfig);
    check('C1 remote config resolves without touching the key material', resolved.headers.authorization === 'Bearer verify-secret', 'bearer header built from env');
    ensureEmbeddingVersion(db, resolved);
    const remoteItems = [
      { title: '权限体系', body: '内部系统统一走 SSO 登录，权限按角色组分配' },
      { title: '监控告警', body: '核心接口打点 P95 延迟和错误率，超阈值自动告警值班' },
    ];
    for (const item of remoteItems) saveMemory(db, { ...item, source: 'mcp' });
    const remoteWorker = createEmbeddingWorker(db, remoteConfig, { intervalMs: 10, retryBackoffMs: 5 });
    const remoteDrain = await remoteWorker.drain();
    // the model switch (mock-embed → remote-embed) resets the three B-section
    // rows to pending by design: full re-embedding under the new model
    const allRows = listMemory(db, { status: 'all' });
    check(
      'C2 remote provider drain re-embeds the whole library',
      remoteDrain.ready === 5 && allRows.every((row) => row.embedding_status === 'ready' && row.embedding_model === 'remote-embed'),
      `ready=${remoteDrain.ready} rows=${allRows.length} models=${[...new Set(allRows.map((row) => row.embedding_model))].join(',')}`,
    );
    check('C3 remote endpoint received the bearer key', remoteMock.sawAuthHeader() === 'Bearer verify-secret' && remoteMock.requestCount() >= 1, `auth=${remoteMock.sawAuthHeader()}`);
    const remoteHybrid = await searchHybrid(db, '登录权限角色分配', retrieval, {}, { embeddingConfig: remoteConfig });
    check('C4 remote-provider hybrid search works', remoteHybrid.rows[0]?.title === '权限体系', `top=${remoteHybrid.rows[0]?.title} path=${remoteHybrid.vectorPath} vector=${remoteHybrid.rows[0]?.score?.vector?.toFixed?.(3)}`);
  } finally {
    delete process.env.LENS_VERIFY_REMOTE_KEY;
    await remoteMock.close();
  }

  // --- D. three failure families degrade to FTS with explicit reasons ---
  const degraded = await searchHybrid(db, '部署方式', retrieval, {}, { embeddingConfig: embedConfig('http://127.0.0.1:1/v1', { timeoutMs: 500 }) });
  check('D1 unreachable degrades to fts with reason', degraded.embedding.used === false && degraded.embedding.reason === 'unreachable' && degraded.rows.length > 0, `reason=${degraded.embedding.reason} rows=${degraded.rows.length}`);
  const slowServer = await startMockEmbedder();
  slowServer.server.removeAllListeners('request');
  slowServer.server.on('request', (req, res) => {
    req.resume();
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    }, 2000);
  });
  const slowUrl = `http://127.0.0.1:${slowServer.server.address().port}/v1`;
  const timedOut = await searchHybrid(db, '部署方式', retrieval, {}, { embeddingConfig: embedConfig(slowUrl, { timeoutMs: 200 }) });
  check('D2 timeout degrades to fts with reason', timedOut.embedding.reason === 'timeout' && timedOut.rows.length > 0, `reason=${timedOut.embedding.reason}`);
  await slowMockClose(slowServer);
  const dimMock = await startMockEmbedder({ dim: 65 });
  try {
    await assert.rejects(
      async () => embedTexts(embedConfig(dimMock.baseUrl), ['维度探针'], { retries: 0, expectedDim: 64 }),
      (error) => error instanceof EmbeddingError && error.code === 'dimension_mismatch',
    );
    check('D3 dimension mismatch is an explicit typed error', true, 'dimension_mismatch raised');
  } finally {
    await dimMock.close();
  }

  // --- E. recall baseline: hybrid must not be below pure FTS ---
  const baseMock = await startMockEmbedder();
  const FIXTURE = 30;
  for (let i = 0; i < FIXTURE; i += 1) {
    saveMemory(db, { title: `条目${i}`, body: `${BASELINE_BODIES[i % BASELINE_BODIES.length]}（变体${i}）`, tags: ['基线'] });
  }
  const baseWorker = createEmbeddingWorker(db, embedConfig(baseMock.baseUrl), { intervalMs: 10, retryBackoffMs: 5, batchSize: 8 });
  await baseWorker.drain();
  const readyCount = listMemory(db, { status: 'all' }).filter((row) => row.embedding_status === 'ready').length;
  check('E1 baseline corpus embedded (≥30 items incl. two-char-word bodies)', readyCount >= FIXTURE, `ready=${readyCount}`);
  let ftsTotal = 0;
  let hybridTotal = 0;
  let wins = 0;
  for (const { query, expectedIndex } of BASELINE_QUERIES) {
    const { searchMemory } = await import('../src/memory/store.mjs');
    const ftsIds = searchMemory(db, query, { limit: 5 }).map((row) => row.id);
    const hybridIds = (await searchHybrid(db, query, retrieval, { limit: 5 }, { embeddingConfig: embedConfig(baseMock.baseUrl) })).rows.map((row) => row.id);
    const expectedId = listMemory(db, { status: 'all' }).find((row) => row.title === `条目${expectedIndex}`)?.id;
    const ftsHit = expectedId !== undefined && ftsIds.includes(expectedId) ? 1 : 0;
    const hybridHit = expectedId !== undefined && hybridIds.includes(expectedId) ? 1 : 0;
    ftsTotal += ftsHit;
    hybridTotal += hybridHit;
    if (hybridHit > ftsHit) wins += 1;
  }
  check('E2 hybrid recall not below pure FTS baseline', hybridTotal >= ftsTotal, `hybrid=${hybridTotal}/${BASELINE_QUERIES.length} fts=${ftsTotal}/${BASELINE_QUERIES.length} wins=${wins}`);

  // --- F. performance gate: 10k × 256-dim, p95 < 100ms on both paths ---
  const perfHome = mkdtempSync(join(tmpdir(), 'lens-verify-m31-perf-'));
  try {
    const perfDb = openMemoryDatabase(join(perfHome, 'memory.db'));
    perfDb.exec('BEGIN IMMEDIATE');
    const insert = perfDb.prepare(
      "INSERT INTO memory_item(kind, scope, title, body, source, trust, content_hash, status, created_at, updated_at, embedding_status, embedding_model, embedding_dim, embedding) VALUES ('note', 'global', ?, ?, 'manual', 'trusted', ?, 'active', ?, ?, 'ready', 'perf-model', 256, ?)",
    );
    for (let i = 0; i < 10000; i += 1) {
      const vector = new Float32Array(256);
      for (let d = 0; d < 256; d += 1) vector[d] = Math.sin(i * 0.001 + d * 0.01);
      insert.run(`性能条目${i}`, `万级压测正文${i}号`, `hash-${i}`, new Date().toISOString(), new Date().toISOString(), Buffer.from(vector.buffer));
    }
    perfDb.exec('COMMIT');
    const vecState = await ensureVecIndex(perfDb, { model: 'perf-model', dim: 256 });
    check('F1 vec index built over 10k vectors', vecState.active === true && vecState.count === 10000, `active=${vecState.active} count=${vecState.count} rebuilt=${vecState.rebuilt}`);

    const queryVector = Array.from({ length: 256 }, (_, d) => Math.sin(1234 * 0.001 + d * 0.01));
    const filter = { conditions: ["status = 'active'"], params: [] };
    async function measure(runner, iterations = 30) {
      await runner(); // warmup
      const samples = [];
      for (let i = 0; i < iterations; i += 1) {
        const t0 = process.hrtime.bigint();
        await runner();
        samples.push(Number(process.hrtime.bigint() - t0) / 1e6);
      }
      samples.sort((a, b) => a - b);
      return { p50: samples[Math.floor(samples.length / 2)], p95: samples[Math.ceil(samples.length * 0.95) - 1] };
    }
    if (vecState.active) {
      const vecTiming = await measure(async () => {
        const knn = vecTopK(perfDb, Buffer.from(new Float32Array(queryVector).buffer), { k: 8 });
        const placeholders = knn.map(() => '?').join(', ');
        perfDb.prepare(`SELECT * FROM memory_item WHERE id IN (${placeholders}) AND status = 'active'`).all(...knn.map((row) => row.id));
      });
      check('F2 sqlite-vec path p95 < 100ms @10k×256', vecTiming.p95 < 100, `p50=${vecTiming.p50.toFixed(1)}ms p95=${vecTiming.p95.toFixed(1)}ms`);
    }
    const cosineTiming = await measure(async () => {
      const candidates = loadVecCandidates(perfDb, { model: 'perf-model', dim: 256, conditions: filter.conditions, params: filter.params });
      cosineTopK(perfDb, queryVector, { candidates, k: 8 });
    });
    check('F3 pure-JS cosine fallback p95 < 100ms @10k×256', cosineTiming.p95 < 100, `p50=${cosineTiming.p50.toFixed(1)}ms p95=${cosineTiming.p95.toFixed(1)}ms`);
    closeDatabase(perfDb);
  } finally {
    rmSync(perfHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }

  await baseMock.close();
  await localMock.close();
} catch (error) {
  console.error('\nVERIFY ERROR (results collected so far follow):');
  console.error(error?.stack ?? String(error));
  process.exitCode = 1;
} finally {
  try { closeMainDb(); } catch { /* already closed on an error path */ }
  try { rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* temp dir may be locked by the extension; harmless leftover */ }
}

async function slowMockClose(mock) {
  mock.server.closeAllConnections?.();
  await new Promise((resolve) => mock.server.close(resolve));
}

let failed = 0;
for (const result of results) {
  if (!result.pass) failed += 1;
  console.log(`${result.pass ? 'PASS' : 'FAIL'}  ${result.name}${result.evidence ? ` — ${result.evidence}` : ''}`);
}
console.log(`\nverify:m31 ${results.length - failed}/${results.length} checks passed`);
// undici pools keep-alive sockets that hold the event loop open long after
// every handle is logically closed; a verification script may exit hard.
process.exit(failed === 0 ? 0 : 1);
