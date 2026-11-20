// One transcript row -> one typed event. Both the on-the-fly reader (extract)
// and the incremental collector (store) go through this so the two calibers
// cannot drift.

export const EDIT_TOOLS = new Set(['Edit', 'Write']);

export const TODO_RE = /(先不做|先不急|待办|下次|回头|todo|待定|挂起|留到|改天|再看看|稍后|先留着)/i;

// User-role rows are not all typed input: Qoder injects context as
// origin=human too (system reminders, skill loading headers). A message that
// merely quotes an attachment or the [@skill] picker is still real input.
const INJECTED_PREFIX = /^(<|Base directory for this skill)/;
const INJECTED_TEXT = /system-reminder/;

export function isInjectedText(text) {
  const head = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!head) return true;
  return INJECTED_PREFIX.test(head) || INJECTED_TEXT.test(head);
}

export function clipText(value, limit = 220) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);
}

function textOf(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((block) => block?.type === 'text').map((block) => block.text ?? '').join('');
}

function stampOf(row) {
  const ts = row?.timestamp ? Date.parse(row.timestamp) : NaN;
  return Number.isFinite(ts) ? ts : null;
}

export function parseTranscriptRow(row) {
  if (row.type === 'workspace-directories' && Array.isArray(row.directories) && row.directories.length) {
    return { kind: 'workspace', path: row.directories[0] };
  }
  if (row.type === 'runtime-config' && row.model) {
    return { kind: 'runtime', model: row.model };
  }
  const ts = stampOf(row);
  if (row.type === 'user' && row.origin?.kind === 'human') {
    const raw = textOf(row.message);
    if (!raw.trim()) return { kind: 'other' };
    return { kind: 'human', ts, text: clipText(raw), clean: !isInjectedText(raw) };
  }
  if (row.type === 'assistant' && Array.isArray(row.message.content)) {
    const tools = [];
    for (const block of row.message.content) {
      if (block?.type !== 'tool_use') continue;
      tools.push({ name: block.name ?? 'unknown', filePath: block.input?.file_path ?? null });
    }
    if (tools.length) return { kind: 'tools', ts, tools };
  }
  return { kind: 'other' };
}