import { readBoundaryAnchor } from './file-state.mjs';

export function linePrefix(input) {
  if (Buffer.isBuffer(input)) {
    const end = input.lastIndexOf(0x0a);
    const bytes = end >= 0 ? end + 1 : 0;
    return { text: input.subarray(0, bytes).toString('utf8'), bytes };
  }
  const text = String(input ?? '');
  const end = text.lastIndexOf('\n');
  const complete = end >= 0 ? text.slice(0, end + 1) : '';
  return { text: complete, bytes: Buffer.byteLength(complete, 'utf8') };
}

export function nextLineOffset(offset, prefix) {
  return offset + prefix.bytes;
}

export async function readLineAnchor(filePath, offset, { fallback = null, allowZero = false } = {}) {
  if (offset <= 0 && !allowZero) return fallback;
  return readBoundaryAnchor(filePath, offset);
}
