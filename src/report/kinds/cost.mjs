import { buildCostReport } from '../cost.mjs';

export function build(ctx) {
  const { db, clause, params, creditFilter, range, config, flags } = ctx;
  return buildCostReport(db, { clause, params, creditClause: creditFilter.clause, creditParams: creditFilter.params, range, config, flags });
}
