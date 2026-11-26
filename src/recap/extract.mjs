import { promises as fs } from 'node:fs';

import { scanSessionFiles } from '../qoder/scan.mjs';
import { EDIT_TOOLS, clipText, isInjectedText, parseTranscriptRow } from './parse.mjs';

export { EDIT_TOOLS, clipText, isInjectedText };
export const RECAP_DEFAULT_DAYS = 7;

// Reads Qoder CN transcripts read-only. Nothing is written anywhere and the
// message bodies only live in memory; callers must not persist `human[].text`.
export async function extractSessions({ projectsDir, since, until = Date.now() }) {
  if (!projectsDir) throw new Error('qoder projectsDir is not configured');
  const files = await scanSessionFiles(projectsDir);
  const sessions = [];
  let scannedFiles = 0;
  let skippedByMtime = 0;
  let badLines = 0;

  for (const file of files) {
    // A file whose mtime predates the window by more than a day cannot hold
    // in-window rows; mtime is only a coarse gate, timestamps decide below.
    if (file.mtimeMs < since - 86400000) {
      skippedByMtime += 1;
      continue;
    }
    scannedFiles += 1;
    let text;
    try {
      text = await fs.readFile(file.path, 'utf8');
    } catch {
      continue;
    }
    const session = {
      sessionId: file.recapSessionId,
      displaySessionId: file.sessionId,
      recapSessionId: file.recapSessionId,
      usageSessionId: file.sessionId,
      relPath: file.relPath,
      // Subagent transcripts often carry no workspace row; the first path
      // segment (project slug) is the last-resort project key.
      projectSlug: file.project ?? null,
      projectPath: null,
      model: null,
      human: [],
      tools: 0,
      toolNames: {},
      edits: {},
      firstTs: Infinity,
      lastTs: -Infinity,
    };
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        badLines += 1;
        continue;
      }
      const event = parseTranscriptRow(row);
      if (event.kind === 'workspace') {
        session.projectPath ??= event.path;
        continue;
      }
      if (event.kind === 'runtime') {
        session.model = event.model;
        continue;
      }
      if (event.ts === null || event.ts === undefined || event.ts < since || event.ts > until) continue;
      if (event.kind === 'human') {
        session.human.push({ ts: event.ts, text: event.text, clean: event.clean });
        session.firstTs = Math.min(session.firstTs, event.ts);
        session.lastTs = Math.max(session.lastTs, event.ts);
        continue;
      }
      if (event.kind === 'tools') {
        for (const tool of event.tools) {
          session.tools += 1;
          session.toolNames[tool.name] = (session.toolNames[tool.name] ?? 0) + 1;
          if (tool.filePath && EDIT_TOOLS.has(tool.name)) {
            const rel = String(tool.filePath).replace(/^[A-Za-z]:[\\/]/, '').replace(/\\/g, '/');
            session.edits[rel] = (session.edits[rel] ?? 0) + 1;
          }
        }
        session.firstTs = Math.min(session.firstTs, event.ts);
        session.lastTs = Math.max(session.lastTs, event.ts);
      }
    }
    if (!session.human.length && !session.tools) continue;
    // Qoder records subagent runs as regular transcripts without an
    // isSidechain flag; the task prompt is the only reliable marker.
    const firstClean = session.human.find((item) => item.clean)?.text ?? '';
    session.subagent = /^你是.{0,40}(子代理|代理)/.test(firstClean) || firstClean.includes('子代理');
    sessions.push(session);
  }

  sessions.sort((a, b) => b.lastTs - a.lastTs);
  return { sessions, scannedFiles, skippedByMtime, badLines };
}