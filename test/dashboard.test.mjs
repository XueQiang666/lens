import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const desktopDir = fileURLToPath(new URL('../desktop', import.meta.url));

test('main window renderer escapes dynamic strings and never renders message bodies', () => {
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  const html = readFileSync(join(desktopDir, 'renderer', 'dashboard.html'), 'utf8');
  assert.ok(js.includes('function esc('), 'dashboard must define an esc() helper');
  // Audit every template interpolation. Expressions that read object fields
  // (potential row data) must be wrapped in esc() or a numeric formatter;
  // only local geometry vars, numeric literals and whitelisted render helpers
  // may interpolate raw.
  const numericHelpers = /^(esc|fmt\w+|pct|qualityTag|timingTag|rangeLabel|filterQuery|p)\(/;
  const localVars = /^(i|idx|n|num|v|va|vb|h|w|x|y|g|max|width|height|barW|barH|rowH|gap|pad[LRBT]|plot[WH]|top|left|color|colors|kind|q|base|path|port|title|state\.view|res\.status|err\.message|f\.(since|until)|dailyRows\.length|rows\.length|onRowClick|col\.render|it\.v|Math\.|Number\(|String\(|\()/;
  // it.v is pre-escaped at construction time in renderLiveStrip (esc() on the
  // model name, numeric formatters elsewhere); single-escape by design.
  // Ternaries whose branches are string literals only emit static markup.
  const literalTernary = /^[^?]*\?\s*'[^']*'\s*:\s*'[^']*'$/;
  const templates = js.match(/`[^`]*`/g) ?? [];
  for (const tpl of templates) {
    for (const m of tpl.matchAll(/\$\{([^}]*)\}/g)) {
      const body = m[1].trim();
      const readsField = /\w\.\w/.test(body.replace(/^(esc|fmt\w+|pct|qualityTag|timingTag|rangeLabel|filterQuery|p)\(/, ''));
      const safe = numericHelpers.test(body) || localVars.test(body) || literalTernary.test(body) || !readsField;
      assert.ok(safe, `unsafe template interpolation: \${${body}}`);
    }
  }
  assert.ok(!/message\.content|promptPreview|firstPrompt|toolUseResult|\.thinking/.test(js), 'no message body fields');
  assert.ok(html.includes('dashboard.js'));
  assert.ok(/connect-src http:\/\/127\.0\.0\.1:\*/.test(html), 'CSP must only allow loopback connections');
});

test('main window is a normal focusable window and the shell stays decoupled from the collector', () => {
  const main = readFileSync(join(desktopDir, 'main.mjs'), 'utf8');
  assert.ok(main.includes('createMainWindow'), 'main process must create the dashboard window');
  assert.ok(/dashboard\.html/.test(main));
  assert.ok(!/from\s+['"].*collector/.test(main), 'desktop must not import the collector');
  const preload = readFileSync(join(desktopDir, 'preload.cjs'), 'utf8');
  assert.ok(preload.includes('open-dashboard') || preload.includes('openDashboard'));
});

test('dashboard covers time/source/model dimensions and realtime view', () => {
  const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
  const html = readFileSync(join(desktopDir, 'renderer', 'dashboard.html'), 'utf8');
  for (const kind of ['daily', 'weekly', 'monthly', 'source', 'model', 'latency']) {
    assert.ok(js.includes(`'${kind}'`) || js.includes(`"${kind}"`) || js.includes(`${kind}:`) || html.includes(`data-gran="${kind}"`) || html.includes(`data-view="${kind}"`), `missing report kind ${kind}`);
  }
  assert.ok(js.includes('/api/report'));
  assert.ok(js.includes('/api/query'));
  assert.ok(js.includes('/api/dimensions'));
  assert.ok(js.includes('/snapshot'));
  assert.ok(js.includes('EventSource'));
  for (const id of ['range', 'source', 'model']) {
    assert.ok(js.includes(id), `missing filter ${id}`);
  }
});