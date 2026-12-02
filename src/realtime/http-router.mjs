import { HttpError } from '../http-error.mjs';
import { RangeInputError } from '../time.mjs';
import { credentialScope, trustedLoopbackSource } from './http-auth.mjs';

// HTTP plumbing for the realtime server: how a response is shaped, what counts
// as a client error, and which request reaches which handler. Nothing here
// knows what a usage event or a price is — the handlers decide that.

export function sendJson(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

// Only errors the caller can act on keep their own code. Anything else becomes a
// stable fallback, because an internal message may quote a path, a SQL fragment
// or a credential.
export function errorCode(error, fallback) {
  if (error instanceof HttpError) return error.code;
  if (error instanceof SyntaxError) return 'invalid_json';
  if (error instanceof RangeInputError) return 'invalid_range';
  if (typeof error?.code === 'string' && /^[a-z0-9_.:-]{1,120}$/.test(error.code)) return error.code;
  return fallback;
}

export function sendError(res, status, code, error = null) {
  if (error && status >= 500) console.error(`[lens serve] request failed: ${String(error?.message ?? error)}`);
  return sendJson(res, { error: code }, status);
}

export function requireJson(req, res) {
  const contentType = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    sendError(res, 415, 'invalid_content_type');
    return false;
  }
  return true;
}

// The two endpoints reachable without a token. Matched on the raw URL rather
// than the parsed path because that is what shipped: `/health?x=1` has always
// required a token, and making it public here would silently change the auth
// surface of `/report?range=today` too.
function isPublicUrl(url) {
  return url === '/health' || url === '/report';
}

/**
 * Build the request handler. Returns `(req, res) => Promise<void>` so the
 * caller can hand it straight to `http.createServer`.
 *
 * `getPort` is a function because the real port is only known after listen(0).
 */
export function createHttpRouter({
  routes,
  authToken,
  reportToken = null,
  getPort,
  isTrustedSource = trustedLoopbackSource,
  isAuthenticated = credentialScope,
}) {
  return async function handleRequest(req, res) {
    try {
      if (!isTrustedSource(req, getPort())) return sendJson(res, { error: 'untrusted origin' }, 403);
      const publicUrl = isPublicUrl(req.url);
      // `master` (boot token, Bearer) reaches everything; `report` (the cookie
      // handed to the generated page) is read-only. Every mutation on this
      // surface is a POST, so the method is the whole rule.
      const scope = publicUrl ? null : isAuthenticated(req, authToken, reportToken);
      if (!publicUrl && !scope) return sendJson(res, { error: 'unauthorized' }, 401);
      if (scope === 'report' && req.method !== 'GET') return sendJson(res, { error: 'insufficient_scope' }, 403);
      let url;
      try {
        url = new URL(req.url, 'http://127.0.0.1');
      } catch {
        return sendJson(res, { error: 'invalid_url' }, 400);
      }
      const route = routes.find((entry) => entry.path === url.pathname && (entry.method === '*' || entry.method === req.method));
      if (url.pathname.startsWith('/api/')) {
        // The read side is GET-only and the write side is JSON-only; both are
        // checked before dispatch so a handler never has to defend itself.
        if (req.method === 'POST') {
          if (!requireJson(req, res)) return undefined;
          if (!route) return sendJson(res, { error: 'method_not_allowed' }, 405);
        } else if (req.method !== 'GET') {
          return sendJson(res, { error: 'method not allowed' }, 405);
        }
        if (!route) return sendJson(res, { error: 'not found' }, 404);
        return await route.handler(req, res, url);
      }
      // An optional route with no handler is a surface this build does not
      // offer (usage-only server without MCP), not a routing failure.
      if (route && (!route.optional || route.handler)) return await route.handler(req, res, url);
      return sendJson(res, { error: 'not found' }, 404);
    } catch (error) {
      // Mid-stream the status line is already on the wire; the only honest
      // signal left is to drop the connection.
      if (res.headersSent) return res.destroy();
      return sendError(res, error instanceof HttpError ? error.status : 500, errorCode(error, 'internal_error'), error);
    }
  };
}
