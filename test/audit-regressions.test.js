'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { loadConfig } = require('../services/config');
const { createMcpHandler } = require('../mcp/server');
const {
  createTempDir,
  buildTestEnv,
  startTestServer,
  CookieClient,
  SAMPLE_MARKUP,
  makeValidPngDataUrl,
  makeFakePdfBuffer,
} = require('./helpers');

test('TRUST_PROXY accepts loopback,uniquelocal for Docker Compose and rejects malformed/quoted bcrypt hashes', () => {
  const tmpDir = createTempDir();
  try {
    const cfg = loadConfig(buildTestEnv(tmpDir, { TRUST_PROXY: 'loopback,uniquelocal' }));
    assert.equal(cfg.trustProxy, 'loopback,uniquelocal');

    assert.throws(
      () => loadConfig(buildTestEnv(tmpDir, { TRUST_PROXY: 'true' })),
      /TRUST_PROXY/
    );

    assert.throws(
      () => loadConfig(buildTestEnv(tmpDir, { ADMIN_PASSWORD: "'$2b$12$shorttruncated'" })),
      /malformed, truncated, or quote-wrapped bcrypt/i
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('MCP handler fails closed on invalid SIGN_API_SCOPE typos', () => {
  assert.throws(
    () =>
      createMcpHandler({
        apiBase: 'http://127.0.0.1:3000',
        apiKey: 'ps_read_' + 'a'.repeat(40),
        scope: 'readonly',
      }),
    /Invalid SIGN_API_SCOPE/
  );
});

test('audit fixes: visible builder preview, frozen consent version, no broken PDF email link when Chrome unset, audit certificate export, strict option/body validation, and SMTP failure rollback', async () => {
  const srv = await startTestServer({ envOverrides: { CHROME_PATH: '' } });
  try {
    const { proposals, inviter } = srv.ctx.services;
    const admin = new CookieClient(srv.baseUrl);
    await admin.loginAdmin({ totpSecret: srv.env.ADMIN_TOTP_SECRET });
    const { csrf } = await admin.extractCsrf('/admin/proposals/new');

    // 1. Live builder preview includes data-preview="true" so blocks are visible at opacity 1
    const prevResp = await admin.request('/admin/builder/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, Accept: 'application/json' },
      body: JSON.stringify({ mode: 'markup', title: 'Preview Visible', markup: SAMPLE_MARKUP }),
    });
    assert.equal(prevResp.status, 200);
    const prevData = await prevResp.json();
    assert.ok(prevData.preview_html.includes('data-preview="true"'));

    // 2. Non-numeric admin proposal ID returns 400 (not 500)
    const badIdResp = await admin.request('/admin/proposals/not-a-number');
    assert.equal(badIdResp.status, 400);

    // 3. Create draft; simulate SMTP failure on first invite -> rolls back to editable draft!
    const draft = proposals.createDraft({ title: 'Audit Regression Proposal', markup: SAMPLE_MARKUP });
    const origSend = srv.ctx.services.mailer.send.bind(srv.ctx.services.mailer);
    srv.ctx.services.mailer.send = async () => {
      throw new Error('simulated SMTP outage');
    };
    await assert.rejects(
      () => inviter.addSignerAndInvite(draft.id, { name: 'Ada Example', email: 'ada@example.com' }),
      /Failed to send invite email/
    );
    srv.ctx.services.mailer.send = origSend;
    assert.equal(proposals.getSummaryById(draft.id).status, 'draft');
    assert.equal(srv.ctx.db.prepare('SELECT COUNT(*) AS n FROM signers WHERE proposal_id = ?').get(draft.id).n, 0);

    // 4. Send invite cleanly -> freezes consent version and HTML
    await inviter.addSignerAndInvite(draft.id, { name: 'Ada Example', email: 'ada@example.com' });
    const mail1 = srv.readCapturedMail()[0];
    const signToken = mail1.text.match(/\/sign\/([0-9a-f]{64})/)[1];

    // Non-JSON frozen edit POST returns genuine HTTP 409 (not 302)
    const frozenEditHtml = await admin.request(`/admin/proposals/${draft.id}/edit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _csrf: csrf, title: 'Tampered', markup: SAMPLE_MARKUP }),
    });
    assert.equal(frozenEditHtml.status, 409);

    // 5. Malformed empty body on sign submit returns 400 (not 500)
    const emptyBodyResp = await fetch(`${srv.baseUrl}/sign/${signToken}/submit`, { method: 'POST' });
    assert.equal(emptyBodyResp.status, 400);

    // Omitted selected_options on proposal with core options is also refused (400 options_required)
    const omittedOptsResp = await fetch(`${srv.baseUrl}/sign/${signToken}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        signer_name: 'Ada Example',
        signature_png: makeValidPngDataUrl(),
        consent_electronic: true,
        consent_intent: true,
      }),
    });
    assert.equal(omittedOptsResp.status, 400);
    assert.equal((await omittedOptsResp.json()).error.code, 'options_required');

    // Empty selected_options on proposal with core options is refused (400 options_required)
    const emptyOptsResp = await fetch(`${srv.baseUrl}/sign/${signToken}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        signer_name: 'Ada Example',
        signature_png: makeValidPngDataUrl(),
        selected_options: [],
        consent_electronic: true,
        consent_intent: true,
      }),
    });
    assert.equal(emptyOptsResp.status, 400);
    assert.equal((await emptyOptsResp.json()).error.code, 'options_required');

    // 6. Sign cleanly with Chrome unset -> confirmation email has NO broken /signed-pdf/ URL,
    //    DOES embed full self-contained signed record & full frozen SHA-256!
    const okSign = await fetch(`${srv.baseUrl}/sign/${signToken}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'ProSignTestBrowser/1.0' },
      body: JSON.stringify({
        signer_name: 'Ada Example',
        signature_png: makeValidPngDataUrl(),
        selected_options: ['Core Site'],
        consent_electronic: true,
        consent_intent: true,
      }),
    });
    assert.equal(okSign.status, 200);

    const signerMail = srv.readCapturedMail()[1];
    assert.equal(signerMail.text.includes('/signed-pdf/'), false, 'Should not email broken PDF link when Chrome is unset');
    assert.ok(signerMail.html.includes('Signed Proposal Record'));
    assert.ok(signerMail.html.includes('Recorded Electronic Consent Disclosure'));

    // 7. Signed view retains recorded consent disclosure & full HMAC
    const signedViewHtml = await (await fetch(`${srv.baseUrl}/sign/${signToken}/view`)).text();
    assert.ok(signedViewHtml.includes('Recorded Electronic Consent Disclosure'));
    assert.ok(signedViewHtml.includes('Frozen Document SHA-256'));

    // 8. Admin printable & JSON Audit Certificate includes User-Agent, full HMAC, and verification PASS
    const certHtmlResp = await admin.request(`/admin/proposals/${draft.id}/certificate`);
    assert.equal(certHtmlResp.status, 200);
    const certHtml = await certHtmlResp.text();
    assert.ok(certHtml.includes('ProSignTestBrowser/1.0'));
    assert.ok(certHtml.includes('PASSED'));

    const certJsonResp = await admin.request(`/admin/proposals/${draft.id}/certificate.json`);
    assert.equal(certJsonResp.status, 200);
    const certJson = await certJsonResp.json();
    assert.equal(certJson.evidence_verification.ok, true);
    assert.ok(certJson.proposal.frozen_consent_version_id);
    assert.ok(certJson.audit_events.some((e) => e.user_agent === 'ProSignTestBrowser/1.0'));

    // 9. Admin preview of signed proposal renders static signed view and includes data-csrf
    const adminPrevHtml = await (await admin.request(`/admin/proposals/${draft.id}/preview`)).text();
    assert.ok(adminPrevHtml.includes('data-signed-view="true"'));
    assert.ok(adminPrevHtml.includes('data-csrf="'));
  } finally {
    await srv.close();
  }
});

test('admin preview PDF download succeeds with CSRF header when Chrome PDF renderer is available', async () => {
  const srv = await startTestServer({
    pdfRenderer: async () => makeFakePdfBuffer('admin-preview'),
  });
  try {
    const admin = new CookieClient(srv.baseUrl);
    await admin.loginAdmin({ totpSecret: srv.env.ADMIN_TOTP_SECRET });
    const draft = srv.ctx.services.proposals.createDraft({ title: 'Admin PDF Test', markup: SAMPLE_MARKUP });
    const { text } = await admin.extractCsrf(`/admin/proposals/${draft.id}/preview`);
    const csrfMatch = text.match(/data-csrf="([^"]+)"/);
    assert.ok(csrfMatch && csrfMatch[1]);

    const pdfResp = await admin.request(`/admin/proposals/${draft.id}/pdf`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': csrfMatch[1],
        Accept: 'application/pdf',
      },
      body: JSON.stringify({}),
    });
    assert.equal(pdfResp.status, 200);
    assert.equal(pdfResp.headers.get('content-type'), 'application/pdf');
  } finally {
    await srv.close();
  }
});
