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

const registry = new Map();

export function registerAdapter(adapter) {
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
    if (!adapter) continue;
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
