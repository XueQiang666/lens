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
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

import { runBackup } from './backup.mjs';
import { OffsiteError, sealFile } from './offsite.mjs';

export const SNAPSHOT_ROOT = 'snapshots';
export const MANIFEST_NAME = 'manifest.jsonl';
export const ENVELOPE_PATTERN = /^lens-(\d{4}-\d{2}-\d{2}-\d{6})(?:-(\d+))?\.db\.enc$/;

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
  return { repo, branch, keep, stagingDir, passphraseFile, intervalMinutes };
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

// Align staging with the remote. A remote that does not have the branch yet
// (first push) returns false; an unborn local branch is checked out from the
// remote; otherwise the local commits are replayed on top. A rebase conflict is
// aborted and surfaced so the operator resolves it by hand; nothing is forced.
function alignToRemote({ stagingDir, branch, git }) {
  const fetched = git(stagingDir, ['fetch', 'origin', branch], { allowFailure: true });
  if (fetched.status !== 0) return false;
  const hasHead = git(stagingDir, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true }).status === 0;
  if (!hasHead) {
    // An unborn branch cannot be rebased. Forcing the checkout is safe here:
    // the only untracked file is the `.gitignore` this module just wrote, and
    // there are no local commits to lose.
    git(stagingDir, ['checkout', '-f', '-B', branch, `origin/${branch}`]);
    return true;
  }
  const rebased = git(stagingDir, ['rebase', `origin/${branch}`], { allowFailure: true });
  if (rebased.status !== 0) {
    git(stagingDir, ['rebase', '--abort'], { allowFailure: true });
    throw new OffsiteError('offsite_git_failed', `cannot replay local staging onto origin/${branch}; resolve manually in ${stagingDir}`);
  }
  return true;
}

export function syncWithRemote({ stagingDir, branch, git }) {
  return alignToRemote({ stagingDir, branch, git });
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

function commitIfDirty({ stagingDir, message, git }) {
  const status = git(stagingDir, ['status', '--porcelain']);
  if (String(status.stdout).trim() === '') return false;
  git(stagingDir, ['add', '-A']);
  // Fail closed: a plaintext SQLite file in the index is exactly the leak the
  // encryption step exists to prevent.
  const tracked = git(stagingDir, ['ls-files', '--cached']).stdout.split('\n').filter(Boolean);
  const offenders = tracked.filter((name) => /\.(db|db-wal|db-shm|db-journal|sqlite|sqlite-wal|sqlite-shm)$/i.test(name));
  if (offenders.length > 0) {
    throw new OffsiteError('offsite_plaintext_staged', `refusing to commit plaintext database files: ${offenders.join(', ')}`);
  }
  git(stagingDir, ['commit', '-m', message]);
  return true;
}

// Full pipeline: snapshot, encrypt into the staging repo, commit, push.
export function pushOffsite({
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
}) {
  ensureStagingRepo({ stagingDir, repo, branch, git });
  syncWithRemote({ stagingDir, branch, git });

  // Local retention stays independent: the snapshot is kept under backupsDir
  // for the local `backup restore` flow, and the remote keeps its own count.
  const snapshot = runBackup({ dbPath, backupsDir, keep: null, now, countQuery });
  const deviceSegment = safeSegment(deviceId, 'local');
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
  const committed = commitIfDirty({
    stagingDir,
    message: `snapshot ${deviceSegment} ${now.toISOString()}`,
    git,
  });
  if (committed) git(stagingDir, ['push', '-u', 'origin', branch]);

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
    committed,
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
  alignToRemote({ stagingDir, branch, git });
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
  };
}
