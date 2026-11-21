import { join, resolve } from 'node:path';

// The memory center keeps its own library under the lens data dir, separate
// from the usage db (schema, backup and migration cycles are independent).
// The embedding and retrieval blocks are consumed from M31 on; defined here
// so the config surface is stable from day one.
export function memoryConfig(config) {
  const block = config.memory ?? {};
  const embedding = block.embedding ?? {};
  const retrieval = block.retrieval ?? {};
  return {
    dbPath: resolve(block.dbPath ?? join(config.dataDir, 'memory.db')),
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
  };
}
