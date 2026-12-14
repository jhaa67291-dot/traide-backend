import mongoose from 'mongoose';

const positionSchema = new mongoose.Schema(
  {
    positionId: { type: String, required: true, unique: true, index: true },
    tenantId: { type: String, required: true, index: true },
    accountId: { type: String, required: true, index: true },
    userId: { type: String, required: true },
    instrumentId: { type: String, required: true },
    canonicalSymbol: { type: String, required: true },
    side: { type: String, enum: ['BUY', 'SELL'], required: true },
    volume: { type: String, required: true },
    entryPrice: { type: String, required: true },
    stopLoss: { type: String, default: null },
    takeProfit: { type: String, default: null },
    marginUsed: { type: String, default: '0.00' },
    commissionTotal: { type: String, default: '0.00' },
    swapTotal: { type: String, default: '0.00' },
    realizedPnl: { type: String, default: '0.00' },
    status: { type: String, enum: ['OPEN', 'CLOSED'], default: 'OPEN', index: true },
    executionMode: { type: String, enum: ['DEMO'], default: 'DEMO', immutable: true },
    openedAt: { type: Date, default: Date.now },
    closedAt: { type: Date, default: null },
    closePrice: { type: String, default: null },
  },
  { timestamps: true }
);

positionSchema.index({ tenantId: 1, accountId: 1, status: 1 });

export const Position = mongoose.model('Position', positionSchema);
