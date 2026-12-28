'use strict';

const express = require('express');
const { ApiError } = require('../services/api-error');
const { createApiAuth } = require('../middleware/api-auth');

function handleApiError(res, err) {
  if (err instanceof ApiError) {
    return res.status(err.status).json({
      error: { code: err.code, message: err.message },
    });
  }
  return res.status(500).json({
    error: { code: 'internal', message: 'Internal server error.' },
  });
}

function createApiRouter({ config, rateLimiter, proposals, inviter }) {
  const router = express.Router();
  const { authenticate } = createApiAuth({ config, rateLimiter });

  // GET /api/v1/proposals (read key)
  router.get('/proposals', authenticate('read'), (req, res) => {
    try {
      const result = proposals.listProposals(req.query);
      return res.status(200).json(result);
    } catch (err) {
      return handleApiError(res, err);
    }
  });

  // GET /api/v1/proposals/:id (read key)
  router.get('/proposals/:id', authenticate('read'), (req, res) => {
    try {
      const detail = proposals.getProposalDetail(req.params.id);
      return res.status(200).json({ proposal: detail });
    } catch (err) {
      return handleApiError(res, err);
    }
  });

  // POST /api/v1/proposals (write key — draft only, NEVER sends first invite)
  router.post('/proposals', authenticate('write'), (req, res) => {
    try {
      const { warnings, ...proposal } = proposals.createDraft({
        title: req.body && req.body.title,
        markup: req.body && req.body.markup,
        by: req.apiAuth.fingerprint,
        ip: req.ip,
        userAgent: req.get('user-agent'),
      });
      return res.status(201).json({ proposal, warnings });
    } catch (err) {
      return handleApiError(res, err);
    }
  });

  // POST /api/v1/proposals/:id/lost (write key)
  router.post('/proposals/:id/lost', authenticate('write'), (req, res) => {
    try {
      const detail = proposals.markLost(req.params.id, {
        reason: req.body && req.body.reason,
        note: req.body && req.body.note,
        by: req.apiAuth.fingerprint,
        ip: req.ip,
        userAgent: req.get('user-agent'),
      });
      return res.status(200).json({ proposal: detail });
    } catch (err) {
      return handleApiError(res, err);
    }
  });

  // POST /api/v1/proposals/:id/reopen (write key)
  router.post('/proposals/:id/reopen', authenticate('write'), (req, res) => {
    try {
      const detail = proposals.reopenProposal(req.params.id, {
        by: req.apiAuth.fingerprint,
        ip: req.ip,
        userAgent: req.get('user-agent'),
      });
      return res.status(200).json({ proposal: detail });
    } catch (err) {
      return handleApiError(res, err);
    }
  });

  // POST /api/v1/proposals/:id/remind/preview (write key — does NOT send mail)
  router.post('/proposals/:id/remind/preview', authenticate('write'), (req, res) => {
    try {
      const preview = inviter.createRemindPreview(req.params.id, {
        signerId: req.body && req.body.signer_id !== undefined ? req.body.signer_id : null,
        source: 'api',
      });
      return res.status(200).json(preview);
    } catch (err) {
      return handleApiError(res, err);
    }
  });

  // POST /api/v1/proposals/:id/remind/confirm (write key + per-proposal fail-closed rate limit)
  router.post(
    '/proposals/:id/remind/confirm',
    authenticate('write'),
    rateLimiter.middleware({
      bucket: 'api_remind',
      max: 5,
      windowMs: 15 * 60 * 1000,
      keyFn: (req) => `p:${req.params.id}`,
      json: true,
    }),
    async (req, res) => {
      try {
        const result = await inviter.confirmAndSendRemind(req.params.id, {
          confirmToken: req.body && req.body.confirm_token,
          signerId: req.body && req.body.signer_id !== undefined ? req.body.signer_id : null,
          ip: req.ip,
          userAgent: req.get('user-agent'),
        });
        return res.status(200).json(result);
      } catch (err) {
        return handleApiError(res, err);
      }
    }
  );

  // Explicit 404 JSON for unknown API endpoints
  router.use((req, res) => {
    res.status(404).json({ error: { code: 'not_found', message: 'API endpoint not found.' } });
  });

  return router;
}

module.exports = { createApiRouter };
