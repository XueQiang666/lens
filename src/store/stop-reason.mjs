// Canonical stop_reason vocabulary is Anthropic-style (end_turn / tool_use /
// stop_sequence / max_tokens): the qoder family is the largest source and
// already emits it. Aliases from OpenAI-style sources map onto it; unknown
// values pass through untouched so new source vocabulary is never swallowed.
export const STOP_REASON_ALIASES = Object.freeze({
  'tool-calls': 'tool_use',
  tool_calls: 'tool_use',
  toolUse: 'tool_use',
  stop: 'end_turn',
});

export function normalizeStopReason(value) {
  if (value === null || value === undefined || value === '') return null;
  const text = String(value);
  return STOP_REASON_ALIASES[text] ?? text;
}