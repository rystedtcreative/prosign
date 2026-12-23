'use strict';

require('dotenv').config({ quiet: true });

const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const { loadConfig } = require('./services/config');
const { openDatabase } = require('./db/database');
const { RateLimiter } = require('./db/rate-limit');
const { loadConsent } = require('./services/consent');
const { loadPlans } = require('./services/plans');
const { LocalStorage } = require('./services/storage');
const { Mailer } = require('./services/mailer');
const { ProposalService } = require('./services/proposals');
const { InviterService } = require('./services/inviter');
const { ReviewerService } = require('./services/reviewer');
const { PdfService } = require('./services/pdf');
const { esc } = require('./services/renderer');
const { redactPath } = require('./services/redact');

const { securityHeaders } = require('./middleware/security');
const { createSessionMiddleware } = require('./middleware/session');

const { createHealthRouter } = require('./routes/health');
const { createAdminRouter } = require('./routes/admin');
const { createSignRouter } = require('./routes/sign');
const { createReviewRouter } = require('./routes/review');
const { createSignedPdfRouter } = require('./routes/signed-pdf');
const { createApiRouter } = require('./routes/api');
const { renderTemplate } = require('./views/layout');

function hexToRgba(hex, alpha) {
  const clean = String(hex || '#1e3a5f').replace('#', '');
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/**
 * Builds and wires the Express application and all services.
 * Accepts optional overrides for isolated testing (env, pdfRenderer).
 */
function createApp({ env = process.env, rootDir = __dirname, pdfRenderer = null } = {}) {
  const config = loadConfig(env, { rootDir });
  const db = openDatabase(config.dbPath);
  const rateLimiter = new RateLimiter(db);
  const storage = new LocalStorage(config.filesDir);
  const consent = loadConsent(config.consentFile);
  const plans = loadPlans(config.plansFile);
  const mailer = new Mailer(config);

  const proposals = new ProposalService({ db, config, storage, plans, consent });
  const inviter = new InviterService({ db, config, proposals, mailer });
  const reviewer = new ReviewerService({ db, config, proposals, mailer });
  const pdf = new PdfService({ db, config, storage, proposals, rendererFn: pdfRenderer });

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);

  app.use(securityHeaders(config));
  app.use(express.urlencoded({ extended: false, limit: '2mb' }));
  app.use(express.json({ limit: '2mb' }));

  // Static assets (CSS & vanilla JS)
  app.use('/css', express.static(path.join(__dirname, 'public', 'css'), { maxAge: '1h' }));
  app.use('/js', express.static(path.join(__dirname, 'public', 'js'), { maxAge: '1h' }));

  // Dynamic single-accent stylesheet (avoids any inline <style> under strict CSP)
  const themeCss = `:root {\n  --accent: ${config.accentColor};\n  --accent-soft: ${hexToRgba(config.accentColor, 0.08)};\n}\n`;
  app.get('/brand/theme.css', (req, res) => {
    res.set('Content-Type', 'text/css; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=300');
    res.send(themeCss);
  });

  // Brand logo (mounted logo if configured, otherwise neutral shipped SVG)
  const defaultLogoPath = path.join(__dirname, 'config', 'brand', 'logo-default.svg');
  app.get('/brand/logo', (req, res) => {
    const target = config.brandLogoPath || defaultLogoPath;
    if (!fs.existsSync(target)) {
      return res.status(404).end();
    }
    const ext = path.extname(target).toLowerCase();
    const mime =
      ext === '.svg'
        ? 'image/svg+xml'
        : ext === '.png'
          ? 'image/png'
          : ext === '.jpg' || ext === '.jpeg'
            ? 'image/jpeg'
            : ext === '.webp'
              ? 'image/webp'
              : 'application/octet-stream';
    res.set('Content-Type', mime);
    res.set('Cache-Control', 'public, max-age=300');
    return res.send(fs.readFileSync(target));
  });

  // Health endpoint (no session overhead)
  app.use('/', createHealthRouter({ db, config }));

  // Public splash page
  app.get('/', (req, res) => {
    const html = renderTemplate('splash.html', { ORG_NAME: esc(config.orgName) });
    res.type('html').send(html);
  });

  // Bearer HTTP API (stateless; no session cookie)
  app.use('/api/v1', createApiRouter({ config, rateLimiter, proposals, inviter }));

  // Public signer, review, and executed PDF routes
  app.use('/sign', createSignRouter({ db, config, rateLimiter, proposals, plans, consent, storage, mailer, pdf }));
  app.use('/review', createReviewRouter({ db, config, proposals, storage, consent }));
  app.use('/signed-pdf', createSignedPdfRouter({ db, config, storage, pdf, consent }));

  // Admin routes with SQLite-backed sessions
  app.use('/admin', createSessionMiddleware({ db, config }));
  app.use('/admin', createAdminRouter({ db, config, rateLimiter, proposals, inviter, reviewer, pdf, storage, consent, mailer }));

  // 404 fallback
  app.use((req, res) => {
    res.status(404).type('text/plain').send('Not found.');
  });

  // Redacted error handler — never logs tokens, emails, names, or secrets
  app.use((err, req, res, _next) => {
    const safeUrl = redactPath(req.originalUrl || req.url || '');
    console.error(`[prosign] unhandled_error method=${req.method} path=${safeUrl} code=${err.code || 'INTERNAL'}`);
    if (res.headersSent) return;
    if (req.originalUrl && req.originalUrl.startsWith('/api/')) {
      return res.status(500).json({ error: { code: 'internal', message: 'Internal server error.' } });
    }
    return res.status(500).type('text/plain').send('Internal server error.');
  });

  return {
    app,
    db,
    config,
    services: { rateLimiter, storage, consent, plans, mailer, proposals, inviter, reviewer, pdf },
    close() {
      try {
        db.close();
      } catch {
        // Ignore already-closed DB
      }
    },
  };
}

if (require.main === module) {
  let ctx;
  try {
    ctx = createApp();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  const server = ctx.app.listen(ctx.config.port, ctx.config.host, () => {
    console.info(
      `[prosign] listening host=${ctx.config.host} port=${ctx.config.port} mail_mode=${ctx.config.mailMode} trust_proxy=${String(ctx.config.trustProxy)}`
    );
  });

  const shutdown = (signal) => {
    console.info(`[prosign] shutting_down signal=${signal}`);
    server.close(() => {
      ctx.close();
      process.exit(0);
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

module.exports = { createApp };
