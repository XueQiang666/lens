import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { BOOLEAN_FLAGS, COMMAND_FLAGS, CliUsageError, parseArgs } from '../src/cli-args.mjs';
import { makeTempHome, runCli } from './helpers.mjs';

// D66: the parser used to decide "does this flag take a value?" from the `--`
// prefix alone, so every boolean flag ate the token after it. `report --json cost`
// became `flags.json = "cost"` with an empty positional list and the report kind
// was lost — the command then ran a default report and printed JSON.
test('D66 a boolean flag does not swallow the positional after it', () => {
  const { flags, positional } = parseArgs(['report', '--json', 'cost']);
  assert.equal(flags.json, true);
  assert.deepEqual(positional, ['cost'], 'cost is the report kind, not the value of --json');
});

// D53/D66: the whitelist is what makes `--json=false` a real false rather than the
// string "false", which is truthy and silently kept the JSON output on.
test('D66 --json=false is false, not the string "false"', () => {
  const { flags } = parseArgs(['report', '--json=false', 'cost']);
  assert.equal(flags.json, false);
  assert.equal(BOOLEAN_FLAGS.has('json'), true);
});

// D53/D66: an explicit false must survive, and a boolean flag never takes a
// separate token as its value — `--apply true` leaves `true` as a positional,
// because consuming it is exactly the bug this card removes.
test('D66 boolean flags only take their value from the equals form', () => {
  for (const argv of [['backup', 'restore', '--apply=true'], ['backup', 'restore', '--apply=false']]) {
    const { flags, positional } = parseArgs(argv);
    assert.equal(typeof flags.apply, 'boolean', argv.join(' '));
    assert.deepEqual(positional, ['restore'], argv.join(' '));
  }
  const spaced = parseArgs(['backup', 'restore', '--apply', 'true']);
  assert.equal(spaced.flags.apply, true, 'a bare --apply is true');
  assert.deepEqual(spaced.positional, ['restore', 'true'], 'the value after a boolean stays positional');
});

// A boolean flag followed by a value flag must not treat that flag as its value.
test('D66 a boolean flag never consumes the following flag', () => {
  const { flags, positional } = parseArgs(['query', '--rows', '--limit', '5']);
  assert.equal(flags.rows, true);
  assert.equal(flags.limit, '5');
  assert.deepEqual(positional, []);
});

// D102: an unknown flag was accepted and ignored, so `--dryrun` (a typo for
// `--dry-run`) quietly did nothing while the command reported success.
test('D102 an unknown flag is a usage error, not a silent no-op', () => {
  assert.throws(() => parseArgs(['query', '--dryrun']), (error) => {
    assert.equal(error instanceof CliUsageError, true);
    assert.match(error.message, /unknown flag --dryrun for lens query/);
    return true;
  });
});

// A dashed or cased typo is the most likely mistake; naming the intended flag
// turns a dead end into a one-character fix.
test('D102 a near-miss flag name suggests the intended one', () => {
  assert.throws(() => parseArgs(['backup', '--dryrun']), /did you mean --dry-run\?/);
  assert.throws(() => parseArgs(['query', '--StopReason', 'x']), /did you mean --stop-reason\?/);
});

// A missing value used to become the empty-ish string "--json" and lose the flag
// that followed; it is a usage error now.
test('D102 a value flag without a value fails instead of eating the next flag', () => {
  for (const argv of [['query', '--limit'], ['query', '--limit', '--json']]) {
    assert.throws(() => parseArgs(argv), /--limit expects a value \(lens query --limit <value>\)/, argv.join(' '));
  }
});

// An unparsable boolean must not fall through to the old truthiness: `--apply=yes`
// used to reach a restore that then decided on its own whether to run.
test('D102 a boolean flag rejects a value that is not true or false', () => {
  assert.throws(() => parseArgs(['backup', '--apply=yes']), /--apply expects true or false, got "yes"/);
  assert.throws(() => parseArgs(['report', '--rows=1']), /--rows expects true or false, got "1"/);
});

// An unknown command keeps main()'s message with the command list; validating its
// flags here would replace that with a confusing flag error.
test('D102 an unknown command is not reported as a flag error', () => {
  const { command, flags } = parseArgs(['nosuchcommand', '--whatever', 'x']);
  assert.equal(command, 'nosuchcommand');
  assert.equal(flags.whatever, 'x');
});

// The declaration is the documentation of the CLI surface: every command the CLI
// dispatches must have an entry, and every entry must be a real Set.
test('D102 every command declares its flags', () => {
  for (const command of COMMAND_FLAGS.keys()) {
    assert.equal(COMMAND_FLAGS.get(command) instanceof Set, true, command);
  }
  for (const command of ['init', 'ingest', 'query', 'report', 'digest', 'recap', 'alerts', 'price', 'accounts', 'project', 'status', 'serve', 'mcp', 'backup', 'help']) {
    assert.equal(COMMAND_FLAGS.has(command), true, `${command} must be declared`);
  }
});

// Per-command regression table: the flag surface each command actually reads, in
// the syntax the tests and verify scripts use. A new flag must be added to both
// the declaration and this table, which is the point — one place per command.
const COMMAND_CASES = [
  { command: 'init', flags: { config: 'c.json', db: 'd.db', json: true, 'no-price-seed': true, 'price-catalog': 'p.json' } },
  { command: 'ingest', flags: { config: 'c.json', db: 'd.db', json: true, source: 'qoder', rebuild: true } },
  { command: 'query', flags: { db: 'd.db', json: true, source: 'qoder', range: '7d', limit: '5', project: 'p', rows: true, session: 's' } },
  { command: 'report', flags: { config: 'c.json', db: 'd.db', format: 'md', json: true, out: 'o.md', range: 'all', rows: true, limit: '10', kind: 'cost' } },
  { command: 'digest', flags: { db: 'd.db', json: true, out: 'o.md', week: '2026-11-23' } },
  { command: 'recap', flags: { db: 'd.db', json: true, days: '3', 'no-collect': true, rescan: true, llm: true, model: 'm', out: 'o.md' } },
  { command: 'alerts', flags: { db: 'd.db', json: true, kind: 'k', limit: '5', since: '2026-11-01' } },
  { command: 'price', flags: { db: 'd.db', json: true, input: '1', output: '2', version: 'v1', currency: 'CNY' } },
  { command: 'accounts', flags: { db: 'd.db', json: true, out: 'o.json', confirm: true } },
  { command: 'project', flags: { db: 'd.db', json: true, audit: true } },
  { command: 'status', flags: { db: 'd.db', json: true } },
  { command: 'serve', flags: { config: 'c.json', db: 'd.db', json: true, port: '1234', buffer: '10' } },
  { command: 'mcp', flags: { config: 'c.json', port: '1234' } },
  { command: 'backup', flags: { db: 'd.db', dir: 'b', json: true, keep: '3', list: true } },
];

test('D66 every command parses its declared flags', () => {
  for (const { command, flags: expected } of COMMAND_CASES) {
    const argv = [command];
    for (const [key, value] of Object.entries(expected)) {
      if (value === true) argv.push(`--${key}`);
      else argv.push(`--${key}=${value}`);
    }
    const parsed = parseArgs(argv);
    assert.deepEqual(parsed.flags, expected, `${command}: ${argv.join(' ')}`);
    assert.equal(COMMAND_FLAGS.has(command), true, `${command} must be declared`);
  }
});

// Every declared flag must survive a round trip: a flag the declaration accepts but
// the parser drops would be a silent no-op with a clean exit.
test('D66 every declared flag round-trips through the parser', () => {
  for (const [command, spec] of COMMAND_FLAGS) {
    for (const key of spec) {
      const argv = BOOLEAN_FLAGS.has(key) ? [command, `--${key}`] : [command, `--${key}=v`];
      const { flags } = parseArgs(argv);
      assert.equal(Object.hasOwn(flags, key), true, `${command} --${key} was dropped`);
      assert.equal(flags[key], BOOLEAN_FLAGS.has(key) ? true : 'v', `${command} --${key}`);
    }
  }
});

// End-to-end: the positional actually reaches the command, so the report kind is
// the one the operator named.
test('D66 report --json cost runs the cost report, not a default one', () => {
  const { dir, env, cleanup } = makeTempHome();
  try {
    const init = runCli(['init', '--json'], { env });
    assert.equal(init.status, 0, init.stderr);
    const run = runCli(['report', '--json', 'cost', '--db', `${dir}/lens.db`], { env });
    assert.equal(run.status, 0, run.stderr);
    const payload = JSON.parse(run.stdout);
    assert.equal(payload.kind, 'cost', 'cost must be read as the report kind');
  } finally {
    cleanup();
  }
});

// End-to-end: --json=false must print text, not JSON.
test('D66 --json=false suppresses JSON output', () => {
  const { dir, env, cleanup } = makeTempHome();
  try {
    assert.equal(runCli(['init', '--json'], { env }).status, 0);
    const run = runCli(['report', 'source', '--json=false', '--db', `${dir}/lens.db`], { env });
    assert.equal(run.status, 0, run.stderr);
    assert.throws(() => JSON.parse(run.stdout), 'text output must not parse as JSON');
    assert.doesNotMatch(run.stdout, /^\{/, 'the text renderer was used');
  } finally {
    cleanup();
  }
});

// End-to-end: the exit code is what scripts and the desktop shell read.
test('D102 an unknown flag exits non-zero with one line on stderr', () => {
  const { env, cleanup } = makeTempHome();
  try {
    const run = runCli(['query', '--dryrun'], { env });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /unknown flag --dryrun for lens query/);
    assert.doesNotMatch(run.stderr, /\n\s+at /, 'a usage error must not print a stack');
    assert.equal(run.stdout, '');
  } finally {
    cleanup();
  }
});

test('D102 a missing flag value exits non-zero instead of running with a wrong value', () => {
  const { env, cleanup } = makeTempHome();
  try {
    const run = runCli(['query', '--limit'], { env });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /--limit expects a value/);
  } finally {
    cleanup();
  }
});

test('A10 CLI help and dispatch are generated from one command registry', () => {
  const source = readFileSync(new URL('../src/cli.mjs', import.meta.url), 'utf8');
  assert.match(source, /const commandRegistry = new Map/);
  assert.match(source, /await entry\.run\(flags, positional\)/);
  assert.doesNotMatch(source, /switch \(command\)/);
  assert.doesNotMatch(source, /const COMMANDS\b/);
});

test('D102 --help after a command prints help and runs nothing', () => {
  const { env, cleanup } = makeTempHome();
  try {
    const run = runCli(['report', '--help'], { env });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /lens — cross-agent usage collector/);
  } finally {
    cleanup();
  }
});
