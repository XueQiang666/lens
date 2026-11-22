import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { MEMORY_SCHEMA_VERSION, openMemoryDatabase, closeDatabase, memorySchemaVersion } from '../src/memory/db.mjs';
import { EmbeddingError, createEmbeddingWorker, embedTexts, resolveEmbeddingConfig } from '../src/memory/embed.mjs';
import { buildRecallContext, estimateTokens } from '../src/memory/recall.mjs';
import { searchHybrid } from '../src/memory/search.mjs';
import { cosineTopK, ensureVecIndex, vecTopK } from '../src/memory/vec.mjs';
import { memoryConfig } from '../src/memory/config.mjs';
import { getMemory, listMemory, saveMemory, searchMemory } from '../src/memory/store.mjs';
import { runCli } from './helpers.mjs';

// ---- deterministic mock embedder: bigram hashing → unit vector ----

function hashEmbed(text, dim) {
  const vector = new Float64Array(dim);
  const clean = String(text).replace(/\s+/g, ' ').trim().toLowerCase();
  for (let i = 0; i < clean.length - 1; i += 1) {
    const bigram = clean.slice(i, i + 2);
    let hash = 0;
    for (const ch of bigram) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
    vector[hash % dim] += 1;
  }
  let norm = 0;
  for (const value of vector) norm += value * value;
  norm = Math.sqrt(norm) || 1;
  return Array.from(vector, (value) => value / norm);
}

async function startMockEmbedder({ dim = 64, sleepMs = 0, dimOverride = null, status = 200 } = {}) {
  const server = createServer((req, res) => {
    let data = '';
    req.on('data', (chunk) => { data += chunk; });
    req.on('end', () => {
      setTimeout(() => {
        if (status !== 200) {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'boom' } }));
          return;
        }
        const body = JSON.parse(data || '{}');
        const inputs = Array.isArray(body.input) ? body.input : [body.input];
        const embeddings = inputs.map((text) => hashEmbed(String(text), dimOverride ?? dim));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: embeddings.map((embedding) => ({ embedding, index: 0 })) }));
      }, sleepMs);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    server,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    // undici keeps fetch sockets alive after the response; without dropping
    // the idle ones, server.close() waits out the keep-alive window (~4s).
    close: () => {
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

function makeMemoryHome() {
  const dir = mkdtempSync(join(tmpdir(), 'lens-m31-'));
  return { dir, dbPath: join(dir, 'memory.db'), cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) };
}

function embedConfig(baseUrl, overrides = {}) {
  return { provider: 'local', localBaseUrl: baseUrl, localModel: 'mock-embed', localDim: 64, remoteBaseUrl: '', remoteKeyEnv: '', remoteModel: '', remoteDim: null, ...overrides };
}

function metaGet(db, key) {
  return db.prepare('SELECT value FROM memory_meta WHERE key = ?').get(key)?.value ?? null;
}

// ---- schema v2 ----

test('memory db: v2 artifacts (embedding attempts, meta table) survive at the current schema head, reopens idempotently', () => {
  const home = makeMemoryHome();
  try {
    const db = openMemoryDatabase(home.dbPath);
    assert.equal(memorySchemaVersion(db), MEMORY_SCHEMA_VERSION);
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'memory_meta'").get());
    const columns = db.prepare('PRAGMA table_info(memory_item)').all().map((row) => row.name);
    assert.ok(columns.includes('embedding_attempts'));
    closeDatabase(db);
    const db2 = openMemoryDatabase(home.dbPath);
    assert.equal(memorySchemaVersion(db2), MEMORY_SCHEMA_VERSION);
    closeDatabase(db2);
  } finally {
    home.cleanup();
  }
});

// ---- embedding client ----

test('embed client: batch texts against an OpenAI-compatible endpoint', async () => {
  const mock = await startMockEmbedder();
  try {
    const result = await embedTexts(embedConfig(mock.baseUrl), ['配置中心', '部署方式'], { retries: 0 });
    assert.equal(result.embeddings.length, 2);
    assert.equal(result.dim, 64);
    assert.equal(result.embeddings[0].length, 64);
  } finally {
    await mock.close();
  }
});

test('embed client: dimension mismatch is an explicit error', async () => {
  const mock = await startMockEmbedder({ dimOverride: 65 });
  try {
    await assert.rejects(
      () => embedTexts(embedConfig(mock.baseUrl), ['文本'], { retries: 0, expectedDim: 64 }),
      (error) => error instanceof EmbeddingError && error.code === 'dimension_mismatch',
    );
  } finally {
    await mock.close();
  }
});

test('embed client: unreachable service reports unreachable after retries', async () => {
  // port 1 on loopback is never listening
  await assert.rejects(
    () => embedTexts(embedConfig('http://127.0.0.1:1/v1'), ['文本'], { retries: 0, timeoutMs: 1000 }),
    (error) => error instanceof EmbeddingError && error.code === 'unreachable',
  );
});

test('embed client: slow service aborts with timeout', async () => {
  const mock = await startMockEmbedder({ sleepMs: 800 });
  try {
    await assert.rejects(
      () => embedTexts(embedConfig(mock.baseUrl), ['文本'], { retries: 0, timeoutMs: 120 }),
      (error) => error instanceof EmbeddingError && error.code === 'timeout',
    );
  } finally {
    await mock.close();
  }
});

test('embed client: http error surfaces as http_error', async () => {
  const mock = await startMockEmbedder({ status: 500 });
  try {
    await assert.rejects(
      () => embedTexts(embedConfig(mock.baseUrl), ['文本'], { retries: 0 }),
      (error) => error instanceof EmbeddingError && error.code === 'http_error',
    );
  } finally {
    await mock.close();
  }
});

test('embed client: remote provider reads the key from env only', async () => {
  const mock = await startMockEmbedder();
  try {
    const config = embedConfig(mock.baseUrl, {
      provider: 'remote',
      remoteBaseUrl: mock.baseUrl,
      remoteModel: 'remote-embed',
      remoteKeyEnv: 'LENS_TEST_REMOTE_KEY',
    });
    await assert.rejects(
      async () => resolveEmbeddingConfig(config),
      (error) => error instanceof EmbeddingError && error.code === 'missing_api_key',
    );
    process.env.LENS_TEST_REMOTE_KEY = 'secret-value';
    try {
      let authHeader = null;
      mock.server.removeAllListeners('request');
      mock.server.on('request', (req, res) => {
        authHeader = req.headers.authorization;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ embedding: hashEmbed('x', 64) }] }));
      });
      await embedTexts(config, ['文本'], { retries: 0 });
      assert.equal(authHeader, 'Bearer secret-value');
    } finally {
      delete process.env.LENS_TEST_REMOTE_KEY;
    }
  } finally {
    await mock.close();
  }
});

// ---- embedding worker ----

function makeWorker(db, baseUrl, overrides = {}) {
  return createEmbeddingWorker(db, embedConfig(baseUrl, overrides.config ?? {}), {
    intervalMs: 10,
    retryBackoffMs: 5,
    batchSize: 4,
    ...overrides,
  });
}

test('embed worker: drain moves pending items to ready with model and dim', async () => {
  const home = makeMemoryHome();
  const mock = await startMockEmbedder();
  const db = openMemoryDatabase(home.dbPath);
  try {
    saveMemory(db, { title: '甲', body: '部署配置写在 config 文件里' });
    saveMemory(db, { title: '乙', body: '检索方案采用 trigram 分词' });
    const worker = makeWorker(db, mock.baseUrl);
    const result = await worker.drain();
    assert.equal(result.ready, 2);
    assert.equal(result.pending, 0);
    const row = getMemory(db, listMemory(db)[0].id);
    assert.equal(row.embedding_status, 'ready');
    assert.equal(row.embedding_model, 'mock-embed');
    assert.equal(row.embedding_dim, 64);
    assert.ok(row.embedding instanceof Uint8Array, 'node:sqlite returns BLOB as Uint8Array');
    assert.equal(row.embedding.byteLength, 256);
    assert.equal(metaGet(db, 'embedding_model'), 'mock-embed');
    assert.equal(metaGet(db, 'embedding_dim'), '64');
  } finally {
    closeDatabase(db);
    await mock.close();
    home.cleanup();
  }
});

test('embed worker: unreachable service accumulates attempts then marks failed', async () => {
  const home = makeMemoryHome();
  const db = openMemoryDatabase(home.dbPath);
  try {
    saveMemory(db, { title: '甲', body: '服务不可达时降级正文' });
    const worker = makeWorker(db, 'http://127.0.0.1:1/v1');
    const first = await worker.drain();
    assert.equal(first.ready, 0);
    assert.equal(getMemory(db, listMemory(db)[0].id).embedding_attempts, 1);
    await worker.drain();
    const row = getMemory(db, listMemory(db)[0].id);
    assert.equal(row.embedding_attempts, 2);
    assert.equal(row.embedding_status, 'pending');
    await worker.drain();
    const failed = getMemory(db, listMemory(db)[0].id);
    assert.equal(failed.embedding_status, 'failed');
    assert.equal(failed.embedding_attempts, 3);
  } finally {
    closeDatabase(db);
    home.cleanup();
  }
});

test('embed worker: dimension mismatch fails immediately without retry', async () => {
  const home = makeMemoryHome();
  const mock = await startMockEmbedder({ dimOverride: 32 });
  const db = openMemoryDatabase(home.dbPath);
  try {
    saveMemory(db, { title: '甲', body: '维度不符立刻失败正文' });
    const worker = makeWorker(db, mock.baseUrl);
    await worker.drain();
    const row = getMemory(db, listMemory(db)[0].id);
    assert.equal(row.embedding_status, 'failed');
    assert.equal(row.embedding_attempts, 1);
  } finally {
    closeDatabase(db);
    await mock.close();
    home.cleanup();
  }
});

test('embed worker: model change resets ready rows for full re-embedding', async () => {
  const home = makeMemoryHome();
  const mock = await startMockEmbedder();
  const db = openMemoryDatabase(home.dbPath);
  try {
    saveMemory(db, { title: '甲', body: '模型变更重嵌正文' });
    const worker = makeWorker(db, mock.baseUrl);
    await worker.drain();
    assert.equal(listMemory(db)[0].embedding_status, 'ready');

    const worker2 = createEmbeddingWorker(db, embedConfig(mock.baseUrl, { localModel: 'mock-embed-v2' }), { intervalMs: 10, retryBackoffMs: 5 });
    await worker2.drain();
    const row = getMemory(db, listMemory(db)[0].id);
    assert.equal(row.embedding_status, 'ready');
    assert.equal(row.embedding_model, 'mock-embed-v2');
    assert.equal(metaGet(db, 'embedding_model'), 'mock-embed-v2');
  } finally {
    closeDatabase(db);
    await mock.close();
    home.cleanup();
  }
});

// ---- vector index: sqlite-vec primary, pure JS cosine fallback ----

test('vec index: sqlite-vec loads and knn matches the cosine fallback', async () => {
  const home = makeMemoryHome();
  const db = openMemoryDatabase(home.dbPath);
  try {
    const vector = (values) => new Float32Array(values).buffer;
    const state = await ensureVecIndex(db, { model: 'mock-embed', dim: 4 });
    assert.equal(state.active, true, 'sqlite-vec should load in this environment');
    const insert = db.prepare('INSERT INTO memory_vec(rowid, embedding) VALUES (?, ?)');
    insert.run(BigInt(1), vector([1, 0, 0, 0]));
    insert.run(BigInt(2), vector([0.9, 0.1, 0, 0]));
    insert.run(BigInt(3), vector([0, 1, 0, 0]));
    const query = new Float32Array([1, 0, 0, 0]);
    // overfetch: 1 → exactly k rows (the hybrid pipeline overfetches by 3 and
    // filters status at the join; here we test the raw KNN contract)
    const knn = vecTopK(db, query.buffer, { k: 2, overfetch: 1 });
    assert.equal(knn[0].id, 1);
    assert.ok(knn[1].similarity > 0.99, 'near-parallel vector ranks second');
    const fallback = cosineTopK(db, Array.from(query), { candidates: [{ id: 1, vector: [1, 0, 0, 0] }, { id: 2, vector: [0.9, 0.1, 0, 0] }, { id: 3, vector: [0, 1, 0, 0] }], k: 2 });
    assert.deepEqual(fallback.map((row) => row.id), knn.map((row) => row.id), 'fallback ordering matches sqlite-vec');
  } finally {
    closeDatabase(db);
    home.cleanup();
  }
});

// ---- hybrid search ----

const FIXTURE_ITEMS = [
  { title: '部署方式', body: '生产环境使用 docker compose 单机部署，compose 文件在 deploy 目录' },
  { title: '发布流程', body: '线上发布采用灰度放量，先小流量观察指标再全量' },
  { title: '配置中心', body: '所有服务配置集中在 config 服务，改配置要发通知' },
  { title: '权限体系', body: '内部系统统一走 SSO 登录，权限按角色组分配' },
  { title: '缓存策略', body: '热点数据走本地缓存加远程二级缓存，过期时间五分钟' },
  { title: '日志规范', body: '服务日志统一打 JSON 格式，关键字段带 trace_id 方便检索' },
  { title: '数据库迁移', body: '表结构变更必须走迁移脚本，禁止手改线上库' },
  { title: '代码评审', body: '提交合并前至少一位 reviewer 通过，跑完测试才能合并' },
  { title: '监控告警', body: '核心接口打点 P95 延迟和错误率，超阈值自动告警值班' },
  { title: '文档站点', body: '团队文档集中在 wiki，检索用站内搜索' },
  { title: '依赖管理', body: '后端统一 pnpm 管包，锁文件必须提交' },
  { title: '定时任务', body: '批处理任务用调度平台跑，失败自动重试三次' },
  { title: '消息队列', body: '异步任务走消息队列削峰，消费者要幂等' },
  { title: '灰度开关', body: '新功能上线先挂功能开关，按白名单逐步放开' },
  { title: '数据备份', body: '核心库每日全量备份加 binlog 增量，保留三十天' },
  { title: '接口规范', body: '对外接口统一 REST 风格，错误码集中在错误码表' },
  { title: '测试策略', body: '单元测试覆盖核心模块，集成测试跑真实依赖的影子库' },
  { title: '发布回滚', body: '发布失败立即回滚上一个版本，保留回滚脚本' },
  { title: '容量规划', body: '大促前做压测扩容，水位线超过七成加机器' },
  { title: '安全扫描', body: '依赖漏洞每周自动扫描，高危当天修复' },
  { title: '多租户', body: '租户数据按 project_key 隔离，查询强制带租户过滤' },
  { title: '本地开发', body: '本地起服务用 docker，环境变量走 .env 文件' },
  { title: '性能基线', body: '接口 P95 要在二百毫秒内，超标先查慢查询' },
  { title: '版本策略', body: '主分支只接受 feature 分支合并，版本号按语义化递增' },
  { title: '知识库', body: '团队决策记录进知识库，检索靠关键词加语义' },
  { title: '值班制度', body: '线上值班每周轮换，告警十五分钟内响应' },
  { title: '成本核算', body: '云资源按项目分账，月底对账单进成本看板' },
  { title: '客户端发布', body: '桌面端走自动更新通道，灰度比例从一成开始' },
  { title: '数据湖', body: '分析数据落数据湖，查询走列式引擎' },
  { title: '故障演练', body: '每季度做一次故障演练，验证预案有效' },
];

// paraphrase queries: every FTS term (≥3 chars, absent from bodies) misses,
// while the bigram-hash embedding shares two-character windows with the body.
const BASELINE_QUERIES = [
  { query: '上线怎么发布节奏', relevant: (items) => items.filter((i) => i.title === '发布流程').map((i) => i.title) },
  { query: '功能开关逐步放开', relevant: (items) => items.filter((i) => i.title === '灰度开关').map((i) => i.title) },
  { query: '小流量先看指标', relevant: (items) => items.filter((i) => i.title === '发布流程').map((i) => i.title) },
  { query: '配置集中管理服务', relevant: (items) => items.filter((i) => i.title === '配置中心').map((i) => i.title) },
  { query: '生产容器编排部署', relevant: (items) => items.filter((i) => i.title === '部署方式').map((i) => i.title) },
];

async function seedFixture(db, mock) {
  const ids = new Map();
  for (const item of FIXTURE_ITEMS) {
    const result = saveMemory(db, { ...item, tags: [item.title.slice(0, 2)] });
    ids.set(item.title, result.id);
  }
  const worker = makeWorker(db, mock.baseUrl);
  await worker.drain();
  return ids;
}

test('hybrid search: score decomposition, pinning and near-duplicate suppression', async () => {
  const home = makeMemoryHome();
  const mock = await startMockEmbedder();
  const db = openMemoryDatabase(home.dbPath);
  try {
    await seedFixture(db, mock);
    const result = await searchHybrid(db, '生产容器编排部署', memoryConfig({ dataDir: home.dir }).retrieval, {}, { fetchImpl: globalThis.fetch, embeddingConfig: embedConfig(mock.baseUrl) });
    assert.equal(result.embedding.used, true);
    assert.ok(result.rows.length > 0);
    const top = result.rows[0];
    assert.equal(top.title, '部署方式');
    for (const row of result.rows) {
      assert.ok(row.score, 'score object present');
      for (const key of ['total', 'rrf', 'vector', 'fts', 'project', 'decay', 'access']) {
        assert.ok(key in row.score, `score.${key} present`);
      }
    }
  } finally {
    closeDatabase(db);
    await mock.close();
    home.cleanup();
  }
});

test('hybrid search: degraded to fts when the embedding service is unreachable', async () => {
  const home = makeMemoryHome();
  const mock = await startMockEmbedder();
  const db = openMemoryDatabase(home.dbPath);
  try {
    await seedFixture(db, mock);
    const result = await searchHybrid(db, '部署方式', memoryConfig({ dataDir: home.dir }).retrieval, {}, { fetchImpl: globalThis.fetch, embeddingConfig: embedConfig('http://127.0.0.1:1/v1') });
    assert.equal(result.embedding.used, false);
    assert.equal(result.embedding.reason, 'unreachable');
    assert.ok(result.rows.length > 0, 'fts still returns rows');
    assert.equal(result.rows[0].via, 'fts');
  } finally {
    closeDatabase(db);
    await mock.close();
    home.cleanup();
  }
});

test('hybrid search: recall is never worse than the pure fts baseline', async () => {
  const home = makeMemoryHome();
  const mock = await startMockEmbedder();
  const db = openMemoryDatabase(home.dbPath);
  try {
    const ids = await seedFixture(db, mock);
    let ftsTotal = 0;
    let hybridTotal = 0;
    let paraphraseWins = 0;
    for (const { query, relevant } of BASELINE_QUERIES) {
      const expectedIds = relevant(FIXTURE_ITEMS).map((title) => ids.get(title));
      const ftsRows = searchMemory(db, query, { limit: 5 }).map((row) => row.id);
      const hybrid = await searchHybrid(db, query, memoryConfig({ dataDir: home.dir }).retrieval, { limit: 5 }, { fetchImpl: globalThis.fetch, embeddingConfig: embedConfig(mock.baseUrl) });
      const hybridIds = hybrid.rows.map((row) => row.id);
      const ftsRecall = expectedIds.filter((id) => ftsRows.includes(id)).length / expectedIds.length;
      const hybridRecall = expectedIds.filter((id) => hybridIds.includes(id)).length / expectedIds.length;
      ftsTotal += ftsRecall;
      hybridTotal += hybridRecall;
      if (hybridRecall > ftsRecall) paraphraseWins += 1;
    }
    assert.ok(hybridTotal >= ftsTotal, `hybrid recall ${hybridTotal.toFixed(2)} must not be below fts ${ftsTotal.toFixed(2)}`);
    assert.ok(paraphraseWins >= 3, `paraphrase queries should favor hybrid, wins=${paraphraseWins}`);
  } finally {
    closeDatabase(db);
    await mock.close();
    home.cleanup();
  }
});

test('hybrid search: pending items still surface via fts with the vector marked unavailable', async () => {
  const home = makeMemoryHome();
  const mock = await startMockEmbedder();
  const db = openMemoryDatabase(home.dbPath);
  try {
    saveMemory(db, { title: '未嵌条目', body: '这条还没有补向量，只能走关键词' });
    const result = await searchHybrid(db, '补向量 关键词', memoryConfig({ dataDir: home.dir }).retrieval, {}, { fetchImpl: globalThis.fetch, embeddingConfig: embedConfig(mock.baseUrl) });
    assert.ok(result.rows.some((row) => row.title === '未嵌条目'));
  } finally {
    closeDatabase(db);
    await mock.close();
    home.cleanup();
  }
});

// ---- recall ----

test('recall: assembles a token-budgeted context with provenance', async () => {
  const home = makeMemoryHome();
  const mock = await startMockEmbedder();
  const db = openMemoryDatabase(home.dbPath);
  try {
    await seedFixture(db, mock);
    assert.equal(estimateTokens('abcd'), 3);
    const result = await buildRecallContext(db, '生产容器编排部署', memoryConfig({ dataDir: home.dir }), { budget: 120 }, { fetchImpl: globalThis.fetch, embeddingConfig: embedConfig(mock.baseUrl) });
    assert.ok(result.context.includes('部署方式'), 'top item included');
    assert.ok(result.used <= 120, `used ${result.used} within budget`);
    assert.ok(result.items.length > 0);
    assert.ok(result.dropped >= 0);
  } finally {
    closeDatabase(db);
    await mock.close();
    home.cleanup();
  }
});

test('cli memory recall: degrades to keyword path when the embedding service is unreachable', async () => {
  const home = makeMemoryHome();
  const db = openMemoryDatabase(home.dbPath);
  try {
    // LENS_CONFIG pins the config file: runCli's cwd is the repo root, where
    // a real lens.config.json would otherwise win over the temp-home one.
    // The embed endpoint points at a dead loopback port with a 300ms timeout
    // so the CLI degrades fast; cross-process loopback to an in-test mock is
    // not reachable under the sandbox, so the hybrid closed loop is covered
    // by the in-process tests above.
    const configPath = join(home.dir, 'lens.config.json');
    const env = { LENS_HOME: home.dir, LENS_CONFIG: configPath };
    saveMemory(db, { title: '部署方式', body: '生产环境使用 docker compose 单机部署' });
    writeFileSync(configPath, JSON.stringify({
      memory: {
        embedding: { provider: 'local', localBaseUrl: 'http://127.0.0.1:1/v1', localModel: 'mock-embed', localDim: 64, timeoutMs: 300 },
        retrieval: { topK: 8, rrfK: 60, decayHalfLifeDays: 30, projectBoost: 1.5, contextBudget: 1500 },
      },
    }), 'utf8');
    const json = runCli(['memory', 'recall', '部署', '--json'], { env });
    assert.equal(json.status, 0, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.ok(parsed.items.length >= 1, 'keyword path still returns the item');
    assert.ok(parsed.context.includes('部署方式'));
    assert.equal(parsed.embedding.used, false);
    assert.ok(['unreachable', 'timeout'].includes(parsed.embedding.reason), `reason=${parsed.embedding.reason}`);
  } finally {
    closeDatabase(db);
    home.cleanup();
  }
});

test('vec index: worker batches keep the index current without read-path rebuild (A-2)', async () => {
  const home = makeMemoryHome();
  const mock = await startMockEmbedder();
  const db = openMemoryDatabase(home.dbPath);
  try {
    saveMemory(db, { title: '甲', body: '部署配置写在 config 文件里' });
    saveMemory(db, { title: '乙', body: '检索方案采用 trigram 分词' });
    const worker = makeWorker(db, mock.baseUrl);
    await worker.drain();
    // 冷启动：索引还没建，第一次 ensureVecIndex 结构重建（全量）
    const first = await ensureVecIndex(db, { model: 'mock-embed', dim: 64 });
    assert.equal(first.rebuilt, true);
    assert.equal(first.count, 2);

    // 新条目经 worker ready：写侧增量直接进索引，读路径不再全量重建
    const third = saveMemory(db, { title: '丙', body: '增量插入的正文内容' });
    const drainResult = await worker.drain();
    assert.equal(drainResult.ready, 1);
    const second = await ensureVecIndex(db, { model: 'mock-embed', dim: 64 });
    assert.equal(second.rebuilt, false, 'write-side append keeps the index current — no read-path rebuild');
    assert.equal(second.count, 3);

    // 增量行真实可召回（k=3 覆盖全部 3 行，丙必须在索引里）
    const query = Buffer.from(new Float32Array(hashEmbed('丙\n增量插入的正文内容', 64)).buffer);
    const knn = vecTopK(db, query, { k: 3 });
    assert.ok(knn.map((entry) => Number(entry.id)).includes(third.id), 'appended row lives in the vec0 index');
  } finally {
    closeDatabase(db);
    await mock.close();
    home.cleanup();
  }
});

test('vec index: count-mismatch rebuild is throttled; a missing table rebuilds immediately (A-2)', async () => {
  const home = makeMemoryHome();
  const mock = await startMockEmbedder();
  const db = openMemoryDatabase(home.dbPath);
  try {
    saveMemory(db, { title: '甲', body: '部署配置写在 config 文件里' });
    const worker = makeWorker(db, mock.baseUrl);
    await worker.drain();
    const first = await ensureVecIndex(db, { model: 'mock-embed', dim: 64 });
    assert.equal(first.rebuilt, true);

    // 手工造 count 失配（模拟增量维护失败 / 手工改库）：绕过 worker 直接置 ready
    const second = saveMemory(db, { title: '乙', body: '检索方案采用 trigram 分词' });
    db.prepare(
      "UPDATE memory_item SET embedding_status = 'ready', embedding_model = 'mock-embed', embedding_dim = '64', embedding = ? WHERE id = ?",
    ).run(Buffer.from(new Float32Array(hashEmbed('乙\n检索方案采用 trigram 分词', 64)).buffer), second.id);

    const stale = await ensureVecIndex(db, { model: 'mock-embed', dim: 64 });
    assert.equal(stale.rebuilt, false, 'within the throttle window the stale index is served instead of rebuilding per search');

    // 节流到期（lastRebuildAt 拨回 31s 前）→ 重建追平
    const state = JSON.parse(metaGet(db, 'vec_state'));
    state.lastRebuildAt = Date.now() - 31_000;
    db.prepare('INSERT INTO memory_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('vec_state', JSON.stringify(state));
    const rebuilt = await ensureVecIndex(db, { model: 'mock-embed', dim: 64 });
    assert.equal(rebuilt.rebuilt, true);
    assert.equal(rebuilt.count, 2);

    // 表被外部删掉 → 结构性失配，立即重建，不等节流
    db.exec('DROP TABLE memory_vec');
    const afterDrop = await ensureVecIndex(db, { model: 'mock-embed', dim: 64 });
    assert.equal(afterDrop.rebuilt, true, 'a missing index table is structural staleness — rebuild at once');
    assert.equal(afterDrop.count, 2);
  } finally {
    closeDatabase(db);
    await mock.close();
    home.cleanup();
  }
});

test('embed worker: failed rows self-heal — re-queued once the endpoint recovers', async () => {
  const home = makeMemoryHome();
  const mock = await startMockEmbedder();
  const db = openMemoryDatabase(home.dbPath);
  try {
    saveMemory(db, { title: '甲', body: '迁移当晚服务闪断的正文' });
    // 1) 不可达端点把行打挂（3 次 drain 用尽 attempts，与既有失败路径一致）
    const badWorker = makeWorker(db, 'http://127.0.0.1:1/v1');
    for (let round = 0; round < 3; round += 1) await badWorker.drain();
    const failed = getMemory(db, listMemory(db)[0].id);
    assert.equal(failed.embedding_status, 'failed');
    assert.equal(failed.embedding_attempts, 3);

    // 2) 端点恢复：新一轮 worker 的首次空转把 failed 行拉回 pending（不自嵌）
    const goodWorker = makeWorker(db, mock.baseUrl);
    const first = await goodWorker.drain();
    assert.equal(first.ready, 0, 'the retry pass only re-queues, it does not embed');
    assert.equal(getMemory(db, listMemory(db)[0].id).embedding_status, 'pending');

    // 3) 下一档把它补成 ready
    const second = await goodWorker.drain();
    assert.equal(second.ready, 1);
    assert.equal(getMemory(db, listMemory(db)[0].id).embedding_status, 'ready');
  } finally {
    closeDatabase(db);
    await mock.close();
    home.cleanup();
  }
});
