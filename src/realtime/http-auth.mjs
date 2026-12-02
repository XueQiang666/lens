import { randomBytes, timingSafeEqual } from 'node:crypto';

export function createBootToken() {
  return randomBytes(32).toString('base64url');
}

// The report page is opened in a browser, which cannot send a Bearer header on
// a plain navigation. It therefore gets a credential of its own — never the
// boot token: `/report` is reachable without authentication, so handing out the
// master credential there would give write access to anything that can open a
// loopback socket (SEC-01).
export function createReportToken() {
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
  return safeEqual(bearer, token);
}

// Two credentials, two scopes. `master` is the boot token (Bearer only) and may
// reach the whole surface; `report` is the cookie minted by `/report` and is
// limited to reads by the router. Neither is accepted in the other's slot.
export function credentialScope(req, token, reportToken = null) {
  if (requestAuthenticated(req, token)) return 'master';
  if (reportToken && safeEqual(cookieValue(req, 'lens_report'), reportToken)) return 'report';
  return null;
}
