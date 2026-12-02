// ARCH-03: the per-file loop every line-oriented adapter was copying by hand.
//
// The order is the contract, not a configuration surface: detect a replacement
// (size/identity/head, then the boundary anchor), skip an unchanged file, rewind
// on rotation or a grammar upgrade, read the tail through `readLineTail`, keep a
// failed file on its previous cursor, then parse and resolve identity. Those
// steps used to live in seven near-identical loops; a fix to any one of them
// reached only the copy that happened to be edited. Step Code's rotation bug
// (DATA-01) was exactly that: a hand-edited fork of this sequence.
//
// Only two things genuinely differ per source, so only two are injected:
// `parse` turns text into rows/session header, and `readIdentity` resolves who
// wrote those rows. Everything else stays fixed here.

import { createSnapshotGuard, hasFileTracking, isReplacement, readBoundaryAnchor } from '../file-state.mjs';
import { readLineTail } from './tail.mjs';

/**
 * Walk `files` against the previous cursor entries and return the new rows and
 * cursor entries.
 *
 * @param {Array<{relPath: string, path: string, size: number, head: string, identity: string, mtimeMs: number, ctimeMs: number}>} files
 * @param {Record<string, object>} prevFiles cursor entries keyed by relPath
 * @param {{
 *   parse: (text: string, options: { lineNo: number }) => {
 *     events: object[], session?: {sessionId?: string|null, cwd?: string|null},
 *     badLines?: number, skipped?: number, lineNo: number,
 *     assistantMessages?: number, missingUsage?: number,
 *   },
 *   readIdentity: (parsed: object, context: { file: object, prev: object|null }) => object|Promise<object>,
 *   staleParser?: boolean,
 * }} options
 */
export async function scanLineFiles(files, prevFiles, { parse, readIdentity, staleParser = false } = {}) {
  if (typeof parse !== 'function') throw new Error('scanLineFiles requires parse');
  if (typeof readIdentity !== 'function') throw new Error('scanLineFiles requires readIdentity');

  const nextFiles = {};
  const events = [];
  const rotatedFiles = [];
  const errors = [];
  const snapshots = [];
  const unreadable = new Set();
  let bytesRead = 0;
  let badLines = 0;
  let skipped = 0;
  let assistantMessages = 0;
  let missingUsage = 0;

  for (const file of files) {
    const prev = prevFiles[file.relPath];
    let rotated = isReplacement(prev, file);
    if (!rotated && prev?.anchor && prev.offset > 0) {
      try {
        rotated = await readBoundaryAnchor(file.path, prev.offset) !== prev.anchor;
      } catch (error) {
        errors.push(`${file.relPath}: ${error?.message ?? error}`);
        unreadable.add(file.relPath);
        nextFiles[file.relPath] = { ...prev };
        continue;
      }
    }
    // A grammar upgrade re-reads every file from zero, so the "unchanged"
    // shortcut must not apply until the version has advanced.
    const unchanged = !staleParser && hasFileTracking(prev) && !rotated && prev.head === file.head && prev.identity === file.identity
      && prev.size === file.size && prev.mtimeMs === file.mtimeMs && prev.ctimeMs === file.ctimeMs && prev.offset === file.size;
    if (unchanged) {
      nextFiles[file.relPath] = { ...prev };
      continue;
    }
    const rewind = rotated || staleParser;
    const offset = rewind ? 0 : (prev?.offset ?? 0);
    const baseState = rewind ? { lines: 0, sessionId: null, cwd: null } : (prev ?? { lines: 0 });
    let tail;
    try {
      tail = await readLineTail(file, offset, { fallbackAnchor: rewind ? null : (prev?.anchor ?? null) });
    } catch (error) {
      errors.push(`${file.relPath}: ${error?.message ?? error}`);
      unreadable.add(file.relPath);
      nextFiles[file.relPath] = prev
        ? { ...prev }
        : { ...baseState, offset: 0, size: file.size, mtimeMs: file.mtimeMs, ctimeMs: file.ctimeMs, identity: file.identity, head: file.head, anchor: null };
      continue;
    }
    const { snapshot, consumable, nextOffset, anchor } = tail;
    bytesRead += tail.bytesRead;
    snapshots.push({ file, snapshot });
    if (rotated) rotatedFiles.push(file.relPath);
    if (!consumable) {
      nextFiles[file.relPath] = {
        ...baseState, offset: nextOffset, size: snapshot.stat.size, mtimeMs: snapshot.stat.mtimeMs, ctimeMs: snapshot.stat.ctimeMs,
        identity: snapshot.identity, head: snapshot.head, anchor,
      };
      continue;
    }

    const parsed = parse(consumable, { lineNo: rewind ? 0 : (prev?.lines ?? 0) });
    badLines += parsed.badLines ?? 0;
    skipped += parsed.skipped ?? 0;
    assistantMessages += parsed.assistantMessages ?? 0;
    missingUsage += parsed.missingUsage ?? 0;
    // A rewind reads from offset 0, so the session header is inside this chunk.
    // Reusing the previous identity after a rewind is what made Step Code lose
    // its `cwd` permanently (DATA-01): the first read after the rewrite must
    // resolve identity again.
    const identity = !rewind && prev?.sessionId
      ? { sessionId: prev.sessionId, cwd: prev.cwd ?? null }
      : await readIdentity(parsed, { file, prev: prev ?? null });
    for (const event of parsed.events) events.push({ ...event, ...identity, relPath: file.relPath });
    nextFiles[file.relPath] = {
      offset: nextOffset,
      size: snapshot.stat.size,
      mtimeMs: snapshot.stat.mtimeMs,
      ctimeMs: snapshot.stat.ctimeMs,
      identity: snapshot.identity,
      head: snapshot.head,
      anchor,
      lines: parsed.lineNo,
      ...identity,
    };
  }

  return {
    events,
    nextFiles,
    rotatedFiles,
    errors,
    snapshots,
    guard: createSnapshotGuard(snapshots),
    unreadable,
    bytesRead,
    badLines,
    skipped,
    assistantMessages,
    missingUsage,
  };
}
