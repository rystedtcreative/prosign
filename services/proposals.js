'use strict';

const { ApiError } = require('./api-error');
const { VALID_BLOCKS_HINT, validateMarkup, parseMarkup, extractMeta, computeSelectionBaseCents } = require('./parser');
const { renderBlocks } = require('./renderer');
const { sha256, buildEvidencePayload, verifyEvidence } = require('./hash');
const { withTransaction } = require('../db/database');

const STATUSES = Object.freeze(['draft', 'sent', 'viewed', 'signed', 'expired', 'lost']);
const OPEN_STATUSES = Object.freeze(['sent', 'viewed']);
const LOST_REASONS = Object.freeze(['declined', 'chose_competitor', 'no_response', 'budget', 'other']);

const AMOUNT_BANDS = Object.freeze({
  under_2500: { min: null, max: 250000 },
  '2500_5000': { min: 250000, max: 500000 },
  '5000_10000': { min: 500000, max: 1000000 },
  '10000_plus': { min: 1000000, max: null },
});

function parseId(raw) {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) return raw;
  const s = String(raw || '').trim();
  if (!/^\d+$/.test(s)) {
    throw new ApiError('invalid_request', 'Invalid proposal ID.', 400);
  }
  const n = Number.parseInt(s, 10);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new ApiError('invalid_request', 'Invalid proposal ID.', 400);
  }
  return n;
}

function normalizeLostReason(reason) {
  if (typeof reason !== 'string') {
    throw new ApiError('invalid_request', `reason must be one of: ${LOST_REASONS.join(', ')}.`, 400);
  }
  const cleaned = reason.trim();
  if (!LOST_REASONS.includes(cleaned)) {
    throw new ApiError('invalid_request', `Invalid lost reason "${cleaned}". Allowed: ${LOST_REASONS.join(', ')}.`, 400);
  }
  return cleaned;
}

function normalizeLostNote(note) {
  if (note === undefined || note === null) return null;
  const cleaned = String(note).trim();
  if (!cleaned) return null;
  if (cleaned.length > 2000) {
    throw new ApiError('invalid_request', 'Lost note must be 2000 characters or fewer.', 400);
  }
  return cleaned;
}

function lostTransitionError(status) {
  if (OPEN_STATUSES.includes(status)) return null;
  return new ApiError(
    'invalid_transition',
    `Cannot mark proposal lost from status "${status}". Only sent or viewed proposals can be marked lost.`,
    409
  );
}

function reopenTargetStatus(lostPrevStatus, wasViewed) {
  if (wasViewed || lostPrevStatus === 'viewed') return 'viewed';
  return 'sent';
}

function canRemindStatus(status) {
  return !['signed', 'expired', 'lost'].includes(status);
}

function canInviteStatus(status) {
  return !['signed', 'expired', 'lost'].includes(status);
}

function escapeLike(str) {
  return String(str).replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function parseDateBound(raw, endOfDay = false) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    return endOfDay ? `${s}T23:59:59.999Z` : `${s}T00:00:00.000Z`;
  }
  const parsed = Date.parse(s);
  if (Number.isNaN(parsed)) {
    throw new ApiError('invalid_request', `Invalid date value "${s}". Use YYYY-MM-DD or ISO-8601.`, 400);
  }
  return new Date(parsed).toISOString();
}

function parseBoolParam(val) {
  return val === true || val === 'true' || val === '1';
}

function lostFieldsFor(row) {
  if (!row || row.status !== 'lost') {
    return { lost_at: null, lost_by: null, lost_reason: null, lost_note: null };
  }
  return {
    lost_at: row.lost_at || null,
    lost_by: row.lost_by || null,
    lost_reason: row.lost_reason || null,
    lost_note: row.lost_note || null,
  };
}

function parseJsonSafe(raw, fallback) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function selectedAmountFromSignerRow(row) {
  if (!row) return null;
  const plan = parseJsonSafe(row.payment_plan_json, null);
  if (plan && Number.isFinite(Number(plan.base_cents))) {
    return Number(plan.base_cents);
  }
  return null;
}

function toSummary(row) {
  return {
    id: row.id,
    title: row.title,
    client_name: row.client_name || null,
    amount_cents: row.amount_cents !== null && row.amount_cents !== undefined ? Number(row.amount_cents) : null,
    selected_amount_cents:
      row.selected_amount_cents !== null && row.selected_amount_cents !== undefined
        ? Number(row.selected_amount_cents)
        : null,
    status: row.status,
    created_at: row.created_at,
    updated_at: row.updated_at,
    frozen_at: row.frozen_at || null,
    last_send: row.last_send || null,
    last_view: row.last_view || null,
    latest_signer: row.latest_signer_id
      ? {
          id: row.latest_signer_id,
          name: row.latest_signer_name,
          email: row.latest_signer_email,
          signed_at: row.latest_signer_signed_at || null,
        }
      : null,
    ...lostFieldsFor(row),
  };
}

class ProposalService {
  constructor({ db, config, storage, plans, consent }) {
    this.db = db;
    this.config = config;
    this.storage = storage;
    this.plans = plans;
    this.consent = consent;
  }

  logAudit({ proposalId, signerId = null, eventType, ip = null, userAgent = null, metadata = null }) {
    this.db
      .prepare(
        `INSERT INTO audit_events (proposal_id, signer_id, event_type, ip_address, user_agent, metadata_json)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        proposalId,
        signerId,
        eventType,
        ip || null,
        userAgent ? String(userAgent).slice(0, 500) : null,
        metadata ? JSON.stringify(metadata) : null
      );
  }

  compileMarkup(markup, proposalId = 'draft') {
    try {
      validateMarkup(markup);
    } catch (err) {
      throw new ApiError('invalid_markup', err.message, 422);
    }
    const warnings = [];
    const blocks = parseMarkup(markup, { warnings });
    if (blocks.length === 0) {
      throw new ApiError('invalid_markup', `Proposal markup must contain at least one recognized block. ${VALID_BLOCKS_HINT}`, 422);
    }
    const meta = extractMeta(blocks);
    const html = renderBlocks(blocks, {
      proposalId,
      plans: this.plans,
      consent: this.consent,
    });
    return { blocks, meta, html, warnings };
  }

  createDraft({ title, markup, by = 'admin', ip = null, userAgent = null }) {
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle || cleanTitle.length > 255) {
      throw new ApiError('invalid_request', 'title is required (max 255 characters).', 400);
    }
    if (typeof markup !== 'string' || !markup.trim()) {
      throw new ApiError('invalid_markup', 'markup is required.', 422);
    }

    const compiled = this.compileMarkup(markup, 'draft');

    return withTransaction(this.db, () => {
      const info = this.db
        .prepare(
          `INSERT INTO proposals (title, client_name, amount_cents, content_markup, content_html, status)
           VALUES (?, ?, ?, ?, ?, 'draft')`
        )
        .run(cleanTitle, compiled.meta.client_name, compiled.meta.amount_cents, markup, compiled.html);

      const id = Number(info.lastInsertRowid);
      const finalHtml = renderBlocks(compiled.blocks, {
        proposalId: id,
        plans: this.plans,
        consent: this.consent,
      });
      this.db.prepare('UPDATE proposals SET content_html = ? WHERE id = ?').run(finalHtml, id);

      this.logAudit({
        proposalId: id,
        eventType: 'proposal_created',
        ip,
        userAgent,
        metadata: { by },
      });

      return { ...this.getSummaryById(id), warnings: compiled.warnings };
    });
  }

  updateDraft(id, { title, markup }) {
    const proposalId = parseId(id);
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle || cleanTitle.length > 255) {
      throw new ApiError('invalid_request', 'title is required (max 255 characters).', 400);
    }
    if (typeof markup !== 'string' || !markup.trim()) {
      throw new ApiError('invalid_markup', 'markup is required.', 422);
    }

    return withTransaction(this.db, () => {
      const existing = this.db.prepare('SELECT id, status, frozen_at FROM proposals WHERE id = ?').get(proposalId);
      if (!existing) {
        throw new ApiError('not_found', 'Proposal not found.', 404);
      }
      if (existing.status !== 'draft' || existing.frozen_at) {
        throw new ApiError(
          'proposal_frozen',
          'Proposal is frozen after the first invite and can no longer be edited. Duplicate it into a new draft instead.',
          409
        );
      }

      const compiled = this.compileMarkup(markup, proposalId);
      this.db
        .prepare(
          `UPDATE proposals
           SET title = ?, client_name = ?, amount_cents = ?, content_markup = ?, content_html = ?,
               updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           WHERE id = ?`
        )
        .run(cleanTitle, compiled.meta.client_name, compiled.meta.amount_cents, markup, compiled.html, proposalId);

      return this.getSummaryById(proposalId);
    });
  }

  duplicateProposal(id, { by = 'admin', ip = null, userAgent = null } = {}) {
    const sourceId = parseId(id);
    const source = this.db
      .prepare('SELECT id, title, content_markup FROM proposals WHERE id = ?')
      .get(sourceId);
    if (!source) {
      throw new ApiError('not_found', 'Proposal not found.', 404);
    }
    const baseTitle = source.title.replace(/\s*\(Copy\)$/i, '').slice(0, 240);
    const newTitle = `${baseTitle} (Copy)`;
    return this.createDraft({
      title: newTitle,
      markup: source.content_markup,
      by,
      ip,
      userAgent,
    });
  }

  deleteDraft(id) {
    const proposalId = parseId(id);
    return withTransaction(this.db, () => {
      const existing = this.db.prepare('SELECT id, status FROM proposals WHERE id = ?').get(proposalId);
      if (!existing) {
        throw new ApiError('not_found', 'Proposal not found.', 404);
      }
      if (existing.status !== 'draft') {
        throw new ApiError(
          'invalid_transition',
          `Cannot delete proposal in status "${existing.status}". Only draft proposals can be deleted.`,
          409
        );
      }
      this.db.prepare('DELETE FROM proposals WHERE id = ?').run(proposalId);
      return { deleted: true, id: proposalId };
    });
  }

  /**
   * Freezes the rendered HTML & its SHA-256 on first invite so the client-visible document
   * can never change after being sent.
   */
  freezeOnFirstInvite(proposalId, { ip = null, userAgent = null } = {}) {
    const row = this.db
      .prepare('SELECT id, content_markup, content_html, frozen_at, frozen_html_sha256, status FROM proposals WHERE id = ?')
      .get(proposalId);
    if (!row) {
      throw new ApiError('not_found', 'Proposal not found.', 404);
    }
    if (row.frozen_at && row.frozen_html_sha256) {
      return { frozenAt: row.frozen_at, frozenHtmlSha256: row.frozen_html_sha256, contentHtml: row.content_html };
    }

    // Re-render freshly with current plans/consent at freeze time to ensure canonical HTML
    const compiled = this.compileMarkup(row.content_markup, proposalId);
    const nowIso = new Date().toISOString();
    const htmlHash = sha256(compiled.html);

    this.db
      .prepare(
        `UPDATE proposals
         SET content_html = ?, client_name = ?, amount_cents = ?,
             frozen_at = ?, frozen_html_sha256 = ?,
             frozen_consent_version_id = ?, frozen_consent_sha256 = ?,
             frozen_consent_html = ?, frozen_consent_electronic_label = ?, frozen_consent_intent_label = ?,
             status = CASE WHEN status = 'draft' THEN 'sent' ELSE status END,
             updated_at = ?
         WHERE id = ?`
      )
      .run(
        compiled.html,
        compiled.meta.client_name,
        compiled.meta.amount_cents,
        nowIso,
        htmlHash,
        this.consent.versionId,
        this.consent.sha256,
        this.consent.bodyHtml,
        this.consent.electronicLabel,
        this.consent.intentLabel,
        nowIso,
        proposalId
      );

    this.logAudit({
      proposalId,
      eventType: 'document_frozen',
      ip,
      userAgent,
      metadata: { frozen_html_sha256: htmlHash, consent_version_id: this.consent.versionId },
    });

    return { frozenAt: nowIso, frozenHtmlSha256: htmlHash, contentHtml: compiled.html };
  }

  markLost(id, { reason, note, by = 'admin', ip = null, userAgent = null }) {
    const proposalId = parseId(id);
    const cleanReason = normalizeLostReason(reason);
    const cleanNote = normalizeLostNote(note);

    return withTransaction(this.db, () => {
      const existing = this.db.prepare('SELECT id, status FROM proposals WHERE id = ?').get(proposalId);
      if (!existing) {
        throw new ApiError('not_found', 'Proposal not found.', 404);
      }
      const err = lostTransitionError(existing.status);
      if (err) throw err;

      const nowIso = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE proposals
           SET status = 'lost', lost_at = ?, lost_by = ?, lost_reason = ?, lost_note = ?,
               lost_prev_status = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(nowIso, by, cleanReason, cleanNote, existing.status, nowIso, proposalId);

      this.logAudit({
        proposalId,
        eventType: 'marked_lost',
        ip,
        userAgent,
        metadata: {
          reason: cleanReason,
          note: cleanNote,
          by,
          prev_status: existing.status,
        },
      });

      return this.getProposalDetail(proposalId);
    });
  }

  reopenProposal(id, { by = 'admin', ip = null, userAgent = null } = {}) {
    const proposalId = parseId(id);

    return withTransaction(this.db, () => {
      const existing = this.db
        .prepare('SELECT id, status, lost_prev_status, lost_reason, lost_at FROM proposals WHERE id = ?')
        .get(proposalId);
      if (!existing) {
        throw new ApiError('not_found', 'Proposal not found.', 404);
      }
      if (existing.status !== 'lost') {
        throw new ApiError('invalid_transition', `Cannot reopen proposal in status "${existing.status}". Only lost proposals can be reopened.`, 409);
      }

      const viewedRow = this.db
        .prepare("SELECT 1 AS found FROM audit_events WHERE proposal_id = ? AND event_type = 'viewed' LIMIT 1")
        .get(proposalId);
      const nextStatus = reopenTargetStatus(existing.lost_prev_status, Boolean(viewedRow));
      const nowIso = new Date().toISOString();

      this.db
        .prepare(
          `UPDATE proposals
           SET status = ?, lost_at = NULL, lost_by = NULL, lost_reason = NULL, lost_note = NULL,
               lost_prev_status = NULL, updated_at = ?
           WHERE id = ?`
        )
        .run(nextStatus, nowIso, proposalId);

      this.logAudit({
        proposalId,
        eventType: 'reopened',
        ip,
        userAgent,
        metadata: {
          by,
          restored_status: nextStatus,
          lost_reason: existing.lost_reason,
          lost_at: existing.lost_at,
        },
      });

      return this.getProposalDetail(proposalId);
    });
  }

  /**
   * Records a single 'expired' audit row for this signer (idempotent per signer),
   * and transitions the proposal status to 'expired' when all signers have expired and nobody has signed.
   */
  recordSignerExpired(proposalId, signerId, { ip = null, userAgent = null, nowIso = new Date().toISOString() } = {}) {
    return withTransaction(this.db, () => {
      const signer = this.db
        .prepare('SELECT id, expired_logged FROM signers WHERE id = ? AND proposal_id = ?')
        .get(signerId, proposalId);
      if (signer && !signer.expired_logged) {
        this.db.prepare('UPDATE signers SET expired_logged = 1 WHERE id = ?').run(signerId);
        this.logAudit({
          proposalId,
          signerId,
          eventType: 'expired',
          ip,
          userAgent,
          metadata: { signer_id: signerId },
        });
      }

      const signers = this.db
        .prepare('SELECT id, signed_at, token_expires FROM signers WHERE proposal_id = ?')
        .all(proposalId);
      const anySigned = signers.some((s) => Boolean(s.signed_at));
      const allExpired = signers.length > 0 && signers.every((s) => Date.parse(s.token_expires) <= Date.parse(nowIso));

      if (!anySigned && allExpired) {
        this.db
          .prepare(
            `UPDATE proposals
             SET status = 'expired', updated_at = ?
             WHERE id = ? AND status NOT IN ('signed', 'expired')`
          )
          .run(nowIso, proposalId);
      }
    });
  }

  getSummaryById(id) {
    const proposalId = parseId(id);
    const row = this.db
      .prepare(
        `SELECT p.*,
                ls.id AS latest_signer_id,
                ls.name AS latest_signer_name,
                ls.email AS latest_signer_email,
                ls.signed_at AS latest_signer_signed_at,
                (SELECT MAX(created_at) FROM audit_events WHERE proposal_id = p.id AND event_type = 'invite_sent') AS last_send,
                (SELECT MAX(created_at) FROM audit_events WHERE proposal_id = p.id AND event_type = 'viewed') AS last_view
         FROM proposals p
         LEFT JOIN signers ls ON ls.id = (
           SELECT id FROM signers WHERE proposal_id = p.id ORDER BY id DESC LIMIT 1
         )
         WHERE p.id = ?`
      )
      .get(proposalId);
    if (!row) return null;
    return this.withSelectedAmount(toSummary(row));
  }

  selectedAmountCentsForProposal(proposalId) {
    const signer = this.db
      .prepare(
        `SELECT payment_plan_json, selected_options_json
         FROM signers
         WHERE proposal_id = ? AND signed_at IS NOT NULL
         ORDER BY signed_at ASC, id ASC
         LIMIT 1`
      )
      .get(proposalId);
    const fromPlan = selectedAmountFromSignerRow(signer);
    if (fromPlan !== null) return fromPlan;
    if (!signer) return null;
    const proposal = this.db.prepare('SELECT content_markup FROM proposals WHERE id = ?').get(proposalId);
    if (!proposal) return null;
    const selected = parseJsonSafe(signer.selected_options_json, []);
    const blocks = parseMarkup(proposal.content_markup);
    return computeSelectionBaseCents(blocks, selected).baseCents;
  }

  withSelectedAmount(summary) {
    if (!summary) return summary;
    return {
      ...summary,
      selected_amount_cents: this.selectedAmountCentsForProposal(summary.id),
    };
  }

  /**
   * API-safe detail: includes markup and signers list, NEVER includes tokens, hashes,
   * evidence HMAC, signature file paths, IPs, user agents, or rendered HTML.
   */
  getProposalDetail(id) {
    const proposalId = parseId(id);
    const summary = this.getSummaryById(proposalId);
    if (!summary) {
      throw new ApiError('not_found', 'Proposal not found.', 404);
    }
    const raw = this.db.prepare('SELECT content_markup FROM proposals WHERE id = ?').get(proposalId);
    const signers = this.db
      .prepare(
        `SELECT id, name, email, signed_at, token_expires, created_at
         FROM signers WHERE proposal_id = ? ORDER BY id ASC`
      )
      .all(proposalId);

    return {
      ...summary,
      content_markup: raw.content_markup,
      signers,
    };
  }

  getAdminProposal(id) {
    const proposalId = parseId(id);
    const proposal = this.db.prepare('SELECT * FROM proposals WHERE id = ?').get(proposalId);
    if (!proposal) return null;
    const signers = this.db
      .prepare('SELECT * FROM signers WHERE proposal_id = ? ORDER BY id ASC')
      .all(proposalId);
    const reviewers = this.db
      .prepare('SELECT * FROM reviewers WHERE proposal_id = ? ORDER BY id ASC')
      .all(proposalId);
    const auditEvents = this.db
      .prepare('SELECT * FROM audit_events WHERE proposal_id = ? ORDER BY created_at ASC, id ASC')
      .all(proposalId);

    return { proposal, signers, reviewers, auditEvents };
  }

  pipelineSummary() {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS open_count, COALESCE(SUM(amount_cents), 0) AS open_cents
         FROM proposals
         WHERE status IN ('sent', 'viewed')`
      )
      .get();
    const signedRows = this.db
      .prepare(`SELECT id, amount_cents FROM proposals WHERE status = 'signed'`)
      .all();
    let signedCents = 0;
    for (const signed of signedRows) {
      const selected = this.selectedAmountCentsForProposal(signed.id);
      signedCents += selected !== null ? selected : Number(signed.amount_cents || 0);
    }
    return {
      open_count: Number(row.open_count || 0),
      open_cents: Number(row.open_cents || 0),
      signed_count: signedRows.length,
      signed_cents: signedCents,
    };
  }

  listProposals(query = {}) {
    const open = parseBoolParam(query.open);
    const noReply = parseBoolParam(query.no_reply);
    const unsigned = parseBoolParam(query.unsigned);
    const status = query.status ? String(query.status).trim() : '';

    const mutexCount = [open, noReply, unsigned, Boolean(status)].filter(Boolean).length;
    if (mutexCount > 1) {
      throw new ApiError(
        'invalid_request',
        'Filters open, no_reply, unsigned, and status are mutually exclusive.',
        400
      );
    }

    if (status && !STATUSES.includes(status)) {
      throw new ApiError('invalid_request', `Invalid status "${status}". Allowed: ${STATUSES.join(', ')}.`, 400);
    }

    const where = [];
    const params = [];

    if (open) {
      where.push("p.status IN ('sent', 'viewed')");
    } else if (noReply) {
      where.push("p.status = 'sent'");
    } else if (unsigned) {
      where.push("p.status IN ('sent', 'viewed') AND ls.id IS NOT NULL AND ls.signed_at IS NULL");
    } else if (status) {
      where.push('p.status = ?');
      params.push(status);
    }

    if (query.client) {
      where.push("p.client_name LIKE ? ESCAPE '\\'");
      params.push(`%${escapeLike(String(query.client).trim())}%`);
    }

    if (query.title) {
      where.push("p.title LIKE ? ESCAPE '\\'");
      params.push(`%${escapeLike(String(query.title).trim())}%`);
    }

    if (query.signer) {
      const pattern = `%${escapeLike(String(query.signer).trim())}%`;
      where.push("(ls.name LIKE ? ESCAPE '\\' OR ls.email LIKE ? ESCAPE '\\')");
      params.push(pattern, pattern);
    }

    if (query.amount_band) {
      const bandKey = String(query.amount_band).trim();
      const band = AMOUNT_BANDS[bandKey];
      if (!band) {
        throw new ApiError(
          'invalid_request',
          `Invalid amount_band "${bandKey}". Allowed: ${Object.keys(AMOUNT_BANDS).join(', ')}.`,
          400
        );
      }
      if (band.min !== null) {
        where.push('p.amount_cents >= ?');
        params.push(band.min);
      }
      if (band.max !== null) {
        where.push('p.amount_cents < ?');
        params.push(band.max);
      }
    }

    if (query.amount_min_cents !== undefined && query.amount_min_cents !== '') {
      const min = Number.parseInt(String(query.amount_min_cents), 10);
      if (!Number.isFinite(min) || min < 0) {
        throw new ApiError('invalid_request', 'amount_min_cents must be a non-negative integer.', 400);
      }
      where.push('p.amount_cents >= ?');
      params.push(min);
    }

    if (query.amount_max_cents !== undefined && query.amount_max_cents !== '') {
      const max = Number.parseInt(String(query.amount_max_cents), 10);
      if (!Number.isFinite(max) || max < 0) {
        throw new ApiError('invalid_request', 'amount_max_cents must be a non-negative integer.', 400);
      }
      where.push('p.amount_cents <= ?');
      params.push(max);
    }

    const sentAfter = parseDateBound(query.sent_after, false);
    const sentBefore = parseDateBound(query.sent_before, true);
    if (sentAfter) {
      where.push("(SELECT MAX(created_at) FROM audit_events WHERE proposal_id = p.id AND event_type = 'invite_sent') >= ?");
      params.push(sentAfter);
    }
    if (sentBefore) {
      where.push("(SELECT MAX(created_at) FROM audit_events WHERE proposal_id = p.id AND event_type = 'invite_sent') <= ?");
      params.push(sentBefore);
    }

    const createdAfter = parseDateBound(query.created_after, false);
    const createdBefore = parseDateBound(query.created_before, true);
    if (createdAfter) {
      where.push('p.created_at >= ?');
      params.push(createdAfter);
    }
    if (createdBefore) {
      where.push('p.created_at <= ?');
      params.push(createdBefore);
    }

    const rawLimit = query.limit !== undefined && query.limit !== '' ? Number.parseInt(String(query.limit), 10) : 50;
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 100) : 50;
    const rawOffset = query.offset !== undefined && query.offset !== '' ? Number.parseInt(String(query.offset), 10) : 0;
    const offset = Number.isFinite(rawOffset) ? Math.max(rawOffset, 0) : 0;

    const activitySort = open || noReply || unsigned || Boolean(sentAfter) || Boolean(sentBefore);
    const orderBy = activitySort
      ? 'CASE WHEN last_send IS NULL THEN 1 ELSE 0 END ASC, last_send ASC, p.id DESC'
      : 'p.created_at DESC, p.id DESC';

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const sql = `
      SELECT p.*,
             ls.id AS latest_signer_id,
             ls.name AS latest_signer_name,
             ls.email AS latest_signer_email,
             ls.signed_at AS latest_signer_signed_at,
             (SELECT MAX(created_at) FROM audit_events WHERE proposal_id = p.id AND event_type = 'invite_sent') AS last_send,
             (SELECT MAX(created_at) FROM audit_events WHERE proposal_id = p.id AND event_type = 'viewed') AS last_view
      FROM proposals p
      LEFT JOIN signers ls ON ls.id = (
        SELECT id FROM signers WHERE proposal_id = p.id ORDER BY id DESC LIMIT 1
      )
      ${whereSql}
      ORDER BY ${orderBy}
      LIMIT ? OFFSET ?
    `;

    const countSql = `
      SELECT COUNT(*) AS total
      FROM proposals p
      LEFT JOIN signers ls ON ls.id = (
        SELECT id FROM signers WHERE proposal_id = p.id ORDER BY id DESC LIMIT 1
      )
      ${whereSql}
    `;
    const totalRow = this.db.prepare(countSql).get(...params);

    const rows = this.db.prepare(sql).all(...params, limit, offset);
    return {
      proposals: rows.map((row) => this.withSelectedAmount(toSummary(row))),
      total: Number(totalRow ? totalRow.total : rows.length),
      limit,
      offset,
    };
  }

  /**
   * Recomputes the frozen HTML hash, signature PNG hash, and HMAC-SHA256 for every signed signer
   * on a proposal to confirm internal record integrity.
   */
  verifyProposalEvidence(id) {
    const proposalId = parseId(id);
    const data = this.getAdminProposal(proposalId);
    if (!data) {
      throw new ApiError('not_found', 'Proposal not found.', 404);
    }
    const { proposal, signers } = data;
    const signedSigners = signers.filter((s) => Boolean(s.signed_at));
    if (signedSigners.length === 0) {
      return { ok: false, reason: 'Proposal has no signatures yet.', checks: [] };
    }

    const currentHtmlSha256 = sha256(proposal.content_html || '');
    const htmlMatches = Boolean(proposal.frozen_html_sha256) && currentHtmlSha256 === proposal.frozen_html_sha256;

    const checks = signedSigners.map((s) => {
      let selectedOptions = [];
      let paymentPlan = null;
      try {
        selectedOptions = s.selected_options_json ? JSON.parse(s.selected_options_json) : [];
      } catch {
        selectedOptions = [];
      }
      try {
        paymentPlan = s.payment_plan_json ? JSON.parse(s.payment_plan_json) : null;
      } catch {
        paymentPlan = null;
      }

      const pngBuf = s.signature_storage_key ? this.storage.getBuffer(s.signature_storage_key) : null;
      const filePresent = Boolean(pngBuf);
      const fileHashMatches = filePresent && sha256(pngBuf) === s.signature_sha256;

      const payload = buildEvidencePayload({
        proposalId: proposal.id,
        signerId: s.id,
        signerName: s.signed_name || s.name,
        signedAtIso: s.signed_at,
        frozenHtmlSha256: proposal.frozen_html_sha256 || '',
        consentVersionId: s.consent_version_id || '',
        consentSha256: s.consent_sha256 || '',
        storageKey: s.signature_storage_key || '',
        signatureSha256: s.signature_sha256 || '',
        selectedOptions,
        paymentPlan,
      });

      const hmacMatches = verifyEvidence(payload, s.evidence_hmac || '', this.config.hashSecret);

      return {
        signer_id: s.id,
        signer_name: s.signed_name || s.name,
        signed_at: s.signed_at,
        html_hash_matches: htmlMatches,
        signature_file_present: filePresent,
        signature_hash_matches: fileHashMatches,
        hmac_matches: hmacMatches,
        valid: htmlMatches && filePresent && fileHashMatches && hmacMatches,
      };
    });

    return {
      ok: checks.every((c) => c.valid),
      frozen_html_sha256: proposal.frozen_html_sha256,
      checks,
    };
  }
}

module.exports = {
  STATUSES,
  OPEN_STATUSES,
  LOST_REASONS,
  AMOUNT_BANDS,
  parseId,
  normalizeLostReason,
  normalizeLostNote,
  lostTransitionError,
  reopenTargetStatus,
  canRemindStatus,
  canInviteStatus,
  lostFieldsFor,
  toSummary,
  ProposalService,
};
