import os from 'node:os';

import { getAdapter } from '../../adapters/index.mjs';
import { deleteManualPrice, latestPriceSummary, upsertPriceRow } from '../../pricing/store.mjs';
import { transitionRecapTodo } from '../../recap/todo-state.mjs';
import { HttpError } from '../../http-error.mjs';
import { readBody as readRequestBody } from '../body.mjs';
import { buildCollectors } from '../collectors.mjs';
import { errorCode, sendError, sendJson } from '../http-router.mjs';

// The mutating surface: every POST /api/* route. Each handler persists first
// and only then lets the running process see the change — the ordering itself
// lives in config-mutations.mjs, and `onDataChanged` is the one place that
// invalidates the read caches after a write lands.

export function createWriteHandlers({
  db,
  config,
  configPath,
  collector,
  mutations,
  accountService,
  onDataChanged,
  onBackupConfigChanged,
  broadcastMute,
  backupRunNow,
  backupStatus,
}) {
  // D17-5: cap the body while streaming, not after 'end' — a malicious or
  // broken client must not make the server buffer an unbounded payload first.
  function readBody(req, res, onParsed, maxBytes = 4096) {
    readRequestBody(req, { maxBytes }).then((payload) => {
      try {
        const result = onParsed(payload);
        if (result && typeof result.catch === 'function') {
          result.catch((error) => sendError(res, error instanceof HttpError ? error.status : 500, errorCode(error, 'internal_error'), error));
        }
      } catch (error) {
        sendError(res, error instanceof HttpError ? error.status : 500, errorCode(error, 'internal_error'), error);
      }
    }).catch((error) => sendError(res, error instanceof HttpError ? error.status : 500, errorCode(error, 'internal_error'), error));
  }

  function mappingText(value, label, required = false) {
    if (value === undefined || value === null || value === '') {
      if (required) throw new Error(`${label} is required`);
      return null;
    }
    if (typeof value !== 'string' || value.trim().length > 200) throw new Error(`${label} must be a short string`);
    return value.trim();
  }

  function normalizeMappings(value) {
    if (!Array.isArray(value) || value.length > 200) throw new Error('mappings must be an array of at most 200 entries');
    return value.map((entry, index) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`mappings[${index}] must be an object`);
      const mapping = {};
      for (const field of ['source', 'provider', 'raw', 'display', 'name']) {
        const text = mappingText(entry[field], field);
        if (text) mapping[field] = text;
      }
      const model = mappingText(entry.model, 'model', true);
      if (!mapping.raw && !mapping.display) throw new Error(`mappings[${index}] needs raw or display`);
      return { ...mapping, model };
    });
  }

  // ARCH-01: the cap belongs to the route (`bodyBytes` in the route table),
  // not to a second copy here. The router hands it down with the request.
  function handleModelMappings(req, res, _url, context = {}) {
    readBody(req, res, (payload) => {
      try {
        const mappings = normalizeMappings(payload.mappings);
        const path = mutations.setModelMappings(mappings);
        onDataChanged();
        return sendJson(res, { ok: true, mappings, configPath: path });
      } catch (error) {
        return sendError(res, 400, 'invalid_model_mapping', error);
      }
    }, context.bodyBytes ?? 4096);
  }

  function priceNumber(value, label, required = false) {
    if (value === undefined || value === null || value === '') {
      if (required) throw new Error(`${label} is required`);
      return null;
    }
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0) throw new Error(`${label} must be a non-negative number`);
    return number;
  }

  function handlePriceSave(req, res) {
    readBody(req, res, (payload) => {
      let row;
      try {
        const modelKey = mappingText(payload.modelKey, 'modelKey', true);
        const priceVersion = mappingText(payload.version, 'version', true);
        const currency = mappingText(payload.currency, 'currency', true)?.toUpperCase();
        const unit = mappingText(payload.unit, 'unit', true);
        const confidence = mappingText(payload.confidence, 'confidence') ?? 'official';
        if (!/^[A-Z]{3}$/.test(currency)) throw new Error('currency must be a 3-letter code');
        if (unit !== '1M tokens') throw new Error('unit must be 1M tokens');
        if (!['official', 'assumed'].includes(confidence)) throw new Error('confidence must be official|assumed');
        row = {
          modelKey,
          source: mappingText(payload.source, 'source'),
          provider: mappingText(payload.provider, 'provider'),
          currency,
          unit,
          input: priceNumber(payload.input, 'input', true),
          output: priceNumber(payload.output, 'output', true),
          cacheRead: priceNumber(payload.cacheRead, 'cacheRead'),
          cacheWrite: priceNumber(payload.cacheWrite, 'cacheWrite'),
          reasoning: priceNumber(payload.reasoning, 'reasoning'),
          version: priceVersion,
          fetchedAt: new Date().toISOString(),
          confidence,
          note: mappingText(payload.note, 'note'),
          isManual: true,
        };
      } catch (error) {
        return sendError(res, 400, 'invalid_price_request', error);
      }
      try {
        const action = upsertPriceRow(db, row);
        onDataChanged();
        return sendJson(res, { ok: true, action, price: latestPriceSummary(db).find((item) =>
          item.modelKey === row.modelKey.toLowerCase()
          && item.source === (row.source ?? '').toLowerCase()
          && item.provider === (row.provider ?? '').toLowerCase()
          && item.version === row.version) });
      } catch (error) {
        return sendError(res, 500, 'internal_error', error);
      }
    });
  }

  function handlePriceDelete(req, res) {
    readBody(req, res, (payload) => {
      try {
        const modelKey = mappingText(payload.modelKey, 'modelKey', true);
        const priceVersion = mappingText(payload.version, 'version', true);
        const deleted = deleteManualPrice(db, {
          modelKey,
          source: mappingText(payload.source, 'source'),
          provider: mappingText(payload.provider, 'provider'),
          version: priceVersion,
        });
        if (!deleted) return sendJson(res, { error: 'manual price not found' }, 404);
        onDataChanged();
        return sendJson(res, { ok: true, deleted });
      } catch (error) {
        return sendError(res, 400, 'invalid_price_request', error);
      }
    });
  }

  // Collector, model-mapping, price and alert mutations all stay on this
  // loopback-bound surface; source ids are checked against the registry.
  function handleCollectorToggle(req, res) {
    readBody(req, res, (payload) => {
      const source = typeof payload.source === 'string' ? payload.source : null;
      if (!source || !getAdapter(source)) return sendJson(res, { error: 'unknown collector' }, 404);
      if (typeof payload.enabled !== 'boolean') return sendJson(res, { error: 'enabled must be a boolean' }, 400);
      const path = mutations.setSourceEnabled(source, payload.enabled);
      // The file is already written; a failing status refresh afterwards must
      // not be reported as "the toggle did not apply" (ROB-04).
      try {
        return sendJson(res, { ok: true, source, enabled: payload.enabled, configPath: path, ...buildCollectors(db, { config, collector }) });
      } catch (error) {
        return sendJson(res, {
          ok: true,
          source,
          enabled: payload.enabled,
          configPath: path,
          warning: `collector status unavailable: ${error?.message ?? error}`,
        });
      }
    });
  }

  // The idle poll cadence is a resident-process setting; changing it re-arms
  // the collector immediately, so no restart is needed.
  const IDLE_CHOICES = new Set([1000, 2000, 5000, 10000]);
  function handleCollectorInterval(req, res) {
    readBody(req, res, (payload) => {
      const idleIntervalMs = Number(payload.idleIntervalMs);
      if (!IDLE_CHOICES.has(idleIntervalMs)) return sendJson(res, { error: 'unsupported idleIntervalMs' }, 400);
      const path = mutations.setIdleInterval(idleIntervalMs);
      const body = { ok: true, idleIntervalMs, configPath: path };
      try {
        collector?.setIntervals?.({ idleIntervalMs });
      } catch (error) {
        // Persisted, but the running collector kept the old cadence. Say so
        // without pretending the write failed (ROB-04).
        body.warning = `cadence persisted but the collector was not re-armed: ${error?.message ?? error}`;
      }
      return sendJson(res, body);
    });
  }

  function handleBackupToggle(req, res) {
    readBody(req, res, async (payload) => {
      if (typeof payload.enabled !== 'boolean') return sendJson(res, { error: 'enabled must be a boolean' }, 400);
      const path = mutations.setBackupEnabled(payload.enabled);
      const body = { ok: true, enabled: payload.enabled, configPath: path, snapshot: null };
      const warnings = [];
      if (payload.enabled && backupRunNow) {
        try {
          body.snapshot = await backupRunNow();
        } catch (error) {
          // The switch is on and persisted; only the first run failed (ROB-04).
          warnings.push(`backup enabled but the first run failed: ${error?.message ?? error}`);
        }
      }
      try {
        onBackupConfigChanged?.();
      } catch (error) {
        warnings.push(`backup config broadcast failed: ${error?.message ?? error}`);
      }
      try {
        body.backup = backupStatus ? backupStatus() : null;
      } catch (error) {
        warnings.push(`backup status unavailable: ${error?.message ?? error}`);
      }
      if (warnings.length) body.warning = warnings.join('; ');
      return sendJson(res, body);
    });
  }

  // POST /api/alerts/mute {muted} silences tray/badge notifications without
  // touching history recording; the flip persists and broadcasts so every
  // connected window and the tray react immediately.
  function handleAlertMute(req, res) {
    readBody(req, res, (payload) => {
      if (typeof payload.muted !== 'boolean') return sendJson(res, { error: 'muted must be a boolean' }, 400);
      const path = mutations.setAlertsMuted(payload.muted);
      broadcastMute(payload.muted);
      return sendJson(res, { ok: true, muted: payload.muted, configPath: path });
    });
  }

  function handleTodoTransition(req, res) {
    readBody(req, res, (payload) => {
      try {
        const todo = transitionRecapTodo(db, {
          todoKey: payload.todoKey,
          action: payload.action,
          expectedVersion: payload.expectedVersion,
          operator: os.userInfo().username,
          note: payload.note,
        });
        onDataChanged();
        return sendJson(res, { ok: true, todo });
      } catch (error) {
        return sendError(res, error instanceof HttpError ? error.status : 400, errorCode(error, 'invalid_todo_request'), error);
      }
    });
  }

  function handleAccountRevoke(req, res) {
    readBody(req, res, async (payload) => {
      if (payload?.confirm !== true || typeof payload.accountId !== 'string' || !payload.accountId) {
        return sendJson(res, { error: 'account revoke requires accountId and confirm=true' }, 400);
      }
      if (!accountService) return sendJson(res, { error: 'account service unavailable' }, 503);
      try {
        const account = await accountService.revoke(payload.accountId);
        onDataChanged();
        return sendJson(res, { ok: true, account });
      } catch (error) {
        const code = error instanceof HttpError ? error.code : 'account_revoke_failed';
        const status = error instanceof HttpError ? error.status : 500;
        return sendError(res, status, code, error);
      }
    });
  }

  return {
    handleModelMappings,
    handlePriceSave,
    handlePriceDelete,
    handleCollectorToggle,
    handleCollectorInterval,
    handleBackupToggle,
    handleAlertMute,
    handleTodoTransition,
    handleAccountRevoke,
  };
}
