import assert from 'node:assert/strict';
import { test } from 'node:test';

import { localDayKey, parseRange, RangeInputError, startOfLocalDay } from '../src/time.mjs';
import { makeTempHome, runCli } from './helpers.mjs';

const TZ = 'Asia/Shanghai';

function invalid(fn, label) {
  assert.throws(fn, (error) => error instanceof RangeInputError && /invalid range/i.test(error.message), label);
}

test('D36 Nd rejects overflow, unsafe integers, leading zeroes and values above the shared cap', () => {
  for (const range of ['999999999999999999999d', '9007199254740992d', '3651d', '01d', '00d', '0d', '+1d', '1.5d', ' 7d', '7d ']) {
    invalid(() => parseRange({ range, timezone: TZ }), range);
  }
  for (const range of ['1d', '7d', '30d', '3650d']) {
    const parsed = parseRange({ range, timezone: TZ });
    assert.equal(parsed.label, range);
    assert.ok(Number.isFinite(Date.parse(parsed.since)));
    assert.equal(parsed.until, null);
  }
});

test('D36 invalid dates and reversed custom bounds share the same range error category', () => {
  for (const value of ['not-a-date', '2026-02-30', '2026-13-01', '2026-11-18T25:00', '2026-11-18T10:60', '2026-11-18T10:00:60', '']) {
    invalid(() => parseRange({ since: value, timezone: TZ }), `since=${value}`);
    invalid(() => parseRange({ until: value, timezone: TZ }), `until=${value}`);
  }
  invalid(() => parseRange({ since: '2026-11-19', until: '2026-11-18', timezone: TZ }), 'reversed bounds');
  invalid(() => parseRange({ range: '7d', timezone: 'Not/AZone' }), 'invalid timezone');
  invalid(() => parseRange({ since: '2026-03-08T02:30', timezone: 'America/New_York' }), 'DST gap');
});

test('D36 valid local-day and timestamp bounds keep their existing semantics', () => {
  const day = parseRange({ since: '2026-11-18', until: '2026-11-18', timezone: TZ });
  assert.equal(day.label, 'custom');
  assert.equal(day.since, '2026-11-17T16:00:00.000Z');
  assert.equal(day.until, '2026-11-18T15:59:59.999Z');
  const zoned = parseRange({ since: '2026-11-18T10:00:00+08:00', timezone: TZ });
  assert.equal(zoned.since, '2026-11-18T02:00:00.000Z');
});

test('D83 local-day starts converge across spring and fall DST transitions', () => {
  const cases = [
    ['America/Santiago', '2026-04-05', '2026-04-05T04:00:00.000Z'],
    ['America/Santiago', '2026-09-06', '2026-09-06T04:00:00.000Z'],
    ['America/New_York', '2026-03-08', '2026-03-08T05:00:00.000Z'],
    ['America/New_York', '2026-11-01', '2026-11-01T04:00:00.000Z'],
  ];
  for (const [timezone, day, expected] of cases) {
    const start = startOfLocalDay(new Date(`${day}T12:00:00.000Z`), timezone);
    assert.equal(start, expected, `${timezone} ${day}`);
    assert.equal(localDayKey(start, timezone), day);
    if (timezone === 'America/Santiago' && day === '2026-09-06') {
      invalid(() => parseRange({ since: day, timezone }), 'Santiago skipped local midnight');
      continue;
    }
    const range = parseRange({ since: day, until: day, timezone });
    assert.equal(range.since, expected);
    assert.equal(localDayKey(range.until, timezone), day);
    const hours = timezone === 'America/New_York' && day === '2026-03-08' ? 23 : day === '2026-11-01' ? 25 : 24;
    assert.equal(Date.parse(range.until) - Date.parse(range.since) + 1, hours * 3600000);
  }
  const shanghai = parseRange({ since: '2026-11-18', until: '2026-11-18', timezone: TZ });
  assert.equal(shanghai.since, '2026-11-17T16:00:00.000Z');
  assert.equal(shanghai.until, '2026-11-18T15:59:59.999Z');
});

test('D149 Nd walks local calendar days across a DST fall-back', () => {
  const range = parseRange({
    range: '2d', timezone: 'America/New_York', now: '2026-11-01T23:30:00-05:00',
  });
  assert.equal(range.since, '2026-10-31T04:00:00.000Z', 'the window starts at local Oct 31, not a fixed 48-hour subtraction');
});

test('D36 CLI rejects invalid range input with a non-zero exit and range error', () => {
  const { dbPath, env, cleanup } = makeTempHome();
  try {
    runCli(['init', '--json', '--db', dbPath], { env });
    for (const args of [
      ['report', 'source', '--range', '999999999999999999999d'],
      ['report', 'source', '--range', '01d'],
      ['report', 'source', '--since', '2026-02-30'],
      ['query', '--until', 'not-a-date'],
    ]) {
      const result = runCli([...args, '--db', dbPath], { env });
      assert.equal(result.status, 1, `${args.join(' ')} must exit 1`);
      assert.match(`${result.stderr}${result.stdout}`, /invalid range/i);
    }
  } finally {
    cleanup();
  }
});
