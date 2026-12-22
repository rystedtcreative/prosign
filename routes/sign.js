'use strict';

const express = require('express');
const {
  sha256,
  hashToken,
  isValidHexToken,
  normalizeName,
  buildEvidencePayload,
  signEvidence,
} = require('../services/hash');
const { parseMarkup, collectOptionItems, isOptionalOption, computeSelectionBaseCents } = require('../services/parser');
const { calculatePlan } = require('../services/plans');
const { esc, renderStaticProposalBody } = require('../services/renderer');
const { validateSignaturePng } = require('../services/storage');
const { setPdfDownloadHeaders, pdfFilename } = require('../services/pdf');
const { icon } = require('../services/icons');
const { withTransaction } = require('../db/database');
const { renderTemplate, formatDateTime } = require('../views/layout');

function safeJsonParse(raw, fallback) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function docStampDate(proposal) {
  return String((proposal && (proposal.frozen_at || proposal.created_at)) || new Date().toISOString()).slice(0, 10);
}

function getLocalOrigin(req, config) {
  const port = (req && req.socket && req.socket.localPort) || config.port;
  return `http://127.0.0.1:${port}`;
}

function renderErrorPage(config, { status, heading, body, iconName = 'alert', actionHtml = '' }) {
  return {
    status,
    html: renderTemplate('sign-error.html', {
      ORG_NAME: esc(config.orgName),
      HEADING: esc(heading),
      BODY: esc(body),
      ICON: icon(iconName, { size: 42 }),
      ACTION_HTML: actionHtml,
    }),
  };
}

function buildStaticSignedBody({ proposal, signedSigners, storage, consent, includeImages = true }) {
  const ordered = [...signedSigners].sort((a, b) => {
    const cmp = String(a.signed_at || '').localeCompare(String(b.signed_at || ''));
    return cmp !== 0 ? cmp : a.id - b.id;
  });
  const primary = ordered[0] || null;
  const selectedOptions = primary ? safeJsonParse(primary.selected_options_json, []) : [];
  const paymentPlan = primary ? safeJsonParse(primary.payment_plan_json, null) : null;

  return renderStaticProposalBody(proposal.content_html, {
    forPdf: true,
    signed: true,
    selectedOptions,
    paymentPlan,
    frozenHtmlSha256: proposal.frozen_html_sha256,
    consentDisclosureHtml: proposal.frozen_consent_html || (consent ? consent.bodyHtml : ''),
    consentElectronicLabel: proposal.frozen_consent_electronic_label || (consent ? consent.electronicLabel : ''),
    consentIntentLabel: proposal.frozen_consent_intent_label || (consent ? consent.intentLabel : ''),
    signatures: ordered.map((s) => {
      let signatureUrl = null;
      if (includeImages && s.signature_storage_key) {
        const png = storage.getBuffer(s.signature_storage_key);
        signatureUrl = png ? `data:image/png;base64,${png.toString('base64')}` : null;
      }
      return {
        ...s,
        selectedOptions: safeJsonParse(s.selected_options_json, []),
        paymentPlan: safeJsonParse(s.payment_plan_json, null),
        signatureUrl,
      };
    }),
  });
}

function buildSignedReadOnlyHtml({ config, proposal, signers, rawToken, storage, consent, pdfAvailable = false }) {
  const signedSigners = signers.filter((s) => Boolean(s.signed_at));
  const ordered = [...signedSigners].sort((a, b) => {
    const cmp = String(a.signed_at || '').localeCompare(String(b.signed_at || ''));
    return cmp !== 0 ? cmp : a.id - b.id;
  });
  const primary = ordered[0] || null;
  const staticBody = buildStaticSignedBody({ proposal, signedSigners: ordered, storage, consent, includeImages: true });

  const pdfBtn =
    rawToken && pdfAvailable
      ? `<button type="button" class="btn btn--primary btn--sm" data-pdf-download data-pdf-url="/sign/${esc(rawToken)}/pdf">Download PDF</button>`
      : '';

  const banner = `<div class="prop-banner prop-banner--signed">
    <div><strong>Signed Proposal</strong> — Executed on ${esc(formatDateTime(primary ? primary.signed_at : '', config.appTimezone))}</div>
    <div class="prop-topbar__actions">
      <button type="button" class="btn btn--ghost btn--sm" data-print-btn>Print</button>
      ${pdfBtn}
    </div>
  </div>`;

  return renderTemplate('proposal.html', {
    PDF_ATTR: '',
    PROPOSAL_TITLE: esc(proposal.title),
    ORG_NAME: esc(config.orgName),
    SIGN_TOKEN: '',
    SIGNED_VIEW: 'true',
    REVIEW_VIEW: 'false',
    PDF_ENDPOINT: rawToken ? esc(`/sign/${rawToken}/pdf`) : '',
    CSRF_TOKEN: '',
    BASE_AMOUNT_CENTS: String(proposal.amount_cents || 0),
    TOPBAR_ACTIONS: '<button type="button" class="btn btn--ghost btn--sm" data-print-btn>Print</button>',
    STATUS_BANNER: banner,
    PROPOSAL_BODY: staticBody,
    STAMP_DATE: esc(docStampDate(proposal)),
  });
}

function createSignRouter({ db, config, rateLimiter, proposals, plans, consent, storage, mailer, pdf }) {
  const router = express.Router();

  function lookupSignerByToken(rawToken) {
    if (!isValidHexToken(rawToken, 64)) return null;
    const tokenHash = hashToken(rawToken);
    const signer = db
      .prepare('SELECT * FROM signers WHERE invite_token_hash = ?')
      .get(tokenHash);
    if (!signer) return null;
    const proposal = db
      .prepare('SELECT * FROM proposals WHERE id = ?')
      .get(signer.proposal_id);
    if (!proposal) return null;
    return { signer, proposal };
  }

  // GET /sign/:token
  router.get('/:token', (req, res) => {
    const rawToken = req.params.token;
    const found = lookupSignerByToken(rawToken);
    if (!found) {
      const page = renderErrorPage(config, {
        status: 404,
        heading: 'Link Not Found',
        body: 'This proposal link is invalid or has been replaced by a newer link. Please check your most recent email.',
      });
      return res.status(page.status).type('html').send(page.html);
    }

    const { signer, proposal } = found;

    if (signer.signed_at) {
      const allSigners = db.prepare('SELECT * FROM signers WHERE proposal_id = ? ORDER BY signed_at ASC, id ASC').all(proposal.id);
      const html = buildSignedReadOnlyHtml({
        config,
        proposal,
        signers: allSigners,
        rawToken,
        storage,
        consent,
        pdfAvailable: pdf.isAvailable(),
      });
      return res.status(200).type('html').send(html);
    }

    const nowIso = new Date().toISOString();
    if (Date.parse(signer.token_expires) <= Date.parse(nowIso)) {
      proposals.recordSignerExpired(proposal.id, signer.id, {
        ip: req.ip,
        userAgent: req.get('user-agent'),
        nowIso,
      });
      const page = renderErrorPage(config, {
        status: 410,
        heading: 'Signing Link Expired',
        body: 'This proposal link has expired. Please contact the sender to request a fresh link.',
        iconName: 'clock',
      });
      return res.status(page.status).type('html').send(page.html);
    }

    withTransaction(db, () => {
      if (proposal.status === 'sent') {
        db.prepare("UPDATE proposals SET status = 'viewed', updated_at = ? WHERE id = ? AND status = 'sent'").run(
          nowIso,
          proposal.id
        );
      }
      proposals.logAudit({
        proposalId: proposal.id,
        signerId: signer.id,
        eventType: 'viewed',
        ip: req.ip,
        userAgent: req.get('user-agent'),
        metadata: { signer_id: signer.id },
      });
    });

    const pdfBtn = pdf.isAvailable()
      ? `<button type="button" class="btn btn--ghost btn--sm" data-pdf-download data-pdf-url="/sign/${esc(rawToken)}/pdf">Download PDF</button>`
      : '';

    const html = renderTemplate('proposal.html', {
      PDF_ATTR: '',
      PROPOSAL_TITLE: esc(proposal.title),
      ORG_NAME: esc(config.orgName),
      SIGN_TOKEN: esc(rawToken),
      SIGNED_VIEW: 'false',
      REVIEW_VIEW: 'false',
      PDF_ENDPOINT: esc(`/sign/${rawToken}/pdf`),
      CSRF_TOKEN: '',
      BASE_AMOUNT_CENTS: String(proposal.amount_cents || 0),
      TOPBAR_ACTIONS: `<button type="button" class="btn btn--ghost btn--sm" data-print-btn>Print</button>${pdfBtn}`,
      STATUS_BANNER: '',
      PROPOSAL_BODY: proposal.content_html,
      STAMP_DATE: esc(docStampDate(proposal)),
    });
    return res.status(200).type('html').send(html);
  });

  // GET /sign/:token/view — Read-only signed view
  router.get('/:token/view', (req, res) => {
    const rawToken = req.params.token;
    const found = lookupSignerByToken(rawToken);
    if (!found) {
      const page = renderErrorPage(config, {
        status: 404,
        heading: 'Link Not Found',
        body: 'This proposal link is invalid or has been replaced.',
      });
      return res.status(page.status).type('html').send(page.html);
    }
    const { signer, proposal } = found;
    if (!signer.signed_at) {
      return res.redirect(`/sign/${encodeURIComponent(rawToken)}`);
    }
    const allSigners = db.prepare('SELECT * FROM signers WHERE proposal_id = ? ORDER BY signed_at ASC, id ASC').all(proposal.id);
    const html = buildSignedReadOnlyHtml({
      config,
      proposal,
      signers: allSigners,
      rawToken,
      storage,
      consent,
      pdfAvailable: pdf.isAvailable(),
    });
    return res.status(200).type('html').send(html);
  });

  // GET /sign/:token/signature
  router.get('/:token/signature', (req, res) => {
    const found = lookupSignerByToken(req.params.token);
    if (!found || !found.signer.signed_at || !found.signer.signature_storage_key) {
      return res.status(404).type('text/plain').send('Not found.');
    }
    const buf = storage.getBuffer(found.signer.signature_storage_key);
    if (!buf) return res.status(404).type('text/plain').send('Not found.');
    res.set('Content-Type', 'image/png');
    res.set('Cache-Control', 'private, max-age=3600');
    return res.send(buf);
  });

  // POST /sign/:token/submit — Record electronic signature
  router.post(
    '/:token/submit',
    rateLimiter.middleware({ bucket: 'sign_submit', max: 20, windowMs: 15 * 60 * 1000, json: true }),
    async (req, res) => {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const rawToken = req.params.token;
      const found = lookupSignerByToken(rawToken);
      if (!found) {
        return res.status(404).json({ error: { code: 'not_found', message: 'Invalid signing link.' } });
      }
      const { signer, proposal } = found;
      if (signer.signed_at) {
        return res.status(409).json({ error: { code: 'already_signed', message: 'You have already signed this proposal.' } });
      }

      const nowIso = new Date().toISOString();
      if (Date.parse(signer.token_expires) <= Date.parse(nowIso)) {
        proposals.recordSignerExpired(proposal.id, signer.id, {
          ip: req.ip,
          userAgent: req.get('user-agent'),
          nowIso,
        });
        return res.status(410).json({ error: { code: 'expired', message: 'This signing link has expired.' } });
      }

      // 1. Server-side consent enforcement (both boxes REQUIRED)
      const consentElectronic = body.consent_electronic === true;
      const consentIntent = body.consent_intent === true;
      if (!consentElectronic || !consentIntent) {
        return res.status(400).json({
          error: {
            code: 'consent_required',
            message: 'Both electronic transaction consent and intent-to-sign boxes must be checked.',
          },
        });
      }

      // 2. Name match against invited signer name
      const typedName = String(body.signer_name || '').trim();
      if (!typedName || normalizeName(typedName) !== normalizeName(signer.name)) {
        return res.status(400).json({
          error: {
            code: 'name_mismatch',
            message: `Typed name must match the invited signer name ("${signer.name}").`,
          },
        });
      }

      // 3. Validate PNG signature buffer (magic bytes + min/max size)
      let png;
      try {
        png = validateSignaturePng(body.signature_png);
      } catch (err) {
        return res.status(400).json({ error: { code: 'invalid_signature', message: err.message } });
      }

      // 4. Validate selected_options shape and recompute payment plan strictly on the server
      if (body.selected_options !== undefined && !Array.isArray(body.selected_options)) {
        return res.status(400).json({
          error: { code: 'invalid_request', message: 'selected_options must be an array of option names.' },
        });
      }
      const blocks = parseMarkup(proposal.content_markup);
      const allOptions = collectOptionItems(blocks);
      const hasCoreOptions = allOptions.some((o) => !isOptionalOption(o));
      const { validOptions, baseCents } = computeSelectionBaseCents(blocks, body.selected_options);

      if (hasCoreOptions && validOptions.length === 0) {
        return res.status(400).json({
          error: { code: 'options_required', message: 'Please select at least one valid proposal option before signing.' },
        });
      }

      const hasPaymentPlanBlock = blocks.some((b) => b.type === 'paymentplan');
      let computedPlan = null;
      if (hasPaymentPlanBlock) {
        const planId = body.payment_plan_id ? String(body.payment_plan_id).trim() : plans[0].id;
        try {
          computedPlan = calculatePlan({ baseCents, planId, plans });
        } catch (err) {
          return res.status(400).json({ error: { code: 'invalid_plan', message: err.message } });
        }
      }

      // Use frozen consent metadata from invite time so disclosure shown === disclosure sealed!
      const effectiveConsentVersionId = proposal.frozen_consent_version_id || consent.versionId;
      const effectiveConsentSha256 = proposal.frozen_consent_sha256 || consent.sha256;
      const frozenHtmlSha256 = proposal.frozen_html_sha256 || sha256(proposal.content_html);
      const storageKey = `signatures/${proposal.id}/${signer.id}.png`;

      const evidencePayload = buildEvidencePayload({
        proposalId: proposal.id,
        signerId: signer.id,
        signerName: typedName,
        signedAtIso: nowIso,
        frozenHtmlSha256,
        consentVersionId: effectiveConsentVersionId,
        consentSha256: effectiveConsentSha256,
        storageKey,
        signatureSha256: png.sha256,
        selectedOptions: validOptions,
        paymentPlan: computedPlan,
      });
      const evidenceHmac = signEvidence(evidencePayload, config.hashSecret);

      // 5. Atomic DB update + PNG write inside lock (prevents concurrent double-submit PNG overwrite!)
      const outcome = withTransaction(db, () => {
        const freshSigner = db.prepare('SELECT signed_at FROM signers WHERE id = ?').get(signer.id);
        if (freshSigner && freshSigner.signed_at) {
          return { conflict: true };
        }

        storage.putBuffer(storageKey, png.buffer);

        const freshProposal = db.prepare('SELECT * FROM proposals WHERE id = ?').get(proposal.id);
        const wasLost = freshProposal.status === 'lost';
        const prevLostReason = freshProposal.lost_reason;
        const prevLostAt = freshProposal.lost_at;
        const prevLostBy = freshProposal.lost_by;
        const isFirstSignature = freshProposal.status !== 'signed';

        db.prepare(
          `UPDATE signers
           SET signed_at = ?, signed_name = ?, signature_storage_key = ?, signature_sha256 = ?,
               selected_options_json = ?, payment_plan_id = ?, payment_plan_json = ?,
               consent_electronic = 1, consent_intent = 1,
               consent_version_id = ?, consent_sha256 = ?, evidence_hmac = ?
           WHERE id = ?`
        ).run(
          nowIso,
          typedName,
          storageKey,
          png.sha256,
          JSON.stringify(validOptions),
          computedPlan ? computedPlan.plan_id : null,
          computedPlan ? JSON.stringify(computedPlan) : null,
          effectiveConsentVersionId,
          effectiveConsentSha256,
          evidenceHmac,
          signer.id
        );

        if (isFirstSignature) {
          db.prepare(
            `UPDATE proposals
             SET status = 'signed',
                 evidence_hmac = ?,
                 frozen_html_sha256 = COALESCE(frozen_html_sha256, ?),
                 lost_at = NULL, lost_by = NULL, lost_reason = NULL, lost_note = NULL, lost_prev_status = NULL,
                 updated_at = ?
             WHERE id = ?`
          ).run(evidenceHmac, frozenHtmlSha256, nowIso, proposal.id);
        } else {
          db.prepare('UPDATE proposals SET updated_at = ? WHERE id = ?').run(nowIso, proposal.id);
        }

        proposals.logAudit({
          proposalId: proposal.id,
          signerId: signer.id,
          eventType: 'signed',
          ip: req.ip,
          userAgent: req.get('user-agent'),
          metadata: {
            signer_id: signer.id,
            storage_key: storageKey,
            consent_version_id: effectiveConsentVersionId,
            selected_options: validOptions,
            payment_plan: computedPlan,
            lost_cleared: wasLost,
          },
        });

        if (wasLost) {
          proposals.logAudit({
            proposalId: proposal.id,
            signerId: signer.id,
            eventType: 'lost_cleared_on_sign',
            ip: req.ip,
            userAgent: req.get('user-agent'),
            metadata: {
              lost_at: prevLostAt,
              lost_reason: prevLostReason,
              lost_by: prevLostBy,
            },
          });
        }

        return { conflict: false, wasLost, prevLostReason, isFirstSignature };
      });

      if (outcome.conflict) {
        return res.status(409).json({ error: { code: 'already_signed', message: 'You have already signed this proposal.' } });
      }

      // Mint executed PDF token on first signature; only include link in email if Chrome PDF is enabled!
      let signerPdfUrl = null;
      let operatorPdfUrl = null;
      const freshPdfToken = pdf.mintSignedPdfTokenIfMissing(proposal.id);
      if (freshPdfToken) {
        if (pdf.isAvailable()) {
          signerPdfUrl = `${config.appUrl}/signed-pdf/${freshPdfToken}`;
          operatorPdfUrl = signerPdfUrl;
        }
      } else {
        pdf.invalidateCachedSignedPdf(proposal.id);
        if (pdf.isAvailable()) {
          signerPdfUrl = `${config.appUrl}/sign/${rawToken}/pdf`;
        }
      }

      const viewUrl = `${config.appUrl}/sign/${rawToken}/view`;
      const adminUrl = `${config.appUrl}/admin/proposals/${proposal.id}`;

      // Build self-contained email-safe copy of the signed proposal (no embedded base64 data URIs so mail clients render cleanly)
      const signedSignersNow = db
        .prepare('SELECT * FROM signers WHERE proposal_id = ? AND signed_at IS NOT NULL ORDER BY signed_at ASC, id ASC')
        .all(proposal.id);
      const emailRecordHtml = buildStaticSignedBody({
        proposal,
        signedSigners: signedSignersNow,
        storage,
        consent,
        includeImages: false,
      });

      // 6. Send signer confirmation & operator notification emails
      try {
        const signerMail = mailer.buildSignerConfirmationEmail({
          proposalTitle: proposal.title,
          signerName: typedName,
          signedAtIso: nowIso,
          selectedOptions: validOptions,
          paymentPlan: computedPlan,
          viewUrl,
          signedPdfUrl: signerPdfUrl,
          consentVersionId: effectiveConsentVersionId,
          documentSha256: frozenHtmlSha256,
          proposalRecordHtml: emailRecordHtml,
        });
        await mailer.send({
          to: signer.email,
          subject: signerMail.subject,
          text: signerMail.text,
          html: signerMail.html,
        });

        const opMail = mailer.buildOperatorNotificationEmail({
          proposalId: proposal.id,
          proposalTitle: proposal.title,
          signerName: typedName,
          signerEmail: signer.email,
          signedAtIso: nowIso,
          selectedOptions: validOptions,
          paymentPlan: computedPlan,
          evidenceHmac,
          documentSha256: frozenHtmlSha256,
          adminUrl,
          signedPdfUrl: operatorPdfUrl,
          wasLost: outcome.wasLost,
          lostReason: outcome.prevLostReason,
          proposalRecordHtml: emailRecordHtml,
        });
        await mailer.send({
          to: config.mailNotify,
          subject: opMail.subject,
          text: opMail.text,
          html: opMail.html,
        });
      } catch {
        console.error(`[prosign] post_sign_mail_failed proposal_id=${proposal.id} signer_id=${signer.id}`);
      }

      console.info(`[prosign] proposal_signed proposal_id=${proposal.id} signer_id=${signer.id}`);
      return res.status(200).json({
        ok: true,
        view_url: `/sign/${rawToken}/view`,
      });
    }
  );

  // GET|POST /sign/:token/pdf
  const handleSignerPdf = async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const found = lookupSignerByToken(req.params.token);
    if (!found) {
      return res.status(404).json({ error: { code: 'not_found', message: 'Invalid link.' } });
    }
    const { signer, proposal } = found;
    if (!signer.signed_at && Date.parse(signer.token_expires) <= Date.now()) {
      return res.status(410).json({ error: { code: 'expired', message: 'Link expired.' } });
    }

    const signedSigners = db
      .prepare('SELECT * FROM signers WHERE proposal_id = ? AND signed_at IS NOT NULL ORDER BY signed_at ASC, id ASC')
      .all(proposal.id);
    const isSigned = signedSigners.length > 0;

    let staticBody;
    if (isSigned) {
      staticBody = buildStaticSignedBody({ proposal, signedSigners, storage, consent, includeImages: true });
    } else {
      const blocks = parseMarkup(proposal.content_markup);
      const calc = computeSelectionBaseCents(blocks, Array.isArray(body.selected_options) ? body.selected_options : []);
      let paymentPlan = null;
      if (blocks.some((b) => b.type === 'paymentplan') && body.payment_plan_id) {
        try {
          paymentPlan = calculatePlan({ baseCents: calc.baseCents, planId: body.payment_plan_id, plans });
        } catch {
          paymentPlan = null;
        }
      }
      staticBody = renderStaticProposalBody(proposal.content_html, {
        forPdf: true,
        signed: false,
        selectedOptions: calc.validOptions,
        paymentPlan,
      });
    }

    const fullHtml = renderTemplate('proposal.html', {
      PDF_ATTR: ' data-pdf="true"',
      PROPOSAL_TITLE: esc(proposal.title),
      ORG_NAME: esc(config.orgName),
      SIGN_TOKEN: '',
      SIGNED_VIEW: isSigned ? 'true' : 'false',
      REVIEW_VIEW: 'false',
      PDF_ENDPOINT: '',
      CSRF_TOKEN: '',
      BASE_AMOUNT_CENTS: String(proposal.amount_cents || 0),
      TOPBAR_ACTIONS: '',
      STATUS_BANNER: '',
      PROPOSAL_BODY: staticBody,
      STAMP_DATE: esc(docStampDate(proposal)),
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

  router.get('/:token/pdf', handleSignerPdf);
  router.post('/:token/pdf', handleSignerPdf);

  return router;
}

module.exports = {
  createSignRouter,
  renderErrorPage,
  buildStaticSignedBody,
  safeJsonParse,
  docStampDate,
  getLocalOrigin,
};
