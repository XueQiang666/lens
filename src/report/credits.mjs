export function addCreditUnit(target, amount, unit) {
  const value = Number(amount) || 0;
  if (value === 0 && !unit) return;
  if (!Object.hasOwn(target, 'credits_by_unit') || !target.credits_by_unit) target.credits_by_unit = Object.create(null);
  const key = unit || '(未标注)';
  target.credits_by_unit[key] = (target.credits_by_unit[key] ?? 0) + value;
}

export function mergeCreditUnits(target, from) {
  for (const [unit, amount] of Object.entries(from?.credits_by_unit ?? {})) {
    addCreditUnit(target, amount, unit);
  }
}

export function safeCreditUnitLabel(unit) {
  return String(unit ?? '').replace(/[^\p{L}\p{N}_.-]+/gu, '_').slice(0, 80) || '(未标注)';
}

export function creditView(target) {
  const byUnit = { ...(target?.credits_by_unit ?? {}) };
  const units = Object.keys(byUnit);
  const total = units.reduce((sum, unit) => sum + byUnit[unit], 0);
  return {
    credits: units.length > 1 ? null : total,
    credits_by_unit: byUnit,
  };
}
