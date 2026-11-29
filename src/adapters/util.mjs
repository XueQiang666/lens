function toInteger(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? Math.trunc(number) : null;
}

export function toInt(value) {
  return toInteger(value);
}

export function toToken(value) {
  const number = toInteger(value);
  return number !== null && number >= 0 ? number : null;
}
