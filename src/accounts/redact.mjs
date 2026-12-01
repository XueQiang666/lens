const REDACTED = '[redacted]';
const SENSITIVE_KEY = /(?:authorization|proxy-authorization|cookie|token|password|passwd|secret|credential|api[_-]?key|private[_-]?key)/i;
const SENSITIVE_TEXT_KEY = String.raw`[A-Za-z0-9_-]*(?:authorization|proxy-authorization|cookie|token|password|passwd|secret|credential|api[_-]?key|private[_-]?key)[A-Za-z0-9_-]*`;
const SENSITIVE_QUERY_KEY = String.raw`[A-Za-z0-9_-]*(?:authorization|token|password|secret|credential|api[_-]?key|private[_-]?key)[A-Za-z0-9_-]*`;

export function redactAccountText(value) {
  if (typeof value === 'string') {
    return value
      .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, `[redacted private key]`)
      .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, REDACTED)
      .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, REDACTED)
      .replace(/\bAKIA[0-9A-Z]{16}\b/g, REDACTED)
      .replace(/\bBearer\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n,;]+)/gi, `Bearer ${REDACTED}`)
      .replace(new RegExp(`(["']?${SENSITIVE_TEXT_KEY}["']?\\s*[:=]\\s*)("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|[^\\s,;]+)`, 'gi'), `$1${REDACTED}`)
      .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, `$1${REDACTED}@`)
      .replace(new RegExp(`([?&]${SENSITIVE_QUERY_KEY}=)([^&#\\s]+)`, 'gi'), `$1${REDACTED}`);
  }
  if (Array.isArray(value)) return value.map(redactAccountText);
  if (value && typeof value === 'object') {
    const output = Object.create(null);
    for (const [key, item] of Object.entries(value)) {
      output[key] = SENSITIVE_KEY.test(key) ? REDACTED : redactAccountText(item);
    }
    return output;
  }
  return value;
}
