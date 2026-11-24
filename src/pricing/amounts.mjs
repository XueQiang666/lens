export function round4(value) {
  return Math.round(value * 10000) / 10000;
}

export function addAmount(amounts, currency, value) {
  amounts.set(currency, (amounts.get(currency) ?? 0) + value);
}

export function mergeAmounts(target, source) {
  for (const [currency, amount] of source) addAmount(target, currency, amount);
}

export function amountsObject(amounts) {
  return Object.fromEntries([...amounts].map(([currency, amount]) => [currency, round4(amount)]));
}

export function currencySet(amounts) {
  return new Set(amounts.keys());
}

export function singleCurrencyAmount(currencies, amounts, empty = 0) {
  if (currencies.size === 0) return empty;
  if (currencies.size !== 1) return null;
  return round4([...amounts.values()].reduce((sum, amount) => sum + amount, 0));
}

export function scaleAmounts(amounts, factor) {
  return new Map([...amounts].map(([currency, amount]) => [currency, amount * factor]));
}
