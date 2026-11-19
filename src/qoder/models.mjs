// Model display-name resolution migrated from token-panel: read the local
// Qoder model catalog cache, fall back to a static map, then the internal key.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const APP_IDS = ['com.qodercn.app.stable', 'com.qoder.app.stable'];

const STATIC_FALLBACK = new Map([
  ['dfmodel', 'DeepSeek-V4-Flash'],
  ['dmodel', 'DeepSeek-V4-Pro'],
  ['gfmodel', 'GLM-5.3-Flash'],
  ['gm51model', 'GLM-5.2'],
  ['gmodel', 'GLM-5.3'],
  ['kmodel_latest', 'Kimi-K3'],
  ['kmodel', 'Kimi-K2.7-Code'],
  ['mmodel', 'MiniMax-M3'],
  ['qfmodel', 'Qwen3.8-Flash'],
  ['qmodel_38max', 'Qwen3.8-Max'],
  ['qmodel_latest', 'Qwen3.7-Max'],
  ['qmodel', 'Qwen3.7-Plus'],
]);

let labelCache = null;

function candidateFiles() {
  const files = [];
  for (const appId of APP_IDS) {
    if (process.platform === 'win32' && process.env.APPDATA) {
      files.push(path.join(process.env.APPDATA, appId, 'dynamic-text', 'qoder.v1.json'));
    } else if (process.platform === 'darwin') {
      files.push(path.join(os.homedir(), 'Library', 'Application Support', appId, 'dynamic-text', 'qoder.v1.json'));
    } else {
      files.push(path.join(os.homedir(), '.config', appId, 'dynamic-text', 'qoder.v1.json'));
    }
  }
  const qoderHome = process.env.QODER_HOME || path.join(os.homedir(), '.qoder-cn');
  files.push(path.join(qoderHome, '.auth', 'dynamic-texts.json'));
  files.push(path.join(os.homedir(), '.qoder', '.auth', 'dynamic-texts.json'));
  return files;
}

export function loadModelLabels() {
  if (labelCache) return labelCache;
  const labels = {};
  for (const file of candidateFiles()) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const zh = parsed?.data?.zh;
      if (zh && typeof zh === 'object') {
        for (const key of Object.keys(zh)) {
          const match = key.match(/^model\.([a-z0-9_]+)\.label$/i);
          if (match && typeof zh[key] === 'string' && zh[key] && !(match[1] in labels)) labels[match[1]] = zh[key];
        }
      }
      for (const key of Object.keys(parsed ?? {})) {
        const match = key.match(/^modelSelector\.item\.([a-z0-9_]+)$/i);
        if (match && typeof parsed[key] === 'string' && parsed[key] && !(match[1] in labels)) labels[match[1]] = parsed[key];
      }
    } catch {
      // try next candidate
    }
  }
  labelCache = labels;
  return labels;
}

export function resolveModelName(internal) {
  if (!internal) return 'unknown';
  const labels = loadModelLabels();
  if (labels[internal]) return labels[internal];
  if (STATIC_FALLBACK.has(internal)) return STATIC_FALLBACK.get(internal);
  return internal;
}
