import assert from 'node:assert/strict';
import { test } from 'node:test';

import { resolveModelIdentity } from '../src/pricing/model-identity.mjs';
import { defaultConfig } from '../src/config.mjs';

test('default config keeps both mapping forms empty', () => {
  assert.deepEqual(defaultConfig().modelAliases, {});
  assert.deepEqual(defaultConfig().modelMappings, []);
});

test('legacy aliases match either raw or display names', () => {
  const identity = resolveModelIdentity({ modelAliases: { 'Canonical Name': 'vendor/model' } }, {
    modelRaw: 'internal-id',
    modelDisplay: 'canonical name',
  });
  assert.equal(identity.modelKey, 'vendor/model');
  assert.equal(identity.matched, true);
});

test('model identity resolves scoped exact mappings before global aliases', () => {
  const config = {
    modelAliases: { shared: 'global/model' },
    modelMappings: [
      {
        source: 'raccoon',
        provider: 'Qoder CN',
        raw: 'shared',
        model: 'qwen/qwen-max',
        name: 'Qwen-Max',
      },
    ],
  };

  const scoped = resolveModelIdentity(config, {
    source: 'raccoon',
    provider: 'qoder cn',
    modelRaw: 'SHARED',
    modelDisplay: '渠道变体',
  });
  assert.equal(scoped.modelKey, 'qwen/qwen-max');
  assert.equal(scoped.display, 'Qwen-Max');
  assert.equal(scoped.matched, true);
  assert.equal(scoped.raw, 'SHARED');

  const global = resolveModelIdentity(config, {
    source: 'qoder',
    provider: 'Qoder CN',
    modelRaw: 'shared',
    modelDisplay: 'shared',
  });
  assert.equal(global.modelKey, 'global/model');
  assert.equal(global.matched, true);
});
