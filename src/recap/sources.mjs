import { clipText, isInjectedText, todoCandidate } from './parse.mjs';

const EDIT_NAMES = new Set(['edit', 'write', 'edit_file', 'write_file', 'apply_patch']);

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((block) => block?.type === 'text').map((block) => block.text ?? '').join('');
}

function filePathOf(name, args) {
  let value = args;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return null; }
  }
  const values = Array.isArray(value) ? value : [value];
  for (const value of values) {
    if (!value || typeof value !== 'object') continue;
    for (const key of ['file_path', 'path', 'filePath', 'filename']) {
      if (typeof value[key] === 'string') return value[key];
    }
  }
  return null;
}

function sourceKind(value) {
  if (typeof value === 'string') return value;
  return value?.kind ?? null;
}

export function parseSourceRecords(source, input, prevState = null) {
  if (source !== 'dsh' && source !== 'raccoon') throw new Error(`unsupported recap source: ${source}`);
  const records = typeof input === 'string' ? input.split('\n') : (input ?? []);
  const previous = prevState && typeof prevState === 'object' ? prevState : {};
  const facts = {
    sessionId: previous.sessionId ?? null,
    projectPath: previous.projectPath ?? null,
    projectSlug: previous.projectSlug ?? null,
    model: previous.model ?? null,
    subagent: Boolean(previous.subagent),
    human: [],
    tools: [],
    todos: [],
    firstTs: null,
    lastTs: null,
  };
  let badLines = 0;
  for (const raw of records) {
    if (typeof raw === 'string' && !raw.trim()) continue;
    let record;
    try {
      record = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {
      badLines += 1;
      continue;
    }
    if (!record || typeof record.type !== 'string') {
      badLines += 1;
      continue;
    }
    const data = record.data ?? {};
    if (record.type === 'session') {
      facts.sessionId = record.id ?? facts.sessionId;
      facts.projectPath = record.cwd ?? facts.projectPath;
      if (source === 'raccoon' && record.origin === 'subagent') facts.subagent = true;
      continue;
    }
    if (record.type === 'subagent/descriptor') {
      facts.subagent = true;
      continue;
    }
    if (record.type === 'model/selection' || record.type === 'request/header') {
      const config = record.type === 'request/header' ? data.header?.config : data;
      facts.model = config?.model ?? facts.model;
      continue;
    }
    const ts = Number(record.time);
    if (!Number.isFinite(ts)) continue;
    if (record.type === 'user/message' && sourceKind(data.source) === 'user') {
      const rawText = textOf(data.content);
      const text = clipText(rawText);
      if (!text) continue;
      const clean = !isInjectedText(text);
      facts.human.push({ ts, text, clean });
      const todo = clean ? todoCandidate(rawText, ts) : null;
      if (todo) facts.todos.push(todo);
    } else if (record.type === 'tool/call') {
      const name = String(data.name ?? 'unknown');
      const filePath = filePathOf(name, data.arguments);
      facts.tools.push({ name, filePath: EDIT_NAMES.has(name.toLowerCase()) ? filePath : null, ts });
    } else {
      continue;
    }
    facts.firstTs = facts.firstTs === null ? ts : Math.min(facts.firstTs, ts);
    facts.lastTs = facts.lastTs === null ? ts : Math.max(facts.lastTs, ts);
  }
  return { ...facts, badLines };
}
