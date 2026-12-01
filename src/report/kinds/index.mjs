import * as activity from './activity.mjs';
import * as billing from './billing.mjs';
import * as calendar from './calendar.mjs';
import * as composition from './composition.mjs';
import * as cost from './cost.mjs';
import * as grouped from './grouped.mjs';
import * as heatmap from './heatmap.mjs';
import * as hourly from './hourly.mjs';
import * as latency from './latency.mjs';
import * as matrix from './matrix.mjs';
import * as period from './period.mjs';
import * as project from './project.mjs';
import * as reconcile from './reconcile.mjs';
import * as session from './session.mjs';
import * as status from './status.mjs';
import * as weekhours from './weekhours.mjs';

export const reportKinds = Object.freeze({
  activity,
  billing,
  calendar,
  composition,
  cost,
  daily: grouped,
  source: grouped,
  model: grouped,
  agent: grouped,
  heatmap,
  hourly,
  latency,
  matrix,
  weekly: period,
  monthly: period,
  project,
  reconcile,
  session,
  status,
  weekhours,
});

export function getReportKind(kind) {
  return Object.hasOwn(reportKinds, kind) ? reportKinds[kind] : null;
}
