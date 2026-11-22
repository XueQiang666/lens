import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { DEFAULT_OLLAMA_URL, DEFAULT_RECAP_MODEL } from '../recap/llm.mjs';

// The memory center keeps its own library under the lens data dir, separate
// from the usage db (schema, backup and migration cycles are independent).
// The embedding and retrieval blocks are consumed from M31 on; defined here
// so the config surface is stable from day one. The collect block (M37) drives
// the session auto-capture worker: daily cadence, two extraction legs
// (marker-line heuristic + local-LLM fact extraction), sources individually
// switchable with optional root overrides (tests point these at temp dirs).
export function memoryConfig(config) {
  const block = config.memory ?? {};
  const embedding = block.embedding ?? {};
  const retrieval = block.retrieval ?? {};
  const collect = block.collect ?? {};
  return {
    dbPath: resolve(block.dbPath ?? join(config.dataDir, 'memory.db')),
    // A-8：调用分析 byDay 的本地日期口径跟着用量域的时区走
    timezone: config.timezone ?? 'Asia/Shanghai',
    embedding: {
      provider: embedding.provider ?? 'local',
      localBaseUrl: embedding.localBaseUrl ?? 'http://localhost:11434/v1',
      localModel: embedding.localModel ?? 'bge-m3',
      localDim: embedding.localDim ?? null,
      remoteBaseUrl: embedding.remoteBaseUrl ?? '',
      remoteKeyEnv: embedding.remoteKeyEnv ?? '',
      remoteModel: embedding.remoteModel ?? '',
      remoteDim: embedding.remoteDim ?? null,
      timeoutMs: embedding.timeoutMs ?? 30000,
    },
    retrieval: {
      topK: retrieval.topK ?? 8,
      rrfK: retrieval.rrfK ?? 60,
      decayHalfLifeDays: retrieval.decayHalfLifeDays ?? 30,
      projectBoost: retrieval.projectBoost ?? 1.5,
      contextBudget: retrieval.contextBudget ?? 1500,
    },
    collect: {
      enabled: collect.enabled ?? true,
      intervalHours: collect.intervalHours ?? 24,
      llmEnabled: collect.llmEnabled ?? true,
      llmBaseUrl: collect.llmBaseUrl ?? DEFAULT_OLLAMA_URL,
      llmModel: collect.llmModel ?? DEFAULT_RECAP_MODEL,
      llmTimeoutMs: collect.llmTimeoutMs ?? 120000,
      maxMessagesPerRun: collect.maxMessagesPerRun ?? 20,
      sources: collect.sources ?? {},
    },
  };
}

// Settings-page persistence (M33): merge the memory block into the resolved
// lens.config.json. Key material never passes through here — the remote
// provider reads its secret from the environment by name at call time.
export function saveMemoryConfig(configPath, memoryPatch) {
  const path = resolve(configPath);
  const user = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
  const current = user.memory ?? {};
  const merged = {
    ...current,
    ...memoryPatch,
    embedding: { ...(current.embedding ?? {}), ...(memoryPatch.embedding ?? {}) },
    retrieval: { ...(current.retrieval ?? {}), ...(memoryPatch.retrieval ?? {}) },
    collect: { ...(current.collect ?? {}), ...(memoryPatch.collect ?? {}) },
  };
  user.memory = merged;
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.lens.config.tmp-${process.pid}`);
  writeFileSync(tmp, `${JSON.stringify(user, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
  return path;
}
