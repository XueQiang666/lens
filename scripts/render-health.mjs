export function assertRenderHealth({ viewReport, exceptionsBefore = 0, exceptions = [], consoleErrors = [] } = {}) {
  const errors = [];
  if (exceptions.length > exceptionsBefore) errors.push(`renderer exceptions: ${exceptions.length - exceptionsBefore}`);
  if (consoleErrors.length) errors.push(`console errors: ${consoleErrors.length}`);
  const overflow = Object.entries(viewReport ?? {})
    .filter(([, value]) => value?.overflow === true)
    .map(([name]) => name);
  if (overflow.length) errors.push(`horizontal overflow: ${overflow.join(',')}`);
  const renderedViews = Object.values(viewReport ?? {}).filter((value) => value?.text > 0 && value?.height > 0).length;
  if (renderedViews !== Object.keys(viewReport ?? {}).length) errors.push(`unrendered views: ${Object.keys(viewReport ?? {}).length - renderedViews}`);
  return { ok: errors.length === 0, errors, overflow, renderedViews };
}
