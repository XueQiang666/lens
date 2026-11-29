import { buildActivityReport } from '../activity.mjs';

export function build({ db, flags, config }) {
  return buildActivityReport(db, { flags, config });
}
