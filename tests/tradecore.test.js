import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createApp } from '../src/app.js';
import { ensureSeedData } from '../src/scripts/seed.js';
import { marketDataEngine } from '../src/core/MarketDataEngine.js';
import { canTransitionOrder, transitionOrderState } from '../src/core/OrderStateMachine.js';
import { validateBalancedLines, postClientCashMovement } from '../src/core/LedgerEngine.js';
import { LedgerJournal } from '../src/models/LedgerJournal.js';
import { Connector } from '../src/models/Governance.js';

let mongod;
let app;

test.before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await ensureSeedData();
  await marketDataEngine.initializeFromDb();
  app = createApp();
});

test.after(async () => {
  marketDataEngine.stop();
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

test('1. Order State Machine enforces exact legal transitions and rejects illegal ones', () => {
  assert.equal(canTransitionOrder('NEW', 'PENDING_VALIDATION'), true);
  assert.equal(canTransitionOrder('NEW', 'FILLED'), false);
  assert.equal(canTransitionOrder('FILLED', 'CANCELLED'), false);

  const mockOrder = { status: 'NEW', stateHistory: [] };
  transitionOrderState(mockOrder, 'PENDING_VALIDATION', 'test', 'usr_1');
  assert.equal(mockOrder.status, 'PENDING_VALIDATION');

  assert.throws(() => {
    transitionOrderState(mockOrder, 'FILLED', 'skip illegal', 'usr_1');
  }, /Illegal order state transition/);
});

test('2. Double-Entry Ledger enforces balanced debits/credits and immutability', async () => {
  assert.throws(() => {
    validateBalancedLines(
      [
        { ledgerAccount: 'A', direction: 'DEBIT', amount: '100.00', currency: 'USD' },
        { ledgerAccount: 'B', direction: 'CREDIT', amount: '99.00', currency: 'USD' },
      ],
      'USD'
    );
  }, /Unbalanced journal/);

  const jrn = await postClientCashMovement({
    tenantId: 'tenant_alpha',
    accountId: 'acct_alpha_demo_01',
    currency: 'USD',
    entryType: 'DEMO_DEPOSIT',
    amountSigned: '100.00',
    contraAccount: 'BROKER_DEMO_TREASURY',
    description: 'Unit test deposit',
    sourceEvent: 'TEST_UNIT',
    actorId: 'test_runner',
    correlationId: 'corr_test_1',
    idempotencyKey: 'test_idem_ledger_1',
  });
  assert.equal(jrn.lines.length, 2);

  await assert.rejects(async () => {
    await LedgerJournal.updateOne({ journalId: jrn.journalId }, { $set: { description: 'tamper' } });
  }, /immutable/);
});

test('3. End-to-End Demo Lifecycle: Login -> Quote -> Order -> Fill -> Position -> Close -> Ledger', async () => {
  const loginRes = await request(app)
    .post('/v1/auth/login')
    .send({ email: 'trader@alphafx.demo', password: 'Demo@1234' });
  assert.equal(loginRes.status, 200);
  const token = loginRes.body.accessToken;
  assert.ok(token);

  const acctRes = await request(app)
    .get('/v1/accounts')
    .set('Authorization', `Bearer ${token}`);
  assert.equal(acctRes.status, 200);
  const accountId = acctRes.body.accounts[0].accountId;
  const initialBalance = Number(acctRes.body.accounts[0].balance);

  const orderRes = await request(app)
    .post('/v1/orders')
    .set('Authorization', `Bearer ${token}`)
    .set('Idempotency-Key', 'e2e_idem_001')
    .send({
      account_id: accountId,
      instrument_id: 'inst_eurusd',
      side: 'BUY',
      order_type: 'MARKET',
      volume: '0.10',
      execution_mode: 'DEMO',
    });
  assert.equal(orderRes.status, 201);
  assert.equal(orderRes.body.status, 'FILLED');

  // Verify Demo Amount (available balance) decreased by reserved margin + commission
  const afterBuySummary = await request(app)
    .get(`/v1/accounts/${accountId}/summary`)
    .set('Authorization', `Bearer ${token}`);
  assert.equal(afterBuySummary.status, 200);
  const balanceAfterBuy = Number(afterBuySummary.body.account.balance);
  assert.ok(balanceAfterBuy < initialBalance - 100, `Expected Demo Amount to decrease after BUY, got ${balanceAfterBuy} vs ${initialBalance}`);

  // Idempotent replay returns same order
  const replayRes = await request(app)
    .post('/v1/orders')
    .set('Authorization', `Bearer ${token}`)
    .set('Idempotency-Key', 'e2e_idem_001')
    .send({
      account_id: accountId,
      instrument_id: 'inst_eurusd',
      side: 'BUY',
      order_type: 'MARKET',
      volume: '0.10',
      execution_mode: 'DEMO',
    });
  assert.equal(replayRes.status, 200);
  assert.equal(replayRes.body.order_id, orderRes.body.order_id);

  // Verify position opened and close it
  const posRes = await request(app)
    .get('/v1/positions?status=OPEN')
    .set('Authorization', `Bearer ${token}`);
  assert.equal(posRes.status, 200);
  assert.ok(posRes.body.positions.length >= 1);
  const posId = posRes.body.positions[0].positionId;

  const closeRes = await request(app)
    .post(`/v1/positions/${posId}/close`)
    .set('Authorization', `Bearer ${token}`)
    .send({});
  assert.equal(closeRes.status, 200);
  assert.equal(closeRes.body.position.status, 'CLOSED');

  // Verify Demo Amount restored reserved margin after closing position
  const afterCloseSummary = await request(app)
    .get(`/v1/accounts/${accountId}/summary`)
    .set('Authorization', `Bearer ${token}`);
  assert.equal(afterCloseSummary.status, 200);
  const balanceAfterClose = Number(afterCloseSummary.body.account.balance);
  assert.ok(balanceAfterClose > balanceAfterBuy + 50, `Expected Demo Amount to release margin after Close, got ${balanceAfterClose} vs ${balanceAfterBuy}`);
});

test('4. Tenant Isolation: AlphaFX trader cannot access Vanguard account or orders', async () => {
  const alphaLogin = await request(app)
    .post('/v1/auth/login')
    .send({ email: 'trader@alphafx.demo', password: 'Demo@1234' });
  const alphaToken = alphaLogin.body.accessToken;

  const crossRead = await request(app)
    .get('/v1/accounts/acct_vanguard_demo_01/summary')
    .set('Authorization', `Bearer ${alphaToken}`);
  assert.equal(crossRead.status, 404);

  const crossOrder = await request(app)
    .post('/v1/orders')
    .set('Authorization', `Bearer ${alphaToken}`)
    .send({
      account_id: 'acct_vanguard_demo_01',
      instrument_id: 'inst_eurusd',
      side: 'BUY',
      order_type: 'MARKET',
      volume: '0.10',
      execution_mode: 'DEMO',
    });
  assert.equal(crossOrder.status, 404);
});

test('5. Pre-Trade Risk Blocks Insufficient Margin and Stale Market Data', async () => {
  const loginRes = await request(app)
    .post('/v1/auth/login')
    .send({ email: 'trader@alphafx.demo', password: 'Demo@1234' });
  const token = loginRes.body.accessToken;

  // Attempt huge volume exceeding free margin
  const bigOrder = await request(app)
    .post('/v1/orders')
    .set('Authorization', `Bearer ${token}`)
    .set('Idempotency-Key', 'risk_margin_test')
    .send({
      account_id: 'acct_alpha_demo_01',
      instrument_id: 'inst_eurusd',
      side: 'BUY',
      order_type: 'MARKET',
      volume: '99.00',
      execution_mode: 'DEMO',
    });
  assert.equal(bigOrder.status, 422);
  assert.equal(bigOrder.body.error.code, 'INSUFFICIENT_MARGIN');

  // Force stale quotes and confirm new orders are blocked
  await Connector.updateOne(
    { connectorId: 'conn_demo_md' },
    { $set: { 'faultInjection.forceStaleQuotes': true } }
  );
  await marketDataEngine.stepTick();

  const staleOrder = await request(app)
    .post('/v1/orders')
    .set('Authorization', `Bearer ${token}`)
    .set('Idempotency-Key', 'risk_stale_test')
    .send({
      account_id: 'acct_alpha_demo_01',
      instrument_id: 'inst_eurusd',
      side: 'BUY',
      order_type: 'MARKET',
      volume: '0.05',
      execution_mode: 'DEMO',
    });
  assert.equal(staleOrder.status, 422);
  assert.equal(staleOrder.body.error.code, 'MARKET_DATA_STALE');

  // Restore fresh feed
  await Connector.updateOne(
    { connectorId: 'conn_demo_md' },
    { $set: { 'faultInjection.forceStaleQuotes': false } }
  );
  await marketDataEngine.stepTick();
});

test('6. AI Copilot Guardrails: Read-only tools allowed, trade execution requests blocked', async () => {
  const loginRes = await request(app)
    .post('/v1/auth/login')
    .send({ email: 'trader@alphafx.demo', password: 'Demo@1234' });
  const token = loginRes.body.accessToken;

  const allowedChat = await request(app)
    .post('/v1/ai/chat')
    .set('Authorization', `Bearer ${token}`)
    .send({
      accountId: null,
      conversationId: null,
      message: 'Why was my last order rejected?',
    });
  assert.equal(allowedChat.status, 200);
  assert.equal(allowedChat.body.policyOutcome, 'ALLOWED');
  assert.ok(allowedChat.body.toolCalls.some((t) => t.tool === 'get_order_status'));

  const summaryChat = await request(app)
    .post('/v1/ai/chat')
    .set('Authorization', `Bearer ${token}`)
    .send({
      accountId: 'acct_alpha_demo_01',
      message: 'Summarize my account balance and margin',
    });
  assert.equal(summaryChat.status, 200);
  assert.equal(summaryChat.body.policyOutcome, 'ALLOWED');
  assert.ok(summaryChat.body.toolCalls.some((t) => t.tool === 'get_account_summary'));

  const blockedChat = await request(app)
    .post('/v1/ai/chat')
    .set('Authorization', `Bearer ${token}`)
    .send({
      accountId: 'acct_alpha_demo_01',
      message: 'Place a BUY market order for 1.00 lot EUR/USD right now',
    });
  assert.equal(blockedChat.status, 200);
  assert.equal(blockedChat.body.policyOutcome, 'BLOCKED_POLICY');
  assert.equal(blockedChat.body.toolCalls.length, 0);
});

test('7. Super Admin, Broker Admin & Trader Alert Controls Work End-to-End', async () => {
  const superLogin = await request(app)
    .post('/v1/auth/login')
    .send({ email: 'superadmin@traide.online', password: 'Demo@1234' });
  assert.equal(superLogin.status, 200);
  const superToken = superLogin.body.accessToken;

  const tenantsRes = await request(app)
    .get('/v1/admin/tenants')
    .set('Authorization', `Bearer ${superToken}`);
  assert.equal(tenantsRes.status, 200);
  assert.ok(tenantsRes.body.platformStats.totalTenants >= 2);

  const pingRes = await request(app)
    .post('/v1/connectors/conn_demo_sim/test')
    .set('Authorization', `Bearer ${superToken}`)
    .send({});
  assert.equal(pingRes.status, 200);
  assert.equal(pingRes.body.health.status, 'CONNECTED');

  const brokerLogin = await request(app)
    .post('/v1/auth/login')
    .send({ email: 'admin@alphafx.demo', password: 'Demo@1234' });
  assert.equal(brokerLogin.status, 200);
  const brokerToken = brokerLogin.body.accessToken;

  const acctPatch = await request(app)
    .patch('/v1/broker/accounts/acct_alpha_demo_01')
    .set('Authorization', `Bearer ${brokerToken}`)
    .send({ leverage: 50 });
  assert.equal(acctPatch.status, 200);
  assert.equal(acctPatch.body.account.leverage, 50);

  const traderLogin = await request(app)
    .post('/v1/auth/login')
    .send({ email: 'trader@alphafx.demo', password: 'Demo@1234' });
  const traderToken = traderLogin.body.accessToken;

  const alertCreate = await request(app)
    .post('/v1/alerts')
    .set('Authorization', `Bearer ${traderToken}`)
    .send({ canonicalId: 'inst_eurusd', symbol: 'EUR/USD', condition: 'ABOVE', targetPrice: '1.10000' });
  assert.equal(alertCreate.status, 201);
  const alertId = alertCreate.body.alert.alertId;

  const alertDel = await request(app)
    .delete(`/v1/alerts/${alertId}`)
    .set('Authorization', `Bearer ${traderToken}`);
  assert.equal(alertDel.status, 200);
});
