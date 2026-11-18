import { promises as fs } from 'node:fs';

import { defineAdapter } from './base.mjs';
import { scanSessionFiles } from '../qoder/scan.mjs';
import { initialFileState, parseSessionChunk } from '../qoder/parse.mjs';
import { resolveModelName } from '../qoder/models.mjs';
import { accumulateRecords, calibratedEstimate, emptySums, factorsFromSums } from '../qoder/calibration.mjs';

function factorSignature(calibration) {
  const sig = {};
  for (const [model, cal] of Object.entries(calibration ?? {})) {
    sig[model] = { in: cal.in ?? null, out: cal.out ?? null };
  }
  return JSON.stringify(sig);
}

async function readChunk(file, offset) {
  const length = file.size - offset;
  if (length <= 0) return '';
  let handle;
  try {
    handle = await fs.open(file.path, 'r');
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, offset);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle?.close().catch(() => {});
  }
}

function metaOf(file) {
  return { relPath: file.relPath, sessionId: file.sessionId, project: file.project };
}

export function normalizeQoder(raw) {
  const chainStart = raw.chainStartTs ? Date.parse(raw.chainStartTs) : NaN;
  const prompt = raw.promptTs ? Date.parse(raw.promptTs) : NaN;
  const tail = raw.ts ? Date.parse(raw.ts) : NaN;
  const ttft = Number.isFinite(chainStart) && Number.isFinite(prompt) ? Math.max(0, chainStart - prompt) : null;
  const duration = Number.isFinite(tail) && Number.isFinite(chainStart) ? Math.max(0, tail - chainStart) : null;

  return {
    source: 'qoder',
    event_id: raw.id,
    session_id: raw.sessionId || null,
    project_key: raw.project || null,
    project_path: null,
    agent_role: 'main',
    model_raw: raw.model || null,
    model_display: resolveModelName(raw.model),
    provider: 'qoder-cn',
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
    raw_ref: `${raw.file}#${raw.id}`,
  };
}

export const qoderAdapter = defineAdapter({
  id: 'qoder',

  async discover(sourceConfig = {}) {
    const projectsDir = sourceConfig.projectsDir;
    if (!projectsDir) return { available: false, reason: 'projectsDir not configured', files: [] };
    const files = await scanSessionFiles(projectsDir);
    return { available: files.length > 0, projectsDir, files };
  },

  async readIncremental(cursor = {}, sourceConfig = {}, discovery = {}) {
    const files = discovery.files ?? (await scanSessionFiles(sourceConfig.projectsDir));
    const prevFiles = cursor?.files ?? {};
    const prevSums = cursor?.sums ?? {};
    const prevCalibration = cursor?.calibration ?? {};

    const rotatedFiles = files
      .filter((file) => prevFiles[file.relPath] && file.size < prevFiles[file.relPath].offset)
      .map((file) => file.relPath);

    let nextFiles = {};
    let sums = { ...prevSums };
    let records = [];
    let bytesRead = 0;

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
      const text = await readChunk(file, offset);
      bytesRead += Buffer.byteLength(text, 'utf8');
      const parsed = parseSessionChunk(text, prev?.state ?? initialFileState(), metaOf(file));
      records.push(...parsed.records);
      accumulateRecords(sums, parsed.records);
      nextFiles[file.relPath] = { offset: parsed.state.offset, size: file.size, mtimeMs: file.mtimeMs, state: parsed.state };
    }

    let calibration = factorsFromSums(sums);
    const factorsChanged = factorSignature(calibration) !== factorSignature(prevCalibration);
    const rebuild = rotatedFiles.length > 0 || factorsChanged;

    if (rebuild) {
      nextFiles = {};
      sums = emptySums();
      records = [];
      for (const file of files) {
        const text = await readChunk(file, 0);
        const parsed = parseSessionChunk(text, initialFileState(), metaOf(file));
        records.push(...parsed.records);
        accumulateRecords(sums, parsed.records);
        nextFiles[file.relPath] = { offset: parsed.state.offset, size: file.size, mtimeMs: file.mtimeMs, state: parsed.state };
      }
      calibration = factorsFromSums(sums);
    }

    const events = records.map((rec) => {
      const est = calibratedEstimate(calibration, rec);
      return { ...rec, calibratedIn: est.tokensInEst, calibratedOut: est.tokensOutEst };
    });

    return {
      events,
      cursor: { files: nextFiles, sums, calibration },
      filesScanned: files.length,
      bytesRead,
      badLines: 0,
      rotatedFiles,
      rebuild,
      calibration,
      coverage: {
        filesScanned: files.length,
        recordsProduced: events.length,
        recordedRecords: records.filter((rec) => rec.tokensIn !== null || rec.tokensOut !== null).length,
        rebuild,
      },
    };
  },

  normalize(raw) {
    return normalizeQoder(raw);
  },
});
