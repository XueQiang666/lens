import { randomBytes, timingSafeEqual } from 'node:crypto';

export function createBootToken() {
  return randomBytes(32).toString('base64url');
}

function safeEqual(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function trustedLoopbackSource(req, port) {
  const expected = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  if (!expected.has(String(req.headers.host ?? '').toLowerCase())) return false;
  const origin = req.headers.origin;
  if (origin) {
    try {
      const parsed = new URL(origin);
      if (!['http:', 'https:'].includes(parsed.protocol)) return false;
      if (!expected.has(parsed.host.toLowerCase())) return false;
    } catch {
      return false;
    }
  }
  return String(req.headers['sec-fetch-site'] ?? '').toLowerCase() !== 'cross-site';
}

function cookieValue(req, name) {
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return null;
}

export function requestAuthenticated(req, token) {
  const authorization = String(req.headers.authorization ?? '');
  const bearer = authorization.startsWith('Bearer ') ? authorization.slice(7) : null;
  return safeEqual(bearer, token) || safeEqual(cookieValue(req, 'lens_auth'), token);
}
