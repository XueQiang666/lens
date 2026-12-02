import { assertFileSnapshot, readFileSnapshot } from '../file-state.mjs';
import { linePrefix, nextLineOffset, readLineAnchor } from '../line-source.mjs';

/**
 * Read one file's unread tail and stop at the last complete line.
 *
 * This helper owns the part that must not be duplicated: read a snapshot, cut
 * it at the last newline, derive the boundary anchor, and re-assert the
 * snapshot because the anchor read re-opens the file. The per-file order around
 * it — rotation, unchanged, rewind, error cursor — lives in
 * `scan-line-files.mjs`; only parsing and identity are injected per source.
 *
 * Returns the snapshot rather than hiding it: every caller records it in its own
 * snapshot guard and later re-validates the whole run before commit.
 *
 * The cut is taken on the raw buffer, not on a decoded string: a newline byte
 * cannot occur inside a UTF-8 multibyte sequence, so the last newline is also a
 * safe byte boundary for the next read even if the producer is mid-character.
 *
 * Throws instead of returning a partial result. A caller that cannot read a file
 * must record a per-file error and keep the previous cursor; handing back half a
 * tail would silently commit a cursor past bytes nobody parsed.
 */
export async function readLineTail(file, offset, {
  fallbackAnchor = null,
  allowZeroAnchor = false,
} = {}) {
  const snapshot = await readFileSnapshot(file, offset);
  const prefix = linePrefix(snapshot.buffer);
  const nextOffset = nextLineOffset(offset, prefix);
  const anchor = await readLineAnchor(file.path, nextOffset, {
    fallback: fallbackAnchor,
    allowZero: allowZeroAnchor,
  });
  // readLineAnchor opens the file a second time, so the snapshot taken above is
  // no longer proof of what is on disk. Re-assert before the caller can commit
  // the cursor we just computed.
  assertFileSnapshot(file, snapshot);
  return { snapshot, consumable: prefix.text, nextOffset, anchor, bytesRead: snapshot.bytesRead };
}
