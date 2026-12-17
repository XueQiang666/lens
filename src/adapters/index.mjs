import { fixtureAdapter } from './fixture.mjs';
import { workbuddyAdapter, workbuddyIntlAdapter } from './workbuddy.mjs';
import { zcodeAdapter } from './zcode.mjs';
import { qoderAdapter, qoderDesktopAdapter } from './qoder.mjs';
import { qoderCreditsAdapter } from './qoder-credits.mjs';
import { raccoonAdapter } from './raccoon.mjs';
import { dshAdapter } from './dsh.mjs';
import { codebuddyAdapter } from './codebuddy.mjs';
import { minimaxAdapter } from './minimax.mjs';
import { codeartsAdapter } from './codearts.mjs';
import { miaoshouAdapter } from './miaoshou.mjs';
import { doubaoworkAdapter } from './doubaowork.mjs';
import { stepcodeAdapter } from './stepcode.mjs';
import { codexAdapter } from './codex.mjs';
import { claudeCodeAdapter } from './claude-code.mjs';
import { piAdapter } from './pi.mjs';
import { piDesktopAdapter } from './pi-desktop.mjs';

const registry = new Map();

export function registerAdapter(adapter) {
  if (registry.has(adapter.id)) throw new Error(`duplicate adapter id: ${adapter.id}`);
  registry.set(adapter.id, adapter);
  return adapter;
}

export function getAdapter(id) {
  return registry.get(id) ?? null;
}

export function listAdapters() {
  return [...registry.values()].map((adapter) => adapter.id);
}

export function resolveAdapters(config, { only = null, includeDisabled = false } = {}) {
  const wanted = only ? [only] : Object.keys(config?.sources ?? {});
  const resolved = [];

  for (const id of wanted) {
    const adapter = registry.get(id);
    if (!adapter) throw new Error(`unknown source: ${id}; available sources: ${listAdapters().join(', ')}`);
    if (adapter.chunked && (typeof adapter.parseState !== 'function' || typeof adapter.serializeState !== 'function')) {
      throw new Error(`chunked adapter ${id} requires parseState() and serializeState()`);
    }
    const sourceConfig = config?.sources?.[id] ?? {};
    if (!includeDisabled && !sourceConfig.enabled) continue;
    resolved.push({ adapter, config: sourceConfig });
  }

  return resolved;
}

registerAdapter(fixtureAdapter);
registerAdapter(workbuddyAdapter);
registerAdapter(workbuddyIntlAdapter);
registerAdapter(zcodeAdapter);
registerAdapter(qoderAdapter);
registerAdapter(qoderCreditsAdapter);
registerAdapter(qoderDesktopAdapter);
registerAdapter(raccoonAdapter);
registerAdapter(dshAdapter);
registerAdapter(codebuddyAdapter);
registerAdapter(minimaxAdapter);
registerAdapter(codeartsAdapter);
registerAdapter(miaoshouAdapter);
registerAdapter(doubaoworkAdapter);
registerAdapter(stepcodeAdapter);
registerAdapter(codexAdapter);
registerAdapter(claudeCodeAdapter);
registerAdapter(piAdapter);
registerAdapter(piDesktopAdapter);
