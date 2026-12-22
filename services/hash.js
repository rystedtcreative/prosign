'use strict';

const crypto = require('node:crypto');

function sha256(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('hex');
}

function hashToken(rawToken) {
  if (typeof rawToken !== 'string' || rawToken.length === 0) return null;
  return sha256(rawToken);
}

function isValidHexToken(token, expectedHexLen = 64) {
  if (typeof token !== 'string' || token.length !== expectedHexLen) return false;
  return /^[0-9a-f]+$/.test(token);
}

function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length || a.length === 0 || a.length % 2 !== 0) return false;
  if (!/^[0-9a-fA-F]+$/.test(a) || !/^[0-9a-fA-F]+$/.test(b)) return false;
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function normalizeName(name) {
  return String(name || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Canonical string sealed with HMAC-SHA256 at signing time.
 * Covers proposal ID, signer ID, normalized name, UTC timestamp, frozen HTML hash,
 * consent version ID + SHA-256, signature storage key + SHA-256, selected options,
 * and server-computed payment plan figures.
 */
function buildEvidencePayload({
  proposalId,
  signerId,
  signerName,
  signedAtIso,
  frozenHtmlSha256,
  consentVersionId,
  consentSha256,
  storageKey,
  signatureSha256 = '',
  selectedOptions = [],
  paymentPlan = null,
}) {
  const canonical = {
    v: 1,
    proposal_id: Number(proposalId),
    signer_id: Number(signerId),
    signer_name_normalized: normalizeName(signerName),
    signed_at: String(signedAtIso),
    frozen_html_sha256: String(frozenHtmlSha256),
    consent_version_id: String(consentVersionId),
    consent_sha256: String(consentSha256),
    storage_key: String(storageKey),
    signature_sha256: String(signatureSha256 || ''),
    selected_options: Array.isArray(selectedOptions) ? selectedOptions.map(String) : [],
    payment_plan: paymentPlan
      ? {
          plan_id: String(paymentPlan.plan_id || ''),
          base_cents: Number(paymentPlan.base_cents || 0),
          fee_cents: Number(paymentPlan.fee_cents || 0),
          total_cents: Number(paymentPlan.total_cents || 0),
          months: Number(paymentPlan.months || 0),
          per_month_cents: Number(paymentPlan.per_month_cents || 0),
        }
      : null,
  };
  return JSON.stringify(canonical);
}

function signEvidence(payload, secret) {
  if (!secret || typeof secret !== 'string') {
    throw new Error('HASH_SECRET is required to compute evidence HMAC.');
  }
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

function verifyEvidence(payload, expectedHmacHex, secret) {
  if (!expectedHmacHex || !secret) return false;
  const computed = signEvidence(payload, secret);
  return timingSafeEqualHex(computed, expectedHmacHex);
}

module.exports = {
  sha256,
  randomToken,
  hashToken,
  isValidHexToken,
  timingSafeEqualHex,
  normalizeName,
  buildEvidencePayload,
  signEvidence,
  verifyEvidence,
};
