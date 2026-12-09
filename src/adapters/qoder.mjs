import { promises as fs } from 'node:fs';

import { defineAdapter, needsParserUpgrade, nextUpgradeVersion } from './base.mjs';
import { scanSessionFiles } from '../qoder/scan.mjs';
import { initialFileState, parseSessionChunk } from '../qoder/parse.mjs';
import { resolveModelName } from '../qoder/models.mjs';
import { accumulateRecords, calibratedEstimate, cloneSums, emptySums, factorsFromSums } from '../qoder/calibration.mjs';
import { assertFileSnapshot, createSnapshotGuard, hasFileTracking, isReplacement, readBoundaryAnchor, readFileSnapshot } from './file-state.mjs';

// Bump when parse semantics change: cursors written by older parsers trigger
// a one-time full rebuild so history is re-emitted under the new caliber.
// Qoder CN needs v4 to backfill turn_id for credit dedup. Desktop keeps v3
// until it has an independent turn-level credit source.

function modelSignature(calibration) {
  return JSON.stringify({ in: calibration?.in ?? null, out: calibration?.out ?? null });
}

function factorSignature(calibration) {
  const sig = {};
  for (const [model, cal] of Object.entries(calibration ?? {})) {
    sig[model] = { in: cal.in ?? null, out: cal.out ?? null };
  }
  return JSON.stringify(sig);
}

async function readChunk(file, offset) {
  const snapshot = await readFileSnapshot(file, offset);
  return {
    text: snapshot.buffer.toString('utf8'),
    bytesRead: snapshot.bytesRead,
    head: snapshot.head,
    identity: snapshot.identity,
    stat: snapshot.stat,
    snapshot,
  };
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
      turn_id: raw.turnId || null,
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
      tokens_in_est: null,
      tokens_out_est: null,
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
    turn_id: raw.turnId || null,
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
    // D56: the uncalibrated estimate is persisted so a factor change can
    // reprice this row with one UPDATE instead of re-reading every file.
    tokens_in_est: raw.tokensInEst ?? null,
    tokens_out_est: raw.tokensOutEst ?? null,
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

export function createQoderAdapter({ id, provider, label, parserVersion = 3 }) {
  return defineAdapter({
    id,
    chunked: false, // 行原子 JSONL 记录 + 文件尾水位，无跨块请求
    label,
    // Exposed so acceptance scripts can compare a stored cursor against the
    // version this build actually parses with, instead of hard-coding a
    // number that silently rots on the next bump.
    parserVersion,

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
      const staleParser = needsParserUpgrade(cursor?.parserVersion, parserVersion, 1);
      const pendingRebuild = cursor?.pendingRebuild === true;

      const rotatedFiles = [];
      const rotatedSet = new Set();
      const errors = [];
      const snapshots = [];

      let nextFiles = {};
      // D57: buckets are mutated in place, so a shallow copy would rewrite the
      // caller's cursor while it is still the last committed state.
      let sums = cloneSums(prevSums);
      let records = [];
      let bytesRead = 0;
      // D15: a file that cannot be read is isolated (like dsh/raccoon): it stays
      // out of scannedFiles and the cursor so the next round retries it, while
      // the healthy files keep ingesting. One bad file must not stall the source.
      const unreadable = new Set();

      for (const file of files) {
        const prev = prevFiles[file.relPath];
        let rotated = isReplacement(prev, file);
        if (!rotated && prev?.anchor && prev.offset > 0) {
          try {
            rotated = await readBoundaryAnchor(file.path, prev.offset) !== prev.anchor;
          } catch (error) {
            errors.push(`${file.relPath}: ${error?.message ?? error}`);
            unreadable.add(file.relPath);
            if (prev) nextFiles[file.relPath] = { ...prev };
            continue;
          }
        }
        if (rotated) {
          rotatedSet.add(file.relPath);
          nextFiles[file.relPath] = { ...prev };
          continue;
        }
        const unchanged = hasFileTracking(prev) && prev.size === file.size && prev.mtimeMs === file.mtimeMs && prev.offset === file.size
          && prev.identity === file.identity && prev.head === file.head;
        if (unchanged) {
          nextFiles[file.relPath] = { ...prev };
          continue;
        }

        const offset = prev?.offset ?? 0;
        let chunk;
        try {
          chunk = await readChunk(file, offset);
        } catch (error) {
          errors.push(`${file.relPath}: ${error?.message ?? error}`);
          unreadable.add(file.relPath);
          if (prev) nextFiles[file.relPath] = { ...prev };
          continue;
        }
        bytesRead += chunk.bytesRead;
        const parsed = parseSessionChunk(chunk.text, prev?.state ?? initialFileState(), metaOf(file));
        let anchor;
        try {
          anchor = await readBoundaryAnchor(file.path, parsed.state.offset);
          assertFileSnapshot(file, chunk.snapshot);
          snapshots.push({ file, snapshot: chunk.snapshot });
        } catch (error) {
          errors.push(`${file.relPath}: ${error?.message ?? error}`);
          unreadable.add(file.relPath);
          if (prev) nextFiles[file.relPath] = { ...prev };
          continue;
        }
        records.push(...parsed.records);
        accumulateRecords(sums, parsed.records);
        nextFiles[file.relPath] = {
          offset: parsed.state.offset,
          size: chunk.stat.size,
          mtimeMs: chunk.stat.mtimeMs,
          identity: chunk.identity,
          head: chunk.head,
          anchor,
          state: parsed.state,
        };
      }

      let calibration = factorsFromSums(sums);
      const factorsChanged = factorSignature(calibration) !== factorSignature(prevCalibration);
      // D56: a factor change reprices history with one UPDATE; it does not
      // require re-reading a single byte. Only the three structural reasons
      // below force a full replay, because they change which records exist.
      const rebuild = files.length > 0 && (pendingRebuild || rotatedSet.size > 0 || staleParser);
      rotatedFiles.push(...rotatedSet);

      if (rebuild) {
        nextFiles = {};
        sums = emptySums();
        records = [];
        snapshots.length = 0;
        errors.length = 0;
        unreadable.clear();
        for (const file of files) {
          let chunk;
          try {
            chunk = await readChunk(file, 0);
          } catch (error) {
            errors.push(`${file.relPath}: ${error?.message ?? error}`);
            unreadable.add(file.relPath);
            continue;
          }
          bytesRead += chunk.bytesRead;
          const parsed = parseSessionChunk(chunk.text, initialFileState(), metaOf(file));
          let anchor;
          try {
            anchor = await readBoundaryAnchor(file.path, parsed.state.offset);
            assertFileSnapshot(file, chunk.snapshot);
            snapshots.push({ file, snapshot: chunk.snapshot });
          } catch (error) {
            errors.push(`${file.relPath}: ${error?.message ?? error}`);
            unreadable.add(file.relPath);
            continue;
          }
          records.push(...parsed.records);
          accumulateRecords(sums, parsed.records);
          nextFiles[file.relPath] = {
            offset: parsed.state.offset,
            size: chunk.stat.size,
            mtimeMs: chunk.stat.mtimeMs,
            identity: chunk.identity,
            head: chunk.head,
            anchor,
            state: parsed.state,
          };
        }
        calibration = factorsFromSums(sums);
      }

      // Vanished or unreadable files keep their old cursor and events. A failed
      // rebuild stays pending so restored files are replayed before calibration.
      for (const [relPath, prev] of Object.entries(prevFiles)) {
        if (!(relPath in nextFiles)) nextFiles[relPath] = { ...prev };
      }

      const events = records.map((rec) => {
        const est = calibratedEstimate(calibration, rec);
        return { ...rec, calibratedIn: est.tokensInEst, calibratedOut: est.tokensOutEst };
      });

      let skippedNoEnd = 0;
      let badLines = 0;
      // Incremental runs report the delta; rebuild runs report the all-time total.
      for (const [relPath, fileState] of Object.entries(nextFiles)) {
        const prevState = prevFiles[relPath]?.state;
        const prevCount = rebuild ? 0 : (prevState?.skippedNoEnd ?? 0);
        skippedNoEnd += (fileState.state?.skippedNoEnd ?? 0) - prevCount;
        const prevBad = rebuild ? 0 : (prevState?.badLines ?? 0);
        badLines += (fileState.state?.badLines ?? 0) - prevBad;
      }
      const recordedRecords = records.filter((rec) => rec.tokensIn !== null || rec.tokensOut !== null).length;

      // D56: models whose factor moved while nothing needed re-parsing. Their
      // stored rows are repriced in place by the caller; a rebuild already
      // rewrites every row it touches, so it never asks for this.
      const repricedModels = factorsChanged && !rebuild
        ? Object.keys(calibration).filter((model) => modelSignature(calibration[model]) !== modelSignature(prevCalibration?.[model]))
        : [];

      return {
        events,
        cursor: {
          files: nextFiles,
          sums,
          calibration,
          parserVersion: nextUpgradeVersion(cursor?.parserVersion, parserVersion, !(staleParser && (unreadable.size > 0 || files.length === 0)), 1),
          pendingRebuild: unreadable.size > 0 || (pendingRebuild && files.length === 0),
        },
        filesScanned: files.length,
        scannedFiles: files.map((file) => file.relPath).filter((relPath) => !unreadable.has(relPath)),
        bytesRead,
        badLines,
        recalibrate: repricedModels.length > 0 ? repricedModels : null,
        errors,
        guard: createSnapshotGuard(snapshots),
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

export const qoderAdapter = createQoderAdapter({ id: 'qoder', provider: 'qoder-cn', label: 'Qoder CN', parserVersion: 6 });
export const qoderDesktopAdapter = createQoderAdapter({ id: 'qoder-desktop', provider: 'qoder-desktop', label: 'Qoder Desktop', parserVersion: 5 });
