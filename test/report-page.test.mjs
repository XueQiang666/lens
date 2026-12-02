import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';

import { RingBuffer } from '../src/realtime/ring-buffer.mjs';
import { renderReportPage } from '../src/realtime/report-page.mjs';
import { createRealtimeServer } from '../src/realtime/server.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { makeTempHome } from './helpers.mjs';

test('serve exposes a self-contained read-only report page', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  insertEvents(db, [{
    source: 'workbuddy',
    event_id: 'e1',
    session_id: 's1',
    project_key: 'p1',
    ts_utc: new Date().toISOString(),
    input_tokens: 100,
    output_tokens: 20,
    total_tokens: 120,
  }]);
  const config = { timezone: 'Asia/Shanghai', sources: {}, alerts: {} };
  const server = createRealtimeServer({ dbPath, db, config, ring: new RingBuffer(10), port: 0 });
  try {
    const port = await server.listen();
    const res = await fetch(`http://127.0.0.1:${port}/report`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/html/);
    assert.match(res.headers.get('content-security-policy') ?? '', /default-src 'none'/);
    assert.match(res.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    const html = await res.text();
    for (const id of ['range', 'auto', 'c-cpu', 't-collector', 't-source', 't-model', 't-project', 't-cost']) {
      assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
    }
    assert.ok(html.includes('/api/collectors'), 'collector cards read the live collector status');
    assert.ok(html.includes('/api/perf'), 'CPU and memory read the perf endpoint');
    // SEC-01: the page carries a read-only credential, so it must not offer a
    // write. The idle cadence moved back to the desktop view / API.
    assert.ok(!html.includes('/api/collectors/interval'), 'the page is read-only: the idle cadence control lives in the app');
    assert.ok(!/method:\s*'POST'/.test(html), 'the generated page must not issue writes');
    assert.ok(html.includes('/api/report?kind=source'), 'source table reads the shared report API');
    assert.ok(html.includes('/api/report?kind=cost'), 'cost table reads the shared report API');
    assert.ok(html.includes('function esc('), 'dynamic strings are escaped before rendering');
    assert.ok(!/https?:\/\//.test(html), 'page must not load external resources');
    assert.ok(!html.includes('esc(r.source)'), 'table owns escaping instead of pre-escaping callers');
  } finally {
    await server.close();
    closeDatabase(db);
    cleanup();
  }
});

test('report table escapes plain cells and permits only explicit rich cells', () => {
  const script = renderReportPage().match(/<script>([\s\S]*)<\/script>/)[1];
  const source = script.slice(script.indexOf('function esc'), script.indexOf('function render'));
  const context = vm.createContext({ Object });
  vm.runInContext(`${source}\nthis.table = table; this.raw = raw;`, context);
  const el = { innerHTML: '' };
  context.table(el, ['模型|名称'], [['<img src=x onerror=alert(1)>'], ['line1\nline2'], [context.raw('<span class="warn">未定价</span>')]]);
  assert.ok(el.innerHTML.includes('<th>模型|名称</th>'));
  assert.ok(el.innerHTML.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(!el.innerHTML.includes('<img'));
  assert.ok(el.innerHTML.includes('line1\nline2'));
  assert.ok(el.innerHTML.includes('<span class="warn">未定价</span>'));
});