import dotenv from 'dotenv';

dotenv.config();

export const config = {
  appEnv: process.env.APP_ENV || 'local',
  port: Number(process.env.PORT || 5000),
  mongodbUri: process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/traide_online_demo',
  jwtIssuer: process.env.JWT_ISSUER || 'traide.online',
  jwtAudience: process.env.JWT_AUDIENCE || 'traide-clients',
  jwtAccessSecret: process.env.JWT_ACCESS_SECRET_REF || 'traide-local-dev-access-secret-do-not-use-in-prod',
  jwtRefreshSecret: process.env.JWT_REFRESH_SECRET_REF || 'traide-local-dev-refresh-secret-do-not-use-in-prod',
  accessTokenTtl: process.env.ACCESS_TOKEN_TTL || '4h',
  refreshTokenTtl: process.env.REFRESH_TOKEN_TTL || '7d',
  marketDataMode: process.env.MARKET_DATA_MODE || 'SIMULATED',
  executionMode: process.env.EXECUTION_MODE || 'DEMO',
  connectorEnvironment: process.env.CONNECTOR_ENVIRONMENT || 'SANDBOX',
  aiProvider: process.env.AI_PROVIDER || 'built-in-safe',
  aiModel: process.env.AI_MODEL || 'traide-copilot-local',
  aiApiKey: process.env.AI_API_KEY_REF || '',
  corsOrigins: (process.env.CORS_ORIGINS || 'http://localhost:5173,http://127.0.0.1:5173')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
};
