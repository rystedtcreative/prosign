'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const express = require('express');
const bcrypt = require('bcryptjs');
const { ApiError } = require('../services/api-error');
const { verifyCode, buildOtpAuthUri, generateQrDataUrl } = require('../services/totp');
const { esc, renderStaticProposalBody } = require('../services/renderer');
const { parseMarkup, validateMarkup } = require('../services/parser');
const { serializeBuilderToMarkup, blocksToBuilderData } = require('../services/serializer');
const { LOST_REASONS, canInviteStatus, canRemindStatus } = require('../services/proposals');
const { formatCents } = require('../services/plans');
const { setPdfDownloadHeaders, pdfFilename } = require('../services/pdf');
const { sanitizeAdminRedirect, requireAdminAuth, requireCsrf } = require('../middleware/admin-auth');
const { buildStaticSignedBody, safeJsonParse, docStampDate, getLocalOrigin } = require('./sign');
const {
  renderTemplate,
  formatDateTime,
  safeJsonForScript,
  statusBadge,
  renderAdminShell,
} = require('../views/layout');

const BCRYPT_RE = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;

async function verifyAdminPassword(submitted, configured) {
  if (typeof submitted !== 'string' || !submitted) return false;
  if (BCRYPT_RE.test(configured)) {
    return bcrypt.compare(submitted, configured);
  }
  const a = crypto.createHash('sha256').update(submitted).digest();
  const b = crypto.createHash('sha256').update(configured).digest();
  return crypto.timingSafeEqual(a, b);
}

function setFlash(req, type, message) {
  req.session.flash = { type, message };
}

function popFlash(req) {
  const f = req.session && req.session.flash ? req.session.flash : null;
  if (req.session && req.session.flash) {
    delete req.session.flash;
  }
  return f;
}

function safeBody(req) {
  return req.body && typeof req.body === 'object' ? req.body : {};
}

function buildProposalShellHtml({
  config,
  title,
  bodyHtml,
  baseAmountCents = 0,
  topbarActions = '',
  statusBanner = '',
  pdfAttr = '',
  signedView = false,
  reviewView = false,
  pdfEndpoint = '',
  csrfToken = '',
  stampDate = new Date().toISOString().slice(0, 10),
}) {
  return renderTemplate('proposal.html', {
    PDF_ATTR: pdfAttr,
    PROPOSAL_TITLE: esc(title),
    ORG_NAME: esc(config.orgName),
    SIGN_TOKEN: '',
    SIGNED_VIEW: signedView ? 'true' : 'false',
    REVIEW_VIEW: reviewView ? 'true' : 'false',
    PDF_ENDPOINT: esc(pdfEndpoint),
    CSRF_TOKEN: esc(csrfToken),
    BASE_AMOUNT_CENTS: String(baseAmountCents || 0),
    TOPBAR_ACTIONS: topbarActions,
    STATUS_BANNER: statusBanner,
    PROPOSAL_BODY: bodyHtml,
    STAMP_DATE: esc(stampDate),
  });
}

function displayAmountCents(proposal) {
  if (proposal && proposal.status === 'signed' && proposal.selected_amount_cents !== null && proposal.selected_amount_cents !== undefined) {
    return proposal.selected_amount_cents;
  }
  return proposal && proposal.amount_cents !== null && proposal.amount_cents !== undefined ? proposal.amount_cents : null;
}

function captureMailViewerEnabled(config) {
  return Boolean(config && config.mailMode === 'capture' && !config.isProd);
}

function readCapturedMailRecords(mailer) {
  if (!mailer || !mailer.captureFilePath || !fs.existsSync(mailer.captureFilePath)) return [];
  return fs
    .readFileSync(mailer.captureFilePath, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .reverse();
}

function formatAuditDetails(row) {
  if (!row.metadata_json) return '—';
  try {
    const meta = JSON.parse(row.metadata_json);
    const parts = [];
    for (const [k, v] of Object.entries(meta)) {
      if (v === null || v === undefined || v === '') continue;
      if (typeof v === 'object') {
        parts.push(`${k}: ${JSON.stringify(v)}`);
      } else {
        parts.push(`${k}: ${v}`);
      }
    }
    return parts.join(' · ') || '—';
  } catch {
    return String(row.metadata_json);
  }
}

function createAdminRouter({ db, config, rateLimiter, proposals, inviter, reviewer, pdf, storage, consent, mailer }) {
  const router = express.Router();

  function loadAdminProposalOrError(req, res, { json = false } = {}) {
    try {
      const data = proposals.getAdminProposal(req.params.id);
      if (!data) {
        if (json) {
          res.status(404).json({ error: { code: 'not_found', message: 'Proposal not found.' } });
        } else {
          res.status(404).type('text/plain').send('Proposal not found.');
        }
        return null;
      }
      return data;
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 400;
      if (json) {
        res.status(status).json({ error: { code: err.code || 'invalid_request', message: err.message } });
      } else {
        res.status(status).type('text/plain').send(err.message);
      }
      return null;
    }
  }

  // --- Unauthenticated Login & TOTP ---
  router.get('/login', (req, res) => {
    if (req.session && req.session.adminAuthed) {
      return res.redirect('/admin');
    }
    const redirect = sanitizeAdminRedirect(req.query.redirect);
    const html = renderTemplate('admin-login.html', {
      ORG_NAME: esc(config.orgName),
      CSRF_TOKEN: esc(req.csrfToken()),
      REDIRECT: esc(redirect),
      ERROR_HTML: '',
    });
    return res.type('html').send(html);
  });

  router.post('/login', requireCsrf, async (req, res) => {
    const body = safeBody(req);
    const ip = req.ip || 'unknown';
    const redirect = sanitizeAdminRedirect(body.redirect);

    try {
      const check = rateLimiter.check('admin_login_fail', ip, { max: 5, windowMs: 15 * 60 * 1000 });
      if (!check.allowed) {
        res.set('Retry-After', String(check.retryAfterSec));
        const html = renderTemplate('admin-login.html', {
          ORG_NAME: esc(config.orgName),
          CSRF_TOKEN: esc(req.csrfToken()),
          REDIRECT: esc(redirect),
          ERROR_HTML: `<div class="alert alert--error" role="alert">Too many failed sign-in attempts. Try again in ${check.retryAfterSec} seconds.</div>`,
        });
        return res.status(429).type('html').send(html);
      }
    } catch {
      return res.status(503).type('text/plain').send('Authentication rate limiter unavailable.');
    }

    const ok = await verifyAdminPassword(body.password, config.adminPassword);
    if (!ok) {
      try {
        rateLimiter.consume('admin_login_fail', ip, { max: 5, windowMs: 15 * 60 * 1000 });
      } catch {
        return res.status(503).type('text/plain').send('Authentication rate limiter unavailable.');
      }
      const html = renderTemplate('admin-login.html', {
        ORG_NAME: esc(config.orgName),
        CSRF_TOKEN: esc(req.csrfToken()),
        REDIRECT: esc(redirect),
        ERROR_HTML: '<div class="alert alert--error" role="alert">Invalid password.</div>',
      });
      return res.status(401).type('html').send(html);
    }

    rateLimiter.reset('admin_login_fail', ip);

    if (config.adminTotpSecret) {
      req.regenerateSession({
        totpPending: true,
        totpRedirect: redirect,
      });
      return res.redirect('/admin/login/totp');
    }

    req.regenerateSession({ adminAuthed: true });
    return res.redirect(redirect);
  });

  router.get('/login/totp', (req, res) => {
    if (req.session && req.session.adminAuthed) {
      return res.redirect('/admin');
    }
    if (!req.session || !req.session.totpPending) {
      return res.redirect('/admin/login');
    }
    const html = renderTemplate('admin-totp.html', {
      ORG_NAME: esc(config.orgName),
      TITLE: 'Two-Factor Verification',
      SUBTITLE: 'Enter the 6-digit code from your authenticator app.',
      QR_HTML: '',
      ERROR_HTML: '',
      ACTION: '/admin/login/totp',
      CSRF_TOKEN: esc(req.csrfToken()),
      BUTTON_LABEL: 'Verify & Sign In',
      FOOTER_LINK: '<p class="auth-card__footer"><a href="/admin/login">Back to password sign in</a></p>',
    });
    return res.type('html').send(html);
  });

  router.post('/login/totp', requireCsrf, (req, res) => {
    const body = safeBody(req);
    if (!req.session || !req.session.totpPending) {
      return res.redirect('/admin/login');
    }
    const ip = req.ip || 'unknown';
    try {
      const check = rateLimiter.check('admin_totp_fail', ip, { max: 5, windowMs: 15 * 60 * 1000 });
      if (!check.allowed) {
        res.set('Retry-After', String(check.retryAfterSec));
        const html = renderTemplate('admin-totp.html', {
          ORG_NAME: esc(config.orgName),
          TITLE: 'Two-Factor Verification',
          SUBTITLE: 'Enter the 6-digit code from your authenticator app.',
          QR_HTML: '',
          ERROR_HTML: `<div class="alert alert--error" role="alert">Too many failed codes. Try again in ${check.retryAfterSec} seconds.</div>`,
          ACTION: '/admin/login/totp',
          CSRF_TOKEN: esc(req.csrfToken()),
          BUTTON_LABEL: 'Verify & Sign In',
          FOOTER_LINK: '',
        });
        return res.status(429).type('html').send(html);
      }
    } catch {
      return res.status(503).type('text/plain').send('Authentication rate limiter unavailable.');
    }

    const result = verifyCode(body.code, config.adminTotpSecret);
    let replayBlocked = false;
    if (result.valid) {
      const existingStep = db
        .prepare('SELECT step FROM totp_used_steps WHERE step = ?')
        .get(result.counter);
      if (existingStep) {
        replayBlocked = true;
      } else {
        db.prepare('INSERT INTO totp_used_steps (step, used_at) VALUES (?, ?)').run(result.counter, Date.now());
        db.prepare('DELETE FROM totp_used_steps WHERE used_at < ?').run(Date.now() - 10 * 60 * 1000);
      }
    }

    if (!result.valid || replayBlocked) {
      try {
        rateLimiter.consume('admin_totp_fail', ip, { max: 5, windowMs: 15 * 60 * 1000 });
      } catch {
        return res.status(503).type('text/plain').send('Authentication rate limiter unavailable.');
      }
      const msg = replayBlocked
        ? 'That code was already used. Wait for the next 6-digit code.'
        : 'Invalid authenticator code.';
      const html = renderTemplate('admin-totp.html', {
        ORG_NAME: esc(config.orgName),
        TITLE: 'Two-Factor Verification',
        SUBTITLE: 'Enter the 6-digit code from your authenticator app.',
        QR_HTML: '',
        ERROR_HTML: `<div class="alert alert--error" role="alert">${esc(msg)}</div>`,
        ACTION: '/admin/login/totp',
        CSRF_TOKEN: esc(req.csrfToken()),
        BUTTON_LABEL: 'Verify & Sign In',
        FOOTER_LINK: '<p class="auth-card__footer"><a href="/admin/login">Back to password sign in</a></p>',
      });
      return res.status(401).type('html').send(html);
    }

    rateLimiter.reset('admin_totp_fail', ip);
    const dest = sanitizeAdminRedirect(req.session.totpRedirect);
    req.regenerateSession({ adminAuthed: true });
    return res.redirect(dest);
  });

  // --- Authenticated Admin Routes ---
  router.use(requireAdminAuth);

  router.post('/logout', requireCsrf, (req, res) => {
    req.destroySession();
    return res.redirect('/admin/login');
  });

  router.get('/captured-mail', (req, res) => {
    if (!captureMailViewerEnabled(config)) {
      return res.status(404).type('text/plain').send('Not found.');
    }
    const records = readCapturedMailRecords(mailer);
    const rows = records
      .map((record, idx) => {
        const text = String(record.text || '');
        return `<article class="card">
          <div class="card__header">
            <h2 class="card__title">${esc(record.subject || '(no subject)')}</h2>
          </div>
          <p class="muted">#${records.length - idx} · ${esc(record.captured_at || '')}</p>
          <p><strong>From:</strong> ${esc(record.from || '')}<br>
          <strong>To:</strong> ${esc(record.to || '')}</p>
          <pre class="mono" style="white-space:pre-wrap">${esc(text)}</pre>
        </article>`;
      })
      .join('\n');

    const bodyHtml = `
      <div class="page-header">
        <div>
          <h1>Captured Mail</h1>
          <div class="page-header__meta">Local development inbox for MAIL_MODE=capture. Messages stay on this server and are not sent.</div>
        </div>
      </div>
      ${records.length === 0 ? '<div class="card"><p class="muted">No captured messages yet.</p></div>' : rows}
    `;

    return res.type('html').send(
      renderAdminShell({
        config,
        title: 'Captured Mail',
        csrfToken: req.csrfToken(),
        bodyHtml,
        flash: popFlash(req),
      })
    );
  });

  router.get('/totp-setup', async (req, res) => {
    if (!config.adminTotpSecret) {
      const bodyHtml = `<div class="card">
        <h2>Two-Factor Authentication Not Configured</h2>
        <p>Set <code>ADMIN_TOTP_SECRET</code> in your untracked <code>.env</code> file (generate one with <code>npm run setup:secrets</code>) and restart the app.</p>
      </div>`;
      return res.type('html').send(
        renderAdminShell({ config, title: '2FA Setup', csrfToken: req.csrfToken(), bodyHtml })
      );
    }

    const uri = buildOtpAuthUri({ secret: config.adminTotpSecret, issuer: config.orgName, account: 'operator' });
    const qrDataUrl = await generateQrDataUrl(uri);
    const html = renderTemplate('admin-totp.html', {
      ORG_NAME: esc(config.orgName),
      TITLE: 'Authenticator Setup',
      SUBTITLE: 'Scan this QR code with your authenticator app, then enter a 6-digit code to verify.',
      QR_HTML: `<div class="auth-card__qr"><img src="${esc(qrDataUrl)}" alt="TOTP QR code"></div>`,
      ERROR_HTML: '',
      ACTION: '/admin/totp-setup',
      CSRF_TOKEN: esc(req.csrfToken()),
      BUTTON_LABEL: 'Test Code',
      FOOTER_LINK: '<p class="auth-card__footer"><a href="/admin">Back to Dashboard</a></p>',
    });
    return res.type('html').send(html);
  });

  router.post('/totp-setup', requireCsrf, async (req, res) => {
    const body = safeBody(req);
    const result = verifyCode(body.code, config.adminTotpSecret);
    if (result.valid) {
      setFlash(req, 'success', 'Authenticator code verified successfully.');
      return res.redirect('/admin');
    }
    const uri = buildOtpAuthUri({ secret: config.adminTotpSecret, issuer: config.orgName, account: 'operator' });
    const qrDataUrl = await generateQrDataUrl(uri);
    const html = renderTemplate('admin-totp.html', {
      ORG_NAME: esc(config.orgName),
      TITLE: 'Authenticator Setup',
      SUBTITLE: 'Scan this QR code with your authenticator app, then enter a 6-digit code to verify.',
      QR_HTML: `<div class="auth-card__qr"><img src="${esc(qrDataUrl)}" alt="TOTP QR code"></div>`,
      ERROR_HTML: '<div class="alert alert--error" role="alert">Code did not match. Check device clock and try again.</div>',
      ACTION: '/admin/totp-setup',
      CSRF_TOKEN: esc(req.csrfToken()),
      BUTTON_LABEL: 'Test Code',
      FOOTER_LINK: '<p class="auth-card__footer"><a href="/admin">Back to Dashboard</a></p>',
    });
    return res.status(401).type('html').send(html);
  });

  // --- Dashboard (with server pagination + instant client filtering) ---
  router.get('/', (req, res) => {
    const pageSize = 50;
    const rawPage = Number.parseInt(String(req.query.page || '1'), 10);
    const page = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1;
    const offset = (page - 1) * pageSize;

    const queryFilter = { limit: pageSize, offset };
    const statusParam = String(req.query.status || '').trim();
    if (statusParam === 'open') queryFilter.open = true;
    else if (['draft', 'sent', 'viewed', 'signed', 'expired', 'lost'].includes(statusParam)) {
      queryFilter.status = statusParam;
    }

    const stats = proposals.pipelineSummary();
    const { proposals: list, total } = proposals.listProposals(queryFilter);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const csrf = req.csrfToken();

    const rowsHtml = list
      .map((p) => {
        const signerLabel = p.latest_signer
          ? `${esc(p.latest_signer.name)}<br><span class="muted">${esc(p.latest_signer.email)}</span>`
          : '<span class="muted">No signer yet</span>';
        const searchIndex = [
          p.title,
          p.client_name || '',
          p.latest_signer ? p.latest_signer.name : '',
          p.latest_signer ? p.latest_signer.email : '',
        ].join(' ');
        const remindBtn =
          p.latest_signer && !p.latest_signer.signed_at && canRemindStatus(p.status)
            ? `<form method="POST" action="/admin/proposals/${p.id}/remind/preview" class="row">
                <input type="hidden" name="_csrf" value="${esc(csrf)}">
                <button type="submit" class="btn btn--ghost btn--sm">Remind</button>
              </form>`
            : '';

        return `<tr data-proposal-row data-status="${esc(p.status)}" data-search="${esc(searchIndex)}">
          <td>
            <a href="/admin/proposals/${p.id}"><strong>${esc(p.title)}</strong></a>
            <div class="muted">${esc(p.client_name || '—')}</div>
          </td>
          <td>${statusBadge(p.status)}</td>
          <td>${displayAmountCents(p) !== null ? esc(formatCents(displayAmountCents(p))) : '—'}</td>
          <td>${signerLabel}</td>
          <td>
            <div>Sent: ${esc(formatDateTime(p.last_send, config.appTimezone))}</div>
            <div class="muted">Viewed: ${esc(formatDateTime(p.last_view, config.appTimezone))}</div>
          </td>
          <td>
            <div class="row">
              <a href="/admin/proposals/${p.id}" class="btn btn--ghost btn--sm">Open</a>
              ${remindBtn}
            </div>
          </td>
        </tr>`;
      })
      .join('\n');

    const paginationHtml =
      totalPages > 1
        ? `<div class="row pagination-bar">
            <span class="muted">Page ${page} of ${totalPages} (${total} proposals)</span>
            <div class="row">
              ${page > 1 ? `<a href="/admin?page=${page - 1}${statusParam ? `&status=${encodeURIComponent(statusParam)}` : ''}" class="btn btn--ghost btn--sm">Previous</a>` : ''}
              ${page < totalPages ? `<a href="/admin?page=${page + 1}${statusParam ? `&status=${encodeURIComponent(statusParam)}` : ''}" class="btn btn--ghost btn--sm">Next</a>` : ''}
            </div>
          </div>`
        : '';

    const bodyHtml = `
      <div class="page-header">
        <div>
          <h1>Proposals</h1>
          <div class="page-header__meta">Single-firm proposal pipeline</div>
        </div>
        <div class="page-header__actions">
          <a href="/admin/proposals/new" class="btn btn--primary">New Proposal</a>
        </div>
      </div>

      <div class="stats-grid">
        <div class="stat-card">
          <div class="stat-card__label">Open Proposals (Sent / Viewed)</div>
          <div class="stat-card__value">${stats.open_count} · ${esc(formatCents(stats.open_cents))}</div>
        </div>
        <div class="stat-card">
          <div class="stat-card__label">Signed Proposals</div>
          <div class="stat-card__value">${stats.signed_count} · ${esc(formatCents(stats.signed_cents))}</div>
        </div>
      </div>

      <div class="card">
        <div class="filter-bar">
          <label for="filter-status" class="muted">Status:</label>
          <select id="filter-status">
            <option value="">All statuses</option>
            <option value="open">Open (sent or viewed)</option>
            <option value="draft">Draft</option>
            <option value="sent">Sent</option>
            <option value="viewed">Viewed</option>
            <option value="signed">Signed</option>
            <option value="expired">Expired</option>
            <option value="lost">Lost</option>
          </select>
          <input id="filter-search" type="search" placeholder="Filter by title, client, or signer…">
        </div>

        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>Proposal / Client</th>
                <th>Status</th>
                <th>Amount</th>
                <th>Latest Signer</th>
                <th>Activity</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              ${rowsHtml || '<tr><td colspan="6" class="muted">No proposals yet. Click "New Proposal" to create your first draft.</td></tr>'}
              <tr id="filter-empty-row" class="hidden"><td colspan="6" class="muted">No proposals match the current filter.</td></tr>
            </tbody>
          </table>
        </div>
        ${paginationHtml}
      </div>
    `;

    return res.type('html').send(
      renderAdminShell({
        config,
        title: 'Dashboard',
        csrfToken: csrf,
        bodyHtml,
        scripts: ['/js/admin-list.js'],
        flash: popFlash(req),
      })
    );
  });

  // --- Builder Live Preview & Parse Helpers ---
  router.post('/builder/preview', requireCsrf, (req, res) => {
    const body = safeBody(req);
    try {
      let markup;
      if (body.mode === 'builder') {
        markup = serializeBuilderToMarkup(body.blocks);
      } else {
        markup = String(body.markup || '');
      }
      const compiled = proposals.compileMarkup(markup, 'preview');
      const previewHtml = buildProposalShellHtml({
        config,
        title: body.title || 'Draft Preview',
        bodyHtml: compiled.html,
        baseAmountCents: compiled.meta.amount_cents || 0,
        // data-preview="true" ensures .fade-up blocks render at opacity: 1 inside the JS-sandboxed iframe
        pdfAttr: ' data-preview="true"',
      });
      return res.json({ ok: true, markup, preview_html: previewHtml, warnings: compiled.warnings });
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 422;
      return res.status(status).json({ error: { code: err.code || 'invalid_markup', message: err.message } });
    }
  });

  router.post('/builder/parse', requireCsrf, (req, res) => {
    const body = safeBody(req);
    try {
      const markup = String(body.markup || '');
      validateMarkup(markup);
      const parsed = parseMarkup(markup);
      if (parsed.length === 0) {
        return res.status(422).json({ error: { code: 'invalid_markup', message: 'No recognized proposal blocks found.' } });
      }
      return res.json({ ok: true, blocks: blocksToBuilderData(parsed) });
    } catch (err) {
      return res.status(422).json({ error: { code: 'invalid_markup', message: err.message } });
    }
  });

  function renderBuilderPage({ req, res, title, proposal = null }) {
    const csrf = req.csrfToken();
    const isEdit = Boolean(proposal);
    const actionUrl = isEdit ? `/admin/proposals/${proposal.id}/edit` : '/admin/proposals';
    const initialBlocks = isEdit ? blocksToBuilderData(parseMarkup(proposal.content_markup)) : null;
    const initPayload = {
      mode: isEdit ? 'edit' : 'new',
      proposalId: isEdit ? proposal.id : null,
      actionUrl,
      title: isEdit ? proposal.title : '',
      blocks: initialBlocks,
    };

    const addButtons = [
      ['hero', '+ Hero'],
      ['section', '+ Section'],
      ['text', '+ Text'],
      ['cta', '+ Callout'],
      ['deliverables', '+ Deliverables'],
      ['timeline', '+ Timeline'],
      ['options', '+ Options'],
      ['pricing', '+ Pricing'],
      ['agreement', '+ Agreement'],
      ['paymentplan', '+ Payment Plan'],
      ['signature', '+ Signature'],
    ]
      .map(([t, label]) => `<button type="button" class="btn btn--ghost btn--sm" data-add-block="${t}">${label}</button>`)
      .join('\n');

    const bodyHtml = `
      <div class="page-header">
        <div>
          <h1>${esc(title)}</h1>
          <div class="page-header__meta">Build your proposal with form sections or switch to Advanced Markup. Both produce the same escaped, frozen document.</div>
        </div>
        <div class="page-header__actions">
          <a href="${isEdit ? `/admin/proposals/${proposal.id}` : '/admin'}" class="btn btn--ghost">Cancel</a>
          <button type="button" id="builder-refresh-preview" class="btn btn--ghost">Refresh Preview</button>
          <button type="button" id="builder-save-btn" class="btn btn--primary">${isEdit ? 'Save Draft' : 'Create Draft'}</button>
        </div>
      </div>

      <div id="builder-error" class="alert alert--error hidden" role="alert"></div>

      <div class="card">
        <div class="field">
          <label for="proposal-title">Internal Proposal Title</label>
          <input id="proposal-title" name="title" type="text" value="${esc(isEdit ? proposal.title : '')}" placeholder="e.g. Website Redesign — Acme Corp" required>
        </div>
      </div>

      <div class="builder-layout">
        <div class="card">
          <div class="builder-tabs" role="tablist">
            <button type="button" id="tab-visual" class="builder-tab is-active" role="tab">Proposal Builder</button>
            <button type="button" id="tab-markup" class="builder-tab" role="tab">Advanced Markup</button>
          </div>

          <div id="panel-visual">
            <div id="builder-blocks" class="builder-blocks"></div>
            <div class="builder-add-bar">${addButtons}</div>
          </div>

          <div id="panel-markup" class="hidden">
            <div class="field">
              <label for="markup-textarea">ProSign Block Markup</label>
              <textarea id="markup-textarea" class="mono" rows="24">${esc(isEdit ? proposal.content_markup : '')}</textarea>
            </div>
          </div>
        </div>

        <div class="card">
          <div class="card__header">
            <h2 class="card__title">Live Preview (Server-Escaped)</h2>
          </div>
          <iframe id="builder-preview-frame" class="builder-preview-frame" sandbox="allow-same-origin" title="Proposal Live Preview"></iframe>
        </div>
      </div>

      <script id="builder-init" type="application/json">${safeJsonForScript(initPayload)}</script>
    `;

    return res.type('html').send(
      renderAdminShell({
        config,
        title,
        csrfToken: csrf,
        bodyHtml,
        scripts: ['/js/admin-builder.js'],
        flash: popFlash(req),
      })
    );
  }

  // --- Create Draft ---
  router.get('/proposals/new', (req, res) => {
    return renderBuilderPage({ req, res, title: 'New Proposal Draft' });
  });

  router.post('/proposals', requireCsrf, (req, res) => {
    const body = safeBody(req);
    try {
      const title = body.title;
      const markup =
        body.mode === 'builder'
          ? serializeBuilderToMarkup(body.blocks)
          : String(body.markup || '');
      const created = proposals.createDraft({
        title,
        markup,
        by: 'admin',
        ip: req.ip,
        userAgent: req.get('user-agent'),
      });

      const redirect = `/admin/proposals/${created.id}`;
      if (req.get('accept')?.includes('application/json') || req.get('x-requested-with') === 'XMLHttpRequest') {
        return res.status(201).json({ ok: true, id: created.id, redirect });
      }
      setFlash(req, 'success', 'Draft created.');
      return res.redirect(redirect);
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 400;
      if (req.get('accept')?.includes('application/json') || req.get('x-requested-with') === 'XMLHttpRequest') {
        return res.status(status).json({ ok: false, error: { code: err.code || 'invalid_request', message: err.message } });
      }
      setFlash(req, 'error', err.message);
      return res.redirect('/admin/proposals/new');
    }
  });

  // --- Edit Draft (Frozen after first invite -> genuine 409) ---
  router.get('/proposals/:id/edit', (req, res) => {
    const data = loadAdminProposalOrError(req, res);
    if (!data) return;
    if (data.proposal.status !== 'draft' || data.proposal.frozen_at) {
      const bodyHtml = `<div class="card">
        <h2>Proposal Frozen</h2>
        <p>This proposal is frozen after its first invite and cannot be edited. Duplicate it into a new draft to make changes.</p>
        <p><a href="/admin/proposals/${data.proposal.id}" class="btn btn--primary btn--sm">Back to Proposal</a></p>
      </div>`;
      return res
        .status(409)
        .type('html')
        .send(renderAdminShell({ config, title: 'Proposal Frozen', csrfToken: req.csrfToken(), bodyHtml }));
    }
    return renderBuilderPage({ req, res, title: `Edit Draft #${data.proposal.id}`, proposal: data.proposal });
  });

  router.post('/proposals/:id/edit', requireCsrf, (req, res) => {
    const body = safeBody(req);
    try {
      const title = body.title;
      const markup =
        body.mode === 'builder'
          ? serializeBuilderToMarkup(body.blocks)
          : String(body.markup || '');
      const updated = proposals.updateDraft(req.params.id, { title, markup });
      const redirect = `/admin/proposals/${updated.id}`;
      if (req.get('accept')?.includes('application/json') || req.get('x-requested-with') === 'XMLHttpRequest') {
        return res.json({ ok: true, id: updated.id, redirect });
      }
      setFlash(req, 'success', 'Draft saved.');
      return res.redirect(redirect);
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 400;
      if (req.get('accept')?.includes('application/json') || req.get('x-requested-with') === 'XMLHttpRequest') {
        return res.status(status).json({ ok: false, error: { code: err.code || 'invalid_request', message: err.message } });
      }
      const bodyHtml = `<div class="card">
        <h2>Could Not Save Proposal</h2>
        <p>${esc(err.message)}</p>
        <p><a href="/admin/proposals/${encodeURIComponent(req.params.id)}" class="btn btn--primary btn--sm">Back to Proposal</a></p>
      </div>`;
      return res
        .status(status)
        .type('html')
        .send(renderAdminShell({ config, title: 'Save Refused', csrfToken: req.csrfToken(), bodyHtml }));
    }
  });

  // --- Proposal Detail ---
  router.get('/proposals/:id', (req, res) => {
    const data = loadAdminProposalOrError(req, res);
    if (!data) return;
    const { proposal, signers, reviewers, auditEvents } = data;
    const csrf = req.csrfToken();

    const isDraft = proposal.status === 'draft' && !proposal.frozen_at;
    const canMarkLost = proposal.status === 'sent' || proposal.status === 'viewed';
    const isLost = proposal.status === 'lost';
    const isSigned = proposal.status === 'signed';

    const rotatedPdfUrl = req.session && req.session.rotatedPdfUrl && req.session.rotatedPdfProposalId === proposal.id
      ? req.session.rotatedPdfUrl
      : null;
    if (rotatedPdfUrl) {
      delete req.session.rotatedPdfUrl;
      delete req.session.rotatedPdfProposalId;
    }

    const verifyResult = req.session && req.session.verifyResult && req.session.verifyProposalId === proposal.id
      ? req.session.verifyResult
      : null;
    if (verifyResult) {
      delete req.session.verifyResult;
      delete req.session.verifyProposalId;
    }

    const signersHtml = signers
      .map((s) => {
        const stateText = s.signed_at
          ? `Signed ${formatDateTime(s.signed_at, config.appTimezone)}`
          : `Pending (expires ${formatDateTime(s.token_expires, config.appTimezone)})`;
        const sigLink = s.signed_at
          ? `<a href="/admin/proposals/${proposal.id}/signers/${s.id}/signature" target="_blank" class="btn btn--ghost btn--sm">View PNG</a>`
          : '';
        const remindForm =
          !s.signed_at && canRemindStatus(proposal.status)
            ? `<form method="POST" action="/admin/proposals/${proposal.id}/remind/preview">
                <input type="hidden" name="_csrf" value="${esc(csrf)}">
                <input type="hidden" name="signer_id" value="${s.id}">
                <button type="submit" class="btn btn--ghost btn--sm">Remind</button>
              </form>`
            : '';
        return `<tr>
          <td><strong>${esc(s.name)}</strong><div class="muted">${esc(s.email)}</div></td>
          <td>${esc(stateText)}</td>
          <td>${s.consent_version_id ? `<code>${esc(s.consent_version_id)}</code>` : '—'}</td>
          <td><div class="row">${sigLink}${remindForm}</div></td>
        </tr>`;
      })
      .join('\n');

    const reviewersHtml = reviewers
      .map(
        (r) => `<tr>
          <td><strong>${esc(r.name)}</strong><div class="muted">${esc(r.email)}</div></td>
          <td>${r.viewed_at ? esc(formatDateTime(r.viewed_at, config.appTimezone)) : 'Not viewed yet'}</td>
          <td>${esc(formatDateTime(r.token_expires, config.appTimezone))}</td>
        </tr>`
      )
      .join('\n');

    const auditHtml = auditEvents
      .map(
        (e) => `<tr>
          <td>${esc(formatDateTime(e.created_at, config.appTimezone))}</td>
          <td><code>${esc(e.event_type)}</code></td>
          <td>${esc(e.ip_address || '—')}</td>
          <td class="muted">${esc(e.user_agent ? e.user_agent.slice(0, 120) : '—')}</td>
          <td>${esc(formatAuditDetails(e))}</td>
        </tr>`
      )
      .join('\n');

    const lostReasonOptions = LOST_REASONS.map((r) => `<option value="${esc(r)}">${esc(r)}</option>`).join('');

    const verifyHtml = verifyResult
      ? `<div class="alert alert--${verifyResult.ok ? 'success' : 'error'}">
          <strong>Evidence Verification: ${verifyResult.ok ? 'PASSED' : 'FAILED'}</strong>
          ${verifyResult.checks
            .map(
              (c) =>
                `<div>Signer #${c.signer_id} (${esc(c.signer_name)}): HTML hash=${c.html_hash_matches ? 'OK' : 'MISMATCH'}, Signature PNG=${c.signature_hash_matches ? 'OK' : 'MISMATCH'}, HMAC=${c.hmac_matches ? 'OK' : 'MISMATCH'}</div>`
            )
            .join('')}
        </div>`
      : '';

    const executedPdfCard = isSigned
      ? `<div class="card">
          <div class="card__header">
            <h2 class="card__title">Executed PDF &amp; Evidence</h2>
            <div class="row">
              <a href="/admin/proposals/${proposal.id}/certificate" target="_blank" class="btn btn--ghost btn--sm">Audit Certificate</a>
              <a href="/admin/proposals/${proposal.id}/certificate.json" class="btn btn--ghost btn--sm">Export JSON</a>
              <form method="POST" action="/admin/proposals/${proposal.id}/verify">
                <input type="hidden" name="_csrf" value="${esc(csrf)}">
                <button type="submit" class="btn btn--ghost btn--sm">Verify Evidence HMAC</button>
              </form>
              <form method="POST" action="/admin/proposals/${proposal.id}/signed-pdf-token" data-confirm="Rotate executed PDF link? The previous URL will immediately stop working (404).">
                <input type="hidden" name="_csrf" value="${esc(csrf)}">
                <button type="submit" class="btn btn--ghost btn--sm">Rotate Executed PDF Link</button>
              </form>
            </div>
          </div>
          ${verifyHtml}
          <p class="muted">The executed PDF link is stored as a one-way SHA-256 hash. Rotate it to generate a fresh link and invalidate any previously forwarded link.</p>
          ${rotatedPdfUrl ? `<div class="alert alert--success"><strong>New Executed PDF Link (copy now — shown once):</strong><div class="copy-box">${esc(rotatedPdfUrl)}</div></div>` : ''}
          ${proposal.frozen_html_sha256 ? `<p class="muted"><strong>Frozen HTML SHA-256:</strong> <code>${esc(proposal.frozen_html_sha256)}</code></p>` : ''}
          ${proposal.evidence_hmac ? `<p class="muted"><strong>Primary Evidence HMAC:</strong> <code>${esc(proposal.evidence_hmac)}</code></p>` : ''}
        </div>`
      : '';

    const bodyHtml = `
      <div class="page-header">
        <div>
          <h1>${esc(proposal.title)}</h1>
          <div class="page-header__meta">
            ${statusBadge(proposal.status)}
            · Client: <strong>${esc(proposal.client_name || '—')}</strong>
            · ${isSigned ? 'Selected Total' : 'Amount'}: <strong>${
              isSigned && proposals.selectedAmountCentsForProposal(proposal.id) !== null
                ? esc(formatCents(proposals.selectedAmountCentsForProposal(proposal.id)))
                : proposal.amount_cents !== null
                  ? esc(formatCents(proposal.amount_cents))
                  : '—'
            }</strong>
            ${
              isSigned && proposal.amount_cents !== null
                ? `· Headline: <strong>${esc(formatCents(proposal.amount_cents))}</strong>`
                : ''
            }
            ${proposal.frozen_at ? `· Frozen: ${esc(formatDateTime(proposal.frozen_at, config.appTimezone))}` : ''}
          </div>
        </div>
        <div class="page-header__actions">
          <a href="/admin/proposals/${proposal.id}/preview" target="_blank" class="btn btn--ghost btn--sm">Preview</a>
          ${isDraft ? `<a href="/admin/proposals/${proposal.id}/edit" class="btn btn--primary btn--sm">Edit Draft</a>` : ''}
          <form method="POST" action="/admin/proposals/${proposal.id}/duplicate">
            <input type="hidden" name="_csrf" value="${esc(csrf)}">
            <button type="submit" class="btn btn--ghost btn--sm">Duplicate to Draft</button>
          </form>
          ${
            isLost
              ? `<form method="POST" action="/admin/proposals/${proposal.id}/reopen">
                  <input type="hidden" name="_csrf" value="${esc(csrf)}">
                  <button type="submit" class="btn btn--primary btn--sm">Reopen Proposal</button>
                </form>`
              : ''
          }
        </div>
      </div>

      ${
        isLost
          ? `<div class="alert alert--warn">
              <strong>Marked Lost</strong> (${esc(proposal.lost_reason || 'other')}) on ${esc(formatDateTime(proposal.lost_at, config.appTimezone))}${proposal.lost_note ? ` — ${esc(proposal.lost_note)}` : ''}.
              A signer with an active link can still sign, which will clear the lost state.
            </div>`
          : ''
      }

      ${executedPdfCard}

      <div class="grid-2">
        <div class="card">
          <div class="card__header"><h2 class="card__title">Signers</h2></div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>Signer</th><th>Status</th><th>Consent</th><th>Actions</th></tr></thead>
              <tbody>
                ${signersHtml || '<tr><td colspan="4" class="muted">No signers invited yet.</td></tr>'}
              </tbody>
            </table>
          </div>
          ${
            canInviteStatus(proposal.status)
              ? `<hr>
                <form method="POST" action="/admin/proposals/${proposal.id}/signers" class="stack">
                  <input type="hidden" name="_csrf" value="${esc(csrf)}">
                  <h3 class="card__title">Add Signer &amp; Send Invite</h3>
                  <p class="muted">Sending the first invite freezes the proposal HTML so it cannot be edited afterward.</p>
                  <div class="field"><label for="signer-name">Full Legal Name</label><input id="signer-name" name="name" type="text" required></div>
                  <div class="field"><label for="signer-email">Email Address</label><input id="signer-email" name="email" type="email" required></div>
                  <button type="submit" class="btn btn--primary btn--sm">Send Personal Invite</button>
                </form>`
              : '<p class="muted">Invites are disabled in this proposal status.</p>'
          }
        </div>

        <div class="card">
          <div class="card__header"><h2 class="card__title">Read-Only Reviewers</h2></div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>Reviewer</th><th>Viewed</th><th>Expires</th></tr></thead>
              <tbody>
                ${reviewersHtml || '<tr><td colspan="3" class="muted">No read-only review links sent.</td></tr>'}
              </tbody>
            </table>
          </div>
          <hr>
          <form method="POST" action="/admin/proposals/${proposal.id}/reviewers" class="stack">
            <input type="hidden" name="_csrf" value="${esc(csrf)}">
            <h3 class="card__title">Send Read-Only Review Link</h3>
            <p class="muted">Reviewers can read the proposal but cannot select options or sign.</p>
            <div class="field"><label for="reviewer-name">Name</label><input id="reviewer-name" name="name" type="text" required></div>
            <div class="field"><label for="reviewer-email">Email</label><input id="reviewer-email" name="email" type="email" required></div>
            <button type="submit" class="btn btn--ghost btn--sm">Send Review Link</button>
          </form>
        </div>
      </div>

      ${
        canMarkLost
          ? `<div class="card">
              <div class="card__header"><h2 class="card__title">Mark Proposal Lost</h2></div>
              <form method="POST" action="/admin/proposals/${proposal.id}/lost" class="stack">
                <input type="hidden" name="_csrf" value="${esc(csrf)}">
                <div class="row">
                  <div class="field">
                    <label for="lost-reason">Reason</label>
                    <select id="lost-reason" name="reason">${lostReasonOptions}</select>
                  </div>
                  <div class="field">
                    <label for="lost-note">Note (optional)</label>
                    <input id="lost-note" name="note" type="text" maxlength="2000" placeholder="Optional context">
                  </div>
                </div>
                <div><button type="submit" class="btn btn--ghost btn--sm">Mark Lost (No Email Sent)</button></div>
              </form>
            </div>`
          : ''
      }

      <div class="card">
        <div class="card__header">
          <h2 class="card__title">Audit Log</h2>
          <a href="/admin/proposals/${proposal.id}/certificate.json" class="btn btn--ghost btn--sm">Export Audit JSON</a>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>Time</th><th>Event</th><th>IP</th><th>User-Agent</th><th>Details</th></tr></thead>
            <tbody>
              ${auditHtml || '<tr><td colspan="5" class="muted">No audit events recorded.</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>

      ${
        isDraft
          ? `<div class="card card--danger">
              <div class="card__header"><h2 class="card__title">Delete Draft</h2></div>
              <p class="muted">Only unsent drafts can be deleted. Sent, viewed, and signed records are retained for audit integrity.</p>
              <form method="POST" action="/admin/proposals/${proposal.id}/delete" data-confirm="Permanently delete this draft?">
                <input type="hidden" name="_csrf" value="${esc(csrf)}">
                <button type="submit" class="btn btn--danger btn--sm">Delete Draft</button>
              </form>
            </div>`
          : ''
      }
    `;

    return res.type('html').send(
      renderAdminShell({
        config,
        title: proposal.title,
        csrfToken: csrf,
        bodyHtml,
        scripts: ['/js/admin-list.js'],
        flash: popFlash(req),
      })
    );
  });

  // --- Printable & JSON Audit Certificate ---
  router.get('/proposals/:id/certificate', (req, res) => {
    const data = loadAdminProposalOrError(req, res);
    if (!data) return;
    const { proposal, signers, auditEvents } = data;
    const verify = proposals.verifyProposalEvidence(proposal.id);

    const signerRows = signers
      .filter((s) => Boolean(s.signed_at))
      .sort((a, b) => String(a.signed_at || '').localeCompare(String(b.signed_at || '')) || a.id - b.id)
      .map(
        (s) => `<tr>
          <td><strong>${esc(s.signed_name || s.name)}</strong><div class="muted">${esc(s.email)}</div></td>
          <td>${esc(s.signed_at)}</td>
          <td><code>${esc(s.consent_version_id || '—')}</code></td>
          <td><code class="copy-box">${esc(s.evidence_hmac || '—')}</code></td>
        </tr>`
      )
      .join('\n');

    const auditRows = auditEvents
      .map(
        (e) => `<tr>
          <td>${esc(e.created_at)}</td>
          <td><code>${esc(e.event_type)}</code></td>
          <td>${esc(e.ip_address || '—')}</td>
          <td>${esc(e.user_agent || '—')}</td>
          <td>${esc(formatAuditDetails(e))}</td>
        </tr>`
      )
      .join('\n');

    const bodyHtml = `
      <div class="page-header">
        <div>
          <h1>Execution &amp; Audit Certificate</h1>
          <div class="page-header__meta">Proposal #${proposal.id} — ${esc(proposal.title)} (${esc(config.orgName)})</div>
        </div>
        <div class="page-header__actions">
          <button type="button" class="btn btn--primary btn--sm" data-print-btn>Print Certificate</button>
          <a href="/admin/proposals/${proposal.id}/certificate.json" class="btn btn--ghost btn--sm">Download JSON</a>
          <a href="/admin/proposals/${proposal.id}" class="btn btn--ghost btn--sm">Back to Proposal</a>
        </div>
      </div>

      <div class="card stack">
        <div><strong>Status:</strong> ${statusBadge(proposal.status)}</div>
        <div><strong>Client:</strong> ${esc(proposal.client_name || '—')}</div>
        <div><strong>Frozen At (UTC):</strong> ${esc(proposal.frozen_at || '—')}</div>
        <div><strong>Frozen HTML SHA-256:</strong> <code>${esc(proposal.frozen_html_sha256 || '—')}</code></div>
        <div><strong>Frozen Consent Version:</strong> <code>${esc(proposal.frozen_consent_version_id || '—')}</code></div>
        <div><strong>Frozen Consent SHA-256:</strong> <code>${esc(proposal.frozen_consent_sha256 || '—')}</code></div>
        <div><strong>Cryptographic Evidence Verification:</strong> ${verify.ok ? '<strong>PASSED</strong>' : '<strong>UNVERIFIED / NO SIGNATURES</strong>'}</div>
      </div>

      <div class="card">
        <h2 class="card__title">Signatures</h2>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>Signer</th><th>Signed At (UTC)</th><th>Consent Version</th><th>Evidence HMAC-SHA256</th></tr></thead>
            <tbody>${signerRows || '<tr><td colspan="4" class="muted">No signatures recorded yet.</td></tr>'}</tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <h2 class="card__title">Chronological Audit Trail (UTC)</h2>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>Timestamp (UTC)</th><th>Event</th><th>IP Address</th><th>User-Agent</th><th>Details</th></tr></thead>
            <tbody>${auditRows}</tbody>
          </table>
        </div>
      </div>
    `;

    return res.type('html').send(
      renderAdminShell({
        config,
        title: `Audit Certificate #${proposal.id}`,
        csrfToken: req.csrfToken(),
        bodyHtml,
        scripts: ['/js/admin-list.js'],
      })
    );
  });

  router.get('/proposals/:id/certificate.json', (req, res) => {
    const data = loadAdminProposalOrError(req, res, { json: true });
    if (!data) return;
    const { proposal, signers, auditEvents } = data;
    const verify = proposals.verifyProposalEvidence(proposal.id);

    const payload = {
      exported_at: new Date().toISOString(),
      organization: config.orgName,
      proposal: {
        id: proposal.id,
        title: proposal.title,
        client_name: proposal.client_name,
        amount_cents: proposal.amount_cents,
        status: proposal.status,
        created_at: proposal.created_at,
        frozen_at: proposal.frozen_at,
        frozen_html_sha256: proposal.frozen_html_sha256,
        frozen_consent_version_id: proposal.frozen_consent_version_id,
        frozen_consent_sha256: proposal.frozen_consent_sha256,
        evidence_hmac: proposal.evidence_hmac,
      },
      evidence_verification: verify,
      signers: signers.map((s) => ({
        id: s.id,
        name: s.name,
        email: s.email,
        signed_at: s.signed_at,
        signed_name: s.signed_name,
        signature_sha256: s.signature_sha256,
        selected_options: safeJsonParse(s.selected_options_json, []),
        payment_plan: safeJsonParse(s.payment_plan_json, null),
        consent_electronic: Boolean(s.consent_electronic),
        consent_intent: Boolean(s.consent_intent),
        consent_version_id: s.consent_version_id,
        consent_sha256: s.consent_sha256,
        evidence_hmac: s.evidence_hmac,
      })),
      audit_events: auditEvents.map((e) => ({
        id: e.id,
        signer_id: e.signer_id,
        event_type: e.event_type,
        ip_address: e.ip_address,
        user_agent: e.user_agent,
        metadata: safeJsonParse(e.metadata_json, null),
        created_at: e.created_at,
      })),
    };

    res.set('Content-Disposition', `attachment; filename="prosign-certificate-${proposal.id}.json"`);
    res.set('Cache-Control', 'private, no-store');
    return res.json(payload);
  });

  // --- Admin Actions ---
  router.post('/proposals/:id/signers', requireCsrf, async (req, res) => {
    const body = safeBody(req);
    try {
      await inviter.addSignerAndInvite(req.params.id, {
        name: body.name,
        email: body.email,
        ip: req.ip,
        userAgent: req.get('user-agent'),
      });
      setFlash(req, 'success', 'Personal invite sent and proposal frozen.');
      return res.redirect(`/admin/proposals/${encodeURIComponent(req.params.id)}`);
    } catch (err) {
      setFlash(req, 'error', err.message);
      return res.redirect(`/admin/proposals/${encodeURIComponent(req.params.id)}`);
    }
  });

  router.post('/proposals/:id/remind/preview', requireCsrf, (req, res) => {
    const body = safeBody(req);
    try {
      const preview = inviter.createRemindPreview(req.params.id, {
        signerId: body.signer_id || null,
        source: 'admin',
      });
      const csrf = req.csrfToken();
      const bodyHtml = `
        <div class="page-header">
          <div>
            <h1>Confirm Reminder Email</h1>
            <div class="page-header__meta">Review the recipient and subject before sending. Sending rotates the signing link and invalidates the previous link.</div>
          </div>
        </div>
        <div class="card stack">
          <div><strong>Proposal:</strong> ${esc(preview.proposal_title)}</div>
          <div><strong>Signer:</strong> ${esc(preview.signer_name)} (${esc(preview.signer_email)})</div>
          <div><strong>Subject:</strong> ${esc(preview.subject)}</div>
          <div><strong>Last Sent:</strong> ${esc(formatDateTime(preview.last_send, config.appTimezone))}</div>
          <div class="muted">Confirmation token expires at ${esc(formatDateTime(preview.confirm_expires_at, config.appTimezone))} (5 minutes, one-time use).</div>
          <div class="row">
            <form method="POST" action="/admin/proposals/${preview.proposal_id}/remind/confirm">
              <input type="hidden" name="_csrf" value="${esc(csrf)}">
              <input type="hidden" name="confirm_token" value="${esc(preview.confirm_token)}">
              <input type="hidden" name="signer_id" value="${preview.signer_id}">
              <button type="submit" class="btn btn--primary">Confirm &amp; Send Reminder</button>
            </form>
            <a href="/admin/proposals/${preview.proposal_id}" class="btn btn--ghost">Cancel</a>
          </div>
        </div>
      `;
      return res.type('html').send(
        renderAdminShell({ config, title: 'Confirm Reminder', csrfToken: csrf, bodyHtml })
      );
    } catch (err) {
      setFlash(req, 'error', err.message);
      return res.redirect(`/admin/proposals/${encodeURIComponent(req.params.id)}`);
    }
  });

  router.post('/proposals/:id/remind/confirm', requireCsrf, async (req, res) => {
    const body = safeBody(req);
    try {
      await inviter.confirmAndSendRemind(req.params.id, {
        confirmToken: body.confirm_token,
        signerId: body.signer_id || null,
        ip: req.ip,
        userAgent: req.get('user-agent'),
      });
      setFlash(req, 'success', 'Reminder sent. The previous invite link has been invalidated.');
      return res.redirect(`/admin/proposals/${encodeURIComponent(req.params.id)}`);
    } catch (err) {
      setFlash(req, 'error', err.message);
      return res.redirect(`/admin/proposals/${encodeURIComponent(req.params.id)}`);
    }
  });

  router.post('/proposals/:id/reviewers', requireCsrf, async (req, res) => {
    const body = safeBody(req);
    try {
      await reviewer.createAndSendReviewLink(req.params.id, {
        name: body.name,
        email: body.email,
        ip: req.ip,
        userAgent: req.get('user-agent'),
      });
      setFlash(req, 'success', 'Read-only review link sent.');
      return res.redirect(`/admin/proposals/${encodeURIComponent(req.params.id)}`);
    } catch (err) {
      setFlash(req, 'error', err.message);
      return res.redirect(`/admin/proposals/${encodeURIComponent(req.params.id)}`);
    }
  });

  router.post('/proposals/:id/lost', requireCsrf, (req, res) => {
    const body = safeBody(req);
    try {
      proposals.markLost(req.params.id, {
        reason: body.reason,
        note: body.note,
        by: 'admin',
        ip: req.ip,
        userAgent: req.get('user-agent'),
      });
      setFlash(req, 'success', 'Proposal marked lost.');
      return res.redirect(`/admin/proposals/${encodeURIComponent(req.params.id)}`);
    } catch (err) {
      setFlash(req, 'error', err.message);
      return res.redirect(`/admin/proposals/${encodeURIComponent(req.params.id)}`);
    }
  });

  router.post('/proposals/:id/reopen', requireCsrf, (req, res) => {
    try {
      proposals.reopenProposal(req.params.id, {
        by: 'admin',
        ip: req.ip,
        userAgent: req.get('user-agent'),
      });
      setFlash(req, 'success', 'Proposal reopened.');
      return res.redirect(`/admin/proposals/${encodeURIComponent(req.params.id)}`);
    } catch (err) {
      setFlash(req, 'error', err.message);
      return res.redirect(`/admin/proposals/${encodeURIComponent(req.params.id)}`);
    }
  });

  router.post('/proposals/:id/duplicate', requireCsrf, (req, res) => {
    try {
      const dup = proposals.duplicateProposal(req.params.id, {
        by: 'admin',
        ip: req.ip,
        userAgent: req.get('user-agent'),
      });
      setFlash(req, 'success', `Duplicated into draft #${dup.id}.`);
      return res.redirect(`/admin/proposals/${dup.id}/edit`);
    } catch (err) {
      setFlash(req, 'error', err.message);
      return res.redirect(`/admin/proposals/${encodeURIComponent(req.params.id)}`);
    }
  });

  router.post('/proposals/:id/signed-pdf-token', requireCsrf, (req, res) => {
    try {
      const rawToken = pdf.rotateSignedPdfToken(req.params.id, {
        ip: req.ip,
        userAgent: req.get('user-agent'),
      });
      const url = `${config.appUrl}/signed-pdf/${rawToken}`;
      req.session.rotatedPdfUrl = url;
      req.session.rotatedPdfProposalId = Number(req.params.id);
      if (req.get('accept')?.includes('application/json')) {
        return res.json({ ok: true, signed_pdf_url: url, token: rawToken });
      }
      setFlash(req, 'success', 'Executed PDF link rotated. The previous link now returns 404.');
      return res.redirect(`/admin/proposals/${encodeURIComponent(req.params.id)}`);
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 400;
      if (req.get('accept')?.includes('application/json')) {
        return res.status(status).json({ error: { code: err.code || 'error', message: err.message } });
      }
      setFlash(req, 'error', err.message);
      return res.redirect(`/admin/proposals/${encodeURIComponent(req.params.id)}`);
    }
  });

  router.post('/proposals/:id/verify', requireCsrf, (req, res) => {
    try {
      const result = proposals.verifyProposalEvidence(req.params.id);
      req.session.verifyResult = result;
      req.session.verifyProposalId = Number(req.params.id);
      return res.redirect(`/admin/proposals/${encodeURIComponent(req.params.id)}`);
    } catch (err) {
      setFlash(req, 'error', err.message);
      return res.redirect(`/admin/proposals/${encodeURIComponent(req.params.id)}`);
    }
  });

  router.post('/proposals/:id/delete', requireCsrf, (req, res) => {
    try {
      proposals.deleteDraft(req.params.id);
      if (req.get('accept')?.includes('application/json')) {
        return res.json({ ok: true, deleted: true });
      }
      setFlash(req, 'success', 'Draft deleted.');
      return res.redirect('/admin');
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 400;
      if (req.get('accept')?.includes('application/json')) {
        return res.status(status).json({ error: { code: err.code || 'invalid_transition', message: err.message } });
      }
      const bodyHtml = `<div class="card">
        <h2>Cannot Delete Proposal</h2>
        <p>${esc(err.message)}</p>
        <p><a href="/admin/proposals/${encodeURIComponent(req.params.id)}" class="btn btn--primary btn--sm">Back to Proposal</a></p>
      </div>`;
      return res
        .status(status)
        .type('html')
        .send(renderAdminShell({ config, title: 'Delete Refused', csrfToken: req.csrfToken(), bodyHtml }));
    }
  });

  router.get('/proposals/:id/preview', (req, res) => {
    const data = loadAdminProposalOrError(req, res);
    if (!data) return;
    const { proposal, signers } = data;
    const signedSigners = signers.filter((s) => Boolean(s.signed_at));
    const isSigned = signedSigners.length > 0;
    const bodyHtml = isSigned
      ? buildStaticSignedBody({ proposal, signedSigners, storage, consent, includeImages: true })
      : proposal.content_html;
    const pdfBtn = pdf.isAvailable()
      ? `<button type="button" class="btn btn--ghost btn--sm" data-pdf-download data-pdf-url="/admin/proposals/${proposal.id}/pdf">Download PDF</button>`
      : '';

    const html = buildProposalShellHtml({
      config,
      title: proposal.title,
      bodyHtml,
      baseAmountCents: proposal.amount_cents || 0,
      signedView: isSigned,
      topbarActions: `<button type="button" class="btn btn--ghost btn--sm" data-print-btn>Print</button>${pdfBtn}`,
      pdfEndpoint: `/admin/proposals/${proposal.id}/pdf`,
      csrfToken: req.csrfToken(),
      stampDate: docStampDate(proposal),
    });
    return res.type('html').send(html);
  });

  const handleAdminPdf = async (req, res) => {
    const data = loadAdminProposalOrError(req, res, { json: true });
    if (!data) return;
    const { proposal, signers } = data;
    const signedSigners = signers.filter((s) => Boolean(s.signed_at));
    const isSigned = signedSigners.length > 0;

    const staticBody = isSigned
      ? buildStaticSignedBody({ proposal, signedSigners, storage, consent, includeImages: true })
      : renderStaticProposalBody(proposal.content_html, { forPdf: true, signed: false });

    const fullHtml = buildProposalShellHtml({
      config,
      title: proposal.title,
      bodyHtml: staticBody,
      pdfAttr: ' data-pdf="true"',
      signedView: isSigned,
      stampDate: docStampDate(proposal),
    });

    try {
      const buf = await pdf.renderHtmlToPdf(fullHtml, { localOrigin: getLocalOrigin(req, config) });
      setPdfDownloadHeaders(res, pdfFilename(proposal.title));
      return res.send(buf);
    } catch (err) {
      if (err.code === 'pdf_unavailable') {
        return res.status(503).json({ error: { code: 'pdf_unavailable', message: err.message } });
      }
      return res.status(500).json({ error: { code: 'pdf_error', message: 'Failed to generate PDF.' } });
    }
  };

  router.get('/proposals/:id/pdf', handleAdminPdf);
  router.post('/proposals/:id/pdf', requireCsrf, handleAdminPdf);

  router.get('/proposals/:id/signers/:signerId/signature', (req, res) => {
    const pid = Number.parseInt(String(req.params.id), 10);
    const sid = Number.parseInt(String(req.params.signerId), 10);
    if (!Number.isInteger(pid) || !Number.isInteger(sid)) {
      return res.status(400).type('text/plain').send('Invalid ID.');
    }
    const row = db
      .prepare('SELECT signature_storage_key FROM signers WHERE id = ? AND proposal_id = ?')
      .get(sid, pid);
    if (!row || !row.signature_storage_key) {
      return res.status(404).type('text/plain').send('Signature not found.');
    }
    const buf = storage.getBuffer(row.signature_storage_key);
    if (!buf) return res.status(404).type('text/plain').send('Signature file missing.');
    res.set('Content-Type', 'image/png');
    res.set('Cache-Control', 'private, no-store');
    return res.send(buf);
  });

  return router;
}

module.exports = { createAdminRouter, buildProposalShellHtml };
