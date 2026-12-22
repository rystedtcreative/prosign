'use strict';

/**
 * Fail-closed SQLite rate limiter.
 * If the database cannot be read or written, rejects with 503 — NEVER fails open.
 */
class RateLimiter {
  constructor(db) {
    this.db = db;
  }

  /**
   * Consumes 1 hit for (bucket, key) within windowMs.
   * Returns { allowed, remaining, retryAfterSec, count }.
   * Throws on DB errors so callers fail closed.
   */
  consume(bucket, key, { max, windowMs, nowMs = Date.now() }) {
    if (Math.random() < 0.02) {
      try {
        this.prune(24 * 60 * 60 * 1000, nowMs);
      } catch {
        // Non-fatal opportunistic cleanup
      }
    }
    const b = String(bucket);
    const k = String(key || 'unknown');
    const row = this.db
      .prepare('SELECT count, window_start FROM rate_limits WHERE bucket = ? AND limit_key = ?')
      .get(b, k);

    if (!row || nowMs - row.window_start >= windowMs) {
      this.db
        .prepare(
          `INSERT INTO rate_limits (bucket, limit_key, count, window_start)
           VALUES (?, ?, 1, ?)
           ON CONFLICT(bucket, limit_key) DO UPDATE SET count = 1, window_start = excluded.window_start`
        )
        .run(b, k, nowMs);
      return {
        allowed: true,
        remaining: Math.max(0, max - 1),
        retryAfterSec: Math.ceil(windowMs / 1000),
        count: 1,
      };
    }

    const nextCount = row.count + 1;
    this.db
      .prepare('UPDATE rate_limits SET count = ? WHERE bucket = ? AND limit_key = ?')
      .run(nextCount, b, k);

    const elapsed = nowMs - row.window_start;
    const retryAfterSec = Math.max(1, Math.ceil((windowMs - elapsed) / 1000));
    return {
      allowed: nextCount <= max,
      remaining: Math.max(0, max - nextCount),
      retryAfterSec,
      count: nextCount,
    };
  }

  /**
   * Checks current count without incrementing (useful for checking lockouts before auth).
   */
  check(bucket, key, { max, windowMs, nowMs = Date.now() }) {
    const b = String(bucket);
    const k = String(key || 'unknown');
    const row = this.db
      .prepare('SELECT count, window_start FROM rate_limits WHERE bucket = ? AND limit_key = ?')
      .get(b, k);

    if (!row || nowMs - row.window_start >= windowMs) {
      return { allowed: true, remaining: max, retryAfterSec: 0, count: 0 };
    }
    const elapsed = nowMs - row.window_start;
    const retryAfterSec = Math.max(1, Math.ceil((windowMs - elapsed) / 1000));
    return {
      allowed: row.count < max,
      remaining: Math.max(0, max - row.count),
      retryAfterSec,
      count: row.count,
    };
  }

  reset(bucket, key) {
    this.db
      .prepare('DELETE FROM rate_limits WHERE bucket = ? AND limit_key = ?')
      .run(String(bucket), String(key || 'unknown'));
  }

  prune(maxAgeMs = 24 * 60 * 60 * 1000, nowMs = Date.now()) {
    this.db
      .prepare('DELETE FROM rate_limits WHERE ? - window_start > ?')
      .run(nowMs, maxAgeMs);
  }

  /**
   * Express middleware factory that ALWAYS fails closed (503) if the limiter cannot run.
   */
  middleware({ bucket, max, windowMs, keyFn, json = false }) {
    return (req, res, next) => {
      try {
        const key = keyFn ? keyFn(req) : req.ip || 'unknown';
        const result = this.consume(bucket, key, { max, windowMs });
        if (!result.allowed) {
          res.set('Retry-After', String(result.retryAfterSec));
          if (json) {
            return res.status(429).json({
              error: {
                code: 'rate_limited',
                message: 'Too many requests. Please try again later.',
              },
            });
          }
          return res.status(429).type('text/plain').send('Too many requests. Please try again later.');
        }
        return next();
      } catch {
        // Fail closed — never bypass rate limits on storage failure
        if (json) {
          return res.status(503).json({
            error: {
              code: 'service_unavailable',
              message: 'Rate limiter unavailable. Request refused.',
            },
          });
        }
        return res.status(503).type('text/plain').send('Service temporarily unavailable.');
      }
    };
  }
}

module.exports = { RateLimiter };
