const REDACTED = '[redacted]';
const SENSITIVE_KEY = /^(?:authorization|proxy-authorization|cookie|set-cookie|token|access[_-]?token|refresh[_-]?token|password|passwd|secret|client[_-]?secret|api[_-]?key|credential)$/i;

export function redactAccountText(value) {
  if (typeof value === 'string') {
    return value
      .replace(/\bBearer\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n,;]+)/gi, `Bearer ${REDACTED}`)
      .replace(/(["']?(?:authorization|proxy-authorization|cookie|set-cookie|token|access[_-]?token|refresh[_-]?token|password|passwd|secret|client[_-]?secret|api[_-]?key|credential)["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;]+)/gi, `$1${REDACTED}`)
      .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, `$1${REDACTED}@`)
      .replace(/([?&](?:authorization|token|access_token|refresh_token|password|secret|api_key)=)([^&#\s]+)/gi, `$1${REDACTED}`);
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
