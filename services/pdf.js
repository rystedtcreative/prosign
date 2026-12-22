'use strict';

const fs = require('node:fs');
const { ApiError } = require('./api-error');
const { randomToken, hashToken, isValidHexToken } = require('./hash');
const { isPdfBuffer } = require('./storage');
const { parseId } = require('./proposals');
const { withTransaction } = require('../db/database');

function isSnapChromeBinary(binPath) {
  if (!binPath || typeof binPath !== 'string') return false;
  if (binPath.includes('/snap/')) return true;
  try {
    const stat = fs.statSync(binPath);
    if (stat.isFile() && stat.size < 8192) {
      const content = fs.readFileSync(binPath, 'utf8');
      if (/\/snap\/bin\/chromium|snap install chromium/i.test(content)) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function resolveChromePath(configuredPath) {
  const candidate = String(configuredPath || '').trim();
  if (!candidate) return null;
  if (!fs.existsSync(candidate)) return null;
  if (isSnapChromeBinary(candidate)) return null;
  return candidate;
}

function pdfFilename(title) {
  const normalized = String(title || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\w\s-]/g, ' ')
    .trim()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80);
  return `${normalized || 'proposal'}.pdf`;
}

function setPdfDownloadHeaders(res, filename) {
  const safe = filename || 'proposal.pdf';
  const ascii = safe.replace(/[^\x20-\x7e]/g, '').replace(/"/g, '');
  res.set('Content-Type', 'application/pdf');
  res.set(
    'Content-Disposition',
    `attachment; filename="${ascii || 'proposal.pdf'}"; filename*=UTF-8''${encodeURIComponent(safe)}`
  );
  res.set('Cache-Control', 'private, no-store');
  res.set('X-Robots-Tag', 'noindex, nofollow');
}

function absolutizeLocalUrls(html, origin) {
  const base = String(origin || '').replace(/\/+$/, '');
  if (!base) return String(html || '');
  return String(html || '').replace(
    /(\b(?:href|src)=["'])(\/(?!\/)[^"']*)(["'])/gi,
    `$1${base}$2$3`
  );
}

class PdfService {
  constructor({ db, config, storage, proposals, rendererFn }) {
    this.db = db;
    this.config = config;
    this.storage = storage;
    this.proposals = proposals;
    // Injectable HTML->PDF renderer for testing without Chrome
    this.customRenderer = rendererFn || null;
  }

  isAvailable() {
    if (this.customRenderer) return true;
    return Boolean(resolveChromePath(this.config.chromePath));
  }

  async renderHtmlToPdf(fullHtml, { localOrigin } = {}) {
    if (this.customRenderer) {
      const buf = await this.customRenderer(fullHtml, { localOrigin });
      if (!isPdfBuffer(buf)) {
        throw new Error('PDF renderer did not produce a valid PDF buffer.');
      }
      return buf;
    }

    const executablePath = resolveChromePath(this.config.chromePath);
    if (!executablePath) {
      const err = new Error('Server-side PDF generation is not enabled (set CHROME_PATH to a non-Snap Chrome/Chromium binary).');
      err.code = 'pdf_unavailable';
      throw err;
    }

    const puppeteer = require('puppeteer-core');
    const prepared = absolutizeLocalUrls(fullHtml, localOrigin || `http://127.0.0.1:${this.config.port}`);

    let browser;
    try {
      browser = await puppeteer.launch({
        executablePath,
        headless: true,
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--font-render-hinting=none',
        ],
      });
      const page = await browser.newPage();
      await page.setViewport({ width: 1280, height: 1600, deviceScaleFactor: 1 });
      await page.setContent(prepared, { waitUntil: 'networkidle0', timeout: 60000 });
      await page.evaluate(() => {
        document.documentElement.setAttribute('data-pdf', 'true');
        document.querySelectorAll('.fade-up').forEach((el) => el.classList.add('is-visible'));
        return document.fonts ? document.fonts.ready : Promise.resolve();
      });
      const pdfBytes = await page.pdf({
        format: 'Letter',
        printBackground: true,
        margin: { top: '0.4in', right: '0.4in', bottom: '0.4in', left: '0.4in' },
        displayHeaderFooter: false,
      });
      const buf = Buffer.from(pdfBytes);
      if (!isPdfBuffer(buf)) {
        throw new Error('Chrome did not emit a valid PDF header.');
      }
      return buf;
    } finally {
      if (browser) {
        await browser.close().catch(() => {});
      }
    }
  }

  /**
   * Ensures a signed proposal has a hashed executed-PDF link token.
   * Returns rawToken only when freshly minted (otherwise returns null because old raw token is not stored).
   */
  mintSignedPdfTokenIfMissing(proposalId) {
    const pid = parseId(proposalId);
    const existing = this.db
      .prepare('SELECT id, status, signed_pdf_token_hash FROM proposals WHERE id = ?')
      .get(pid);
    if (!existing || existing.status !== 'signed') return null;
    if (existing.signed_pdf_token_hash) return null;

    const rawToken = randomToken(32);
    const tokenHash = hashToken(rawToken);
    this.db
      .prepare('UPDATE proposals SET signed_pdf_token_hash = ? WHERE id = ?')
      .run(tokenHash, pid);
    return rawToken;
  }

  /**
   * Rotates the executed PDF link for a signed proposal.
   * Previous URL immediately starts returning 404. Returns the new raw token once.
   */
  rotateSignedPdfToken(proposalId, { ip = null, userAgent = null } = {}) {
    const pid = parseId(proposalId);
    const rawToken = randomToken(32);
    const tokenHash = hashToken(rawToken);

    withTransaction(this.db, () => {
      const proposal = this.db
        .prepare('SELECT id, status FROM proposals WHERE id = ?')
        .get(pid);
      if (!proposal) {
        throw new ApiError('not_found', 'Proposal not found.', 404);
      }
      if (proposal.status !== 'signed') {
        throw new ApiError(
          'invalid_transition',
          'Executed PDF links are only available for signed proposals.',
          409
        );
      }

      this.db
        .prepare(
          `UPDATE proposals
           SET signed_pdf_token_hash = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           WHERE id = ?`
        )
        .run(tokenHash, pid);

      this.proposals.logAudit({
        proposalId: pid,
        eventType: 'signed_pdf_token_rotated',
        ip,
        userAgent,
        metadata: { rotated: true },
      });
    });

    console.info(`[prosign] signed_pdf_token_rotated proposal_id=${pid}`);
    return rawToken;
  }

  invalidateCachedSignedPdf(proposalId) {
    const cacheKey = `signed-pdf/${proposalId}/signed.pdf`;
    this.storage.deleteKey(cacheKey);
    this.db
      .prepare('UPDATE proposals SET signed_pdf_cache_key = NULL WHERE id = ?')
      .run(proposalId);
  }

  /**
   * Looks up a signed proposal by raw executed-PDF token (hashed lookup),
   * returns cached PDF or renders and caches it.
   */
  async getOrRenderSignedPdfByToken(rawToken, buildHtmlFn, { localOrigin } = {}) {
    if (!isValidHexToken(rawToken, 64)) {
      return null;
    }
    const tokenHash = hashToken(rawToken);
    const proposal = this.db
      .prepare('SELECT * FROM proposals WHERE signed_pdf_token_hash = ? AND status = \'signed\'')
      .get(tokenHash);
    if (!proposal) {
      return null;
    }

    const cacheKey = proposal.signed_pdf_cache_key || `signed-pdf/${proposal.id}/signed.pdf`;
    const cached = this.storage.getBuffer(cacheKey);
    if (cached && isPdfBuffer(cached)) {
      return { proposal, buffer: cached, filename: pdfFilename(proposal.title), fromCache: true };
    }

    const html = buildHtmlFn(proposal);
    const buffer = await this.renderHtmlToPdf(html, { localOrigin });
    this.storage.putBuffer(cacheKey, buffer);
    this.db
      .prepare('UPDATE proposals SET signed_pdf_cache_key = ? WHERE id = ?')
      .run(cacheKey, proposal.id);

    return { proposal, buffer, filename: pdfFilename(proposal.title), fromCache: false };
  }
}

module.exports = {
  isSnapChromeBinary,
  resolveChromePath,
  pdfFilename,
  setPdfDownloadHeaders,
  absolutizeLocalUrls,
  PdfService,
};
