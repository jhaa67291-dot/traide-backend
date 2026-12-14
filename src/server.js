import http from 'http';
import mongoose from 'mongoose';
import { config } from './config/env.js';
import { createApp } from './app.js';
import { ensureSeedData } from './scripts/seed.js';
import { marketDataEngine } from './core/MarketDataEngine.js';
import { setupWebSocketGateway } from './core/WebSocketGateway.js';
import { registerWsBroadcaster } from './core/AuditAndEventService.js';
import { processMarketTickTriggers } from './core/TradeCoreService.js';

async function startServer() {
  let mongoUri = config.mongodbUri;
  let memoryServer = null;

  try {
    await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 3500 });
    console.log(`[MongoDB] Connected to ${mongoUri}`);
  } catch (err) {
    console.warn(`[MongoDB] Local mongod not reachable at ${mongoUri} (${err.message}).`);
    console.warn('[MongoDB] Starting embedded mongodb-memory-server for seamless local demo...');
    const { MongoMemoryServer } = await import('mongodb-memory-server');
    memoryServer = await MongoMemoryServer.create();
    mongoUri = memoryServer.getUri();
    await mongoose.connect(mongoUri);
    console.log(`[MongoDB] Connected to embedded demo MongoDB (${mongoUri})`);
  }

  const seedResult = await ensureSeedData();
  console.log(`[Seed] Demo data status: ${seedResult.seeded ? 'Bootstrapped fresh demo data' : 'Existing data found'}`);

  await marketDataEngine.initializeFromDb();
  marketDataEngine.onTick(processMarketTickTriggers);

  const app = createApp();
  const httpServer = http.createServer(app);
  const { broadcastQuote, broadcastTenantEvent } = setupWebSocketGateway(httpServer);
  registerWsBroadcaster(broadcastTenantEvent);

  marketDataEngine.start(broadcastQuote, 1500);

  httpServer.listen(config.port, () => {
    console.log(`[TrAIde.Online] Backend Trade Core running on http://localhost:${config.port}`);
    console.log(`[TrAIde.Online] Mode: ${config.executionMode} | Market Data: ${config.marketDataMode}`);
  });

  const shutdown = async () => {
    marketDataEngine.stop();
    await mongoose.disconnect();
    if (memoryServer) await memoryServer.stop();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

startServer().catch((err) => {
  console.error('[Startup Fatal]', err);
  process.exit(1);
});
