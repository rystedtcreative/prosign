'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  startTestServer,
  TEST_API_READ,
  TEST_API_WRITE,
  SAMPLE_MARKUP,
  makeValidPngDataUrl,
} = require('./helpers');

test('HTTP API: read vs write auth, draft-only create, mutually exclusive filters, remind preview+confirm, and zero secret leakage', async () => {
  const srv = await startTestServer();
  try {
    const readHeaders = { Authorization: `Bearer ${TEST_API_READ}` };
    const writeHeaders = {
      Authorization: `Bearer ${TEST_API_WRITE}`,
      'Content-Type': 'application/json',
    };

    // 1. Missing/bad key -> 401
    assert.equal((await fetch(`${srv.baseUrl}/api/v1/proposals`)).status, 401);
    assert.equal((await fetch(`${srv.baseUrl}/api/v1/proposals`, { headers: { Authorization: 'Bearer wrong' } })).status, 401);

    // 2. Read key cannot write -> 403
    const readCreate = await fetch(`${srv.baseUrl}/api/v1/proposals`, {
      method: 'POST',
      headers: { ...readHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Should Fail', markup: SAMPLE_MARKUP }),
    });
    assert.equal(readCreate.status, 403);

    // 3. Write key creates a DRAFT only (never sends mail)
    const createResp = await fetch(`${srv.baseUrl}/api/v1/proposals`, {
      method: 'POST',
      headers: writeHeaders,
      body: JSON.stringify({ title: 'API Draft Proposal', markup: SAMPLE_MARKUP }),
    });
    assert.equal(createResp.status, 201);
    const created = (await createResp.json()).proposal;
    assert.equal(created.status, 'draft');
    assert.equal(srv.readCapturedMail().length, 0);

    // 4. Operator sends first invite (outside API)
    await srv.ctx.services.inviter.addSignerAndInvite(created.id, {
      name: 'Ada Example',
      email: 'ada@example.com',
    });
    assert.equal(srv.readCapturedMail().length, 1);

    // 5. Mutually exclusive filters return 400
    const mutexResp = await fetch(`${srv.baseUrl}/api/v1/proposals?open=true&status=sent`, {
      headers: readHeaders,
    });
    assert.equal(mutexResp.status, 400);

    const mutexResp2 = await fetch(`${srv.baseUrl}/api/v1/proposals?no_reply=true&unsigned=true`, {
      headers: readHeaders,
    });
    assert.equal(mutexResp2.status, 400);

    // 6. Valid filters work (`open`, `no_reply`, `unsigned`, `client`, `amount_band`)
    const openList = await (await fetch(`${srv.baseUrl}/api/v1/proposals?open=true&client=Acme&amount_band=2500_5000`, { headers: readHeaders })).json();
    assert.equal(openList.proposals.length, 1);
    assert.equal(openList.proposals[0].id, created.id);
    assert.equal(openList.proposals[0].latest_signer.name, 'Ada Example');

    const wrongBand = await (await fetch(`${srv.baseUrl}/api/v1/proposals?amount_band=10000_plus`, { headers: readHeaders })).json();
    assert.equal(wrongBand.proposals.length, 0);

    // 7. Get by ID includes markup & signers, NEVER includes tokens, hashes, HMACs, IPs, UAs, storage keys, or HTML
    const detailResp = await fetch(`${srv.baseUrl}/api/v1/proposals/${created.id}`, { headers: readHeaders });
    assert.equal(detailResp.status, 200);
    const detailText = await detailResp.text();
    const detail = JSON.parse(detailText).proposal;
    assert.ok(detail.content_markup.includes('[hero'));
    assert.equal(detail.signers.length, 1);
    for (const forbidden of [
      'invite_token',
      'evidence_hmac',
      'signature_storage_key',
      'content_html',
      'ip_address',
      'user_agent',
      'signed_pdf_token',
    ]) {
      assert.equal(detailText.includes(forbidden), false, `API response leaked ${forbidden}`);
    }

    // 8. Remind preview does NOT send mail; confirm sends ONCE and blocks replay
    const prevResp = await fetch(`${srv.baseUrl}/api/v1/proposals/${created.id}/remind/preview`, {
      method: 'POST',
      headers: writeHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(prevResp.status, 200);
    const preview = await prevResp.json();
    assert.equal(preview.signer_name, 'Ada Example');
    assert.equal(preview.signer_email, 'ada@example.com');
    assert.ok(preview.confirm_token);
    assert.equal(srv.readCapturedMail().length, 1); // still 1

    const confResp = await fetch(`${srv.baseUrl}/api/v1/proposals/${created.id}/remind/confirm`, {
      method: 'POST',
      headers: writeHeaders,
      body: JSON.stringify({ confirm_token: preview.confirm_token }),
    });
    assert.equal(confResp.status, 200);
    assert.equal(srv.readCapturedMail().length, 2); // reminder sent!

    // Replay of confirm token is refused with 409
    const replayResp = await fetch(`${srv.baseUrl}/api/v1/proposals/${created.id}/remind/confirm`, {
      method: 'POST',
      headers: writeHeaders,
      body: JSON.stringify({ confirm_token: preview.confirm_token }),
    });
    assert.equal(replayResp.status, 409);

    // 9. Mark lost and reopen via API
    const lostResp = await fetch(`${srv.baseUrl}/api/v1/proposals/${created.id}/lost`, {
      method: 'POST',
      headers: writeHeaders,
      body: JSON.stringify({ reason: 'budget', note: 'Deferred to next year' }),
    });
    assert.equal(lostResp.status, 200);
    assert.equal((await lostResp.json()).proposal.status, 'lost');

    const reopenResp = await fetch(`${srv.baseUrl}/api/v1/proposals/${created.id}/reopen`, {
      method: 'POST',
      headers: writeHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(reopenResp.status, 200);
    assert.equal((await reopenResp.json()).proposal.status, 'sent');

    // Also verify signed proposal detail still omits evidence HMAC and signature path
    const latestMail = srv.readCapturedMail().at(-1);
    const tok = latestMail.text.match(/\/sign\/([0-9a-f]{64})/)[1];
    await fetch(`${srv.baseUrl}/sign/${tok}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        signer_name: 'Ada Example',
        signature_png: makeValidPngDataUrl(),
        selected_options: ['Core Site'],
        consent_electronic: true,
        consent_intent: true,
      }),
    });
    const signedDetailText = await (await fetch(`${srv.baseUrl}/api/v1/proposals/${created.id}`, { headers: readHeaders })).text();
    assert.equal(signedDetailText.includes('evidence_hmac'), false);
    assert.equal(signedDetailText.includes('signatures/'), false);
  } finally {
    await srv.close();
  }
});
