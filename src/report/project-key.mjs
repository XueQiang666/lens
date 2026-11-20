// Each adapter derives its own project key: qoder "D--workspace-x", raccoon
// "d--workspace-x" (lowercased drive), zcode "proj_d-workspace-x" (prefixed),
// workbuddy sometimes a log-folder date. They all mean the same repo, so the
// report normalizes before grouping instead of showing four phantom projects.
// Kept in its own module because both the report engine and the project x source
// matrix need the same rule (and the matrix must not import the engine back).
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
    .replace(/[\/:]+/g, '-')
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
