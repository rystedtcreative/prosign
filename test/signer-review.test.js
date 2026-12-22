'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  startTestServer,
  SAMPLE_MARKUP,
  makeValidPngDataUrl,
} = require('./helpers');

function extractTokenFromMail(mail, prefix) {
  const re = new RegExp(`/${prefix}/([0-9a-f]{64})`);
  const m = String(mail.text || '').match(re);
  return m ? m[1] : null;
}

test('signer flow: hash-only tokens, rotation kills prior link, server-side plan math, consents, PNG checks, HMAC, emails, multi-signer, and lost-cleared-on-sign', async () => {
  const customPlans = [
    { id: 'full', label: 'Pay in Full', fee: 0, months: 0 },
    { id: 'plan_3', label: '3 Monthly Payments', fee: 0.1, months: 3 },
  ];
  const srv = await startTestServer({ plans: customPlans });
  try {
    const { proposals, inviter, reviewer } = srv.ctx.services;

    // 1. Create draft & send first invite
    const draft = proposals.createDraft({ title: 'Signer E2E Proposal', markup: SAMPLE_MARKUP });
    await inviter.addSignerAndInvite(draft.id, { name: 'Ada Example', email: 'ada@example.com' });

    const mails1 = srv.readCapturedMail();
    assert.equal(mails1.length, 1);
    const firstToken = extractTokenFromMail(mails1[0], 'sign');
    assert.ok(firstToken && firstToken.length === 64);

    // Raw token is NEVER stored in SQLite
    const signerRow1 = srv.ctx.db.prepare('SELECT * FROM signers WHERE proposal_id = ?').get(draft.id);
    assert.notEqual(signerRow1.invite_token_hash, firstToken);
    assert.equal(signerRow1.invite_token_hash.length, 64);

    // 2. Reminder rotates token and immediately kills the first link (404)
    const preview = inviter.createRemindPreview(draft.id);
    assert.equal(srv.readCapturedMail().length, 1); // preview does NOT send mail
    await inviter.confirmAndSendRemind(draft.id, { confirmToken: preview.confirm_token });
    const mails2 = srv.readCapturedMail();
    assert.equal(mails2.length, 2);
    const secondToken = extractTokenFromMail(mails2[1], 'sign');
    assert.ok(secondToken && secondToken !== firstToken);

    const oldLinkResp = await fetch(`${srv.baseUrl}/sign/${firstToken}`);
    assert.equal(oldLinkResp.status, 404);

    // Unknown and wrong-length tokens take the exact same 404 path
    assert.equal((await fetch(`${srv.baseUrl}/sign/short`)).status, 404);
    assert.equal((await fetch(`${srv.baseUrl}/sign/${'f'.repeat(64)}`)).status, 404);

    // 3. Opening fresh link advances sent -> viewed
    const viewResp = await fetch(`${srv.baseUrl}/sign/${secondToken}`);
    assert.equal(viewResp.status, 200);
    assert.equal(proposals.getSummaryById(draft.id).status, 'viewed');

    // 4. Mark proposal lost before signer submits — lost proposal can STILL be signed!
    proposals.markLost(draft.id, { reason: 'no_response', note: 'Went quiet' });
    assert.equal(proposals.getSummaryById(draft.id).status, 'lost');

    const validPng = makeValidPngDataUrl();

    // 5. Validation checks on submit: consents required, name must match, PNG must be valid
    const missingConsent = await fetch(`${srv.baseUrl}/sign/${secondToken}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        signer_name: 'Ada Example',
        signature_png: validPng,
        consent_electronic: true,
        consent_intent: false,
      }),
    });
    assert.equal(missingConsent.status, 400);

    const badName = await fetch(`${srv.baseUrl}/sign/${secondToken}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        signer_name: 'Wrong Person',
        signature_png: validPng,
        consent_electronic: true,
        consent_intent: true,
      }),
    });
    assert.equal(badName.status, 400);

    const fakePng = await fetch(`${srv.baseUrl}/sign/${secondToken}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        signer_name: 'Ada Example',
        signature_png: 'data:image/png;base64,' + Buffer.from('NOT_A_PNG_AT_ALL_' + 'x'.repeat(200)).toString('base64'),
        consent_electronic: true,
        consent_intent: true,
      }),
    });
    assert.equal(fakePng.status, 400);

    // 6. Valid submission with spoofed client price fields (server MUST ignore client prices & recompute!)
    const submitResp = await fetch(`${srv.baseUrl}/sign/${secondToken}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        signer_name: '  ada   EXAMPLE ',
        signature_png: validPng,
        selected_options: ['Core Site', 'Copywriting Add-On'],
        payment_plan_id: 'plan_3',
        // Spoofed browser fields that must be ignored:
        total_cents: 100,
        fee_cents: 0,
        consent_electronic: true,
        consent_intent: true,
      }),
    });
    assert.equal(submitResp.status, 200);
    const submitData = await submitResp.json();
    assert.equal(submitData.ok, true);

    // Verify proposal flipped to signed, lost cleared, and server-computed payment plan stored
    const signedSummary = proposals.getSummaryById(draft.id);
    assert.equal(signedSummary.status, 'signed');
    assert.equal(signedSummary.lost_reason, null);

    const signedRow = srv.ctx.db.prepare('SELECT * FROM signers WHERE id = ?').get(signerRow1.id);
    const savedPlan = JSON.parse(signedRow.payment_plan_json);
    assert.equal(savedPlan.plan_id, 'plan_3');
    assert.equal(savedPlan.base_cents, 400000); // $3,000 + $1,000
    assert.equal(savedPlan.fee_cents, 40000); // 10%
    assert.equal(savedPlan.total_cents, 440000); // $4,400
    assert.equal(savedPlan.per_month_cents, 146667); // round(440000 / 3)

    // Verify lost_cleared_on_sign audit row recorded
    const lostCleared = srv.ctx.db
      .prepare("SELECT * FROM audit_events WHERE proposal_id = ? AND event_type = 'lost_cleared_on_sign'")
      .get(draft.id);
    assert.ok(lostCleared);

    // Verify Evidence HMAC check passes
    const verifyOk = proposals.verifyProposalEvidence(draft.id);
    assert.equal(verifyOk.ok, true);
    assert.equal(verifyOk.checks[0].hmac_matches, true);
    assert.equal(verifyOk.checks[0].html_hash_matches, true);
    assert.equal(verifyOk.checks[0].signature_hash_matches, true);

    // Signer & operator confirmation emails were sent
    const allMails = srv.readCapturedMail();
    assert.equal(allMails.length, 4); // invite + reminder + signer copy + operator alert
    assert.equal(allMails[2].to, 'ada@example.com');
    assert.equal(allMails[3].to, 'operator@example.com');
    assert.ok(allMails[3].subject.includes('Lost -> Signed'));

    // Re-visiting signed link shows read-only signed view (200) and refuses re-submit (409)
    const alreadySignedView = await fetch(`${srv.baseUrl}/sign/${secondToken}`);
    assert.equal(alreadySignedView.status, 200);
    assert.ok((await alreadySignedView.text()).includes('data-signed-view="true"'));

    const doubleSubmit = await fetch(`${srv.baseUrl}/sign/${secondToken}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ signer_name: 'Ada Example', signature_png: validPng, consent_electronic: true, consent_intent: true }),
    });
    assert.equal(doubleSubmit.status, 409);

    // Signature PNG endpoint serves PNG to valid signed link
    const sigPngResp = await fetch(`${srv.baseUrl}/sign/${secondToken}/signature`);
    assert.equal(sigPngResp.status, 200);
    assert.equal(sigPngResp.headers.get('content-type'), 'image/png');

    // 7. Read-only review link: renders without signature controls, refuses POST, 410 when expired
    await reviewer.createAndSendReviewLink(draft.id, { name: 'Legal Reviewer', email: 'counsel@example.com' });
    const reviewMail = srv.readCapturedMail().at(-1);
    const reviewToken = extractTokenFromMail(reviewMail, 'review');
    assert.ok(reviewToken && reviewToken.length === 64);

    const revResp = await fetch(`${srv.baseUrl}/review/${reviewToken}`);
    assert.equal(revResp.status, 200);
    const revHtml = await revResp.text();
    assert.ok(revHtml.includes('data-review-view="true"'));
    assert.ok(!revHtml.includes('id="sig-canvas"'));
    assert.ok(!revHtml.includes('data-sig-submit'));

    const revPost = await fetch(`${srv.baseUrl}/review/${reviewToken}/submit`, { method: 'POST' });
    assert.equal(revPost.status, 405);

    // Expire review link -> 410
    srv.ctx.db
      .prepare('UPDATE reviewers SET token_expires = ? WHERE proposal_id = ?')
      .run('2020-01-01T00:00:00.000Z', draft.id);
    const revExpired = await fetch(`${srv.baseUrl}/review/${reviewToken}`);
    assert.equal(revExpired.status, 410);
  } finally {
    await srv.close();
  }
});

test('second invitee can still sign on their own link after first signature flips proposal to signed', async () => {
  const srv = await startTestServer();
  try {
    const { proposals, inviter } = srv.ctx.services;
    const draft = proposals.createDraft({ title: 'Two-Signer Proposal', markup: SAMPLE_MARKUP });

    await inviter.addSignerAndInvite(draft.id, { name: 'Signer One', email: 'one@example.com' });
    await inviter.addSignerAndInvite(draft.id, { name: 'Signer Two', email: 'two@example.com' });

    const mails = srv.readCapturedMail();
    const tok1 = extractTokenFromMail(mails[0], 'sign');
    const tok2 = extractTokenFromMail(mails[1], 'sign');
    const png = makeValidPngDataUrl();

    // First signer signs -> proposal status flips to signed
    const r1 = await fetch(`${srv.baseUrl}/sign/${tok1}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        signer_name: 'Signer One',
        signature_png: png,
        selected_options: ['Core Site'],
        consent_electronic: true,
        consent_intent: true,
      }),
    });
    assert.equal(r1.status, 200);
    assert.equal(proposals.getSummaryById(draft.id).status, 'signed');

    // Reminders stop once signed
    assert.throws(() => inviter.createRemindPreview(draft.id), (e) => e.status === 409);

    // Second invitee can STILL sign on their own link
    const r2 = await fetch(`${srv.baseUrl}/sign/${tok2}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        signer_name: 'Signer Two',
        signature_png: png,
        selected_options: ['Core Site'],
        consent_electronic: true,
        consent_intent: true,
      }),
    });
    assert.equal(r2.status, 200);

    const verify = proposals.verifyProposalEvidence(draft.id);
    assert.equal(verify.ok, true);
    assert.equal(verify.checks.length, 2);
  } finally {
    await srv.close();
  }
});
