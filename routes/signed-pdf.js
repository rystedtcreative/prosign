'use strict';

const express = require('express');
const { esc } = require('../services/renderer');
const { setPdfDownloadHeaders } = require('../services/pdf');
const { renderTemplate } = require('../views/layout');
const { buildStaticSignedBody, docStampDate, getLocalOrigin, renderErrorPage } = require('./sign');

function createSignedPdfRouter({ db, config, storage, pdf, consent }) {
  const router = express.Router();

  router.get('/:token', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.set('X-Robots-Tag', 'noindex, nofollow');

    const buildHtmlForProposal = (proposal) => {
      const signers = db
        .prepare('SELECT * FROM signers WHERE proposal_id = ? AND signed_at IS NOT NULL ORDER BY signed_at ASC, id ASC')
        .all(proposal.id);

      const staticBody = buildStaticSignedBody({
        proposal,
        signedSigners: signers,
        storage,
        consent,
        includeImages: true,
      });

      return renderTemplate('proposal.html', {
        PDF_ATTR: ' data-pdf="true"',
        PROPOSAL_TITLE: esc(proposal.title),
        ORG_NAME: esc(config.orgName),
        SIGN_TOKEN: '',
        SIGNED_VIEW: 'true',
        REVIEW_VIEW: 'false',
        PDF_ENDPOINT: '',
        CSRF_TOKEN: '',
        BASE_AMOUNT_CENTS: String(proposal.amount_cents || 0),
        TOPBAR_ACTIONS: '',
        STATUS_BANNER: '',
        PROPOSAL_BODY: staticBody,
        STAMP_DATE: esc(docStampDate(proposal)),
      });
    };

    try {
      const result = await pdf.getOrRenderSignedPdfByToken(req.params.token, buildHtmlForProposal, {
        localOrigin: getLocalOrigin(req, config),
      });
      if (!result) {
        const page = renderErrorPage(config, {
          status: 404,
          heading: 'PDF Link Not Found',
          body: 'This executed PDF link is invalid or has been replaced by a newer link.',
        });
        return res.status(page.status).type('html').send(page.html);
      }
      setPdfDownloadHeaders(res, result.filename);
      return res.status(200).send(result.buffer);
    } catch (err) {
      if (err.code === 'pdf_unavailable') {
        return res.status(503).json({ error: { code: 'pdf_unavailable', message: err.message } });
      }
      return res.status(500).json({ error: { code: 'pdf_error', message: 'Failed to serve executed PDF.' } });
    }
  });

  return router;
}

module.exports = { createSignedPdfRouter };
