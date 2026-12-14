import { d } from '../utils/decimal.js';

/**
 * Normalized ExecutionAdapter interface (Spec Section 8, Page 10):
 * - capabilities()
 * - submitOrder(request)
 * - cancelOrder(request)
 * - queryOrder(request)
 * - health()
 */
class BaseExecutionAdapter {
  async capabilities() {
    throw new Error('Not implemented');
  }
  async submitOrder() {
    throw new Error('Not implemented');
  }
  async cancelOrder() {
    throw new Error('Not implemented');
  }
  async queryOrder() {
    throw new Error('Not implemented');
  }
  async health() {
    throw new Error('Not implemented');
  }
}

export class SimulatorAdapter extends BaseExecutionAdapter {
  constructor() {
    super();
    this.adapterId = 'SIMULATOR';
    this.orders = new Map();
  }

  async capabilities() {
    return {
      adapterId: this.adapterId,
      environment: 'SANDBOX',
      executionMode: 'DEMO',
      supportsMarket: true,
      supportsLimit: true,
      supportsStop: true,
      supportsPartialFills: true,
      supportsCancel: true,
      supportsReconcileQuery: true,
    };
  }

  async submitOrder(request, connectorConfig = null) {
    const faults = connectorConfig?.faultInjection || {};
    if (connectorConfig?.circuitBreakerOpen || connectorConfig?.status === 'DISABLED' || faults.forceDisconnect) {
      return {
        outcome: 'REJECTED',
        reasonCode: 'ADAPTER_DISCONNECTED',
        reasonMessage: 'Simulator adapter is disconnected or circuit breaker open.',
        externalOrderId: null,
      };
    }

    if (faults.forceReject) {
      return {
        outcome: 'REJECTED',
        reasonCode: 'SIMULATED_LP_REJECT',
        reasonMessage: 'Order rejected by simulated liquidity fault injection.',
        externalOrderId: null,
      };
    }

    if (faults.simulatedDelayMs > 0) {
      await new Promise((r) => setTimeout(r, Math.min(faults.simulatedDelayMs, 2000)));
    }

    const externalOrderId = `sim_ord_${Date.now()}_${Math.floor(Math.random() * 10000)}`;

    // Pending orders rest as ACKNOWLEDGED until MarketDataEngine triggers them
    if (request.orderType === 'LIMIT' || request.orderType === 'STOP') {
      const record = { externalOrderId, status: 'ACKNOWLEDGED', fills: [] };
      this.orders.set(externalOrderId, record);
      return {
        outcome: 'ACKNOWLEDGED',
        externalOrderId,
        fills: [],
      };
    }

    // Market order deterministic execution with small realistic slippage simulation
    const quotePrice = d(request.executablePrice);
    const tick = d(request.tickSize);
    const slippageTicks = request.side === 'BUY' ? 1 : -1;
    const fillPrice = quotePrice.plus(tick.times(slippageTicks * 0.25)).toFixed(request.pricePrecision);

    // Optional partial fill simulation if faultInjection.forcePartialFill is enabled
    const requestedVol = d(request.volume);
    const fillVol = faults.forcePartialFill && requestedVol.gt('0.02')
      ? requestedVol.times('0.60').toFixed(request.volumePrecision)
      : requestedVol.toFixed(request.volumePrecision);

    const isPartial = d(fillVol).lt(requestedVol);
    const fill = {
      externalExecId: `sim_exec_${Date.now()}_${Math.floor(Math.random() * 10000)}`,
      fillVolume: fillVol,
      fillPrice,
      slippage: tick.times('0.25').toFixed(request.pricePrecision),
      executedAt: new Date().toISOString(),
    };

    const status = isPartial ? 'PARTIALLY_FILLED' : 'FILLED';
    this.orders.set(externalOrderId, { externalOrderId, status, fills: [fill] });

    return {
      outcome: status,
      externalOrderId,
      fills: [fill],
    };
  }

  async cancelOrder(request) {
    const existing = this.orders.get(request.externalOrderId);
    if (existing) {
      existing.status = 'CANCELLED';
    }
    return {
      outcome: 'CANCELLED',
      externalOrderId: request.externalOrderId,
      cancelledAt: new Date().toISOString(),
    };
  }

  async queryOrder(request) {
    return (
      this.orders.get(request.externalOrderId) || {
        externalOrderId: request.externalOrderId,
        status: 'UNKNOWN',
        fills: [],
      }
    );
  }

  async health() {
    return {
      adapterId: this.adapterId,
      status: 'CONNECTED',
      latencyMs: 6,
      environment: 'SANDBOX',
      checkedAt: new Date().toISOString(),
    };
  }
}

export class MockLpAdapter extends SimulatorAdapter {
  constructor() {
    super();
    this.adapterId = 'MOCK_LP';
  }

  async submitOrder(request, connectorConfig = null) {
    const res = await super.submitOrder(request, connectorConfig);
    if (res.externalOrderId) {
      res.externalOrderId = res.externalOrderId.replace('sim_ord_', 'mlp_ord_');
    }
    if (res.fills) {
      res.fills = res.fills.map((f) => ({
        ...f,
        externalExecId: f.externalExecId.replace('sim_exec_', 'mlp_exec_'),
      }));
    }
    return res;
  }

  async health() {
    return {
      adapterId: this.adapterId,
      status: 'CONNECTED',
      latencyMs: 18,
      environment: 'SANDBOX',
      checkedAt: new Date().toISOString(),
    };
  }
}

export const adapters = {
  SIMULATOR: new SimulatorAdapter(),
  MOCK_LP: new MockLpAdapter(),
};
