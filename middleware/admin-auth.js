'use strict';

const { timingSafeEqualHex } = require('../services/hash');

function sanitizeAdminRedirect(raw) {
  if (typeof raw !== 'string') return '/admin';
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/admin')) return '/admin';
  if (trimmed.startsWith('//') || trimmed.includes('\\') || /[\r\n]/.test(trimmed)) return '/admin';
  return trimmed;
}

function wantsNonHtml(req) {
  const accept = String(req.get('accept') || '');
  const xhr = String(req.get('x-requested-with') || '').toLowerCase() === 'xmlhttprequest';
  return xhr || accept.includes('application/json') || accept.includes('application/pdf');
}

function requireAdminAuth(req, res, next) {
  if (req.session && req.session.adminAuthed === true) {
    return next();
  }
  if (wantsNonHtml(req)) {
    return res.status(401).json({ error: { code: 'unauthorized', message: 'Admin authentication required.' } });
  }
  const dest = sanitizeAdminRedirect(req.originalUrl || '/admin');
  return res.redirect(`/admin/login?redirect=${encodeURIComponent(dest)}`);
}

function requireCsrf(req, res, next) {
  const expected = req.session && req.session.csrfToken;
  const provided =
    (req.body && typeof req.body._csrf === 'string' && req.body._csrf) ||
    req.get('x-csrf-token') ||
    '';

  if (!expected || !provided || !timingSafeEqualHex(provided, expected)) {
    if (wantsNonHtml(req)) {
      return res.status(403).json({
        error: { code: 'invalid_csrf', message: 'Invalid or missing CSRF token. Reload the page and try again.' },
      });
    }
    return res.status(403).type('text/plain').send('Invalid or missing CSRF token. Please reload the page and try again.');
  }
  return next();
}

module.exports = {
  sanitizeAdminRedirect,
  requireAdminAuth,
  requireCsrf,
};
