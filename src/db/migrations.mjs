import { createHash } from 'node:crypto';

import { STOP_REASON_ALIASES } from '../store/stop-reason.mjs';

export const CURRENT_SCHEMA_VERSION = 25;

const QODER_TURN_PRIORITY_TRIGGERS = `
CREATE TRIGGER trg_usage_credit_turn_insert
AFTER INSERT ON usage_event
WHEN NEW.turn_id IS NOT NULL AND NEW.credits IS NOT NULL
BEGIN
  UPDATE usage_event
     SET credits_excluded = COALESCE(credits_excluded, NEW.credits), credits = NULL
   WHERE id = NEW.id
     AND EXISTS (SELECT 1 FROM credit_event c
                  WHERE c.source = NEW.source AND c.session_id = NEW.session_id AND c.turn_id = NEW.turn_id);
END;

CREATE TRIGGER trg_usage_credit_turn_update
AFTER UPDATE OF source, session_id, turn_id, credits ON usage_event
BEGIN
  UPDATE usage_event
     SET credits = CASE WHEN NEW.credits IS NOT NULL THEN NEW.credits ELSE OLD.credits_excluded END,
         credits_excluded = NULL
   WHERE id = NEW.id
     AND OLD.credits_excluded IS NOT NULL
     AND (NEW.source IS NOT OLD.source OR NEW.session_id IS NOT OLD.session_id
          OR NEW.turn_id IS NOT OLD.turn_id OR NEW.credits IS NOT OLD.credits);
  UPDATE usage_event
     SET credits_excluded = credits, credits = NULL
   WHERE id = NEW.id
     AND credits IS NOT NULL
     AND EXISTS (SELECT 1 FROM credit_event c
                  WHERE c.source = NEW.source AND c.session_id = NEW.session_id AND c.turn_id = NEW.turn_id);
END;

CREATE TRIGGER trg_credit_turn_usage_insert
AFTER INSERT ON credit_event
WHEN NEW.turn_id IS NOT NULL
BEGIN
  UPDATE usage_event
     SET credits_excluded = COALESCE(credits_excluded, credits), credits = NULL
   WHERE source = NEW.source AND session_id = NEW.session_id AND turn_id = NEW.turn_id
     AND credits IS NOT NULL;
END;

CREATE TRIGGER trg_credit_turn_usage_update
AFTER UPDATE OF turn_id, session_id, source ON credit_event
WHEN OLD.turn_id IS NOT NULL OR NEW.turn_id IS NOT NULL
BEGIN
  UPDATE usage_event
     SET credits = credits_excluded, credits_excluded = NULL
   WHERE source = OLD.source AND session_id = OLD.session_id AND turn_id = OLD.turn_id
     AND credits_excluded IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM credit_event c
                     WHERE c.source = OLD.source AND c.session_id = OLD.session_id AND c.turn_id = OLD.turn_id);
  UPDATE usage_event
     SET credits_excluded = credits, credits = NULL
   WHERE source = NEW.source AND session_id = NEW.session_id AND turn_id = NEW.turn_id
     AND credits IS NOT NULL;
END;

CREATE TRIGGER trg_credit_turn_usage_delete
AFTER DELETE ON credit_event
WHEN OLD.turn_id IS NOT NULL
BEGIN
  UPDATE usage_event
     SET credits = credits_excluded, credits_excluded = NULL
   WHERE source = OLD.source AND session_id = OLD.session_id AND turn_id = OLD.turn_id
     AND credits_excluded IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM credit_event c
                     WHERE c.source = OLD.source AND c.session_id = OLD.session_id AND c.turn_id = OLD.turn_id);
END;
`;

export const migrations = [
  {
    version: 1,
    name: 'init',
    up(db) {
      db.exec(`
CREATE TABLE usage_event (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  event_id TEXT NOT NULL,
  session_id TEXT,
  project_key TEXT,
  project_path TEXT,
  agent_role TEXT,
  model_raw TEXT,
  model_display TEXT,
  provider TEXT,
  ts_utc TEXT NOT NULL,
  ts_local_day TEXT,
  input_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  output_tokens INTEGER,
  reasoning_tokens INTEGER,
  text_output_tokens INTEGER,
  think_output_tokens INTEGER,
  total_tokens INTEGER,
  token_quality TEXT NOT NULL DEFAULT 'unknown',
  ttft_ms INTEGER,
  text_ttft_ms INTEGER,
  think_ttft_ms INTEGER,
  sse_connect_ms INTEGER,
  duration_ms INTEGER,
  generation_ms INTEGER,
  output_tps REAL,
  timing_quality TEXT NOT NULL DEFAULT 'unknown',
  chunk_stats_json TEXT,
  credits REAL,
  credit_unit TEXT,
  status TEXT,
  stop_reason TEXT,
  raw_ref TEXT,
  ingested_at TEXT NOT NULL,
  UNIQUE(source, event_id)
);

CREATE INDEX idx_event_ts ON usage_event(ts_utc);
CREATE INDEX idx_event_day ON usage_event(ts_local_day);
CREATE INDEX idx_event_source_ts ON usage_event(source, ts_utc);
CREATE INDEX idx_event_project_ts ON usage_event(project_key, ts_utc);
CREATE INDEX idx_event_model_ts ON usage_event(model_display, ts_utc);
CREATE INDEX idx_event_session ON usage_event(session_id);

CREATE TABLE session (
  source TEXT NOT NULL,
  session_id TEXT NOT NULL,
  project_key TEXT,
  project_path TEXT,
  title TEXT,
  agent_role TEXT,
  started_at TEXT,
  updated_at TEXT,
  meta_json TEXT,
  PRIMARY KEY(source, session_id)
);

CREATE TABLE project (
  key TEXT PRIMARY KEY,
  path TEXT,
  display_name TEXT,
  aliases_json TEXT
);

CREATE TABLE source_state (
  source TEXT PRIMARY KEY,
  cursor_json TEXT,
  last_ok_at TEXT,
  last_error TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE ingest_run (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  files_scanned INTEGER NOT NULL DEFAULT 0,
  bytes_read INTEGER NOT NULL DEFAULT 0,
  rows_new INTEGER NOT NULL DEFAULT 0,
  rows_dup INTEGER NOT NULL DEFAULT 0,
  rows_bad INTEGER NOT NULL DEFAULT 0,
  error TEXT
);

CREATE INDEX idx_ingest_source_time ON ingest_run(source, started_at);

CREATE TABLE model_price (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  model_key TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'CNY',
  unit TEXT NOT NULL DEFAULT '1M tokens',
  input_price REAL,
  output_price REAL,
  cache_read_price REAL,
  cache_write_price REAL,
  peak_rule_json TEXT,
  version TEXT,
  source_url TEXT,
  fetched_at TEXT NOT NULL,
  UNIQUE(model_key, version)
);

CREATE TABLE calibration (
  model_raw TEXT NOT NULL,
  direction TEXT NOT NULL,
  factor REAL NOT NULL,
  sample_count INTEGER NOT NULL DEFAULT 0,
  sample_tokens INTEGER NOT NULL DEFAULT 0,
  version TEXT NOT NULL,
  computed_at TEXT NOT NULL,
  PRIMARY KEY(model_raw, direction, version)
);
`);
    },
  },
  {
    version: 2,
    name: 'split-workbuddy-intl',
    // Up to v0.1.20 the single `workbuddy` source pointed at ~/.workbuddy-ai,
    // which belongs to the international build. Domestic and international
    // installs are now separate sources: re-label the rows and cursors already
    // ingested so the domestic source starts clean instead of mixing both.
    up(db) {
      db.exec(`
UPDATE usage_event SET source = 'workbuddy-intl' WHERE source = 'workbuddy';
UPDATE session SET source = 'workbuddy-intl' WHERE source = 'workbuddy';
UPDATE source_state SET source = 'workbuddy-intl' WHERE source = 'workbuddy';
UPDATE ingest_run SET source = 'workbuddy-intl' WHERE source = 'workbuddy';
`);
    },
  },
  {
    version: 3,
    name: 'normalize-stop-reason',
    // Backfill history written before ingest-time normalization: map synonym
    // spellings onto the canonical vocabulary, and turn qoder-family zero
    // durations into NULL — their logs carry no measured span, so 0 was a
    // fake "instant request" reading, not a measurement.
    up(db) {
      const mapReason = db.prepare('UPDATE usage_event SET stop_reason = ? WHERE stop_reason = ?');
      for (const [alias, canonical] of Object.entries(STOP_REASON_ALIASES)) {
        mapReason.run(canonical, alias);
      }
      db.exec(`
UPDATE usage_event SET duration_ms = NULL
 WHERE duration_ms = 0 AND source IN ('qoder', 'qoder-desktop');
`);
    },
  },
  {
    version: 4,
    name: 'calibration-deviation',
    // Per-direction deviation distribution of calibrated estimates against
    // recorded samples; NULL when fewer than two samples exist.
    up(db) {
      db.exec(`
ALTER TABLE calibration ADD COLUMN dev_mean REAL;
ALTER TABLE calibration ADD COLUMN dev_p50 REAL;
ALTER TABLE calibration ADD COLUMN dev_p90 REAL;
`);
    },
  },
  {
    version: 5,
    name: 'source-coverage-snapshot',
    // Latest coverage audit per source (WorkBuddy enqueue/start/end totals and
    // missing-end attribution), persisted so reconcile can report it.
    up(db) {
      db.exec('ALTER TABLE source_state ADD COLUMN coverage_json TEXT;');
    },
  },
  {
    version: 6,
    name: 'alert-history',
    // Threshold alerts (daily budget / request tokens / ttft / error rate).
    // History is always recorded; mute only silences notifications.
    up(db) {
      db.exec(`
CREATE TABLE IF NOT EXISTS alert (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts_utc TEXT NOT NULL,
  ts_local_day TEXT NOT NULL,
  kind TEXT NOT NULL,
  source TEXT,
  value REAL,
  threshold REAL,
  message TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_alert_ts ON alert(ts_utc);
CREATE INDEX IF NOT EXISTS idx_alert_kind_source ON alert(kind, source, ts_utc);
`);
    },
  },
  {
    version: 7,
    name: 'model-price-provenance',
    // Cost view needs the reasoning-token differential and, more importantly,
    // provenance: which price rows came straight from an official list
    // ("official") and which were borrowed from a sibling model ("assumed").
    up(db) {
      db.exec(`
ALTER TABLE model_price ADD COLUMN reasoning_price REAL;
ALTER TABLE model_price ADD COLUMN confidence TEXT;
ALTER TABLE model_price ADD COLUMN note TEXT;
ALTER TABLE model_price ADD COLUMN aliases_json TEXT;
`);
    },
  },
  {
    version: 8,
    name: 'recap-session-capture',
    // Recap keeps structural facts only: per-day message/tool/file counts and
    // rule-matched todo quotes (<=60 chars). No message bodies, no assistant
    // text. One row per session per local day so any window is a plain range.
    up(db) {
      db.exec(`
CREATE TABLE recap_session (
  source TEXT NOT NULL,
  session_id TEXT NOT NULL,
  project_key TEXT,
  project_path TEXT,
  model TEXT,
  subagent INTEGER NOT NULL DEFAULT 0,
  first_ts TEXT,
  last_ts TEXT,
  meta_json TEXT,
  PRIMARY KEY(source, session_id)
);
CREATE INDEX idx_recap_session_project ON recap_session(project_key);

CREATE TABLE recap_day (
  source TEXT NOT NULL,
  session_id TEXT NOT NULL,
  day_key TEXT NOT NULL,
  project_key TEXT,
  messages INTEGER NOT NULL DEFAULT 0,
  tools INTEGER NOT NULL DEFAULT 0,
  tool_json TEXT,
  files_json TEXT,
  first_ts TEXT,
  last_ts TEXT,
  PRIMARY KEY(source, session_id, day_key)
);
CREATE INDEX idx_recap_day_key ON recap_day(day_key);
CREATE INDEX idx_recap_day_project ON recap_day(project_key);

CREATE TABLE recap_todo (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  session_id TEXT NOT NULL,
  ts_utc TEXT NOT NULL,
  project_key TEXT,
  quote TEXT NOT NULL,
  UNIQUE(source, session_id, ts_utc, quote)
);
CREATE INDEX idx_recap_todo_ts ON recap_todo(ts_utc);

CREATE TABLE recap_skill (
  skill TEXT PRIMARY KEY,
  usage_count INTEGER NOT NULL DEFAULT 0,
  last_used_at TEXT,
  updated_at TEXT NOT NULL
);
`);
    },
  },
  {
    version: 9,
    name: 'model-price-channel-scope',
    // One actual model can be sold through several editor/provider channels at
    // different rates. Scope is part of price identity; manual rows are marked
    // so a later catalog refresh cannot silently replace a user correction.
    // v8 had no origin flag; only the exact bundled snapshot is known automatic.
    up(db) {
      db.exec(`
ALTER TABLE model_price RENAME TO model_price_v8;
CREATE TABLE model_price (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  model_key TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT '',
  is_manual INTEGER NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'CNY',
  unit TEXT NOT NULL DEFAULT '1M tokens',
  input_price REAL,
  output_price REAL,
  cache_read_price REAL,
  cache_write_price REAL,
  reasoning_price REAL,
  peak_rule_json TEXT,
  version TEXT,
  source_url TEXT,
  fetched_at TEXT NOT NULL,
  confidence TEXT,
  note TEXT,
  aliases_json TEXT,
  UNIQUE(model_key, version, source, provider)
);
INSERT INTO model_price
  (id, model_key, source, provider, is_manual, currency, unit, input_price, output_price,
   cache_read_price, cache_write_price, reasoning_price, peak_rule_json, version,
   source_url, fetched_at, confidence, note, aliases_json)
SELECT id, model_key, '', '',
       CASE WHEN version = '2026.09.24'
                 AND fetched_at = '2026-09-23T10:00:00+08:00'
                 AND source_url LIKE 'https://%'
            THEN 0 ELSE 1 END,
       currency, unit, input_price, output_price, cache_read_price, cache_write_price, reasoning_price,
       peak_rule_json, version, source_url, fetched_at, confidence, note, aliases_json
  FROM model_price_v8;
DROP TABLE model_price_v8;
CREATE INDEX idx_model_price_scope ON model_price(source, provider, model_key);
`);
    },
  },
  {
    version: 10,
    name: 'qoder-turn-credits',
    // Qoder CN 0.5.12+ moved actual charged Credits out of transcripts and
    // into the app database. A turn is not a model request: keep it separate
    // so credit sync never inflates request counts or fabricates tokens.
    up(db) {
      db.exec(`
CREATE TABLE credit_event (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  event_id TEXT NOT NULL,
  session_id TEXT,
  turn_id TEXT,
  project_key TEXT,
  project_path TEXT,
  model_raw TEXT,
  model_display TEXT,
  provider TEXT,
  ts_utc TEXT NOT NULL,
  ts_local_day TEXT NOT NULL,
  credits REAL NOT NULL,
  credit_unit TEXT NOT NULL,
  agent_role TEXT,
  status TEXT,
  token_quality TEXT NOT NULL DEFAULT 'unknown',
  timing_quality TEXT NOT NULL DEFAULT 'unknown',
  raw_ref TEXT,
  ingested_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(source, event_id)
);
CREATE INDEX idx_credit_event_ts ON credit_event(ts_utc);
CREATE INDEX idx_credit_event_day ON credit_event(ts_local_day);
CREATE INDEX idx_credit_event_source_ts ON credit_event(source, ts_utc);
CREATE INDEX idx_credit_event_project_ts ON credit_event(project_key, ts_utc);
CREATE INDEX idx_credit_event_model_ts ON credit_event(model_display, model_raw);
CREATE INDEX idx_credit_event_session ON credit_event(session_id);
`);
    },
  },
  {
    version: 11,
    name: 'aggregate-ingest-errors',
    up(db) {
      db.exec(`
ALTER TABLE ingest_run ADD COLUMN error_fingerprint TEXT;
ALTER TABLE ingest_run ADD COLUMN error_count INTEGER NOT NULL DEFAULT 1;
ALTER TABLE ingest_run ADD COLUMN active INTEGER NOT NULL DEFAULT 1;
ALTER TABLE ingest_run ADD COLUMN rows_removed INTEGER NOT NULL DEFAULT 0;
UPDATE ingest_run SET active = 0 WHERE error IS NULL;
CREATE INDEX idx_ingest_source_finished ON ingest_run(source, finished_at, id);
CREATE UNIQUE INDEX idx_ingest_active_error ON ingest_run(source, error_fingerprint)
  WHERE active = 1 AND error_fingerprint IS NOT NULL;
`);
    },
  },
  {
    version: 12,
    name: 'repair-ingest-audit-state',
    up(db) {
      db.exec(`
ALTER TABLE ingest_run ADD COLUMN rows_updated INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ingest_run ADD COLUMN state_transition INTEGER NOT NULL DEFAULT 0;
UPDATE ingest_run SET active = 0 WHERE error IS NULL OR error_fingerprint IS NULL;
`);
    },
  },
  {
    version: 13,
    name: 'doubaowork-transcript-activity',
    // DoubaoWork has no request IDs, request timestamps or usage records. Keep
    // its visible-transcript replay estimate in a separate session-level table
    // so it can never inflate request counts, credits or cost reports.
    up(db) {
      db.exec(`
CREATE TABLE activity_session (
  source TEXT NOT NULL,
  session_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  agent_role TEXT,
  started_at TEXT,
  started_local_day TEXT,
  records_total INTEGER NOT NULL DEFAULT 0 CHECK(records_total >= 0),
  user_records INTEGER NOT NULL DEFAULT 0 CHECK(user_records >= 0),
  assistant_records INTEGER NOT NULL DEFAULT 0 CHECK(assistant_records >= 0),
  tool_records INTEGER NOT NULL DEFAULT 0 CHECK(tool_records >= 0),
  visible_user_tokens INTEGER NOT NULL DEFAULT 0 CHECK(visible_user_tokens >= 0),
  visible_assistant_output_tokens INTEGER NOT NULL DEFAULT 0 CHECK(visible_assistant_output_tokens >= 0),
  visible_tool_result_tokens INTEGER NOT NULL DEFAULT 0 CHECK(visible_tool_result_tokens >= 0),
  visible_input_replay_tokens INTEGER NOT NULL DEFAULT 0 CHECK(visible_input_replay_tokens >= 0),
  visible_total_replay_tokens INTEGER NOT NULL DEFAULT 0 CHECK(visible_total_replay_tokens >= 0),
  token_quality TEXT NOT NULL DEFAULT 'estimated',
  calibration_status TEXT NOT NULL DEFAULT 'uncalibrated',
  estimate_method TEXT NOT NULL,
  raw_ref TEXT NOT NULL,
  file_size INTEGER NOT NULL DEFAULT 0 CHECK(file_size >= 0),
  file_mtime_ms REAL,
  ingested_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(source, session_id, agent_id),
  UNIQUE(source, raw_ref)
);
CREATE INDEX idx_activity_session_day ON activity_session(started_local_day);
CREATE INDEX idx_activity_session_source_day ON activity_session(source, started_local_day);
CREATE INDEX idx_activity_session_role ON activity_session(source, agent_role);
`);
    },
  },
  {
    version: 14,
    name: 'qoder-turn-credit-priority',
    up(db) {
      db.exec(`
ALTER TABLE usage_event ADD COLUMN turn_id TEXT;
ALTER TABLE usage_event ADD COLUMN credits_excluded REAL;
CREATE INDEX idx_usage_event_turn ON usage_event(source, session_id, turn_id);
CREATE INDEX idx_credit_event_turn ON credit_event(source, session_id, turn_id);

${QODER_TURN_PRIORITY_TRIGGERS}
`);
    },
  },
  {
    version: 15,
    name: 'qoder-turn-credit-priority-rebind',
    up(db) {
      db.exec(`
UPDATE usage_event
   SET credits = COALESCE(credits, credits_excluded), credits_excluded = NULL
 WHERE source = 'qoder' AND credits_excluded IS NOT NULL;
UPDATE usage_event
   SET credits_excluded = credits, credits = NULL
 WHERE source = 'qoder' AND turn_id IS NOT NULL AND credits IS NOT NULL
   AND EXISTS (SELECT 1 FROM credit_event c
                WHERE c.source = usage_event.source AND c.session_id = usage_event.session_id
                  AND c.turn_id = usage_event.turn_id);

DROP TRIGGER trg_usage_credit_turn_insert;
DROP TRIGGER trg_usage_credit_turn_update;
DROP TRIGGER trg_credit_turn_usage_insert;
DROP TRIGGER trg_credit_turn_usage_update;
DROP TRIGGER trg_credit_turn_usage_delete;

${QODER_TURN_PRIORITY_TRIGGERS}
`);
    },
  },
  {
    version: 16,
    name: 'account-security-foundation',
    up(db) {
      db.exec(`
CREATE TABLE credit_account (
  account_id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  alias TEXT NOT NULL,
  provider_subject_hash TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','authorized','expired','revoked')),
  credential_ref TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_credit_account_subject ON credit_account(source, provider_subject_hash)
  WHERE provider_subject_hash IS NOT NULL;
CREATE INDEX idx_credit_account_source_status ON credit_account(source, status);

CREATE TABLE account_sync_state (
  account_id TEXT PRIMARY KEY REFERENCES credit_account(account_id) ON DELETE CASCADE,
  last_attempt_at TEXT,
  last_success_at TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK(consecutive_failures >= 0),
  next_retry_at TEXT,
  last_error_code TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_account_sync_retry ON account_sync_state(next_retry_at);

CREATE TABLE account_audit (
  audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL REFERENCES credit_account(account_id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  result TEXT NOT NULL,
  error_code TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_account_audit_account_time ON account_audit(account_id, created_at DESC);
`);
    },
  },
  {
    version: 17,
    name: 'recap-todo-workflow',
    up(db) {
      db.exec(`
CREATE TABLE recap_todo_state (
  todo_key TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'candidate' CHECK(status IN ('candidate','confirmed','done','ignored')),
  previous_status TEXT CHECK(previous_status IN ('candidate','confirmed','done','ignored')),
  version INTEGER NOT NULL DEFAULT 0 CHECK(version >= 0),
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
);
CREATE INDEX idx_recap_todo_state_status ON recap_todo_state(status, updated_at DESC);

CREATE TABLE recap_todo_audit (
  audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
  todo_key TEXT NOT NULL,
  from_status TEXT NOT NULL,
  to_status TEXT NOT NULL,
  action TEXT NOT NULL,
  operator TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_recap_todo_audit_key_time ON recap_todo_audit(todo_key, audit_id DESC);
`);
    },
  },
  {
    version: 18,
    name: 'usage-token-estimates',
    up(db) {
      // D56: keep the raw (uncalibrated) estimate next to the calibrated
      // amount so a calibration factor change can be applied with one UPDATE
      // instead of re-reading every session file. Without these columns the
      // only way to reprice history was a full rebuild.
      db.exec(`
ALTER TABLE usage_event ADD COLUMN tokens_in_est INTEGER;
ALTER TABLE usage_event ADD COLUMN tokens_out_est INTEGER;
CREATE INDEX idx_event_source_model ON usage_event(source, model_raw);
`);
    },
  },
  {
    version: 19,
    name: 'recap-todo-full-text-identity',
    up(db) {
      db.exec(`
ALTER TABLE recap_todo RENAME TO recap_todo_legacy;
CREATE TABLE recap_todo (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  session_id TEXT NOT NULL,
  ts_utc TEXT NOT NULL,
  project_key TEXT,
  quote TEXT NOT NULL,
  text_hash TEXT,
  UNIQUE(source, session_id, ts_utc, text_hash)
);
`);
      const rows = db.prepare('SELECT id, source, session_id, ts_utc, project_key, quote FROM recap_todo_legacy').all();
      const insert = db.prepare(`INSERT INTO recap_todo
        (id, source, session_id, ts_utc, project_key, quote, text_hash) VALUES (?, ?, ?, ?, ?, ?, ?)`);
      for (const row of rows) {
        const textHash = createHash('sha256').update(row.quote).digest('hex');
        insert.run(row.id, row.source, row.session_id, row.ts_utc, row.project_key, row.quote, textHash);
        const identity = [row.source, row.session_id, row.ts_utc];
        const oldKey = createHash('sha256').update(JSON.stringify([...identity, row.quote])).digest('hex');
        const newKey = createHash('sha256').update(JSON.stringify([...identity, textHash])).digest('hex');
        if (oldKey !== newKey) {
          db.prepare('UPDATE recap_todo_state SET todo_key = ? WHERE todo_key = ?').run(newKey, oldKey);
          db.prepare('UPDATE recap_todo_audit SET todo_key = ? WHERE todo_key = ?').run(newKey, oldKey);
        }
      }
      db.exec(`
DROP TABLE recap_todo_legacy;
CREATE INDEX idx_recap_todo_ts ON recap_todo(ts_utc);
CREATE UNIQUE INDEX idx_recap_todo_legacy_quote
  ON recap_todo(source, session_id, ts_utc, quote) WHERE text_hash IS NULL;
`);
    },
  },
  {
    version: 20,
    name: 'recap-todo-key-index',
    up(db) {
      db.exec('ALTER TABLE recap_todo ADD COLUMN todo_key TEXT');
      const rows = db.prepare('SELECT id, source, session_id, ts_utc, quote, text_hash FROM recap_todo').all();
      const update = db.prepare('UPDATE recap_todo SET todo_key = ? WHERE id = ?');
      for (const row of rows) {
        const key = createHash('sha256').update(JSON.stringify([
          row.source, row.session_id, row.ts_utc, row.text_hash ?? row.quote,
        ])).digest('hex');
        update.run(key, row.id);
      }
      db.exec('CREATE UNIQUE INDEX idx_recap_todo_key ON recap_todo(todo_key)');
    },
  },
  {
    version: 21,
    name: 'cleanup-account-orphans',
    up(db) {
      const sync = db.prepare(`DELETE FROM account_sync_state
        WHERE NOT EXISTS (SELECT 1 FROM credit_account a WHERE a.account_id = account_sync_state.account_id)`).run();
      const audit = db.prepare(`DELETE FROM account_audit
        WHERE NOT EXISTS (SELECT 1 FROM credit_account a WHERE a.account_id = account_audit.account_id)`).run();
      return {
        removedOrphans: {
          account_sync_state: Number(sync.changes),
          account_audit: Number(audit.changes),
        },
      };
    },
  },
  {
    version: 22,
    name: 'model-price-nonnegative-guards',
    // Catalog validation and upsertPriceRow guard the known write paths; these
    // triggers make the invariant hold for any future writer too (D141).
    up(db) {
      db.exec(`
CREATE TRIGGER trg_model_price_nonnegative_insert
BEFORE INSERT ON model_price
WHEN COALESCE(NEW.input_price, 0) < 0
  OR COALESCE(NEW.output_price, 0) < 0
  OR COALESCE(NEW.cache_read_price, 0) < 0
  OR COALESCE(NEW.cache_write_price, 0) < 0
  OR COALESCE(NEW.reasoning_price, 0) < 0
BEGIN
  SELECT RAISE(ABORT, 'model_price prices must be non-negative');
END;

CREATE TRIGGER trg_model_price_nonnegative_update
BEFORE UPDATE OF input_price, output_price, cache_read_price, cache_write_price, reasoning_price ON model_price
WHEN COALESCE(NEW.input_price, 0) < 0
  OR COALESCE(NEW.output_price, 0) < 0
  OR COALESCE(NEW.cache_read_price, 0) < 0
  OR COALESCE(NEW.cache_write_price, 0) < 0
  OR COALESCE(NEW.reasoning_price, 0) < 0
BEGIN
  SELECT RAISE(ABORT, 'model_price prices must be non-negative');
END;
`);
    },
  },
  {
    version: 23,
    name: 'backfill-output-tps',
    // dsh and codebuddy record a step window but no first-chunk marker; the
    // adapters now derive the rate from that window, so history is filled with
    // the same lower-bound caliber instead of staying NULL. Raccoon already
    // has true rates where its generation window exists; only the rows missing
    // that window fall back to the step window, and rows whose window is
    // shorter than their own TTFT are anchor-corrupted and keep NULL.
    up(db) {
      const stepWindow = db
        .prepare(
          `UPDATE usage_event
              SET output_tps = output_tokens * 1000.0 / duration_ms
            WHERE source IN ('dsh', 'codebuddy')
              AND output_tps IS NULL
              AND duration_ms > 0
              AND output_tokens IS NOT NULL`,
        )
        .run();
      const raccoon = db
        .prepare(
          `UPDATE usage_event
              SET output_tps = output_tokens * 1000.0 / duration_ms
            WHERE source = 'raccoon'
              AND output_tps IS NULL
              AND duration_ms > 0
              AND output_tokens IS NOT NULL
              AND (ttft_ms IS NULL OR duration_ms >= ttft_ms)`,
        )
        .run();
      return { output_tps: Number(stepWindow.changes + raccoon.changes) };
    },
  },
  {
    version: 24,
    name: 'clear-dsh-fake-ttft',
    // Parser v6 and older copied the whole step window into ttft_ms, so every
    // dsh row had ttft equal to duration. Those rows have no stream anchor to
    // recover from inside the database, so the value is cleared and the current
    // PARSER_VERSION rebuild re-reads the files for the real split.
    //
    // DATA-03: the old value is copied to an archive table first. The rebuild
    // only happens for a source that is configured and readable; a user who
    // stopped using dsh, or whose session directory is gone, would otherwise
    // lose the only copy of that history permanently. The copy is additive and
    // never read by the app — it exists so the clear can be undone by hand.
    up(db) {
      db.exec(`
CREATE TABLE IF NOT EXISTS migration_backup_dsh_ttft (
  event_id TEXT NOT NULL,
  source TEXT NOT NULL,
  ts_utc TEXT,
  ttft_ms INTEGER,
  saved_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_migration_backup_dsh_ttft_event
  ON migration_backup_dsh_ttft(event_id);
`);
      const saved = db
        .prepare(
          `INSERT OR IGNORE INTO migration_backup_dsh_ttft (event_id, source, ts_utc, ttft_ms, saved_at)
           SELECT event_id, source, ts_utc, ttft_ms, ?
             FROM usage_event
            WHERE source = 'dsh' AND ttft_ms IS NOT NULL`,
        )
        .run(new Date().toISOString());
      const cleared = db
        .prepare(`UPDATE usage_event SET ttft_ms = NULL WHERE source = 'dsh' AND ttft_ms IS NOT NULL`)
        .run();
      return { ttft_ms: Number(cleared.changes), ttft_backup: Number(saved.changes) };
    },
  },
  {
    version: 25,
    name: 'device-provenance-and-merge-ledger',
    // M58/M59: rows imported from another machine keep their origin device so a
    // merged database can still say "this event came from device X". Local rows
    // default to 'local' because this database is the truth for this machine;
    // the export path maps 'local' to the configured device id inside the shard
    // it writes.
    //
    // The table-level UNIQUE(source, event_id) is deliberately kept. Rebuilding
    // usage_event to widen the key would mean recreating every index and the
    // four credit-dedup triggers inside a migration — a large blast radius for
    // a case that is rare by construction (same source + event id means the
    // same request). Cross-device identical rows therefore dedupe through that
    // constraint, and a same-id-but-different-content collision is preserved in
    // `merge_conflict` instead of being silently dropped.
    up(db) {
      db.exec(`
ALTER TABLE usage_event ADD COLUMN device_id TEXT NOT NULL DEFAULT 'local';
ALTER TABLE credit_event ADD COLUMN device_id TEXT NOT NULL DEFAULT 'local';
ALTER TABLE activity_session ADD COLUMN device_id TEXT NOT NULL DEFAULT 'local';

CREATE INDEX idx_event_device_ts ON usage_event(device_id, ts_utc);
CREATE INDEX idx_credit_event_device_ts ON credit_event(device_id, ts_utc);
CREATE INDEX idx_activity_device_day ON activity_session(device_id, started_local_day);

CREATE TABLE merge_state (
  key TEXT PRIMARY KEY,
  value_json TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE merge_conflict (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id TEXT NOT NULL,
  source TEXT NOT NULL,
  event_id TEXT NOT NULL,
  table_name TEXT NOT NULL,
  reason TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  detected_at TEXT NOT NULL,
  UNIQUE(device_id, table_name, source, event_id)
);
`);
    },
  },
];
