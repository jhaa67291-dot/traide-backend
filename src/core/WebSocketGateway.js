import { WebSocketServer } from 'ws';
import jwt from 'jsonwebtoken';
import { config } from '../config/env.js';
import { BrokerInstrumentConfig } from '../models/Instrument.js';
import { marketDataEngine } from './MarketDataEngine.js';

export function setupWebSocketGateway(httpServer) {
  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });
  const clients = new Set();

  wss.on('connection', (ws, req) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const token = url.searchParams.get('token');
      if (!token) {
        ws.close(4001, 'Missing token');
        return;
      }
      const payload = jwt.verify(token, config.jwtAccessSecret, {
        issuer: config.jwtIssuer,
        audience: config.jwtAudience,
      });

      const clientMeta = {
        ws,
        userId: payload.sub,
        tenantId: payload.tenantId,
        role: payload.role,
      };
      clients.add(clientMeta);

      ws.send(
        JSON.stringify({
          type: 'CONNECTED',
          mode: 'DEMO_SIMULATED',
          tenantId: payload.tenantId,
          timestamp: new Date().toISOString(),
        })
      );

      ws.on('close', () => {
        clients.delete(clientMeta);
      });
    } catch {
      ws.close(4002, 'Invalid token');
    }
  });

  async function broadcastQuote(rawQuote) {
    if (clients.size === 0) return;
    const tenantIds = [...new Set([...clients].map((c) => c.tenantId))];
    const configs = await BrokerInstrumentConfig.find({
      tenantId: { $in: tenantIds },
      instrumentId: rawQuote.instrumentId,
    }).lean();
    const cfgByTenant = new Map(configs.map((c) => [c.tenantId, c]));

    for (const client of clients) {
      if (client.ws.readyState !== 1) continue;
      const cfg = cfgByTenant.get(client.tenantId);
      if (cfg && !cfg.enabled) continue;
      const tenantQuote = marketDataEngine.getTenantQuote(rawQuote.instrumentId, cfg);
      client.ws.send(JSON.stringify({ type: 'QUOTE_TICK', quote: tenantQuote }));
    }
  }

  function broadcastTenantEvent(tenantId, eventObj) {
    for (const client of clients) {
      if (client.ws.readyState === 1 && client.tenantId === tenantId) {
        client.ws.send(JSON.stringify(eventObj));
      }
    }
  }

  return { wss, broadcastQuote, broadcastTenantEvent };
}
