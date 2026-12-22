'use strict';

const { ApiError } = require('./api-error');
const { randomToken, hashToken } = require('./hash');
const { parseId } = require('./proposals');
const { isValidEmail } = require('./inviter');

const REVIEW_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

class ReviewerService {
  constructor({ db, config, proposals, mailer }) {
    this.db = db;
    this.config = config;
    this.proposals = proposals;
    this.mailer = mailer;
  }

  async createAndSendReviewLink(proposalId, { name, email, ip = null, userAgent = null }) {
    const pid = parseId(proposalId);
    const cleanName = String(name || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();

    if (!cleanName || cleanName.length > 200) {
      throw new ApiError('invalid_request', 'Reviewer name is required.', 400);
    }
    if (!isValidEmail(cleanEmail)) {
      throw new ApiError('invalid_request', 'A valid reviewer email address is required.', 400);
    }

    const proposal = this.db.prepare('SELECT id, title FROM proposals WHERE id = ?').get(pid);
    if (!proposal) {
      throw new ApiError('not_found', 'Proposal not found.', 404);
    }

    const rawToken = randomToken(32);
    const tokenHash = hashToken(rawToken);
    const expiresIso = new Date(Date.now() + REVIEW_TTL_MS).toISOString();

    const info = this.db
      .prepare(
        `INSERT INTO reviewers (proposal_id, name, email, review_token_hash, token_expires)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(pid, cleanName, cleanEmail, tokenHash, expiresIso);

    const reviewerId = Number(info.lastInsertRowid);
    const reviewUrl = `${this.config.appUrl}/review/${rawToken}`;
    const mail = this.mailer.buildReviewEmail({
      proposalTitle: proposal.title,
      reviewerName: cleanName,
      reviewUrl,
      expiresIso,
    });

    try {
      await this.mailer.send({
        to: cleanEmail,
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
      });
    } catch {
      this.db.prepare('DELETE FROM reviewers WHERE id = ?').run(reviewerId);
      this.proposals.logAudit({
        proposalId: pid,
        eventType: 'review_mail_failed',
        ip,
        userAgent,
        metadata: { source: 'admin' },
      });
      throw new ApiError('mail_failed', 'Failed to send review email. Check your SMTP settings and try again.', 500);
    }

    this.proposals.logAudit({
      proposalId: pid,
      eventType: 'review_link_created',
      ip,
      userAgent,
      metadata: { reviewer_id: reviewerId },
    });

    console.info(`[prosign] review_sent proposal_id=${pid} reviewer_id=${reviewerId}`);
    return { proposal_id: pid, reviewer_id: reviewerId, expires_at: expiresIso };
  }
}

module.exports = {
  ReviewerService,
  REVIEW_TTL_MS,
};
