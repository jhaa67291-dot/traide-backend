import mongoose from 'mongoose';

const journalLineSchema = new mongoose.Schema(
  {
    ledgerAccount: {
      type: String,
      required: true,
      // e.g., CLIENT_CASH_DEMO, BROKER_EQUITY_DEMO, COMMISSION_REVENUE_DEMO, REALIZED_PNL_POOL_DEMO
    },
    direction: { type: String, enum: ['DEBIT', 'CREDIT'], required: true },
    amount: { type: String, required: true },
    currency: { type: String, required: true },
  },
  { _id: false }
);

const ledgerJournalSchema = new mongoose.Schema(
  {
    journalId: { type: String, required: true, unique: true, index: true },
    tenantId: { type: String, required: true, index: true },
    accountId: { type: String, required: true, index: true },
    currency: { type: String, required: true },
    entryType: {
      type: String,
      enum: [
        'DEMO_DEPOSIT',
        'DEMO_RESET',
        'MARGIN_RESERVE',
        'MARGIN_RELEASE',
        'REALIZED_PNL',
        'COMMISSION',
        'SWAP',
        'PARTNER_COMMISSION',
        'COMPENSATING_CORRECTION',
      ],
      required: true,
    },
    description: { type: String, required: true },
    sourceEvent: { type: String, required: true },
    actorId: { type: String, required: true },
    correlationId: { type: String, required: true },
    idempotencyKey: { type: String, required: true },
    lines: { type: [journalLineSchema], required: true },
    balanceAfter: { type: String, required: true },
    immutable: { type: Boolean, default: true, immutable: true },
    reversesJournalId: { type: String, default: null },
    postedAt: { type: Date, default: Date.now, immutable: true },
  },
  { timestamps: true }
);

ledgerJournalSchema.index({ tenantId: 1, accountId: 1, idempotencyKey: 1 }, { unique: true });

// Enforce immutability on existing journals
ledgerJournalSchema.pre('findOneAndUpdate', function () {
  throw new Error('LedgerJournal entries are immutable. Post a compensating journal instead.');
});
ledgerJournalSchema.pre('updateOne', function () {
  throw new Error('LedgerJournal entries are immutable. Post a compensating journal instead.');
});

export const LedgerJournal = mongoose.model('LedgerJournal', ledgerJournalSchema);
