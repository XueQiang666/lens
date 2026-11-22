// M41 检索评估基线：bench 聚合数学 + runBench 管线路径 + CLI --bench 接线。
// 只读评估纪律：不改排序与配置。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { benchAggregate, runBench } from '../src/memory/eval-bench.mjs';
import { closeDatabase, openMemoryDatabase } from '../src/memory/db.mjs';
import { saveMemory } from '../src/memory/store.mjs';
import { CLI_PATH } from './helpers.mjs';
import { spawnSync } from 'node:child_process';

test('M41 bench aggregate: hit rate and MRR math (hybrid vs keyword divergence)', () => {
  const aggregate = benchAggregate([
    { hybrid: { rank: 1 }, keyword: { rank: 1 } },
    { hybrid: { rank: null }, keyword: { rank: 2 } },
    { hybrid: { rank: 3 }, keyword: { rank: null } },
  ]);
  assert.equal(aggregate.total, 3);
  assert.equal(aggregate.hitRate, 2 / 3);
  assert.equal(aggregate.mrr, (1 + 0 + 1 / 3) / 3);
  assert.equal(aggregate.keyword.hitRate, 2 / 3);
  assert.equal(aggregate.keyword.mrr, (1 + 0.5 + 0) / 3);
  assert.equal(aggregate.byClass.unlabeled.total, 3);
});

test('M41 runBench: labeled queries through the real pipeline (keyword path, deterministic)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'lens-m41-bench-'));
  const db = openMemoryDatabase(join(home, 'memory.db'));
  try {
    saveMemory(db, { title: '部署编排手册', body: 'docker compose 单机部署编排队列' });
    saveMemory(db, { title: '缓存策略清单', body: '热点数据本地缓存五分钟' });
    saveMemory(db, { title: '接力棒：示例项目', body: '焦点与下一步' });
    const config = { retrieval: { topK: 8, rrfK: 60 }, embedding: null };
    const bench = await runBench(db, config, {
      queries: [
        { class: '标识符子串', query: 'docker compose', expect: ['部署编排手册'] },
        { class: '两字词', query: '缓存', expect: ['缓存策略清单'] },
        { class: '同义转述', query: '完全不相关的查询', expect: ['不存在的标题'] },
      ],
    });
    assert.equal(bench.results[0].hybrid.rank, 1, 'identifier hit ranks first');
    assert.equal(bench.results[1].hybrid.rank, 1, 'two-char hit ranks first');
    assert.equal(bench.results[2].hybrid.rank, null, 'impossible expectation misses');
    assert.equal(bench.aggregate.hitRate, 2 / 3);
    assert.equal(bench.aggregate.byClass['同义转述'].hits, 0);
    // 只读纪律：bench 不写条目
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memory_item WHERE status = 'active'").get().n, 3);
  } finally {
    closeDatabase(db);
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('M41 CLI: memory eval --bench runs the labeled set end-to-end', () => {
  const home = mkdtempSync(join(tmpdir(), 'lens-m41-cli-'));
  const db = openMemoryDatabase(join(home, 'memory.db'));
  try {
    saveMemory(db, { title: '部署编排手册', body: 'docker compose 单机部署' });
    closeDatabase(db);
    const setPath = join(home, 'eval-set.json');
    writeFileSync(setPath, JSON.stringify({ queries: [{ class: '词中断', query: '部署编排', expect: ['部署编排手册'] }] }));
    const run = spawnSync(process.execPath, [CLI_PATH, 'memory', 'eval', '--bench', setPath, '--json'], {
      encoding: 'utf8',
      env: { ...process.env, LENS_HOME: home },
      timeout: 60000,
    });
    assert.equal(run.status, 0, run.stderr?.slice(0, 200));
    const payload = JSON.parse(run.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.items, 1);
    assert.equal(payload.aggregate.hitRate, 1);
    assert.equal(payload.results[0].hybrid.rank, 1);
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
