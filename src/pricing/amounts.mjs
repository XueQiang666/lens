export function round4(value) {
  return Math.round(value * 10000) / 10000;
}

export function addAmount(amounts, currency, value) {
  const next = (amounts.get(currency) ?? 0) + value;
  if (next === 0) amounts.delete(currency);
  else amounts.set(currency, next);
}

export function mergeAmounts(target, source) {
  for (const [currency, amount] of source) addAmount(target, currency, amount);
}

export function amountsObject(amounts) {
  return Object.fromEntries([...amounts].map(([currency, amount]) => [currency, round4(amount)]));
}

export function currencySet(amounts) {
  return new Set([...amounts].filter(([, amount]) => amount !== 0).map(([currency]) => currency));
}

export function singleCurrencyAmount(currencies, amounts, empty = 0) {
  if (currencies.size === 0) return empty;
  if (currencies.size !== 1) return null;
  return round4([...amounts.values()].reduce((sum, amount) => sum + amount, 0));
}

export function scaleAmounts(amounts, factor) {
  return new Map([...amounts].map(([currency, amount]) => [currency, amount * factor]).filter(([, amount]) => amount !== 0));
}

export function compareAmountRows(a, b) {
  const aCurrencies = Object.keys(a.estimated_amounts_by_currency ?? {});
  const bCurrencies = Object.keys(b.estimated_amounts_by_currency ?? {});
  if (aCurrencies.length === 1 && bCurrencies.length === 1 && aCurrencies[0] === bCurrencies[0]
    && Number.isFinite(a.estimated_amount) && Number.isFinite(b.estimated_amount)) {
    const byAmount = b.estimated_amount - a.estimated_amount;
    if (byAmount !== 0) return byAmount;
  }
  return (b.total_tokens ?? 0) - (a.total_tokens ?? 0);
}
