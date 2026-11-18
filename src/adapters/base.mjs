export function defineAdapter(spec) {
  if (!spec || typeof spec.id !== 'string' || spec.id.length === 0) {
    throw new Error('adapter requires a non-empty string id');
  }
  for (const method of ['discover', 'readIncremental', 'normalize']) {
    if (typeof spec[method] !== 'function') {
      throw new Error(`adapter ${spec.id} requires method ${method}()`);
    }
  }
  return Object.freeze({
    ...spec,
    close: typeof spec.close === 'function' ? spec.close : () => {},
  });
}
