'use strict';

const { ApiError } = require('./api-error');
const { randomToken, hashToken } = require('./hash');
const { parseId, canInviteStatus, canRemindStatus } = require('./proposals');
const { withTransaction } = require('../db/database');

const INVITE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const CONFIRM_TTL_MS = 5 * 60 * 1000; // 5 minutes

function isValidEmail(email) {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) && email.length <= 254;
}

class InviterService {
  constructor({ db, config, proposals, mailer }) {
    this.db = db;
    this.config = config;
    this.proposals = proposals;
    this.mailer = mailer;
  }

  /**
   * Adds a signer to a proposal (admin UI only — NEVER exposed on HTTP API or MCP),
   * freezes the proposal on first invite, mints a fresh hash-only token, and sends the invite email.
   * Logs `invite_sent` only after SMTP succeeds; rolls back an unmailed first invite if SMTP fails.
   */
  async addSignerAndInvite(proposalId, { name, email, ip = null, userAgent = null }) {
    const pid = parseId(proposalId);
    const cleanName = String(name || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();

    if (!cleanName || cleanName.length > 200) {
      throw new ApiError('invalid_request', 'Signer name is required (max 200 characters).', 400);
    }
    if (!isValidEmail(cleanEmail)) {
      throw new ApiError('invalid_request', 'A valid signer email address is required.', 400);
    }

    const rawToken = randomToken(32);
    const tokenHash = hashToken(rawToken);
    const expiresIso = new Date(Date.now() + INVITE_TTL_MS).toISOString();

    const { proposalTitle, signerId, wasDraft } = withTransaction(this.db, () => {
      const proposal = this.db
        .prepare('SELECT id, title, status, frozen_at FROM proposals WHERE id = ?')
        .get(pid);
      if (!proposal) {
        throw new ApiError('not_found', 'Proposal not found.', 404);
      }
      if (!canInviteStatus(proposal.status)) {
        throw new ApiError(
          'invalid_transition',
          `Cannot invite a signer when proposal status is "${proposal.status}".`,
          409
        );
      }

      const wasDraftBefore = proposal.status === 'draft' && !proposal.frozen_at;
      this.proposals.freezeOnFirstInvite(pid, { ip, userAgent });

      const info = this.db
        .prepare(
          `INSERT INTO signers (proposal_id, name, email, invite_token_hash, token_expires)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(pid, cleanName, cleanEmail, tokenHash, expiresIso);

      return { proposalTitle: proposal.title, signerId: Number(info.lastInsertRowid), wasDraft: wasDraftBefore };
    });

    const signUrl = `${this.config.appUrl}/sign/${rawToken}`;
    const mail = this.mailer.buildInviteEmail({
      proposalTitle,
      signerName: cleanName,
      signUrl,
      expiresIso,
      isReminder: false,
    });

    try {
      await this.mailer.send({
        to: cleanEmail,
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
      });
    } catch {
      withTransaction(this.db, () => {
        this.db.prepare('DELETE FROM signers WHERE id = ?').run(signerId);
        if (wasDraft) {
          const remaining = this.db.prepare('SELECT COUNT(*) AS n FROM signers WHERE proposal_id = ?').get(pid);
          if (remaining && remaining.n === 0) {
            this.db
              .prepare(
                `UPDATE proposals
                 SET status = 'draft', frozen_at = NULL, frozen_html_sha256 = NULL,
                     frozen_consent_version_id = NULL, frozen_consent_sha256 = NULL,
                     frozen_consent_html = NULL, frozen_consent_electronic_label = NULL,
                     frozen_consent_intent_label = NULL,
                     updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                 WHERE id = ?`
              )
              .run(pid);
          }
        }
        this.proposals.logAudit({
          proposalId: pid,
          eventType: 'invite_mail_failed',
          ip,
          userAgent,
          metadata: { source: 'admin' },
        });
      });
      console.error(`[prosign] invite_mail_failed proposal_id=${pid}`);
      throw new ApiError('mail_failed', 'Failed to send invite email. Check your SMTP settings and try again.', 500);
    }

    this.proposals.logAudit({
      proposalId: pid,
      signerId,
      eventType: 'invite_sent',
      ip,
      userAgent,
      metadata: { signer_id: signerId, reminder: false, source: 'admin' },
    });

    console.info(`[prosign] invite_sent proposal_id=${pid} signer_id=${signerId}`);
    return { proposal_id: pid, signer_id: signerId, expires_at: expiresIso };
  }

  /**
   * Creates a 5-minute, one-time remind preview token. Never sends mail.
   */
  createRemindPreview(proposalId, { signerId = null, source = 'api' } = {}) {
    const pid = parseId(proposalId);

    return withTransaction(this.db, () => {
      const proposal = this.db
        .prepare('SELECT id, title, status FROM proposals WHERE id = ?')
        .get(pid);
      if (!proposal) {
        throw new ApiError('not_found', 'Proposal not found.', 404);
      }
      if (!canRemindStatus(proposal.status)) {
        throw new ApiError(
          'invalid_transition',
          `Cannot remind proposal in status "${proposal.status}".`,
          409
        );
      }

      let signer;
      if (signerId !== null && signerId !== undefined && signerId !== '') {
        const sid = parseId(signerId);
        signer = this.db
          .prepare('SELECT id, name, email, signed_at FROM signers WHERE id = ? AND proposal_id = ?')
          .get(sid, pid);
        if (!signer) {
          throw new ApiError('not_found', 'Signer not found for this proposal.', 404);
        }
      } else {
        signer = this.db
          .prepare('SELECT id, name, email, signed_at FROM signers WHERE proposal_id = ? ORDER BY id DESC LIMIT 1')
          .get(pid);
        if (!signer) {
          throw new ApiError('invalid_transition', 'Proposal has no invited signer to remind.', 409);
        }
      }

      if (signer.signed_at) {
        throw new ApiError('invalid_transition', 'This signer has already signed the proposal.', 409);
      }

      const nowIso = new Date().toISOString();
      this.db.prepare('DELETE FROM api_confirm_tokens WHERE expires_at <= ?').run(nowIso);

      const confirmToken = randomToken(32);
      const confirmHash = hashToken(confirmToken);
      const confirmExpiresIso = new Date(Date.now() + CONFIRM_TTL_MS).toISOString();

      this.db
        .prepare(
          `INSERT INTO api_confirm_tokens (token_hash, proposal_id, signer_id, source, expires_at)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(confirmHash, pid, signer.id, source, confirmExpiresIso);

      const lastSendRow = this.db
        .prepare(
          `SELECT MAX(created_at) AS last_send
           FROM audit_events
           WHERE proposal_id = ? AND event_type = 'invite_sent'`
        )
        .get(pid);

      const subject = `Reminder: Please review and sign "${proposal.title}" — ${this.config.orgName}`;

      return {
        proposal_id: pid,
        proposal_title: proposal.title,
        signer_id: signer.id,
        signer_name: signer.name,
        signer_email: signer.email,
        subject,
        from: this.config.mailFrom,
        last_send: lastSendRow ? lastSendRow.last_send : null,
        confirm_token: confirmToken,
        confirm_expires_at: confirmExpiresIso,
      };
    });
  }

  /**
   * Consumes a one-time confirm token, rotates the signer's invite token (invalidating the prior link),
   * extends expiry by 30 days, and sends the reminder email.
   */
  async confirmAndSendRemind(proposalId, { confirmToken, signerId = null, ip = null, userAgent = null } = {}) {
    const pid = parseId(proposalId);
    if (typeof confirmToken !== 'string' || !confirmToken.trim()) {
      throw new ApiError('invalid_request', 'confirm_token is required.', 400);
    }

    const tokenHash = hashToken(confirmToken.trim());
    const newRawInvite = randomToken(32);
    const newInviteHash = hashToken(newRawInvite);
    const newExpiresIso = new Date(Date.now() + INVITE_TTL_MS).toISOString();
    const nowIso = new Date().toISOString();

    const job = withTransaction(this.db, () => {
      const confirmRow = this.db
        .prepare('SELECT * FROM api_confirm_tokens WHERE token_hash = ?')
        .get(tokenHash);
      if (!confirmRow) {
        throw new ApiError('not_found', 'Confirm token not found.', 404);
      }
      if (confirmRow.used_at) {
        throw new ApiError('conflict', 'Confirm token has already been used.', 409);
      }
      if (Date.parse(confirmRow.expires_at) <= Date.parse(nowIso)) {
        throw new ApiError('conflict', 'Confirm token has expired. Request a new preview.', 409);
      }
      if (confirmRow.proposal_id !== pid) {
        throw new ApiError('conflict', 'Confirm token does not match this proposal.', 409);
      }
      if (signerId !== null && signerId !== undefined && signerId !== '') {
        const sid = parseId(signerId);
        if (confirmRow.signer_id !== sid) {
          throw new ApiError('conflict', 'Confirm token does not match this signer.', 409);
        }
      }

      const proposal = this.db
        .prepare('SELECT id, title, status FROM proposals WHERE id = ?')
        .get(pid);
      if (!proposal || !canRemindStatus(proposal.status)) {
        throw new ApiError(
          'invalid_transition',
          `Cannot remind proposal in status "${proposal ? proposal.status : 'missing'}".`,
          409
        );
      }

      const signer = this.db
        .prepare('SELECT id, name, email, signed_at FROM signers WHERE id = ? AND proposal_id = ?')
        .get(confirmRow.signer_id, pid);
      if (!signer) {
        throw new ApiError('not_found', 'Signer not found.', 404);
      }
      if (signer.signed_at) {
        throw new ApiError('invalid_transition', 'Signer has already signed.', 409);
      }

      this.db
        .prepare('UPDATE api_confirm_tokens SET used_at = ? WHERE id = ?')
        .run(nowIso, confirmRow.id);

      this.db
        .prepare(
          `UPDATE signers
           SET invite_token_hash = ?, token_expires = ?, expired_logged = 0
           WHERE id = ?`
        )
        .run(newInviteHash, newExpiresIso, signer.id);

      return {
        proposalTitle: proposal.title,
        signerId: signer.id,
        signerName: signer.name,
        signerEmail: signer.email,
        source: confirmRow.source || 'api',
      };
    });

    const signUrl = `${this.config.appUrl}/sign/${newRawInvite}`;
    const mail = this.mailer.buildInviteEmail({
      proposalTitle: job.proposalTitle,
      signerName: job.signerName,
      signUrl,
      expiresIso: newExpiresIso,
      isReminder: true,
    });

    try {
      await this.mailer.send({
        to: job.signerEmail,
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
      });
    } catch {
      console.error(`[prosign] remind_mail_failed proposal_id=${pid} signer_id=${job.signerId}`);
      throw new ApiError('mail_failed', 'Failed to send reminder email. The confirmation token has been consumed.', 500);
    }

    const sentAt = new Date().toISOString();
    this.proposals.logAudit({
      proposalId: pid,
      signerId: job.signerId,
      eventType: 'invite_sent',
      ip,
      userAgent,
      metadata: { signer_id: job.signerId, reminder: true, source: job.source },
    });

    console.info(`[prosign] remind_sent proposal_id=${pid} signer_id=${job.signerId} source=${job.source}`);
    return {
      ok: true,
      proposal_id: pid,
      signer_id: job.signerId,
      signer_email: job.signerEmail,
      subject: mail.subject,
      sent_at: sentAt,
    };
  }
}

module.exports = {
  InviterService,
  INVITE_TTL_MS,
  CONFIRM_TTL_MS,
  isValidEmail,
};
