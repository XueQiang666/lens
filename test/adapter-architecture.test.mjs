import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

// These rules exist because the same two mistakes kept coming back in review:
// an adapter reading a session log with a bare fs call (no identity check, no
// snapshot, silent torn read) and an adapter deriving a line cursor by hand
// instead of going through the shared tail helper. Both are invisible in a
// green test suite until the day they aren't.
const ADAPTER_DIR = join(import.meta.dirname, '..', 'src', 'adapters');

function adapterFiles() {
  const out = [];
  for (const entry of readdirSync(ADAPTER_DIR, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.mjs')) out.push(entry.name);
    if (entry.isDirectory()) {
      for (const name of readdirSync(join(ADAPTER_DIR, entry.name))) {
        if (name.endsWith('.mjs')) out.push(`${entry.name}/${name}`);
      }
    }
  }
  return out.sort();
}

const read = (name) => readFileSync(join(ADAPTER_DIR, name), 'utf8');

// A rule about code must not fire on a comment that documents the pattern it
// bans — several of these comments quote the banned shape verbatim.
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

// Sidecar metadata read beside a session log: it names the log or describes it,
// and it is small, written once, and never appended to while we read. That is a
// different problem from tailing a log that grows under us, which is why these
// three are allowed to stay raw.
const RAW_READ_ALLOWED = new Map([
  ['codearts.mjs', 'meta.json sidecar beside a session directory'],
  ['doubaowork.mjs', 'assignment sidecar that names the session log'],
  ['minimax.mjs', 'manifest.json sidecar that carries the session id'],
]);

test('no adapter reads a session log outside readFileSnapshot', () => {
  // Match the identifier anywhere in the module, not just at a call site: an
  // aliased import (`readFileSync as slurp`) reads just as raw as a direct one.
  const raw = adapterFiles().filter((name) => /\b(?:readFileSync|readFile|createReadStream)\b/.test(stripComments(read(name))));
  const unexpected = raw.filter((name) => !RAW_READ_ALLOWED.has(name));
  const stale = [...RAW_READ_ALLOWED.keys()].filter((name) => !raw.includes(name));
  assert.deepEqual(unexpected, [], `direct file read outside the allowlist: ${unexpected.join(', ')} — a session log must go through readFileSnapshot(); if this really is sidecar metadata, add it to RAW_READ_ALLOWED with the reason`);
  assert.deepEqual(stale, [], `allowlisted for a raw read but no longer reads one: ${stale.join(', ')} — drop the entry so the ratchet stays honest`);
});

test('only the tail helper derives a line cursor', () => {
  // Task 6a collapsed six verbatim copies of "cut at the last newline, then
  // anchor" into one helper. Re-deriving it inline is how that duplication came
  // back last time, so the primitives stay private to the helper.
  const allowed = new Set(['line-source.mjs', 'file-incremental/tail.mjs']);
  const offenders = adapterFiles().filter((name) => !allowed.has(name)
    && /(?:linePrefix|nextLineOffset)\s*\(/.test(stripComments(read(name))));
  assert.deepEqual(offenders, [], `${offenders.join(', ')} derives a line cursor by hand — use readLineTail() from file-incremental/tail.mjs`);
});

test('a snapshot only enters the guard list after it was re-asserted', () => {
  // The anchor read opens the file a second time, so a snapshot taken before it
  // no longer proves what is on disk. Either the helper re-asserted it or the
  // adapter did; pushing without one of those commits a cursor past bytes
  // nobody parsed.
  const offenders = adapterFiles().filter((name) => {
    const text = stripComments(read(name));
    return text.includes('snapshots.push(')
      && !/assertFileSnapshot\s*\(/.test(text)
      && !/readLineTail\s*\(/.test(text);
  });
  assert.deepEqual(offenders, [], `${offenders.join(', ')} pushes a snapshot without re-asserting it — call assertFileSnapshot() after the anchor read, or read the tail through readLineTail()`);
});

test('parser versions are compared through needsParserUpgrade', () => {
  // Five spellings of the same comparison used to coexist, so the same cursor
  // shape was stale in one adapter and current in another.
  const offenders = adapterFiles().filter((name) => /parserVersion\s*(\?\?|!==|===|[<>])/.test(stripComments(read(name))));
  assert.deepEqual(offenders, [], `${offenders.join(', ')} compares parserVersion by hand — use needsParserUpgrade() so the floor stays a per-source fact in one place`);
});

test('a module that stores a parser version also takes part in the contract', () => {
  // qoder-credits used to write `parserVersion: 1` into every cursor and never
  // read it back, so a parser change silently kept every historical row on the
  // old shape. Writing the field without importing the read side is the exact
  // signature of that bug, and it is cheap to spot.
  const offenders = adapterFiles().filter((name) => {
    const text = stripComments(read(name));
    return /parserVersion/.test(text) && !/needsParserUpgrade/.test(text);
  });
  assert.deepEqual(offenders, [], `${offenders.join(', ')} stores a parser version but never compares one — import needsParserUpgrade() so the field is load-bearing on both sides`);
});
