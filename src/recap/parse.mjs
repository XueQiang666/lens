// One transcript row -> one typed event. Both the on-the-fly reader (extract)
// and the incremental collector (store) go through this so the two calibers
// cannot drift.

import { createHash } from 'node:crypto';

export const EDIT_TOOLS = new Set(['Edit', 'Write']);

export const TODO_RE = /(?:待办|todo|先不做|先不急|挂起|待定|(?:回头|稍后|改天|留到|先留着|下次).{0,16}(?:做|改|修|补|写|跑|验证|检查|处理|推进|实现|上线|发布|测试|review))/i;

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

export function isSubagentPrompt(text) {
  return /^你是.{0,40}(子代理|代理)/.test(String(text ?? '').trim());
}

export function clipText(value, limit = 220) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);
}

export function todoCandidate(text, ts, textHash = null) {
  const value = String(text ?? '');
  if (!TODO_RE.test(value)) return null;
  return {
    ts,
    quote: clipText(value, 60),
    textHash: textHash ?? createHash('sha256').update(value).digest('hex'),
  };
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
    return { kind: 'human', ts, text: clipText(raw), clean: !isInjectedText(raw), textHash: createHash('sha256').update(raw).digest('hex') };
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