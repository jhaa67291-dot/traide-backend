import mongoose from 'mongoose';

const tenantSchema = new mongoose.Schema(
  {
    tenantId: { type: String, required: true, unique: true, index: true },
    name: { type: String, required: true },
    slug: { type: String, required: true, unique: true },
    plan: { type: String, enum: ['STARTER', 'PRO', 'ENTERPRISE'], default: 'PRO' },
    status: { type: String, enum: ['ACTIVE', 'SUSPENDED', 'READ_ONLY'], default: 'ACTIVE' },
    baseCurrency: { type: String, default: 'USD' },
    branding: {
      brandName: { type: String, default: 'TrAIde Broker' },
      primaryColor: { type: String, default: '#22d3ee' },
      supportEmail: { type: String, default: 'support@traide.online' },
    },
    executionProfile: {
      defaultAdapter: { type: String, enum: ['SIMULATOR', 'MOCK_LP'], default: 'SIMULATOR' },
      executionModel: { type: String, enum: ['A_BOOK', 'B_BOOK', 'HYBRID'], default: 'A_BOOK' },
      allowBBook: { type: Boolean, default: false },
    },
    riskSettings: {
      maxOrderNotionalUsd: { type: String, default: '2500000.00' },
      maxAccountExposureUsd: { type: String, default: '5000000.00' },
      marginCallLevelPct: { type: String, default: '100.00' },
      stopOutLevelPct: { type: String, default: '50.00' },
      killSwitchActive: { type: Boolean, default: false },
      killSwitchReason: { type: String, default: '' },
    },
    configVersion: { type: Number, default: 1 },
  },
  { timestamps: true }
);

export const Tenant = mongoose.model('Tenant', tenantSchema);
