import mongoose from 'mongoose';

const instrumentSchema = new mongoose.Schema(
  {
    instrumentId: { type: String, required: true, unique: true, index: true },
    canonicalSymbol: { type: String, required: true, unique: true },
    displayName: { type: String, required: true },
    assetClass: {
      type: String,
      enum: ['FOREX', 'METALS', 'INDICES', 'COMMODITIES', 'CRYPTO_CFD'],
      required: true,
    },
    baseCurrency: { type: String, required: true },
    quoteCurrency: { type: String, required: true },
    settlementCurrency: { type: String, default: 'USD' },
    venue: { type: String, default: 'TRAIDE_SIM_VENUE' },
    providerSymbol: { type: String, required: true },
    contractSize: { type: String, required: true },
    tickSize: { type: String, required: true },
    tickValue: { type: String, required: true },
    pricePrecision: { type: Number, required: true },
    volumePrecision: { type: Number, default: 2 },
    minVolume: { type: String, default: '0.01' },
    maxVolume: { type: String, default: '100.00' },
    volumeStep: { type: String, default: '0.01' },
    minStopDistanceTicks: { type: Number, default: 5 },
    marginRate: { type: String, default: '0.01' }, // e.g. 1% base or derived from leverage
    defaultSpreadBps: { type: String, default: '1.5' },
    referencePrice: { type: String, required: true },
    sessionStatus: { type: String, enum: ['OPEN', 'CLOSED', 'PRE_OPEN', 'HALTED'], default: 'OPEN' },
    tradingTimezone: { type: String, default: 'UTC' },
    approvalStatus: { type: String, enum: ['APPROVED', 'PENDING', 'DEPRECATED'], default: 'APPROVED' },
    version: { type: Number, default: 1 },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

const brokerInstrumentConfigSchema = new mongoose.Schema(
  {
    configId: { type: String, required: true, unique: true },
    tenantId: { type: String, required: true, index: true },
    instrumentId: { type: String, required: true, index: true },
    brokerAlias: { type: String, required: true },
    enabled: { type: Boolean, default: true },
    spreadMarkupBps: { type: String, default: '0.5' },
    commissionPerLot: { type: String, default: '3.50' },
    swapLongPerLot: { type: String, default: '-2.10' },
    swapShortPerLot: { type: String, default: '-1.40' },
    maxLeverage: { type: Number, default: 100 },
    maxOrderVolume: { type: String, default: '50.00' },
    version: { type: Number, default: 1 },
    updatedBy: { type: String, default: 'system' },
  },
  { timestamps: true }
);

brokerInstrumentConfigSchema.index({ tenantId: 1, instrumentId: 1 }, { unique: true });

export const Instrument = mongoose.model('Instrument', instrumentSchema);
export const BrokerInstrumentConfig = mongoose.model(
  'BrokerInstrumentConfig',
  brokerInstrumentConfigSchema
);
