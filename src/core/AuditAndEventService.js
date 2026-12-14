import { v4 as uuidv4 } from 'uuid';
import { AuditEvent, DomainEvent } from '../models/Governance.js';

let wsBroadcastFn = null;

export function registerWsBroadcaster(fn) {
  wsBroadcastFn = fn;
}

export async function publishDomainEvent({
  eventType,
  tenantId,
  aggregateId,
  correlationId,
  causationId = null,
  payload = {},
}) {
  const event = await DomainEvent.create({
    eventId: `evt_${uuidv4()}`,
    eventType,
    schemaVersion: '1.0',
    tenantId,
    aggregateId,
    occurredAt: new Date(),
    correlationId: correlationId || `corr_${uuidv4()}`,
    causationId,
    payload,
  });

  if (wsBroadcastFn) {
    wsBroadcastFn(tenantId, {
      type: 'DOMAIN_EVENT',
      eventType,
      eventId: event.eventId,
      tenantId,
      aggregateId,
      occurredAt: event.occurredAt,
      correlationId: event.correlationId,
      payload,
    });
  }

  return event;
}

export async function recordAuditEvent({
  tenantId,
  actorId,
  actorRole,
  action,
  resourceType,
  resourceId,
  reason = '',
  requestId,
  correlationId,
  metadata = {},
}) {
  return AuditEvent.create({
    auditId: `aud_${uuidv4()}`,
    tenantId,
    actorId,
    actorRole,
    action,
    resourceType,
    resourceId,
    reason,
    requestId: requestId || `req_${uuidv4()}`,
    correlationId: correlationId || `corr_${uuidv4()}`,
    metadata,
    occurredAt: new Date(),
  });
}
