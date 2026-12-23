'use strict';

const express = require('express');
const { hashToken, isValidHexToken } = require('../services/hash');
const { esc, renderStaticProposalBody } = require('../services/renderer');
const { renderTemplate } = require('../views/layout');
const { renderErrorPage, docStampDate, buildStaticSignedBody } = require('./sign');

function createReviewRouter({ db, config, proposals, storage, consent }) {
  const router = express.Router();

  router.get('/:token', (req, res) => {
    const rawToken = req.params.token;
    if (!isValidHexToken(rawToken, 64)) {
      const page = renderErrorPage(config, {
        status: 404,
        heading: 'Review Link Not Found',
        body: 'This review link is invalid.',
      });
      return res.status(page.status).type('html').send(page.html);
    }

    const tokenHash = hashToken(rawToken);
    const reviewer = db
      .prepare('SELECT * FROM reviewers WHERE review_token_hash = ?')
      .get(tokenHash);
    if (!reviewer) {
      const page = renderErrorPage(config, {
        status: 404,
        heading: 'Review Link Not Found',
        body: 'This review link is invalid.',
      });
      return res.status(page.status).type('html').send(page.html);
    }

    const nowIso = new Date().toISOString();
    if (Date.parse(reviewer.token_expires) <= Date.parse(nowIso)) {
      const page = renderErrorPage(config, {
        status: 410,
        heading: 'Review Link Expired',
        body: 'This read-only review link has expired. Ask the sender for a new review link.',
        iconName: 'clock',
      });
      return res.status(page.status).type('html').send(page.html);
    }

    const proposal = db.prepare('SELECT * FROM proposals WHERE id = ?').get(reviewer.proposal_id);
    if (!proposal) {
      const page = renderErrorPage(config, {
        status: 404,
        heading: 'Proposal Not Found',
        body: 'The proposal associated with this link is no longer available.',
      });
      return res.status(page.status).type('html').send(page.html);
    }

    if (!reviewer.viewed_at) {
      db.prepare('UPDATE reviewers SET viewed_at = ? WHERE id = ?').run(nowIso, reviewer.id);
    }
    proposals.logAudit({
      proposalId: proposal.id,
      eventType: 'review_viewed',
      ip: req.ip,
      userAgent: req.get('user-agent'),
      metadata: { reviewer_id: reviewer.id },
    });

    const signedSigners = db
      .prepare('SELECT * FROM signers WHERE proposal_id = ? AND signed_at IS NOT NULL ORDER BY signed_at ASC, id ASC')
      .all(proposal.id);
    const isSigned = signedSigners.length > 0;
    const readOnlyBody = isSigned
      ? buildStaticSignedBody({ proposal, signedSigners, storage, consent, includeImages: true })
      : renderStaticProposalBody(proposal.content_html, {
          forPdf: true,
          signed: false,
        });

    const banner = isSigned
      ? `<div class="prop-banner prop-banner--review">
      <div><strong>Read-Only Review Copy</strong> — Shared with ${esc(reviewer.name)}. This proposal has been signed. Signing is disabled on this link.</div>
    </div>`
      : `<div class="prop-banner prop-banner--review">
      <div><strong>Read-Only Review Copy</strong> — Shared with ${esc(reviewer.name)}. Signing is disabled on this link.</div>
    </div>`;

    const html = renderTemplate('proposal.html', {
      PDF_ATTR: '',
      PROPOSAL_TITLE: esc(proposal.title),
      ORG_NAME: esc(config.orgName),
      SIGN_TOKEN: '',
      SIGNED_VIEW: isSigned ? 'true' : 'false',
      REVIEW_VIEW: 'true',
      PDF_ENDPOINT: '',
      CSRF_TOKEN: '',
      BASE_AMOUNT_CENTS: String(proposal.amount_cents || 0),
      TOPBAR_ACTIONS: '<button type="button" class="btn btn--ghost btn--sm" data-print-btn>Print</button>',
      STATUS_BANNER: banner,
      PROPOSAL_BODY: readOnlyBody,
      STAMP_DATE: esc(docStampDate(proposal)),
    });

    return res.status(200).type('html').send(html);
  });

  router.post('/:token', (req, res) => {
    return res.status(405).json({ error: { code: 'method_not_allowed', message: 'Review links are read-only and cannot sign.' } });
  });
  router.post('/:token/submit', (req, res) => {
    return res.status(405).json({ error: { code: 'method_not_allowed', message: 'Review links are read-only and cannot sign.' } });
  });

  return router;
}

module.exports = { createReviewRouter };
