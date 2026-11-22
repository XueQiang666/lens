#!/usr/bin/env node
// kom-import.mjs — M36：kom 记忆层一次性单向迁移进 lens 记忆中心（docs/08-kom-retire-migration.md）。
// 默认 dry-run 只出清单不写库；--apply 才写。幂等靠 store 的 content_hash 去重（重跑零新增）；
// 同名不同文冲突走既有 conflicted_with 标记人工处置；接力棒（relay）只 update 不新增。
//
// 用法：
//   node scripts/kom-import.mjs                       # dry-run（全部项目 + 全局层）
//   node scripts/kom-import.mjs --only lens           # 只处理 lens 项目（全局层仍含，配 --no-global 关）
//   node scripts/kom-import.mjs --no-global --skip-logs --no-relay   # 阶段开关
//   node scripts/kom-import.mjs --apply               # 写库
//   node scripts/kom-import.mjs --db PATH --projects-root DIR --global-dir DIR --out PATH

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';

import { loadConfig } from '../src/config.mjs';
import { memoryConfig } from '../src/memory/config.mjs';
import { closeDatabase, openMemoryDatabase } from '../src/memory/db.mjs';
import { memoryProjectKey } from '../src/memory/project-key.mjs';
import { scanMemoryInjection } from '../src/memory/scan.mjs';
import { contentHashOf, listMemory, normalizeBody, saveMemory, updateMemory } from '../src/memory/store.mjs';

const MAX_BODY_BYTES = 64 * 1024;
const RELAY_NEXT_LIMIT = 20;

// ---------- 参数 ----------

function parseArgv(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') flags.apply = true;
    else if (arg === '--no-global') flags.noGlobal = true;
    else if (arg === '--skip-logs') flags.skipLogs = true;
    else if (arg === '--no-relay') flags.noRelay = true;
    else if (arg === '--json') flags.json = true;
    else if (arg === '--only') flags.only = String(argv[++i] ?? '');
    else if (arg === '--db') flags.db = String(argv[++i] ?? '');
    else if (arg === '--config') flags.config = String(argv[++i] ?? '');
    else if (arg === '--projects-root') flags.projectsRoot = String(argv[++i] ?? '');
    else if (arg === '--global-dir') flags.globalDir = String(argv[++i] ?? '');
    else if (arg === '--out') flags.out = String(argv[++i] ?? '');
    else throw new Error(`unknown argument: ${arg}`);
  }
  return flags;
}

// ---------- 通用文本解析 ----------

function stripBullet(line) {
  return line.replace(/^\s*[-*]\s+(?:\[[ xX]\]\s*)?/, '').trimEnd();
}

// 按 `#` 标题切节；同名节合并；返回 Map<节名, 行数组>（标题前的内容记入 ''）。
function sectionMap(text) {
  const map = new Map([['', []]]);
  let current = '';
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const m = raw.match(/^(#+)\s+(.*)$/);
    if (m) {
      const name = m[2].trim();
      if (!map.has(name)) map.set(name, []);
      current = name;
      continue;
    }
    map.get(current).push(raw);
  }
  return map;
}

function bulletsOf(lines) {
  const out = [];
  let current = null;
  for (const raw of lines ?? []) {
    const t = raw.trim();
    if (!t || t.startsWith('>') || t.startsWith('<!--')) continue;
    if (/^#{1,6}\s/.test(t)) return out; // 下一节起不计（防御）
    if (/^\s*[-*]\s+/.test(raw)) {
      if (current) out.push(current);
      current = { section: current?.section ?? '', text: stripBullet(raw), alias: '' };
      continue;
    }
    if (current) {
      if (/^别名[:：]/.test(t)) current.alias = t.replace(/^别名[:：]\s*/, '');
      else current.text += `\n${t}`;
    }
  }
  if (current) out.push(current);
  return out;
}

// 带 `## 分节` 的列表文件（profile / coding-style / toolchain / conventions）
function parseBulletsBySection(text) {
  const map = sectionMap(text);
  const entries = [];
  for (const [section, lines] of map) {
    for (const entry of bulletsOf(lines)) entries.push({ ...entry, section });
  }
  return entries;
}

// 标题：结论段截到第一个截断符，超长截断；正文保留全文（含日期与出处）。
// 全角冒号/分号/句号直接截；半角冒号只有后跟空白才算（node:sqlite、http:// 这类连词不截）。
function titleOf(text) {
  let t = String(text ?? '').split(/\r?\n/)[0] ?? '';
  t = t.replace(/^\d{4}-\d{2}-\d{2}\s*·\s*/, '');
  const candidates = [t.search(/[；。：]/), t.search(/:(?=\s|$)/)].filter((idx) => idx > 0);
  const cut = candidates.length ? Math.min(...candidates) : -1;
  if (cut > 0) t = t.slice(0, cut);
  t = t.replace(/[，,、]\s*$/, '').trim();
  if ([...t].length > 48) t = `${[...t].slice(0, 46).join('')}…`;
  return t || String(text ?? '').slice(0, 40);
}

function sectionTagOf(section) {
  const tag = String(section ?? '').replace(/[^\p{L}\p{N}]+/gu, '');
  return tag && tag.length <= 12 ? tag : null;
}

function komLegacy(text) {
  return /kom\b|keep-one|keep-one-memory/i.test(String(text ?? '')) ? ['kom-legacy'] : [];
}

// kom 模板占位符（未填写真实内容的示例行）不迁：decisions 模板标题、glossary/conventions
// 的“例：…”行。判断保守，宁漏勿杀——真条目被误杀可在 kom 原文件重跑找回。
function isPlaceholder(item) {
  const title = String(item.title ?? '').trim();
  if (title === '决策标题' || title === '约定文字' || title === '术语' || title === '一句话定位') return true;
  if (/^<例|^例[:：]/.test(title)) return true;
  return false;
}

function bulletToItem(entry, { kind, scope, projectKey, baseTags, trust }) {
  const text = String(entry.text ?? '').trim();
  if (!text) return null;
  const tags = new Set(baseTags);
  const sectionTag = sectionTagOf(entry.section);
  if (sectionTag) tags.add(sectionTag);
  for (const alias of String(entry.alias ?? '').split(/[、,，;；]/)) {
    const tag = alias.trim();
    if (tag && tag.length <= 20) tags.add(tag);
  }
  for (const tag of komLegacy(text)) tags.add(tag);
  return { kind, scope, projectKey, title: titleOf(text), body: text, tags: [...tags], trust, section: entry.section ?? '' };
}

// ---------- 各文件形态 ----------

const GLOBAL_FILES = [
  { file: 'profile.md', kind: 'preference' },
  { file: 'coding-style.md', kind: 'preference' },
  { file: 'toolchain.md', kind: 'tool' },
];

function parseIndex(text, fallbackName) {
  const map = sectionMap(text);
  const heading = String(text ?? '').split(/\r?\n/).find((line) => /^#\s/.test(line.trim())) ?? '';
  const name = heading.match(/^#\s*(.+?)\s*·\s*记忆索引/)?.[1]?.trim() || fallbackName;
  const positioning = (map.get('一句话定位') ?? []).map((l) => l.trim()).filter(Boolean).join(' ');
  const stack = bulletsOf(map.get('技术栈') ?? []).map((e) => e.text);
  const commands = (map.get('常用命令') ?? []).join('\n').match(/```[a-z]*\r?\n([\s\S]*?)```/)?.[1]?.trim() ?? '';
  return { name, positioning, stack, commands };
}

function parseDecisions(text) {
  const out = [];
  let current = null;
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const t = raw.trim();
    if (/^###\s/.test(t)) {
      if (current) out.push(current);
      current = { heading: t.replace(/^###\s+/, '').trim(), lines: [] };
      continue;
    }
    if (current === null) continue;
    if (/^#{1,2}\s/.test(t)) { out.push(current); current = null; continue; }
    if (!t || t.startsWith('>') || t.startsWith('<!--')) continue;
    current.lines.push(t);
  }
  if (current) out.push(current);
  return out.filter((d) => d.lines.length > 0);
}

function parseGlossary(text) {
  const rows = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const t = raw.trim();
    if (!t.startsWith('|') || /^\|[\s:|-]+\|/.test(t)) continue;
    const cells = t.split('|').slice(1, -1).map((c) => c.trim());
    if (cells.length < 2 || /^(术语|含义)/.test(cells[0])) continue;
    rows.push({ term: cells[0], meaning: cells[1], source: cells[2] ?? '' });
  }
  return rows;
}

function parseOpenLoops(text) {
  const map = sectionMap(text);
  const focus = bulletsOf(map.get('当前焦点') ?? []).map((e) => e.text);
  const next = bulletsOf(map.get('下一步') ?? []).map((e) => e.text).slice(0, RELAY_NEXT_LIMIT);
  return { focus, next };
}

// 日志只抽“结论 / 踩坑”类小节（kom recall 的 LESSON 语义）；“完成/未竟”不迁。
function parseLogLessons(text) {
  const map = sectionMap(text);
  const out = [];
  for (const [name, lines] of map) {
    if (!/结论|踩坑/.test(name) || /未竟/.test(name)) continue;
    for (const entry of bulletsOf(lines)) out.push({ text: entry.text, section: name });
  }
  return out;
}

// ---------- 条目组装 ----------

function collect({ globalDir, projectDirs, options }) {
  const items = [];
  const skipped = [];

  if (!options.noGlobal) {
    for (const { file, kind } of GLOBAL_FILES) {
      const path = join(globalDir, file);
      if (!existsSync(path)) { skipped.push({ file: path, reason: 'missing' }); continue; }
      for (const entry of parseBulletsBySection(readFileSync(path, 'utf8'))) {
        const item = bulletToItem(entry, {
          kind, scope: 'global', projectKey: null, baseTags: ['kom-import'], trust: 'trusted',
        });
        if (item) items.push({ ...item, sourceFile: path });
      }
    }
  }

  for (const dir of projectDirs) {
    const memDir = join(dir, '.keep-memory');
    const indexPath = join(memDir, 'INDEX.md');
    let name = basename(dir);
    if (existsSync(indexPath)) {
      const parsed = parseIndex(readFileSync(indexPath, 'utf8'), name);
      name = parsed.name;
      if (parsed.positioning || parsed.stack.length > 0) {
        const body = [
          parsed.positioning ? `定位：${parsed.positioning}` : '',
          parsed.stack.length ? `技术栈：\n${parsed.stack.map((l) => `- ${l}`).join('\n')}` : '',
        ].filter(Boolean).join('\n\n');
        items.push({
          kind: 'overview', scope: 'project', projectKey: memoryProjectKey(dir),
          title: `项目总述：${name}`, body, tags: ['kom-import', name], trust: 'trusted', sourceFile: indexPath,
        });
      }
      if (parsed.commands) {
        items.push({
          kind: 'tool', scope: 'project', projectKey: memoryProjectKey(dir),
          title: `常用命令：${name}`, body: parsed.commands, tags: ['kom-import', name, '常用命令'], trust: 'trusted', sourceFile: indexPath,
        });
      }
      // 模块地图/记忆导航不迁：前者随代码过时且可从源码与 git 检索，后者是 kom 文件指针，退役后失效。
      skipped.push({ file: indexPath, reason: 'sections skipped: 模块地图、记忆导航（kom 指针退役后失效）' });
    } else {
      skipped.push({ file: indexPath, reason: 'missing' });
    }

    const conventionsPath = join(memDir, 'conventions.md');
    if (existsSync(conventionsPath)) {
      for (const entry of parseBulletsBySection(readFileSync(conventionsPath, 'utf8'))) {
        const item = bulletToItem(entry, {
          kind: 'convention', scope: 'project', projectKey: memoryProjectKey(dir),
          baseTags: ['kom-import', name], trust: 'trusted',
        });
        if (item) items.push({ ...item, sourceFile: conventionsPath });
      }
    }

    const decisionsPath = join(memDir, 'decisions.md');
    if (existsSync(decisionsPath)) {
      for (const decision of parseDecisions(readFileSync(decisionsPath, 'utf8'))) {
        const body = decision.lines.join('\n');
        items.push({
          kind: 'decision', scope: 'project', projectKey: memoryProjectKey(dir),
          title: titleOf(decision.heading.split(/\s*·\s*/).slice(1).join('·') || decision.heading),
          body: `${decision.heading}\n${body}`,
          tags: ['kom-import', name, ...komLegacy(body)], trust: 'trusted', sourceFile: decisionsPath,
        });
      }
      const archivePath = join(memDir, 'decisions-archive.md');
      if (existsSync(archivePath)) {
        for (const decision of parseDecisions(readFileSync(archivePath, 'utf8'))) {
          const body = decision.lines.join('\n');
          items.push({
            kind: 'decision', scope: 'project', projectKey: memoryProjectKey(dir),
            title: titleOf(decision.heading.split(/\s*·\s*/).slice(1).join('·') || decision.heading),
            body: `${decision.heading}\n${body}`,
            tags: ['kom-import', name, 'archive', ...komLegacy(body)], trust: 'reported', sourceFile: archivePath,
          });
        }
      }
    }

    const glossaryPath = join(memDir, 'glossary.md');
    if (existsSync(glossaryPath)) {
      for (const row of parseGlossary(readFileSync(glossaryPath, 'utf8'))) {
        const alias = row.meaning.match(/〔别名[:：]([^〕]*)〕/)?.[1] ?? '';
        const meaning = row.meaning.replace(/〔别名[:：][^〕]*〕/g, '').trim();
        const tags = new Set(['kom-import', name]);
        for (const a of alias.split(/[、,，;；]/)) { const tag = a.trim(); if (tag && tag.length <= 20) tags.add(tag); }
        items.push({
          kind: 'term', scope: 'project', projectKey: memoryProjectKey(dir),
          title: row.term, body: `${meaning}${row.source ? `（${row.source}）` : ''}`,
          tags: [...tags], trust: 'trusted', sourceFile: glossaryPath,
        });
      }
    }

    if (!options.noRelay) {
      const loopsPath = join(memDir, 'open-loops.md');
      if (existsSync(loopsPath)) {
        const { focus, next } = parseOpenLoops(readFileSync(loopsPath, 'utf8'));
        if (focus.length || next.length) {
          const body = [
            focus.length ? `焦点：\n${focus.map((l) => `- ${l}`).join('\n')}` : '',
            next.length ? `下一步（迁移时点活线快照）：\n${next.map((l) => `- ${l}`).join('\n')}` : '',
          ].filter(Boolean).join('\n\n');
          items.push({
            kind: 'relay', scope: 'project', projectKey: memoryProjectKey(dir),
            title: `接力棒：${name}`, body, tags: ['kom-import', 'relay', name], trust: 'trusted',
            pinned: true, sourceFile: loopsPath, relayUpdateOnly: true,
          });
        }
      }
    }

    if (!options.skipLogs) {
      const logDir = join(memDir, 'log');
      if (existsSync(logDir)) {
        for (const entry of readdirSync(logDir, { withFileTypes: true })) {
          if (!entry.isFile() || !/^\d{4}-\d{2}-\d{2}\.md$/.test(entry.name)) continue; // archive/ 子目录不迁
          const path = join(logDir, entry.name);
          const date = entry.name.replace(/\.md$/, '');
          for (const lesson of parseLogLessons(readFileSync(path, 'utf8'))) {
            items.push({
              kind: 'lesson', scope: 'project', projectKey: memoryProjectKey(dir),
              title: titleOf(lesson.text), body: lesson.text,
              tags: ['kom-import', name, 'lesson', date], trust: 'reported', sourceFile: path,
            });
          }
        }
      }
    }
  }

  return { items, skipped };
}

// ---------- 校验与去重 ----------

function annotate(items, db) {
  const seen = new Map();
  const intraDupes = [];
  for (const item of items) {
    item.hash = contentHashOf(normalizeBody(item.body));
    item.oversize = Buffer.byteLength(normalizeBody(item.body), 'utf8') > MAX_BODY_BYTES;
    const scan = scanMemoryInjection({ title: item.title, body: item.body, tags: item.tags });
    item.blocked = scan.blocked ? scan.threats : null;
    const prev = seen.get(item.hash);
    if (prev) { intraDupes.push({ title: item.title, sourceFile: item.sourceFile, firstFile: prev.sourceFile }); item.skip = 'intra-dupe'; }
    else seen.set(item.hash, item);
  }

  const existing = new Map();
  const existingRelay = new Map();
  const archived = new Set();
  if (db) {
    for (const row of db.prepare("SELECT id, title, scope, project_key, kind, content_hash FROM memory_item WHERE status = 'active'").all()) {
      existing.set(row.content_hash, row);
      if (row.kind === 'relay') existingRelay.set(`${row.scope}|${row.project_key ?? ''}`, row);
    }
    // 已处置（归档）的条目不复活：人工处置结果优先于重跑导入
    for (const row of db.prepare("SELECT content_hash FROM memory_item WHERE status = 'archived'").all()) archived.add(row.content_hash);
    for (const item of items) {
      if (item.skip) continue;
      if (archived.has(item.hash)) { item.skip = 'archived-dupe'; continue; }
      const hit = existing.get(item.hash);
      if (hit) { item.dedupWith = hit.id; item.skip = 'existing-dupe'; continue; }
      if (item.kind === 'relay') {
        const relay = existingRelay.get(`${item.scope}|${item.projectKey ?? ''}`);
        if (relay) { item.relayTargetId = relay.id; }
      }
      const clash = db.prepare(
        "SELECT id FROM memory_item WHERE status = 'active' AND scope = ? AND project_key IS ? AND title = ? AND content_hash != ?",
      ).get(item.scope, item.projectKey ?? null, item.title, item.hash);
      if (clash) item.conflictsWith = Number(clash.id);
    }
  }
  return { intraDupes, existingRelay };
}

// ---------- 主流程 ----------

function main() {
  const flags = parseArgv(process.argv.slice(2));
  const globalDir = flags.globalDir ? resolve(flags.globalDir) : join(homedir(), '.keep-one-memory');
  const projectsRoot = flags.projectsRoot ? resolve(flags.projectsRoot) : resolve(process.cwd(), '..');

  const projectDirs = [];
  if (existsSync(projectsRoot)) {
    for (const entry of readdirSync(projectsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (!existsSync(join(projectsRoot, entry.name, '.keep-memory'))) continue;
      projectDirs.push(join(projectsRoot, entry.name));
    }
  }
  if (!flags.noGlobal && !existsSync(globalDir)) throw new Error(`global dir not found: ${globalDir}（可用 --global-dir 指定）`);
  if (flags.only) {
    const wanted = flags.only.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    const filtered = projectDirs.filter((dir) => wanted.includes(basename(dir).toLowerCase()));
    if (filtered.length === 0) throw new Error(`--only matched none of: ${projectDirs.map((d) => basename(d)).join(', ')}`);
    projectDirs.length = 0;
    projectDirs.push(...filtered);
  }

  const config = loadConfig(flags.config);
  const memory = memoryConfig(config);
  const dbPath = flags.db ? resolve(flags.db) : memory.dbPath;
  const dbExists = existsSync(dbPath);
  const db = openMemoryDatabase(dbPath, { readOnly: !flags.apply && dbExists });

  const { items, skipped } = collect({ globalDir, projectDirs, options: flags });
  const placeholders = items.filter((item) => isPlaceholder(item));
  for (const item of placeholders) { item.skip = 'placeholder'; skipped.push({ file: item.sourceFile, reason: `placeholder skipped: ${item.title}` }); }
  const { intraDupes } = annotate(items, flags.apply ? db : (dbExists ? db : null));

  const writable = items.filter((item) => !item.skip && !item.oversize && !item.blocked);
  const result = {
    mode: flags.apply ? 'apply' : 'dry-run',
    generatedAt: new Date().toISOString(),
    dbPath,
    globalDir,
    projectsRoot,
    projects: projectDirs.map((dir) => basename(dir)),
    counts: {
      parsed: items.length,
      writable: writable.length,
      intraDupes: intraDupes.length,
      existingDupes: items.filter((i) => i.skip === 'existing-dupe').length,
      oversize: items.filter((i) => i.oversize).length,
      blocked: items.filter((i) => i.blocked).length,
      conflicts: items.filter((i) => i.conflictsWith).length,
      relayUpdates: writable.filter((i) => i.kind === 'relay' && i.relayTargetId).length,
      relayCreates: writable.filter((i) => i.kind === 'relay' && !i.relayTargetId).length,
    },
    byKind: {},
    byProject: {},
    conflicts: items.filter((i) => i.conflictsWith).map((i) => ({ title: i.title, kind: i.kind, scope: i.scope, projectKey: i.projectKey, conflictsWith: i.conflictsWith, sourceFile: i.sourceFile })),
    blocked: items.filter((i) => i.blocked).map((i) => ({ title: i.title, threats: i.blocked, sourceFile: i.sourceFile })),
    oversize: items.filter((i) => i.oversize).map((i) => ({ title: i.title, sourceFile: i.sourceFile })),
    relay: writable.filter((i) => i.kind === 'relay').map((i) => ({ title: i.title, projectKey: i.projectKey, targetId: i.relayTargetId ?? null, preview: i.body.slice(0, 300) })),
    skipped,
    items: writable.map((i) => ({ kind: i.kind, scope: i.scope, projectKey: i.projectKey, title: i.title, tags: i.tags, trust: i.trust, pinned: i.pinned === true, hash: i.hash.slice(0, 12), sourceFile: i.sourceFile, conflictsWith: i.conflictsWith ?? null })),
  };
  result.placeholderCount = placeholders.length;
  for (const item of writable) {
    result.byKind[item.kind] = (result.byKind[item.kind] ?? 0) + 1;
    const key = item.scope === 'global' ? 'global' : (item.projectKey ?? '?');
    result.byProject[key] = (result.byProject[key] ?? 0) + 1;
  }

  if (flags.apply) {
    let created = 0; let deduped = 0; let failed = 0;
    const errors = [];
    for (const item of writable) {
      try {
        if (item.kind === 'relay' && item.relayTargetId) {
          const updated = updateMemory(db, item.relayTargetId, { body: item.body, title: item.title, tags: item.tags.join(',') });
          if (updated.ok) { created += 1; } else { failed += 1; errors.push({ title: item.title, error: updated.error }); }
          continue;
        }
        const saved = saveMemory(db, {
          kind: item.kind, scope: item.scope, projectKey: item.projectKey, title: item.title,
          body: item.body, source: 'import', trust: item.trust, tags: item.tags, pinned: item.pinned === true,
        });
        if (!saved.ok) { failed += 1; errors.push({ title: item.title, error: saved.error ?? 'blocked', threats: saved.threats }); continue; }
        if (saved.created) created += 1; else deduped += 1;
      } catch (error) {
        failed += 1;
        errors.push({ title: item.title, error: String(error?.message ?? error) });
      }
    }
    result.apply = { created, deduped, failed, errors };
    const pending = db.prepare("SELECT COUNT(*) AS n FROM memory_item WHERE embedding_status = 'pending'").get().n;
    result.embeddingPending = pending;
  }

  closeDatabase(db);

  const outPath = flags.out ? resolve(flags.out) : resolve(process.cwd(), '.keep-memory', 'local', `kom-import-${result.mode}.json`);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');

  console.log(`kom-import ${result.mode} · report: ${outPath}`);
  console.log(`projects: ${result.projects.join(', ') || '(none)'}`);
  console.log(`items: parsed=${result.counts.parsed} writable=${result.counts.writable} intraDupes=${result.counts.intraDupes} existingDupes=${result.counts.existingDupes} conflicts=${result.counts.conflicts} blocked=${result.counts.blocked} oversize=${result.counts.oversize}`);
  console.log(`byKind: ${JSON.stringify(result.byKind)}`);
  console.log(`byProject: ${JSON.stringify(result.byProject)}`);
  if (result.relay.length) console.log(`relay: ${result.relay.map((r) => `${r.projectKey ?? 'global'}→${r.targetId ?? 'create'}`).join(', ')}`);
  if (flags.apply) {
    console.log(`apply: created=${result.apply.created} deduped=${result.apply.deduped} failed=${result.apply.failed} embeddingPending=${result.embeddingPending}（嵌入由常驻 serve worker 自动补齐）`);
    if (result.apply.errors.length) console.log(`errors:\n${result.apply.errors.map((e) => `- ${e.title}: ${e.error}`).join('\n')}`);
  }
  if (result.counts.conflicts || result.counts.blocked) process.exitCode = 2;
}

try {
  main();
} catch (error) {
  console.error(`kom-import failed: ${error?.message ?? error}`);
  process.exitCode = 1;
}
