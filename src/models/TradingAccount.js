import mongoose from 'mongoose';

const tradingAccountSchema = new mongoose.Schema(
  {
    accountId: { type: String, required: true, unique: true, index: true },
    tenantId: { type: String, required: true, index: true },
    userId: { type: String, required: true, index: true },
    accountNumber: { type: String, required: true, unique: true },
    accountGroup: { type: String, default: 'DEMO_STANDARD' },
    currency: { type: String, default: 'USD' },
    leverage: { type: Number, default: 100 },
    marginMode: { type: String, enum: ['NETTING', 'HEDGING'], default: 'NETTING' },
    executionMode: { type: String, enum: ['DEMO'], default: 'DEMO', immutable: true },
    // Derived balance cached from ledger postings (never mutated without a LedgerJournal!)
    balance: { type: String, default: '0.00' },
    credit: { type: String, default: '0.00' },
    status: {
      type: String,
      enum: ['ACTIVE', 'RESTRICTED', 'MARGIN_CALL', 'CLOSED'],
      default: 'ACTIVE',
    },
    lastLedgerSequence: { type: Number, default: 0 },
  },
  { timestamps: true }
);

tradingAccountSchema.index({ tenantId: 1, userId: 1 });

export const TradingAccount = mongoose.model('TradingAccount', tradingAccountSchema);
