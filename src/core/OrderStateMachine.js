/**
 * Explicit Order Lifecycle State Machine (Specification Section 6, Page 8).
 * Rejects invalid transitions rather than silently correcting them.
 */
export const VALID_ORDER_TRANSITIONS = {
  NEW: ['PENDING_VALIDATION'],
  PENDING_VALIDATION: ['REJECTED', 'APPROVED'],
  APPROVED: ['ROUTING', 'CANCEL_PENDING', 'EXPIRED'],
  ROUTING: ['SENT_TO_SIMULATOR', 'SENT_TO_LP', 'REJECTED'],
  SENT_TO_SIMULATOR: ['ACKNOWLEDGED', 'REJECTED', 'CANCEL_PENDING'],
  SENT_TO_LP: ['ACKNOWLEDGED', 'REJECTED', 'CANCEL_PENDING'],
  ACKNOWLEDGED: ['PARTIALLY_FILLED', 'FILLED', 'REJECTED', 'CANCEL_PENDING', 'EXPIRED'],
  PARTIALLY_FILLED: ['PARTIALLY_FILLED', 'FILLED', 'CANCEL_PENDING', 'EXPIRED'],
  CANCEL_PENDING: ['CANCELLED', 'FILLED'],
  FILLED: [],
  REJECTED: [],
  CANCELLED: [],
  EXPIRED: [],
};

export function canTransitionOrder(fromState, toState) {
  const allowed = VALID_ORDER_TRANSITIONS[fromState];
  if (!allowed) return false;
  return allowed.includes(toState);
}

export function transitionOrderState(order, toState, reason = '', actorId = 'system') {
  const fromState = order.status;
  if (!canTransitionOrder(fromState, toState)) {
    const err = new Error(`Illegal order state transition: ${fromState} -> ${toState}`);
    err.code = 'INVALID_STATE_TRANSITION';
    throw err;
  }
  order.status = toState;
  order.stateHistory.push({
    from: fromState,
    to: toState,
    reason,
    actorId,
    at: new Date(),
  });
  return order;
}
