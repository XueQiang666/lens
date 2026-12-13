// CLI argument parsing, kept out of cli.mjs so the rules have exactly one home
// and can be tested without spawning a process (importing cli.mjs runs main()).
//
// Two defects share this file:
//   D53 — `--apply=true` used to arrive as the string "true", so `flags.apply === true`
//         failed and `backup restore --apply=true` silently ran a dry-run and exited 0.
//   D66 — the parser decided "does this flag take a value?" from the `--` prefix alone,
//         so every boolean flag ate the next token: `report --json cost` became
//         `flags.json = "cost"` with an empty positional list, and the report kind was lost.
//   D102 — an unknown flag was accepted and ignored, so `--dryrun` (a typo for
//         `--dry-run`) quietly did nothing instead of failing.
//
// The fix for all three is one declaration per command: which flags exist, and which
// of them are boolean. Parsing then consumes exactly what the declaration says.

export class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CliUsageError';
  }
}

// Boolean flags carry no value. One whitelist serves both the `--key=value` form and
// the space form, so there is never a second truthiness rule for the same flag.
export const BOOLEAN_FLAGS = new Set([
  'apply',
  'allow-remote-llm',
  'audit',
  'confirm',
  'dry-run',
  'json',
  'list',
  'llm',
  'no-collect',
  'no-price-seed',
  'rebuild',
  'rescan',
  'rows',
]);

// Flags shared by every command that opens the database or writes output.
const GLOBAL_FLAGS = ['config', 'db', 'json'];
// Filters read by buildFilters()/buildActivityFilter() in src/report/engine.mjs.
const FILTER_FLAGS = ['source', 'model', 'provider', 'project', 'session', 'agent', 'status', 'stop-reason', 'quality', 'timing-quality', 'range', 'since', 'until'];
// Paging/search flags read by buildQuery() and the credit ledger.
const PAGE_FLAGS = ['limit', 'rows', 'search', 'sort', 'order'];
// Turn-level ledger selectors read by src/credits/ledger.mjs.
const LEDGER_FLAGS = ['credit-unit', 'turn', 'cursor'];

// Every command declares its accepted flags. A flag that is not listed here is an
// error (D102), so the declaration is also the documentation of the CLI surface.
// Keep this in sync with what the command and the modules it calls actually read —
// a flag listed here but never read is a silent no-op, which is the bug we are fixing.
export const COMMAND_FLAGS = new Map([
  ['init', new Set([...GLOBAL_FLAGS, 'no-price-seed', 'price-catalog'])],
  ['ingest', new Set([...GLOBAL_FLAGS, 'source', 'rebuild'])],
  ['query', new Set([...GLOBAL_FLAGS, ...FILTER_FLAGS, ...PAGE_FLAGS])],
  ['report', new Set([...GLOBAL_FLAGS, ...FILTER_FLAGS, ...PAGE_FLAGS, ...LEDGER_FLAGS, 'kind', 'out', 'format'])],
  ['digest', new Set([...GLOBAL_FLAGS, 'week', 'out', 'limit'])],
  ['recap', new Set([...GLOBAL_FLAGS, 'days', 'no-collect', 'rescan', 'llm', 'allow-remote-llm', 'model', 'ollama', 'out', 'actor', 'note'])],
  ['alerts', new Set([...GLOBAL_FLAGS, 'kind', 'limit', 'since'])],
  ['price', new Set([...GLOBAL_FLAGS, 'file', 'input', 'output', 'version', 'confidence', 'aliases', 'source', 'provider', 'currency', 'unit', 'cache-read', 'cache-write', 'reasoning', 'source-url', 'fetched-at', 'note'])],
  ['accounts', new Set([...GLOBAL_FLAGS, 'out', 'confirm'])],
  ['project', new Set([...GLOBAL_FLAGS, 'audit'])],
  ['status', new Set(GLOBAL_FLAGS)],
  ['serve', new Set([...GLOBAL_FLAGS, 'port', 'buffer', 'source', 'interval', 'idle-interval'])],
  ['mcp', new Set(['config', 'port'])],
  ['backup', new Set([...GLOBAL_FLAGS, 'dir', 'from', 'apply', 'dry-run', 'list', 'keep', 'out', 'since', 'device', 'in', 'passphrase-file', 'expect', 'repo', 'branch', 'staging', 'interval'])],
  ['help', new Set()],
]);

// Only an explicit true/false is accepted for a boolean flag. Anything else used to
// keep its string form and inherit whatever truthiness the caller applied, which is
// how `--apply=yes` reached a restore that then decided on its own whether to run.
export function coerceFlagValue(key, value) {
  if (!BOOLEAN_FLAGS.has(key) || typeof value !== 'string') return value;
  const lowered = value.trim().toLowerCase();
  if (lowered === 'true') return true;
  if (lowered === 'false') return false;
  throw new CliUsageError(`--${key} expects true or false, got ${JSON.stringify(value)}`);
}

// A dashed or cased typo (`--dryrun` for `--dry-run`) is the most likely mistake, and
// naming the intended flag turns a dead end into a one-character fix.
function suggestFlag(key, spec) {
  const normalized = key.replaceAll('-', '').toLowerCase();
  const matches = [...spec].filter((name) => name.replaceAll('-', '').toLowerCase() === normalized);
  return matches.length === 1 ? matches[0] : null;
}

function unknownFlag(command, key, spec) {
  const suggestion = suggestFlag(key, spec);
  const hint = suggestion ? `; did you mean --${suggestion}?` : '';
  return new CliUsageError(`unknown flag --${key} for lens ${command}${hint}`);
}

export function parseArgs(argv) {
  const [command = 'help', ...rest] = argv;
  // An unknown command is reported by main() with the command list; validating its
  // flags here would replace that message with a confusing flag error.
  const spec = COMMAND_FLAGS.get(command) ?? null;
  const flags = {};
  const positional = [];

  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    // `--help` works after a command too; it is not a per-command flag.
    if (token === '--help' || token === '-h') {
      flags.help = true;
      continue;
    }
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    // `--key=value` is accepted alongside `--key value`; generated hook commands
    // (dsh) use the equals form and the parser must read the same shape they write.
    const eq = token.indexOf('=');
    const key = eq === -1 ? token.slice(2) : token.slice(2, eq);
    if (spec && !spec.has(key)) throw unknownFlag(command, key, spec);
    if (BOOLEAN_FLAGS.has(key)) {
      flags[key] = eq === -1 ? true : coerceFlagValue(key, token.slice(eq + 1));
      continue;
    }
    if (eq !== -1) {
      flags[key] = token.slice(eq + 1);
      continue;
    }
    const next = rest[index + 1];
    // A missing value is a usage error, not an empty string: `--limit --json` used to
    // make `limit` the string "--json" and lose the flag that followed.
    if (next === undefined || next.startsWith('--')) {
      throw new CliUsageError(`--${key} expects a value (lens ${command} --${key} <value>)`);
    }
    flags[key] = next;
    index += 1;
  }

  return { command, flags, positional };
}
