import { d, isMultipleOfStep } from '../utils/decimal.js';

/**
 * Computes notional value in quote/USD and required initial margin using Decimal arithmetic.
 */
export function calculateMarginAndNotional({
  volume,
  price,
  contractSize,
  leverage,
  instrumentMarginRate,
  quoteCurrency = 'USD',
  baseCurrency = 'EUR',
}) {
  const vol = d(volume);
  const px = d(price);
  const cs = d(contractSize);
  const units = vol.times(cs);

  // Convert notional to settlement USD cleanly for demo asset classes
  let notionalUsd;
  if (quoteCurrency === 'USD') {
    notionalUsd = units.times(px);
  } else if (baseCurrency === 'USD') {
    notionalUsd = units;
  } else {
    notionalUsd = units.times(px);
  }

  const levRate = d(1).div(d(leverage || 100));
  const instRate = d(instrumentMarginRate || '0.01');
  // Use the stricter (higher) margin requirement between account leverage and instrument margin rate
  const effectiveRate = levRate.gt(instRate) ? levRate : instRate;
  const requiredMargin = notionalUsd.times(effectiveRate);

  return {
    notionalUsd: notionalUsd.toFixed(2),
    requiredMargin: requiredMargin.toFixed(2),
    effectiveRate: effectiveRate.toFixed(4),
  };
}

/**
 * Computes unrealized P&L in USD for an open position.
 */
export function calculateUnrealizedPnl({
  side,
  volume,
  entryPrice,
  currentBid,
  currentAsk,
  contractSize,
  quoteCurrency = 'USD',
  baseCurrency = 'USD',
}) {
  const vol = d(volume);
  const entry = d(entryPrice);
  const closePx = side === 'BUY' ? d(currentBid) : d(currentAsk);
  const cs = d(contractSize);
  const diff = side === 'BUY' ? closePx.minus(entry) : entry.minus(closePx);

  let pnlUsd;
  if (quoteCurrency === 'USD') {
    pnlUsd = diff.times(vol).times(cs);
  } else if (baseCurrency === 'USD' && closePx.gt(0)) {
    pnlUsd = diff.times(vol).times(cs).div(closePx);
  } else {
    pnlUsd = diff.times(vol).times(cs);
  }

  return {
    unrealizedPnl: pnlUsd.toFixed(2),
    markPrice: closePx.toString(),
  };
}

/**
 * 8-step Pre-Trade Validation (Spec Section 6, Page 8)
 */
export function validatePreTradeOrder({
  tenant,
  account,
  instrument,
  brokerConfig,
  quote,
  orderInput,
  accountSummary,
  openPositionsExposureUsd,
}) {
  // 1. Kill switch & tenant/account status
  if (tenant.status !== 'ACTIVE') {
    return {
      ok: false,
      code: 'TENANT_INACTIVE',
      message: `Tenant ${tenant.name} is currently ${tenant.status}.`,
    };
  }
  if (tenant.riskSettings?.killSwitchActive) {
    return {
      ok: false,
      code: 'KILL_SWITCH_ACTIVE',
      message: `Trading halted by broker kill switch: ${tenant.riskSettings.killSwitchReason || 'Operational halt'}`,
    };
  }
  if (account.status !== 'ACTIVE') {
    return {
      ok: false,
      code: 'ACCOUNT_RESTRICTED',
      message: `Trading account status is ${account.status} and cannot open new orders.`,
    };
  }

  // 2. Instrument & session checks
  if (!instrument || !instrument.isActive) {
    return {
      ok: false,
      code: 'INSTRUMENT_UNAVAILABLE',
      message: 'Canonical instrument is inactive or unmapped.',
    };
  }
  if (!brokerConfig || !brokerConfig.enabled) {
    return {
      ok: false,
      code: 'INSTRUMENT_DISABLED',
      message: `${instrument.canonicalSymbol} is disabled for your broker configuration.`,
    };
  }
  if (instrument.sessionStatus !== 'OPEN') {
    return {
      ok: false,
      code: 'SESSION_CLOSED',
      message: `Market session for ${instrument.canonicalSymbol} is currently ${instrument.sessionStatus}.`,
    };
  }

  // 3. Volume validation (step, min, max)
  const vol = d(orderInput.volume);
  const minVol = d(instrument.minVolume);
  const maxVol = d(brokerConfig.maxOrderVolume || instrument.maxVolume);
  if (vol.lt(minVol) || vol.gt(maxVol)) {
    return {
      ok: false,
      code: 'VOLUME_OUT_OF_RANGE',
      message: `Order volume ${vol.toString()} must be between ${minVol.toString()} and ${maxVol.toString()}.`,
      details: { minVolume: minVol.toString(), maxVolume: maxVol.toString() },
    };
  }
  if (!isMultipleOfStep(vol, instrument.volumeStep)) {
    return {
      ok: false,
      code: 'INVALID_VOLUME_STEP',
      message: `Order volume ${vol.toString()} must be a multiple of step ${instrument.volumeStep}.`,
    };
  }

  // 4. Market-data freshness & source check
  if (!quote || quote.isStale) {
    return {
      ok: false,
      code: 'MARKET_DATA_STALE',
      message: `Market data for ${instrument.canonicalSymbol} is stale or unavailable. New orders blocked by policy.`,
    };
  }
  if (quote.sourceType !== 'EXECUTABLE_DEMO') {
    return {
      ok: false,
      code: 'NON_EXECUTABLE_PRICE',
      message: `Quote source ${quote.sourceType} is not executable.`,
    };
  }

  // 5. Price precision, limit/stop price & stop distance validation
  const refPrice = orderInput.side === 'BUY' ? d(quote.ask) : d(quote.bid);
  let targetEntryPrice = refPrice;

  if (orderInput.orderType === 'LIMIT') {
    if (!orderInput.limitPrice || d(orderInput.limitPrice).lte(0)) {
      return { ok: false, code: 'MISSING_LIMIT_PRICE', message: 'Limit price is required for LIMIT orders.' };
    }
    targetEntryPrice = d(orderInput.limitPrice);
  }
  if (orderInput.orderType === 'STOP') {
    if (!orderInput.stopPrice || d(orderInput.stopPrice).lte(0)) {
      return { ok: false, code: 'MISSING_STOP_PRICE', message: 'Stop price is required for STOP orders.' };
    }
    targetEntryPrice = d(orderInput.stopPrice);
  }

  const minStopDist = d(instrument.tickSize).times(instrument.minStopDistanceTicks || 5);
  if (orderInput.stopLoss) {
    const sl = d(orderInput.stopLoss);
    if (orderInput.side === 'BUY' && sl.gte(targetEntryPrice.minus(minStopDist))) {
      return {
        ok: false,
        code: 'INVALID_STOP_LOSS',
        message: `BUY Stop Loss must be at least ${minStopDist.toString()} below entry price.`,
      };
    }
    if (orderInput.side === 'SELL' && sl.lte(targetEntryPrice.plus(minStopDist))) {
      return {
        ok: false,
        code: 'INVALID_STOP_LOSS',
        message: `SELL Stop Loss must be at least ${minStopDist.toString()} above entry price.`,
      };
    }
  }
  if (orderInput.takeProfit) {
    const tp = d(orderInput.takeProfit);
    if (orderInput.side === 'BUY' && tp.lte(targetEntryPrice.plus(minStopDist))) {
      return {
        ok: false,
        code: 'INVALID_TAKE_PROFIT',
        message: `BUY Take Profit must be at least ${minStopDist.toString()} above entry price.`,
      };
    }
    if (orderInput.side === 'SELL' && tp.gte(targetEntryPrice.minus(minStopDist))) {
      return {
        ok: false,
        code: 'INVALID_TAKE_PROFIT',
        message: `SELL Take Profit must be at least ${minStopDist.toString()} below entry price.`,
      };
    }
  }

  // 6. Margin sufficiency
  const effectiveLeverage = Math.min(account.leverage || 100, brokerConfig.maxLeverage || 100);
  const { notionalUsd, requiredMargin } = calculateMarginAndNotional({
    volume: vol.toString(),
    price: targetEntryPrice.toString(),
    contractSize: instrument.contractSize,
    leverage: effectiveLeverage,
    instrumentMarginRate: instrument.marginRate,
    quoteCurrency: instrument.quoteCurrency,
    baseCurrency: instrument.baseCurrency,
  });

  if (d(accountSummary.freeMargin).lt(d(requiredMargin))) {
    return {
      ok: false,
      code: 'INSUFFICIENT_MARGIN',
      message: 'The account does not have sufficient free margin.',
      details: {
        required_margin: requiredMargin,
        free_margin: accountSummary.freeMargin,
      },
    };
  }

  // 7. Broker max order notional & exposure limits
  const maxOrderNotional = d(tenant.riskSettings?.maxOrderNotionalUsd || '2500000');
  if (d(notionalUsd).gt(maxOrderNotional)) {
    return {
      ok: false,
      code: 'MAX_ORDER_NOTIONAL_EXCEEDED',
      message: `Order notional \$${notionalUsd} exceeds broker limit \$${maxOrderNotional.toFixed(2)}.`,
    };
  }

  const maxExposure = d(tenant.riskSettings?.maxAccountExposureUsd || '5000000');
  const nextExposure = d(openPositionsExposureUsd || '0').plus(d(notionalUsd));
  if (nextExposure.gt(maxExposure)) {
    return {
      ok: false,
      code: 'EXPOSURE_LIMIT_EXCEEDED',
      message: `Projected account exposure \$${nextExposure.toFixed(2)} exceeds limit \$${maxExposure.toFixed(2)}.`,
    };
  }

  return {
    ok: true,
    executablePrice: targetEntryPrice.toFixed(instrument.pricePrecision),
    requiredMargin,
    notionalUsd,
    effectiveLeverage,
  };
}
