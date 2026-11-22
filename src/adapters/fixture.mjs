import { defineAdapter } from './base.mjs';

const EVENT_COUNT = 10;
const BASE_TIME = Date.parse('2026-11-18T00:00:00.000Z');

function makeEvents() {
  return Array.from({ length: EVENT_COUNT }, (_, index) => {
    const outputTokens = 100 + index * 7;
    const generationMs = 3200 + index * 40;
    return {
      source: 'fixture',
      event_id: `fixture-${index}`,
      session_id: `fixture-session-${index % 3}`,
      project_key: 'D--workspace-lens',
      project_path: 'D:\\workspace\\lens',
      agent_role: index % 5 === 0 ? 'subagent' : 'main',
      model_raw: 'fixture-model',
      model_display: 'Fixture Model',
      provider: 'fixture',
      ts_utc: new Date(BASE_TIME + index * 60_000).toISOString(),
      input_tokens: 1000 + index * 10,
      cache_read_tokens: 500 + index * 5,
      cache_write_tokens: 0,
      output_tokens: outputTokens,
      reasoning_tokens: 10 + index,
      text_output_tokens: outputTokens - (10 + index),
      think_output_tokens: 10 + index,
      total_tokens: 1000 + index * 10 + outputTokens,
      token_quality: 'recorded',
      ttft_ms: 800 + index * 10,
      duration_ms: 4000 + index * 50,
      generation_ms: generationMs,
      output_tps: (outputTokens * 1000) / generationMs,
      timing_quality: 'exact',
      credits: null,
      status: 'completed',
      stop_reason: 'stop',
      raw_ref: `fixture://events/${index}`,
    };
  });
}

export const fixtureAdapter = defineAdapter({
  id: 'fixture',
  chunked: false, // 合成源整文件原子写入
  label: '测试夹具',
  async discover() {
    return { available: true, path: 'fixture', note: 'synthetic events for M0 acceptance' };
  },
  async readIncremental(cursor = {}) {
    const emitted = Number(cursor?.emitted ?? 0);
    const all = makeEvents();
    return {
      events: all.slice(emitted),
      cursor: { emitted: all.length },
      filesScanned: 0,
      bytesRead: 0,
    };
  },
  normalize(event) {
    return event;
  },
});
