'use strict';

const { randomToken, hashToken } = require('../services/hash');

const COOKIE_NAME = 'prosign_sid';
const DEFAULT_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

function parseCookies(header) {
  const out = {};
  if (!header || typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

function serializeCookie(name, value, { maxAgeSec, httpOnly = true, sameSite = 'Lax', secure = false, path = '/' } = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${path}`, `SameSite=${sameSite}`];
  if (maxAgeSec !== undefined) parts.push(`Max-Age=${Math.floor(maxAgeSec)}`);
  if (httpOnly) parts.push('HttpOnly');
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

/**
 * SQLite-backed session middleware.
 * Cookie carries a 32-byte random ID; SQLite stores only SHA-256(sid).
 * Supports session regeneration on auth elevation (prevents session fixation)
 * and persists across server restarts.
 */
function createSessionMiddleware({ db, config, ttlMs = DEFAULT_TTL_MS }) {
  const loadRow = (sidHash, nowMs) => {
    const row = db
      .prepare('SELECT data_json, expires_at FROM sessions WHERE sid_hash = ?')
      .get(sidHash);
    if (!row) return null;
    if (row.expires_at <= nowMs) {
      db.prepare('DELETE FROM sessions WHERE sid_hash = ?').run(sidHash);
      return null;
    }
    try {
      return JSON.parse(row.data_json);
    } catch {
      return null;
    }
  };

  const saveRow = (sidHash, data, nowMs) => {
    const expiresAt = nowMs + ttlMs;
    db.prepare(
      `INSERT INTO sessions (sid_hash, data_json, expires_at, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(sid_hash) DO UPDATE
       SET data_json = excluded.data_json, expires_at = excluded.expires_at, updated_at = excluded.updated_at`
    ).run(sidHash, JSON.stringify(data), expiresAt, nowMs);
  };

  const deleteRow = (sidHash) => {
    if (sidHash) {
      db.prepare('DELETE FROM sessions WHERE sid_hash = ?').run(sidHash);
    }
  };

  return (req, res, next) => {
    const nowMs = Date.now();
    // Opportunistic expired session cleanup (~2% of requests)
    if (Math.random() < 0.02) {
      try {
        db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(nowMs);
      } catch {
        // Non-fatal cleanup
      }
    }

    const cookies = parseCookies(req.headers.cookie);
    let rawSid = cookies[COOKIE_NAME] || null;
    let sidHash = rawSid ? hashToken(rawSid) : null;
    let data = sidHash ? loadRow(sidHash, nowMs) : null;
    let isNew = false;
    let destroyed = false;

    if (!data) {
      rawSid = null;
      sidHash = null;
      data = {};
    }

    const originalSnapshot = JSON.stringify(data);
    let dirty = false;

    const ensureSession = () => {
      if (!rawSid) {
        rawSid = randomToken(32);
        sidHash = hashToken(rawSid);
        isNew = true;
        dirty = true;
      }
      if (!data.csrfToken) {
        data.csrfToken = randomToken(32);
        dirty = true;
      }
    };

    req.session = data;

    req.csrfToken = () => {
      ensureSession();
      return req.session.csrfToken;
    };

    req.regenerateSession = (initialData = {}) => {
      if (sidHash) deleteRow(sidHash);
      rawSid = randomToken(32);
      sidHash = hashToken(rawSid);
      isNew = true;
      destroyed = false;
      dirty = true;
      req.session = {
        ...initialData,
        csrfToken: randomToken(32),
      };
      data = req.session;
    };

    req.destroySession = () => {
      if (sidHash) deleteRow(sidHash);
      rawSid = null;
      sidHash = null;
      req.session = {};
      data = req.session;
      destroyed = true;
      dirty = false;
      res.append(
        'Set-Cookie',
        serializeCookie(COOKIE_NAME, '', {
          maxAgeSec: 0,
          httpOnly: true,
          sameSite: 'Lax',
          secure: config.isHttps,
        })
      );
    };

    const commitSession = () => {
      if (destroyed) return;
      const currentSnapshot = JSON.stringify(req.session);
      const changed = dirty || currentSnapshot !== originalSnapshot;
      if (!changed && !isNew) return;
      if (!rawSid && Object.keys(req.session).length === 0) return;

      if (!rawSid) {
        rawSid = randomToken(32);
        sidHash = hashToken(rawSid);
        isNew = true;
      }
      saveRow(sidHash, req.session, Date.now());
      if ((isNew || changed) && !res.headersSent) {
        res.append(
          'Set-Cookie',
          serializeCookie(COOKIE_NAME, rawSid, {
            maxAgeSec: ttlMs / 1000,
            httpOnly: true,
            sameSite: 'Lax',
            secure: config.isHttps,
          })
        );
      }
    };

    const origEnd = res.end.bind(res);
    let committed = false;
    res.end = function patchedEnd(...args) {
      if (!committed) {
        committed = true;
        commitSession();
      }
      return origEnd(...args);
    };

    next();
  };
}

module.exports = {
  COOKIE_NAME,
  parseCookies,
  serializeCookie,
  createSessionMiddleware,
};
