// /api/memory/* — the page-facing read + maintenance surface for the memory
// center. Mounted by the realtime server before the usage /api/ branch; the
// Electron bridge's /api/ prefix rule already lets renderer pages reach it,
// keeping the renderers at zero direct connections. Rows are trimmed before
// they leave the process: no embedding blobs, no audit bodies, no secrets.
import { mkdirSync, readFileSync, writeFileSync, statSync, existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join, resolve } from 'node:path';

import { buildMemoryFilter, deleteMemory, getMemory, listMemory, restoreMemory, tagsForRows, updateMemory, archiveMemory, importMemory, exportMemory, runInTransaction, releaseCandidates } from './store.mjs';
import { searchHybrid } from './search.mjs';
import { callAnalytics, evalCandidates, feedbackReport, memoryStats } from './report.mjs';
import { memoryConfig, saveMemoryConfig } from './config.mjs';
import { embedTexts, resolveEmbeddingConfig } from './embed.mjs';
import { TARGET_NAMES } from './agents.mjs';
import { runMemoryCollect } from './collect.mjs';

function metaGet(db, key) {
  return db.prepare('SELECT value FROM memory_meta WHERE key = ?').get(key)?.value ?? null;
}

function trimRow(row) {
  const { embedding, ...rest } = row;
  void embedding;
  return rest;
}

function trimRows(db, rows) {
  return tagsForRows(db, rows).map(trimRow);
}

function sendJson(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
  res.end(JSON.stringify(data));
}

async function readJsonBody(req) {
  return new Promise((resolve) => {
    let data = '';
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1024 * 1024) {
        resolve(null);
        req.destroy();
        return;
      }
      data += chunk;
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}

// Temperature layers are never stored (schedule card 3.2): derived here from
// recency of updated_at on every overview render.
function temperatureDistribution(db) {
  const now = Date.now();
  const layers = { hot: 0, warm: 0, cold: 0, archived: 0 };
  for (const row of db.prepare("SELECT status, updated_at FROM memory_item").all()) {
    if (row.status === 'archived') { layers.archived += 1; continue; }
    if (row.status === 'deleted') continue;
    const ageDays = Math.max(0, (now - Date.parse(row.updated_at)) / 86400000);
    if (ageDays <= 7) layers.hot += 1;
    else if (ageDays <= 30) layers.warm += 1;
    else layers.cold += 1;
  }
  return layers;
}

function conflictEntries(db) {
  const rows = db.prepare("SELECT * FROM memory_item WHERE status = 'active' AND conflicted_with IS NOT NULL ORDER BY updated_at DESC").all();
  const titles = new Map(db.prepare('SELECT id, title FROM memory_item').all().map((row) => [row.id, row.title]));
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    conflicted_with: JSON.parse(row.conflicted_with ?? '[]'),
    conflictedTitles: JSON.parse(row.conflicted_with ?? '[]').map((id) => titles.get(id) ?? `#${id}`),
    updated_at: row.updated_at,
  }));
}

function resolveConflict(db, id, action, { now }) {
  const row = getMemory(db, id);
  if (!row) return { ok: false, error: 'not found' };
  // L-2（审计 2026-11-22）：supersede 是"归档对侧 + 回写 superseded_by + 清双方
  // 标记 + 审计"的多语句组合，散装 autocommit 崩在半途会留下指向已处置条目的
  // 悬挂标记——与 store 层 runInTransaction 纪律对齐，整体进事务。
  return runInTransaction(db, () => {
    const others = JSON.parse(row.conflicted_with ?? '[]');
    const clearBoth = () => {
      db.prepare('UPDATE memory_item SET conflicted_with = NULL, updated_at = ? WHERE id = ?').run(now, id);
      for (const other of others) {
        const otherRow = db.prepare('SELECT conflicted_with FROM memory_item WHERE id = ?').get(other);
        if (!otherRow) continue;
        const rest = (otherRow.conflicted_with ? JSON.parse(otherRow.conflicted_with) : []).filter((entry) => entry !== id);
        db.prepare('UPDATE memory_item SET conflicted_with = ?, updated_at = ? WHERE id = ?')
          .run(rest.length ? JSON.stringify(rest) : null, now, other);
      }
    };
    if (action === 'keep') {
      clearBoth();
      db.prepare('INSERT INTO memory_audit(action, item_id, source, detail, created_at) VALUES (?, ?, ?, ?, ?)')
        .run('conflict_keep', id, 'page', JSON.stringify({ cleared: others }), now);
      return { ok: true, id, action };
    }
    if (action === 'supersede') {
      // the resolved item wins; every conflicting older entry points at it and
      // is archived
      for (const other of others) {
        db.prepare('UPDATE memory_item SET superseded_by = ?, status = ?, conflicted_with = NULL, updated_at = ? WHERE id = ?')
          .run(id, 'archived', now, other);
        db.prepare('INSERT INTO memory_audit(action, item_id, source, detail, created_at) VALUES (?, ?, ?, ?, ?)')
          .run('conflict_supersede', other, 'page', JSON.stringify({ supersededBy: id }), now);
      }
      clearBoth();
      return { ok: true, id, action, superseded: others };
    }
    return { ok: false, error: 'unknown action' };
  });
}

// Memory-library snapshot: same discipline as the usage backup (VACUUM INTO +
// independent integrity check) but without the usage_event row count.
function backupMemory({ dbPath, backupsDir, now = new Date() }) {
  if (!dbPath || !existsSync(dbPath)) throw new Error(`memory database not found: ${dbPath ?? '(unset)'}`);
  mkdirSync(backupsDir, { recursive: true });
  const pad = (value) => String(value).padStart(2, '0');
  let target = join(backupsDir, `memory-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.db`);
  let attempt = 1;
  while (existsSync(target)) {
    attempt += 1;
    target = target.replace('.db', `-${attempt}.db`);
  }
  const db = new DatabaseSync(dbPath);
  // L-3（审计 2026-11-22）：备份连接是独立短命连接，不带 memory db 的
  // busy_timeout=5000（node:sqlite 默认 0）——serve 并发写时 VACUUM INTO 会
  // 立即 SQLITE_BUSY 变 500。与 src/memory/db.mjs 的开库口径一致。
  db.exec('PRAGMA busy_timeout = 5000');
  let integrity = null;
  try {
    db.exec(`VACUUM INTO '${target.replaceAll('\\', '/').replaceAll("'", "''")}'`);
    const snap = new DatabaseSync(target, { readOnly: true });
    try {
      integrity = Object.values(snap.prepare('PRAGMA integrity_check').get() ?? {})[0] ?? null;
    } finally {
      snap.close();
    }
  } finally {
    db.close();
  }
  if (integrity !== 'ok') throw new Error(`backup integrity check failed: ${integrity}`);
  return { ok: true, path: target, bytes: statSync(target).size, integrity };
}

export function createMemoryApiHandler({ db, config, configPath = null, dataDir = null, memoryDbPath = null, onWrite = null, agents = null } = {}) {
  const retrieval = config?.retrieval ?? {};

  async function handleApiMemory(req, res, url) {
    const parsedUrl = url ?? new URL(req.url, 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;
    const query = parsedUrl.searchParams;

    if (req.method === 'GET' && pathname === '/api/memory/search') {
      // L-3（审计 2026-11-22）：limit 直入无上限——?limit=1e9 会放大 FTS 扫描；
      // 非法值回退 topK，合法值封顶 100（对齐浏览列表量级）。
      const requestedLimit = Number(query.get('limit'));
      const searchLimit = Number.isFinite(requestedLimit) && requestedLimit > 0
        ? Math.min(Math.floor(requestedLimit), 100)
        : (retrieval.topK ?? 8);
      const rows = await searchHybrid(db, query.get('q') ?? '', retrieval, {
        scope: query.get('scope') || undefined,
        projectKey: query.get('project') || undefined,
        kind: query.get('kind') || undefined,
        trust: query.get('trust') || undefined,
        limit: searchLimit,
        includeArchived: query.get('include_archived') === '1',
      }, { embeddingConfig: config?.embedding ?? null });
      return sendJson(res, { rows: rows.rows.map((row) => ({ ...trimRow(row) })) });
    }

    if (req.method === 'GET' && pathname === '/api/memory/list') {
      const rows = listMemory(db, {
        status: query.get('status') ?? 'active',
        scope: query.get('scope') || undefined,
        projectKey: query.get('project') || undefined,
        projectLike: query.get('project_like') || undefined,
        kind: query.get('kind') || undefined,
        source: query.get('source') || undefined,
        tag: query.get('tag') || undefined,
        limit: Number(query.get('limit')) || 50,
      });
      return sendJson(res, { rows: trimRows(db, rows) });
    }

    const itemMatch = pathname.match(/^\/api\/memory\/item\/(\d+)$/);
    if (req.method === 'GET' && itemMatch) {
      const row = getMemory(db, Number(itemMatch[1]));
      if (!row) return sendJson(res, { ok: false, error: 'not found' }, 404);
      const audit = db.prepare('SELECT id, action, source, threat_type, detail, created_at FROM memory_audit WHERE item_id = ? ORDER BY id DESC LIMIT 50').all(row.id);
      const conflictIds = JSON.parse(row.conflicted_with ?? '[]');
      const conflictTitles = conflictIds.map((id) => db.prepare('SELECT title, status FROM memory_item WHERE id = ?').get(id)).filter(Boolean);
      return sendJson(res, { ...trimRow(row), audit, conflictDetails: conflictTitles });
    }

    if (req.method === 'POST') {
      const updateMatch = pathname.match(/^\/api\/memory\/item\/(\d+)\/update$/);
      if (updateMatch) {
        const patch = await readJsonBody(req);
        if (!patch) return sendJson(res, { ok: false, error: 'bad json' }, 400);
        const result = updateMemory(db, Number(updateMatch[1]), patch);
        if (result.ok) onWrite?.({ action: 'update', id: Number(updateMatch[1]) });
        return sendJson(res, result, result.ok ? 200 : (result.blocked ? 422 : 400));
      }
      const actionMatch = pathname.match(/^\/api\/memory\/item\/(\d+)\/(archive|restore|delete)$/);
      if (actionMatch) {
        const id = Number(actionMatch[1]);
        const verb = actionMatch[2];
        const result = verb === 'archive' ? archiveMemory(db, id) : verb === 'restore' ? restoreMemory(db, id) : deleteMemory(db, id);
        if (result.ok) onWrite?.({ action: verb, id });
        return sendJson(res, result, result.ok ? 200 : 400);
      }
      if (pathname === '/api/memory/conflict/resolve') {
        const body = await readJsonBody(req);
        if (!body) return sendJson(res, { ok: false, error: 'bad json' }, 400);
        const result = resolveConflict(db, Number(body.id), body.action, { now: new Date().toISOString() });
        if (result.ok) onWrite?.({ action: `conflict_${body.action}`, id: Number(body.id) });
        return sendJson(res, result, result.ok ? 200 : 400);
      }
      if (pathname === '/api/memory/settings') {
        const body = await readJsonBody(req);
        if (!body?.memory) return sendJson(res, { ok: false, error: 'memory block required' }, 400);
        if (!configPath) return sendJson(res, { ok: false, error: 'config path unknown' }, 400);
        try {
          saveMemoryConfig(configPath, body.memory);
          return sendJson(res, { ok: true, path: resolve(configPath), note: 'restart serve (or restart from the tray) for provider/model changes to take effect' });
        } catch (error) {
          return sendJson(res, { ok: false, error: String(error?.message ?? error) }, 500);
        }
      }
      if (pathname === '/api/memory/embedding-check') {
        const startedAt = Date.now();
        try {
          const target = config?.embedding ? resolveEmbeddingConfig(config.embedding) : null;
          if (!target) return sendJson(res, { ok: false, error: 'embedding not configured' });
          const result = await embedTexts(config.embedding, ['lens embedding 健康检查'], { retries: 0, timeoutMs: 8000 });
          return sendJson(res, { ok: true, dim: result.dim, model: result.model, latencyMs: Date.now() - startedAt });
        } catch (error) {
          return sendJson(res, { ok: false, error: String(error?.message ?? error), latencyMs: Date.now() - startedAt });
        }
      }
      if (pathname === '/api/memory/export') {
        const payload = exportMemory(db);
        const out = resolve(join(dataDir ?? '.', `memory-export-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`));
        mkdirSync(dirname(out), { recursive: true });
        writeFileSync(out, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
        return sendJson(res, { ok: true, out, items: payload.items.length });
      }
      if (pathname === '/api/memory/import') {
        const body = await readJsonBody(req);
        if (!body?.file) return sendJson(res, { ok: false, error: 'file path required' }, 400);
        try {
          const payload = JSON.parse(readFileSync(resolve(body.file), 'utf8'));
          const result = importMemory(db, payload);
          onWrite?.({ action: 'import', id: null });
          return sendJson(res, result);
        } catch (error) {
          return sendJson(res, { ok: false, error: String(error?.message ?? error) }, 400);
        }
      }
      if (pathname === '/api/memory/backup') {
        try {
          const result = backupMemory({ dbPath: memoryDbPath, backupsDir: join(dataDir ?? '.', 'backups') });
          return sendJson(res, result);
        } catch (error) {
          return sendJson(res, { ok: false, error: String(error?.message ?? error) }, 500);
        }
      }
      // M37 候选处置：放行（trust 逐批可选）与拒绝（归档语义，不删数据）
      if (pathname === '/api/memory/candidates/release') {
        const body = await readJsonBody(req);
        if (!body) return sendJson(res, { ok: false, error: 'bad json' }, 400);
        const result = releaseCandidates(db, body.ids ?? [], { trust: body.trust ?? 'reported' });
        if (result.ok) onWrite?.({ action: 'release', id: null });
        return sendJson(res, result, result.ok ? 200 : 400);
      }
      if (pathname === '/api/memory/candidates/reject') {
        const body = await readJsonBody(req);
        if (!body) return sendJson(res, { ok: false, error: 'bad json' }, 400);
        const ids = [...new Set((Array.isArray(body.ids) ? body.ids : [body.ids]).map((value) => Number(value)).filter(Number.isFinite))];
        let rejected = 0;
        for (const id of ids) {
          const row = getMemory(db, id);
          if (!row || row.status !== 'candidate') continue;
          const result = archiveMemory(db, id);
          if (result.ok) rejected += 1;
        }
        if (rejected > 0) onWrite?.({ action: 'reject', id: null });
        return sendJson(res, { ok: true, rejected, requested: ids.length });
      }
      if (pathname === '/api/memory/collect/run') {
        try {
          const summary = await runMemoryCollect(db, config, { fetchImpl: globalThis.fetch });
          if (summary.changed) onWrite?.({ action: 'collect', id: null });
          return sendJson(res, { ok: true, ...summary });
        } catch (error) {
          return sendJson(res, { ok: false, error: String(error?.message ?? error) }, 500);
        }
      }
    }

    // M37：候选清单（维护页候选视图数据源）与采集器状态
    if (req.method === 'GET' && pathname === '/api/memory/candidates') {
      const rows = trimRows(db, listMemory(db, { status: 'candidate', limit: 200 }));
      return sendJson(res, { rows, count: db.prepare("SELECT COUNT(*) AS n FROM memory_item WHERE status = 'candidate'").get().n });
    }
    if (req.method === 'GET' && pathname === '/api/memory/collect') {
      const states = db.prepare('SELECT source, state_json, updated_at FROM memory_collect_state ORDER BY source').all().map((row) => {
        let state = {};
        try { state = JSON.parse(row.state_json); } catch { /* keep empty */ }
        return {
          source: row.source,
          updatedAt: row.updated_at,
          lastRunAt: state.lastRunAt ?? null,
          lastError: state.lastError ?? null,
          files: Object.keys(state.files ?? {}).length,
          stats: state.stats ?? {},
        };
      });
      return sendJson(res, {
        config: {
          enabled: config?.collect?.enabled ?? true,
          intervalHours: config?.collect?.intervalHours ?? 24,
          llmEnabled: config?.collect?.llmEnabled ?? true,
          llmModel: config?.collect?.llmModel ?? null,
        },
        sources: states,
      });
    }

    if (req.method === 'GET' && pathname === '/api/memory/overview') {
      const stats = memoryStats(db);
      const embeddingMeta = { model: metaGet(db, 'embedding_model'), dim: metaGet(db, 'embedding_dim') ? Number(metaGet(db, 'embedding_dim')) : null };
      const recent = trimRows(db, db.prepare("SELECT * FROM memory_item WHERE status != 'deleted' ORDER BY updated_at DESC LIMIT 10").all());
      // 项目清单（检索页项目下拉的数据源）：活跃条目按 project_key 去重，条数多的在前
      const projects = db.prepare(
        "SELECT project_key AS key, COUNT(*) AS count FROM memory_item WHERE status = 'active' AND project_key IS NOT NULL GROUP BY project_key ORDER BY count DESC, key",
      ).all();
      return sendJson(res, { ...stats, temperature: temperatureDistribution(db), embeddingMeta, recent, projects });
    }

    if (req.method === 'GET' && pathname === '/api/memory/maintenance') {
      const audit = db.prepare('SELECT id, action, item_id, source, threat_type, detail, created_at FROM memory_audit ORDER BY id DESC LIMIT 100').all();
      const rejected = db.prepare("SELECT id, action, item_id, source, threat_type, created_at FROM memory_audit WHERE action = 'reject' ORDER BY id DESC LIMIT 50").all();
      const archived = trimRows(db, listMemory(db, { status: 'archived', limit: 100 }));
      return sendJson(res, { conflicts: conflictEntries(db), archived, audit, rejected });
    }

    if (req.method === 'GET' && pathname === '/api/memory/calls') {
      const analytics = callAnalytics(db, { timezone: config?.timezone });
      // 调用明细（0.1.75 起 detail 携带出入参）：旧行是纯 id 数组形态，包装成
      // {legacyIds} 让页面单一路径渲染；坏 JSON 归 null
      const recent = db.prepare('SELECT id, client, tool, result_count, latency_ms, ok, created_at, detail FROM memory_mcp_call ORDER BY id DESC LIMIT 100').all().map((row) => {
        let detail = null;
        try {
          const parsed = row.detail ? JSON.parse(row.detail) : null;
          detail = Array.isArray(parsed) ? { legacyIds: parsed } : (parsed && typeof parsed === 'object' ? parsed : null);
        } catch {
          detail = null;
        }
        return { ...row, detail };
      });
      return sendJson(res, {
        ...analytics,
        byClientTool: analytics.clientTool,
        recent,
        feedback: feedbackReport(db),
        candidates: evalCandidates(retrieval),
      });
    }

    if (req.method === 'GET' && pathname === '/api/memory/settings') {
      // read from disk so a save is immediately visible without a serve
      // restart (the restart only matters for provider/model switches)
      let savedBlock = {};
      if (configPath && existsSync(configPath)) {
        try {
          savedBlock = JSON.parse(readFileSync(configPath, 'utf8')).memory ?? {};
        } catch {
          savedBlock = {};
        }
      }
      const merged = memoryConfig({ dataDir: '.', memory: savedBlock });
      return sendJson(res, {
        embedding: merged.embedding,
        retrieval: merged.retrieval,
        runtime: { model: metaGet(db, 'embedding_model'), dim: metaGet(db, 'embedding_dim') ? Number(metaGet(db, 'embedding_dim')) : null },
      });
    }

    // 智能体页：编辑器接入清单（配置状态 + 活跃会话 + 历史调用）与三件套写入
    if (req.method === 'GET' && pathname === '/api/memory/agents') {
      if (!agents) return sendJson(res, { ok: false, error: 'agents service not wired' }, 501);
      const host = String(req.headers.host ?? '127.0.0.1');
      return sendJson(res, {
        ok: true,
        editors: agents.listEditors(),
        defaults: {
          url: agents.defaultUrl ?? `http://${host}/mcp`,
          rules: agents.defaultRules,
          hookCommand: agents.defaultHookCommand,
        },
        names: TARGET_NAMES,
      });
    }

    if (req.method === 'POST' && pathname === '/api/memory/agents/apply') {
      if (!agents) return sendJson(res, { ok: false, error: 'agents service not wired' }, 501);
      const body = await readJsonBody(req);
      if (!body) return sendJson(res, { ok: false, error: 'bad json' }, 400);
      const result = agents.applyConfig(body);
      return sendJson(res, result, result.ok ? 200 : 400);
    }

    return sendJson(res, { error: 'not found' }, 404);
  }

  return handleApiMemory;
}

// Re-exported so the search filter stays single-sourced.
export { buildMemoryFilter };
