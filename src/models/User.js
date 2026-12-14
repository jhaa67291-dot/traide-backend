import mongoose from 'mongoose';

export const USER_ROLES = [
  'TRADER',
  'BROKER_ADMIN',
  'DEALER',
  'RISK_MANAGER',
  'IB_PARTNER',
  'SUPER_ADMIN',
  'AUDITOR',
];

const userSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, unique: true, index: true },
    tenantId: { type: String, required: true, index: true },
    email: { type: String, required: true, lowercase: true, trim: true },
    passwordHash: { type: String, required: true },
    fullName: { type: String, required: true },
    role: { type: String, enum: USER_ROLES, required: true },
    status: { type: String, enum: ['ACTIVE', 'DISABLED', 'LOCKED'], default: 'ACTIVE' },
    mfaEnabled: { type: Boolean, default: false },
    attributedPartnerId: { type: String, default: null, index: true },
    referralCode: { type: String, default: null },
    watchlist: { type: [String], default: ['EUR/USD', 'XAU/USD', 'GBP/USD', 'US500', 'BTC/USD'] },
    priceAlerts: [
      {
        alertId: String,
        canonicalId: String,
        symbol: String,
        condition: { type: String, enum: ['ABOVE', 'BELOW'] },
        targetPrice: String,
        triggered: { type: Boolean, default: false },
        createdAt: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: true }
);

userSchema.index({ tenantId: 1, email: 1 }, { unique: true });

export const User = mongoose.model('User', userSchema);
