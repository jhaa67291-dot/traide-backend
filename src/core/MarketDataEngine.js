import { Instrument, BrokerInstrumentConfig } from '../models/Instrument.js';
import { Connector } from '../models/Governance.js';
import { d } from '../utils/decimal.js';

const TIMEFRAME_SECONDS = {
  '1m': 60,
  '5m': 300,
  '15m': 900,
  '1h': 3600,
  '4h': 14400,
  '1D': 86400,
};

class MarketDataEngine {
  constructor() {
    this.quotes = new Map(); // instrumentId -> raw normalized quote
    this.candles = new Map(); // `${instrumentId}:${tf}` -> array of OHLCV bars
    this.sequence = 1000;
    this.tickTimer = null;
    this.onTickCallbacks = [];
    this.volatilitySeed = 1337;
  }

  onTick(cb) {
    this.onTickCallbacks.push(cb);
  }

  _nextPseudoRandom() {
    this.volatilitySeed = (this.volatilitySeed * 1664525 + 1013904223) % 4294967296;
    return this.volatilitySeed / 4294967296;
  }

  async initializeFromDb() {
    const instruments = await Instrument.find({ isActive: true }).lean();
    for (const inst of instruments) {
      this._initInstrument(inst);
    }
  }

  _initInstrument(inst) {
    const mid = d(inst.referencePrice);
    const halfSpread = mid.times(d(inst.defaultSpreadBps || '1.5')).div(20000);
    const bid = mid.minus(halfSpread).toFixed(inst.pricePrecision);
    const ask = mid.plus(halfSpread).toFixed(inst.pricePrecision);

    this.quotes.set(inst.instrumentId, {
      instrumentId: inst.instrumentId,
      canonicalSymbol: inst.canonicalSymbol,
      pricePrecision: inst.pricePrecision,
      tickSize: inst.tickSize,
      openPrice: mid.toFixed(inst.pricePrecision),
      bid,
      ask,
      mid: mid.toFixed(inst.pricePrecision),
      spread: d(ask).minus(d(bid)).toFixed(inst.pricePrecision),
      changePct: '0.00',
      sourceProvider: 'DemoMarketSimulator',
      sourceType: 'EXECUTABLE_DEMO',
      sequenceNumber: ++this.sequence,
      sourceTimestamp: new Date().toISOString(),
      receiveTimestamp: new Date().toISOString(),
      isStale: false,
      isCrossed: false,
    });

    // Generate deterministic historical OHLCV bars per timeframe
    for (const [tf, sec] of Object.entries(TIMEFRAME_SECONDS)) {
      const bars = [];
      let cursorPrice = mid.times('0.996');
      const nowSec = Math.floor(Date.now() / 1000);
      const startSec = nowSec - (nowSec % sec) - 90 * sec;
      for (let i = 0; i < 90; i++) {
        const time = startSec + i * sec;
        const rnd1 = this._nextPseudoRandom() - 0.495;
        const rnd2 = this._nextPseudoRandom();
        const step = cursorPrice.times(rnd1 * 0.0022);
        const open = cursorPrice;
        const close = i === 89 ? mid : open.plus(step);
        const wickUp = open.times(rnd2 * 0.0012);
        const wickDn = open.times(this._nextPseudoRandom() * 0.0012);
        const high = (open.gt(close) ? open : close).plus(wickUp);
        const low = (open.lt(close) ? open : close).minus(wickDn);
        bars.push({
          time,
          open: Number(open.toFixed(inst.pricePrecision)),
          high: Number(high.toFixed(inst.pricePrecision)),
          low: Number(low.toFixed(inst.pricePrecision)),
          close: Number(close.toFixed(inst.pricePrecision)),
          volume: Math.floor(80 + rnd2 * 420),
        });
        cursorPrice = close;
      }
      this.candles.set(`${inst.instrumentId}:${tf}`, bars);
    }
  }

  async stepTick(broadcastTickFn) {
    const mdConnector = await Connector.findOne({ connectorId: 'conn_demo_md' }).lean();
    const forceStale = Boolean(
      mdConnector?.faultInjection?.forceStaleQuotes ||
        mdConnector?.faultInjection?.forceDisconnect ||
        mdConnector?.status === 'DISABLED' ||
        mdConnector?.circuitBreakerOpen
    );

    const instruments = await Instrument.find({ isActive: true }).lean();
    for (const inst of instruments) {
      if (!this.quotes.has(inst.instrumentId)) {
        this._initInstrument(inst);
      }
      const prev = this.quotes.get(inst.instrumentId);

      if (forceStale) {
        const staleQuote = {
          ...prev,
          isStale: true,
          sourceType: 'INDICATIVE',
          receiveTimestamp: new Date().toISOString(),
        };
        this.quotes.set(inst.instrumentId, staleQuote);
        if (broadcastTickFn) broadcastTickFn(staleQuote);
        continue;
      }

      const prevMid = d(prev.mid);
      const rnd = this._nextPseudoRandom() - 0.5;
      const move = prevMid.times(rnd * 0.00075);
      const nextMid = prevMid.plus(move);
      const halfSpread = nextMid.times(d(inst.defaultSpreadBps || '1.5')).div(20000);
      let bid = nextMid.minus(halfSpread);
      let ask = nextMid.plus(halfSpread);
      if (ask.lte(bid)) {
        ask = bid.plus(d(inst.tickSize));
      }

      const openPx = d(prev.openPrice);
      const changePct = openPx.gt(0) ? nextMid.minus(openPx).div(openPx).times(100).toFixed(2) : '0.00';

      const quote = {
        ...prev,
        bid: bid.toFixed(inst.pricePrecision),
        ask: ask.toFixed(inst.pricePrecision),
        mid: nextMid.toFixed(inst.pricePrecision),
        spread: ask.minus(bid).toFixed(inst.pricePrecision),
        changePct,
        sourceType: 'EXECUTABLE_DEMO',
        sequenceNumber: ++this.sequence,
        sourceTimestamp: new Date().toISOString(),
        receiveTimestamp: new Date().toISOString(),
        isStale: false,
        isCrossed: false,
      };
      this.quotes.set(inst.instrumentId, quote);

      // Update latest candle across timeframes
      const numMid = Number(quote.mid);
      const nowSec = Math.floor(Date.now() / 1000);
      for (const [tf, sec] of Object.entries(TIMEFRAME_SECONDS)) {
        const key = `${inst.instrumentId}:${tf}`;
        const bars = this.candles.get(key);
        if (!bars || bars.length === 0) continue;
        const barTime = nowSec - (nowSec % sec);
        const last = bars[bars.length - 1];
        if (last.time === barTime) {
          last.close = numMid;
          if (numMid > last.high) last.high = numMid;
          if (numMid < last.low) last.low = numMid;
          last.volume += Math.floor(1 + this._nextPseudoRandom() * 8);
        } else {
          bars.push({
            time: barTime,
            open: last.close,
            high: Math.max(last.close, numMid),
            low: Math.min(last.close, numMid),
            close: numMid,
            volume: 10,
          });
          if (bars.length > 150) bars.shift();
        }
      }

      if (broadcastTickFn) broadcastTickFn(quote);
    }

    // Trigger pending orders & SL/TP listeners
    for (const cb of this.onTickCallbacks) {
      try {
        await cb(this.quotes);
      } catch (err) {
        console.error('[MarketDataEngine] Tick listener error:', err.message);
      }
    }
  }

  /**
   * Apply broker spread markup to normalized quote for a specific tenant.
   */
  getTenantQuote(instrumentId, brokerConfig) {
    const raw = this.quotes.get(instrumentId);
    if (!raw) return null;

    const markupBps = d(brokerConfig?.spreadMarkupBps || '0');
    const mid = d(raw.mid);
    const halfMarkup = mid.times(markupBps).div(20000);
    const bid = d(raw.bid).minus(halfMarkup);
    const ask = d(raw.ask).plus(halfMarkup);
    const prec = raw.pricePrecision || 5;

    return {
      ...raw,
      bid: bid.toFixed(prec),
      ask: ask.toFixed(prec),
      spread: ask.minus(bid).toFixed(prec),
      brokerAlias: brokerConfig?.brokerAlias || raw.canonicalSymbol,
      markupBps: markupBps.toString(),
    };
  }

  getCandles(instrumentId, timeframe = '5m') {
    return this.candles.get(`${instrumentId}:${timeframe}`) || [];
  }

  start(broadcastTickFn, intervalMs = 1500) {
    if (this.tickTimer) return;
    this.tickTimer = setInterval(() => {
      this.stepTick(broadcastTickFn);
    }, intervalMs);
  }

  stop() {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }
}

export const marketDataEngine = new MarketDataEngine();
