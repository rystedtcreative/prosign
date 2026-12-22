'use strict';

const { sha256, timingSafeEqualHex } = require('../services/hash');
const { redactPath } = require('../services/redact');

const DUMMY_HASH = '0'.repeat(64);

function createApiAuth({ config, rateLimiter }) {
  const authenticate = (requiredScope = 'read') => (req, res, next) => {
    if (!config.apiKeys.configured) {
      return res.status(503).json({
        error: {
          code: 'api_disabled',
          message: 'HTTP API is not configured (set SIGN_API_KEY_READ and/or SIGN_API_KEY_WRITE).',
        },
      });
    }

    const authHeader = String(req.get('authorization') || '');
    const match = authHeader.match(/^Bearer\s+(\S+)$/i);
    const presented = match ? match[1] : '';
    const presentedHash = presented ? sha256(presented) : DUMMY_HASH;

    const isWrite = Boolean(config.apiKeys.writeHash) && timingSafeEqualHex(presentedHash, config.apiKeys.writeHash);
    const isRead = Boolean(config.apiKeys.readHash) && timingSafeEqualHex(presentedHash, config.apiKeys.readHash);

    if (!presented || (!isWrite && !isRead)) {
      try {
        const failRes = rateLimiter.consume('api_auth_fail', req.ip || 'unknown', {
          max: 20,
          windowMs: 15 * 60 * 1000,
        });
        if (!failRes.allowed) {
          res.set('Retry-After', String(failRes.retryAfterSec));
          return res.status(429).json({
            error: { code: 'rate_limited', message: 'Too many failed API authentication attempts.' },
          });
        }
      } catch {
        return res.status(503).json({
          error: { code: 'service_unavailable', message: 'Rate limiter unavailable. Request refused.' },
        });
      }

      console.warn(`[prosign] api_auth_failed path=${redactPath(req.originalUrl)}`);
      return res.status(401).json({
        error: { code: 'unauthorized', message: 'Invalid or missing Bearer API key.' },
      });
    }

    // Fail-closed check if IP is already locked out from previous failures
    try {
      const checkRes = rateLimiter.check('api_auth_fail', req.ip || 'unknown', {
        max: 20,
        windowMs: 15 * 60 * 1000,
      });
      if (!checkRes.allowed) {
        res.set('Retry-After', String(checkRes.retryAfterSec));
        return res.status(429).json({
          error: { code: 'rate_limited', message: 'Too many failed API authentication attempts.' },
        });
      }
    } catch {
      return res.status(503).json({
        error: { code: 'service_unavailable', message: 'Rate limiter unavailable. Request refused.' },
      });
    }

    const grantedScope = isWrite ? 'write' : 'read';
    if (requiredScope === 'write' && grantedScope !== 'write') {
      return res.status(403).json({
        error: { code: 'forbidden', message: 'Write API key required for this endpoint.' },
      });
    }

    const keyFingerprint = `k:${presentedHash.slice(0, 16)}`;
    req.apiAuth = { scope: grantedScope, fingerprint: keyFingerprint };

    // Per-key rate limits (fail closed)
    const bucket = requiredScope === 'write' ? 'api_write' : 'api_read';
    const max = requiredScope === 'write' ? 30 : 120;
    try {
      const limitRes = rateLimiter.consume(bucket, keyFingerprint, {
        max,
        windowMs: 15 * 60 * 1000,
      });
      if (!limitRes.allowed) {
        res.set('Retry-After', String(limitRes.retryAfterSec));
        return res.status(429).json({
          error: { code: 'rate_limited', message: 'API rate limit exceeded.' },
        });
      }
    } catch {
      return res.status(503).json({
        error: { code: 'service_unavailable', message: 'Rate limiter unavailable. Request refused.' },
      });
    }

    return next();
  };

  return { authenticate };
}

module.exports = { createApiAuth };
