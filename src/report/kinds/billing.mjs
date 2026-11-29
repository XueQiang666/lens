import { buildBillingReport } from '../billing.mjs';

export function build(ctx) {
  const { db, clause, params, creditFilter, range, config, flags } = ctx;
  return buildBillingReport(db, { clause, params, creditClause: creditFilter.clause, creditParams: creditFilter.params, range, config, flags });
}
