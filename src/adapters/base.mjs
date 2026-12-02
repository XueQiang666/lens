// A-6（审计 2026-11-22 · 协议化）：chunked 适配器的跨块状态续接契约。
//
// 契约：源会把一条完整请求写跨多个块（进程重启、网络重连、轮转都会制造块
// 边界）。chunked 适配器的 readIncremental 必须：
//   1. 把块尾"未闭合"的半截记录（raccoon 的未收尾 step、dsh 的 open step 与
//      model selection）写进返回 cursor 的 parseState 字段；
//   2. 下一块读进来时用 prev.parseState 续接解析（新文件/重建/腐坏游标除外）；
//   3. cursor 同时携带逐文件 offset / 帧游标，续接从上次停的位置继续。
// 违反形态：只按 offset/size 截断、把块尾半截记录当垃圾丢掉——静默丢请求
// （上轮 H1：raccoon 跨 chunk 丢 401 条的根因；dsh 同族 D02）。
//
// assertCrossChunkContinuity 是这条契约的通用断言：同一 transcript 切成 N 块
// 逐块喂 readIncremental（游标按 SQLite 持久化做 JSON 往返），再整段一次喂，
// 两边的事件键序必须完全一致。所有 chunked 适配器（raccoon/dsh 与后续新适配
// 器）的测试都应跑一遍；接入新适配器时把本断言加进它的测试。
export async function assertCrossChunkContinuity({
  adapter,
  config,
  chunks,
  append,
  reset,
  eventKey = defaultCrossChunkEventKey,
  label = adapter?.id ?? 'adapter',
}) {
  let cursor = {};
  const streamedKeys = [];
  for (const chunk of chunks) {
    await append(chunk);
    const read = await adapter.readIncremental(cursor, config, await adapter.discover(config));
    // JSON 往返模拟 SQLite 对游标的持久化：契约必须对纯 JSON 形态成立。
    cursor = read.cursor ? JSON.parse(JSON.stringify(read.cursor)) : cursor;
    for (const event of read.events ?? []) streamedKeys.push(eventKey(event));
  }
  await reset(chunks);
  const whole = await adapter.readIncremental({}, config, await adapter.discover(config));
  const wholeKeys = (whole.events ?? []).map(eventKey);

  const missing = wholeKeys.filter((key) => !streamedKeys.includes(key));
  const extra = streamedKeys.filter((key) => !wholeKeys.includes(key));
  if (missing.length || extra.length || streamedKeys.length !== wholeKeys.length) {
    throw new Error(
      `[${label}] cross-chunk continuity broken: streamed ${streamedKeys.length} events vs whole-file ${wholeKeys.length}` +
        (missing.length ? `; missing from stream: ${missing.slice(0, 3).join(' | ')}` : '') +
        (extra.length ? `; extra in stream: ${extra.slice(0, 3).join(' | ')}` : ''),
    );
  }
  for (let index = 0; index < wholeKeys.length; index += 1) {
    if (wholeKeys[index] !== streamedKeys[index]) {
      throw new Error(`[${label}] cross-chunk continuity broken: event order differs at #${index} (streamed ${streamedKeys[index]} vs whole ${wholeKeys[index]})`);
    }
  }
  return { streamed: streamedKeys.length, whole: wholeKeys.length };
}

export function defaultCrossChunkEventKey(event) {
  return JSON.stringify(event?.request ?? event);
}

// A parser/audit upgrade is a promise: every discovered file was re-read under
// the new grammar. If any file was unreadable this round, keep the previous
// version so the next tick retries the whole upgrade. Advancing it anyway makes
// the offset look current and permanently skips the lines only the new parser
// accepts (D120).
//
// `floor` is the version a cursor without the field is assumed to be at. It is a
// per-source fact, not a policy: a source that made every pre-versioning cursor
// rescan uses 0, while a source that introduced the field without a migration
// uses 1 (its first version). Getting this wrong either skips history or pays
// for a rescan that no parser change justifies.
export function nextUpgradeVersion(previous, current, complete, floor = 0) {
  if (complete) return current;
  return Number.isInteger(previous) && previous >= 0 ? previous : floor;
}

// The read side of the same contract. Every source used to spell this out
// differently — `(cursor?.parserVersion ?? 0) < V`, `?? 1 < V`, `!== V`,
// `hasCursor && !== V` — which meant the same cursor shape was stale in one
// adapter and current in another. A downgrade (cursor newer than the code) is
// deliberately not an upgrade: re-reading under an older grammar would rewrite
// history with worse data.
export function needsParserUpgrade(previous, current, floor = 0) {
  const known = Number.isInteger(previous) && previous >= 0 ? previous : floor;
  return known < current;
}

export function parseState(value) {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('adapter cursor state must be an object');
  return JSON.parse(JSON.stringify(value));
}

export function serializeState(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('chunked adapter must return cursor state');
  return JSON.parse(JSON.stringify(value));
}

export function defineChunkedAdapter(spec) {
  if (!spec || spec.chunked !== true) throw new Error(`adapter ${spec?.id ?? '(unknown)'} must declare chunked: true`);
  if (typeof spec.readIncremental !== 'function') throw new Error(`adapter ${spec.id} requires method readIncremental()`);
  const readIncremental = spec.readIncremental;
  return defineAdapter({
    ...spec,
    parseState,
    serializeState,
    async readIncremental(cursor = {}, ...args) {
      const result = await readIncremental(parseState(cursor), ...args);
      return { ...result, cursor: serializeState(result.cursor) };
    },
  });
}

export function defineAdapter(spec) {
  if (!spec || typeof spec.id !== 'string' || spec.id.length === 0) {
    throw new Error('adapter requires a non-empty string id');
  }
  for (const method of ['discover', 'readIncremental', 'normalize']) {
    if (typeof spec[method] !== 'function') {
      throw new Error(`adapter ${spec.id} requires method ${method}()`);
    }
  }
  // A-6 收尾：跨块契约 declaration 不可跳过。新适配器注册时必须显式回答
  // "一条完整请求能否跨多次读取"——true 则 cursor 必须携带续接状态（parseState
  // 或等价字段），且其测试必须跑 assertCrossChunkContinuity；漏答即启动报错，
  // 不再允许"照旧模式写"静默复现 D01/D02 同族数据丢失。
  if (typeof spec.chunked !== 'boolean') {
    throw new Error(
      `adapter ${spec.id} must declare chunked: true|false — see the cross-chunk contract above. `
      + 'true = a full request may span multiple reads (cursor carries continuation state; '
      + 'wire assertCrossChunkContinuity into its tests). false = records are atomic per read.',
    );
  }
  return Object.freeze({
    ...spec,
    close: typeof spec.close === 'function' ? spec.close : () => {},
  });
}
