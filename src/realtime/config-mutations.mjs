import {
  saveAlertsConfig,
  saveBackupConfig,
  saveModelMappings,
  saveRealtimeConfig,
  saveSourceEnabled,
} from '../config.mjs';

// The five surfaces that write config.json: per-source enablement, the idle
// cadence, scheduled backups, alert muting, and model mappings. Each one has
// the same two obligations in the same order — persist the file, then teach the
// running process the new value.
//
// The order is the whole point. Mutating the in-memory config first made a
// failed write look like a success until the next restart reverted it (D155),
// and every handler was free to get it wrong on its own. Keeping the pair
// together means a handler cannot persist and apply in the wrong order, because
// it never sees the two halves separately.

export function createConfigMutations({ config, configPath }) {
  function commit(save, apply) {
    const path = save();
    apply();
    return path;
  }

  return {
    setSourceEnabled(source, enabled) {
      return commit(
        () => saveSourceEnabled(configPath, source, enabled),
        // Same shape the file gets, so memory and disk cannot drift into two
        // different notions of "enabled but everything else default".
        () => {
          config.sources = { ...(config.sources ?? {}), [source]: { ...(config.sources?.[source] ?? {}), enabled } };
        },
      );
    },

    setIdleInterval(idleIntervalMs) {
      return commit(
        () => saveRealtimeConfig(configPath, { idleIntervalMs }),
        () => { config.realtime = { ...(config.realtime ?? {}), idleIntervalMs }; },
      );
    },

    setBackupEnabled(enabled) {
      return commit(
        () => saveBackupConfig(configPath, { enabled }),
        () => { config.backup = { ...(config.backup ?? {}), enabled }; },
      );
    },

    setAlertsMuted(muted) {
      return commit(
        () => saveAlertsConfig(configPath, { muted }),
        () => { config.alerts = { ...(config.alerts ?? {}), muted }; },
      );
    },

    setModelMappings(mappings) {
      return commit(
        () => saveModelMappings(configPath, mappings),
        () => { config.modelMappings = mappings; },
      );
    },
  };
}
