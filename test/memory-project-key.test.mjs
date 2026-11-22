import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { closeDatabase, openMemoryDatabase } from '../src/memory/db.mjs';
import { memoryProjectKey } from '../src/memory/project-key.mjs';
import { buildMemoryFilter, listMemory, saveMemory } from '../src/memory/store.mjs';

function makeMemoryHome() {
  const dir = mkdtempSync(join(tmpdir(), 'lens-memory-pkey-test-'));
  const cleanup = () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  return { dir, dbPath: join(dir, 'memory.db'), cleanup };
}

function withDb(fn) {
  const home = makeMemoryHome();
  const db = openMemoryDatabase(home.dbPath);
  try {
    return fn(db, home);
  } finally {
    closeDatabase(db);
    home.cleanup();
  }
}

test('memory project key: path forms (backslash / forward / msys) and short names collapse to one key', () => {
  assert.equal(memoryProjectKey('D:\\workspace\\lens'), 'd-workspace-lens');
  assert.equal(memoryProjectKey('D:/workspace/lens'), 'd-workspace-lens');
  assert.equal(memoryProjectKey('/d/workspace/lens'), 'd-workspace-lens');
  assert.equal(memoryProjectKey('d-workspace-lens'), 'd-workspace-lens');
  assert.equal(memoryProjectKey('lens'), 'lens');
  assert.equal(memoryProjectKey('  '), null);
  assert.equal(memoryProjectKey(null), null);
  assert.equal(memoryProjectKey(undefined), null);
});

test('memory save: projectKey is normalized at the write choke point for every caller', () => {
  withDb((db) => {
    const a = saveMemory(db, { title: '部署方式', body: 'docker 部署', scope: 'project', projectKey: 'D:\\workspace\\lens' });
    assert.equal(a.ok, true);
    const row = listMemory(db, { scope: 'project', projectKey: 'd-workspace-lens' });
    assert.equal(row.length, 1);
    assert.equal(row[0].project_key, 'd-workspace-lens');
  });
});

test('memory filter: includeGlobals merges global items into a project-scoped filter', () => {
  withDb((db) => {
    saveMemory(db, { title: '全局偏好', body: '引号规范正文', scope: 'global' });
    saveMemory(db, { title: '项目约定', body: '本项目约定正文', scope: 'project', projectKey: 'd-workspace-lens' });
    saveMemory(db, { title: '他项目约定', body: '别的项目正文', scope: 'project', projectKey: 'd-workspace-other' });

    const strict = buildMemoryFilter({ projectKey: 'D:\\workspace\\lens' });
    const strictRows = db.prepare(`SELECT * FROM memory_item WHERE ${strict.conditions.join(' AND ')}`).all(...strict.params);
    assert.equal(strictRows.length, 1);
    assert.equal(strictRows[0].title, '项目约定');

    const merged = buildMemoryFilter({ projectKey: 'D:\\workspace\\lens', includeGlobals: true });
    const mergedRows = db.prepare(`SELECT * FROM memory_item WHERE ${merged.conditions.join(' AND ')}`).all(...merged.params);
    assert.equal(mergedRows.length, 2);
    assert.deepEqual(mergedRows.map((r) => r.title).sort(), ['全局偏好', '项目约定']);
  });
});

test('memory list: raw path projectKey reaches the same rows as the normalized key', () => {
  withDb((db) => {
    saveMemory(db, { title: '项目约定', body: '本项目约定正文', scope: 'project', projectKey: 'd-workspace-lens' });
    const rows = listMemory(db, { scope: 'project', projectKey: 'D:\\workspace\\lens' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].title, '项目约定');
  });
});

test('memory list: projectLike substring filter matches fragments of normalized keys', () => {
  withDb((db) => {
    saveMemory(db, { title: '甲项目条目', body: '甲正文', scope: 'project', projectKey: 'd-workspace-lens' });
    saveMemory(db, { title: '乙项目条目', body: '乙正文', scope: 'project', projectKey: 'd-workspace-novel-selector' });
    saveMemory(db, { title: '全局条目', body: '全局正文', scope: 'global' });
    // 片段 "len" 命中 d-workspace-lens；LIKE 已转义，%/_ 不当通配
    assert.equal(listMemory(db, { projectLike: 'len' }).length, 1);
    assert.equal(listMemory(db, { projectLike: 'novel' }).length, 1);
    assert.equal(listMemory(db, { projectLike: 'd-workspace-lens' }).length, 1);
    assert.equal(listMemory(db, { projectLike: '不存在的片段' }).length, 0);
    // 模糊优先于精确键：同传时按模糊走（页面浏览模式语义）
    assert.equal(listMemory(db, { projectKey: 'd-workspace-novel-selector', projectLike: 'len' }).length, 1);
  });
});
