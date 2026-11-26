import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const FILE_NAME = 'serve-auth.json';

function tokenPath(dataDir) {
  return join(dataDir, FILE_NAME);
}

export function writeServeAuth(dataDir, payload) {
  mkdirSync(dataDir, { recursive: true });
  const target = tokenPath(dataDir);
  const tmp = join(dataDir, `.${FILE_NAME}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`);
  try {
    writeFileSync(tmp, `${JSON.stringify(payload)}\n`, { encoding: 'utf8', mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, target);
    chmodSync(target, 0o600);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
  return target;
}

export function readServeAuth(dataDir, { port = null } = {}) {
  try {
    const value = JSON.parse(readFileSync(tokenPath(dataDir), 'utf8'));
    if (value?.version !== 1 || typeof value.token !== 'string' || value.token.length < 32) return null;
    if (!Number.isInteger(value.port) || value.port < 1 || value.port > 65535) return null;
    if (port !== null && value.port !== port) return null;
    return value;
  } catch {
    return null;
  }
}

export function clearServeAuth(dataDir, token) {
  const current = readServeAuth(dataDir);
  if (!current || current.token !== token) return false;
  try {
    unlinkSync(tokenPath(dataDir));
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}
