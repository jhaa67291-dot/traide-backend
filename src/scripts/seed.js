import bcrypt from 'bcryptjs';
import { v4 as uuidv4 } from 'uuid';
import { Tenant } from '../models/Tenant.js';
import { User } from '../models/User.js';
import { TradingAccount } from '../models/TradingAccount.js';
import { Instrument, BrokerInstrumentConfig } from '../models/Instrument.js';
import { Connector } from '../models/Governance.js';
import { postClientCashMovement } from '../core/LedgerEngine.js';
import { recordAuditEvent } from '../core/AuditAndEventService.js';

export const CANONICAL_INSTRUMENTS = [
  {
    instrumentId: 'inst_eurusd',
    canonicalSymbol: 'EUR/USD',
    displayName: 'Euro / US Dollar',
    assetClass: 'FOREX',
    baseCurrency: 'EUR',
    quoteCurrency: 'USD',
    contractSize: '100000',
    tickSize: '0.00001',
    tickValue: '1.00',
    pricePrecision: 5,
    volumePrecision: 2,
    minVolume: '0.01',
    maxVolume: '100.00',
    volumeStep: '0.01',
    marginRate: '0.01',
    defaultSpreadBps: '1.2',
    referencePrice: '1.08450',
    providerSymbol: 'EURUSD.SIM',
  },
  {
    instrumentId: 'inst_gbpusd',
    canonicalSymbol: 'GBP/USD',
    displayName: 'British Pound / US Dollar',
    assetClass: 'FOREX',
    baseCurrency: 'GBP',
    quoteCurrency: 'USD',
    contractSize: '100000',
    tickSize: '0.00001',
    tickValue: '1.00',
    pricePrecision: 5,
    volumePrecision: 2,
    minVolume: '0.01',
    maxVolume: '100.00',
    volumeStep: '0.01',
    marginRate: '0.01',
    defaultSpreadBps: '1.5',
    referencePrice: '1.26820',
    providerSymbol: 'GBPUSD.SIM',
  },
  {
    instrumentId: 'inst_usdjpy',
    canonicalSymbol: 'USD/JPY',
    displayName: 'US Dollar / Japanese Yen',
    assetClass: 'FOREX',
    baseCurrency: 'USD',
    quoteCurrency: 'JPY',
    contractSize: '100000',
    tickSize: '0.001',
    tickValue: '0.65',
    pricePrecision: 3,
    volumePrecision: 2,
    minVolume: '0.01',
    maxVolume: '100.00',
    volumeStep: '0.01',
    marginRate: '0.01',
    defaultSpreadBps: '1.4',
    referencePrice: '152.450',
    providerSymbol: 'USDJPY.SIM',
  },
  {
    instrumentId: 'inst_xauusd',
    canonicalSymbol: 'XAU/USD',
    displayName: 'Gold Spot / US Dollar',
    assetClass: 'METALS',
    baseCurrency: 'XAU',
    quoteCurrency: 'USD',
    contractSize: '100',
    tickSize: '0.01',
    tickValue: '1.00',
    pricePrecision: 2,
    volumePrecision: 2,
    minVolume: '0.01',
    maxVolume: '50.00',
    volumeStep: '0.01',
    marginRate: '0.02',
    defaultSpreadBps: '2.2',
    referencePrice: '2642.50',
    providerSymbol: 'XAUUSD.SIM',
  },
  {
    instrumentId: 'inst_xagusd',
    canonicalSymbol: 'XAG/USD',
    displayName: 'Silver Spot / US Dollar',
    assetClass: 'METALS',
    baseCurrency: 'XAG',
    quoteCurrency: 'USD',
    contractSize: '5000',
    tickSize: '0.001',
    tickValue: '5.00',
    pricePrecision: 3,
    volumePrecision: 2,
    minVolume: '0.01',
    maxVolume: '25.00',
    volumeStep: '0.01',
    marginRate: '0.02',
    defaultSpreadBps: '3.0',
    referencePrice: '31.240',
    providerSymbol: 'XAGUSD.SIM',
  },
  {
    instrumentId: 'inst_us500',
    canonicalSymbol: 'US500',
    displayName: 'US 500 Index CFD',
    assetClass: 'INDICES',
    baseCurrency: 'US500',
    quoteCurrency: 'USD',
    contractSize: '10',
    tickSize: '0.1',
    tickValue: '1.00',
    pricePrecision: 1,
    volumePrecision: 2,
    minVolume: '0.10',
    maxVolume: '100.00',
    volumeStep: '0.10',
    marginRate: '0.05',
    defaultSpreadBps: '1.8',
    referencePrice: '5985.4',
    providerSymbol: 'SPX500.SIM',
  },
  {
    instrumentId: 'inst_wtiusd',
    canonicalSymbol: 'WTI/USD',
    displayName: 'WTI Crude Oil CFD',
    assetClass: 'COMMODITIES',
    baseCurrency: 'WTI',
    quoteCurrency: 'USD',
    contractSize: '1000',
    tickSize: '0.01',
    tickValue: '10.00',
    pricePrecision: 2,
    volumePrecision: 2,
    minVolume: '0.01',
    maxVolume: '50.00',
    volumeStep: '0.01',
    marginRate: '0.05',
    defaultSpreadBps: '4.0',
    referencePrice: '71.85',
    providerSymbol: 'USOIL.SIM',
  },
  {
    instrumentId: 'inst_btcusd',
    canonicalSymbol: 'BTC/USD',
    displayName: 'Bitcoin / US Dollar CFD',
    assetClass: 'CRYPTO_CFD',
    baseCurrency: 'BTC',
    quoteCurrency: 'USD',
    contractSize: '1',
    tickSize: '0.50',
    tickValue: '0.50',
    pricePrecision: 2,
    volumePrecision: 2,
    minVolume: '0.01',
    maxVolume: '20.00',
    volumeStep: '0.01',
    marginRate: '0.10',
    defaultSpreadBps: '5.5',
    referencePrice: '96420.00',
    providerSymbol: 'BTCUSD.SIM',
  },
];

export async function ensureSeedData() {
  const existingTenants = await Tenant.countDocuments();
  if (existingTenants > 0) {
    return { seeded: false };
  }

  const passwordHash = await bcrypt.hash('Demo@1234', 10);

  // Create 2 independent broker tenants to demonstrate strict tenant isolation
  await Tenant.create([
    {
      tenantId: 'tenant_alpha',
      name: 'AlphaFX Markets (Demo)',
      slug: 'alphafx',
      plan: 'ENTERPRISE',
      status: 'ACTIVE',
      baseCurrency: 'USD',
      branding: {
        brandName: 'AlphaFX Demo',
        primaryColor: '#22d3ee',
        supportEmail: 'desk@alphafx-demo.traide.online',
      },
      executionProfile: { defaultAdapter: 'SIMULATOR', executionModel: 'A_BOOK', allowBBook: false },
    },
    {
      tenantId: 'tenant_vanguard',
      name: 'Vanguard Prime Brokers (Demo)',
      slug: 'vanguard',
      plan: 'PRO',
      status: 'ACTIVE',
      baseCurrency: 'USD',
      branding: {
        brandName: 'Vanguard Demo',
        primaryColor: '#10b981',
        supportEmail: 'desk@vanguard-demo.traide.online',
      },
      executionProfile: { defaultAdapter: 'MOCK_LP', executionModel: 'A_BOOK', allowBBook: false },
    },
  ]);

  // Seed Canonical Instruments
  await Instrument.insertMany(CANONICAL_INSTRUMENTS);

  // Seed Broker Instrument Configs for both tenants
  const configs = [];
  for (const tenantId of ['tenant_alpha', 'tenant_vanguard']) {
    for (const inst of CANONICAL_INSTRUMENTS) {
      configs.push({
        configId: `cfg_${tenantId}_${inst.instrumentId}`,
        tenantId,
        instrumentId: inst.instrumentId,
        brokerAlias: tenantId === 'tenant_vanguard' ? `${inst.canonicalSymbol}.PRO` : inst.canonicalSymbol,
        enabled: true,
        spreadMarkupBps: tenantId === 'tenant_vanguard' ? '0.3' : '0.6',
        commissionPerLot: tenantId === 'tenant_vanguard' ? '2.50' : '3.50',
        maxLeverage: inst.assetClass === 'CRYPTO_CFD' ? 10 : 100,
        maxOrderVolume: inst.maxVolume,
      });
    }
  }
  await BrokerInstrumentConfig.insertMany(configs);

  // Seed Connectors (Sandbox / Simulated only)
  await Connector.insertMany([
    {
      connectorId: 'conn_demo_sim',
      name: 'TrAIde Deterministic Simulator',
      provider: 'TrAIde Internal Sim',
      category: 'LIQUIDITY_PROVIDER',
      adapterType: 'SIMULATOR',
      environment: 'SANDBOX',
      capabilities: ['MARKET_ORDER', 'LIMIT_ORDER', 'STOP_ORDER', 'PARTIAL_FILL', 'CANCEL'],
      secretRef: 'vault://sandbox/connectors/demo-sim',
      status: 'CONNECTED',
      latencyMs: 6,
    },
    {
      connectorId: 'conn_mock_lp',
      name: 'Mock Institutional LP Bridge',
      provider: 'MockLP (FIX 4.4 Sim)',
      category: 'LIQUIDITY_PROVIDER',
      adapterType: 'MOCK_LP',
      environment: 'SANDBOX',
      capabilities: ['MARKET_ORDER', 'LIMIT_ORDER', 'DROP_COPY', 'RECONCILE_QUERY'],
      secretRef: 'vault://sandbox/connectors/mock-lp-fix',
      status: 'CONNECTED',
      latencyMs: 18,
    },
    {
      connectorId: 'conn_demo_md',
      name: 'Demo Market Data Feed',
      provider: 'TrAIde Sim Tick Feed',
      category: 'MARKET_DATA',
      adapterType: 'MOCK_DATA',
      environment: 'SANDBOX',
      capabilities: ['STREAM_QUOTES', 'OHLCV_HISTORY', 'STALE_DETECTION'],
      secretRef: 'vault://sandbox/connectors/demo-md',
      status: 'CONNECTED',
      latencyMs: 4,
    },
  ]);

  // Seed Demo Users across all roles defined in PDF Section 2
  const users = [
    {
      userId: 'usr_super_admin',
      tenantId: 'tenant_alpha',
      email: 'superadmin@traide.online',
      passwordHash,
      fullName: 'Aarav Mehta (Super Admin)',
      role: 'SUPER_ADMIN',
    },
    {
      userId: 'usr_alpha_admin',
      tenantId: 'tenant_alpha',
      email: 'admin@alphafx.demo',
      passwordHash,
      fullName: 'Priya Nair (Broker Admin)',
      role: 'BROKER_ADMIN',
    },
    {
      userId: 'usr_alpha_dealer',
      tenantId: 'tenant_alpha',
      email: 'dealer@alphafx.demo',
      passwordHash,
      fullName: 'Rohan Kapoor (Dealing Desk)',
      role: 'DEALER',
    },
    {
      userId: 'usr_alpha_risk',
      tenantId: 'tenant_alpha',
      email: 'risk@alphafx.demo',
      passwordHash,
      fullName: 'Elena Vance (Risk Manager)',
      role: 'RISK_MANAGER',
    },
    {
      userId: 'usr_alpha_partner',
      tenantId: 'tenant_alpha',
      email: 'partner@alphafx.demo',
      passwordHash,
      fullName: 'Vikram Singh (IB Partner)',
      role: 'IB_PARTNER',
      referralCode: 'ALPHAPARTNER26',
    },
    {
      userId: 'usr_alpha_auditor',
      tenantId: 'tenant_alpha',
      email: 'auditor@alphafx.demo',
      passwordHash,
      fullName: 'Sonia Patel (Compliance Auditor)',
      role: 'AUDITOR',
    },
    {
      userId: 'usr_alpha_trader',
      tenantId: 'tenant_alpha',
      email: 'trader@alphafx.demo',
      passwordHash,
      fullName: 'Arjun Sharma (Demo Trader)',
      role: 'TRADER',
      attributedPartnerId: 'usr_alpha_partner',
    },
    {
      userId: 'usr_vanguard_trader',
      tenantId: 'tenant_vanguard',
      email: 'trader@vanguard.demo',
      passwordHash,
      fullName: 'Marcus Chen (Vanguard Trader)',
      role: 'TRADER',
    },
  ];
  await User.insertMany(users);

  // Seed Demo Trading Accounts + Double-Entry Initial Demo Deposits
  const demoAccounts = [
    {
      accountId: 'acct_alpha_demo_01',
      tenantId: 'tenant_alpha',
      userId: 'usr_alpha_trader',
      accountNumber: 'AFX-DEMO-10042',
      accountGroup: 'DEMO_PRO_ECN',
      currency: 'USD',
      leverage: 100,
      marginMode: 'NETTING',
      balance: '0.00',
      initialDeposit: '50000.00',
    },
    {
      accountId: 'acct_vanguard_demo_01',
      tenantId: 'tenant_vanguard',
      userId: 'usr_vanguard_trader',
      accountNumber: 'VGD-DEMO-88011',
      accountGroup: 'DEMO_PRIME',
      currency: 'USD',
      leverage: 50,
      marginMode: 'NETTING',
      balance: '0.00',
      initialDeposit: '25000.00',
    },
  ];

  for (const acc of demoAccounts) {
    await TradingAccount.create({
      accountId: acc.accountId,
      tenantId: acc.tenantId,
      userId: acc.userId,
      accountNumber: acc.accountNumber,
      accountGroup: acc.accountGroup,
      currency: acc.currency,
      leverage: acc.leverage,
      marginMode: acc.marginMode,
      balance: '0.00',
      executionMode: 'DEMO',
    });

    await postClientCashMovement({
      tenantId: acc.tenantId,
      accountId: acc.accountId,
      currency: acc.currency,
      entryType: 'DEMO_DEPOSIT',
      amountSigned: acc.initialDeposit,
      contraAccount: 'BROKER_DEMO_TREASURY',
      description: `Initial simulated demo balance funding (${acc.accountNumber})`,
      sourceEvent: 'SEED_INITIALIZATION',
      actorId: 'system_seed',
      correlationId: `corr_seed_${acc.accountId}`,
      idempotencyKey: `seed_deposit_${acc.accountId}`,
    });
  }

  await recordAuditEvent({
    tenantId: 'tenant_alpha',
    actorId: 'system_seed',
    actorRole: 'SUPER_ADMIN',
    action: 'PLATFORM_SEEDED',
    resourceType: 'SYSTEM',
    resourceId: 'traide_demo',
    reason: 'Initial demo environment bootstrap',
    requestId: `req_${uuidv4()}`,
    correlationId: `corr_${uuidv4()}`,
  });

  return { seeded: true };
}
