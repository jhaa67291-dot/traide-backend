import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import mongoose from 'mongoose';
import { config } from './config/env.js';
import { requestContextMiddleware, sendError } from './middleware/auth.js';
import v1Routes from './routes/v1Routes.js';
import { ensureSeedData } from './scripts/seed.js';
import { marketDataEngine } from './core/MarketDataEngine.js';
import { processMarketTickTriggers } from './core/TradeCoreService.js';

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);

  app.use(helmet());
  app.use(
    cors({
      origin: (origin, cb) => {
        if (!origin) return cb(null, true);
        if (config.corsOrigins.includes(origin) || /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(origin)) {
          return cb(null, true);
        }
        return cb(null, true);
      },
      credentials: true,
    })
  );
  app.use(express.json({ limit: '1mb' }));
  app.use(requestContextMiddleware);

  app.get('/', (_req, res) => {
    res.json({
      service: 'TrAIde.Online Trade Core API',
      status: 'OK',
      executionMode: config.executionMode,
      marketDataMode: config.marketDataMode,
      databaseConfigured: Boolean(process.env.MONGODB_URI),
    });
  });

  const limiter = rateLimit({
    windowMs: 60 * 1000,
    max: 300,
    standardHeaders: true,
    legacyHeaders: false,
  });
  app.use('/v1', limiter);

  app.use('/v1', v1Routes);

  app.use((req, res) => {
    sendError(res, req, 404, 'NOT_FOUND', `Route ${req.method} ${req.originalUrl} not found.`);
  });

  app.use((err, req, res, _next) => {
    console.error(`[ERROR] requestId=${req.requestId}`, err);
    sendError(res, req, err.status || 500, err.code || 'INTERNAL_ERROR', err.message || 'Internal server error.');
  });

  return app;
}

// Lazy serverless bootstrap for Vercel Express runtime
let serverlessApp = null;
let initPromise = null;
let lastServerlessTickAt = 0;

async function ensureServerlessReady() {
  if (!serverlessApp) {
    serverlessApp = createApp();
  }
  if (!process.env.MONGODB_URI) {
    return { dbReady: false };
  }
  if (!initPromise) {
    initPromise = (async () => {
      if (mongoose.connection.readyState !== 1) {
        await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 8000 });
      }
      await ensureSeedData();
      await marketDataEngine.initializeFromDb();
      marketDataEngine.onTick(processMarketTickTriggers);
    })().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  await initPromise;

  // Step simulated market ticks periodically in serverless environments without background intervals
  if (Date.now() - lastServerlessTickAt > 2000) {
    lastServerlessTickAt = Date.now();
    await marketDataEngine.stepTick();
  }
  return { dbReady: true };
}

export default async function handler(req, res) {
  if (req.url === '/' || req.url === '/v1/health') {
    if (!serverlessApp) serverlessApp = createApp();
    return serverlessApp(req, res);
  }
  try {
    const { dbReady } = await ensureServerlessReady();
    if (!dbReady) {
      return res.status(503).json({
        error: {
          code: 'MONGODB_URI_MISSING',
          message: 'MONGODB_URI is not configured in Vercel Environment Variables. Add a MongoDB Atlas URI to enable auth and trading.',
        },
      });
    }
    return serverlessApp(req, res);
  } catch (err) {
    console.error('[Vercel Serverless Init Error]', err);
    return res.status(500).json({
      error: {
        code: 'SERVERLESS_INIT_FAILED',
        message: err.message || 'Failed to initialize backend service.',
      },
    });
  }
}
