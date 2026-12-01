const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024;
const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
const DEFAULT_MAX_REDIRECTS = 3;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const ALLOWED_METHODS = new Set(['GET', 'POST']);
const ALLOWED_HEADERS = new Set(['authorization', 'content-type', 'accept', 'if-none-match', 'user-agent']);
const SECRET_QUERY_KEYS = new Set([
  'authorization', 'auth', 'token', 'access_token', 'refresh_token', 'password',
  'passwd', 'secret', 'api_key', 'api-key', 'cookie', 'session', 'sessionid',
  'session_id', 'code', 'credential', 'jwt',
]);
const SAFE_ERROR_CODE = /^(?:invalid_account_api_url|secret_query_parameter|unsupported_account_api_(?:method|header)|request_body_too_large|response_too_large|invalid_redirect|cross_origin_redirect|too_many_redirects|http_[0-9]{3}|invalid_json)$/;

function accountHttpError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function normalizeOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port !== '') throw new Error('invalid origin');
  return url.origin;
}

function validateUrl(value, allowedOrigins) {
  let url;
  try { url = new URL(value); } catch { throw accountHttpError('invalid_account_api_url', 'invalid account API URL'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port !== '' || !allowedOrigins.has(url.origin)) {
    throw accountHttpError('invalid_account_api_url', 'invalid account API URL');
  }
  for (const key of url.searchParams.keys()) {
    if (SECRET_QUERY_KEYS.has(key.toLowerCase())) throw accountHttpError('secret_query_parameter', 'account API URL contains a secret query parameter');
  }
  return url;
}

async function readLimited(response, maxBytes) {
  const chunks = [];
  let total = 0;
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw accountHttpError('response_too_large', 'account API response too large');
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
  } catch (error) {
    try { await reader.cancel(); } catch { /* preserve the original failure */ }
    throw error;
  } finally {
    reader.releaseLock();
  }
  return chunks.join('');
}

export function createAccountHttpClient({
  allowedOrigins,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
  maxRedirects = DEFAULT_MAX_REDIRECTS,
} = {}) {
  const origins = new Set((allowedOrigins ?? []).map(normalizeOrigin));
  if (!origins.size) throw new Error('account HTTP client requires allowed origins');

  return {
    async requestJson({ url: input, method = 'GET', headers = {}, body = null } = {}) {
      let url = validateUrl(input, origins);
      let currentMethod = String(method).toUpperCase();
      if (!ALLOWED_METHODS.has(currentMethod)) throw accountHttpError('unsupported_account_api_method', 'unsupported account API method');
      const headerEntries = Object.entries(headers);
      for (const [key, value] of headerEntries) {
        if (!ALLOWED_HEADERS.has(key.toLowerCase())) throw accountHttpError('unsupported_account_api_header', 'unsupported account API header');
        if (/[\r\n]/.test(String(value))) throw accountHttpError('unsupported_account_api_header', 'unsupported account API header');
      }
      const requestHeaders = Object.fromEntries(headerEntries);
      if (!headerEntries.some(([key]) => key.toLowerCase() === 'user-agent')) requestHeaders['User-Agent'] = 'Lens/account-client';
      let currentBody = body;
      if (currentBody !== null) {
        const encodedBody = typeof currentBody === 'string' ? currentBody : JSON.stringify(currentBody);
        if (Buffer.byteLength(encodedBody) > maxBodyBytes) throw accountHttpError('request_body_too_large', 'account API request body too large');
        currentBody = encodedBody;
      }
      const controller = new AbortController();
      let rejectTimeout;
      const timeout = new Promise((_, reject) => { rejectTimeout = reject; });
      const timer = setTimeout(() => {
        controller.abort();
        rejectTimeout(accountHttpError('account_api_timeout', 'account API request timed out'));
      }, timeoutMs);
      const perform = async () => {
        for (let redirects = 0; redirects <= maxRedirects; redirects += 1) {
          const response = await fetchImpl(url, {
            method: currentMethod,
            headers: requestHeaders,
            ...(currentBody === null ? {} : { body: currentBody }),
            redirect: 'manual',
            signal: controller.signal,
          });
          if (REDIRECT_STATUS.has(response.status)) {
            try { await response.body?.cancel(); } catch { /* continue with the redirect validation */ }
            const location = response.headers.get('location');
            if (!location) throw accountHttpError('invalid_redirect', 'account API redirect missing location');
            let next;
            try { next = new URL(location, url); } catch { throw accountHttpError('invalid_redirect', 'account API redirect invalid'); }
            if (next.origin !== url.origin) throw accountHttpError('cross_origin_redirect', 'account API cross-origin redirect rejected');
            next = validateUrl(next.href, origins);
            if (redirects === maxRedirects) throw accountHttpError('too_many_redirects', 'account API redirect limit exceeded');
            if (response.status === 303 || ((response.status === 301 || response.status === 302) && currentMethod === 'POST')) {
              currentMethod = 'GET';
              currentBody = null;
            }
            url = next;
            continue;
          }
          const text = await readLimited(response, maxResponseBytes);
          if (!response.ok) throw accountHttpError(`http_${response.status}`, `account API request failed with status ${response.status}`);
          if (!text) return null;
          try { return JSON.parse(text); } catch { throw accountHttpError('invalid_json', 'account API returned invalid JSON'); }
        }
        throw accountHttpError('too_many_redirects', 'account API redirect limit exceeded');
      };
      try {
        return await Promise.race([perform(), timeout]);
      } catch (error) {
        if (controller.signal.aborted) throw accountHttpError('account_api_timeout', 'account API request timed out');
        if (typeof error?.code === 'string' && SAFE_ERROR_CODE.test(error.code)) throw error;
        throw accountHttpError('account_api_request_failed', 'account API request failed');
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
