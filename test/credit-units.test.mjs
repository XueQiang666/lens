import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { buildQuery, buildReport } from '../src/report/engine.mjs';
import { addCreditUnit, creditView } from '../src/report/credits.mjs';
import { renderRecapMd } from '../src/recap/render.mjs';
import { renderReportPage } from '../src/realtime/report-page.mjs';
import { createSnapshotState } from '../src/realtime/snapshot-state.mjs';
import { todayTotals } from '../src/realtime/aggregate.mjs';
import { upsertCreditEvents } from '../src/store/credits.mjs';
import { makeTempHome, runCli } from './helpers.mjs';

function usage(db, { source, eventId, credits, unit }) {
  db.prepare(`INSERT INTO usage_event
    (source, event_id, session_id, project_key, model_raw, model_display, ts_utc, ts_local_day,
     input_tokens, output_tokens, total_tokens, token_quality, credits, credit_unit, ingested_at)
    VALUES (?, ?, 's1', 'project-a', 'shared-model', 'Shared Model', '2026-11-20T10:00:00.000Z', '2026-11-20',
            100, 20, 120, 'recorded', ?, ?, '2026-11-20T10:01:00.000Z')`)
    .run(source, eventId, credits, unit);
}

test('D28 dynamic credit unit keys cannot mutate object prototypes', () => {
  const target = {};
  addCreditUnit(target, 5, '__proto__');
  addCreditUnit(target, 7, 'constructor');
  const view = creditView(target);
  assert.equal(view.credits, null);
  assert.equal(Object.hasOwn(view.credits_by_unit, '__proto__'), true);
  assert.equal(view.credits_by_unit.__proto__, 5);
  assert.equal(view.credits_by_unit.constructor, 7);
});

test('D28 markdown escapes dynamic credit units', () => {
  const { dbPath, env, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    usage(db, { source: 'qoder', eventId: 'u1', credits: 5, unit: '<img src=x>' });
    usage(db, { source: 'qoder', eventId: 'u2', credits: 7, unit: 'qoder-credit' });
    usage(db, { source: 'qoder', eventId: 'u3', credits: 9, unit: 'bad\n|unit' });
    const md = runCli(['report', 'source', '--format', 'md', '--db', dbPath], { env });
    assert.equal(md.status, 0, md.stderr);
    assert.match(md.stdout, /\\<img src=x\\>/);
    assert.equal(md.stdout.includes('<img src=x>'), false);
    const unitLines = md.stdout.split('\n').filter((line) => line.includes('bad'));
    assert.equal(unitLines.length, 1, 'a unit newline must not create a fake table row');
    assert.match(unitLines[0], /bad \\\|unit/);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D28 report page labels single credit units and keeps decimals', () => {
  const html = renderReportPage();
  const source = html.match(/function credits\(v, units\) \{[\s\S]*?\n  \}/)?.[0];
  assert.ok(source);
  const credits = new Function('esc', `${source}\nreturn credits;`)((value) => value);
  assert.equal(credits(12.5, { 'qoder-credit': 12.5 }), 'qoder-credit 12.50');
  assert.equal(credits(null, { 'qoder-credit': 4.36, 'codebuddy-credit': 5 }), 'qoder-credit 4.36 / codebuddy-credit 5.00');
  assert.equal(credits(null, {}), '—');
});

test('D28 exports sanitize unit labels and spreadsheet formula prefixes', () => {
  const { dbPath, env, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    usage(db, { source: '=cmd', eventId: 'u1', credits: 5, unit: 'bad\nunit' });
    const out = `${dbPath}.csv`;
    const csv = runCli(['report', 'source', '--format', 'csv', '--out', out, '--db', dbPath], { env });
    assert.equal(csv.status, 0, csv.stderr);
    const text = readFileSync(out, 'utf8');
    assert.ok(text.includes("'=cmd"), JSON.stringify(text.slice(0, 500)));
    assert.match(text, /积分单位 bad_unit/);
    assert.equal(text.split('\n')[2].includes('bad\nunit'), false);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D135 credit-only groups cannot push a limited report past its limit', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    usage(db, { source: 'alpha', eventId: 'usage-a', credits: 1, unit: 'u' });
    usage(db, { source: 'beta', eventId: 'usage-b', credits: 1, unit: 'u' });
    upsertCreditEvents(db, [
      {
        source: 'credit-a', event_id: 'credit-a', ts_utc: '2026-11-20T11:00:00.000Z',
        credits: 9, credit_unit: 'other-credit',
      },
      {
        source: 'credit-b', event_id: 'credit-b', ts_utc: '2026-11-20T11:01:00.000Z',
        credits: 9, credit_unit: 'other-credit',
      },
    ]);
    const report = buildReport(db, { kind: 'source', flags: { limit: '2' }, config: { timezone: 'Asia/Shanghai' } });
    assert.equal(report.rows.length, 2, 'the final row set must respect limit after credit merging');
    assert.equal(report.summary.totalRequests, report.rows.reduce((sum, row) => sum + row.requests, 0));
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D28 project report keeps pure-credit projects and short-name unit merges', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    usage(db, { source: 'qoder', eventId: 'short', credits: 5, unit: 'qoder-credit' });
    db.prepare("UPDATE usage_event SET project_key = 'alpha' WHERE event_id = 'short'").run();
    usage(db, { source: 'codebuddy', eventId: 'full', credits: 7, unit: 'codebuddy-credit' });
    db.prepare("UPDATE usage_event SET project_key = 'd-workspace-alpha' WHERE event_id = 'full'").run();
    upsertCreditEvents(db, [{
      source: 'other', event_id: 'solo', project_key: 'solo', project_path: null,
      model_raw: 'm', model_display: 'm', provider: 'other', ts_utc: '2026-11-20T11:00:00.000Z',
      credits: 9, credit_unit: 'other-credit',
    }]);
    const report = buildReport(db, { kind: 'project', flags: {}, config: { timezone: 'Asia/Shanghai' } });
    const alpha = report.rows.find((row) => row.project_key === 'd-workspace-alpha');
    assert.equal(alpha.credits, null);
    assert.deepEqual(alpha.credits_by_unit, { 'qoder-credit': 5, 'codebuddy-credit': 7 });
    const solo = report.rows.find((row) => row.project_key === 'solo');
    assert.equal(solo.requests, 0);
    assert.equal(solo.credits, 9);
    assert.deepEqual(solo.credits_by_unit, { 'other-credit': 9 });
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D28 project filter includes short-name pure-credit rows and matrix labels their unit', () => {
  const { dbPath, env, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    usage(db, { source: 'qoder', eventId: 'full', credits: 5, unit: 'qoder-credit' });
    db.prepare("UPDATE usage_event SET project_key = 'd-workspace-alpha' WHERE event_id = 'full'").run();
    upsertCreditEvents(db, [{
      source: 'other', event_id: 'short', project_key: 'alpha', project_path: null,
      model_raw: 'm', model_display: 'm', provider: 'other', ts_utc: '2026-11-20T11:00:00.000Z',
      credits: 9, credit_unit: 'other-credit',
    }]);
    const config = { timezone: 'Asia/Shanghai' };
    const report = buildReport(db, { kind: 'project', flags: { project: 'd-workspace-alpha' }, config });
    assert.equal(report.rows.length, 1);
    assert.equal(report.rows[0].requests, 1);
    assert.equal(report.rows[0].credits, null);
    assert.deepEqual(report.rows[0].credits_by_unit, { 'qoder-credit': 5, 'other-credit': 9 });
    const md = runCli(['report', 'matrix', '--project', 'd-workspace-alpha', '--format', 'md', '--db', dbPath], { env });
    assert.equal(md.status, 0, md.stderr);
    assert.match(md.stdout, /qoder\\-credit 5/);
    assert.match(md.stdout, /other\\-credit 9/);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});

test('D28 reports keep credit units separate and suppress unitless mixed totals', () => {
  const { dbPath, env, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    usage(db, { source: 'qoder', eventId: 'u1', credits: 10, unit: 'qoder-credit' });
    usage(db, { source: 'codebuddy', eventId: 'u2', credits: 20, unit: 'codebuddy-credit' });
    upsertCreditEvents(db, [{
      source: 'other', event_id: 'credit-only', session_id: 's1', project_key: 'project-a', project_path: null,
      model_raw: 'shared-model', model_display: 'Shared Model', provider: 'other',
      ts_utc: '2026-11-20T11:00:00.000Z', credits: 5, credit_unit: 'other-credit',
    }, {
      source: 'other', event_id: 'independent-credit-only', session_id: 's2', project_key: 'project-a', project_path: null,
      model_raw: 'independent-model', model_display: 'Independent Model', provider: 'other',
      ts_utc: '2026-11-20T11:01:00.000Z', credits: 7, credit_unit: 'independent-credit',
    }]);
    const config = { timezone: 'Asia/Shanghai' };
    const expected = { 'qoder-credit': 10, 'codebuddy-credit': 20, 'other-credit': 5, 'independent-credit': 7 };

    const cost = buildReport(db, { kind: 'cost', flags: {}, config });
    assert.equal(cost.summary.realCredits, null, JSON.stringify(cost.summary));
    assert.deepEqual(cost.summary.creditsByUnit, expected);
    assert.equal(cost.rows[0].credits, null);
    assert.deepEqual(cost.rows[0].credits_by_unit, { 'qoder-credit': 10, 'codebuddy-credit': 20, 'other-credit': 5 });
    const independent = cost.rows.find((row) => row.model === 'Independent Model');
    assert.equal(independent.requests, 0);
    assert.equal(independent.total_tokens, 0);
    assert.deepEqual(independent.credits_by_unit, { 'independent-credit': 7 });

    const matrix = buildReport(db, { kind: 'matrix', flags: {}, config });
    assert.equal(matrix.summary.credits, null);
    assert.deepEqual(matrix.summary.creditsByUnit, expected);
    assert.equal(matrix.rows[0].credits, null);
    assert.deepEqual(matrix.rows[0].credits_by_unit, expected);
    assert.equal(matrix.rows[0].by_source.other.requests, 0);

    const billing = buildReport(db, { kind: 'billing', flags: {}, config, now: '2026-11-25T10:00:00.000Z' });
    assert.equal(billing.months[0].credits, null);
    assert.deepEqual(billing.months[0].credits_by_unit, expected);
    assert.equal(billing.years[0].credits, null);
    assert.deepEqual(billing.years[0].credits_by_unit, expected);

    for (const kind of ['daily', 'weekly', 'monthly', 'project']) {
      const report = buildReport(db, { kind, flags: {}, config });
      const row = report.rows[0];
      assert.equal(row.credits, null, `${kind} must suppress a mixed-unit scalar`);
      assert.deepEqual(row.credits_by_unit, expected, `${kind} must retain every unit`);
    }
    const hourly = buildReport(db, { kind: 'hourly', flags: {}, config });
    assert.equal(hourly.rows[18].credits, null);
    assert.deepEqual(hourly.rows[18].credits_by_unit, { 'qoder-credit': 10, 'codebuddy-credit': 20 });
    assert.equal(hourly.rows[19].credits, null);
    assert.deepEqual(hourly.rows[19].credits_by_unit, { 'other-credit': 5, 'independent-credit': 7 });
    const sessions = buildReport(db, { kind: 'session', flags: {}, config });
    assert.deepEqual(sessions.rows.find((row) => row.source === 'qoder' && row.session_id === 's1').credits_by_unit, { 'qoder-credit': 10 });
    assert.deepEqual(sessions.rows.find((row) => row.source === 'codebuddy' && row.session_id === 's1').credits_by_unit, { 'codebuddy-credit': 20 });
    assert.deepEqual(sessions.rows.find((row) => row.source === 'other' && row.session_id === 's1').credits_by_unit, { 'other-credit': 5 });
    assert.deepEqual(sessions.rows.find((row) => row.source === 'other' && row.session_id === 's2').credits_by_unit, { 'independent-credit': 7 });
    const query = buildQuery(db, { flags: {}, config });
    assert.equal(query.aggregate.credits, null);
    assert.deepEqual(query.aggregate.credits_by_unit, { 'qoder-credit': 10, 'codebuddy-credit': 20 });
    const today = todayTotals(db, 'Asia/Shanghai', new Date('2026-11-20T12:00:00.000Z'));
    assert.equal(today.total.credits, null);
    assert.deepEqual(today.total.credits_by_unit, expected);
    const snapshot = createSnapshotState({ db, timezone: 'Asia/Shanghai', now: () => Date.parse('2026-11-20T12:00:00.000Z') }).snapshot();
    assert.equal(snapshot.today.total.credits, null);
    assert.deepEqual(snapshot.today.total.credits_by_unit, expected);

    const source = buildReport(db, { kind: 'source', flags: {}, config });
    assert.equal(source.rows.find((row) => row.source === 'qoder').credits, 10);
    assert.equal(source.rows.find((row) => row.source === 'other').requests, 0);

    const sourceMd = runCli(['report', 'source', '--format', 'md', '--db', dbPath], { env });
    assert.equal(sourceMd.status, 0, sourceMd.stderr);
    assert.match(sourceMd.stdout, /independent\\-credit 7/);
    assert.doesNotMatch(sourceMd.stdout, /\[object Object\]/);

    cost.summary.creditsByUnit['bad\n|unit'] = 11;
    const recap = renderRecapMd({
      days: 1, since: '2026-11-20T00:00:00.000Z', until: '2026-11-21T00:00:00.000Z',
      generatedAt: '2026-11-25T00:00:00.000Z', timezone: 'Asia/Shanghai',
      sessions: [], projects: [], files: [], todos: [],
      totals: { sessions: 0, subagentSessions: 0, human: 0, tools: 0, days: 0, tokens: 0 },
      cost,
    });
    assert.match(recap, /qoder\\-credit 10\.0/);
    assert.match(recap, /codebuddy\\-credit 20\.0/);
    assert.doesNotMatch(recap, /真实积分 0\.0/);
    const recapUnitLines = recap.split('\n').filter((line) => line.includes('bad'));
    assert.equal(recapUnitLines.length, 1, 'a recap unit newline must not inject a fake line');
    assert.match(recapUnitLines[0], /bad \\\|unit 11\.0/);

    const md = runCli(['report', 'cost', '--format', 'md', '--db', dbPath], { env });
    assert.equal(md.status, 0, md.stderr);
    assert.match(md.stdout, /qoder\\-credit 10/);
    assert.match(md.stdout, /codebuddy\\-credit 20/);
    assert.match(md.stdout, /other\\-credit 5/);
    assert.doesNotMatch(md.stdout, /真实积分 35/);
  } finally {
    closeDatabase(db);
    cleanup();
  }
});
