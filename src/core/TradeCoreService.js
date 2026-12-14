import { v4 as uuidv4 } from 'uuid';
import { Order, Execution } from '../models/Order.js';
import { Position } from '../models/Position.js';
import { TradingAccount } from '../models/TradingAccount.js';
import { Tenant } from '../models/Tenant.js';
import { Instrument, BrokerInstrumentConfig } from '../models/Instrument.js';
import { Connector, ReconciliationCase } from '../models/Governance.js';
import { User } from '../models/User.js';
import { d } from '../utils/decimal.js';
import { transitionOrderState } from './OrderStateMachine.js';
import { adapters } from './ExecutionAdapters.js';
import { marketDataEngine } from './MarketDataEngine.js';
import {
  calculateMarginAndNotional,
  calculateUnrealizedPnl,
  validatePreTradeOrder,
} from './RiskAndMarginEngine.js';
import { postClientCashMovement } from './LedgerEngine.js';
import { publishDomainEvent, recordAuditEvent } from './AuditAndEventService.js';

export async function getAccountSummary(tenantId, accountId) {
  const account = await TradingAccount.findOne({ tenantId, accountId }).lean();
  if (!account) {
    const err = new Error('Trading account not found.');
    err.status = 404;
    err.code = 'ACCOUNT_NOT_FOUND';
    throw err;
  }

  const openPositions = await Position.find({ tenantId, accountId, status: 'OPEN' }).lean();
  const instruments = await Instrument.find({}).lean();
  const instMap = new Map(instruments.map((i) => [i.instrumentId, i]));
  const brokerConfigs = await BrokerInstrumentConfig.find({ tenantId }).lean();
  const cfgMap = new Map(brokerConfigs.map((c) => [c.instrumentId, c]));

  let totalUnrealizedPnl = d(0);
  let totalUsedMargin = d(0);
  let totalExposureUsd = d(0);

  const enrichedPositions = openPositions.map((pos) => {
    const inst = instMap.get(pos.instrumentId);
    const cfg = cfgMap.get(pos.instrumentId);
    const quote = marketDataEngine.getTenantQuote(pos.instrumentId, cfg);
    const bid = quote?.bid || pos.entryPrice;
    const ask = quote?.ask || pos.entryPrice;

    const { unrealizedPnl, markPrice } = calculateUnrealizedPnl({
      side: pos.side,
      volume: pos.volume,
      entryPrice: pos.entryPrice,
      currentBid: bid,
      currentAsk: ask,
      contractSize: inst?.contractSize || '100000',
      quoteCurrency: inst?.quoteCurrency || 'USD',
      baseCurrency: inst?.baseCurrency || 'USD',
    });

    const { notionalUsd } = calculateMarginAndNotional({
      volume: pos.volume,
      price: markPrice,
      contractSize: inst?.contractSize || '100000',
      leverage: account.leverage,
      instrumentMarginRate: inst?.marginRate || '0.01',
      quoteCurrency: inst?.quoteCurrency || 'USD',
      baseCurrency: inst?.baseCurrency || 'USD',
    });

    totalUnrealizedPnl = totalUnrealizedPnl.plus(d(unrealizedPnl));
    totalUsedMargin = totalUsedMargin.plus(d(pos.marginUsed));
    totalExposureUsd = totalExposureUsd.plus(d(notionalUsd));

    return {
      ...pos,
      markPrice,
      unrealizedPnl,
      notionalUsd,
    };
  });

  // account.balance reflects Available Demo Cash (margin for open positions is held in CLIENT_MARGIN_ESCROW_DEMO)
  const balance = d(account.balance);
  const credit = d(account.credit || '0');
  const equity = balance.plus(credit).plus(totalUsedMargin).plus(totalUnrealizedPnl);
  const freeMargin = balance.plus(credit).plus(totalUnrealizedPnl);
  const marginLevelPct = totalUsedMargin.gt(0)
    ? equity.div(totalUsedMargin).times(100).toFixed(2)
    : '9999.00';

  return {
    account: {
      ...account,
      balance: balance.toFixed(2),
      equity: equity.toFixed(2),
      usedMargin: totalUsedMargin.toFixed(2),
      freeMargin: freeMargin.toFixed(2),
      marginLevelPct,
      unrealizedPnl: totalUnrealizedPnl.toFixed(2),
      exposureUsd: totalExposureUsd.toFixed(2),
    },
    openPositions: enrichedPositions,
  };
}

export async function placeDemoOrder({
  tenantId,
  userId,
  actorRole,
  idempotencyKey,
  correlationId,
  requestId,
  input,
}) {
  // Check idempotency first
  const existingOrder = await Order.findOne({
    tenantId,
    accountId: input.accountId,
    idempotencyKey,
  }).lean();
  if (existingOrder) {
    return { order: existingOrder, idempotentReplay: true };
  }

  const [tenant, account, instrument, brokerConfig] = await Promise.all([
    Tenant.findOne({ tenantId }).lean(),
    TradingAccount.findOne({ tenantId, accountId: input.accountId }).lean(),
    Instrument.findOne({ instrumentId: input.instrumentId }).lean(),
    BrokerInstrumentConfig.findOne({ tenantId, instrumentId: input.instrumentId }).lean(),
  ]);

  if (!account) {
    const err = new Error('Trading account not found in your tenant.');
    err.status = 404;
    err.code = 'ACCOUNT_NOT_FOUND';
    throw err;
  }
  if (actorRole === 'TRADER' && account.userId !== userId) {
    const err = new Error('Account access denied.');
    err.status = 403;
    err.code = 'FORBIDDEN_ACCOUNT';
    throw err;
  }

  const summary = await getAccountSummary(tenantId, account.accountId);
  const quote = marketDataEngine.getTenantQuote(input.instrumentId, brokerConfig);

  const order = new Order({
    orderId: `ord_${uuidv4()}`,
    tenantId,
    accountId: account.accountId,
    userId: account.userId,
    instrumentId: input.instrumentId,
    canonicalSymbol: instrument?.canonicalSymbol || input.instrumentId,
    brokerAlias: brokerConfig?.brokerAlias || instrument?.canonicalSymbol || input.instrumentId,
    side: input.side,
    orderType: input.orderType,
    volume: d(input.volume).toFixed(instrument?.volumePrecision ?? 2),
    filledVolume: '0.00',
    remainingVolume: d(input.volume).toFixed(instrument?.volumePrecision ?? 2),
    limitPrice: input.limitPrice ? String(input.limitPrice) : null,
    stopPrice: input.stopPrice ? String(input.stopPrice) : null,
    stopLoss: input.stopLoss ? String(input.stopLoss) : null,
    takeProfit: input.takeProfit ? String(input.takeProfit) : null,
    status: 'NEW',
    executionMode: 'DEMO',
    adapterUsed: tenant?.executionProfile?.defaultAdapter || 'SIMULATOR',
    idempotencyKey,
    correlationId,
    stateHistory: [{ from: null, to: 'NEW', reason: 'Order received', actorId: userId, at: new Date() }],
  });

  transitionOrderState(order, 'PENDING_VALIDATION', 'Pre-trade validation started', userId);

  const validation = validatePreTradeOrder({
    tenant,
    account,
    instrument,
    brokerConfig,
    quote,
    orderInput: input,
    accountSummary: summary.account,
    openPositionsExposureUsd: summary.account.exposureUsd,
  });

  if (!validation.ok) {
    transitionOrderState(order, 'REJECTED', `${validation.code}: ${validation.message}`, 'RiskEngine');
    order.rejectionCode = validation.code;
    order.rejectionReason = validation.message;
    await order.save();

    await publishDomainEvent({
      eventType: 'order.rejected',
      tenantId,
      aggregateId: order.orderId,
      correlationId,
      payload: {
        orderId: order.orderId,
        accountId: order.accountId,
        code: validation.code,
        message: validation.message,
      },
    });

    const err = new Error(validation.message);
    err.status = 422;
    err.code = validation.code;
    err.details = validation.details || { orderId: order.orderId };
    throw err;
  }

  order.estimatedMargin = validation.requiredMargin;
  transitionOrderState(order, 'APPROVED', 'Passed pre-trade risk & margin checks', 'RiskEngine');
  await order.save();

  await publishDomainEvent({
    eventType: 'order.accepted',
    tenantId,
    aggregateId: order.orderId,
    correlationId,
    payload: { orderId: order.orderId, accountId: order.accountId, symbol: order.canonicalSymbol },
  });

  // Route to normalized ExecutionAdapter
  const adapterName = tenant.executionProfile?.defaultAdapter || 'SIMULATOR';
  const adapter = adapters[adapterName] || adapters.SIMULATOR;
  const connectorId = adapterName === 'MOCK_LP' ? 'conn_mock_lp' : 'conn_demo_sim';
  const connectorConfig = await Connector.findOne({ connectorId }).lean();

  transitionOrderState(order, 'ROUTING', `Routing via ${adapterName}`, 'ExecutionEngine');
  const sentState = adapterName === 'MOCK_LP' ? 'SENT_TO_LP' : 'SENT_TO_SIMULATOR';
  transitionOrderState(order, sentState, `Submitted to ${adapterName}`, 'ExecutionEngine');

  const execResult = await adapter.submitOrder(
    {
      orderId: order.orderId,
      canonicalSymbol: order.canonicalSymbol,
      side: order.side,
      orderType: order.orderType,
      volume: order.volume,
      executablePrice: validation.executablePrice,
      tickSize: instrument.tickSize,
      pricePrecision: instrument.pricePrecision,
      volumePrecision: instrument.volumePrecision,
    },
    connectorConfig
  );

  if (execResult.outcome === 'REJECTED') {
    transitionOrderState(order, 'REJECTED', execResult.reasonMessage, adapterName);
    order.rejectionCode = execResult.reasonCode;
    order.rejectionReason = execResult.reasonMessage;
    await order.save();

    await publishDomainEvent({
      eventType: 'order.rejected',
      tenantId,
      aggregateId: order.orderId,
      correlationId,
      payload: { orderId: order.orderId, code: execResult.reasonCode, message: execResult.reasonMessage },
    });

    const err = new Error(execResult.reasonMessage);
    err.status = 502;
    err.code = execResult.reasonCode;
    throw err;
  }

  order.externalOrderId = execResult.externalOrderId;
  transitionOrderState(order, 'ACKNOWLEDGED', `Acknowledged by ${adapterName}`, adapterName);

  if (execResult.fills && execResult.fills.length > 0) {
    for (const fill of execResult.fills) {
      await applyExecutionFill({
        order,
        fill,
        instrument,
        brokerConfig,
        account,
        adapterName,
        correlationId,
        actorId: userId,
      });
    }
  } else {
    await order.save();
  }

  await recordAuditEvent({
    tenantId,
    actorId: userId,
    actorRole,
    action: 'ORDER_SUBMITTED',
    resourceType: 'ORDER',
    resourceId: order.orderId,
    requestId,
    correlationId,
    metadata: {
      symbol: order.canonicalSymbol,
      side: order.side,
      type: order.orderType,
      volume: order.volume,
      status: order.status,
    },
  });

  return { order: order.toObject(), idempotentReplay: false };
}

export async function applyExecutionFill({
  order,
  fill,
  instrument,
  brokerConfig,
  account,
  adapterName,
  correlationId,
  actorId,
}) {
  const fillVol = d(fill.fillVolume);
  const prevFilled = d(order.filledVolume);
  const newFilled = prevFilled.plus(fillVol);
  const totalVol = d(order.volume);
  const remaining = totalVol.minus(newFilled);

  const nextState = remaining.lte(0) ? 'FILLED' : 'PARTIALLY_FILLED';
  transitionOrderState(
    order,
    nextState,
    `Fill ${fill.fillVolume} @ ${fill.fillPrice}`,
    adapterName
  );

  order.filledVolume = newFilled.toFixed(instrument.volumePrecision);
  order.remainingVolume = (remaining.lt(0) ? d(0) : remaining).toFixed(instrument.volumePrecision);
  order.avgFillPrice = fill.fillPrice;
  await order.save();

  const commission = fillVol
    .times(d(brokerConfig?.commissionPerLot || '3.50'))
    .toFixed(2);

  const execution = await Execution.create({
    executionId: `exe_${uuidv4()}`,
    tenantId: order.tenantId,
    orderId: order.orderId,
    accountId: order.accountId,
    instrumentId: order.instrumentId,
    canonicalSymbol: order.canonicalSymbol,
    side: order.side,
    fillVolume: fill.fillVolume,
    fillPrice: fill.fillPrice,
    commission,
    slippage: fill.slippage || '0.00',
    sourceAdapter: adapterName,
    sourceType: 'EXECUTABLE_DEMO',
    externalExecId: fill.externalExecId,
    correlationId,
    executedAt: new Date(),
  });

  // Post commission double-entry journal
  if (d(commission).gt(0)) {
    await postClientCashMovement({
      tenantId: order.tenantId,
      accountId: order.accountId,
      currency: account.currency || 'USD',
      entryType: 'COMMISSION',
      amountSigned: d(commission).negated().toFixed(2),
      contraAccount: 'BROKER_COMMISSION_REVENUE_DEMO',
      description: `Commission on ${order.canonicalSymbol} (${fill.fillVolume} lots)`,
      sourceEvent: execution.executionId,
      actorId,
      correlationId,
      idempotencyKey: `comm_${execution.executionId}`,
    });
  }

  // Update or create Position (Netting mode vs Hedging mode)
  await updatePositionFromFill({
    order,
    fill,
    commission,
    instrument,
    brokerConfig,
    account,
    correlationId,
    actorId,
    executionId: execution.executionId,
  });

  await publishDomainEvent({
    eventType: nextState === 'FILLED' ? 'order.filled' : 'order.partially_filled',
    tenantId: order.tenantId,
    aggregateId: order.orderId,
    correlationId,
    payload: {
      orderId: order.orderId,
      accountId: order.accountId,
      executionId: execution.executionId,
      fillVolume: fill.fillVolume,
      fillPrice: fill.fillPrice,
      status: nextState,
    },
  });

  return execution;
}

async function updatePositionFromFill({
  order,
  fill,
  commission,
  instrument,
  brokerConfig,
  account,
  correlationId,
  actorId,
  executionId,
}) {
  const effectiveLeverage = Math.min(account.leverage || 100, brokerConfig?.maxLeverage || 100);
  const existingPos =
    account.marginMode === 'NETTING'
      ? await Position.findOne({
          tenantId: order.tenantId,
          accountId: order.accountId,
          instrumentId: order.instrumentId,
          status: 'OPEN',
        })
      : null;

  const fillVol = d(fill.fillVolume);
  const fillPx = d(fill.fillPrice);

  if (!existingPos) {
    const { requiredMargin } = calculateMarginAndNotional({
      volume: fillVol.toString(),
      price: fillPx.toString(),
      contractSize: instrument.contractSize,
      leverage: effectiveLeverage,
      instrumentMarginRate: instrument.marginRate,
      quoteCurrency: instrument.quoteCurrency,
      baseCurrency: instrument.baseCurrency,
    });

    if (d(requiredMargin).gt(0)) {
      await postClientCashMovement({
        tenantId: order.tenantId,
        accountId: order.accountId,
        currency: account.currency || 'USD',
        entryType: 'MARGIN_RESERVE',
        amountSigned: d(requiredMargin).negated().toFixed(2),
        contraAccount: 'CLIENT_MARGIN_ESCROW_DEMO',
        description: `Margin reserved for ${order.side} ${fillVol.toString()} ${order.canonicalSymbol}`,
        sourceEvent: executionId,
        actorId,
        correlationId,
        idempotencyKey: `mres_${executionId}`,
      });
    }

    const pos = await Position.create({
      positionId: `pos_${uuidv4()}`,
      tenantId: order.tenantId,
      accountId: order.accountId,
      userId: order.userId,
      instrumentId: order.instrumentId,
      canonicalSymbol: order.canonicalSymbol,
      side: order.side,
      volume: fillVol.toFixed(instrument.volumePrecision),
      entryPrice: fillPx.toFixed(instrument.pricePrecision),
      stopLoss: order.stopLoss,
      takeProfit: order.takeProfit,
      marginUsed: requiredMargin,
      commissionTotal: commission,
      status: 'OPEN',
      executionMode: 'DEMO',
    });

    await publishDomainEvent({
      eventType: 'position.opened',
      tenantId: order.tenantId,
      aggregateId: pos.positionId,
      correlationId,
      payload: { positionId: pos.positionId, symbol: pos.canonicalSymbol, side: pos.side, volume: pos.volume },
    });
    return;
  }

  // Same side in netting -> average entry price & add volume
  if (existingPos.side === order.side) {
    const oldVol = d(existingPos.volume);
    const oldPx = d(existingPos.entryPrice);
    const oldMargin = d(existingPos.marginUsed || '0');
    const newVol = oldVol.plus(fillVol);
    const avgPx = oldVol.times(oldPx).plus(fillVol.times(fillPx)).div(newVol);
    const { requiredMargin } = calculateMarginAndNotional({
      volume: newVol.toString(),
      price: avgPx.toString(),
      contractSize: instrument.contractSize,
      leverage: effectiveLeverage,
      instrumentMarginRate: instrument.marginRate,
      quoteCurrency: instrument.quoteCurrency,
      baseCurrency: instrument.baseCurrency,
    });

    const marginDelta = d(requiredMargin).minus(oldMargin);
    if (marginDelta.gt(0)) {
      await postClientCashMovement({
        tenantId: order.tenantId,
        accountId: order.accountId,
        currency: account.currency || 'USD',
        entryType: 'MARGIN_RESERVE',
        amountSigned: marginDelta.negated().toFixed(2),
        contraAccount: 'CLIENT_MARGIN_ESCROW_DEMO',
        description: `Additional margin reserved for ${order.side} ${fillVol.toString()} ${order.canonicalSymbol}`,
        sourceEvent: executionId,
        actorId,
        correlationId,
        idempotencyKey: `mres_${executionId}`,
      });
    } else if (marginDelta.lt(0)) {
      await postClientCashMovement({
        tenantId: order.tenantId,
        accountId: order.accountId,
        currency: account.currency || 'USD',
        entryType: 'MARGIN_RELEASE',
        amountSigned: marginDelta.abs().toFixed(2),
        contraAccount: 'CLIENT_MARGIN_ESCROW_DEMO',
        description: `Excess margin released on ${order.canonicalSymbol}`,
        sourceEvent: executionId,
        actorId,
        correlationId,
        idempotencyKey: `mrel_${executionId}`,
      });
    }

    existingPos.volume = newVol.toFixed(instrument.volumePrecision);
    existingPos.entryPrice = avgPx.toFixed(instrument.pricePrecision);
    existingPos.marginUsed = requiredMargin;
    existingPos.commissionTotal = d(existingPos.commissionTotal).plus(d(commission)).toFixed(2);
    if (order.stopLoss) existingPos.stopLoss = order.stopLoss;
    if (order.takeProfit) existingPos.takeProfit = order.takeProfit;
    await existingPos.save();

    await publishDomainEvent({
      eventType: 'position.updated',
      tenantId: order.tenantId,
      aggregateId: existingPos.positionId,
      correlationId,
      payload: { positionId: existingPos.positionId, volume: existingPos.volume, entryPrice: existingPos.entryPrice },
    });
    return;
  }

  // Opposite side in netting -> reduce or close or flip
  const oldVol = d(existingPos.volume);
  const oldMargin = d(existingPos.marginUsed || '0');
  const closeVol = fillVol.gt(oldVol) ? oldVol : fillVol;
  const entryPx = d(existingPos.entryPrice);
  const diff = existingPos.side === 'BUY' ? fillPx.minus(entryPx) : entryPx.minus(fillPx);
  const cs = d(instrument.contractSize);
  const realized =
    instrument.quoteCurrency === 'USD'
      ? diff.times(closeVol).times(cs)
      : diff.times(closeVol).times(cs).div(fillPx);
  const realizedStr = realized.toFixed(2);

  await postClientCashMovement({
    tenantId: order.tenantId,
    accountId: order.accountId,
    currency: account.currency || 'USD',
    entryType: 'REALIZED_PNL',
    amountSigned: realizedStr,
    contraAccount: 'REALIZED_PNL_POOL_DEMO',
    description: `Realized P&L closing ${closeVol.toString()} ${existingPos.canonicalSymbol}`,
    sourceEvent: executionId,
    actorId,
    correlationId,
    idempotencyKey: `pnl_${executionId}`,
  });

  if (fillVol.gte(oldVol)) {
    if (oldMargin.gt(0)) {
      await postClientCashMovement({
        tenantId: order.tenantId,
        accountId: order.accountId,
        currency: account.currency || 'USD',
        entryType: 'MARGIN_RELEASE',
        amountSigned: oldMargin.toFixed(2),
        contraAccount: 'CLIENT_MARGIN_ESCROW_DEMO',
        description: `Margin released closing ${existingPos.canonicalSymbol}`,
        sourceEvent: executionId,
        actorId,
        correlationId,
        idempotencyKey: `mrel_${executionId}`,
      });
    }

    existingPos.realizedPnl = d(existingPos.realizedPnl).plus(realized).toFixed(2);
    existingPos.status = 'CLOSED';
    existingPos.closedAt = new Date();
    existingPos.closePrice = fillPx.toFixed(instrument.pricePrecision);
    existingPos.marginUsed = '0.00';
    await existingPos.save();

    await publishDomainEvent({
      eventType: 'position.closed',
      tenantId: order.tenantId,
      aggregateId: existingPos.positionId,
      correlationId,
      payload: { positionId: existingPos.positionId, realizedPnl: realizedStr },
    });

    // If flipped excess volume, open remaining on opposite side & reserve margin
    const excessVol = fillVol.minus(oldVol);
    if (excessVol.gt(0)) {
      const { requiredMargin } = calculateMarginAndNotional({
        volume: excessVol.toString(),
        price: fillPx.toString(),
        contractSize: instrument.contractSize,
        leverage: effectiveLeverage,
        instrumentMarginRate: instrument.marginRate,
        quoteCurrency: instrument.quoteCurrency,
        baseCurrency: instrument.baseCurrency,
      });
      if (d(requiredMargin).gt(0)) {
        await postClientCashMovement({
          tenantId: order.tenantId,
          accountId: order.accountId,
          currency: account.currency || 'USD',
          entryType: 'MARGIN_RESERVE',
          amountSigned: d(requiredMargin).negated().toFixed(2),
          contraAccount: 'CLIENT_MARGIN_ESCROW_DEMO',
          description: `Margin reserved on flipped ${order.side} ${excessVol.toString()} ${order.canonicalSymbol}`,
          sourceEvent: executionId,
          actorId,
          correlationId,
          idempotencyKey: `mres_flip_${executionId}`,
        });
      }
      await Position.create({
        positionId: `pos_${uuidv4()}`,
        tenantId: order.tenantId,
        accountId: order.accountId,
        userId: order.userId,
        instrumentId: order.instrumentId,
        canonicalSymbol: order.canonicalSymbol,
        side: order.side,
        volume: excessVol.toFixed(instrument.volumePrecision),
        entryPrice: fillPx.toFixed(instrument.pricePrecision),
        marginUsed: requiredMargin,
        status: 'OPEN',
        executionMode: 'DEMO',
      });
    }
  } else {
    const remVol = oldVol.minus(fillVol);
    const { requiredMargin } = calculateMarginAndNotional({
      volume: remVol.toString(),
      price: existingPos.entryPrice,
      contractSize: instrument.contractSize,
      leverage: effectiveLeverage,
      instrumentMarginRate: instrument.marginRate,
      quoteCurrency: instrument.quoteCurrency,
      baseCurrency: instrument.baseCurrency,
    });
    const releasedMargin = oldMargin.minus(d(requiredMargin));
    if (releasedMargin.gt(0)) {
      await postClientCashMovement({
        tenantId: order.tenantId,
        accountId: order.accountId,
        currency: account.currency || 'USD',
        entryType: 'MARGIN_RELEASE',
        amountSigned: releasedMargin.toFixed(2),
        contraAccount: 'CLIENT_MARGIN_ESCROW_DEMO',
        description: `Partial margin released reducing ${existingPos.canonicalSymbol}`,
        sourceEvent: executionId,
        actorId,
        correlationId,
        idempotencyKey: `mrel_${executionId}`,
      });
    }
    existingPos.volume = remVol.toFixed(instrument.volumePrecision);
    existingPos.marginUsed = requiredMargin;
    existingPos.realizedPnl = d(existingPos.realizedPnl).plus(realized).toFixed(2);
    await existingPos.save();
  }
}

export async function closePosition({ tenantId, userId, actorRole, positionId, volumeToClose, correlationId, requestId }) {
  const pos = await Position.findOne({ tenantId, positionId, status: 'OPEN' });
  if (!pos) {
    const err = new Error('Open position not found.');
    err.status = 404;
    err.code = 'POSITION_NOT_FOUND';
    throw err;
  }
  if (actorRole === 'TRADER' && pos.userId !== userId) {
    const err = new Error('Forbidden position access.');
    err.status = 403;
    err.code = 'FORBIDDEN';
    throw err;
  }

  const [instrument, brokerConfig, account] = await Promise.all([
    Instrument.findOne({ instrumentId: pos.instrumentId }).lean(),
    BrokerInstrumentConfig.findOne({ tenantId, instrumentId: pos.instrumentId }).lean(),
    TradingAccount.findOne({ tenantId, accountId: pos.accountId }),
  ]);

  const quote = marketDataEngine.getTenantQuote(pos.instrumentId, brokerConfig);
  if (!quote || quote.isStale) {
    const err = new Error('Cannot close position while market data is stale.');
    err.status = 422;
    err.code = 'MARKET_DATA_STALE';
    throw err;
  }

  const closeVol = volumeToClose ? d(volumeToClose) : d(pos.volume);
  if (closeVol.lte(0) || closeVol.gt(d(pos.volume))) {
    const err = new Error('Invalid close volume.');
    err.status = 400;
    err.code = 'INVALID_VOLUME';
    throw err;
  }

  const closeSide = pos.side === 'BUY' ? 'SELL' : 'BUY';
  const closePrice = closeSide === 'SELL' ? d(quote.bid) : d(quote.ask);
  const entryPx = d(pos.entryPrice);
  const diff = pos.side === 'BUY' ? closePrice.minus(entryPx) : entryPx.minus(closePrice);
  const cs = d(instrument.contractSize);
  const realized =
    instrument.quoteCurrency === 'USD'
      ? diff.times(closeVol).times(cs)
      : diff.times(closeVol).times(cs).div(closePrice);
  const realizedStr = realized.toFixed(2);
  const commission = closeVol.times(d(brokerConfig?.commissionPerLot || '3.50')).toFixed(2);

  const execId = `exe_${uuidv4()}`;
  const closeOrder = await Order.create({
    orderId: `ord_${uuidv4()}`,
    tenantId,
    accountId: pos.accountId,
    userId: pos.userId,
    instrumentId: pos.instrumentId,
    canonicalSymbol: pos.canonicalSymbol,
    brokerAlias: brokerConfig?.brokerAlias || pos.canonicalSymbol,
    side: closeSide,
    orderType: 'MARKET',
    volume: closeVol.toFixed(instrument.volumePrecision),
    filledVolume: closeVol.toFixed(instrument.volumePrecision),
    remainingVolume: '0.00',
    avgFillPrice: closePrice.toFixed(instrument.pricePrecision),
    status: 'FILLED',
    executionMode: 'DEMO',
    adapterUsed: 'SIMULATOR',
    idempotencyKey: `close_${positionId}_${Date.now()}`,
    correlationId,
    stateHistory: [{ from: 'NEW', to: 'FILLED', reason: `Close position ${positionId}`, actorId: userId, at: new Date() }],
  });

  await Execution.create({
    executionId: execId,
    tenantId,
    orderId: closeOrder.orderId,
    accountId: pos.accountId,
    instrumentId: pos.instrumentId,
    canonicalSymbol: pos.canonicalSymbol,
    side: closeSide,
    fillVolume: closeVol.toFixed(instrument.volumePrecision),
    fillPrice: closePrice.toFixed(instrument.pricePrecision),
    commission,
    realizedPnl: realizedStr,
    sourceAdapter: 'SIMULATOR',
    sourceType: 'EXECUTABLE_DEMO',
    externalExecId: `sim_close_${Date.now()}`,
    correlationId,
  });

  await postClientCashMovement({
    tenantId,
    accountId: pos.accountId,
    currency: account.currency || 'USD',
    entryType: 'REALIZED_PNL',
    amountSigned: realizedStr,
    contraAccount: 'REALIZED_PNL_POOL_DEMO',
    description: `Realized P&L closing ${closeVol.toString()} ${pos.canonicalSymbol}`,
    sourceEvent: execId,
    actorId: userId,
    correlationId,
    idempotencyKey: `pnl_${execId}`,
  });

  if (d(commission).gt(0)) {
    await postClientCashMovement({
      tenantId,
      accountId: pos.accountId,
      currency: account.currency || 'USD',
      entryType: 'COMMISSION',
      amountSigned: d(commission).negated().toFixed(2),
      contraAccount: 'BROKER_COMMISSION_REVENUE_DEMO',
      description: `Close commission on ${pos.canonicalSymbol}`,
      sourceEvent: execId,
      actorId: userId,
      correlationId,
      idempotencyKey: `comm_${execId}`,
    });
  }

  // Partner IB commission accrual attribution if trader has a partner
  const traderUser = await User.findOne({ tenantId, userId: pos.userId }).lean();
  if (traderUser?.attributedPartnerId && d(commission).gt(0)) {
    const partnerRebate = d(commission).times('0.25').toFixed(2);
    await publishDomainEvent({
      eventType: 'partner.commission_accrued',
      tenantId,
      aggregateId: traderUser.attributedPartnerId,
      correlationId,
      payload: {
        partnerId: traderUser.attributedPartnerId,
        traderUserId: pos.userId,
        executionId: execId,
        symbol: pos.canonicalSymbol,
        volume: closeVol.toFixed(instrument.volumePrecision),
        rebateUsd: partnerRebate,
      },
    });
  }

  const oldMargin = d(pos.marginUsed || '0');

  if (closeVol.gte(d(pos.volume))) {
    if (oldMargin.gt(0)) {
      await postClientCashMovement({
        tenantId,
        accountId: pos.accountId,
        currency: account.currency || 'USD',
        entryType: 'MARGIN_RELEASE',
        amountSigned: oldMargin.toFixed(2),
        contraAccount: 'CLIENT_MARGIN_ESCROW_DEMO',
        description: `Margin released closing ${pos.canonicalSymbol}`,
        sourceEvent: execId,
        actorId: userId,
        correlationId,
        idempotencyKey: `mrel_${execId}`,
      });
    }

    pos.status = 'CLOSED';
    pos.closedAt = new Date();
    pos.closePrice = closePrice.toFixed(instrument.pricePrecision);
    pos.realizedPnl = d(pos.realizedPnl).plus(realized).toFixed(2);
    pos.marginUsed = '0.00';
    await pos.save();

    await publishDomainEvent({
      eventType: 'position.closed',
      tenantId,
      aggregateId: pos.positionId,
      correlationId,
      payload: { positionId: pos.positionId, realizedPnl: realizedStr, closePrice: pos.closePrice },
    });
  } else {
    const remVol = d(pos.volume).minus(closeVol);
    const { requiredMargin } = calculateMarginAndNotional({
      volume: remVol.toString(),
      price: pos.entryPrice,
      contractSize: instrument.contractSize,
      leverage: Math.min(account.leverage || 100, brokerConfig?.maxLeverage || 100),
      instrumentMarginRate: instrument.marginRate,
      quoteCurrency: instrument.quoteCurrency,
      baseCurrency: instrument.baseCurrency,
    });
    const releasedMargin = oldMargin.minus(d(requiredMargin));
    if (releasedMargin.gt(0)) {
      await postClientCashMovement({
        tenantId,
        accountId: pos.accountId,
        currency: account.currency || 'USD',
        entryType: 'MARGIN_RELEASE',
        amountSigned: releasedMargin.toFixed(2),
        contraAccount: 'CLIENT_MARGIN_ESCROW_DEMO',
        description: `Partial margin released closing ${closeVol.toString()} ${pos.canonicalSymbol}`,
        sourceEvent: execId,
        actorId: userId,
        correlationId,
        idempotencyKey: `mrel_${execId}`,
      });
    }

    pos.volume = remVol.toFixed(instrument.volumePrecision);
    pos.marginUsed = requiredMargin;
    pos.realizedPnl = d(pos.realizedPnl).plus(realized).toFixed(2);
    await pos.save();
  }

  await recordAuditEvent({
    tenantId,
    actorId: userId,
    actorRole,
    action: 'POSITION_CLOSED',
    resourceType: 'POSITION',
    resourceId: pos.positionId,
    requestId,
    correlationId,
    metadata: { closeVol: closeVol.toString(), closePrice: closePrice.toString(), realizedPnl: realizedStr },
  });

  return { position: pos.toObject(), realizedPnl: realizedStr, closePrice: closePrice.toFixed(instrument.pricePrecision) };
}

export async function cancelPendingOrder({ tenantId, userId, actorRole, orderId, correlationId, requestId }) {
  const order = await Order.findOne({ tenantId, orderId });
  if (!order) {
    const err = new Error('Order not found.');
    err.status = 404;
    err.code = 'ORDER_NOT_FOUND';
    throw err;
  }
  if (actorRole === 'TRADER' && order.userId !== userId) {
    const err = new Error('Forbidden order access.');
    err.status = 403;
    err.code = 'FORBIDDEN';
    throw err;
  }

  transitionOrderState(order, 'CANCEL_PENDING', 'Cancel requested by user', userId);
  const adapter = adapters[order.adapterUsed] || adapters.SIMULATOR;
  await adapter.cancelOrder({ externalOrderId: order.externalOrderId });
  transitionOrderState(order, 'CANCELLED', 'Confirmed cancelled by adapter', order.adapterUsed);
  await order.save();

  await publishDomainEvent({
    eventType: 'order.cancelled',
    tenantId,
    aggregateId: order.orderId,
    correlationId,
    payload: { orderId: order.orderId, accountId: order.accountId },
  });

  await recordAuditEvent({
    tenantId,
    actorId: userId,
    actorRole,
    action: 'ORDER_CANCELLED',
    resourceType: 'ORDER',
    resourceId: order.orderId,
    requestId,
    correlationId,
  });

  return order.toObject();
}

/**
 * Evaluates pending LIMIT/STOP orders and open Position SL/TP triggers on each simulated tick.
 */
export async function processMarketTickTriggers(quotesMap) {
  const pendingOrders = await Order.find({
    status: 'ACKNOWLEDGED',
    orderType: { $in: ['LIMIT', 'STOP'] },
  });

  for (const order of pendingOrders) {
    const q = quotesMap.get(order.instrumentId);
    if (!q || q.isStale) continue;
    const price = order.side === 'BUY' ? d(q.ask) : d(q.bid);
    let shouldTrigger = false;

    if (order.orderType === 'LIMIT' && order.limitPrice) {
      const lp = d(order.limitPrice);
      shouldTrigger = order.side === 'BUY' ? price.lte(lp) : price.gte(lp);
    } else if (order.orderType === 'STOP' && order.stopPrice) {
      const sp = d(order.stopPrice);
      shouldTrigger = order.side === 'BUY' ? price.gte(sp) : price.lte(sp);
    }

    if (shouldTrigger) {
      const [instrument, brokerConfig, account] = await Promise.all([
        Instrument.findOne({ instrumentId: order.instrumentId }).lean(),
        BrokerInstrumentConfig.findOne({ tenantId: order.tenantId, instrumentId: order.instrumentId }).lean(),
        TradingAccount.findOne({ tenantId: order.tenantId, accountId: order.accountId }),
      ]);
      if (instrument && account) {
        await applyExecutionFill({
          order,
          fill: {
            externalExecId: `sim_trig_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
            fillVolume: order.remainingVolume,
            fillPrice: price.toFixed(instrument.pricePrecision),
            slippage: '0.00',
          },
          instrument,
          brokerConfig,
          account,
          adapterName: order.adapterUsed || 'SIMULATOR',
          correlationId: order.correlationId,
          actorId: 'MarketTriggerEngine',
        });
      }
    }
  }

  // Evaluate Stop Loss / Take Profit on open positions
  const openPositions = await Position.find({
    status: 'OPEN',
    $or: [{ stopLoss: { $ne: null } }, { takeProfit: { $ne: null } }],
  }).lean();

  for (const pos of openPositions) {
    const q = quotesMap.get(pos.instrumentId);
    if (!q || q.isStale) continue;
    const closePx = pos.side === 'BUY' ? d(q.bid) : d(q.ask);

    let hitReason = null;
    if (pos.stopLoss) {
      const sl = d(pos.stopLoss);
      if ((pos.side === 'BUY' && closePx.lte(sl)) || (pos.side === 'SELL' && closePx.gte(sl))) {
        hitReason = 'STOP_LOSS_TRIGGERED';
      }
    }
    if (!hitReason && pos.takeProfit) {
      const tp = d(pos.takeProfit);
      if ((pos.side === 'BUY' && closePx.gte(tp)) || (pos.side === 'SELL' && closePx.lte(tp))) {
        hitReason = 'TAKE_PROFIT_TRIGGERED';
      }
    }

    if (hitReason) {
      await closePosition({
        tenantId: pos.tenantId,
        userId: 'RiskTriggerEngine',
        actorRole: 'SYSTEM',
        positionId: pos.positionId,
        correlationId: `corr_sltp_${Date.now()}`,
        requestId: `req_sltp_${Date.now()}`,
      });
    }
  }
}

export async function runReconciliation(tenantId, actorId, actorRole) {
  const orders = await Order.find({ tenantId }).sort({ createdAt: -1 }).limit(50).lean();
  const cases = [];

  for (const ord of orders) {
    if (ord.externalOrderId && ['FILLED', 'ACKNOWLEDGED', 'PARTIALLY_FILLED'].includes(ord.status)) {
      const adapter = adapters[ord.adapterUsed] || adapters.SIMULATOR;
      const remote = await adapter.queryOrder({ externalOrderId: ord.externalOrderId });
      // After server restart, in-memory adapter map may be empty; check Execution records as drop-copy proof
      const execCount = await Execution.countDocuments({ tenantId, orderId: ord.orderId });
      if (ord.status === 'FILLED' && execCount === 0) {
        const c = await ReconciliationCase.create({
          caseId: `rec_${uuidv4()}`,
          tenantId,
          accountId: ord.accountId,
          orderId: ord.orderId,
          issueType: 'FILL_QTY_MISMATCH',
          severity: 'HIGH',
          status: 'OPEN',
          details: `Order ${ord.orderId} is FILLED in OMS but has 0 Execution records (remote status=${remote.status}).`,
        });
        cases.push(c);
      }
    }
  }

  await recordAuditEvent({
    tenantId,
    actorId,
    actorRole,
    action: 'RECONCILIATION_RUN',
    resourceType: 'TENANT',
    resourceId: tenantId,
    requestId: `req_${uuidv4()}`,
    correlationId: `corr_${uuidv4()}`,
    metadata: { ordersChecked: orders.length, exceptionsFound: cases.length },
  });

  return { ordersChecked: orders.length, exceptionsFound: cases.length, cases };
}
