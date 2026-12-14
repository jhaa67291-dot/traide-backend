import jwt from 'jsonwebtoken';
import { v4 as uuidv4 } from 'uuid';
import { config } from '../config/env.js';

export function requestContextMiddleware(req, res, next) {
  req.requestId = req.headers['x-request-id'] || `req_${uuidv4()}`;
  req.correlationId = req.headers['x-correlation-id'] || `corr_${uuidv4()}`;
  res.setHeader('x-request-id', req.requestId);
  res.setHeader('x-correlation-id', req.correlationId);
  next();
}

export function sendError(res, req, status, code, message, details = undefined) {
  return res.status(status).json({
    error: {
      code,
      message,
      ...(details ? { details } : {}),
      request_id: req.requestId,
    },
  });
}

export function signAccessToken(user) {
  return jwt.sign(
    {
      sub: user.userId,
      tenantId: user.tenantId,
      role: user.role,
      email: user.email,
      fullName: user.fullName,
    },
    config.jwtAccessSecret,
    {
      issuer: config.jwtIssuer,
      audience: config.jwtAudience,
      expiresIn: config.accessTokenTtl,
    }
  );
}

export function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : null;
  if (!token) {
    return sendError(res, req, 401, 'UNAUTHORIZED', 'Missing Bearer access token.');
  }

  try {
    const payload = jwt.verify(token, config.jwtAccessSecret, {
      issuer: config.jwtIssuer,
      audience: config.jwtAudience,
    });
    // Derive tenantId strictly from verified token, never from request body/query
    req.auth = {
      userId: payload.sub,
      tenantId: payload.tenantId,
      role: payload.role,
      email: payload.email,
      fullName: payload.fullName,
    };
    return next();
  } catch {
    return sendError(res, req, 401, 'INVALID_TOKEN', 'Access token is invalid or expired.');
  }
}

export function requireRoles(...allowedRoles) {
  return (req, res, next) => {
    if (!req.auth) {
      return sendError(res, req, 401, 'UNAUTHORIZED', 'Authentication required.');
    }
    if (!allowedRoles.includes(req.auth.role)) {
      return sendError(
        res,
        req,
        403,
        'FORBIDDEN_ROLE',
        `Role ${req.auth.role} is not permitted for this operation.`
      );
    }
    return next();
  };
}
