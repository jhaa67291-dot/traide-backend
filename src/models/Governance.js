import mongoose from 'mongoose';

const connectorSchema = new mongoose.Schema(
  {
    connectorId: { type: String, required: true, unique: true, index: true },
    name: { type: String, required: true },
    provider: { type: String, required: true },
    category: {
      type: String,
      enum: ['LIQUIDITY_PROVIDER', 'MARKET_DATA', 'BRIDGE', 'AI_PROVIDER', 'MESSAGING'],
      required: true,
    },
    adapterType: { type: String, enum: ['SIMULATOR', 'MOCK_LP', 'MOCK_DATA'], required: true },
    environment: { type: String, enum: ['SANDBOX'], default: 'SANDBOX' },
    capabilities: { type: [String], default: [] },
    secretRef: { type: String, required: true }, // Never store plaintext secrets
    status: { type: String, enum: ['CONNECTED', 'DEGRADED', 'DISCONNECTED', 'DISABLED'], default: 'CONNECTED' },
    circuitBreakerOpen: { type: Boolean, default: false },
    latencyMs: { type: Number, default: 12 },
    errorRatePct: { type: Number, default: 0 },
    heartbeatAt: { type: Date, default: Date.now },
    faultInjection: {
      forceStaleQuotes: { type: Boolean, default: false },
      forceDisconnect: { type: Boolean, default: false },
      forcePartialFill: { type: Boolean, default: false },
      forceReject: { type: Boolean, default: false },
      simulatedDelayMs: { type: Number, default: 0 },
    },
    version: { type: Number, default: 1 },
  },
  { timestamps: true }
);

const domainEventSchema = new mongoose.Schema(
  {
    eventId: { type: String, required: true, unique: true },
    eventType: { type: String, required: true, index: true },
    schemaVersion: { type: String, default: '1.0' },
    tenantId: { type: String, required: true, index: true },
    aggregateId: { type: String, required: true, index: true },
    occurredAt: { type: Date, default: Date.now },
    correlationId: { type: String, required: true },
    causationId: { type: String, default: null },
    payload: { type: mongoose.Schema.Types.Mixed, required: true },
  },
  { timestamps: true }
);

const auditEventSchema = new mongoose.Schema(
  {
    auditId: { type: String, required: true, unique: true },
    tenantId: { type: String, required: true, index: true },
    actorId: { type: String, required: true },
    actorRole: { type: String, required: true },
    action: { type: String, required: true, index: true },
    resourceType: { type: String, required: true },
    resourceId: { type: String, required: true },
    reason: { type: String, default: '' },
    requestId: { type: String, required: true },
    correlationId: { type: String, required: true },
    metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
    occurredAt: { type: Date, default: Date.now, immutable: true },
  },
  { timestamps: true }
);

const reconciliationCaseSchema = new mongoose.Schema(
  {
    caseId: { type: String, required: true, unique: true },
    tenantId: { type: String, required: true, index: true },
    accountId: { type: String, default: null },
    orderId: { type: String, default: null },
    issueType: {
      type: String,
      enum: ['STATUS_MISMATCH', 'FILL_QTY_MISMATCH', 'LEDGER_CHECK', 'UNCERTAIN_TIMEOUT'],
      required: true,
    },
    severity: { type: String, enum: ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'], default: 'MEDIUM' },
    status: { type: String, enum: ['OPEN', 'ACKNOWLEDGED', 'RESOLVED'], default: 'OPEN' },
    details: { type: String, required: true },
    resolutionNote: { type: String, default: '' },
    resolvedBy: { type: String, default: null },
  },
  { timestamps: true }
);

const aiConversationSchema = new mongoose.Schema(
  {
    conversationId: { type: String, required: true, unique: true },
    tenantId: { type: String, required: true, index: true },
    userId: { type: String, required: true, index: true },
    accountId: { type: String, default: null },
    messages: [
      {
        role: { type: String, enum: ['user', 'assistant'] },
        content: String,
        toolCalls: [
          {
            tool: String,
            access: String,
            summary: String,
          },
        ],
        policyOutcome: { type: String, default: 'ALLOWED' },
        createdAt: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: true }
);

export const Connector = mongoose.model('Connector', connectorSchema);
export const DomainEvent = mongoose.model('DomainEvent', domainEventSchema);
export const AuditEvent = mongoose.model('AuditEvent', auditEventSchema);
export const ReconciliationCase = mongoose.model('ReconciliationCase', reconciliationCaseSchema);
export const AiConversation = mongoose.model('AiConversation', aiConversationSchema);
