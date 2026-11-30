export function assertTableName(name, db) {
  if (typeof name !== 'string' || !/^[a-z_][a-z0-9_]*$/.test(name)) {
    throw new Error(`invalid table name: ${String(name)}`);
  }
  const row = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  if (!row) throw new Error(`table not found: ${name}`);
  return name;
}
