function column(expression) {
  if (!/^[a-z_][a-z0-9_]*$/.test(expression)) throw new Error('invalid bucket column');
  return expression;
}

export function dayBucket(value = 'ts_utc') {
  return `substr(${column(value)}, 1, 10)`;
}

export function hourBucket(value = 'ts_utc') {
  return `CAST(strftime('%H', ${column(value)}) AS INTEGER)`;
}

export function minuteBucket(value = 'ts_utc') {
  return `CAST(strftime('%M', ${column(value)}) AS INTEGER)`;
}

export const UTC_BUCKET_SELECT = `${dayBucket()} AS utc_day, ${hourBucket()} AS utc_hour, ${minuteBucket()} AS utc_minute, MIN(ts_utc) AS ts_utc`;
export const UTC_BUCKET_GROUP = `${dayBucket()}, ${hourBucket()}, ${minuteBucket()}`;
