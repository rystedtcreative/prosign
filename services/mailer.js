'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const nodemailer = require('nodemailer');
const { esc } = require('./renderer');
const { formatCents } = require('./plans');

class Mailer {
  constructor(config) {
    this.config = config;
    this.transport = null;

    if (config.mailMode === 'smtp') {
      const opts = {
        host: config.smtp.host,
        port: config.smtp.port,
        secure: config.smtp.secure,
      };
      if (config.smtp.user || config.smtp.pass) {
        opts.auth = { user: config.smtp.user, pass: config.smtp.pass };
      }
      this.transport = nodemailer.createTransport(opts);
    } else if (config.mailMode === 'capture') {
      fs.mkdirSync(config.mailCaptureDir, { recursive: true });
    } else {
      throw new Error(`Unsupported MAIL_MODE "${config.mailMode}". Expected "smtp" or "capture".`);
    }
  }

  get captureFilePath() {
    return path.join(this.config.mailCaptureDir, 'captured-mail.jsonl');
  }

  async send({ to, subject, text, html, replyTo }) {
    const from = this.config.mailFrom;
    const effectiveReplyTo = replyTo || this.config.mailReplyTo || undefined;

    if (this.config.mailMode === 'capture') {
      fs.mkdirSync(this.config.mailCaptureDir, { recursive: true });
      const messageId = `<capture-${crypto.randomUUID()}@localhost>`;
      const record = {
        captured_at: new Date().toISOString(),
        messageId,
        from,
        to,
        replyTo: effectiveReplyTo || null,
        subject,
        text,
        html,
      };
      fs.appendFileSync(this.captureFilePath, JSON.stringify(record) + '\n', { mode: 0o600 });
      return { messageId, captured: true };
    }

    const info = await this.transport.sendMail({
      from,
      to,
      replyTo: effectiveReplyTo,
      subject,
      text,
      html,
    });
    return { messageId: info.messageId, captured: false };
  }

  wrapHtml({ title, bodyHtml }) {
    const org = esc(this.config.orgName);
    const accent = esc(this.config.accentColor);
    return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${esc(title)}</title></head>
<body style="margin:0;padding:24px;background:#f4f5f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#111827;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:8px;overflow:hidden;">
    <tr>
      <td style="padding:20px 28px;border-bottom:3px solid ${accent};">
        <strong style="font-size:16px;color:#111827;">${org}</strong>
      </td>
    </tr>
    <tr>
      <td style="padding:28px;font-size:15px;line-height:1.6;color:#1f2937;">
        ${bodyHtml}
      </td>
    </tr>
    <tr>
      <td style="padding:16px 28px;background:#f9fafb;border-top:1px solid #e5e7eb;font-size:12px;color:#6b7280;">
        Sent by ${org}. Reply to this email if you have questions or would prefer a paper copy.
      </td>
    </tr>
  </table>
</body>
</html>`;
  }

  buttonHtml(label, url) {
    const accent = esc(this.config.accentColor);
    return `<p style="margin:24px 0;">
      <a href="${esc(url)}" style="display:inline-block;padding:12px 22px;background:${accent};color:#ffffff;text-decoration:none;border-radius:6px;font-weight:600;">${esc(label)}</a>
    </p>
    <p style="font-size:12px;color:#6b7280;word-break:break-all;">Direct link: ${esc(url)}</p>`;
  }

  buildInviteEmail({ proposalTitle, signerName, signUrl, expiresIso, isReminder = false }) {
    const org = this.config.orgName;
    const subject = isReminder
      ? `Reminder: Please review and sign "${proposalTitle}" — ${org}`
      : `Proposal ready for your review: "${proposalTitle}" — ${org}`;
    const intro = isReminder
      ? `This is a reminder that your proposal from ${org} is ready for review and signature. Note that any earlier signing link has been replaced by the new personal link below.`
      : `${org} has shared a proposal for your review and electronic signature.`;
    const expiryDate = expiresIso.slice(0, 10);

    const text = [
      `Hello ${signerName},`,
      '',
      intro,
      '',
      `Proposal: ${proposalTitle}`,
      `Personal signing link: ${signUrl}`,
      `Link expires: ${expiryDate} (UTC)`,
      '',
      'Do not forward this email — the link is personal to you and allows signing in your name.',
      'If you would prefer to review or sign on paper, reply to this email.',
    ].join('\n');

    const html = this.wrapHtml({
      title: subject,
      bodyHtml: `
        <p>Hello ${esc(signerName)},</p>
        <p>${esc(intro)}</p>
        <p><strong>Proposal:</strong> ${esc(proposalTitle)}</p>
        ${this.buttonHtml('Review & Sign Proposal', signUrl)}
        <p style="font-size:13px;color:#4b5563;">This personal link expires on <strong>${esc(expiryDate)} (UTC)</strong>. Please do not forward it to others.</p>
      `,
    });

    return { subject, text, html };
  }

  buildReviewEmail({ proposalTitle, reviewerName, reviewUrl, expiresIso }) {
    const org = this.config.orgName;
    const subject = `Read-only proposal shared for review: "${proposalTitle}" — ${org}`;
    const expiryDate = expiresIso.slice(0, 10);

    const text = [
      `Hello ${reviewerName},`,
      '',
      `${org} has shared a read-only copy of "${proposalTitle}" for your review. No signature is requested from this link.`,
      '',
      `Review link: ${reviewUrl}`,
      `Link expires: ${expiryDate} (UTC)`,
    ].join('\n');

    const html = this.wrapHtml({
      title: subject,
      bodyHtml: `
        <p>Hello ${esc(reviewerName)},</p>
        <p>${esc(org)} has shared a <strong>read-only copy</strong> of <strong>${esc(proposalTitle)}</strong> for your review. No signature is required or enabled on this link.</p>
        ${this.buttonHtml('View Proposal (Read-Only)', reviewUrl)}
        <p style="font-size:13px;color:#4b5563;">This link expires on <strong>${esc(expiryDate)} (UTC)</strong>.</p>
      `,
    });

    return { subject, text, html };
  }

  buildSignedSummaryRows({ selectedOptions, paymentPlan }) {
    const parts = [];
    if (Array.isArray(selectedOptions) && selectedOptions.length > 0) {
      parts.push(`<p><strong>Selected Options:</strong> ${selectedOptions.map(esc).join(', ')}</p>`);
    }
    if (paymentPlan) {
      let line = `${esc(paymentPlan.plan_label || paymentPlan.plan_id)} — Total ${esc(formatCents(paymentPlan.total_cents))}`;
      if (paymentPlan.months > 0 && paymentPlan.per_month_cents > 0) {
        line += ` (${paymentPlan.months} × ${esc(formatCents(paymentPlan.per_month_cents))}/mo)`;
      }
      parts.push(`<p><strong>Payment Plan Choice:</strong> ${line}</p>`);
    }
    return parts.join('\n');
  }

  buildSignerConfirmationEmail({
    proposalTitle,
    signerName,
    signedAtIso,
    selectedOptions,
    paymentPlan,
    viewUrl,
    signedPdfUrl = null,
    consentVersionId,
    documentSha256,
    proposalRecordHtml = '',
  }) {
    const org = this.config.orgName;
    const subject = `Signed copy: "${proposalTitle}" — ${org}`;
    const summaryHtml = this.buildSignedSummaryRows({ selectedOptions, paymentPlan });

    const textLines = [
      `Hello ${signerName},`,
      '',
      `Thank you for signing "${proposalTitle}" with ${org}.`,
      `Signed at (UTC): ${signedAtIso}`,
      `Consent version: ${consentVersionId}`,
      `Frozen Document SHA-256: ${documentSha256}`,
    ];
    if (selectedOptions && selectedOptions.length) {
      textLines.push(`Selected options: ${selectedOptions.join(', ')}`);
    }
    if (paymentPlan) {
      textLines.push(`Payment plan: ${paymentPlan.plan_label} (Total: ${formatCents(paymentPlan.total_cents)})`);
    }
    textLines.push('', `View or print signed proposal: ${viewUrl}`);
    if (signedPdfUrl) {
      textLines.push(`Executed PDF link: ${signedPdfUrl}`);
    }

    const recordSection = proposalRecordHtml
      ? `<hr style="margin:24px 0;border:none;border-top:1px solid #e5e7eb;">
         <h3 style="margin:0 0 12px;font-size:15px;">Signed Proposal Record</h3>
         <div style="font-size:14px;line-height:1.55;color:#1f2937;">${proposalRecordHtml}</div>`
      : '';

    const html = this.wrapHtml({
      title: subject,
      bodyHtml: `
        <p>Hello ${esc(signerName)},</p>
        <p>Your signature on <strong>${esc(proposalTitle)}</strong> has been recorded. Keep this email for your records.</p>
        <p><strong>Signed at (UTC):</strong> ${esc(signedAtIso)}<br>
        <strong>Consent version:</strong> <code>${esc(consentVersionId)}</code><br>
        <strong>Frozen Document SHA-256:</strong> <code style="word-break:break-all;">${esc(documentSha256)}</code></p>
        ${summaryHtml}
        ${this.buttonHtml('View or Print Signed Proposal', viewUrl)}
        ${signedPdfUrl ? `<p><strong>Executed PDF:</strong> <a href="${esc(signedPdfUrl)}">${esc(signedPdfUrl)}</a></p>` : ''}
        ${recordSection}
      `,
    });

    return { subject, text: textLines.join('\n'), html };
  }

  buildOperatorNotificationEmail({
    proposalId,
    proposalTitle,
    signerName,
    signerEmail,
    signedAtIso,
    selectedOptions,
    paymentPlan,
    evidenceHmac,
    documentSha256 = '',
    adminUrl,
    signedPdfUrl = null,
    wasLost = false,
    lostReason = null,
    proposalRecordHtml = '',
  }) {
    const subject = wasLost
      ? `[Lost -> Signed] Proposal #${proposalId} "${proposalTitle}" was signed`
      : `Proposal signed: "${proposalTitle}" (#${proposalId})`;
    const summaryHtml = this.buildSignedSummaryRows({ selectedOptions, paymentPlan });

    const lostBanner = wasLost
      ? `<p style="padding:12px;background:#fef3c7;border:1px solid #f59e0b;border-radius:6px;"><strong>Notice:</strong> This proposal had previously been marked <strong>lost</strong> (${esc(lostReason || 'unspecified')}). Signing cleared its lost status and recorded a <code>lost_cleared_on_sign</code> audit event.</p>`
      : '';

    const textLines = [
      `Proposal #${proposalId}: ${proposalTitle}`,
      wasLost ? `NOTE: Previously marked lost (${lostReason || 'unspecified'}). Lost state has been cleared.` : '',
      `Signer: ${signerName} <${signerEmail}>`,
      `Signed at (UTC): ${signedAtIso}`,
      documentSha256 ? `Frozen Document SHA-256: ${documentSha256}` : '',
      `Evidence HMAC: ${evidenceHmac}`,
      selectedOptions && selectedOptions.length ? `Selected options: ${selectedOptions.join(', ')}` : '',
      paymentPlan ? `Payment plan: ${paymentPlan.plan_label} (Total: ${formatCents(paymentPlan.total_cents)})` : '',
      `Admin record: ${adminUrl}`,
      signedPdfUrl ? `Executed PDF: ${signedPdfUrl}` : '',
    ].filter(Boolean);

    const recordSection = proposalRecordHtml
      ? `<hr style="margin:24px 0;border:none;border-top:1px solid #e5e7eb;">
         <h3 style="margin:0 0 12px;font-size:15px;">Signed Proposal Record</h3>
         <div style="font-size:14px;line-height:1.55;color:#1f2937;">${proposalRecordHtml}</div>`
      : '';

    const html = this.wrapHtml({
      title: subject,
      bodyHtml: `
        ${lostBanner}
        <p><strong>${esc(proposalTitle)}</strong> (#${proposalId}) has been signed by <strong>${esc(signerName)}</strong> (${esc(signerEmail)}).</p>
        <p><strong>Signed at (UTC):</strong> ${esc(signedAtIso)}<br>
        ${documentSha256 ? `<strong>Frozen Document SHA-256:</strong> <code style="word-break:break-all;">${esc(documentSha256)}</code><br>` : ''}
        <strong>Evidence HMAC:</strong> <code style="word-break:break-all;">${esc(evidenceHmac)}</code></p>
        ${summaryHtml}
        ${this.buttonHtml('Open in Admin', adminUrl)}
        ${signedPdfUrl ? `<p><strong>Executed PDF:</strong> <a href="${esc(signedPdfUrl)}">${esc(signedPdfUrl)}</a></p>` : ''}
        ${recordSection}
      `,
    });

    return { subject, text: textLines.join('\n'), html };
  }
}

module.exports = { Mailer };
