import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { clipText, extractSessions, isInjectedText } from '../src/recap/extract.mjs';
import { isSubagentPrompt } from '../src/recap/parse.mjs';
import { aggregateProjects, collectTodos, rankFiles, summarize } from '../src/recap/aggregate.mjs';
import { renderRecapMd } from '../src/recap/render.mjs';
import { buildPolishMessages, buildPolishPrompt, polish, resolveLlmDestination } from '../src/recap/llm.mjs';

const NOW = Date.parse('2026-11-20T12:00:00.000Z');
const HOUR = 3600000;

function userRow({ ts, text, kind = 'human' }) {
  const row = { type: 'user', timestamp: new Date(ts).toISOString(), message: { role: 'user', content: [{ type: 'text', text }] } };
  if (kind) row.origin = { kind };
  return JSON.stringify(row);
}
function toolRow({ ts, name, filePath, command }) {
  const input = {};
  if (filePath) input.file_path = filePath;
  if (command) input.command = command;
  return JSON.stringify({
    type: 'assistant',
    timestamp: new Date(ts).toISOString(),
    message: { role: 'assistant', content: [{ type: 'tool_use', name, input }] },
  });
}

function makeFixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'lens-recap-'));
  const project = path.join(root, 'D--workspace-demo');
  mkdirSync(path.join(project, 'sess-1', 'subagents'), { recursive: true });
  mkdirSync(path.join(project, 'sess-2'), { recursive: true });
  writeFileSync(
    path.join(project, 'sess-1.jsonl'),
    [
      JSON.stringify({ type: 'workspace-directories', directories: ['D:\\workspace\\demo'] }),
      JSON.stringify({ type: 'runtime-config', model: 'model-a' }),
      userRow({ ts: NOW - 1 * HOUR, text: '把缓存补上' }),
      toolRow({ ts: NOW - 1 * HOUR, name: 'Edit', filePath: 'D:\\workspace\\demo\\src\\a.mjs' }),
      toolRow({ ts: NOW - 1 * HOUR, name: 'Bash', command: 'node --test' }),
      userRow({ ts: NOW - 1 * HOUR, text: '<system-reminder>selected text here</system-reminder>' }),
      userRow({ ts: NOW - 1 * HOUR, text: '先不做这个，下次再说' }),
      'not json',
    ].join('\n'),
  );
  writeFileSync(
    path.join(project, 'sess-1', 'subagents', 'agent-review.jsonl'),
    [
      userRow({ ts: NOW - 2 * HOUR, text: '你是 Standards 轴代码评审子代理。仓库 D:\\workspace\\demo' }),
      toolRow({ ts: NOW - 2 * HOUR, name: 'Read', filePath: 'D:\\workspace\\demo\\src\\a.mjs' }),
    ].join('\n'),
  );
  const old = path.join(project, 'sess-old.jsonl');
  writeFileSync(old, userRow({ ts: NOW - 30 * 24 * HOUR, text: '很久以前' }));
  const oldDate = (NOW - 30 * 24 * HOUR) / 1000;
  utimesSync(old, oldDate, oldDate);
  return root;
}

test('D164 remote LLM endpoints require HTTPS', () => {
  assert.throws(() => resolveLlmDestination('http://llm.example.com:11434', { allowRemote: true }), /https/i);
  assert.equal(resolveLlmDestination('https://llm.example.com', { allowRemote: true }).origin, 'https://llm.example.com');
  assert.equal(resolveLlmDestination('http://127.0.0.1:11434').loopback, true);
});

test('D165 LLM responses are size-bounded and error bodies are redacted', async () => {
  const big = {
    ok: true,
    headers: { get: () => String(1024 * 1024) },
    body: { getReader: () => ({ read: async () => ({ done: false, value: new Uint8Array(1024 * 1024) }) }), cancel: async () => {} },
  };
  await assert.rejects(
    () => polish({ system: 's', prompt: 'p', fetchImpl: async () => big, maxResponseBytes: 1024, destination: resolveLlmDestination('http://127.0.0.1:1') }),
    /size limit/i,
  );
  const failed = {
    ok: false, status: 500, headers: { get: () => null },
    body: null, text: async () => 'Authorization: Bearer supersecret sk-abcdefghijklmnop1234',
  };
  await assert.rejects(
    () => polish({ system: 's', prompt: 'p', fetchImpl: async () => failed, destination: resolveLlmDestination('http://127.0.0.1:1') }),
    (error) => /ollama HTTP 500/.test(error.message) && !/supersecret|sk-abcdefghijklmnop/.test(error.message),
  );
});

test('isInjectedText keeps real input that quotes attachments or skills', () => {
  assert.equal(isInjectedText('<system-reminder>x</system-reminder>'), true);
  assert.equal(isInjectedText('Base directory for this skill: C:\\x'), true);
  assert.equal(isInjectedText('dsh 更新打不开了 附件引用： - 文件：C:\\x'), false);
  assert.equal(isInjectedText('[@Token 消耗面板](skill://token-panel) 看下用量'), false);
  assert.equal(isInjectedText('   '), true);
});

test('D114 subagent detection requires an explicit leading role declaration', () => {
  assert.equal(isSubagentPrompt('你是 Standards 轴代码评审子代理。'), true);
  assert.equal(isSubagentPrompt('你是代理'), true);
  assert.equal(isSubagentPrompt('请解释一下子代理是什么'), false);
  assert.equal(isSubagentPrompt('先讨论子代理方案'), false);
});

test('clipText flattens whitespace and truncates', () => {
  assert.equal(clipText('  a\n\n b  ', 10), 'a b');
  assert.equal(clipText('0123456789', 4), '0123');
});

test('extractSessions parses humans, tools, subagents and skips stale files', async () => {
  const root = makeFixture();
  try {
    const result = await extractSessions({ projectsDir: root, since: NOW - 24 * HOUR, until: NOW });
    assert.equal(result.sessions.length, 2);
    assert.equal(result.skippedByMtime, 1);
    assert.equal(result.badLines, 1);

    const main = result.sessions.find((s) => s.displaySessionId === 'sess-1');
    assert.equal(main.model, 'model-a');
    assert.equal(main.projectPath, 'D:\\workspace\\demo');
    assert.equal(main.tools, 2);
    assert.deepEqual(main.edits, { 'workspace/demo/src/a.mjs': 1 });
    assert.equal(main.human.length, 3);
    assert.equal(main.human.filter((item) => item.clean).length, 2);
    assert.equal(main.subagent, false);

    const sub = result.sessions.find((s) => s.displaySessionId === 'agent-review');
    assert.equal(sub.subagent, true);
    assert.equal(sub.tools, 1);

    const { sessions } = result;
    const projects = aggregateProjects(sessions);
    assert.equal(projects.length, 1);
    assert.equal(projects[0].project, 'd-workspace-demo');
    assert.equal(projects[0].subagentSessions, 1);
    assert.equal(projects[0].files, 1);

    assert.equal(rankFiles(sessions)[0].file, 'workspace/demo/src/a.mjs');
    const todos = collectTodos(sessions);
    assert.equal(todos.length, 1);
    assert.match(todos[0].quote, /先不做这个/);
    assert.equal(summarize(sessions).human, 4);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('D32 on-the-fly extraction gives same-name files stable distinct identities', async () => {
  const root = makeFixture();
  try {
    const other = path.join(root, 'D--workspace-other');
    mkdirSync(other, { recursive: true });
    writeFileSync(path.join(other, 'sess-1.jsonl'), userRow({ ts: NOW - HOUR, text: '另一个同名会话' }));
    const result = await extractSessions({ projectsDir: root, since: NOW - 24 * HOUR, until: NOW });
    const sameName = result.sessions.filter((session) => session.displaySessionId === 'sess-1');
    assert.equal(sameName.length, 2);
    assert.equal(new Set(sameName.map((session) => session.recapSessionId)).size, 2);
    assert.ok(sameName.every((session) => session.recapSessionId.startsWith('qoder:')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('renderRecapMd keeps caliber notes and no-message state', async () => {
  const root = makeFixture();
  try {
    const extracted = await extractSessions({ projectsDir: root, since: NOW - 24 * HOUR, until: NOW });
    const md = renderRecapMd({
      days: 1,
      since: NOW - 24 * HOUR,
      until: NOW,
      generatedAt: NOW,
      sessions: extracted.sessions,
      projects: aggregateProjects(extracted.sessions),
      files: rankFiles(extracted.sessions),
      todos: collectTodos(extracted.sessions),
      totals: summarize(extracted.sessions),
      cost: null,
      scannedFiles: extracted.scannedFiles,
      skippedByMtime: extracted.skippedByMtime,
      badLines: extracted.badLines,
    });
    assert.match(md, /# 工作骨架/);
    assert.match(md, /主 1 \/ 子代理 1/);
    assert.match(md, /待办候选（规则命中，未确认）/);
    assert.match(md, /不写源文件/);
    assert.doesNotMatch(md, /## 六、模型叙述/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('S14 LLM destinations default to loopback and remote use is explicit', () => {
  assert.equal(resolveLlmDestination('http://127.0.0.1:11434').loopback, true);
  assert.equal(resolveLlmDestination('http://localhost:11434').loopback, true);
  assert.throws(() => resolveLlmDestination('https://llm.example.test'), /allowRemote/);
  assert.equal(resolveLlmDestination('https://llm.example.test', { allowRemote: true }).loopback, false);
  assert.throws(() => resolveLlmDestination('file:///tmp/model'), /http/);
  assert.throws(() => resolveLlmDestination('https://user:pass@llm.example.test'), /credentials/);
});

test('S14 polish redacts secrets and refuses redirects', async () => {
  let captured;
  const result = await polish({
    system: 'Authorization: Bearer TEST_SECRET_CANARY_A',
    prompt: 'secret_key=TEST_SECRET_CANARY_B',
    fetchImpl: async (_url, init) => {
      captured = { url: _url, init, body: JSON.parse(init.body) };
      return { ok: true, json: async () => ({ response: 'ok' }) };
    },
  });
  assert.equal(result.destination.loopback, true);
  assert.equal(captured.init.redirect, 'error');
  assert.equal(JSON.stringify(captured.body).includes('TEST_SECRET_CANARY'), false);
});

test('S15 recap Markdown escapes every user-controlled table and list field', () => {
  const malicious = 'project|<img src=x>';
  const session = {
    project: malicious, source: 'dsh|source', model: 'model`name', subagent: false,
    human: [{ clean: true, text: 'headline <img> | value', ts: NOW }], tools: 0,
    edits: { 'src|file`.mjs': 1 }, lastTs: NOW,
  };
  const md = renderRecapMd({
    days: 1, since: NOW - HOUR, until: NOW, generatedAt: NOW,
    sessions: [session],
    projects: [{ project: malicious, sessions: 1, subagentSessions: 0, human: 1, tools: 0, bash: 0, edits: 1, files: 1, tokens: 0, days: 1 }],
    files: [{ file: 'src|file`.mjs', edits: 1, sessions: 1 }],
    todos: [{ quote: 'todo | <img>', project: malicious, status: 'candidate', ts: NOW, sessionId: 'session`id' }],
    totals: { sessions: 1, subagentSessions: 0, human: 1, tools: 0, days: 1, tokens: 0 },
    cost: null,
  });
  assert.doesNotMatch(md, /(^|[^\\])<img/);
  assert.match(md, /project\\\|\\<img/);
  assert.match(md, /todo \\\| \\<img\\>/);
});

test('buildPolishMessages drops injected rows and counts truncation', async () => {
  const root = makeFixture();
  try {
    const { sessions } = await extractSessions({ projectsDir: root, since: NOW - 24 * HOUR, until: NOW });
    const built = buildPolishMessages(sessions);
    assert.ok(built.messages.every((line) => !line.includes('system-reminder')));
    assert.equal(built.count, 3);
    const squeezed = buildPolishMessages(sessions, { maxChars: 10 });
    assert.equal(squeezed.truncated, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('buildPolishPrompt pins the todo whitelist rule', () => {
  const { system, user } = buildPolishPrompt({ skeletonMd: '骨架正文', messages: ['[11-20 10:00] x | 你好'] });
  assert.match(system, /不得编造/);
  assert.match(user, /只能从骨架的待办候选中挑/);
  assert.match(user, /骨架正文/);
});

test('polish returns text on ok response and throws otherwise', async () => {
  const ok = await polish({
    system: 's',
    prompt: 'p',
    fetchImpl: async () => ({ ok: true, json: async () => ({ response: ' 叙述 ', prompt_eval_count: 12, eval_count: 3 }) }),
  });
  assert.equal(ok.text, '叙述');
  assert.equal(ok.stats.promptEvalCount, 12);

  await assert.rejects(
    polish({ system: 's', prompt: 'p', fetchImpl: async () => ({ ok: false, status: 500, text: async () => 'boom' }) }),
    /ollama HTTP 500/,
  );
  await assert.rejects(
    polish({ system: 's', prompt: 'p', fetchImpl: async () => ({ ok: true, json: async () => ({ response: '' }) }) }),
    /empty response/,
  );
});