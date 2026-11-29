import { buildMatrixReport } from '../matrix.mjs';

export function build(ctx) {
  const { db, clause, params, creditFilter, range, config, flags } = ctx;
  return buildMatrixReport(db, { clause, params, creditClause: creditFilter.clause, creditParams: creditFilter.params, range, config, flags });
}
