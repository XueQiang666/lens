import { promises as fs } from 'node:fs';

import { defineAdapter } from './base.mjs';
import { scanSessionFiles } from '../qoder/scan.mjs';
import { initialFileState, parseSessionChunk } from '../qoder/parse.mjs';
import { resolveModelName } from '../qoder/models.mjs';
import { accumulateRecords, calibratedEstimate, emptySums, factorsFromSums } from '../qoder/calibration.mjs';

// Bump when parse semantics change: cursors written by older parsers trigger
// a one-time full rebuild so history is re-emitted under the new caliber.
const PARSER_VERSION = 3;

function factorSignature(calibration) {
  const sig = {};
  for (const [model, cal] of Object.entries(calibration ?? {})) {
    sig[model] = { in: cal.in ?? null, out: cal.out ?? null };
  }
  return JSON.stringify(sig);
}

async function readChunk(file, offset) {
  const length = file.size - offset;
  if (length <= 0) return { text: '', bytesRead: 0 };
  let handle;
  try {
    handle = await fs.open(file.path, 'r');
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, offset);
    return { text: buffer.subarray(0, bytesRead).toString('utf8'), bytesRead };
  } finally {
    await handle?.close().catch(() => {});
  }
}

function metaOf(file) {
  return { relPath: file.relPath, sessionId: file.sessionId, project: file.project };
}

export function normalizeQoder(raw, { source = 'qoder', provider = 'qoder-cn' } = {}) {
  // Compaction requests carry server-recorded usage; downgrading them to
  // estimates would throw away real precision (same principle as raccoon M9).
  if (raw.kind === 'compact') {
    return {
      source,
      event_id: raw.id,
      session_id: raw.sessionId || null,
      project_key: raw.project || null,
      project_path: null,
      agent_role: 'main',
      model_raw: raw.model || null,
      model_display: resolveModelName(raw.model),
      provider,
      ts_utc: raw.ts || null,
      input_tokens: raw.tokensIn ?? null,
      cache_read_tokens: raw.cacheRead ?? null,
      cache_write_tokens: raw.cacheCreate ?? null,
      output_tokens: raw.tokensOut ?? null,
      reasoning_tokens: null,
      total_tokens: null,
      token_quality: 'recorded',
      ttft_ms: null,
      duration_ms: Number.isFinite(raw.durationMs) ? raw.durationMs : null,
      generation_ms: null,
      output_tps: null,
      timing_quality: 'approx',
      credits: Number.isFinite(raw.credits) ? raw.credits : null,
      credit_unit: raw.credits !== null && raw.credits !== undefined ? 'qoder-credit' : null,
      status: 'completed',
      stop_reason: null,
      raw_ref: `${raw.file}:${raw.id}`,
    };
  }

  const chainStart = raw.chainStartTs ? Date.parse(raw.chainStartTs) : NaN;
  const prompt = raw.promptTs ? Date.parse(raw.promptTs) : NaN;
  const tail = raw.ts ? Date.parse(raw.ts) : NaN;
  const ttft = Number.isFinite(chainStart) && Number.isFinite(prompt) ? Math.max(0, chainStart - prompt) : null;
  // No positive span between chain start and tail means the log carries no
  // duration measurement (single-message chains land on the same timestamp).
  const duration = Number.isFinite(tail) && Number.isFinite(chainStart) && tail > chainStart ? tail - chainStart : null;

  return {
    source,
    event_id: raw.id,
    session_id: raw.sessionId || null,
    project_key: raw.project || null,
    project_path: null,
    agent_role: 'main',
    model_raw: raw.model || null,
    model_display: resolveModelName(raw.model),
    provider,
    ts_utc: raw.ts || null,
    input_tokens: raw.calibratedIn ?? null,
    cache_read_tokens: null,
    cache_write_tokens: null,
    output_tokens: raw.calibratedOut ?? null,
    reasoning_tokens: null,
    total_tokens: null,
    token_quality: 'estimated',
    ttft_ms: ttft,
    duration_ms: duration,
    generation_ms: null,
    output_tps: null,
    timing_quality: 'approx',
    credits: Number.isFinite(raw.credits) ? raw.credits : null,
    credit_unit: raw.credits !== null && raw.credits !== undefined ? 'qoder-credit' : null,
    status: raw.stopReason ? 'completed' : 'unknown',
    stop_reason: raw.stopReason || null,
    raw_ref: `${raw.file}:${raw.id}`,
  };
}

export function createQoderAdapter({ id, provider, label }) {
  return defineAdapter({
    id,
    chunked: false, // 行原子 JSONL 记录 + 文件尾水位，无跨块请求
    label,

    async discover(sourceConfig = {}) {
      const projectsDir = sourceConfig.projectsDir;
      if (!projectsDir) return { available: false, reason: 'projectsDir not configured', files: [] };
      try {
        const stat = await fs.stat(projectsDir);
        if (!stat.isDirectory()) return { available: false, reason: 'projectsDir is not a directory', files: [] };
      } catch (err) {
        const reason = err?.code === 'ENOENT' ? 'projectsDir not found' : 'projectsDir not readable';
        return { available: false, reason, files: [] };
      }
      const files = await scanSessionFiles(projectsDir);
      return { available: true, projectsDir, files };
    },

    async readIncremental(cursor = {}, sourceConfig = {}, discovery = {}) {
      const files = discovery.files ?? (await scanSessionFiles(sourceConfig.projectsDir));
      const prevFiles = cursor?.files ?? {};
      const prevSums = cursor?.sums ?? {};
      const prevCalibration = cursor?.calibration ?? {};
      const staleParser = (cursor?.parserVersion ?? 1) < PARSER_VERSION;

      const rotatedFiles = files
        .filter((file) => prevFiles[file.relPath] && file.size < prevFiles[file.relPath].offset)
        .map((file) => file.relPath);

      let nextFiles = {};
      let sums = { ...prevSums };
      let records = [];
      let bytesRead = 0;
      // D15: a file that cannot be read is isolated (like dsh/raccoon): it stays
      // out of scannedFiles and the cursor so the next round retries it, while
      // the healthy files keep ingesting. One bad file must not stall the source.
      const unreadable = new Set();

      for (const file of files) {
        const prev = prevFiles[file.relPath];
        const unchanged = prev && prev.size === file.size && prev.mtimeMs === file.mtimeMs && prev.offset === file.size;
        if (unchanged) {
          nextFiles[file.relPath] = { ...prev };
          continue;
        }
        if (prev && file.size < prev.offset) {
          nextFiles[file.relPath] = { ...prev };
          continue;
        }
        const offset = prev?.offset ?? 0;
        let chunk;
        try {
          chunk = await readChunk(file, offset);
        } catch {
          unreadable.add(file.relPath);
          if (prev) nextFiles[file.relPath] = { ...prev };
          continue;
        }
        bytesRead += chunk.bytesRead;
        const parsed = parseSessionChunk(chunk.text, prev?.state ?? initialFileState(), metaOf(file));
        records.push(...parsed.records);
        accumulateRecords(sums, parsed.records);
        nextFiles[file.relPath] = { offset: parsed.state.offset, size: file.size, mtimeMs: file.mtimeMs, state: parsed.state };
      }

      let calibration = factorsFromSums(sums);
      const factorsChanged = factorSignature(calibration) !== factorSignature(prevCalibration);
      const rebuild = files.length > 0 && (rotatedFiles.length > 0 || factorsChanged || staleParser);

      if (rebuild) {
        nextFiles = {};
        sums = emptySums();
        records = [];
        for (const file of files) {
          let chunk;
          try {
            chunk = await readChunk(file, 0);
          } catch {
            // A rebuild must not purge a file it cannot re-read (dsh lesson):
            // keep it out of scannedFiles and retry next round.
            unreadable.add(file.relPath);
            continue;
          }
          bytesRead += chunk.bytesRead;
          const parsed = parseSessionChunk(chunk.text, initialFileState(), metaOf(file));
          records.push(...parsed.records);
          accumulateRecords(sums, parsed.records);
          nextFiles[file.relPath] = { offset: parsed.state.offset, size: file.size, mtimeMs: file.mtimeMs, state: parsed.state };
        }
        calibration = factorsFromSums(sums);
      }

      // Vanished files keep frozen cursor state so reappearance never double-counts calibration sums.
      for (const [relPath, prev] of Object.entries(prevFiles)) {
        if (!(relPath in nextFiles)) nextFiles[relPath] = { ...prev };
      }
      // Unreadable files must NOT keep a frozen cursor entry on a rebuild pass:
      // they are excluded from scannedFiles so the purge skips them, and the
      // next round reads them whole (no cursor = offset 0).
      if (rebuild) {
        for (const relPath of unreadable) delete nextFiles[relPath];
      }

      const events = records.map((rec) => {
        const est = calibratedEstimate(calibration, rec);
        return { ...rec, calibratedIn: est.tokensInEst, calibratedOut: est.tokensOutEst };
      });

      let skippedNoEnd = 0;
      // Incremental runs report the delta; rebuild runs report the all-time total.
      for (const [relPath, fileState] of Object.entries(nextFiles)) {
        const prevCount = rebuild ? 0 : (prevFiles[relPath]?.state?.skippedNoEnd ?? 0);
        skippedNoEnd += (fileState.state?.skippedNoEnd ?? 0) - prevCount;
      }
      const recordedRecords = records.filter((rec) => rec.tokensIn !== null || rec.tokensOut !== null).length;

      return {
        events,
        cursor: { files: nextFiles, sums, calibration, parserVersion: PARSER_VERSION },
        filesScanned: files.length,
        scannedFiles: files.map((file) => file.relPath).filter((relPath) => !unreadable.has(relPath)),
        bytesRead,
        badLines: 0,
        rotatedFiles,
        rebuild,
        calibration,
        coverage: {
          filesScanned: files.length,
          recordsProduced: events.length,
          recordedRecords,
          estimatedOnlyRecords: events.length - recordedRecords,
          skippedNoEnd,
          unreadableFiles: unreadable.size,
          rebuild,
        },
      };
    },

    normalize(raw) {
      return normalizeQoder(raw, { source: id, provider });
    },
  });
}

export const qoderAdapter = createQoderAdapter({ id: 'qoder', provider: 'qoder-cn', label: 'Qoder CN' });
export const qoderDesktopAdapter = createQoderAdapter({ id: 'qoder-desktop', provider: 'qoder-desktop', label: 'Qoder Desktop' });
