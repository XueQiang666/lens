const TRANSITIONS = {
  pending: { authorize: 'authorized', revoke: 'revoked' },
  authorized: { refresh: 'authorized', expire: 'expired', revoke: 'revoked' },
  expired: { refresh: 'authorized', revoke: 'revoked' },
  revoked: {},
};

export function nextAccountStatus(current, action) {
  if (!Object.hasOwn(TRANSITIONS, current)) throw new Error(`invalid account status: ${current}`);
  if (!Object.hasOwn(TRANSITIONS[current], action)) throw new Error(`invalid account authorization transition: ${current} -> ${action}`);
  const next = TRANSITIONS[current][action];
  if (!next) throw new Error(`invalid account authorization transition: ${current} -> ${action}`);
  return next;
}
