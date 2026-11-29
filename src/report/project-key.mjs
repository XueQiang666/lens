// Each adapter derives its own project key: qoder "D--workspace-x", raccoon
// "d--workspace-x" (lowercased drive), zcode "proj_d-workspace-x" (prefixed),
// workbuddy sometimes a log-folder date. They all mean the same repo, so the
// report normalizes before grouping instead of showing four phantom projects.
// Kept in its own module because the report engine, the project x source
// matrix AND the drill-down resolver all need the same rule (and the matrix
// must not import the engine back).
export function projectKeyFromPath(value) {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.replace(/[\\/]+$/, '');
  if (!trimmed) return null;
  return trimmed.replace(/\\/g, '-').replace(/\//g, '-').replace(/:/g, '-');
}

export function normalizeProjectKey(key, projectPath = null) {
  // Always normalize the key itself: sources that carry a path may have a key
  // in a different style, and sources without a path (qoder) only have a key.
  // The path is used only when there is no key at all.
  let text = key ? String(key).trim() : '';
  if (text === '') {
    if (!projectPath) return null;
    text = String(projectPath);
  }
  // zcode prefixes rows with "proj_" (not part of any real path).
  text = text.replace(/^proj_/i, '');
  const normalized = text
    .replace(/[\\/:]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
  if (normalized === '') return null;
  // Workbuddy names some log folders like "2026-11-18-21-16-59"; that is a
  // timestamp, not a project. Check AFTER separator normalization, because the
  // raw form uses a different separator shape.
  // Shapes seen in the wild: 2026-11-18, 2026-11-18-21, 2026-11-18-21-16-59.
  if (/^\d{4}-\d{2}-\d{2}(-\d{2}){0,3}$/.test(normalized)) return null;
  return normalized;
}

// Short-name merge: workbuddy derives a bare folder name ("gamma") while other
// sources keep the full path ("d-workspace-gamma"). When a short name is the
// suffix of exactly one longer key, they are the same repo and merge into it.
// Ambiguous tails (two holders) are left alone. This is the SINGLE source of
// the rule: the project view, the matrix and the drill-down resolver all call
// it, so a merged display key always resolves back to every raw key behind it.
// `keys` is an iterable of normalized display keys (no null / 未归属).
// Returns Map<shortName, fullKey>.
export function shortNameMerges(keys) {
  const list = [...new Set(keys)].filter((key) => key && key !== '(未归属)');
  const merges = new Map();
  for (const key of list) {
    // A "short name" has no drive prefix; a full path key never merges away.
    if (/^[a-z](?:-|:)/.test(key)) continue;
    const holders = list.filter((other) => other !== key && other.endsWith(`-${key}`));
    if (holders.length === 1) merges.set(key, holders[0]);
  }
  return merges;
}

// Resolve a display key to its canonical merged key (itself when not merged).
export function canonicalProjectKey(key, merges) {
  return merges.get(key) ?? key;
}
