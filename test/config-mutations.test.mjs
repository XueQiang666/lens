import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { createConfigMutations } from '../src/realtime/config-mutations.mjs';
import { makeTempHome } from './helpers.mjs';

// A config object shaped like the one the server runs on: every slice present,
// so "the failed write changed nothing" is a meaningful comparison.
function baseConfig() {
  return {
    timezone: 'Asia/Shanghai',
    sources: { zcode: { enabled: true } },
    realtime: { activeIntervalMs: 1000, idleIntervalMs: 5000 },
    backup: { enabled: false },
    alerts: { muted: false },
    modelMappings: [],
  };
}

function existingConfig(dir) {
  const path = join(dir, 'lens.config.json');
  // Seed the file with the same object the server holds in memory: the
  // interesting claim is that a write touches one slice and leaves the rest of
  // both copies alone, which needs both copies to start out equal.
  writeFileSync(path, `${JSON.stringify(baseConfig(), null, 2)}\n`, 'utf8');
  return path;
}

// Each surface is checked separately: the ordering rule is only worth having if
// it holds for all five, not just the one that broke.
const SURFACES = [
  ['setSourceEnabled', (mutations) => mutations.setSourceEnabled('zcode', false)],
  ['setIdleInterval', (mutations) => mutations.setIdleInterval(1000)],
  ['setBackupEnabled', (mutations) => mutations.setBackupEnabled(true)],
  ['setAlertsMuted', (mutations) => mutations.setAlertsMuted(true)],
  ['setModelMappings', (mutations) => mutations.setModelMappings([{ model: 'x', display: 'y' }])],
];

test('a failed write leaves the running config untouched on every surface', () => {
  const { dir, cleanup } = makeTempHome();
  try {
    // A directory where the file belongs makes the read fail after the path is
    // resolved, so the failure lands inside the mutation itself.
    const configPath = join(dir, 'lens.config.json');
    mkdirSync(configPath);

    for (const [name, run] of SURFACES) {
      const config = baseConfig();
      const before = structuredClone(config);
      const mutations = createConfigMutations({ config, configPath });
      assert.throws(() => run(mutations), `${name} must surface the write failure`);
      // D155: applying first made the UI report success until the next restart
      // reverted it. Reversing the two steps in commit() must turn this red.
      assert.deepEqual(config, before, `${name} must not touch the running config when the write fails`);
    }
  } finally {
    cleanup();
  }
});

test('a successful write leaves file and memory in the same shape', () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const configPath = existingConfig(dir);
    const config = baseConfig();
    const mutations = createConfigMutations({ config, configPath });

    mutations.setSourceEnabled('fixture', false);

    const onDisk = JSON.parse(readFileSync(configPath, 'utf8'));
    // A source with no prior entry must end up as {enabled:false} on both
    // sides; anything else and a restart would enable what the UI shows off.
    assert.deepEqual(config.sources.fixture, { enabled: false });
    assert.deepEqual(onDisk.sources.fixture, { enabled: false });
    assert.deepEqual(config.sources.zcode, { enabled: true }, 'other sources keep their own settings');
    assert.deepEqual(onDisk.sources.zcode, { enabled: true });
  } finally {
    cleanup();
  }
});

test('each surface writes only its own slice', () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const configPath = existingConfig(dir);
    const config = baseConfig();
    const mutations = createConfigMutations({ config, configPath });

    mutations.setIdleInterval(2000);
    mutations.setAlertsMuted(true);

    const onDisk = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.deepEqual(onDisk.realtime, { activeIntervalMs: 1000, idleIntervalMs: 2000 }, 'the other cadence is preserved from the file');
    assert.deepEqual(onDisk.alerts, { muted: true });
    assert.deepEqual(onDisk.sources, { zcode: { enabled: true } }, 'an unrelated surface is untouched');
    assert.deepEqual(onDisk.backup, { enabled: false });
  } finally {
    cleanup();
  }
});

test('model mappings replace the list instead of merging into it', () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const configPath = existingConfig(dir);
    const config = baseConfig();
    const mutations = createConfigMutations({ config, configPath });

    mutations.setModelMappings([{ model: 'a', display: 'A' }]);
    const next = [{ model: 'b', display: 'B' }];
    mutations.setModelMappings(next);

    assert.deepEqual(config.modelMappings, next);
    assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')).modelMappings, next);
  } finally {
    cleanup();
  }
});

test('the write returns the path it actually wrote', () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const configPath = existingConfig(dir);
    const mutations = createConfigMutations({ config: baseConfig(), configPath });
    // resolveConfigPath may pick a different existing candidate, so handlers
    // echo whatever the mutation reports rather than the path they passed in.
    assert.equal(mutations.setBackupEnabled(true), configPath);
  } finally {
    cleanup();
  }
});
