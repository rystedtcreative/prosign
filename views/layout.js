'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { esc } = require('../services/renderer');

const VIEWS_DIR = __dirname;
const templateCache = new Map();

function loadTemplate(name) {
  if (!templateCache.has(name)) {
    templateCache.set(name, fs.readFileSync(path.join(VIEWS_DIR, name), 'utf8'));
  }
  return templateCache.get(name);
}

function renderTemplate(name, vars = {}) {
  let html = loadTemplate(name);
  for (const [key, val] of Object.entries(vars)) {
    html = html.split(`{{${key}}}`).join(val === undefined || val === null ? '' : String(val));
  }
  return html;
}

function formatDateTime(iso, timezone = 'UTC') {
  if (!iso) return '—';
  try {
    const dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) return String(iso);
    return new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      timeZoneName: 'short',
    }).format(dt);
  } catch {
    return String(iso);
  }
}

function safeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
}

function statusBadge(status) {
  const s = String(status || 'draft').toLowerCase();
  const safe = esc(s);
  return `<span class="badge badge--${safe}">${safe}</span>`;
}

function brandMarkHtml(config) {
  const org = esc(config.orgName);
  return `<span class="brand-mark">
    <img src="/brand/logo" alt="" class="brand-mark__logo">
    <span class="brand-mark__name">${org}</span>
  </span>`;
}

function renderAdminShell({ config, title, csrfToken, bodyHtml, scripts = [], flash = null, showCapturedMail = null }) {
  const capturedMailVisible =
    showCapturedMail === null ? Boolean(config && config.mailMode === 'capture' && !config.isProd) : Boolean(showCapturedMail);
  const flashHtml = flash
    ? `<div class="alert alert--${esc(flash.type || 'info')}" role="status">${esc(flash.message)}</div>`
    : '';
  const scriptTags = scripts
    .map((src) => `<script src="${esc(src)}" defer></script>`)
    .join('\n  ');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow">
  <title>${esc(title)} — ${esc(config.orgName)}</title>
  <link rel="stylesheet" href="/brand/theme.css">
  <link rel="stylesheet" href="/css/admin.css">
</head>
<body class="admin-body" data-csrf="${esc(csrfToken || '')}">
  <header class="admin-topbar">
    <div class="admin-topbar__inner">
      <a href="/admin" class="admin-topbar__brand">${brandMarkHtml(config)}</a>
      <nav class="admin-nav" aria-label="Admin navigation">
        <a href="/admin" class="admin-nav__link">Proposals</a>
        <a href="/admin/proposals/new" class="btn btn--primary btn--sm">New Proposal</a>
        ${capturedMailVisible ? '<a href="/admin/captured-mail" class="admin-nav__link">Captured Mail</a>' : ''}
        <a href="/admin/totp-setup" class="admin-nav__link">2FA</a>
        <form method="POST" action="/admin/logout" class="admin-nav__logout">
          <input type="hidden" name="_csrf" value="${esc(csrfToken || '')}">
          <button type="submit" class="btn btn--ghost btn--sm">Sign Out</button>
        </form>
      </nav>
    </div>
  </header>
  <main class="admin-main">
    ${flashHtml}
    ${bodyHtml}
  </main>
  ${scriptTags}
</body>
</html>`;
}

module.exports = {
  renderTemplate,
  formatDateTime,
  safeJsonForScript,
  statusBadge,
  brandMarkHtml,
  renderAdminShell,
};
