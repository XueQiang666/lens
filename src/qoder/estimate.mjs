// Heuristic token estimation migrated from token-panel (same caliber):
// ASCII ~ 4 chars/token, CJK ~ 1.6 chars/token. Calibration factors are
// applied at aggregation time, not here.

const CJK_RE = /[⺀-⻿　-〿぀-ヿ㇀-ㇿ㐀-䶿一-鿿豈-﫿＀-￯가-힯]/;

export function estimateTokens(text) {
  if (!text) return 0;
  let cjk = 0;
  let ascii = 0;
  for (const char of text) {
    if (CJK_RE.test(char)) cjk += 1;
    else ascii += 1;
  }
  const tokens = ascii / 4 + cjk / 1.6;
  return Math.max(tokens > 0 ? 1 : 0, Math.round(tokens));
}

function collectText(content, parts) {
  if (content == null) return;
  if (typeof content === 'string') {
    parts.push(content);
    return;
  }
  if (Array.isArray(content)) {
    for (const block of content) collectText(block, parts);
    return;
  }
  if (typeof content !== 'object') return;
  if (typeof content.text === 'string') parts.push(content.text);
  if (typeof content.thinking === 'string') parts.push(content.thinking);
  if (content.input !== undefined) {
    try {
      parts.push(JSON.stringify(content.input));
    } catch {
      // ignore unserializable tool input
    }
  }
  if (content.type === 'tool_result' && content.content !== undefined) {
    collectText(content.content, parts);
  }
  if (Array.isArray(content.content) && content.type !== 'tool_result') {
    collectText(content.content, parts);
  }
}

export function extractText(content) {
  const parts = [];
  collectText(content, parts);
  return parts.join('\n');
}

export function applyCalibrationFactor(factor) {
  const value = Number(factor);
  if (!Number.isFinite(value) || value <= 0) return 1;
  return Math.min(2, Math.max(0.5, value));
}
