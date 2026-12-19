// M61: offsite sync — publish encrypted snapshots to a private Git repo.
//
// The pipeline is deliberately one-way and boring:
//
//   runBackup (VACUUM INTO) -> sealFile (LENSBKP1) -> staging repo -> git push
//
// Only `.enc` envelopes and a plaintext `manifest.jsonl` (size/digest metadata,
// never row contents) are committed. The staging `.gitignore` excludes every
// SQLite sidecar as a second line of defence, and `pushOffsite` refuses to
// commit if a plaintext `.db` ever reaches the index.
//
// Credentials belong to git, not to this module: HTTPS uses the configured
// credential helper and SSH uses the user's key. No token is read from argv,
// written to disk, or logged here. `GIT_TERMINAL_PROMPT=0` keeps an unattended
// run from hanging on a password prompt; set it to 1 to allow the prompt.
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

import { runBackup } from './backup.mjs';
import { acquireFileMutex } from './file-mutex.mjs';
import { OffsiteError, sealFile, unsealFile } from './offsite.mjs';
import { commitExportWatermark, exportShard, importShard, inspectShard, readMergeStates } from './shard.mjs';

export const SNAPSHOT_ROOT = 'snapshots';
export const SHARD_ROOT = 'shards';
export const MANIFEST_NAME = 'manifest.jsonl';
export const ENVELOPE_PATTERN = /^lens-(\d{4}-\d{2}-\d{2}-\d{6})(?:-(\d+))?\.db\.enc$/;
export const SHARD_ENVELOPE_PATTERN = /^lens-shard-(\d{8}T\d{9}Z)(?:-(\d+))?\.db\.enc$/;

// Auto-sync cadences offered by the desktop panel and `backup sync --interval`.
// Minutes, not cron: one number survives in the config file, drives the single
// in-app timer, and needs no extra parser on the CLI. 0 means "manual only".
export const SYNC_INTERVALS = [5, 15, 30, 60, 1440];

const INTERVAL_UNITS = { m: 1, h: 60, d: 1440 };

// Returns null for anything that is not an offered cadence so callers can tell
// "off" (0) from "typo" and reject the typo instead of silently disabling sync.
export function parseSyncInterval(value) {
  if (typeof value === 'number') {
    if (value === 0) return 0;
    return SYNC_INTERVALS.includes(value) ? value : null;
  }
  if (value === null || value === undefined) return null;
  const text = String(value).trim().toLowerCase();
  if (text === '') return null;
  if (text === 'off' || text === 'none') return 0;
  const match = /^(\d+)([mhd])?$/.exec(text);
  if (!match) return null;
  const minutes = Number(match[1]) * (match[2] ? INTERVAL_UNITS[match[2]] : 1);
  if (minutes === 0) return 0;
  return SYNC_INTERVALS.includes(minutes) ? minutes : null;
}

export function normalizeSyncInterval(value) {
  return parseSyncInterval(value) ?? 0;
}

const GITIGNORE = `# Written by lens offsite sync. Plaintext must never be committed.
*.db
*.db-wal
*.db-shm
*.db-journal
*.sqlite
*.sqlite-wal
*.sqlite-shm
.tmp-*
`;

function safeSegment(value, fallback) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text === '') return fallback;
  const cleaned = text.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '_');
  return cleaned === '' ? fallback : cleaned;
}

// The config value wins; the data directory is only the fallback so a caller
// that never configured a staging path still gets a predictable location.
export function resolveOffsiteSettings(config) {
  const raw = config?.backup?.offsite ?? {};
  const repo = typeof raw.repo === 'string' && raw.repo.trim() !== '' ? raw.repo.trim() : null;
  const branch = typeof raw.branch === 'string' && raw.branch.trim() !== '' ? raw.branch.trim() : 'main';
  const keep = Number.isSafeInteger(raw.keep) && raw.keep > 0 ? raw.keep : 4;
  const shardsKeep = Number.isSafeInteger(raw.shardsKeep) && raw.shardsKeep > 0 ? raw.shardsKeep : 14;
  const stagingDir = typeof raw.stagingDir === 'string' && raw.stagingDir.trim() !== ''
    ? resolve(raw.stagingDir)
    : join(config.dataDir, 'offsite');
  // Only the path is stored; the passphrase itself never touches config.
  const passphraseFile = typeof raw.passphraseFile === 'string' && raw.passphraseFile.trim() !== ''
    ? expandHome(raw.passphraseFile.trim())
    : null;
  // A hand-edited config may hold a typo; an unknown cadence degrades to
  // "manual only" instead of throwing on every status read.
  const intervalMinutes = normalizeSyncInterval(raw.intervalMinutes);
  return { repo, branch, keep, shardsKeep, stagingDir, passphraseFile, intervalMinutes };
}

function expandHome(value) {
  return value.startsWith('~') ? join(homedir(), value.slice(1)) : value;
}

// A sync runner is parameterised so tests can drive git without a real remote
// and so the CLI can report the exact failing command instead of a stack trace.
export function createGitRunner({ spawn = spawnSync, env = process.env } = {}) {
  return function git(cwd, args, { allowFailure = false } = {}) {
    const result = spawn('git', args, {
      cwd,
      encoding: 'utf8',
      env: { ...env, GIT_TERMINAL_PROMPT: env.GIT_TERMINAL_PROMPT ?? '0' },
      maxBuffer: 16 * 1024 * 1024,
    });
    if (result.error?.code === 'ENOENT') {
      throw new OffsiteError('offsite_git_missing', 'git executable not found on PATH; install Git or add it to PATH');
    }
    if (result.error) {
      throw new OffsiteError('offsite_git_failed', `git ${args[0]} failed: ${result.error.message}`);
    }
    if (result.status !== 0 && !allowFailure) {
      const detail = String(result.stderr || result.stdout || '').trim().split('\n').slice(-3).join(' | ');
      throw new OffsiteError('offsite_git_failed', `git ${args.join(' ')} failed${detail ? `: ${detail}` : ''}`);
    }
    return result;
  };
}

function ensureGitignore(stagingDir) {
  const file = join(stagingDir, '.gitignore');
  if (!existsSync(file)) appendFileSync(file, GITIGNORE, 'utf8');
}

// `git init` only on a staging directory without `.git`; a re-run must never
// reset an existing clone or discard its history.
export function ensureStagingRepo({ stagingDir, repo, branch, git }) {
  if (!repo) throw new OffsiteError('offsite_repo_missing', 'no offsite repo configured; pass --repo <url> or set backup.offsite.repo');
  mkdirSync(stagingDir, { recursive: true });
  ensureGitignore(stagingDir);
  if (!existsSync(join(stagingDir, '.git'))) {
    git(stagingDir, ['init', '-b', branch]);
  }
  ensureCommitIdentity(stagingDir, git);
  const current = git(stagingDir, ['remote', 'get-url', 'origin'], { allowFailure: true });
  const url = current.status === 0 ? String(current.stdout).trim() : '';
  if (!url) {
    git(stagingDir, ['remote', 'add', 'origin', repo]);
  } else if (url !== repo) {
    git(stagingDir, ['remote', 'set-url', 'origin', repo]);
  }
  return stagingDir;
}

// A commit needs an author. The staging repo belongs to this tool, so when the
// machine has no git identity at all (common on a fresh Windows install) it is
// filled in here, repo-locally, instead of failing an unattended backup with
// "unable to auto-detect email address". A user-supplied identity is never
// overridden: only an empty `user.email` triggers the fallback.
function ensureCommitIdentity(stagingDir, git) {
  const email = git(stagingDir, ['config', '--get', 'user.email'], { allowFailure: true });
  const configured = email.status === 0 ? String(email.stdout).trim() : '';
  if (configured) return;
  git(stagingDir, ['config', 'user.email', 'lens@localhost']);
  git(stagingDir, ['config', 'user.name', 'lens offsite sync']);
}

// The lock file sits beside the staging directory, never inside it: anything
// inside staging is picked up by `git add -A` and could be committed.
export function offsiteLockPath(stagingDir) {
  return join(dirname(resolve(stagingDir)), 'lens-offsite.lock');
}

function withOffsiteLock(stagingDir, fn) {
  const lockPath = offsiteLockPath(stagingDir);
  mkdirSync(dirname(lockPath), { recursive: true });
  const release = acquireFileMutex(lockPath, {
    code: 'offsite_sync_busy',
    message: 'another offsite sync is already running',
  });
  try {
    return fn();
  } finally {
    release();
  }
}

function manifestLineSet(text) {
  const lines = [];
  const seen = new Set();
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.trim();
    if (!line || seen.has(line)) continue;
    seen.add(line);
    lines.push(line);
  }
  return lines;
}

function mergeManifestText(localText, remoteText) {
  const lines = manifestLineSet(remoteText);
  const seen = new Set(lines);
  for (const line of manifestLineSet(localText)) {
    if (seen.has(line)) continue;
    seen.add(line);
    lines.push(line);
  }
  return lines.length ? `${lines.join('\n')}\n` : null;
}

// Own-device folders are moved beside staging during a remote refresh so the
// checkout cannot touch them and git never sees the temporary location.
function preserveOwnDirs({ stagingDir, devices }) {
  const saved = [];
  const seen = new Set();
  for (const device of devices) {
    if (!device || device === 'local' || seen.has(device)) continue;
    seen.add(device);
    for (const root of [SNAPSHOT_ROOT, SHARD_ROOT]) {
      const dir = join(stagingDir, root, device);
      if (!existsSync(dir)) continue;
      const temp = join(dirname(resolve(stagingDir)), `.lens-preserve-${root}-${device}-${process.pid}-${randomBytes(4).toString('hex')}`);
      renameSync(dir, temp);
      saved.push({ dir, temp });
    }
  }
  return saved;
}

function restoreOwnDirs(saved) {
  for (const item of saved) {
    if (!existsSync(item.temp)) continue;
    mkdirSync(dirname(item.dir), { recursive: true });
    rmSync(item.dir, { recursive: true, force: true });
    renameSync(item.temp, item.dir);
  }
}

// Refresh staging from the remote while keeping this device's own folders and
// manifest lines. The remote branch carries one rolling commit (latest state
// only), so a failed push never piles up old snapshots to re-upload later.
function prepareRollingWorktree({ stagingDir, branch, preserveDevices = [], git }) {
  const manifestPath = join(stagingDir, MANIFEST_NAME);
  const localManifest = existsSync(manifestPath) ? readFileSync(manifestPath, 'utf8') : '';
  const fetched = git(stagingDir, ['fetch', 'origin', branch], { allowFailure: true });
  const remoteRef = `origin/${branch}`;
  const remoteVerified = fetched.status === 0
    && git(stagingDir, ['rev-parse', '--verify', remoteRef], { allowFailure: true }).status === 0;
  const expectedRemoteSha = remoteVerified
    ? String(git(stagingDir, ['rev-parse', remoteRef]).stdout).trim()
    : null;
  const saved = preserveOwnDirs({ stagingDir, devices: preserveDevices });
  try {
    if (remoteVerified) {
      git(stagingDir, ['checkout', '-f', '-B', branch, remoteRef]);
    } else {
      git(stagingDir, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`], { allowFailure: true });
    }
    restoreOwnDirs(saved);
    saved.length = 0;
    const remoteManifest = remoteVerified && existsSync(manifestPath) ? readFileSync(manifestPath, 'utf8') : '';
    const merged = mergeManifestText(localManifest, remoteManifest);
    if (merged !== null) writeFileSync(manifestPath, merged, 'utf8');
    ensureGitignore(stagingDir);
  } finally {
    for (const item of saved) rmSync(item.temp, { recursive: true, force: true });
  }
  return { hasRemote: remoteVerified, expectedRemoteSha };
}

// Replaces the branch tip with a single parentless commit holding the current
// worktree. Old blobs become unreachable and are compacted away.
function commitRollingRoot({ stagingDir, branch, message, git }) {
  git(stagingDir, ['add', '-A']);
  const tracked = git(stagingDir, ['ls-files', '--cached']).stdout.split('\n').filter(Boolean);
  const offenders = tracked.filter((name) => /\.(db|db-wal|db-shm|db-journal|sqlite|sqlite-wal|sqlite-shm)$/i.test(name));
  if (offenders.length > 0) {
    throw new OffsiteError('offsite_plaintext_staged', `refusing to commit plaintext database files: ${offenders.join(', ')}`);
  }
  const tree = String(git(stagingDir, ['write-tree']).stdout).trim();
  const commit = String(git(stagingDir, ['commit-tree', tree, '-m', message]).stdout).trim();
  git(stagingDir, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`], { allowFailure: true });
  git(stagingDir, ['reset', '--hard', commit]);
  return commit;
}

function rollingPushArgs(branch, expectedRemoteSha) {
  const args = ['push', '-u'];
  if (expectedRemoteSha) args.push(`--force-with-lease=${branch}:${expectedRemoteSha}`);
  args.push('origin', branch);
  return args;
}

function compactStagingHistory({ stagingDir, git }) {
  // FETCH_HEAD pins the pre-rewrite commit and would stop gc from pruning the
  // old blobs; it is transient metadata, safe to drop before compacting.
  for (const transient of ['FETCH_HEAD', 'ORIG_HEAD']) {
    try { rmSync(join(stagingDir, '.git', transient), { force: true }); } catch { /* best effort */ }
  }
  git(stagingDir, ['reflog', 'expire', '--expire=now', '--all'], { allowFailure: true });
  git(stagingDir, ['gc', '--prune=now', '--quiet'], { allowFailure: true });
}

function publishRollingState({ stagingDir, branch, message, preserveDevices, git, attempts = 3, state }) {
  let current = state;
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (attempt > 1) {
      try {
        current = prepareRollingWorktree({ stagingDir, branch, preserveDevices, git });
      } catch (error) {
        lastError = error;
        continue;
      }
    }
    const commit = commitRollingRoot({ stagingDir, branch, message, git });
    const pushed = git(stagingDir, rollingPushArgs(branch, current.expectedRemoteSha), { allowFailure: true });
    if (pushed.status === 0) {
      compactStagingHistory({ stagingDir, git });
      return { committed: true, attempts: attempt, commit };
    }
    const detail = String(pushed.stderr || pushed.stdout || '').trim().split('\n').slice(-3).join(' | ');
    lastError = new OffsiteError('offsite_git_failed', `git push failed: ${detail || 'unknown error'}`);
  }
  throw lastError ?? new OffsiteError('offsite_git_failed', 'git push failed');
}

function envelopeOrder(a, b) {
  const am = ENVELOPE_PATTERN.exec(a);
  const bm = ENVELOPE_PATTERN.exec(b);
  if (!am || !bm) return a.localeCompare(b);
  if (am[1] !== bm[1]) return bm[1].localeCompare(am[1]);
  return Number(bm[2] ?? 1) - Number(am[2] ?? 1);
}

export function listEnvelopes(stagingDir) {
  const root = join(stagingDir, SNAPSHOT_ROOT);
  if (!existsSync(root)) return [];
  const items = [];
  for (const device of readdirSync(root)) {
    const dir = join(root, device);
    if (!existsSync(dir) || !statSync(dir).isDirectory()) continue;
    for (const name of readdirSync(dir)) {
      if (!ENVELOPE_PATTERN.test(name)) continue;
      const path = join(dir, name);
      const stat = statSync(path);
      items.push({
        file: `${SNAPSHOT_ROOT}/${device}/${name}`,
        device,
        name,
        path,
        bytes: stat.size,
        mtime: stat.mtime.toISOString(),
      });
    }
  }
  items.sort((a, b) => envelopeOrder(a.name, b.name));
  return items;
}

export function parseManifest(text) {
  const entries = [];
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    try {
      const value = JSON.parse(trimmed);
      if (value && typeof value.file === 'string') entries.push(value);
    } catch {
      // A malformed line is ignored: the file list is still authoritative.
    }
  }
  return entries;
}

export function readManifest(stagingDir) {
  const file = join(stagingDir, MANIFEST_NAME);
  if (!existsSync(file)) return [];
  return parseManifest(readFileSync(file, 'utf8'));
}

export function appendManifest(stagingDir, entry) {
  mkdirSync(stagingDir, { recursive: true });
  appendFileSync(join(stagingDir, MANIFEST_NAME), `${JSON.stringify(entry)}\n`, 'utf8');
}

// Keep the newest `keep` envelopes for one device. Older files are deleted from
// the worktree; the following `git add -A` turns that into a deletion commit.
// The manifest stays append-only so the history of what was published survives
// the prune.
export function pruneEnvelopes({ stagingDir, deviceId, keep, order = envelopeOrder }) {
  const dir = join(stagingDir, SNAPSHOT_ROOT, safeSegment(deviceId, 'local'));
  if (!existsSync(dir)) return [];
  const names = readdirSync(dir).filter((name) => ENVELOPE_PATTERN.test(name)).sort(order);
  const removed = names.slice(keep);
  for (const name of removed) rmSync(join(dir, name), { force: true });
  return removed;
}

// Full pipeline: snapshot, encrypt into the staging repo, commit, push.
export function pushOffsite(options = {}) {
  if (!options.stagingDir) throw new OffsiteError('offsite_staging_required', 'pushOffsite requires stagingDir');
  return withOffsiteLock(options.stagingDir, () => pushOffsiteUnlocked(options));
}

function pushOffsiteUnlocked({
  dbPath,
  backupsDir,
  stagingDir,
  repo,
  branch = 'main',
  deviceId,
  deviceName = null,
  keep = 4,
  passphrase,
  now = new Date(),
  git = createGitRunner(),
  countQuery = 'usage_event',
  maxPushAttempts = 3,
}) {
  ensureStagingRepo({ stagingDir, repo, branch, git });
  const deviceSegment = safeSegment(deviceId, 'local');
  const preserveDevices = [deviceSegment];
  const prepared = prepareRollingWorktree({ stagingDir, branch, preserveDevices, git });

  // Local retention stays independent: the snapshot is kept under backupsDir
  // for the local `backup restore` flow, and the remote keeps its own count.
  const snapshot = runBackup({ dbPath, backupsDir, keep: null, now, countQuery });
  const envelopeName = `${basename(snapshot.path)}.enc`;
  const envelopeRel = `${SNAPSHOT_ROOT}/${deviceSegment}/${envelopeName}`;
  const envelopeAbs = join(stagingDir, envelopeRel);
  mkdirSync(join(stagingDir, SNAPSHOT_ROOT, deviceSegment), { recursive: true });

  const sealed = sealFile({ input: snapshot.path, output: envelopeAbs, passphrase });
  appendManifest(stagingDir, {
    file: envelopeRel,
    device: deviceSegment,
    deviceName,
    createdAt: now.toISOString(),
    bytes: sealed.bytes,
    plainSha256: sealed.plainSha256,
    snapshotBytes: snapshot.bytes,
    rows: snapshot.rows,
  });

  const pruned = pruneEnvelopes({ stagingDir, deviceId: deviceSegment, keep });
  const published = publishRollingState({
    stagingDir,
    branch,
    message: `snapshot ${deviceSegment} ${now.toISOString()}`,
    preserveDevices,
    git,
    attempts: maxPushAttempts,
    state: prepared,
  });

  return {
    ok: true,
    repo,
    branch,
    stagingDir,
    envelope: envelopeRel,
    bytes: sealed.bytes,
    plainSha256: sealed.plainSha256,
    snapshotPath: snapshot.path,
    snapshotBytes: snapshot.bytes,
    rows: snapshot.rows,
    pruned,
    committed: published.committed,
    pushAttempts: published.attempts,
  };
}

// Fetch whatever peers published. No decryption here: the caller chooses a
// snapshot and unseals it with the passphrase, which this module never sees.
export function pullOffsite({ stagingDir, branch = 'main', git = createGitRunner() }) {
  if (!existsSync(join(stagingDir, '.git'))) {
    throw new OffsiteError('offsite_not_initialized', `no staging repo at ${stagingDir}; run backup sync first or clone it with --staging`);
  }
  const fetched = git(stagingDir, ['fetch', 'origin', branch], { allowFailure: true });
  if (fetched.status !== 0) {
    throw new OffsiteError('offsite_git_failed', `cannot fetch origin/${branch}: ${String(fetched.stderr || '').trim() || 'unknown error'}`);
  }
  const remoteExists = git(stagingDir, ['rev-parse', '--verify', `origin/${branch}`], { allowFailure: true }).status === 0;
  if (remoteExists) {
    git(stagingDir, ['checkout', '-f', '-B', branch, `origin/${branch}`]);
  }
  return listOffsiteSnapshots({ stagingDir });
}

// Merge the on-disk envelope list with manifest metadata. The manifest is the
// place for digests, but a hand-copied `.enc` still shows up (without metadata)
// rather than being invisible.
export function listOffsiteSnapshots({ stagingDir }) {
  const byFile = new Map(readManifest(stagingDir).map((entry) => [entry.file, entry]));
  return listEnvelopes(stagingDir).map((item) => {
    const meta = byFile.get(item.file) ?? {};
    return {
      file: item.file,
      device: item.device,
      bytes: item.bytes,
      createdAt: meta.createdAt ?? item.mtime,
      plainSha256: meta.plainSha256 ?? null,
      rows: meta.rows ?? null,
    };
  });
}

export function statusOffsite({ stagingDir, repo, branch = 'main', git = createGitRunner() }) {
  const initialized = existsSync(join(stagingDir, '.git'));
  let remote = null;
  let lastCommit = null;
  let dirty = false;
  let branchName = null;
  if (initialized) {
    const url = git(stagingDir, ['remote', 'get-url', 'origin'], { allowFailure: true });
    remote = url.status === 0 ? String(url.stdout).trim() : null;
    const log = git(stagingDir, ['log', '-1', '--format=%h %s'], { allowFailure: true });
    lastCommit = log.status === 0 ? String(log.stdout).trim() || null : null;
    const status = git(stagingDir, ['status', '--porcelain'], { allowFailure: true });
    dirty = status.status === 0 && String(status.stdout).trim() !== '';
    const head = git(stagingDir, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFailure: true });
    branchName = head.status === 0 ? String(head.stdout).trim() : null;
  }
  return {
    repo,
    branch,
    stagingDir,
    initialized,
    remote,
    branchName,
    lastCommit,
    dirty,
    snapshots: listOffsiteSnapshots({ stagingDir }),
    shards: listShardEnvelopes({ stagingDir }),
  };
}

function shardChronological(a, b) {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.file.localeCompare(b.file);
}

// Published shards are `.db.enc` envelopes under shards/<device>/. The manifest
// is the metadata source; a hand-copied envelope still shows up with
// metadataKnown:false and gets inspected after decrypting.
export function listShardEnvelopes({ stagingDir }) {
  const root = join(stagingDir, SHARD_ROOT);
  if (!existsSync(root)) return [];
  const metaByFile = new Map(
    readManifest(stagingDir)
      .filter((entry) => typeof entry.file === 'string' && entry.file.startsWith(`${SHARD_ROOT}/`))
      .map((entry) => [entry.file, entry]),
  );
  const items = [];
  for (const device of readdirSync(root)) {
    const dir = join(root, device);
    if (!existsSync(dir) || !statSync(dir).isDirectory()) continue;
    for (const name of readdirSync(dir)) {
      if (!SHARD_ENVELOPE_PATTERN.test(name)) continue;
      const path = join(dir, name);
      const stat = statSync(path);
      const file = `${SHARD_ROOT}/${device}/${name}`;
      const meta = metaByFile.get(file);
      items.push({
        file,
        device,
        name,
        path,
        bytes: stat.size,
        mtime: stat.mtime.toISOString(),
        createdAt: meta?.createdAt ?? meta?.exportedAt ?? stat.mtime.toISOString(),
        exportedAt: meta?.exportedAt ?? null,
        sinceAt: meta && Object.hasOwn(meta, 'sinceAt') ? meta.sinceAt : null,
        metadataKnown: Boolean(meta),
        deviceId: meta?.deviceId ?? null,
        plainSha256: meta?.plainSha256 ?? null,
        full: meta ? meta.sinceAt === null : null,
        counts: meta?.counts ?? null,
      });
    }
  }
  items.sort(shardChronological);
  return items;
}

export function pruneShardEnvelopes({ stagingDir, deviceId, keep }) {
  const dir = join(stagingDir, SHARD_ROOT, safeSegment(deviceId, 'local'));
  if (!existsSync(dir)) return [];
  const names = readdirSync(dir).filter((name) => SHARD_ENVELOPE_PATTERN.test(name)).sort();
  const limit = Number.isSafeInteger(keep) && keep >= 0 ? keep : names.length;
  const removed = names.slice(0, Math.max(0, names.length - limit));
  for (const name of removed) rmSync(join(dir, name), { force: true });
  return removed;
}

function summarizeShardReport(report) {
  const totals = { inserted: 0, duplicates: 0, conflicts: 0, updated: 0, skipped: 0 };
  for (const counts of Object.values(report ?? {})) {
    for (const key of Object.keys(totals)) totals[key] += counts?.[key] ?? 0;
  }
  return totals;
}

function isRecentFullShard(entries, nowMs, fullEveryMinutes) {
  if (!(fullEveryMinutes > 0)) return false;
  const windowMs = fullEveryMinutes * 60000;
  return entries.some((entry) => {
    if (entry.full !== true) return false;
    const created = Date.parse(entry.createdAt);
    return Number.isFinite(created) && nowMs - created < windowMs;
  });
}

// One automated tick: fetch peers' shards, merge every unseen one, export our
// own incremental shard (a full one at least every `fullEveryMinutes` so a
// peer that missed pruned shards can backfill), seal, commit and push with
// retry. The export watermark is committed only after the push succeeds.
export function syncShards(options = {}) {
  if (!options.stagingDir) throw new OffsiteError('offsite_staging_required', 'syncShards requires stagingDir');
  return withOffsiteLock(options.stagingDir, () => syncShardsUnlocked(options));
}

function syncShardsUnlocked({
  dbPath,
  stagingDir,
  repo,
  branch = 'main',
  deviceId,
  deviceName = null,
  passphrase,
  keep = 14,
  fullEveryMinutes = 1440,
  now = () => new Date(),
  git = createGitRunner(),
  maxPushAttempts = 3,
} = {}) {
  if (!repo) throw new OffsiteError('offsite_repo_missing', 'no offsite repo configured; pass --repo <url> or set backup.offsite.repo');
  if (!dbPath || !existsSync(dbPath)) throw new OffsiteError('offsite_db_missing', `database not found: ${dbPath}`);
  if (!deviceId || deviceId === 'local') throw new OffsiteError('shard_device_required', 'shard sync requires a concrete device id');

  ensureStagingRepo({ stagingDir, repo, branch, git });
  const ownSegment = safeSegment(deviceId, 'local');
  const preserveDevices = [ownSegment];
  const prepared = prepareRollingWorktree({ stagingDir, branch, preserveDevices, git });

  const importStates = new Map(
    readMergeStates(dbPath)
      .filter((row) => row.key.startsWith('import:'))
      .map((row) => [row.key.slice('import:'.length), row.value ?? {}]),
  );

  // ---- pull + merge ----
  const imported = [];
  const gaps = [];
  let skipped = 0;
  const peerEntries = listShardEnvelopes({ stagingDir }).filter((entry) => entry.device !== ownSegment);
  for (const entry of peerEntries) {
    const knownLast = entry.deviceId ? importStates.get(entry.deviceId) : null;
    if (entry.exportedAt && knownLast && entry.exportedAt <= knownLast.shard_exported_at) {
      skipped += 1;
      continue;
    }
    const tempDir = mkdtempSync(join(tmpdir(), 'lens-shard-import-'));
    try {
      const tempShard = join(tempDir, 'shard.db');
      unsealFile({ input: entry.path, output: tempShard, passphrase, expectSha256: entry.plainSha256 ?? null });
      const inspected = inspectShard(tempShard);
      const peerManifest = inspected.manifest;
      const last = importStates.get(peerManifest.device_id) ?? null;
      if (last && peerManifest.exported_at <= last.shard_exported_at) {
        skipped += 1;
        continue;
      }
      const gap = Boolean(peerManifest.since_at) && (!last || last.shard_exported_at < peerManifest.since_at);
      if (gap) {
        gaps.push({
          device: peerManifest.device_id,
          file: entry.file,
          shardSince: peerManifest.since_at,
          lastImported: last?.shard_exported_at ?? null,
        });
      }
      const result = importShard({ dbPath, shardPath: tempShard, now });
      imported.push({
        device: peerManifest.device_id,
        file: entry.file,
        exportedAt: peerManifest.exported_at,
        sinceAt: peerManifest.since_at ?? null,
        gap,
        ...summarizeShardReport(result.report),
        forbidden: result.forbidden,
      });
      importStates.set(peerManifest.device_id, { ...(last ?? {}), shard_exported_at: peerManifest.exported_at });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  // ---- export + seal + push ----
  const exportedAtDate = now();
  const exportedAt = exportedAtDate.toISOString();
  const ownEntries = listShardEnvelopes({ stagingDir }).filter((entry) => entry.device === ownSegment);
  const full = fullEveryMinutes > 0
    ? !isRecentFullShard(ownEntries, exportedAtDate.getTime(), fullEveryMinutes)
    : false;

  const stamp = exportedAt.replace(/[-:.]/g, '');
  let envelopeName = `lens-shard-${stamp}.db.enc`;
  for (let n = 2; existsSync(join(stagingDir, SHARD_ROOT, ownSegment, envelopeName)); n += 1) {
    envelopeName = `lens-shard-${stamp}-${n}.db.enc`;
  }

  const tempDir = mkdtempSync(join(tmpdir(), 'lens-shard-export-'));
  let exported;
  let sealed;
  try {
    const outPath = join(tempDir, 'lens-shard.db');
    exported = exportShard({
      dbPath,
      outPath,
      deviceId,
      deviceName,
      since: full ? 'full' : 'auto',
      now: () => exportedAtDate,
      commitWatermark: false,
    });
    const envelopeAbs = join(stagingDir, SHARD_ROOT, ownSegment, envelopeName);
    mkdirSync(dirname(envelopeAbs), { recursive: true });
    sealed = sealFile({ input: outPath, output: envelopeAbs, passphrase });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }

  const envelopeRel = `${SHARD_ROOT}/${ownSegment}/${envelopeName}`;
  appendManifest(stagingDir, {
    file: envelopeRel,
    kind: 'shard',
    device: ownSegment,
    deviceId,
    deviceName,
    createdAt: exported.exportedAt,
    exportedAt: exported.exportedAt,
    sinceAt: exported.sinceAt ?? null,
    watermarkUsageId: exported.watermarkUsageId,
    contentSha256: exported.contentSha256,
    bytes: sealed.bytes,
    plainSha256: sealed.plainSha256,
    counts: exported.counts,
    full,
  });
  const pruned = pruneShardEnvelopes({ stagingDir, deviceId: ownSegment, keep });
  const published = publishRollingState({
    stagingDir,
    branch,
    message: `shards ${ownSegment} ${exported.exportedAt}`,
    preserveDevices,
    git,
    attempts: maxPushAttempts,
    state: prepared,
  });
  commitExportWatermark({
    dbPath,
    deviceId,
    exportedAt: exported.exportedAt,
    watermarkUsageId: exported.watermarkUsageId,
  });

  return {
    ok: true,
    repo,
    branch,
    stagingDir,
    deviceId,
    pulled: { imported, gaps, skipped },
    pushed: {
      envelope: envelopeRel,
      full,
      exportedAt: exported.exportedAt,
      sinceAt: exported.sinceAt ?? null,
      bytes: sealed.bytes,
      plainSha256: sealed.plainSha256,
      contentSha256: exported.contentSha256,
      counts: exported.counts,
      committed: published.committed,
      attempts: published.attempts,
      pruned,
    },
  };
}
