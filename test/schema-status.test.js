'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  STATUSES,
  LOST_REASONS,
  lostTransitionError,
  reopenTargetStatus,
  canRemindStatus,
  normalizeLostReason,
  normalizeLostNote,
} = require('../services/proposals');
const { startTestServer, SAMPLE_MARKUP } = require('./helpers');

test('status machine pure rules match specification', () => {
  assert.deepEqual(STATUSES, ['draft', 'sent', 'viewed', 'signed', 'expired', 'lost']);
  assert.deepEqual(LOST_REASONS, ['declined', 'chose_competitor', 'no_response', 'budget', 'other']);

  // Mark lost allowed only from sent or viewed
  assert.equal(lostTransitionError('sent'), null);
  assert.equal(lostTransitionError('viewed'), null);
  for (const s of ['draft', 'signed', 'expired', 'lost']) {
    const err = lostTransitionError(s);
    assert.ok(err && err.status === 409 && err.code === 'invalid_transition');
  }

  // Reopen target restores viewed if viewed audit exists or prev was viewed, else sent
  assert.equal(reopenTargetStatus('sent', false), 'sent');
  assert.equal(reopenTargetStatus('sent', true), 'viewed');
  assert.equal(reopenTargetStatus('viewed', false), 'viewed');
  assert.equal(reopenTargetStatus('viewed', true), 'viewed');
  assert.equal(reopenTargetStatus(null, false), 'sent');
  assert.equal(reopenTargetStatus(null, true), 'viewed');

  // Remind refused for signed, expired, lost
  assert.equal(canRemindStatus('draft'), true);
  assert.equal(canRemindStatus('sent'), true);
  assert.equal(canRemindStatus('viewed'), true);
  assert.equal(canRemindStatus('signed'), false);
  assert.equal(canRemindStatus('expired'), false);
  assert.equal(canRemindStatus('lost'), false);

  // Lost reason & note validation
  assert.equal(normalizeLostReason(' budget '), 'budget');
  assert.throws(() => normalizeLostReason('DECLINED'), /Invalid lost reason/);
  assert.throws(() => normalizeLostReason(''), /Invalid lost reason/);
  assert.equal(normalizeLostNote('  '), null);
  assert.equal(normalizeLostNote('a'.repeat(2000)).length, 2000);
  assert.throws(() => normalizeLostNote('a'.repeat(2001)), /2000/);
});

test('full lifecycle transitions: draft -> sent -> lost -> reopen -> duplicate & draft-only delete', async () => {
  const srv = await startTestServer();
  try {
    const { proposals, inviter } = srv.ctx.services;

    // 1. Create draft
    const draft = proposals.createDraft({ title: 'Lifecycle Proposal', markup: SAMPLE_MARKUP });
    assert.equal(draft.status, 'draft');
    assert.equal(draft.client_name, 'Acme Example LLC');
    assert.equal(draft.amount_cents, 300000); // Core Site $3,000 (optional & monthly excluded)

    // 2. Duplicate works and produces a new draft
    const dup = proposals.duplicateProposal(draft.id);
    assert.notEqual(dup.id, draft.id);
    assert.equal(dup.status, 'draft');
    assert.equal(dup.title, 'Lifecycle Proposal (Copy)');

    // 3. Draft-only delete works on dup
    const del = proposals.deleteDraft(dup.id);
    assert.equal(del.deleted, true);

    // 4. First invite moves draft -> sent and freezes HTML
    await inviter.addSignerAndInvite(draft.id, { name: 'Ada Example', email: 'ada@example.com' });
    const sent = proposals.getSummaryById(draft.id);
    assert.equal(sent.status, 'sent');
    assert.ok(sent.frozen_at);

    // 5. Editing or deleting a sent proposal is refused with 409
    assert.throws(() => proposals.updateDraft(draft.id, { title: 'Changed', markup: SAMPLE_MARKUP }), (err) => err.status === 409);
    assert.throws(() => proposals.deleteDraft(draft.id), (err) => err.status === 409);

    // 6. Mark lost from sent, then reopen -> restores sent (no view recorded yet)
    const lost = proposals.markLost(draft.id, { reason: 'no_response', note: 'Follow up in Q4' });
    assert.equal(lost.status, 'lost');
    assert.equal(lost.lost_reason, 'no_response');
    assert.equal(lost.lost_note, 'Follow up in Q4');

    const reopenedSent = proposals.reopenProposal(draft.id);
    assert.equal(reopenedSent.status, 'sent');
    assert.equal(reopenedSent.lost_reason, null);

    // 7. Record a view, mark lost, reopen -> restores viewed
    proposals.logAudit({ proposalId: draft.id, eventType: 'viewed' });
    srv.ctx.db.prepare("UPDATE proposals SET status = 'viewed' WHERE id = ?").run(draft.id);
    proposals.markLost(draft.id, { reason: 'budget' });
    const reopenedViewed = proposals.reopenProposal(draft.id);
    assert.equal(reopenedViewed.status, 'viewed');

    // 8. Expiry transitions proposal to expired when all signers are expired and none signed
    const signerRow = srv.ctx.db.prepare('SELECT id FROM signers WHERE proposal_id = ?').get(draft.id);
    srv.ctx.db
      .prepare('UPDATE signers SET token_expires = ? WHERE id = ?')
      .run('2020-01-01T00:00:00.000Z', signerRow.id);

    proposals.recordSignerExpired(draft.id, signerRow.id);
    proposals.recordSignerExpired(draft.id, signerRow.id); // idempotent: only 1 audit row!

    const expiredSummary = proposals.getSummaryById(draft.id);
    assert.equal(expiredSummary.status, 'expired');
    const expiredAudits = srv.ctx.db
      .prepare("SELECT COUNT(*) AS n FROM audit_events WHERE proposal_id = ? AND event_type = 'expired'")
      .get(draft.id);
    assert.equal(expiredAudits.n, 1);
  } finally {
    await srv.close();
  }
});
