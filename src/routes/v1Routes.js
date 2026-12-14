import express from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { v4 as uuidv4 } from 'uuid';
import { requireAuth, requireRoles, sendError, signAccessToken } from '../middleware/auth.js';
import { Tenant } from '../models/Tenant.js';
import { User, USER_ROLES } from '../models/User.js';
import { TradingAccount } from '../models/TradingAccount.js';
import { Instrument, BrokerInstrumentConfig } from '../models/Instrument.js';
import { Order, Execution } from '../models/Order.js';
import { Position } from '../models/Position.js';
import { LedgerJournal } from '../models/LedgerJournal.js';
import { Connector, AuditEvent, DomainEvent, ReconciliationCase, AiConversation } from '../models/Governance.js';
import { marketDataEngine } from '../core/MarketDataEngine.js';
import {
  cancelPendingOrder,
  closePosition,
  getAccountSummary,
  placeDemoOrder,
  runReconciliation,
} from '../core/TradeCoreService.js';
import { postClientCashMovement } from '../core/LedgerEngine.js';
import { recordAuditEvent } from '../core/AuditAndEventService.js';
import { AI_SAFE_TOOLS, handleCopilotChat } from '../core/AiCopilotService.js';
import { adapters } from '../core/ExecutionAdapters.js';
import { CANONICAL_INSTRUMENTS } from '../scripts/seed.js';

const router = express.Router();

// ---------------------------------------------------------------------------
// 1. Health & Platform Meta (Public)
// ---------------------------------------------------------------------------
router.get('/health', (_req, res) => {
  res.json({
    status: 'OK',
    platform: 'TrAIde.Online',
    executionMode: 'DEMO',
    marketDataMode: 'SIMULATED',
    connectorEnvironment: 'SANDBOX',
    timestamp: new Date().toISOString(),
  });
});

// Public role directory (no credentials or password hints exposed)
router.get('/auth/demo-directory', async (_req, res) => {
  const users = await User.find({}, 'userId tenantId email fullName role').lean();
  const tenants = await Tenant.find({}, 'tenantId name slug').lean();
  const tMap = new Map(tenants.map((t) => [t.tenantId, t.name]));
  res.json({
    executionMode: 'DEMO',
    users: users.map((u) => ({
      fullName: u.fullName,
      role: u.role,
      tenantId: u.tenantId,
      tenantName: tMap.get(u.tenantId) || u.tenantId,
    })),
  });
});

// ---------------------------------------------------------------------------
// 2. Authentication
// ---------------------------------------------------------------------------
router.post('/auth/login', async (req, res) => {
  const schema = z.object({
    email: z.string().email(),
    password: z.string().min(1),
    tenantId: z.string().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return sendError(res, req, 400, 'VALIDATION_ERROR', 'Invalid login payload.', parsed.error.flatten());
  }

  const query = { email: parsed.data.email.toLowerCase() };
  if (parsed.data.tenantId) query.tenantId = parsed.data.tenantId;

  const user = await User.findOne(query);
  if (!user || !(await bcrypt.compare(parsed.data.password, user.passwordHash))) {
    return sendError(res, req, 401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
  }
  if (user.status !== 'ACTIVE') {
    return sendError(res, req, 403, 'USER_DISABLED', `User account is ${user.status}.`);
  }

  const tenant = await Tenant.findOne({ tenantId: user.tenantId }).lean();
  const accessToken = signAccessToken(user);

  await recordAuditEvent({
    tenantId: user.tenantId,
    actorId: user.userId,
    actorRole: user.role,
    action: 'AUTH_LOGIN',
    resourceType: 'USER',
    resourceId: user.userId,
    requestId: req.requestId,
    correlationId: req.correlationId,
  });

  return res.json({
    accessToken,
    user: {
      userId: user.userId,
      tenantId: user.tenantId,
      email: user.email,
      fullName: user.fullName,
      role: user.role,
      referralCode: user.referralCode,
      watchlist: user.watchlist,
    },
    tenant,
  });
});

router.get('/auth/me', requireAuth, async (req, res) => {
  const [user, tenant] = await Promise.all([
    User.findOne({ tenantId: req.auth.tenantId, userId: req.auth.userId }).select('-passwordHash').lean(),
    Tenant.findOne({ tenantId: req.auth.tenantId }).lean(),
  ]);
  if (!user) return sendError(res, req, 404, 'USER_NOT_FOUND', 'User not found.');
  return res.json({ user, tenant });
});

// ---------------------------------------------------------------------------
// 3. Accounts & Ledger
// ---------------------------------------------------------------------------
router.get('/accounts', requireAuth, async (req, res) => {
  const filter = { tenantId: req.auth.tenantId };
  if (req.auth.role === 'TRADER') {
    filter.userId = req.auth.userId;
  }
  const accounts = await TradingAccount.find(filter).lean();
  return res.json({ accounts });
});

router.get('/accounts/:accountId/summary', requireAuth, async (req, res) => {
  try {
    const account = await TradingAccount.findOne({
      tenantId: req.auth.tenantId,
      accountId: req.params.accountId,
    }).lean();
    if (!account) return sendError(res, req, 404, 'ACCOUNT_NOT_FOUND', 'Trading account not found.');
    if (req.auth.role === 'TRADER' && account.userId !== req.auth.userId) {
      return sendError(res, req, 403, 'FORBIDDEN_ACCOUNT', 'You cannot access another user account.');
    }
    const summary = await getAccountSummary(req.auth.tenantId, req.params.accountId);
    return res.json(summary);
  } catch (err) {
    return sendError(res, req, err.status || 500, err.code || 'INTERNAL_ERROR', err.message);
  }
});

router.post('/accounts/:accountId/demo-topup', requireAuth, async (req, res) => {
  const schema = z.object({ amount: z.string().regex(/^\d+(\.\d{1,2})?$/) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return sendError(res, req, 400, 'VALIDATION_ERROR', 'Provide a valid positive decimal amount.');
  }
  const account = await TradingAccount.findOne({
    tenantId: req.auth.tenantId,
    accountId: req.params.accountId,
  }).lean();
  if (!account) return sendError(res, req, 404, 'ACCOUNT_NOT_FOUND', 'Account not found.');
  if (req.auth.role === 'TRADER' && account.userId !== req.auth.userId) {
    return sendError(res, req, 403, 'FORBIDDEN_ACCOUNT', 'Cannot top up another user account.');
  }

  const journal = await postClientCashMovement({
    tenantId: req.auth.tenantId,
    accountId: account.accountId,
    currency: account.currency,
    entryType: 'DEMO_DEPOSIT',
    amountSigned: parsed.data.amount,
    contraAccount: 'BROKER_DEMO_TREASURY',
    description: `Demo simulated funds top-up (+$${parsed.data.amount})`,
    sourceEvent: 'USER_DEMO_TOPUP',
    actorId: req.auth.userId,
    correlationId: req.correlationId,
    idempotencyKey: req.headers['idempotency-key'] || `topup_${req.requestId}`,
  });

  return res.json({ journal, balanceAfter: journal.balanceAfter });
});

// ---------------------------------------------------------------------------
// 4. Instruments, Market Data, Candles & Watchlist
// ---------------------------------------------------------------------------
router.get('/instruments', requireAuth, async (req, res) => {
  const [instruments, configs] = await Promise.all([
    Instrument.find({ isActive: true }).lean(),
    BrokerInstrumentConfig.find({ tenantId: req.auth.tenantId }).lean(),
  ]);
  const cfgMap = new Map(configs.map((c) => [c.instrumentId, c]));

  const items = instruments
    .map((inst) => {
      const cfg = cfgMap.get(inst.instrumentId);
      const quote = marketDataEngine.getTenantQuote(inst.instrumentId, cfg);
      return {
        ...inst,
        brokerConfig: cfg || null,
        quote,
      };
    })
    .filter((i) => i.brokerConfig?.enabled !== false || ['BROKER_ADMIN', 'SUPER_ADMIN', 'RISK_MANAGER'].includes(req.auth.role));

  return res.json({ instruments: items, marketDataMode: 'SIMULATED' });
});

router.get('/instruments/:instrumentId/candles', requireAuth, async (req, res) => {
  const timeframe = req.query.timeframe || '5m';
  const candles = marketDataEngine.getCandles(req.params.instrumentId, String(timeframe));
  return res.json({
    instrumentId: req.params.instrumentId,
    timeframe,
    sourceType: 'SIMULATED_HISTORICAL',
    candles,
  });
});

router.put('/watchlists', requireAuth, async (req, res) => {
  const schema = z.object({ watchlist: z.array(z.string()).max(30) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return sendError(res, req, 400, 'VALIDATION_ERROR', 'Invalid watchlist.');

  await User.updateOne(
    { tenantId: req.auth.tenantId, userId: req.auth.userId },
    { $set: { watchlist: parsed.data.watchlist } }
  );
  return res.json({ watchlist: parsed.data.watchlist });
});

router.get('/alerts', requireAuth, async (req, res) => {
  const user = await User.findOne({ tenantId: req.auth.tenantId, userId: req.auth.userId }, 'priceAlerts').lean();
  return res.json({ alerts: user?.priceAlerts || [] });
});

router.post('/alerts', requireAuth, async (req, res) => {
  const schema = z.object({
    canonicalId: z.string(),
    symbol: z.string(),
    condition: z.enum(['ABOVE', 'BELOW']),
    targetPrice: z.string(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return sendError(res, req, 400, 'VALIDATION_ERROR', 'Invalid price alert.');

  const alert = { alertId: `alrt_${uuidv4()}`, ...parsed.data, triggered: false, createdAt: new Date() };
  await User.updateOne(
    { tenantId: req.auth.tenantId, userId: req.auth.userId },
    { $push: { priceAlerts: alert } }
  );
  return res.status(201).json({ alert });
});

router.delete('/alerts/:alertId', requireAuth, async (req, res) => {
  await User.updateOne(
    { tenantId: req.auth.tenantId, userId: req.auth.userId },
    { $pull: { priceAlerts: { alertId: req.params.alertId } } }
  );
  return res.json({ deleted: true, alertId: req.params.alertId });
});

// ---------------------------------------------------------------------------
// 5. Orders & Positions (Authoritative Trade Core)
// ---------------------------------------------------------------------------
router.post('/orders', requireAuth, async (req, res) => {
  if (req.auth.role === 'AUDITOR') {
    return sendError(res, req, 403, 'READ_ONLY_ROLE', 'Auditor role cannot submit orders.');
  }
  const schema = z.object({
    account_id: z.string().min(1),
    instrument_id: z.string().min(1),
    side: z.enum(['BUY', 'SELL']),
    order_type: z.enum(['MARKET', 'LIMIT', 'STOP']),
    volume: z.union([z.string(), z.number()]).transform(String),
    limit_price: z.union([z.string(), z.number(), z.null()]).optional().transform((v) => (v ? String(v) : null)),
    stop_price: z.union([z.string(), z.number(), z.null()]).optional().transform((v) => (v ? String(v) : null)),
    stop_loss: z.union([z.string(), z.number(), z.null()]).optional().transform((v) => (v ? String(v) : null)),
    take_profit: z.union([z.string(), z.number(), z.null()]).optional().transform((v) => (v ? String(v) : null)),
    execution_mode: z.literal('DEMO').default('DEMO'),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return sendError(res, req, 400, 'VALIDATION_ERROR', 'Invalid order payload.', parsed.error.flatten());
  }

  const idempotencyKey = req.headers['idempotency-key'] || `idem_${req.requestId}`;

  try {
    const result = await placeDemoOrder({
      tenantId: req.auth.tenantId,
      userId: req.auth.userId,
      actorRole: req.auth.role,
      idempotencyKey,
      correlationId: req.correlationId,
      requestId: req.requestId,
      input: {
        accountId: parsed.data.account_id,
        instrumentId: parsed.data.instrument_id,
        side: parsed.data.side,
        orderType: parsed.data.order_type,
        volume: parsed.data.volume,
        limitPrice: parsed.data.limit_price,
        stopPrice: parsed.data.stop_price,
        stopLoss: parsed.data.stop_loss,
        takeProfit: parsed.data.take_profit,
      },
    });

    return res.status(result.idempotentReplay ? 200 : 201).json({
      order_id: result.order.orderId,
      status: result.order.status,
      tenant_id: result.order.tenantId,
      account_id: result.order.accountId,
      instrument_id: result.order.instrumentId,
      execution_mode: 'DEMO',
      created_at: result.order.createdAt,
      correlation_id: result.order.correlationId,
      order: result.order,
      idempotent_replay: result.idempotentReplay,
    });
  } catch (err) {
    return sendError(res, req, err.status || 422, err.code || 'ORDER_REJECTED', err.message, err.details);
  }
});

router.get('/orders', requireAuth, async (req, res) => {
  const filter = { tenantId: req.auth.tenantId };
  if (req.auth.role === 'TRADER') filter.userId = req.auth.userId;
  if (req.query.accountId) filter.accountId = String(req.query.accountId);
  if (req.query.status) filter.status = String(req.query.status);

  const orders = await Order.find(filter).sort({ createdAt: -1 }).limit(100).lean();
  return res.json({ orders });
});

router.post('/orders/:orderId/cancel', requireAuth, async (req, res) => {
  try {
    const order = await cancelPendingOrder({
      tenantId: req.auth.tenantId,
      userId: req.auth.userId,
      actorRole: req.auth.role,
      orderId: req.params.orderId,
      correlationId: req.correlationId,
      requestId: req.requestId,
    });
    return res.json({ order });
  } catch (err) {
    return sendError(res, req, err.status || 400, err.code || 'CANCEL_FAILED', err.message);
  }
});

router.get('/positions', requireAuth, async (req, res) => {
  const filter = { tenantId: req.auth.tenantId };
  if (req.auth.role === 'TRADER') filter.userId = req.auth.userId;
  if (req.query.status) filter.status = String(req.query.status);
  const positions = await Position.find(filter).sort({ createdAt: -1 }).limit(100).lean();
  return res.json({ positions });
});

router.post('/positions/:positionId/close', requireAuth, async (req, res) => {
  try {
    const result = await closePosition({
      tenantId: req.auth.tenantId,
      userId: req.auth.userId,
      actorRole: req.auth.role,
      positionId: req.params.positionId,
      volumeToClose: req.body?.volume ? String(req.body.volume) : null,
      correlationId: req.correlationId,
      requestId: req.requestId,
    });
    return res.json(result);
  } catch (err) {
    return sendError(res, req, err.status || 400, err.code || 'CLOSE_FAILED', err.message);
  }
});

router.patch('/positions/:positionId/sl-tp', requireAuth, async (req, res) => {
  const pos = await Position.findOne({
    tenantId: req.auth.tenantId,
    positionId: req.params.positionId,
    status: 'OPEN',
  });
  if (!pos) return sendError(res, req, 404, 'POSITION_NOT_FOUND', 'Open position not found.');
  if (req.auth.role === 'TRADER' && pos.userId !== req.auth.userId) {
    return sendError(res, req, 403, 'FORBIDDEN', 'Cannot edit another user position.');
  }

  pos.stopLoss = req.body.stop_loss ? String(req.body.stop_loss) : null;
  pos.takeProfit = req.body.take_profit ? String(req.body.take_profit) : null;
  await pos.save();
  return res.json({ position: pos.toObject() });
});

// ---------------------------------------------------------------------------
// 6. History, Executions, Double-Entry Ledger & Statements
// ---------------------------------------------------------------------------
router.get('/executions', requireAuth, async (req, res) => {
  const filter = { tenantId: req.auth.tenantId };
  if (req.query.accountId) filter.accountId = String(req.query.accountId);
  if (req.auth.role === 'TRADER') {
    const accts = await TradingAccount.find({ tenantId: req.auth.tenantId, userId: req.auth.userId }, 'accountId').lean();
    filter.accountId = { $in: accts.map((a) => a.accountId) };
  }
  const executions = await Execution.find(filter).sort({ executedAt: -1 }).limit(100).lean();
  return res.json({ executions });
});

router.get('/transactions', requireAuth, async (req, res) => {
  const filter = { tenantId: req.auth.tenantId };
  if (req.auth.role === 'TRADER') {
    const accts = await TradingAccount.find({ tenantId: req.auth.tenantId, userId: req.auth.userId }, 'accountId').lean();
    filter.accountId = { $in: accts.map((a) => a.accountId) };
  }
  const journals = await LedgerJournal.find(filter).sort({ postedAt: -1 }).limit(100).lean();
  return res.json({ journals });
});

router.get('/statements/:accountId', requireAuth, async (req, res) => {
  const account = await TradingAccount.findOne({
    tenantId: req.auth.tenantId,
    accountId: req.params.accountId,
  }).lean();
  if (!account) return sendError(res, req, 404, 'ACCOUNT_NOT_FOUND', 'Account not found.');
  if (req.auth.role === 'TRADER' && account.userId !== req.auth.userId) {
    return sendError(res, req, 403, 'FORBIDDEN', 'Forbidden.');
  }

  const [journals, executions, positions] = await Promise.all([
    LedgerJournal.find({ tenantId: req.auth.tenantId, accountId: account.accountId }).sort({ postedAt: -1 }).lean(),
    Execution.find({ tenantId: req.auth.tenantId, accountId: account.accountId }).sort({ executedAt: -1 }).lean(),
    Position.find({ tenantId: req.auth.tenantId, accountId: account.accountId }).sort({ createdAt: -1 }).lean(),
  ]);

  return res.json({
    statementGeneratedAt: new Date().toISOString(),
    executionMode: 'DEMO_SIMULATED',
    account,
    journals,
    executions,
    positions,
  });
});

// ---------------------------------------------------------------------------
// 7. Broker Admin & Configuration (Tenant-Scoped)
// ---------------------------------------------------------------------------
router.get('/broker/config', requireAuth, requireRoles('BROKER_ADMIN', 'RISK_MANAGER', 'DEALER', 'SUPER_ADMIN', 'AUDITOR'), async (req, res) => {
  const [tenant, users, accounts, instrumentConfigs, auditEvents, recentOrders, openPositions] = await Promise.all([
    Tenant.findOne({ tenantId: req.auth.tenantId }).lean(),
    User.find({ tenantId: req.auth.tenantId }, '-passwordHash').lean(),
    TradingAccount.find({ tenantId: req.auth.tenantId }).lean(),
    BrokerInstrumentConfig.find({ tenantId: req.auth.tenantId }).lean(),
    AuditEvent.find({ tenantId: req.auth.tenantId }).sort({ occurredAt: -1 }).limit(60).lean(),
    Order.find({ tenantId: req.auth.tenantId }).sort({ createdAt: -1 }).limit(50).lean(),
    Position.find({ tenantId: req.auth.tenantId, status: 'OPEN' }).sort({ createdAt: -1 }).lean(),
  ]);
  return res.json({ tenant, users, accounts, instrumentConfigs, auditEvents, recentOrders, openPositions });
});

router.put('/broker/config', requireAuth, requireRoles('BROKER_ADMIN', 'SUPER_ADMIN'), async (req, res) => {
  const tenant = await Tenant.findOne({ tenantId: req.auth.tenantId });
  if (!tenant) return sendError(res, req, 404, 'TENANT_NOT_FOUND', 'Tenant not found.');

  if (req.body.brandName) tenant.branding.brandName = String(req.body.brandName);
  if (req.body.supportEmail) tenant.branding.supportEmail = String(req.body.supportEmail);
  if (req.body.defaultAdapter && ['SIMULATOR', 'MOCK_LP'].includes(req.body.defaultAdapter)) {
    tenant.executionProfile.defaultAdapter = req.body.defaultAdapter;
  }
  if (req.body.maxOrderNotionalUsd) tenant.riskSettings.maxOrderNotionalUsd = String(req.body.maxOrderNotionalUsd);
  if (req.body.maxAccountExposureUsd) tenant.riskSettings.maxAccountExposureUsd = String(req.body.maxAccountExposureUsd);
  if (req.body.marginCallLevelPct) tenant.riskSettings.marginCallLevelPct = String(req.body.marginCallLevelPct);
  if (req.body.stopOutLevelPct) tenant.riskSettings.stopOutLevelPct = String(req.body.stopOutLevelPct);
  if (typeof req.body.killSwitchActive === 'boolean') {
    tenant.riskSettings.killSwitchActive = req.body.killSwitchActive;
    tenant.riskSettings.killSwitchReason = String(req.body.killSwitchReason || 'Updated by Broker Admin');
  }
  tenant.configVersion += 1;
  await tenant.save();

  await recordAuditEvent({
    tenantId: req.auth.tenantId,
    actorId: req.auth.userId,
    actorRole: req.auth.role,
    action: 'BROKER_CONFIG_UPDATED',
    resourceType: 'TENANT',
    resourceId: tenant.tenantId,
    reason: req.body.reason || 'Broker configuration updated',
    requestId: req.requestId,
    correlationId: req.correlationId,
    metadata: { configVersion: tenant.configVersion },
  });

  return res.json({ tenant: tenant.toObject() });
});

router.patch('/broker/users/:userId', requireAuth, requireRoles('BROKER_ADMIN', 'SUPER_ADMIN'), async (req, res) => {
  const schema = z.object({
    status: z.enum(['ACTIVE', 'DISABLED', 'LOCKED']).optional(),
    role: z.enum(USER_ROLES).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return sendError(res, req, 400, 'VALIDATION_ERROR', 'Invalid user update payload.');

  const user = await User.findOne({ tenantId: req.auth.tenantId, userId: req.params.userId });
  if (!user) return sendError(res, req, 404, 'USER_NOT_FOUND', 'User not found in your tenant.');
  if (user.userId === req.auth.userId && parsed.data.status && parsed.data.status !== 'ACTIVE') {
    return sendError(res, req, 400, 'SELF_DISABLE_BLOCKED', 'You cannot disable your own active admin user.');
  }

  if (parsed.data.status) user.status = parsed.data.status;
  if (parsed.data.role) user.role = parsed.data.role;
  await user.save();

  await recordAuditEvent({
    tenantId: req.auth.tenantId,
    actorId: req.auth.userId,
    actorRole: req.auth.role,
    action: 'BROKER_USER_UPDATED',
    resourceType: 'USER',
    resourceId: user.userId,
    reason: req.body.reason || 'User status/role updated by Broker Admin',
    requestId: req.requestId,
    correlationId: req.correlationId,
    metadata: parsed.data,
  });

  return res.json({
    user: { userId: user.userId, email: user.email, fullName: user.fullName, role: user.role, status: user.status },
  });
});

router.patch('/broker/accounts/:accountId', requireAuth, requireRoles('BROKER_ADMIN', 'RISK_MANAGER', 'SUPER_ADMIN'), async (req, res) => {
  const schema = z.object({
    leverage: z.number().int().min(1).max(500).optional(),
    status: z.enum(['ACTIVE', 'RESTRICTED', 'MARGIN_CALL', 'CLOSED']).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return sendError(res, req, 400, 'VALIDATION_ERROR', 'Invalid account update payload.');

  const account = await TradingAccount.findOne({ tenantId: req.auth.tenantId, accountId: req.params.accountId });
  if (!account) return sendError(res, req, 404, 'ACCOUNT_NOT_FOUND', 'Account not found.');

  if (parsed.data.leverage !== undefined) account.leverage = parsed.data.leverage;
  if (parsed.data.status) account.status = parsed.data.status;
  await account.save();

  await recordAuditEvent({
    tenantId: req.auth.tenantId,
    actorId: req.auth.userId,
    actorRole: req.auth.role,
    action: 'BROKER_ACCOUNT_UPDATED',
    resourceType: 'TRADING_ACCOUNT',
    resourceId: account.accountId,
    reason: req.body.reason || 'Account settings updated',
    requestId: req.requestId,
    correlationId: req.correlationId,
    metadata: parsed.data,
  });

  return res.json({ account: account.toObject() });
});

router.post('/broker/users', requireAuth, requireRoles('BROKER_ADMIN', 'SUPER_ADMIN'), async (req, res) => {
  const schema = z.object({
    email: z.string().email(),
    fullName: z.string().min(2),
    role: z.enum(USER_ROLES).default('TRADER'),
    initialDemoBalance: z.string().default('25000.00'),
    leverage: z.number().int().min(1).max(500).default(100),
    password: z.string().min(6).default('Demo@1234'),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return sendError(res, req, 400, 'VALIDATION_ERROR', 'Invalid user data.', parsed.error.flatten());

  const existing = await User.findOne({ tenantId: req.auth.tenantId, email: parsed.data.email.toLowerCase() });
  if (existing) return sendError(res, req, 409, 'USER_EXISTS', 'User email already exists in this tenant.');

  const userId = `usr_${uuidv4()}`;
  const passwordHash = await bcrypt.hash(parsed.data.password, 10);
  const user = await User.create({
    userId,
    tenantId: req.auth.tenantId,
    email: parsed.data.email.toLowerCase(),
    fullName: parsed.data.fullName,
    role: parsed.data.role,
    passwordHash,
  });

  let account = null;
  if (parsed.data.role === 'TRADER') {
    const accountId = `acct_${uuidv4()}`;
    account = await TradingAccount.create({
      accountId,
      tenantId: req.auth.tenantId,
      userId,
      accountNumber: `DEMO-${Math.floor(100000 + Math.random() * 900000)}`,
      leverage: parsed.data.leverage,
      balance: '0.00',
      executionMode: 'DEMO',
    });

    await postClientCashMovement({
      tenantId: req.auth.tenantId,
      accountId,
      currency: 'USD',
      entryType: 'DEMO_DEPOSIT',
      amountSigned: parsed.data.initialDemoBalance,
      contraAccount: 'BROKER_DEMO_TREASURY',
      description: `Initial demo balance provisioned by ${req.auth.fullName}`,
      sourceEvent: 'BROKER_USER_PROVISIONING',
      actorId: req.auth.userId,
      correlationId: req.correlationId,
      idempotencyKey: `prov_${accountId}`,
    });
    account = await TradingAccount.findOne({ accountId }).lean();
  }

  await recordAuditEvent({
    tenantId: req.auth.tenantId,
    actorId: req.auth.userId,
    actorRole: req.auth.role,
    action: 'BROKER_USER_CREATED',
    resourceType: 'USER',
    resourceId: userId,
    requestId: req.requestId,
    correlationId: req.correlationId,
    metadata: { role: parsed.data.role, accountId: account?.accountId },
  });

  return res.status(201).json({
    user: { userId: user.userId, email: user.email, fullName: user.fullName, role: user.role },
    account,
  });
});

router.put('/broker/instruments/:instrumentId', requireAuth, requireRoles('BROKER_ADMIN', 'RISK_MANAGER', 'SUPER_ADMIN'), async (req, res) => {
  const cfg = await BrokerInstrumentConfig.findOne({
    tenantId: req.auth.tenantId,
    instrumentId: req.params.instrumentId,
  });
  if (!cfg) return sendError(res, req, 404, 'CONFIG_NOT_FOUND', 'Broker instrument config not found.');

  if (typeof req.body.enabled === 'boolean') cfg.enabled = req.body.enabled;
  if (req.body.spreadMarkupBps !== undefined) cfg.spreadMarkupBps = String(req.body.spreadMarkupBps);
  if (req.body.commissionPerLot !== undefined) cfg.commissionPerLot = String(req.body.commissionPerLot);
  if (req.body.maxLeverage !== undefined) cfg.maxLeverage = Number(req.body.maxLeverage);
  if (req.body.maxOrderVolume !== undefined) cfg.maxOrderVolume = String(req.body.maxOrderVolume);
  if (req.body.brokerAlias) cfg.brokerAlias = String(req.body.brokerAlias);
  cfg.version += 1;
  cfg.updatedBy = req.auth.userId;
  await cfg.save();

  await recordAuditEvent({
    tenantId: req.auth.tenantId,
    actorId: req.auth.userId,
    actorRole: req.auth.role,
    action: 'BROKER_INSTRUMENT_UPDATED',
    resourceType: 'INSTRUMENT_CONFIG',
    resourceId: cfg.configId,
    reason: req.body.reason || 'Broker instrument settings changed',
    requestId: req.requestId,
    correlationId: req.correlationId,
  });

  return res.json({ config: cfg.toObject() });
});

// ---------------------------------------------------------------------------
// 8. Risk, Dealer & Reconciliation Workspaces
// ---------------------------------------------------------------------------
router.get('/risk/exposure', requireAuth, requireRoles('RISK_MANAGER', 'DEALER', 'BROKER_ADMIN', 'SUPER_ADMIN', 'AUDITOR'), async (req, res) => {
  const [tenant, accounts, orders, cases, events] = await Promise.all([
    Tenant.findOne({ tenantId: req.auth.tenantId }).lean(),
    TradingAccount.find({ tenantId: req.auth.tenantId }).lean(),
    Order.find({ tenantId: req.auth.tenantId }).sort({ createdAt: -1 }).limit(100).lean(),
    ReconciliationCase.find({ tenantId: req.auth.tenantId }).sort({ createdAt: -1 }).limit(50).lean(),
    DomainEvent.find({ tenantId: req.auth.tenantId }).sort({ occurredAt: -1 }).limit(40).lean(),
  ]);

  const accountSummaries = await Promise.all(
    accounts.map((a) => getAccountSummary(req.auth.tenantId, a.accountId))
  );

  // Aggregate net exposure by instrument
  const exposureBySymbol = {};
  for (const s of accountSummaries) {
    for (const p of s.openPositions) {
      if (!exposureBySymbol[p.canonicalSymbol]) {
        exposureBySymbol[p.canonicalSymbol] = { symbol: p.canonicalSymbol, buyLots: 0, sellLots: 0, netNotionalUsd: 0 };
      }
      if (p.side === 'BUY') {
        exposureBySymbol[p.canonicalSymbol].buyLots += Number(p.volume);
        exposureBySymbol[p.canonicalSymbol].netNotionalUsd += Number(p.notionalUsd);
      } else {
        exposureBySymbol[p.canonicalSymbol].sellLots += Number(p.volume);
        exposureBySymbol[p.canonicalSymbol].netNotionalUsd -= Number(p.notionalUsd);
      }
    }
  }

  return res.json({
    tenant,
    accountSummaries,
    exposureBySymbol: Object.values(exposureBySymbol),
    recentOrders: orders,
    reconciliationCases: cases,
    domainEvents: events,
  });
});

router.post('/risk/kill-switch', requireAuth, requireRoles('RISK_MANAGER', 'DEALER', 'BROKER_ADMIN', 'SUPER_ADMIN'), async (req, res) => {
  const schema = z.object({
    active: z.boolean(),
    reason: z.string().min(3),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return sendError(res, req, 400, 'VALIDATION_ERROR', 'Explicit reason is required for kill switch.');

  const tenant = await Tenant.findOne({ tenantId: req.auth.tenantId });
  tenant.riskSettings.killSwitchActive = parsed.data.active;
  tenant.riskSettings.killSwitchReason = parsed.data.reason;
  tenant.configVersion += 1;
  await tenant.save();

  await recordAuditEvent({
    tenantId: req.auth.tenantId,
    actorId: req.auth.userId,
    actorRole: req.auth.role,
    action: parsed.data.active ? 'KILL_SWITCH_ACTIVATED' : 'KILL_SWITCH_DEACTIVATED',
    resourceType: 'TENANT',
    resourceId: tenant.tenantId,
    reason: parsed.data.reason,
    requestId: req.requestId,
    correlationId: req.correlationId,
  });

  return res.json({ killSwitchActive: tenant.riskSettings.killSwitchActive, reason: parsed.data.reason });
});

router.post('/reconciliation/run', requireAuth, requireRoles('DEALER', 'RISK_MANAGER', 'BROKER_ADMIN', 'SUPER_ADMIN'), async (req, res) => {
  const result = await runReconciliation(req.auth.tenantId, req.auth.userId, req.auth.role);
  return res.json(result);
});

router.patch('/reconciliation/:caseId', requireAuth, requireRoles('DEALER', 'RISK_MANAGER', 'BROKER_ADMIN', 'SUPER_ADMIN'), async (req, res) => {
  const schema = z.object({
    status: z.enum(['OPEN', 'ACKNOWLEDGED', 'RESOLVED']),
    resolutionNote: z.string().min(2).max(500),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return sendError(res, req, 400, 'VALIDATION_ERROR', 'Status and resolution note required.');

  const recCase = await ReconciliationCase.findOne({ tenantId: req.auth.tenantId, caseId: req.params.caseId });
  if (!recCase) return sendError(res, req, 404, 'CASE_NOT_FOUND', 'Reconciliation case not found.');

  recCase.status = parsed.data.status;
  recCase.resolutionNote = parsed.data.resolutionNote;
  recCase.resolvedBy = req.auth.userId;
  await recCase.save();

  await recordAuditEvent({
    tenantId: req.auth.tenantId,
    actorId: req.auth.userId,
    actorRole: req.auth.role,
    action: 'RECONCILIATION_CASE_UPDATED',
    resourceType: 'RECONCILIATION_CASE',
    resourceId: recCase.caseId,
    reason: parsed.data.resolutionNote,
    requestId: req.requestId,
    correlationId: req.correlationId,
    metadata: { status: parsed.data.status },
  });

  return res.json({ case: recCase.toObject() });
});

// ---------------------------------------------------------------------------
// 9. Partner / IB Portal (Strictly Scoped to Partner's Attributed Clients)
// ---------------------------------------------------------------------------
router.get('/partner/overview', requireAuth, requireRoles('IB_PARTNER', 'BROKER_ADMIN', 'SUPER_ADMIN'), async (req, res) => {
  const partnerId = req.auth.role === 'IB_PARTNER' ? req.auth.userId : (req.query.partnerId || 'usr_alpha_partner');
  const [partner, clients, commissionEvents] = await Promise.all([
    User.findOne({ tenantId: req.auth.tenantId, userId: String(partnerId) }, '-passwordHash').lean(),
    User.find({ tenantId: req.auth.tenantId, attributedPartnerId: String(partnerId) }, '-passwordHash').lean(),
    DomainEvent.find({
      tenantId: req.auth.tenantId,
      eventType: 'partner.commission_accrued',
      aggregateId: String(partnerId),
    })
      .sort({ occurredAt: -1 })
      .limit(50)
      .lean(),
  ]);

  const totalRebateUsd = commissionEvents.reduce((acc, e) => acc + Number(e.payload?.rebateUsd || 0), 0).toFixed(2);
  return res.json({
    partner,
    referralLink: `https://client.traide.online/register?ref=${partner?.referralCode || 'PARTNER_DEMO'}`,
    attributedClients: clients,
    commissionRatePct: '25.00',
    totalRebateUsd,
    commissionEvents,
  });
});

// ---------------------------------------------------------------------------
// 10. Super Admin & Connector Control Plane
// ---------------------------------------------------------------------------
router.get('/admin/tenants', requireAuth, requireRoles('SUPER_ADMIN'), async (_req, res) => {
  const [tenants, users, accounts, orders, connectors, globalAudits] = await Promise.all([
    Tenant.find({}).lean(),
    User.find({}, 'userId tenantId role status').lean(),
    TradingAccount.find({}, 'accountId tenantId balance').lean(),
    Order.find({}, 'orderId tenantId status').lean(),
    Connector.find({}).lean(),
    AuditEvent.find({}).sort({ occurredAt: -1 }).limit(60).lean(),
  ]);

  const enrichedTenants = tenants.map((t) => ({
    ...t,
    stats: {
      usersCount: users.filter((u) => u.tenantId === t.tenantId).length,
      accountsCount: accounts.filter((a) => a.tenantId === t.tenantId).length,
      ordersCount: orders.filter((o) => o.tenantId === t.tenantId).length,
    },
  }));

  return res.json({
    tenants: enrichedTenants,
    platformStats: {
      totalTenants: tenants.length,
      activeTenants: tenants.filter((t) => t.status === 'ACTIVE').length,
      totalUsers: users.length,
      totalAccounts: accounts.length,
      totalOrders: orders.length,
      connectedConnectors: connectors.filter((c) => c.status === 'CONNECTED' && !c.circuitBreakerOpen).length,
      totalConnectors: connectors.length,
    },
    globalAudits,
  });
});

router.post('/admin/tenants', requireAuth, requireRoles('SUPER_ADMIN'), async (req, res) => {
  const schema = z.object({
    name: z.string().min(2),
    slug: z.string().min(2).regex(/^[a-z0-9-]+$/),
    plan: z.enum(['STARTER', 'PRO', 'ENTERPRISE']).default('PRO'),
    baseCurrency: z.string().default('USD'),
    adminEmail: z.string().email().optional(),
    adminName: z.string().min(2).optional(),
    adminPassword: z.string().min(6).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return sendError(res, req, 400, 'VALIDATION_ERROR', 'Invalid tenant input.', parsed.error.flatten());

  const existing = await Tenant.findOne({ slug: parsed.data.slug });
  if (existing) return sendError(res, req, 409, 'TENANT_EXISTS', 'Tenant slug already exists.');

  const tenantId = `tenant_${parsed.data.slug}`;
  const tenant = await Tenant.create({
    tenantId,
    name: parsed.data.name,
    slug: parsed.data.slug,
    plan: parsed.data.plan,
    baseCurrency: parsed.data.baseCurrency,
    branding: { brandName: parsed.data.name },
  });

  // Provision canonical instruments for new tenant
  const configs = CANONICAL_INSTRUMENTS.map((inst) => ({
    configId: `cfg_${tenantId}_${inst.instrumentId}`,
    tenantId,
    instrumentId: inst.instrumentId,
    brokerAlias: inst.canonicalSymbol,
    enabled: true,
  }));
  await BrokerInstrumentConfig.insertMany(configs);

  // Optionally provision initial Broker Admin for the new tenant
  let createdAdmin = null;
  if (parsed.data.adminEmail) {
    const passwordHash = await bcrypt.hash(parsed.data.adminPassword || 'Demo@1234', 10);
    createdAdmin = await User.create({
      userId: `usr_${uuidv4()}`,
      tenantId,
      email: parsed.data.adminEmail.toLowerCase(),
      fullName: parsed.data.adminName || `${parsed.data.name} Admin`,
      role: 'BROKER_ADMIN',
      passwordHash,
    });
  }

  await recordAuditEvent({
    tenantId,
    actorId: req.auth.userId,
    actorRole: req.auth.role,
    action: 'TENANT_PROVISIONED',
    resourceType: 'TENANT',
    resourceId: tenantId,
    requestId: req.requestId,
    correlationId: req.correlationId,
    metadata: { plan: parsed.data.plan, brokerAdminEmail: createdAdmin?.email || null },
  });

  return res.status(201).json({
    tenant,
    brokerAdmin: createdAdmin ? { userId: createdAdmin.userId, email: createdAdmin.email, role: createdAdmin.role } : null,
  });
});

router.patch('/admin/tenants/:tenantId', requireAuth, requireRoles('SUPER_ADMIN'), async (req, res) => {
  const schema = z.object({
    plan: z.enum(['STARTER', 'PRO', 'ENTERPRISE']).optional(),
    status: z.enum(['ACTIVE', 'SUSPENDED', 'READ_ONLY']).optional(),
    killSwitchActive: z.boolean().optional(),
    reason: z.string().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return sendError(res, req, 400, 'VALIDATION_ERROR', 'Invalid tenant update.');

  const tenant = await Tenant.findOne({ tenantId: req.params.tenantId });
  if (!tenant) return sendError(res, req, 404, 'TENANT_NOT_FOUND', 'Tenant not found.');

  if (parsed.data.plan) tenant.plan = parsed.data.plan;
  if (parsed.data.status) tenant.status = parsed.data.status;
  if (typeof parsed.data.killSwitchActive === 'boolean') {
    tenant.riskSettings.killSwitchActive = parsed.data.killSwitchActive;
    tenant.riskSettings.killSwitchReason = parsed.data.reason || 'Super Admin action';
  }
  tenant.configVersion += 1;
  await tenant.save();

  await recordAuditEvent({
    tenantId: tenant.tenantId,
    actorId: req.auth.userId,
    actorRole: req.auth.role,
    action: 'SUPER_ADMIN_TENANT_UPDATED',
    resourceType: 'TENANT',
    resourceId: tenant.tenantId,
    reason: parsed.data.reason || 'Platform tenant settings updated',
    requestId: req.requestId,
    correlationId: req.correlationId,
    metadata: parsed.data,
  });

  return res.json({ tenant: tenant.toObject() });
});

router.post('/connectors/:connectorId/test', requireAuth, requireRoles('SUPER_ADMIN', 'DEALER', 'RISK_MANAGER'), async (req, res) => {
  const conn = await Connector.findOne({ connectorId: req.params.connectorId });
  if (!conn) return sendError(res, req, 404, 'CONNECTOR_NOT_FOUND', 'Connector not found.');

  const adapter = adapters[conn.adapterType];
  const health = adapter
    ? await adapter.health()
    : { adapterId: conn.adapterType, status: conn.status, latencyMs: 5, environment: 'SANDBOX', checkedAt: new Date().toISOString() };
  const caps = adapter && typeof adapter.capabilities === 'function' ? await adapter.capabilities() : null;

  conn.heartbeatAt = new Date();
  conn.latencyMs = health.latencyMs || conn.latencyMs;
  await conn.save();

  await recordAuditEvent({
    tenantId: req.auth.tenantId,
    actorId: req.auth.userId,
    actorRole: req.auth.role,
    action: 'CONNECTOR_HEALTH_TESTED',
    resourceType: 'CONNECTOR',
    resourceId: conn.connectorId,
    requestId: req.requestId,
    correlationId: req.correlationId,
    metadata: { health },
  });

  return res.json({ connector: conn.toObject(), health, capabilities: caps });
});

router.get('/connectors', requireAuth, async (_req, res) => {
  const connectors = await Connector.find({}).lean();
  const liveHealth = await Promise.all([adapters.SIMULATOR.health(), adapters.MOCK_LP.health()]);
  return res.json({ connectors, adapterHealth: liveHealth });
});

router.patch('/connectors/:connectorId/fault-injection', requireAuth, requireRoles('SUPER_ADMIN', 'DEALER', 'RISK_MANAGER'), async (req, res) => {
  const conn = await Connector.findOne({ connectorId: req.params.connectorId });
  if (!conn) return sendError(res, req, 404, 'CONNECTOR_NOT_FOUND', 'Connector not found.');

  if (typeof req.body.circuitBreakerOpen === 'boolean') conn.circuitBreakerOpen = req.body.circuitBreakerOpen;
  if (req.body.status && ['CONNECTED', 'DEGRADED', 'DISCONNECTED', 'DISABLED'].includes(req.body.status)) {
    conn.status = req.body.status;
  }
  if (req.body.faultInjection) {
    conn.faultInjection = { ...conn.faultInjection.toObject(), ...req.body.faultInjection };
  }
  conn.version += 1;
  await conn.save();

  await recordAuditEvent({
    tenantId: req.auth.tenantId,
    actorId: req.auth.userId,
    actorRole: req.auth.role,
    action: 'CONNECTOR_CONTROL_UPDATED',
    resourceType: 'CONNECTOR',
    resourceId: conn.connectorId,
    reason: req.body.reason || 'Sandbox connector fault/circuit toggle',
    requestId: req.requestId,
    correlationId: req.correlationId,
    metadata: { faultInjection: conn.faultInjection, circuitBreakerOpen: conn.circuitBreakerOpen },
  });

  return res.json({ connector: conn.toObject() });
});

// ---------------------------------------------------------------------------
// 11. AI Trading Copilot (Read-Only + Policy Enforced)
// ---------------------------------------------------------------------------
router.get('/ai/tools', requireAuth, (_req, res) => {
  res.json({ tools: AI_SAFE_TOOLS, mode: 'READ_ONLY_COPILOT' });
});

router.get('/ai/conversations', requireAuth, async (req, res) => {
  const conversations = await AiConversation.find({
    tenantId: req.auth.tenantId,
    userId: req.auth.userId,
  })
    .sort({ updatedAt: -1 })
    .limit(10)
    .lean();
  return res.json({ conversations });
});

router.post('/ai/chat', requireAuth, async (req, res) => {
  const schema = z.object({
    message: z.string().trim().min(1, 'Message is required.').max(1500),
    accountId: z.string().nullish(),
    conversationId: z.string().nullish(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    return sendError(
      res,
      req,
      400,
      'VALIDATION_ERROR',
      parsed.error.issues[0]?.message || 'Invalid AI chat request.',
      parsed.error.flatten()
    );
  }

  try {
    const result = await handleCopilotChat({
      tenantId: req.auth.tenantId,
      userId: req.auth.userId,
      actorRole: req.auth.role,
      accountId: parsed.data.accountId || null,
      message: parsed.data.message,
      conversationId: parsed.data.conversationId || null,
      requestId: req.requestId,
    });

    return res.json(result);
  } catch (err) {
    return sendError(res, req, err.status || 500, err.code || 'AI_COPILOT_ERROR', err.message);
  }
});

export default router;
