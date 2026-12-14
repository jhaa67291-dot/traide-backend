import mongoose from 'mongoose';

export const ORDER_STATES = [
  'NEW',
  'PENDING_VALIDATION',
  'REJECTED',
  'APPROVED',
  'ROUTING',
  'SENT_TO_SIMULATOR',
  'SENT_TO_LP',
  'ACKNOWLEDGED',
  'PARTIALLY_FILLED',
  'FILLED',
  'CANCEL_PENDING',
  'CANCELLED',
  'EXPIRED',
];

const orderSchema = new mongoose.Schema(
  {
    orderId: { type: String, required: true, unique: true, index: true },
    tenantId: { type: String, required: true, index: true },
    accountId: { type: String, required: true, index: true },
    userId: { type: String, required: true, index: true },
    instrumentId: { type: String, required: true },
    canonicalSymbol: { type: String, required: true },
    brokerAlias: { type: String, required: true },
    side: { type: String, enum: ['BUY', 'SELL'], required: true },
    orderType: { type: String, enum: ['MARKET', 'LIMIT', 'STOP'], required: true },
    volume: { type: String, required: true },
    filledVolume: { type: String, default: '0.00' },
    remainingVolume: { type: String, required: true },
    limitPrice: { type: String, default: null },
    stopPrice: { type: String, default: null },
    stopLoss: { type: String, default: null },
    takeProfit: { type: String, default: null },
    avgFillPrice: { type: String, default: null },
    estimatedMargin: { type: String, default: '0.00' },
    status: { type: String, enum: ORDER_STATES, default: 'NEW', index: true },
    executionMode: { type: String, enum: ['DEMO'], default: 'DEMO', immutable: true },
    adapterUsed: { type: String, default: 'SIMULATOR' },
    externalOrderId: { type: String, default: null },
    idempotencyKey: { type: String, required: true },
    correlationId: { type: String, required: true, index: true },
    rejectionCode: { type: String, default: null },
    rejectionReason: { type: String, default: null },
    expiresAt: { type: Date, default: null },
    stateHistory: [
      {
        from: String,
        to: String,
        reason: String,
        actorId: String,
        at: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: true }
);

orderSchema.index({ tenantId: 1, accountId: 1, idempotencyKey: 1 }, { unique: true });

const executionSchema = new mongoose.Schema(
  {
    executionId: { type: String, required: true, unique: true, index: true },
    tenantId: { type: String, required: true, index: true },
    orderId: { type: String, required: true, index: true },
    accountId: { type: String, required: true, index: true },
    instrumentId: { type: String, required: true },
    canonicalSymbol: { type: String, required: true },
    side: { type: String, enum: ['BUY', 'SELL'], required: true },
    fillVolume: { type: String, required: true },
    fillPrice: { type: String, required: true },
    commission: { type: String, default: '0.00' },
    slippage: { type: String, default: '0.00' },
    realizedPnl: { type: String, default: '0.00' },
    sourceAdapter: { type: String, required: true },
    sourceType: { type: String, default: 'EXECUTABLE_DEMO' },
    externalExecId: { type: String, required: true },
    correlationId: { type: String, required: true },
    executedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

export const Order = mongoose.model('Order', orderSchema);
export const Execution = mongoose.model('Execution', executionSchema);
